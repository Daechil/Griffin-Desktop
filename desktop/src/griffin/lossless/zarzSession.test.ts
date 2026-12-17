import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LosslessManager } from './losslessManager';
import { QobuzProvider, TidalProvider } from './losslessProviders';
import { LosslessConfigStore, type SafeStorageLike } from './losslessStore';
import { VerificationRequiredError, ZarzError, ZarzTimeoutError } from './zarzProtocol';
import { ZarzSession, type ZarzFetch, type ZarzSessionStorage } from './zarzSession';

function memoryStorage(initial: Record<string, string> = {}): ZarzSessionStorage & { data: Record<string, string | null> } {
  const data: Record<string, string | null> = { ...initial };
  return {
    data,
    read: (key) => data[key] ?? null,
    write: (key, value) => {
      data[key] = value;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const makeRecord = (expiresAt: string, installId = 'inst_keep_123') =>
  JSON.stringify({
    install_id: installId,
    session_id: 'sess_1',
    session_secret: 'sec_1',
    expires_at: expiresAt,
  });

describe('ZarzSession', () => {
  it('skips refresh when >1h remains and auto-refreshes within 1h of expiry', async () => {
    let nowMs = Date.parse('2026-12-17T10:00:00.000Z');
    const storage = memoryStorage({
      'zarz_session_tidal-web': makeRecord('2026-12-17T12:00:00.000Z'), // 2h remaining
    });
    const fetchMock = vi.fn<ZarzFetch>(async (url) => {
      if (url.endsWith('/session/refresh')) {
        return jsonResponse({
          session_id: 'sess_renewed',
          session_secret: 'sec_renewed',
          expires_at: '2026-12-17T18:00:00.000Z',
        });
      }
      return jsonResponse({ ok: true });
    });

    const session = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      fetchImpl: fetchMock,
      now: () => nowMs,
      sleep: async () => {},
    });

    // 2h remaining -> should NOT refresh
    await session.get('/qbz/track/search?query=a');
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/session/refresh'))).toBe(false);

    // Move to 30m before expiry -> MUST refresh automatically
    nowMs = Date.parse('2026-12-17T11:30:00.000Z');
    await session.get('/qbz/track/search?query=b');
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/session/refresh'))).toBe(true);
    expect(session.expiresAtMs).toBe(Date.parse('2026-12-17T18:00:00.000Z'));
    expect(session.verified).toBe(true);
  });

  it('keeps the existing session intact when refresh fails', async () => {
    const nowMs = Date.parse('2026-12-17T11:30:00.000Z');
    const storage = memoryStorage({
      'zarz_session_tidal-web': makeRecord('2026-12-17T12:00:00.000Z'),
    });
    const fetchMock = vi.fn<ZarzFetch>(async (url) => {
      if (url.endsWith('/session/refresh')) return jsonResponse({ error: 'temp fail' }, 500);
      return jsonResponse({ ticket_id: 'tk_1' });
    });

    const session = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      fetchImpl: fetchMock,
      now: () => nowMs,
      sleep: async () => {},
    });

    const res = await session.post('/tickets', { capability: 'download_ticket' });
    expect(res.ticket_id).toBe('tk_1');
    expect(session.verified).toBe(true);
    expect(session.expired).toBe(false);
    expect(session.expiresAtMs).toBe(Date.parse('2026-12-17T12:00:00.000Z'));
  });

  it('loses session on 401 SESSION_INVALID and 428 VERIFY_REQUIRED while preserving installId and emitting lost once', async () => {
    for (const [status, code] of [
      [401, 'SESSION_INVALID'],
      [428, 'VERIFY_REQUIRED'],
    ] as const) {
      const storage = memoryStorage({
        'zarz_session_qobuz-web': makeRecord('2099-01-01T00:00:00.000Z', 'inst_preserved_42'),
      });
      const fetchMock = vi.fn<ZarzFetch>(async () => jsonResponse({ code, error: 'expired' }, status));
      const session = new ZarzSession({
        appVersion: 'qobuz-web@1.2.21',
        storage,
        fetchImpl: fetchMock,
        now: () => Date.parse('2026-12-17T10:00:00.000Z'),
        sleep: async () => {},
      });
      const lostSpy = vi.fn();
      session.onLost(lostSpy);

      await expect(session.post('/dl/qbz', { id: '1' })).rejects.toBeInstanceOf(VerificationRequiredError);
      expect(lostSpy).toHaveBeenCalledTimes(1);
      expect(session.verified).toBe(false);
      expect(session.expired).toBe(true);
      expect(session.expiresAtMs).toBeNull();
      expect(session.installId).toBe('inst_preserved_42');

      const saved = JSON.parse(storage.data['zarz_session_qobuz-web']!) as Record<string, string>;
      expect(saved.install_id).toBe('inst_preserved_42');
      expect(saved.session_id).toBe('');
      expect(saved.session_secret).toBe('');
    }
  });

  it('retries 503 PROVIDER_UNAVAILABLE up to 2 times then succeeds or fails', async () => {
    const storage = memoryStorage({
      'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z'),
    });
    const sleepSpy = vi.fn(async () => {});
    let attempts = 0;
    const fetchSuccessOnThird = vi.fn<ZarzFetch>(async () => {
      attempts++;
      if (attempts <= 2) {
        return jsonResponse({ origin: 'provider', code: 'PROVIDER_UNAVAILABLE', error: 'busy' }, 503);
      }
      return jsonResponse({ data: { ok: true } });
    });

    const session = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      fetchImpl: fetchSuccessOnThird,
      now: () => Date.parse('2026-12-17T10:00:00.000Z'),
      sleep: sleepSpy,
    });

    const ok = await session.post('/dl/tid', { id: '99' });
    expect(ok).toEqual({ data: { ok: true } });
    expect(attempts).toBe(3);
    expect(sleepSpy).toHaveBeenCalledTimes(2);
    expect(sleepSpy).toHaveBeenCalledWith(1500);

    // Fails after 3 consecutive 503s (initial + 2 retries)
    let failAttempts = 0;
    const always503 = vi.fn<ZarzFetch>(async () => {
      failAttempts++;
      return jsonResponse({ origin: 'provider', code: 'PROVIDER_UNAVAILABLE', error: 'still busy' }, 503);
    });
    const session2 = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage: memoryStorage({ 'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z') }),
      fetchImpl: always503,
      now: () => Date.parse('2026-12-17T10:00:00.000Z'),
      sleep: async () => {},
    });

    await expect(session2.post('/dl/tid', { id: '99' })).rejects.toBeInstanceOf(ZarzError);
    expect(failAttempts).toBe(3);
  });

  it('forget() drops the session without emitting lost or marking expired', () => {
    const storage = memoryStorage({
      'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z', 'inst_hand'),
    });
    const session = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      now: () => Date.parse('2026-12-17T10:00:00.000Z'),
    });
    const lostSpy = vi.fn();
    session.onLost(lostSpy);

    expect(session.verified).toBe(true);
    session.forget();

    expect(lostSpy).not.toHaveBeenCalled();
    expect(session.verified).toBe(false);
    expect(session.expired).toBe(false);
    expect(session.expiresAtMs).toBeNull();
    expect(session.installId).toBe('inst_hand');
  });

  it('detects an expired persisted session on startup reload once and rejects calls before hitting the network', async () => {
    const storage = memoryStorage({
      'zarz_session_qobuz-web': makeRecord('2000-01-01T00:00:00.000Z', 'inst_past'),
    });
    const fetchSpy = vi.fn<ZarzFetch>();
    const session = new ZarzSession({
      appVersion: 'qobuz-web@1.2.21',
      storage,
      fetchImpl: fetchSpy,
      now: () => Date.parse('2026-12-17T10:00:00.000Z'),
    });
    const lostSpy = vi.fn();
    session.onLost(lostSpy);

    session.reload();
    session.reload(); // second reload must not emit lost again
    expect(lostSpy).toHaveBeenCalledTimes(1);
    expect(session.verified).toBe(false);
    expect(session.expired).toBe(true);
    expect(session.expiresAtMs).toBeNull();

    await expect(session.get('/qbz/track/search?query=x')).rejects.toBeInstanceOf(VerificationRequiredError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('LosslessConfigStore preserves existing sealed session and sets lastPersistError when safeStorage fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-lossless-store-'));
    try {
      const filePath = join(dir, 'griffin-lossless.json');
      let available = true;
      let throwEncrypt = false;
      const fakeCrypto: SafeStorageLike = {
        isEncryptionAvailable: () => available,
        encryptString: (plain) => {
          if (throwEncrypt) throw new Error('DPAPI failure');
          return Buffer.from(`enc:${plain}`, 'utf8');
        },
        decryptString: (buf) => {
          const text = buf.toString('utf8');
          if (!text.startsWith('enc:')) throw new Error('corrupt');
          return text.slice(4);
        },
      };

      const store = new LosslessConfigStore({ filePath, crypto: fakeCrypto });
      const initialSecret = makeRecord('2099-01-01T00:00:00.000Z');
      store.write('zarz_session_tidal-web', initialSecret);
      expect(store.lastPersistError).toBeNull();
      expect(store.read('zarz_session_tidal-web')).toBe(initialSecret);

      // Verify plaintext secret is NEVER on disk
      const onDisk = readFileSync(filePath, 'utf8');
      expect(onDisk).not.toContain('sec_1');

      // When safeStorage becomes unavailable, previous sealed session MUST be preserved
      available = false;
      store.write('zarz_session_tidal-web', makeRecord('2099-06-01T00:00:00.000Z'));
      expect(store.lastPersistError).toContain('unavailable');

      available = true;
      expect(store.read('zarz_session_tidal-web')).toBe(initialSecret);

      // When encryptString throws, previous sealed session MUST still be preserved
      throwEncrypt = true;
      store.write('zarz_session_tidal-web', makeRecord('2099-07-01T00:00:00.000Z'));
      expect(store.lastPersistError).toContain('Failed to encrypt');

      throwEncrypt = false;
      expect(store.read('zarz_session_tidal-web')).toBe(initialSecret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never leaks raw upstream error body text into ZarzError messages (P1-4)', async () => {
    const storage = memoryStorage({
      'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z'),
    });
    const fetchMock = vi.fn<ZarzFetch>(async () =>
      jsonResponse(
        {
          code: 'BAD_GATEWAY',
          error: 'SECRET_UPSTREAM_BODY X-Zarz-Signature=leaked_sig_12345',
        },
        502,
      ),
    );
    const session = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      fetchImpl: fetchMock,
      now: () => Date.parse('2026-12-17T10:00:00.000Z'),
    });

    let caught: unknown;
    try {
      await session.post('/dl/tid', { id: '42' });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ZarzError);
    expect((caught as Error).message).toContain('HTTP 502');
    expect((caught as Error).message).not.toContain('SECRET_UPSTREAM_BODY');
    expect((caught as Error).message).not.toContain('leaked_sig_12345');
  });

  it('prevents an in-flight completeGrant or refresh from re-saving session after forget() (P1-5)', async () => {
    const nowMs = Date.parse('2026-12-17T11:30:00.000Z');
    const storage = memoryStorage({
      'zarz_session_tidal-web': makeRecord('2026-12-17T12:00:00.000Z'),
    });
    let releaseExchange!: () => void;
    const exchangeGate = new Promise<void>((r) => {
      releaseExchange = r;
    });
    let capturedSignal: AbortSignal | undefined;

    const fetchMock = vi.fn<ZarzFetch>(async (_url, init) => {
      capturedSignal = init.signal as AbortSignal | undefined;
      await exchangeGate;
      // Even if a stubborn transport ignores abort and resolves with a fresh session,
      // ZarzSession MUST refuse to save because generation was incremented by forget().
      return jsonResponse({
        session_id: 'sess_resurrected',
        session_secret: 'sec_resurrected',
        expires_at: '2099-01-01T00:00:00.000Z',
      });
    });

    const session = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      fetchImpl: fetchMock,
      now: () => nowMs,
    });

    const inFlight = session.completeGrant('gr_test_123');
    // Wait a tick for fetchMock to start
    await new Promise((r) => setTimeout(r, 10));
    expect(capturedSignal?.aborted).toBe(false);

    // User disables provider -> forget() aborts request and increments generation
    session.forget();
    expect(capturedSignal?.aborted).toBe(true);

    releaseExchange();
    await expect(inFlight).rejects.toThrow();
    expect(session.verified).toBe(false);
    const persisted = JSON.parse(storage.data['zarz_session_tidal-web']!) as Record<string, string>;
    expect(persisted.session_id).toBe('');
    expect(persisted.session_secret).toBe('');
  });

  it('distinguishes internal call timeout (ZarzTimeoutError) from external cancellation and keeps relayUrl out of snapshots (B4, B9)', async () => {
    const storage = memoryStorage();
    const abortingFetch = vi.fn<ZarzFetch>(async (_url, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          'abort',
          () => {
            const err = new Error('The operation was aborted.');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    });

    // 1) Internal timeout -> throws ZarzTimeoutError (NOT generic AbortError)
    const timedOutSession = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      fetchImpl: abortingFetch,
      callTimeoutMs: 25,
    });
    await expect(timedOutSession.verificationUrl('http://127.0.0.1:40000/session-grant/abc')).rejects.toBeInstanceOf(
      ZarzTimeoutError,
    );

    // 2) External cancellation -> throws AbortError (NOT ZarzTimeoutError)
    const extAbort = new AbortController();
    const cancelledPromise = timedOutSession.verificationUrl(
      'http://127.0.0.1:40000/session-grant/abc',
      extAbort.signal,
    );
    extAbort.abort();
    await expect(cancelledPromise).rejects.toMatchObject({ name: 'AbortError' });

    // 3) LosslessManager: keeps nonce-bearing relayUrl strictly in Main (hasRelayUrl boolean only) and enters error state on ZarzTimeoutError
    const dir = mkdtempSync(join(tmpdir(), 'griffin-lossless-b4-b9-'));
    try {
      const configStore = new LosslessConfigStore({
        filePath: join(dir, 'lossless.json'),
        crypto: {
          isEncryptionAvailable: () => true,
          encryptString: (s) => Buffer.from(s, 'utf8'),
          decryptString: (b) => b.toString('utf8'),
        },
      });
      const copied: string[] = [];
      const opened: string[] = [];
      const tidalProvider = new TidalProvider({ session: timedOutSession, fetchImpl: abortingFetch });
      const qobuzProvider = new QobuzProvider({ session: timedOutSession, fetchImpl: abortingFetch });

      let rejectRun!: (err: unknown) => void;
      const mgr = new LosslessManager({
        store: configStore,
        tidal: tidalProvider,
        qobuz: qobuzProvider,
        openExternal: async (url) => {
          opened.push(url);
        },
        copyText: (text) => {
          copied.push(text);
          return true;
        },
        verifyRunner: async ({ onRelayReady, onStage }) => {
          onRelayReady('http://127.0.0.1:47291/?t=secret-nonce-xyz');
          onStage('WAITING_BROWSER');
          return await new Promise((_resolve, reject) => {
            rejectRun = reject;
          });
        },
      });

      mgr.setEnabled('tidal', true);
      await new Promise((r) => setTimeout(r, 10));

      const snap = mgr.snapshot();
      expect(snap.pending?.hasRelayUrl).toBe(true);
      expect(JSON.stringify(snap)).not.toContain('secret-nonce-xyz');
      expect(mgr.copyRelayUrl()).toBe(true);
      expect(copied).toEqual(['http://127.0.0.1:47291/?t=secret-nonce-xyz']);
      expect(await mgr.reopenBrowser()).toBe(true);
      expect(opened).toEqual(['http://127.0.0.1:47291/?t=secret-nonce-xyz']);

      // Simulate internal 30s timeout -> must populate pending.error so LosslessVerifyHost renders Retry!
      rejectRun(new ZarzTimeoutError('Verification request timed out'));
      await new Promise((r) => setTimeout(r, 10));

      const failedSnap = mgr.snapshot();
      expect(failedSnap.pending).not.toBeNull();
      expect(failedSnap.pending?.error).toBeTruthy();
      expect(failedSnap.pending?.hasRelayUrl).toBe(false);
      mgr.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
