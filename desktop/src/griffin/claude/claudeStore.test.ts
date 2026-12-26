import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeKeyStore, type SafeStorageLike } from './claudeStore';

function fakeSafeStorage(opts: { available?: boolean; throwOnEncrypt?: boolean } = {}): SafeStorageLike {
  let available = opts.available ?? true;
  let throwOnEncrypt = opts.throwOnEncrypt ?? false;
  return {
    isEncryptionAvailable: () => available,
    encryptString(plainText: string) {
      if (throwOnEncrypt) throw new Error('DPAPI encrypt failed');
      return Buffer.from(`SEALED::${plainText}`, 'utf8');
    },
    decryptString(encrypted: Buffer) {
      const text = encrypted.toString('utf8');
      if (!text.startsWith('SEALED::')) throw new Error('bad cipher');
      return text.slice('SEALED::'.length);
    },
    // Helper accessors for toggling in tests via cast if needed
    ...(Object.assign({}, { setAvailable: (v: boolean) => { available = v; }, setThrow: (v: boolean) => { throwOnEncrypt = v; } })),
  } as SafeStorageLike;
}

describe('ClaudeKeyStore', () => {
  const dirs: string[] = [];

  function tempFile(): string {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-claude-store-'));
    dirs.push(dir);
    return join(dir, 'griffin-claude.json');
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('encrypts API key via safeStorage and never writes plaintext or exposes raw key in status', () => {
    const filePath = tempFile();
    const crypto = fakeSafeStorage();
    const store = new ClaudeKeyStore({ filePath, crypto });
    const secret = 'sk-ant-api03-test-secret-key-9999';

    expect(store.setApiKey(`  ${secret} \n `)).toBe(true);
    expect(store.readApiKey()).toBe(secret);

    // Raw key must never appear in persisted file plaintext.
    const onDisk = readFileSync(filePath, 'utf8');
    expect(onDisk).not.toContain(secret);
    expect(onDisk).toContain('"sealed": true');

    // Status object returned to renderer must never contain the key.
    const status = store.getStatus();
    expect(status).toEqual({
      hasKey: true,
      keyRejected: false,
      modelGone: false,
      persistError: null,
    });
    expect(JSON.stringify(status)).not.toContain(secret);

    // Reloading from disk recovers the encrypted key cleanly.
    const reloaded = new ClaudeKeyStore({ filePath, crypto });
    expect(reloaded.readApiKey()).toBe(secret);
    expect(reloaded.getStatus().hasKey).toBe(true);
  });

  it('preserves previously saved key and sets persistError when safeStorage/DPAPI fails', () => {
    const filePath = tempFile();
    const crypto = fakeSafeStorage();
    const store = new ClaudeKeyStore({ filePath, crypto });
    const original = 'sk-ant-original-key-1111';
    expect(store.setApiKey(original)).toBe(true);

    // Simulate DPAPI unavailable
    (crypto as unknown as { setAvailable: (v: boolean) => void }).setAvailable(false);
    expect(store.setApiKey('sk-ant-new-key-2222')).toBe(false);
    expect(store.getStatus().persistError).toContain('unavailable');
    expect(store.readApiKey()).toBe(original);

    // Simulate DPAPI encryption throw
    (crypto as unknown as { setAvailable: (v: boolean) => void }).setAvailable(true);
    (crypto as unknown as { setThrow: (v: boolean) => void }).setThrow(true);
    expect(store.setApiKey('sk-ant-new-key-3333')).toBe(false);
    expect(store.getStatus().persistError).toContain('preserved');
    expect(store.readApiKey()).toBe(original);

    // Disk still holds original key intact.
    (crypto as unknown as { setThrow: (v: boolean) => void }).setThrow(false);
    const reloaded = new ClaudeKeyStore({ filePath, crypto });
    expect(reloaded.readApiKey()).toBe(original);
  });

  it('tracks key rejection, clearKeyRejection, and re-saving the same key (ClaudeKeyRejectionTest parity)', () => {
    const filePath = tempFile();
    const store = new ClaudeKeyStore({ filePath, crypto: fakeSafeStorage() });
    const key = 'sk-ant-test-key-0000';

    expect(store.isKeyUsable()).toBe(false);
    store.clearKeyRejection();
    expect(store.isKeyUsable()).toBe(false);

    store.setApiKey(key);
    expect(store.isKeyUsable()).toBe(true);

    store.rejectKey(key);
    expect(store.isKeyUsable()).toBe(false);
    expect(store.getStatus().keyRejected).toBe(true);

    store.clearKeyRejection();
    expect(store.isKeyUsable()).toBe(true);
    expect(store.getStatus().keyRejected).toBe(false);

    // Re-saving the same key clears rejection so user can retry after topping up.
    store.rejectKey(key);
    expect(store.isKeyUsable()).toBe(false);
    store.setApiKey(key);
    expect(store.isKeyUsable()).toBe(true);
    expect(store.getStatus().keyRejected).toBe(false);

    // Clearing key resets state.
    expect(store.clearApiKey()).toBe(true);
    expect(store.getStatus().hasKey).toBe(false);
    expect(store.isKeyUsable()).toBe(false);
  });

  it('retains hasKey and surfaces persistError when deleting API key from disk fails (P2-7)', () => {
    const filePath = tempFile();
    const crypto = fakeSafeStorage();
    const store = new ClaudeKeyStore({ filePath, crypto });
    const secret = 'sk-ant-delete-fail-test-key';
    expect(store.setApiKey(secret)).toBe(true);

    // Block atomic temp write by creating a directory at `${filePath}.tmp`
    mkdirSync(`${filePath}.tmp`);
    expect(store.clearApiKey()).toBe(false);
    const status = store.getStatus();
    expect(status.hasKey).toBe(true);
    expect(status.persistError).toContain('Failed to delete');
    expect(store.readApiKey()).toBe(secret);

    // Once the obstacle is cleared, retry succeeds cleanly
    rmSync(`${filePath}.tmp`, { recursive: true, force: true });
    expect(store.clearApiKey()).toBe(true);
    expect(store.getStatus()).toEqual({
      hasKey: false,
      keyRejected: false,
      modelGone: false,
      persistError: null,
    });
  });

  it('never deletes an existing key on invalid/non-ASCII/oversized saveApiKey inputs and returns typed errors (A7)', () => {
    const filePath = tempFile();
    const crypto = fakeSafeStorage();
    const store = new ClaudeKeyStore({ filePath, crypto });
    const existing = 'sk-ant-existing-valid-key-9999';
    expect(store.saveApiKey(existing).ok).toBe(true);

    // 1) Empty / whitespace-only input preserves existing key
    const emptyRes = store.saveApiKey('   \n\t ');
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.error).toBe('empty_or_invalid');
    expect(emptyRes.status.hasKey).toBe(true);
    expect(store.readApiKey()).toBe(existing);

    // 2) Non-ASCII-only paste (sanitizes to empty) preserves existing key
    const nonAsciiRes = store.saveApiKey('한글만붙여넣기😀');
    expect(nonAsciiRes.ok).toBe(false);
    expect(nonAsciiRes.error).toBe('empty_or_invalid');
    expect(nonAsciiRes.status.hasKey).toBe(true);
    expect(store.readApiKey()).toBe(existing);

    // 3) Over 512 chars preserves existing key and returns typed error (never null)
    const tooLongRes = store.saveApiKey(`sk-ant-${'a'.repeat(520)}`);
    expect(tooLongRes.ok).toBe(false);
    expect(tooLongRes.error).toBe('too_long');
    expect(tooLongRes.status.hasKey).toBe(true);
    expect(store.readApiKey()).toBe(existing);

    // 4) Mixed non-ASCII or internal whitespace must be rejected BEFORE encrypting/saving (P1-4 / A7)
    let encryptCalls = 0;
    const baseEncrypt = crypto.encryptString.bind(crypto);
    crypto.encryptString = (plainText: string) => {
      encryptCalls++;
      return baseEncrypt(plainText);
    };

    for (const badMixed of [
      'sk-ant-valid-한글-123',
      'sk-ant-part1 part2',
      'sk-ant-tab\tseparated',
      'sk-ant-line1\nline2',
      'sk-ant-emoji😀key',
    ]) {
      const mixedRes = store.saveApiKey(badMixed);
      expect(mixedRes.ok).toBe(false);
      expect(mixedRes.error).toBe('empty_or_invalid');
      expect(mixedRes.status.hasKey).toBe(true);
      expect(store.readApiKey()).toBe(existing);
    }
    expect(encryptCalls).toBe(0);

    // Outer whitespace around an otherwise valid ASCII key is still accepted
    const outerTrimRes = store.saveApiKey('   sk-ant-valid-outer-trimmed-777   ');
    expect(outerTrimRes.ok).toBe(true);
    expect(store.readApiKey()).toBe('sk-ant-valid-outer-trimmed-777');
    expect(encryptCalls).toBe(1);

    // Restore original for final checks
    expect(store.saveApiKey(existing).ok).toBe(true);

    // 5) Non-sk-ant- prefix or too-short sk-ant- strings are rejected before encrypting while preserving existing key
    encryptCalls = 0;
    for (const badPrefix of [
      'not-a-valid-anthropic-key-123',
      'sk-proj-openai-dummy-key-0000',
      'sk-ant-',
      'sk-ant-12345',
    ]) {
      const prefixRes = store.saveApiKey(badPrefix);
      expect(prefixRes.ok).toBe(false);
      expect(prefixRes.error).toBe('invalid_prefix');
      expect(prefixRes.status.hasKey).toBe(true);
      expect(store.readApiKey()).toBe(existing);
    }
    expect(encryptCalls).toBe(0);

    // 6) setApiKey wrapper also never deletes existing key
    expect(store.setApiKey('')).toBe(false);
    expect(store.setApiKey('가나다라')).toBe(false);
    expect(store.setApiKey('sk-ant-mixed 한글')).toBe(false);
    expect(store.setApiKey('not-a-valid-anthropic-key-123')).toBe(false);
    expect(store.readApiKey()).toBe(existing);
    expect(store.getStatus().hasKey).toBe(true);
  });

  it('migrates v1 store to v2 losslessly and keeps Claude & Gemini keys independently sealed (A7)', () => {
    const filePath = tempFile();
    const crypto = fakeSafeStorage();
    const claudeSecret = ['sk', 'ant', 'api03', 'legacy-v1-secret-9999'].join('-');
    const geminiSecret = ['AIza', 'SyDummyGeminiTestKey1234567890abcd'].join('');

    // Write legacy v1 file on disk
    const v1Payload = {
      version: 1,
      apiKey: { sealed: true, data: crypto.encryptString(claudeSecret).toString('base64') },
    };
    writeFileSync(filePath, JSON.stringify(v1Payload), { mode: 0o600 });

    const store = new ClaudeKeyStore({ filePath, crypto });
    expect(store.readApiKey('claude')).toBe(claudeSecret);
    expect(store.readApiKey('gemini')).toBe('');
    expect(store.getStatus('claude').hasKey).toBe(true);
    expect(store.getStatus('gemini').hasKey).toBe(false);

    // Saving a Gemini key upgrades disk file to v2 while preserving Claude key untouched
    const saveGemini = store.saveApiKey(geminiSecret, 'gemini');
    expect(saveGemini.ok).toBe(true);
    expect(saveGemini.status.hasKey).toBe(true);
    expect(store.readApiKey('claude')).toBe(claudeSecret);
    expect(store.readApiKey('gemini')).toBe(geminiSecret);

    const onDiskRaw = readFileSync(filePath, 'utf8');
    const onDiskJson = JSON.parse(onDiskRaw) as { version: number; claudeKey?: unknown; geminiKey?: unknown };
    expect(onDiskJson.version).toBe(2);
    expect(onDiskJson.claudeKey).toBeTruthy();
    expect(onDiskJson.geminiKey).toBeTruthy();
    expect(onDiskRaw).not.toContain(claudeSecret);
    expect(onDiskRaw).not.toContain(geminiSecret);

    // Dual status exposes only masked last-4 tail, NEVER raw keys
    const dual = store.getDualStatus();
    expect(dual.claude.hasKey).toBe(true);
    expect(dual.claude.keyTail).toBe('••••9999');
    expect(dual.gemini.hasKey).toBe(true);
    expect(dual.gemini.keyTail).toBe('••••abcd');
    expect(JSON.stringify(dual)).not.toContain(claudeSecret);
    expect(JSON.stringify(dual)).not.toContain(geminiSecret);

    // Cross-provider misentry & safeStorage failure never clobber either stored key
    const crossClaude = store.saveApiKey(geminiSecret, 'claude');
    expect(crossClaude.ok).toBe(false);
    expect(crossClaude.error).toBe('wrong_provider_gemini');
    const crossGemini = store.saveApiKey(claudeSecret, 'gemini');
    expect(crossGemini.ok).toBe(false);
    expect(crossGemini.error).toBe('wrong_provider_claude');

    (crypto as unknown as { setAvailable: (v: boolean) => void }).setAvailable(false);
    const failClosed = store.saveApiKey(['AIza', 'SyAnotherValidGeminiKey9876543210xy'].join(''), 'gemini');
    expect(failClosed.ok).toBe(false);
    expect(failClosed.error).toBe('storage_unavailable');
    expect(failClosed.status.persistError).toContain('Gemini');
    expect(store.readApiKey('claude')).toBe(claudeSecret);
    expect(store.readApiKey('gemini')).toBe(geminiSecret);
    (crypto as unknown as { setAvailable: (v: boolean) => void }).setAvailable(true);

    // Independent key rejection & deletion
    store.rejectKey(geminiSecret, 'gemini');
    expect(store.isKeyUsable('gemini')).toBe(false);
    expect(store.isKeyUsable('claude')).toBe(true);

    expect(store.clearApiKey('gemini')).toBe(true);
    expect(store.getStatus('gemini').hasKey).toBe(false);
    expect(store.getStatus('claude').hasKey).toBe(true);
    expect(store.readApiKey('claude')).toBe(claudeSecret);

    // Reload from disk verifies persistence
    const reloaded = new ClaudeKeyStore({ filePath, crypto });
    expect(reloaded.readApiKey('claude')).toBe(claudeSecret);
    expect(reloaded.readApiKey('gemini')).toBe('');
  });

  it('accepts Google AI Studio AQ. keys (>128 chars) and preserves existing keys on invalid inputs (P1-01)', () => {
    const filePath = tempFile();
    const crypto = fakeSafeStorage();
    const store = new ClaudeKeyStore({ filePath, crypto });
    const aqKey = `AQ.Ab8RN6StoreTestKey_${'z'.repeat(180)}_4321`;

    const saved = store.saveApiKey(aqKey, 'gemini');
    expect(saved.ok).toBe(true);
    expect(store.readApiKey('gemini')).toBe(aqKey);
    expect(store.getDualStatus().gemini.keyTail).toBe('••••4321');
    expect(JSON.stringify(store.getDualStatus())).not.toContain(aqKey);

    // Pasting AQ. key into Claude returns wrong_provider_gemini without touching existing keys
    const wrong = store.saveApiKey(aqKey, 'claude');
    expect(wrong.ok).toBe(false);
    expect(wrong.error).toBe('wrong_provider_gemini');
  });

  it('fails closed on corrupt JSON, unknown store version, or I/O read errors and refuses to overwrite existing file (P1-06)', () => {
    const crypto = fakeSafeStorage();
    const claudeSecret = ['sk', 'ant', 'api03', 'protected-claude-key-1111'].join('-');
    const geminiSecret = ['AIza', 'SyProtectedGeminiKey12345678902222'].join('');

    // 1) Corrupt JSON file must NOT be overwritten when attempting save or delete
    const corruptPath = tempFile();
    const corruptRaw = '{ "version": 2, "claudeKey": { CORRUPT_PAYLOAD';
    writeFileSync(corruptPath, corruptRaw, { mode: 0o600 });

    const corruptStore = new ClaudeKeyStore({ filePath: corruptPath, crypto });
    expect(corruptStore.isStoreReadFailed()).toBe(true);
    expect(corruptStore.readApiKey('claude')).toBe('');
    expect(corruptStore.getStatus('gemini').persistError).toContain('Failed to read API key store');

    const saveBlocked = corruptStore.saveApiKey(geminiSecret, 'gemini');
    expect(saveBlocked.ok).toBe(false);
    expect(saveBlocked.error).toBe('store_read_failed');
    expect(corruptStore.clearApiKey('claude')).toBe(false);
    // Original disk file is completely untouched!
    expect(readFileSync(corruptPath, 'utf8')).toBe(corruptRaw);

    // 2) Unknown future version (e.g. version: 99) must fail closed rather than downgrade to empty v2
    const futurePath = tempFile();
    const futureRaw = JSON.stringify({
      version: 99,
      claudeKey: { sealed: true, data: crypto.encryptString(claudeSecret).toString('base64') },
    });
    writeFileSync(futurePath, futureRaw, { mode: 0o600 });

    const futureStore = new ClaudeKeyStore({ filePath: futurePath, crypto });
    expect(futureStore.isStoreReadFailed()).toBe(true);
    const futureSave = futureStore.saveApiKey(geminiSecret, 'gemini');
    expect(futureSave.ok).toBe(false);
    expect(futureSave.error).toBe('store_read_failed');
    expect(futureStore.clearApiKey('gemini')).toBe(false);
    expect(readFileSync(futurePath, 'utf8')).toBe(futureRaw);

    // 3) Unreadable path (EISDIR) fails closed, and once restored to a valid v1/v2 file, recovery succeeds
    const recoverPath = tempFile();
    mkdirSync(recoverPath);
    const ioStore = new ClaudeKeyStore({ filePath: recoverPath, crypto });
    expect(ioStore.isStoreReadFailed()).toBe(true);
    expect(ioStore.saveApiKey(geminiSecret, 'gemini')).toMatchObject({ ok: false, error: 'store_read_failed' });

    // Restore a valid v1 store containing Claude's sealed key -> next Gemini save recovers & preserves Claude key!
    rmSync(recoverPath, { recursive: true, force: true });
    writeFileSync(
      recoverPath,
      JSON.stringify({
        version: 1,
        apiKey: { sealed: true, data: crypto.encryptString(claudeSecret).toString('base64') },
      }),
      { mode: 0o600 },
    );
    const recoveredSave = ioStore.saveApiKey(geminiSecret, 'gemini');
    expect(recoveredSave.ok).toBe(true);
    expect(ioStore.isStoreReadFailed()).toBe(false);
    expect(ioStore.readApiKey('claude')).toBe(claudeSecret);
    expect(ioStore.readApiKey('gemini')).toBe(geminiSecret);
  });

  it('guards key rejections with per-provider generation counters and tracks modelGone per model ID (P2-04)', () => {
    const filePath = tempFile();
    const store = new ClaudeKeyStore({ filePath, crypto: fakeSafeStorage() });
    const geminiKey = ['AIza', 'SyGenCounterTestKey1234567890abcde'].join('');

    expect(store.saveApiKey(geminiKey, 'gemini').ok).toBe(true);
    const gen1 = store.getKeyGeneration('gemini');

    // Late 401/403 after clearKeyRejection (gen bumped) MUST be ignored
    store.clearKeyRejection('gemini');
    const gen2 = store.getKeyGeneration('gemini');
    expect(gen2).toBeGreaterThan(gen1);
    expect(store.rejectKey(geminiKey, 'gemini', gen1)).toBe(false);
    expect(store.isKeyRejected('gemini')).toBe(false);
    expect(store.isKeyUsable('gemini')).toBe(true);

    // Current-generation 401/403 rejects the key, and re-saving the same key bumps generation so old gen2 is ignored
    expect(store.rejectKey(geminiKey, 'gemini', gen2)).toBe(true);
    expect(store.isKeyRejected('gemini')).toBe(true);
    expect(store.saveApiKey(geminiKey, 'gemini').ok).toBe(true);
    const gen3 = store.getKeyGeneration('gemini');
    expect(gen3).toBeGreaterThan(gen2);
    expect(store.isKeyRejected('gemini')).toBe(false);
    expect(store.rejectKey(geminiKey, 'gemini', gen2)).toBe(false);
    expect(store.isKeyUsable('gemini')).toBe(true);

    // Per-model modelGone isolation
    store.setModelGone(true, 'gemini', 'gemini-3.5-flash-lite');
    expect(store.getStatus('gemini', 'gemini-3.5-flash-lite').modelGone).toBe(true);
    expect(store.getStatus('gemini', 'gemini-2.5-flash-lite').modelGone).toBe(false);
    expect(store.getDualStatus().gemini.modelGoneModels).toEqual(['gemini-3.5-flash-lite']);
    expect(store.getDualStatus().claude.modelGoneModels).toEqual([]);

    // Clearing a specific model only clears that model
    store.setModelGone(true, 'gemini', 'gemini-2.5-flash-lite');
    store.setModelGone(false, 'gemini', 'gemini-3.5-flash-lite');
    expect(store.getStatus('gemini', 'gemini-3.5-flash-lite').modelGone).toBe(false);
    expect(store.getStatus('gemini', 'gemini-2.5-flash-lite').modelGone).toBe(true);
    expect(store.getDualStatus().gemini.modelGoneModels).toEqual(['gemini-2.5-flash-lite']);
  });

  it('tracks modelGone separately for the Gemini 4 models and keeps 3.5 Flash-Lite as the default', () => {
    const store = new ClaudeKeyStore({ filePath: tempFile(), crypto: fakeSafeStorage() });
    store.setModelGone(true, 'gemini', 'gemini-4-neon');
    expect(store.getStatus('gemini', 'gemini-4-neon').modelGone).toBe(true);
    expect(store.getStatus('gemini', 'gemini-helium').modelGone).toBe(false);
    expect(store.getStatus('gemini', 'gemini-3.5-flash-lite').modelGone).toBe(false);
    expect(store.getDualStatus().claude.modelGoneModels).toEqual([]);

    store.setModelGone(true, 'gemini');
    expect(store.getModelGoneModels('gemini')).toEqual(['gemini-3.5-flash-lite', 'gemini-4-neon']);
    store.setModelGone(false, 'gemini');
    expect(store.getModelGoneModels('gemini')).toEqual([]);
  });
});
