import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userDataDir: '',
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  decryptSpy: vi.fn((buf: Buffer) => {
    const text = buf.toString('utf8');
    if (!text.startsWith('SEALED::')) throw new Error('bad cipher');
    return text.slice('SEALED::'.length);
  }),
  encryptSpy: vi.fn((plain: string) => Buffer.from(`SEALED::${plain}`, 'utf8')),
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? state.userDataDir : state.userDataDir),
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      state.handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      state.handlers.delete(channel);
    },
  },
  net: {
    fetch: vi.fn(),
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => state.encryptSpy(plain),
    decryptString: (buf: Buffer) => state.decryptSpy(buf),
  },
}));

import { disposeClaude, serveClaude } from './claudeIpc';
import { CLAUDE_HAIKU, GEMINI_35_FLASH_LITE, GEMINI_4_NEON, GEMINI_HELIUM } from './claudeUsage';

describe('claudeIpc authorization & background lookup args (P2-1, P2-5)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    disposeClaude();
    state.handlers.clear();
    state.decryptSpy.mockClear();
    state.encryptSpy.mockClear();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('rejects unauthorized senders BEFORE invoking getStatus() or decrypting keys and returns static status (P2-1)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-claude-ipc-'));
    dirs.push(dir);
    state.userDataDir = dir;

    const authorizedEvent = { sender: { id: 1 } };
    const unauthorizedEvent = { sender: { id: 999 } };

    serveClaude(
      () => null,
      (ev) => (ev as { sender: { id: number } }).sender.id === 1,
    );

    const setKey = state.handlers.get('griffin-claude:set-api-key')!;
    const getStatus = state.handlers.get('griffin-claude:get-status')!;

    // Store a real key via authorized sender
    const saved = (await setKey(authorizedEvent, 'sk-ant-ipc-secret-12345')) as {
      ok: boolean;
      status: { hasKey: boolean };
    };
    expect(saved.ok).toBe(true);
    expect(saved.status.hasKey).toBe(true);

    // Re-initialize IPC so cachedKey is cold (any getStatus() call would attempt safeStorage.decryptString)
    disposeClaude();
    state.decryptSpy.mockClear();
    serveClaude(
      () => null,
      (ev) => (ev as { sender: { id: number } }).sender.id === 1,
    );

    const setKey2 = state.handlers.get('griffin-claude:set-api-key')!;
    const getStatus2 = state.handlers.get('griffin-claude:get-status')!;

    // Unauthorized set-api-key must NOT call decryptString and must return fixed static status (hasKey: false)
    const deniedSet = (await setKey2(unauthorizedEvent, 'sk-ant-evil')) as {
      ok: boolean;
      error: string;
      status: { hasKey: boolean; keyRejected: boolean; modelGone: boolean; persistError: string | null };
    };
    expect(deniedSet).toEqual({
      ok: false,
      error: 'unauthorized',
      status: { hasKey: false, keyRejected: false, modelGone: false, persistError: null },
    });
    expect(state.decryptSpy).not.toHaveBeenCalled();

    // Unauthorized get-status must NOT call decryptString and must return fixed static status (hasKey: false)
    const deniedStatus = await getStatus2(unauthorizedEvent);
    expect(deniedStatus).toEqual({ hasKey: false, keyRejected: false, modelGone: false, persistError: null });
    expect(state.decryptSpy).not.toHaveBeenCalled();

    // Authorized get-status still sees the stored key cleanly
    const okStatus = (await getStatus2(authorizedEvent)) as { hasKey: boolean };
    expect(okStatus.hasKey).toBe(true);
  });

  it('threads widenWhenMissing and album cleanly in griffin-claude:get-stored-background IPC (P2-5)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-claude-ipc-bg-'));
    dirs.push(dir);
    state.userDataDir = dir;

    const authorizedEvent = { sender: { id: 1 } };
    const { net } = await import('electron');
    vi.mocked(net.fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                found: true,
                background: 'Album-scoped backstory.',
                notes: [],
                confidence: 'high',
                sources: ['wikipedia.org'],
                title: '',
              }),
            },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 10 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    serveClaude(
      () => null,
      (ev) => (ev as { sender: { id: number } }).sender.id === 1,
    );

    const setKey = state.handlers.get('griffin-claude:set-api-key')!;
    const setEnabled = state.handlers.get('griffin-claude:set-enabled')!;
    const ensureBg = state.handlers.get('griffin-claude:ensure-background')!;
    const getStoredBg = state.handlers.get('griffin-claude:get-stored-background')!;

    await setKey(authorizedEvent, 'sk-ant-bg-test-key');
    await setEnabled(authorizedEvent, true);

    await ensureBg(authorizedEvent, {
      title: 'Blue Bird',
      artist: 'Ikimonogakari',
      album: 'My Song Your Song',
      targetLanguage: 'ko',
      lyrics: ['habataitara'],
      model: CLAUDE_HAIKU,
      widenWhenMissing: false,
      claudeEnabled: true,
    });

    // Matching album + widenWhenMissing=false hits the cache
    const hit = (await getStoredBg(
      authorizedEvent,
      'Blue Bird',
      'Ikimonogakari',
      'ko',
      CLAUDE_HAIKU,
      false,
      'My Song Your Song',
    )) as { background?: string } | null;
    expect(hit?.background).toBe('Album-scoped backstory.');

    // Different widenWhenMissing (true) or missing album misses cleanly
    const missWiden = await getStoredBg(
      authorizedEvent,
      'Blue Bird',
      'Ikimonogakari',
      'ko',
      CLAUDE_HAIKU,
      true,
      'My Song Your Song',
    );
    expect(missWiden).toBeNull();

    // Invalid widenWhenMissing / album types are rejected cleanly
    expect(
      await getStoredBg(authorizedEvent, 'Blue Bird', 'Ikimonogakari', 'ko', CLAUDE_HAIKU, 'yes', 'My Song Your Song'),
    ).toBeNull();
    expect(
      await getStoredBg(authorizedEvent, 'Blue Bird', 'Ikimonogakari', 'ko', CLAUDE_HAIKU, false, 12345),
    ).toBeNull();
  });

  it('rejects non-sk-ant- keys via griffin-claude:set-api-key IPC while preserving existing valid key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-claude-ipc-prefix-'));
    dirs.push(dir);
    state.userDataDir = dir;

    const authorizedEvent = { sender: { id: 1 } };
    serveClaude(
      () => null,
      (ev) => (ev as { sender: { id: number } }).sender.id === 1,
    );

    const setKey = state.handlers.get('griffin-claude:set-api-key')!;
    const getStatus = state.handlers.get('griffin-claude:get-status')!;

    const saved = (await setKey(authorizedEvent, 'sk-ant-api03-test-key-0000')) as {
      ok: boolean;
      status: { hasKey: boolean };
    };
    expect(saved.ok).toBe(true);
    expect(saved.status.hasKey).toBe(true);

    state.encryptSpy.mockClear();
    const rejected = (await setKey(authorizedEvent, 'not-a-valid-anthropic-key-123')) as {
      ok: boolean;
      error?: string;
      status: { hasKey: boolean };
    };
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toBe('invalid_prefix');
    expect(rejected.status.hasKey).toBe(true);
    expect(state.encryptSpy).not.toHaveBeenCalled();

    const status = (await getStatus(authorizedEvent)) as { hasKey: boolean };
    expect(status.hasKey).toBe(true);
  });

  it('guards dual-status, Gemini key channels, and free-tier toggle with fromPage(event) and never exposes raw keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-claude-ipc-dual-'));
    dirs.push(dir);
    state.userDataDir = dir;

    const authorizedEvent = { sender: { id: 1 } };
    const unauthorizedEvent = { sender: { id: 999 } };
    const claudeSecret = ['sk', 'ant', 'api03', 'ipc-claude-secret-1111'].join('-');
    const geminiSecret = ['AIza', 'SyIpcGeminiSecretKey12345678902222'].join('');

    serveClaude(
      () => null,
      (ev) => (ev as { sender: { id: number } }).sender.id === 1,
    );

    const setKey = state.handlers.get('griffin-claude:set-api-key')!;
    const getStatus = state.handlers.get('griffin-claude:get-status')!;
    const getDualStatus = state.handlers.get('griffin-claude:get-dual-status')!;
    const clearKey = state.handlers.get('griffin-claude:clear-api-key')!;
    const setGeminiFreeTier = state.handlers.get('griffin-claude:set-gemini-free-tier')!;

    expect(((await setKey(authorizedEvent, claudeSecret, 'claude')) as { ok: boolean }).ok).toBe(true);
    expect(((await setKey(authorizedEvent, geminiSecret, 'gemini')) as { ok: boolean }).ok).toBe(true);

    // Cross-provider error surfaced via IPC without overwriting existing keys
    const crossErr = (await setKey(authorizedEvent, geminiSecret, 'claude')) as { ok: boolean; error?: string };
    expect(crossErr.ok).toBe(false);
    expect(crossErr.error).toBe('wrong_provider_gemini');

    // Cold reload to prove unauthorized calls NEVER decrypt secrets
    disposeClaude();
    state.decryptSpy.mockClear();
    serveClaude(
      () => null,
      (ev) => (ev as { sender: { id: number } }).sender.id === 1,
    );

    const getDual2 = state.handlers.get('griffin-claude:get-dual-status')!;
    const getStatus2 = state.handlers.get('griffin-claude:get-status')!;
    const setKey2 = state.handlers.get('griffin-claude:set-api-key')!;
    const clearKey2 = state.handlers.get('griffin-claude:clear-api-key')!;
    const setFree2 = state.handlers.get('griffin-claude:set-gemini-free-tier')!;

    expect(await getDual2(unauthorizedEvent)).toEqual({
      claude: { hasKey: false, keyRejected: false, modelGone: false, persistError: null, keyTail: null },
      gemini: { hasKey: false, keyRejected: false, modelGone: false, persistError: null, keyTail: null },
    });
    expect(await getStatus2(unauthorizedEvent, 'gemini')).toEqual({
      hasKey: false,
      keyRejected: false,
      modelGone: false,
      persistError: null,
    });
    expect(await setKey2(unauthorizedEvent, geminiSecret, 'gemini')).toEqual({
      ok: false,
      error: 'unauthorized',
      status: { hasKey: false, keyRejected: false, modelGone: false, persistError: null },
    });
    expect(await clearKey2(unauthorizedEvent, 'gemini')).toBeNull();
    expect(await setFree2(unauthorizedEvent, false)).toBeNull();
    expect(state.decryptSpy).not.toHaveBeenCalled();

    // Authorized dual status returns hasKey + masked tail, ZERO raw key characters
    const dual = (await getDual2(authorizedEvent)) as {
      claude: { hasKey: boolean; keyTail: string | null };
      gemini: { hasKey: boolean; keyTail: string | null };
    };
    expect(dual.claude.hasKey).toBe(true);
    expect(dual.claude.keyTail).toBe('••••1111');
    expect(dual.gemini.hasKey).toBe(true);
    expect(dual.gemini.keyTail).toBe('••••2222');
    expect(JSON.stringify(dual)).not.toContain(claudeSecret);
    expect(JSON.stringify(dual)).not.toContain(geminiSecret);

    // Authorized free-tier toggle updates snapshot cleanly
    const paidSnap = (await setFree2(authorizedEvent, false)) as { geminiFreeTier: boolean };
    expect(paidSnap.geminiFreeTier).toBe(false);

    // Unused variable guard
    expect(getStatus).toBeDefined();
    expect(getDualStatus).toBeDefined();
    expect(clearKey).toBeDefined();
    expect(setGeminiFreeTier).toBeDefined();
  });

  it('scopes reset-usage per provider, syncs active config with fromPage guard, and resolves get-stored-background defaults strictly (P1-05, P1-07, P2-07)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-claude-ipc-l5-'));
    dirs.push(dir);
    state.userDataDir = dir;

    const authorizedEvent = { sender: { id: 1 } };
    const unauthorizedEvent = { sender: { id: 999 } };
    const { net } = await import('electron');

    vi.mocked(net.fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            modelVersion: 'gemini-3.5-flash-lite-001',
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        found: true,
                        background: 'Gemini 3.5 background.',
                        notes: [],
                        confidence: 'high',
                        sources: ['untrusted-model-text'],
                        title: '',
                      }),
                    },
                  ],
                },
                groundingMetadata: {
                  groundingChunks: [
                    { web: { title: 'namu.wiki', uri: 'https://namu.wiki/w/BlueBird' } },
                  ],
                  webSearchQueries: ['Blue Bird'],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                found: true,
                background: 'Claude Haiku background.',
                notes: [],
                confidence: 'high',
                sources: ['wikipedia.org'],
                title: '',
              }),
            },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1000, output_tokens: 500 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    serveClaude(
      () => null,
      (ev) => (ev as { sender: { id: number } }).sender.id === 1,
    );

    const setKey = state.handlers.get('griffin-claude:set-api-key')!;
    const setActiveConfig = state.handlers.get('griffin-claude:set-active-config')!;
    const ensureBg = state.handlers.get('griffin-claude:ensure-background')!;
    const getStoredBg = state.handlers.get('griffin-claude:get-stored-background')!;
    const resetUsage = state.handlers.get('griffin-claude:reset-usage')!;
    const getUsage = state.handlers.get('griffin-claude:get-usage')!;

    await setKey(authorizedEvent, ['sk', 'ant', 'ipc-claude-test-key-0001'].join('-'), 'claude');
    await setKey(authorizedEvent, `AQ.Ab8RN6IpcTestKey_${'a'.repeat(140)}_0002`, 'gemini');

    // P1-07: Unauthorized set-active-config rejected; invalid provider/model mismatch rejected
    expect(
      await setActiveConfig(unauthorizedEvent, {
        enabled: true,
        provider: 'gemini',
        model: GEMINI_35_FLASH_LITE,
        freeTier: false,
        settingsGeneration: 1,
      }),
    ).toBeNull();
    expect(
      await setActiveConfig(authorizedEvent, {
        enabled: true,
        provider: 'gemini',
        model: CLAUDE_HAIKU,
        freeTier: false,
        settingsGeneration: 1,
      }),
    ).toBeNull();

    // Populate Claude background & usage
    await setActiveConfig(authorizedEvent, {
      enabled: true,
      provider: 'claude',
      model: CLAUDE_HAIKU,
      freeTier: false,
      settingsGeneration: 2,
    });
    await ensureBg(authorizedEvent, {
      title: 'Blue Bird',
      artist: 'Ikimonogakari',
      targetLanguage: 'ko',
      lyrics: ['habataitara'],
      provider: 'claude',
      model: CLAUDE_HAIKU,
      claudeEnabled: true,
      settingsGeneration: 2,
    });

    // Switch active config to paid Gemini 3.5 Flash-Lite and populate Gemini background & usage
    await setActiveConfig(authorizedEvent, {
      enabled: true,
      provider: 'gemini',
      model: GEMINI_35_FLASH_LITE,
      freeTier: false,
      settingsGeneration: 3,
    });
    await ensureBg(authorizedEvent, {
      title: 'Blue Bird',
      artist: 'Ikimonogakari',
      targetLanguage: 'ko',
      lyrics: ['habataitara'],
      provider: 'gemini',
      model: GEMINI_35_FLASH_LITE,
      claudeEnabled: true,
      settingsGeneration: 3,
    });

    // P2-07: get-stored-background with provider='gemini' and omitted model MUST hit Gemini 3.5 cache, NOT Claude Haiku!
    const geminiDefaultHit = (await getStoredBg(
      authorizedEvent,
      'Blue Bird',
      'Ikimonogakari',
      'ko',
      undefined,
      true,
      null,
      'gemini',
    )) as { background?: string; sources?: string[] } | null;
    expect(geminiDefaultHit?.background).toBe('Gemini 3.5 background.');
    expect(geminiDefaultHit?.sources).toEqual(['namu.wiki']);

    // P2-07: Mismatched provider/model MUST be rejected before lookup
    expect(
      await getStoredBg(
        authorizedEvent,
        'Blue Bird',
        'Ikimonogakari',
        'ko',
        CLAUDE_HAIKU,
        true,
        null,
        'gemini',
      ),
    ).toBeNull();
    expect(
      await getStoredBg(
        authorizedEvent,
        'Blue Bird',
        'Ikimonogakari',
        'ko',
        GEMINI_35_FLASH_LITE,
        true,
        null,
        'claude',
      ),
    ).toBeNull();

    // P1-05: reset-usage requires explicit provider ('claude' | 'gemini') and resets ONLY that provider
    expect(await resetUsage(unauthorizedEvent, 'gemini')).toBeNull();
    expect(await resetUsage(authorizedEvent)).toBeNull();
    expect(await resetUsage(authorizedEvent, 'all')).toBeNull();

    const beforeReset = (await getUsage(authorizedEvent)) as {
      inputTokens: number;
      geminiRequestsToday: number;
    };
    expect(beforeReset.inputTokens).toBeGreaterThan(0);
    expect(beforeReset.geminiRequestsToday).toBe(1);

    const afterGeminiReset = (await resetUsage(authorizedEvent, 'gemini')) as {
      inputTokens: number;
      geminiRequestsToday: number;
      geminiPaidUsd: number;
    };
    expect(afterGeminiReset.geminiRequestsToday).toBe(0);
    expect(afterGeminiReset.geminiPaidUsd).toBe(0);
    // Claude ledger untouched!
    expect(afterGeminiReset.inputTokens).toBe(beforeReset.inputTokens);
  });

  it('accepts legacy claude-sonnet-5-5 in set-active-config and get-status and normalizes to claude-sonnet-5-6', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-claude-ipc-sonnet56-'));
    dirs.push(dir);
    state.userDataDir = dir;

    const authorizedEvent = { sender: { id: 1 } };
    const { net } = await import('electron');
    vi.mocked(net.fetch).mockResolvedValue(
      new Response('{"type":"error","error":{"type":"not_found_error","message":"model: claude-sonnet-5-6"}}', {
        status: 404,
      }),
    );

    serveClaude(
      () => null,
      (ev) => (ev as { sender: { id: number } }).sender.id === 1,
    );

    const setKey = state.handlers.get('griffin-claude:set-api-key')!;
    const setActiveConfig = state.handlers.get('griffin-claude:set-active-config')!;
    const getStatus = state.handlers.get('griffin-claude:get-status')!;
    const translate = state.handlers.get('griffin-claude:translate')!;

    await setKey(authorizedEvent, ['sk', 'ant', 'test', 'ipc-sonnet56-key-1234'].join('-'));
    const synced = (await setActiveConfig(authorizedEvent, {
      enabled: true,
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      freeTier: false,
      settingsGeneration: 2,
    })) as { model: string } | null;
    expect(synced?.model).toBe('claude-sonnet-5-6');

    const res = (await translate(authorizedEvent, {
      trackId: 'tr-ipc-55',
      slots: [{ lineIndex: 0, background: false, text: 'Hello', sectionHeader: false }],
      targetLanguage: 'ko',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      speech: 'auto',
      mode: 'natural',
      sonnetStandIn: false,
      claudeEnabled: true,
      settingsGeneration: 2,
    })) as { ok: boolean; failure?: string };
    expect(res.ok).toBe(false);
    expect(res.failure).toBe('MODEL_GONE');

    // Both 5.6 and legacy 5.5 status queries see modelGone for Sonnet
    const status56 = (await getStatus(authorizedEvent, 'claude', 'claude-sonnet-5-6')) as { modelGone: boolean };
    const status55 = (await getStatus(authorizedEvent, 'claude', 'claude-sonnet-5-5')) as { modelGone: boolean };
    const statusHaiku = (await getStatus(authorizedEvent, 'claude', 'claude-haiku-5-5')) as { modelGone: boolean };
    expect(status56.modelGone).toBe(true);
    expect(status55.modelGone).toBe(true);
    expect(statusHaiku.modelGone).toBe(false);
  });

  it('accepts the Gemini 4 models over IPC and never lets free-tier Neon reach the network', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-claude-ipc-gemini4-'));
    dirs.push(dir);
    state.userDataDir = dir;
    const { net } = await import('electron');
    vi.mocked(net.fetch).mockReset();
    const event = { sender: { id: 1 } };
    serveClaude(
      () => null,
      (ev) => (ev as { sender: { id: number } }).sender.id === 1,
    );
    const call = (channel: string, ...args: unknown[]) => state.handlers.get(`griffin-claude:${channel}`)!(event, ...args);
    await call('set-api-key', `AQ.Ab8RN6IpcTestKey_${'a'.repeat(140)}_0003`, 'gemini');

    const config = { enabled: true, provider: 'gemini', settingsGeneration: 1 };
    expect(await call('set-active-config', { ...config, model: GEMINI_HELIUM, freeTier: true })).toMatchObject({
      model: GEMINI_HELIUM,
      freeTier: true,
    });
    expect(await call('set-active-config', { ...config, model: 'gemini-4-carbon', freeTier: false })).toBeNull();
    expect(await call('set-active-config', { ...config, model: GEMINI_4_NEON, freeTier: true })).toMatchObject({
      model: GEMINI_35_FLASH_LITE,
      freeTier: true,
    });

    // Neon is active on the paid tier, then only the free-tier channel is toggled.
    expect(await call('set-active-config', { ...config, model: GEMINI_4_NEON, freeTier: false })).toMatchObject({
      model: GEMINI_4_NEON,
      freeTier: false,
    });
    await call('set-gemini-free-tier', true);
    const req = { title: '발묘', artist: 'A', provider: 'gemini', model: GEMINI_4_NEON, settingsGeneration: 1 };
    expect(await call('native-name', req)).toEqual({ kind: 'unavailable', retryLater: false });
    expect(net.fetch).not.toHaveBeenCalled();
    expect(await call('get-usage')).toMatchObject({ geminiRequestsToday: 0, geminiPaidUsd: 0 });
  });
});
