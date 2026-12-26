import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LosslessManager } from './losslessManager';
import { QobuzProvider, TidalProvider } from './losslessProviders';
import { LosslessConfigStore, type SafeStorageLike } from './losslessStore';
import {
  BrokerThrottle,
  VerificationRequiredError,
  ZarzError,
  ZarzTimeoutError,
  sharedBrokerThrottle,
} from './zarzProtocol';
import {
  BOOTSTRAP_COOLDOWN_MS,
  EARLY_RENEW_INTERVAL_MS,
  REFUSAL_COOLDOWN_MS,
  ZarzSession,
  type ZarzFetch,
  type ZarzSessionStorage,
} from './zarzSession';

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

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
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
  afterEach(() => {
    sharedBrokerThrottle.reset(true);
  });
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

  it('detects an expired persisted session on startup reload, tries silent bootstrap once, and drops on rejection', async () => {
    const storage = memoryStorage({
      'zarz_session_qobuz-web': makeRecord('2000-01-01T00:00:00.000Z', 'inst_past'),
    });
    const fetchSpy = vi.fn<ZarzFetch>(async (url) => {
      if (url.includes('/bootstrap')) return jsonResponse({ code: 'VERIFY_REQUIRED' }, 403);
      return jsonResponse({}, 404);
    });
    const session = new ZarzSession({
      appVersion: 'qobuz-web@1.2.21',
      storage,
      fetchImpl: fetchSpy,
      now: () => Date.parse('2026-12-17T10:00:00.000Z'),
    });
    const lostSpy = vi.fn();
    session.onLost(lostSpy);

    session.reload();
    expect(session.expiresAtMs).toBeNull();
    await vi.waitFor(() => expect(lostSpy).toHaveBeenCalledTimes(1));
    session.reload(); // second reload must not emit lost again
    expect(lostSpy).toHaveBeenCalledTimes(1);
    expect(session.verified).toBe(false);
    expect(session.expired).toBe(true);
    expect(session.expiresAtMs).toBeNull();

    const callsAfterReload = fetchSpy.mock.calls.length;
    expect(callsAfterReload).toBe(1);
    await expect(session.get('/qbz/track/search?query=x')).rejects.toBeInstanceOf(VerificationRequiredError);
    expect(fetchSpy).toHaveBeenCalledTimes(callsAfterReload);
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

      mgr.setAuthMode('external');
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

  it('sends Mornye/$appVersion as the default broker User-Agent', async () => {
    const seenUa: string[] = [];
    const fetchMock = vi.fn<ZarzFetch>(async (_url, init) => {
      seenUa.push((init.headers as Record<string, string>)['User-Agent'] ?? '');
      return jsonResponse({ ok: true });
    });
    const tidal = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage: memoryStorage({ 'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z') }),
      fetchImpl: fetchMock,
      now: () => Date.parse('2026-12-18T10:00:00.000Z'),
    });
    const qobuz = new ZarzSession({
      appVersion: 'qobuz-web@1.2.21',
      storage: memoryStorage({ 'zarz_session_qobuz-web': makeRecord('2099-01-01T00:00:00.000Z') }),
      fetchImpl: fetchMock,
      now: () => Date.parse('2026-12-18T10:00:00.000Z'),
    });

    await tidal.post('/tickets', { capability: 'download_ticket' });
    await qobuz.get('/qbz/track/search?query=test');
    expect(seenUa).toEqual(['Mornye/tidal-web@1.2.5', 'Mornye/qobuz-web@1.2.21']);
  });

  it('retries short <=10s 429s up to 2 times and Fails-Fast >10s 429s across shared Tidal+Qobuz throttle', async () => {
    let nowMs = Date.parse('2026-12-18T10:00:00.000Z');
    const sleeps: number[] = [];
    const throttle = new BrokerThrottle({
      nowMs: () => nowMs,
      sleepMs: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
    });

    // 1) Short 429 (<=10s) retries twice and succeeds on 3rd attempt
    let shortCalls = 0;
    const shortFetch = vi.fn<ZarzFetch>(async () => {
      shortCalls++;
      if (shortCalls <= 2) {
        return jsonResponse({ code: 'RATE_LIMITED', retry_after_seconds: 2 }, 429);
      }
      return jsonResponse({ ticket_id: 'tk_after_retry' });
    });
    const tidal = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage: memoryStorage({ 'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z') }),
      fetchImpl: shortFetch,
      now: () => nowMs,
      throttle,
    });
    const ok = await tidal.post('/tickets', { capability: 'download_ticket' });
    expect(ok.ticket_id).toBe('tk_after_retry');
    expect(shortCalls).toBe(3);
    expect(sleeps).toEqual([2_000, 2_000]);

    // 2) Long 429 (>10s) Fails-Fast on Tidal AND immediately blocks Qobuz via shared throttle
    sleeps.length = 0;
    const longTidalFetch = vi.fn<ZarzFetch>(async () =>
      jsonResponse({ code: 'TOO_MANY_REQUESTS' }, 429, { 'Retry-After': '45' }),
    );
    const qobuzFetch = vi.fn<ZarzFetch>(async () => jsonResponse({ tracks: { items: [] } }));
    const tidal2 = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage: memoryStorage({ 'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z') }),
      fetchImpl: longTidalFetch,
      now: () => nowMs,
      throttle,
    });
    const qobuz = new ZarzSession({
      appVersion: 'qobuz-web@1.2.21',
      storage: memoryStorage({ 'zarz_session_qobuz-web': makeRecord('2099-01-01T00:00:00.000Z') }),
      fetchImpl: qobuzFetch,
      now: () => nowMs,
      throttle,
    });

    await expect(tidal2.post('/dl/tid', { id: '1' })).rejects.toMatchObject({
      name: 'ZarzError',
      status: 429,
      rateLimited: true,
      retryAfterSeconds: 45,
    });
    expect(sleeps).toEqual([]);

    // Qobuz shares the exact same throttle -> Fails-Fast without touching network
    await expect(qobuz.get('/qbz/track/search?query=a')).rejects.toMatchObject({
      name: 'ZarzError',
      status: 429,
      rateLimited: true,
    });
    expect(qobuzFetch).not.toHaveBeenCalled();

    // Advance into the final 4s tail: background (foreground: false) skips immediately, foreground waits
    nowMs += 41_000;
    await expect(qobuz.get('/qbz/track/search?query=bg', { foreground: false })).rejects.toMatchObject({
      status: 429,
      rateLimited: true,
    });
    expect(qobuzFetch).not.toHaveBeenCalled();

    const fgRes = await qobuz.get('/qbz/track/search?query=fg', { foreground: true });
    expect(fgRes).toEqual({ tracks: { items: [] } });
    expect(sleeps).toEqual([4_000]);
    expect(qobuzFetch).toHaveBeenCalledTimes(1);
  });

  it('enforces origin filter (provider does not drop session) and drops immediately when challengeUrl is present', async () => {
    const nowMs = Date.parse('2026-12-18T10:00:00.000Z');
    const storage = memoryStorage({
      'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z'),
    });
    let mode: 'provider401' | 'gatewayChallenge' = 'provider401';
    const fetchMock = vi.fn<ZarzFetch>(async () => {
      if (mode === 'provider401') {
        return jsonResponse({ origin: 'provider', code: 'SESSION_INVALID' }, 401);
      }
      return jsonResponse(
        {
          origin: 'gateway',
          code: 'VERIFY_REQUIRED',
          challenge_url: 'https://api.zarz.moe/v2/challenge?id=ch_now',
        },
        428,
      );
    });
    const session = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      fetchImpl: fetchMock,
      now: () => nowMs,
      throttle: new BrokerThrottle({ nowMs: () => nowMs }),
    });
    const lostSpy = vi.fn();
    session.onLost(lostSpy);

    // origin=provider must throw ZarzError and NOT drop session
    await expect(session.post('/dl/tid', { id: '1' })).rejects.toBeInstanceOf(ZarzError);
    expect(session.verified).toBe(true);
    expect(lostSpy).not.toHaveBeenCalled();

    // gateway rejection with challenge_url drops session immediately without attempting refresh/bootstrap
    mode = 'gatewayChallenge';
    const callsBefore = fetchMock.mock.calls.length;
    await expect(session.post('/dl/tid', { id: '1' })).rejects.toMatchObject({
      name: 'VerificationRequiredError',
      url: 'https://api.zarz.moe/v2/challenge?id=ch_now',
    });
    expect(fetchMock.mock.calls.length - callsBefore).toBe(1);
    expect(session.verified).toBe(false);
    expect(lostSpy).toHaveBeenCalledTimes(1);
  });

  it('recovers 1st rejection (403 REQUEST_AUTH_INVALID) via forced refresh and drops on confirmed 2nd rejection', async () => {
    const nowMs = Date.parse('2026-12-18T10:00:00.000Z');
    const storage = memoryStorage({
      'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z'),
    });
    let callCount = 0;
    const fetchMock = vi.fn<ZarzFetch>(async (url, init) => {
      const sessHeader = (init.headers as Record<string, string>)['X-Zarz-Session'];
      if (url.endsWith('/session/refresh')) {
        return jsonResponse({
          session_id: 'sess_rotated',
          session_secret: 'sec_rotated',
          expires_at: '2099-06-01T00:00:00.000Z',
        });
      }
      callCount++;
      if (sessHeader === 'sess_1') {
        return jsonResponse({ origin: 'gateway', code: 'REQUEST_AUTH_INVALID' }, 403);
      }
      return jsonResponse({ data: { recovered: true } });
    });

    const session = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      fetchImpl: fetchMock,
      now: () => nowMs,
      throttle: new BrokerThrottle({ nowMs: () => nowMs }),
    });
    const lostSpy = vi.fn();
    session.onLost(lostSpy);

    const res = await session.post('/dl/tid', { id: '55' });
    expect(res).toEqual({ data: { recovered: true } });
    expect(callCount).toBe(2);
    expect(session.verified).toBe(true);
    expect(lostSpy).not.toHaveBeenCalled();

    // Confirmed 2nd rejection even after refresh rotates -> drops session
    const alwaysRejectFetch = vi.fn<ZarzFetch>(async (url) => {
      if (url.endsWith('/session/refresh')) {
        return jsonResponse({
          session_id: 'sess_rot2',
          session_secret: 'sec_rot2',
          expires_at: '2099-06-01T00:00:00.000Z',
        });
      }
      return jsonResponse({ origin: 'gateway', code: 'SESSION_INVALID' }, 401);
    });
    const session2 = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage: memoryStorage({ 'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z') }),
      fetchImpl: alwaysRejectFetch,
      now: () => nowMs,
      throttle: new BrokerThrottle({ nowMs: () => nowMs }),
    });
    const lostSpy2 = vi.fn();
    session2.onLost(lostSpy2);

    await expect(session2.post('/dl/tid', { id: '55' })).rejects.toBeInstanceOf(VerificationRequiredError);
    expect(lostSpy2).toHaveBeenCalledTimes(1);
    expect(session2.verified).toBe(false);
  });

  it('uses concurrent credential rotation fast-path without triggering extra refresh/bootstrap', async () => {
    const nowMs = Date.parse('2026-12-18T10:00:00.000Z');
    const storage = memoryStorage({
      'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z'),
    });
    let refreshCalls = 0;
    let releaseCallA!: () => void;
    const callAGate = new Promise<void>((r) => {
      releaseCallA = r;
    });

    const fetchMock = vi.fn<ZarzFetch>(async (url, init) => {
      const sessHeader = (init.headers as Record<string, string>)['X-Zarz-Session'];
      if (url.endsWith('/session/refresh')) {
        refreshCalls++;
        return jsonResponse({
          session_id: 'sess_concurrent_new',
          session_secret: 'sec_concurrent_new',
          expires_at: '2099-06-01T00:00:00.000Z',
        });
      }
      if (sessHeader === 'sess_1') {
        await callAGate;
        return jsonResponse({ origin: 'gateway', code: 'SESSION_INVALID' }, 401);
      }
      return jsonResponse({ ok: true, used: sessHeader });
    });

    const session = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      fetchImpl: fetchMock,
      now: () => nowMs,
      throttle: new BrokerThrottle({ nowMs: () => nowMs }),
    });

    // Start call with old credentials, then concurrently rotate credentials via renewNow()
    const inFlightCall = session.post('/dl/tid', { id: '77' });
    await new Promise((r) => setTimeout(r, 10));
    expect(await session.renewNow()).toBe(Date.parse('2099-06-01T00:00:00.000Z'));
    expect(refreshCalls).toBe(1);

    // Release old call's 401 -> must see credentials already rotated and retry directly without another refresh
    releaseCallA();
    const res = await inFlightCall;
    expect(res).toEqual({ ok: true, used: 'sess_concurrent_new' });
    expect(refreshCalls).toBe(1);
  });

  it('falls back to silent /v2/bootstrap on rejected refresh, preserves session on transient error, and enforces 2s bootstrap cooldown', async () => {
    let nowMs = Date.parse('2026-12-18T10:00:00.000Z');
    const storage = memoryStorage({
      'zarz_session_qobuz-web': makeRecord('2099-01-01T00:00:00.000Z'),
    });
    let bootstrapMode: 'transient500' | 'recover' = 'transient500';
    let bootstrapCalls = 0;

    const fetchMock = vi.fn<ZarzFetch>(async (url, init) => {
      const sessHeader = (init.headers as Record<string, string>)['X-Zarz-Session'];
      if (url.endsWith('/session/refresh')) {
        return jsonResponse({ origin: 'gateway', code: 'SESSION_INVALID' }, 401);
      }
      if (url.includes('/bootstrap?')) {
        bootstrapCalls++;
        if (bootstrapMode === 'transient500') {
          return jsonResponse({ code: 'INTERNAL_ERROR' }, 500);
        }
        return jsonResponse({
          session_id: 'sess_bootstrapped',
          session_secret: 'sec_bootstrapped',
          expires_at: '2099-09-01T00:00:00.000Z',
        });
      }
      if (sessHeader === 'sess_bootstrapped') {
        return jsonResponse({ tracks: { items: [{ id: '1' }] } });
      }
      return jsonResponse({ origin: 'gateway', code: 'SESSION_INVALID' }, 401);
    });

    const session = new ZarzSession({
      appVersion: 'qobuz-web@1.2.21',
      storage,
      fetchImpl: fetchMock,
      now: () => nowMs,
      throttle: new BrokerThrottle({ nowMs: () => nowMs }),
    });
    const lostSpy = vi.fn();
    session.onLost(lostSpy);

    // 1) Transient 500 on silent /bootstrap -> preserves stored session (does NOT call lose())
    await expect(session.get('/qbz/track/search?query=a')).rejects.toBeInstanceOf(ZarzError);
    expect(bootstrapCalls).toBe(1);
    expect(session.verified).toBe(true);
    expect(lostSpy).not.toHaveBeenCalled();

    // 2) Within 2s cooldown -> blocks repeated /bootstrap call and still preserves session
    nowMs += BOOTSTRAP_COOLDOWN_MS - 500;
    await expect(session.get('/qbz/track/search?query=b')).rejects.toBeInstanceOf(ZarzError);
    expect(bootstrapCalls).toBe(1);
    expect(session.verified).toBe(true);

    // 3) After 2s cooldown expires -> silent /bootstrap runs and recovers cleanly
    nowMs += 600;
    bootstrapMode = 'recover';
    const recovered = await session.get('/qbz/track/search?query=c');
    expect(bootstrapCalls).toBe(2);
    expect(recovered).toEqual({ tracks: { items: [{ id: '1' }] } });
    expect(session.verified).toBe(true);
    expect(lostSpy).not.toHaveBeenCalled();
  });

  it('never resurrects a session if forget() runs during in-flight silent bootstrap recovery', async () => {
    const nowMs = Date.parse('2026-12-18T10:00:00.000Z');
    const storage = memoryStorage({
      'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z'),
    });
    let releaseBootstrap!: () => void;
    const bootstrapGate = new Promise<void>((r) => {
      releaseBootstrap = r;
    });
    const fetchMock = vi.fn<ZarzFetch>(async (url) => {
      if (url.endsWith('/session/refresh')) {
        return jsonResponse({ origin: 'gateway', code: 'SESSION_INVALID' }, 401);
      }
      if (url.includes('/bootstrap?')) {
        await bootstrapGate;
        return jsonResponse({
          session_id: 'sess_zombie',
          session_secret: 'sec_zombie',
          expires_at: '2099-01-01T00:00:00.000Z',
        });
      }
      return jsonResponse({ origin: 'gateway', code: 'SESSION_INVALID' }, 401);
    });

    const session = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      fetchImpl: fetchMock,
      now: () => nowMs,
      throttle: new BrokerThrottle({ nowMs: () => nowMs }),
    });

    const pendingCall = session.post('/dl/tid', { id: '1' });
    await new Promise((r) => setTimeout(r, 15));

    session.forget();
    releaseBootstrap();
    await expect(pendingCall).rejects.toBeInstanceOf(VerificationRequiredError);
    expect(session.verified).toBe(false);
    const persisted = JSON.parse(storage.data['zarz_session_tidal-web']!) as Record<string, string>;
    expect(persisted.session_id).toBe('');
  });

  it('Fails-Fast immediately on 503 PROVIDER_UNAVAILABLE with Retry-After > 3s, retryable=false, or non-same_operation retry_mode', async () => {
    const nowMs = Date.parse('2026-12-18T10:00:00.000Z');
    const cases: Array<{ body: Record<string, unknown>; headers?: Record<string, string> }> = [
      { body: { origin: 'provider', code: 'PROVIDER_UNAVAILABLE' }, headers: { 'Retry-After': '4' } },
      { body: { origin: 'provider', code: 'PROVIDER_UNAVAILABLE', retryable: false } },
      { body: { origin: 'provider', code: 'PROVIDER_UNAVAILABLE', retry_mode: 'rebootstrap' } },
    ];
    for (const c of cases) {
      const sleepSpy = vi.fn(async () => {});
      const fetchMock = vi.fn<ZarzFetch>(async () => jsonResponse(c.body, 503, c.headers ?? {}));
      const session = new ZarzSession({
        appVersion: 'tidal-web@1.2.5',
        storage: memoryStorage({ 'zarz_session_tidal-web': makeRecord('2099-01-01T00:00:00.000Z') }),
        fetchImpl: fetchMock,
        now: () => nowMs,
        sleep: sleepSpy,
        throttle: new BrokerThrottle({ nowMs: () => nowMs }),
      });
      await expect(session.post('/dl/tid', { id: '1' })).rejects.toBeInstanceOf(ZarzError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sleepSpy).not.toHaveBeenCalled();
    }
  });

  it('detaches single-flight refresh() from caller AbortSignal so token rotation persists, while forget() still aborts it', async () => {
    const nowMs = Date.parse('2026-12-18T10:00:00.000Z');
    const storage = memoryStorage({
      'zarz_session_tidal-web': makeRecord('2026-12-18T10:30:00.000Z'),
    });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((r) => {
      releaseRefresh = r;
    });
    let refreshSignal: AbortSignal | undefined;
    let refreshCalls = 0;

    const fetchMock = vi.fn<ZarzFetch>(async (_url, init) => {
      refreshCalls++;
      refreshSignal = init.signal as AbortSignal | undefined;
      await refreshGate;
      return jsonResponse({
        session_id: 'sess_detached_ok',
        session_secret: 'sec_detached_ok',
        expires_at: '2026-12-18T18:00:00.000Z',
      });
    });

    const session = new ZarzSession({
      appVersion: 'tidal-web@1.2.5',
      storage,
      fetchImpl: fetchMock,
      now: () => nowMs,
      throttle: new BrokerThrottle({ nowMs: () => nowMs }),
    });

    const callerAbort = new AbortController();
    const p1 = session.renewNow(callerAbort.signal);
    const p2 = session.renewNow(); // joins single-flight refreshInFlight
    await new Promise((r) => setTimeout(r, 10));

    // Caller cancels -> p1 rejects with AbortError, but fetch's internal signal is NOT aborted!
    callerAbort.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(refreshSignal?.aborted).toBe(false);
    expect(refreshCalls).toBe(1);

    // Release fetch -> detached rotation completes and persists to storage!
    releaseRefresh();
    expect(await p2).toBe(Date.parse('2026-12-18T18:00:00.000Z'));
    expect(session.expiresAtMs).toBe(Date.parse('2026-12-18T18:00:00.000Z'));
    const persisted = JSON.parse(storage.data['zarz_session_tidal-web']!) as Record<string, string>;
    expect(persisted.session_id).toBe('sess_detached_ok');
  });

  it('enforces 1-hour per-provider throttle on renewEarly(), swallows transient errors, and wires LosslessManager startup/focus hooks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-renew-early-'));
    try {
      let nowMs = Date.parse('2026-12-18T10:00:00.000Z');
      const throttle = new BrokerThrottle({ nowMs: () => nowMs });
      const store = new LosslessConfigStore({
        filePath: join(dir, 'lossless.json'),
        crypto: {
          isEncryptionAvailable: () => true,
          encryptString: (s) => Buffer.from(s, 'utf8'),
          decryptString: (b) => b.toString('utf8'),
        },
      });
      store.setProviderEnabled('tidal', true);
      store.setProviderEnabled('qobuz', true);
      store.write('zarz_session_tidal-web', makeRecord('2026-12-18T20:00:00.000Z'));
      store.write('zarz_session_qobuz-web', makeRecord('2026-12-18T20:00:00.000Z'));

      let tidalRefreshes = 0;
      let qobuzRefreshes = 0;
      const tidalSession = new ZarzSession({
        appVersion: 'tidal-web@1.2.5',
        storage: store,
        now: () => nowMs,
        throttle,
        canPersist: () => store.providerConfig('tidal').enabled,
        fetchImpl: async () => {
          tidalRefreshes++;
          return jsonResponse({
            session_id: `sess_t_${tidalRefreshes}`,
            session_secret: `sec_t_${tidalRefreshes}`,
            expires_at: new Date(nowMs + 12 * 3_600_000).toISOString(),
          });
        },
      });
      const qobuzSession = new ZarzSession({
        appVersion: 'qobuz-web@1.2.21',
        storage: store,
        now: () => nowMs,
        throttle,
        canPersist: () => store.providerConfig('qobuz').enabled,
        fetchImpl: async () => {
          qobuzRefreshes++;
          // Simulate transient 503 error -> renewEarly must swallow and preserve session
          return jsonResponse({ code: 'INTERNAL_ERROR' }, 503);
        },
      });

      const mgr = new LosslessManager({
        store,
        tidal: new TidalProvider({ session: tidalSession }),
        qobuz: new QobuzProvider({ session: qobuzSession }),
        verifyRunner: async () => ({ silent: true }),
        openExternal: async () => {},
        copyText: () => true,
        now: () => nowMs,
        checkIntervalMs: 60 * 60_000,
      });

      // start() triggers renewEarlyAll() once per provider
      mgr.start();
      await new Promise((r) => setTimeout(r, 25));
      expect(tidalRefreshes).toBe(1);
      expect(qobuzRefreshes).toBe(1);
      // Qobuz transient error preserved session intact
      expect(qobuzSession.verified).toBe(true);

      // Repeated focus events within 1 hour produce ZERO redundant broker calls (even with autoVerify=false)
      mgr.onWindowFocus();
      mgr.onWindowFocus();
      await new Promise((r) => setTimeout(r, 25));
      expect(tidalRefreshes).toBe(1);
      expect(qobuzRefreshes).toBe(1);

      // After 1 hour elapses, window focus triggers renewEarly() again
      nowMs += EARLY_RENEW_INTERVAL_MS;
      mgr.onWindowFocus();
      await new Promise((r) => setTimeout(r, 25));
      expect(tidalRefreshes).toBe(2);
      expect(qobuzRefreshes).toBe(2);

      mgr.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks opaque 403 refusals on /session/refresh and /tickets only, ignores /dl/* 403 and search 2xx, and keeps 429 V2_BUSY retry seconds', async () => {
    let nowMs = Date.parse('2026-12-23T02:00:00.000Z');
    const storage = memoryStorage({
      'zarz_session_qobuz-web': makeRecord('2026-12-23T08:00:00.000Z'),
    });
    const throttle = new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} });
    let nextReply: () => Response | Promise<Response> = () => jsonResponse({ ok: true });
    const fetchMock = vi.fn<ZarzFetch>(async () => nextReply());

    const session = new ZarzSession({
      appVersion: 'qobuz-web@1.2.21',
      storage,
      fetchImpl: fetchMock,
      now: () => nowMs,
      sleep: async () => {},
      throttle,
    });
    const lost = vi.fn();
    session.onLost(lost);

    // /dl/* opaque 403 twice in a row MUST NOT trigger refusal (Rule 1)
    nextReply = () => jsonResponse({ error: 'Forbidden' }, 403);
    await expect(session.post('/dl/qbz', { id: '1' })).rejects.toThrow(/HTTP 403 for \/dl\/qbz/);
    await expect(session.post('/dl/qbz', { id: '2' })).rejects.toThrow(/HTTP 403 for \/dl\/qbz/);
    expect(session.isRefused()).toBe(false);

    // 1st opaque 403 on /session/refresh -> count = 1, not refused yet
    nextReply = () => jsonResponse({ error: 'Forbidden' }, 403);
    expect(await session.renewEarly()).toBe(false);
    expect(session.isRefused()).toBe(false);

    // 2xx from search MUST NOT reset the refusal count (Rule 2)
    nextReply = () => jsonResponse({ tracks: { items: [] } }, 200);
    await session.get('/qbz/track/search?query=test');

    // Transient failures (network, 500, 429 V2_BUSY) neither count nor reset (Rule 2 & Rule 7)
    nextReply = () => Promise.reject(new TypeError('network down'));
    await expect(session.post('/tickets', { provider: 'qbz' })).rejects.toThrow();
    nextReply = () => jsonResponse({ code: 'INTERNAL_ERROR' }, 500);
    await expect(session.post('/tickets', { provider: 'qbz' })).rejects.toThrow(/HTTP 500/);
    nextReply = () =>
      jsonResponse({ error: 'Server busy, retry shortly', code: 'V2_BUSY', retry_after_seconds: 15 }, 429, {
        'Retry-After': '15',
      });
    await expect(session.post('/tickets', { provider: 'qbz' })).rejects.toThrow(
      'HTTP 429 for /tickets [code=V2_BUSY, retryAfter=15s]',
    );
    throttle.reset();
    expect(session.isRefused()).toBe(false);

    // 2nd opaque 403 on /tickets -> enters 30m in-memory refusal without losing session or persisting refusal
    const callsBefore2nd = fetchMock.mock.calls.length;
    nextReply = () => jsonResponse({ error: 'Forbidden' }, 403);
    await expect(session.post('/tickets', { provider: 'qbz' })).rejects.toThrow(/HTTP 403 for \/tickets/);
    expect(session.isRefused()).toBe(true);
    expect(session.refusedUntilMs).toBe(nowMs + REFUSAL_COOLDOWN_MS);
    expect(session.verified).toBe(true);
    expect(session.expired).toBe(false);
    expect(lost).not.toHaveBeenCalled();
    expect(storage.data['zarz_session_qobuz-web']).not.toContain('refused');

    // While refused, broker calls make ZERO fetch requests (Rule 3)
    const callsAtRefusal = fetchMock.mock.calls.length;
    expect(callsAtRefusal).toBe(callsBefore2nd + 1);
    await expect(session.post('/tickets', { provider: 'qbz' })).rejects.toThrow();
    await expect(session.get('/qbz/track/search?query=skip')).rejects.toThrow();
    expect(fetchMock.mock.calls.length).toBe(callsAtRefusal);

    // After 30 minutes pass, refusal clears and a 2xx /tickets resets the counter (Rule 2 & 5)
    nowMs += REFUSAL_COOLDOWN_MS;
    expect(session.isRefused()).toBe(false);
    expect(session.refusedUntilMs).toBeNull();
    nextReply = () => jsonResponse({ error: 'Forbidden' }, 403);
    await expect(session.post('/tickets', { provider: 'qbz' })).rejects.toThrow();
    expect(session.isRefused()).toBe(false);
    nextReply = () => jsonResponse({ ticket_id: 'tk_ok' }, 200);
    await expect(session.post('/tickets', { provider: 'qbz' })).resolves.toEqual({ ticket_id: 'tk_ok' });
    // Count reset -> one more opaque 403 still does NOT refuse
    nextReply = () => jsonResponse({ error: 'Forbidden' }, 403);
    await expect(session.post('/tickets', { provider: 'qbz' })).rejects.toThrow();
    expect(session.isRefused()).toBe(false);
  });

  it('keeps switch/session/expiry intact on refusal, skips scheduled renewals quietly, honors real expiry, and resets on renewNow/verify/toggle (Rules 4 & 5)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-refusal-mgr-'));
    try {
      let nowMs = Date.parse('2026-12-23T02:00:00.000Z');
      const expiryMs = nowMs + 2 * 3_600_000;
      const throttle = new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} });
      const store = new LosslessConfigStore({
        filePath: join(dir, 'griffin-lossless.json'),
        crypto: {
          isEncryptionAvailable: () => true,
          encryptString: (s) => Buffer.from(s, 'utf8'),
          decryptString: (b) => b.toString('utf8'),
        },
      });
      store.setProviderEnabled('qobuz', true);
      store.setAutoVerify(false);
      store.write('zarz_session_qobuz-web', makeRecord(new Date(expiryMs).toISOString()));

      let refreshMode: '403' | '200' = '403';
      let fetchCalls = 0;
      const qobuzFetch = vi.fn<ZarzFetch>(async (url) => {
        fetchCalls++;
        if (url.endsWith('/session/refresh')) {
          return refreshMode === '403'
            ? jsonResponse({ error: 'Forbidden' }, 403)
            : jsonResponse({
                session_id: 'sess_new',
                session_secret: 'sec_new',
                expires_at: new Date(nowMs + 6 * 3_600_000).toISOString(),
              });
        }
        if (url.endsWith('/tickets')) return jsonResponse({ error: 'Forbidden' }, 403);
        if (url.endsWith('/session/exchange')) {
          return jsonResponse({
            session_id: 'sess_verified',
            session_secret: 'sec_verified',
            expires_at: new Date(nowMs + 6 * 3_600_000).toISOString(),
          });
        }
        if (url.includes('/bootstrap')) return jsonResponse({ code: 'VERIFY_REQUIRED' }, 403);
        return jsonResponse({}, 404);
      });

      const tidalSession = new ZarzSession({ appVersion: 'tidal-web@1.2.5', storage: store, now: () => nowMs, throttle });
      const qobuzSession = new ZarzSession({
        appVersion: 'qobuz-web@1.2.21',
        storage: store,
        fetchImpl: qobuzFetch,
        now: () => nowMs,
        throttle,
        canPersist: () => store.providerConfig('qobuz').enabled,
      });
      const notices: Array<{ kind: string; providerId?: string }> = [];
      const verifyRunner = vi.fn(async () => ({ silent: true }));
      const mgr = new LosslessManager({
        store,
        tidal: new TidalProvider({ session: tidalSession }),
        qobuz: new QobuzProvider({ session: qobuzSession, fetchImpl: qobuzFetch }),
        verifyRunner,
        openExternal: async () => {},
        copyText: () => true,
        now: () => nowMs,
        checkIntervalMs: 60 * 60_000,
      });
      mgr.onNotice((n) => notices.push({ kind: n.kind, providerId: n.providerId }));

      // start() wires onLost/onChange and runs startup renewEarly (1st opaque 403); stream /tickets gives 2nd -> refused
      mgr.start();
      await vi.waitFor(() => expect(fetchCalls).toBe(1));
      await expect(mgr.stream('qobuz', '999')).rejects.toThrow('PROVIDER_REFUSED');

      const snap = mgr.snapshot();
      expect(snap.providers.qobuz.enabled).toBe(true);
      expect(snap.providers.qobuz.verified).toBe(true);
      expect(snap.providers.qobuz.expired).toBe(false);
      expect(snap.providers.qobuz.expiresAtMs).toBe(expiryMs);
      expect(snap.providers.qobuz.refusedUntilMs).toBe(nowMs + REFUSAL_COOLDOWN_MS);
      expect(notices).toEqual([]);
      expect(verifyRunner).not.toHaveBeenCalled();

      // Main refuses search/stream/scheduled renewals/reminders quietly with 0 broker calls
      const callsBeforeSkip = fetchCalls;
      expect(await mgr.search('qobuz', 'hello')).toEqual([]);
      expect(await mgr.stream('qobuz', '999')).toBeNull();
      await qobuzSession.renewOrCheck();
      expect(await qobuzSession.renewEarly()).toBe(false);
      await (mgr as unknown as { onReminderFire: (id: 'qobuz', min: number) => Promise<void> }).onReminderFire('qobuz', 30);
      expect(fetchCalls).toBe(callsBeforeSkip);
      expect(notices).toEqual([]);

      // Explicit renewNow while refused makes 1 real call: opaque 403 starts a NEW 30 minutes (Rule 5)
      nowMs += 10 * 60_000;
      await mgr.renewNow('qobuz');
      expect(fetchCalls).toBe(callsBeforeSkip + 1);
      expect(mgr.snapshot().providers.qobuz.refusedUntilMs).toBe(nowMs + REFUSAL_COOLDOWN_MS);

      // Explicit renewNow with 2xx ends refusal (Rule 5)
      refreshMode = '200';
      await mgr.renewNow('qobuz');
      expect(mgr.snapshot().providers.qobuz.refusedUntilMs).toBeNull();
      expect(qobuzSession.isRefused()).toBe(false);

      // Re-enter refusal, then verify completeGrant clears it (Rule 5)
      refreshMode = '403';
      nowMs += EARLY_RENEW_INTERVAL_MS;
      await qobuzSession.renewEarly();
      await expect(mgr.stream('qobuz', '999')).rejects.toThrow('PROVIDER_REFUSED');
      expect(qobuzSession.isRefused()).toBe(true);
      await qobuzSession.completeGrant('gr_fresh');
      expect(qobuzSession.isRefused()).toBe(false);

      // Re-enter refusal, then turning the switch off clears it (Rule 5)
      nowMs += EARLY_RENEW_INTERVAL_MS;
      await qobuzSession.renewEarly();
      await expect(mgr.stream('qobuz', '999')).rejects.toThrow('PROVIDER_REFUSED');
      expect(qobuzSession.isRefused()).toBe(true);
      mgr.setEnabled('qobuz', false);
      expect(qobuzSession.isRefused()).toBe(false);
      expect(mgr.snapshot().providers.qobuz.refusedUntilMs).toBeNull();

      // Re-enable + seed short expiry + enter refusal -> refusal window is respected first; once elapsed, rejected re-grant runs expired flow
      store.setProviderEnabled('qobuz', true);
      const shortExpiry = nowMs + 10 * 60_000;
      store.write('zarz_session_qobuz-web', makeRecord(new Date(shortExpiry).toISOString()));
      qobuzSession.reload();
      await qobuzSession.renewEarly();
      await expect(mgr.stream('qobuz', '999')).rejects.toThrow('PROVIDER_REFUSED');
      expect(qobuzSession.isRefused()).toBe(true);

      notices.length = 0;
      const callsWhileRefused = fetchCalls;
      nowMs = shortExpiry + 1_000;
      await qobuzSession.renewOrCheck();
      expect(fetchCalls).toBe(callsWhileRefused);
      expect(qobuzSession.verified).toBe(true);
      expect(qobuzSession.expired).toBe(false);
      expect(qobuzSession.expiresAtMs).toBeNull();

      nowMs += REFUSAL_COOLDOWN_MS;
      await qobuzSession.renewOrCheck();
      expect(qobuzSession.verified).toBe(false);
      expect(qobuzSession.expired).toBe(true);
      expect(store.providerConfig('qobuz').enabled).toBe(false);
      expect(notices.some((n) => n.kind === 'expired' && n.providerId === 'qobuz')).toBe(true);

      mgr.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
