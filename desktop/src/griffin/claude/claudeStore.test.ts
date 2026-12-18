import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
});
