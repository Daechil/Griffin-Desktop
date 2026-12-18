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
import { CLAUDE_HAIKU } from './claudeUsage';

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
});
