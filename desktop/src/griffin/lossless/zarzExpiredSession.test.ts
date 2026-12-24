import { describe, expect, it, vi } from 'vitest';
import {
  BOOTSTRAP_COOLDOWN_MS,
  BrokerThrottle,
  EARLY_RENEW_INTERVAL_MS,
  REFUSAL_COOLDOWN_MS,
  ZarzSession,
  type ZarzFetch,
  type ZarzSessionStorage,
} from './zarzSession';
import { VerificationRequiredError, ZarzError } from './zarzProtocol';

function memoryStorage(initial: Record<string, string | null> = {}): ZarzSessionStorage & { data: Record<string, string | null> } {
  const data: Record<string, string | null> = { ...initial };
  return {
    data,
    read: (key) => data[key] ?? null,
    write: (key, value) => {
      if (value === null) delete data[key];
      else data[key] = value;
    },
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function grantBody(expiresAtIso: string, sessionId = 'fixture', sessionSecret = 'fixture-secret') {
  return { session_id: sessionId, session_secret: sessionSecret, expires_at: expiresAtIso };
}

function recordJson(expiresAtIso: string, sessionId = 'fixture', sessionSecret = 'fixture-secret', installId = 'inst-1') {
  return JSON.stringify({
    install_id: installId,
    session_id: sessionId,
    session_secret: sessionSecret,
    expires_at: expiresAtIso,
  });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ZarzSession past-end silent re-grant (Laya bc18d78d)', () => {
  const startIso = '2030-01-01T00:00:00.000Z';
  const endIso = '2030-01-01T02:00:00.000Z';
  const newEndIso = '2030-01-02T02:00:00.000Z';
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  const newEndMs = Date.parse(newEndIso);

  it('reload() starts silent re-grant without blocking and accepts extended grant with same credentials', async () => {
    const nowMs = endMs;
    const bootstrapStarted = deferred();
    const reply = deferred();
    const storage = memoryStorage();
    const fetchImpl = vi.fn<ZarzFetch>(async (url) => {
      expect(url).toContain('/bootstrap');
      bootstrapStarted.resolve();
      await reply.promise;
      return jsonResponse(grantBody(newEndIso));
    });

    const session = new ZarzSession({
      appVersion: 'past-end-launch@1',
      storage,
      fetchImpl,
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    const lostSpy = vi.fn();
    const verifiedHistory: boolean[] = [];
    session.onLost(lostSpy);
    session.onChange(() => verifiedHistory.push(session.verified));

    storage.data['zarz_session_past-end-launch'] = recordJson(endIso);
    session.reload();

    await bootstrapStarted.promise;
    expect(session.verified).toBe(true);
    expect(session.expired).toBe(false);
    expect(session.expiresAtMs).toBeNull();

    reply.resolve();
    await vi.waitFor(() => expect(session.expiresAtMs).toBe(newEndMs));

    expect(session.verified).toBe(true);
    expect(session.expired).toBe(false);
    expect(lostSpy).not.toHaveBeenCalled();
    expect(verifiedHistory.every(Boolean)).toBe(true);
  });

  it('re-grants silently on past-end request with no lost event and no verified flicker', async () => {
    let nowMs = startMs;
    let bootstraps = 0;
    const calls: string[] = [];
    const fetchImpl = vi.fn<ZarzFetch>(async (url, init) => {
      if (url.includes('/bootstrap')) {
        calls.push('bootstrap');
        return jsonResponse(++bootstraps === 1 ? grantBody(endIso) : grantBody(newEndIso, 'regranted', 'sec2'));
      }
      if (url.includes('/stream')) {
        const headers = init.headers as Record<string, string>;
        calls.push(headers['X-Zarz-Session'] ?? '');
        return jsonResponse({ ok: true });
      }
      return jsonResponse({}, 404);
    });

    const session = new ZarzSession({
      appVersion: 'past-end-silent@1',
      storage: memoryStorage(),
      fetchImpl,
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    await session.verificationUrl();
    const lostSpy = vi.fn();
    const verifiedHistory: boolean[] = [session.verified];
    session.onLost(lostSpy);
    session.onChange(() => verifiedHistory.push(session.verified));

    nowMs = endMs;
    const res = await session.get('/stream');
    expect(res).toEqual({ ok: true });
    expect(calls).toEqual(['bootstrap', 'bootstrap', 'regranted']);
    expect(session.verified).toBe(true);
    expect(session.expired).toBe(false);
    expect(session.expiresAtMs).toBe(newEndMs);
    expect(lostSpy).not.toHaveBeenCalled();
    expect(verifiedHistory.every(Boolean)).toBe(true);
  });

  it('drops session, preserves challenge URL, emits lost once, and never sends signed request on challenge', async () => {
    let nowMs = startMs;
    let bootstraps = 0;
    const fetchImpl = vi.fn<ZarzFetch>(async (url) => {
      expect(url).toContain('/bootstrap');
      if (++bootstraps === 1) return jsonResponse(grantBody(endIso));
      return jsonResponse({ challenge_id: 'past-end-ch' });
    });

    const session = new ZarzSession({
      appVersion: 'past-end-ch@1',
      storage: memoryStorage(),
      fetchImpl,
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    await session.verificationUrl();
    const lostSpy = vi.fn();
    session.onLost(lostSpy);

    nowMs = endMs;
    let caught: unknown;
    try {
      await session.get('/stream');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(VerificationRequiredError);
    expect((caught as VerificationRequiredError).url).toContain('id=past-end-ch');
    expect(session.verified).toBe(false);
    expect(session.expired).toBe(true);
    expect(session.expiresAtMs).toBeNull();
    expect(lostSpy).toHaveBeenCalledTimes(1);
  });

  it('drops session on explicit rejection without repeating bootstrap', async () => {
    let nowMs = startMs;
    let bootstraps = 0;
    const fetchImpl = vi.fn<ZarzFetch>(async (url) => {
      expect(url).toContain('/bootstrap');
      if (++bootstraps === 1) return jsonResponse(grantBody(endIso));
      return jsonResponse({ code: 'VERIFY_REQUIRED' }, 403);
    });

    const session = new ZarzSession({
      appVersion: 'past-end-rej@1',
      storage: memoryStorage(),
      fetchImpl,
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    await session.verificationUrl();
    const lostSpy = vi.fn();
    session.onLost(lostSpy);

    nowMs = endMs;
    await expect(session.get('/stream')).rejects.toBeInstanceOf(VerificationRequiredError);
    await expect(session.get('/stream')).rejects.toBeInstanceOf(VerificationRequiredError);
    expect(bootstraps).toBe(2);
    expect(session.verified).toBe(false);
    expect(session.expired).toBe(true);
    expect(lostSpy).toHaveBeenCalledTimes(1);
  });

  it('does not loop into a second bootstrap if the broker rejects the newly re-granted session', async () => {
    let nowMs = startMs;
    let bootstraps = 0;
    const fetchImpl = vi.fn<ZarzFetch>(async (url, init) => {
      if (url.includes('/bootstrap')) {
        if (++bootstraps === 1) return jsonResponse(grantBody(endIso));
        if (bootstraps === 2) return jsonResponse(grantBody(newEndIso, 'regranted', 'sec2'));
        throw new Error('At most one re-grant per request');
      }
      if (url.includes('/stream')) {
        expect((init.headers as Record<string, string>)['X-Zarz-Session']).toBe('regranted');
        return jsonResponse({ origin: 'gateway', code: 'SESSION_INVALID' }, 401);
      }
      return jsonResponse({}, 404);
    });

    const session = new ZarzSession({
      appVersion: 'past-end-noloop@1',
      storage: memoryStorage(),
      fetchImpl,
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    await session.verificationUrl();
    nowMs = endMs;
    await expect(session.get('/stream')).rejects.toBeInstanceOf(VerificationRequiredError);
    expect(bootstraps).toBe(2);
    expect(session.verified).toBe(false);
    expect(session.expired).toBe(true);
  });

  it('shares a single bootstrap across concurrent callers on network failure and recovers later', async () => {
    let nowMs = startMs;
    let bootstraps = 0;
    const started = deferred();
    const reply = deferred();
    const fetchImpl = vi.fn<ZarzFetch>(async (url) => {
      if (url.includes('/bootstrap')) {
        bootstraps++;
        if (bootstraps === 1) return jsonResponse(grantBody(endIso));
        if (bootstraps === 2) {
          started.resolve();
          await reply.promise;
          throw new Error('offline');
        }
        return jsonResponse(grantBody(newEndIso, 'regranted', 'sec2'));
      }
      if (url.includes('/stream')) return jsonResponse({ ok: true });
      return jsonResponse({}, 404);
    });

    const session = new ZarzSession({
      appVersion: 'past-end-conc@1',
      storage: memoryStorage(),
      fetchImpl,
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    await session.verificationUrl();
    const lostSpy = vi.fn();
    session.onLost(lostSpy);

    nowMs = endMs;
    const p1 = session.get('/stream').catch((e) => e);
    await started.promise;
    const p2 = session.get('/stream').catch((e) => e);
    const watcher = session.renewOrCheck();
    reply.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    await watcher;

    expect(r1).toBeInstanceOf(Error);
    expect(r2).toBeInstanceOf(Error);
    expect(bootstraps).toBe(2);
    expect(session.verified).toBe(true);
    expect(session.expired).toBe(false);
    expect(session.expiresAtMs).toBeNull();
    expect(lostSpy).not.toHaveBeenCalled();

    nowMs += BOOTSTRAP_COOLDOWN_MS + 1_000;
    expect(await session.get('/stream')).toEqual({ ok: true });
    expect(bootstraps).toBe(3);
    expect(session.expiresAtMs).toBe(newEndMs);
  });

  it('keeps the session on transient statuses (408, 425, 500, 409 retry_later) and 429 shared throttle', async () => {
    for (const [status, payload] of [
      [408, {}],
      [425, {}],
      [500, { error: 'boom' }],
      [409, { action: 'retry_later' }],
    ] as const) {
      let nowMs = startMs;
      let bootstraps = 0;
      const session = new ZarzSession({
        appVersion: `past-end-${status}@1`,
        storage: memoryStorage(),
        fetchImpl: vi.fn<ZarzFetch>(async (url) => {
          if (url.includes('/bootstrap')) {
            bootstraps++;
            if (bootstraps === 1) return jsonResponse(grantBody(endIso));
            if (bootstraps === 2) return jsonResponse(payload, status);
            return jsonResponse(grantBody(newEndIso, 'regranted', 'sec2'));
          }
          return jsonResponse({ ok: true });
        }),
        now: () => nowMs,
        sleep: async () => {},
        throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
      });
      await session.verificationUrl();
      nowMs = endMs;
      await expect(session.get('/stream')).rejects.toBeInstanceOf(ZarzError);
      // 2nd immediate attempt hits bootstrap cooldown -> still 2 bootstraps
      await expect(session.get('/stream')).rejects.toBeInstanceOf(ZarzError);
      expect(bootstraps).toBe(2);
      expect(session.verified).toBe(true);
      expect(session.expired).toBe(false);
      expect(session.expiresAtMs).toBeNull();

      nowMs += BOOTSTRAP_COOLDOWN_MS + 1_000;
      expect(await session.get('/stream')).toEqual({ ok: true });
      expect(bootstraps).toBe(3);
    }

    // 429 retains session and throttles the other provider
    let nowMs = startMs;
    const throttle = new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} });
    let bootstraps = 0;
    const s1 = new ZarzSession({
      appVersion: 'past-end-rl1@1',
      storage: memoryStorage(),
      fetchImpl: vi.fn<ZarzFetch>(async (url) => {
        if (url.includes('/bootstrap')) {
          bootstraps++;
          if (bootstraps === 1) return jsonResponse(grantBody(endIso));
          if (bootstraps === 2) return jsonResponse({ retry_after: 30 }, 429);
          return jsonResponse(grantBody(newEndIso, 'regranted', 'sec2'));
        }
        return jsonResponse({ ok: true });
      }),
      now: () => nowMs,
      sleep: async () => {},
      throttle,
    });
    const s2 = new ZarzSession({
      appVersion: 'past-end-rl2@1',
      storage: memoryStorage(),
      fetchImpl: vi.fn<ZarzFetch>(async (url) => {
        if (url.includes('/bootstrap')) return jsonResponse(grantBody(newEndIso, 'other', 'sec-o'));
        return jsonResponse({ ok: true });
      }),
      now: () => nowMs,
      sleep: async () => {},
      throttle,
    });
    await s1.verificationUrl();
    await s2.verificationUrl();
    nowMs = endMs;
    await expect(s1.get('/stream')).rejects.toMatchObject({ rateLimited: true });
    await expect(s2.get('/stream')).rejects.toMatchObject({ rateLimited: true });
    expect(bootstraps).toBe(2);
    expect(s1.verified).toBe(true);
    expect(s1.expired).toBe(false);

    nowMs += 31_000;
    expect(await s1.get('/stream')).toEqual({ ok: true });
    expect(bootstraps).toBe(3);
  });

  it('forget() or canPersist()=false during an in-flight re-grant discards the new session cleanly', async () => {
    let nowMs = startMs;
    let bootstraps = 0;
    const storage = memoryStorage();
    let session!: ZarzSession;
    session = new ZarzSession({
      appVersion: 'past-end-forget@1',
      storage,
      fetchImpl: vi.fn<ZarzFetch>(async (url) => {
        expect(url).toContain('/bootstrap');
        if (++bootstraps === 1) return jsonResponse(grantBody(endIso));
        session.forget();
        return jsonResponse(grantBody(newEndIso, 'discarded', 'sec-discard'));
      }),
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    await session.verificationUrl();
    const lostSpy = vi.fn();
    session.onLost(lostSpy);

    nowMs = endMs;
    await expect(session.get('/stream')).rejects.toBeInstanceOf(VerificationRequiredError);
    await expect(session.get('/stream')).rejects.toBeInstanceOf(VerificationRequiredError);
    expect(bootstraps).toBe(2);
    expect(session.verified).toBe(false);
    expect(session.expired).toBe(false);
    expect(session.expiresAtMs).toBeNull();
    expect(lostSpy).not.toHaveBeenCalled();
    expect(JSON.parse(storage.data['zarz_session_past-end-forget']!).session_id).toBe('');

    // canPersist() becoming false mid-regrant prevents persistence
    let enabled = true;
    let b2 = 0;
    const storage2 = memoryStorage();
    const session2 = new ZarzSession({
      appVersion: 'past-end-canpersist@1',
      storage: storage2,
      canPersist: () => enabled,
      fetchImpl: vi.fn<ZarzFetch>(async () => {
        if (++b2 === 1) return jsonResponse(grantBody(endIso, 'old', 'old-sec'));
        enabled = false;
        return jsonResponse(grantBody(newEndIso, 'should-not-save', 'sec-no'));
      }),
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    nowMs = startMs;
    await session2.verificationUrl();
    nowMs = endMs;
    await expect(session2.get('/stream')).rejects.toBeInstanceOf(VerificationRequiredError);
    expect(JSON.parse(storage2.data['zarz_session_past-end-canpersist']!).session_id).toBe('old');
  });

  it('mints a fresh ticket for the new session after a past-end re-grant', async () => {
    let nowMs = startMs;
    let bootstraps = 0;
    let ticketSeq = 0;
    const events: string[] = [];

    const session = new ZarzSession({
      appVersion: 'past-end-ticket@1',
      storage: memoryStorage(),
      fetchImpl: vi.fn<ZarzFetch>(async (url, init) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        if (url.includes('/bootstrap')) {
          events.push('bootstrap');
          return jsonResponse(++bootstraps === 1 ? grantBody(endIso, 's1', 'k1') : grantBody(newEndIso, 's2', 'k2'));
        }
        if (url.includes('/tickets')) {
          const sess = headers['X-Zarz-Session'] ?? '';
          const tkt = `tkt_${++ticketSeq}_${sess}`;
          events.push(`ticket:${sess}->${tkt}`);
          if (ticketSeq === 1) {
            // Expire right after ticket 1 mints, before outer /dl/qbz signs
            nowMs = endMs;
          }
          return jsonResponse({ ticket_id: tkt });
        }
        if (url.includes('/dl/qbz')) {
          const sess = headers['X-Zarz-Session'] ?? '';
          const tkt = headers['X-Zarz-Ticket'] ?? '';
          events.push(`dl:${sess}:${tkt}`);
          expect(sess).toBe('s2');
          expect(tkt).toBe('tkt_2_s2');
          return jsonResponse({ url: 'https://cdn.example/flac' });
        }
        return jsonResponse({}, 404);
      }),
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });

    await session.verificationUrl();
    const res = await session.post(
      '/dl/qbz',
      { id: '123' },
      async (attemptOpts) => {
        const minted = await session.post('/tickets', { resource: '123' }, {}, attemptOpts);
        return { 'X-Zarz-Ticket': String(minted.ticket_id) };
      },
    );
    expect(res).toEqual({ url: 'https://cdn.example/flac' });
    expect(events).toEqual([
      'bootstrap',
      'ticket:s1->tkt_1_s1',
      'bootstrap',
      'ticket:s2->tkt_2_s2',
      'dl:s2:tkt_2_s2',
    ]);
  });

  it('renewNow() silently re-grants a past-end session (even while refused) and returns the new expiry', async () => {
    let nowMs = startMs;
    let bootstraps = 0;
    const session = new ZarzSession({
      appVersion: 'past-end-renew@1',
      storage: memoryStorage(),
      fetchImpl: vi.fn<ZarzFetch>(async (url) => {
        if (url.includes('/bootstrap')) {
          return jsonResponse(++bootstraps === 1 ? grantBody(endIso) : grantBody(newEndIso, 'regranted', 'sec2'));
        }
        if (url.includes('/tickets')) return jsonResponse({ error: 'Forbidden' }, 403);
        return jsonResponse({}, 404);
      }),
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    await session.verificationUrl();
    // Enter refusal window 10 minutes before expiry so it is still active at endMs
    nowMs = endMs - 10 * 60_000;
    await expect(session.post('/tickets', {})).rejects.toBeInstanceOf(ZarzError);
    await expect(session.post('/tickets', {})).rejects.toBeInstanceOf(ZarzError);
    expect(session.isRefused()).toBe(true);

    nowMs = endMs;
    // Background renewOrCheck respects refusal window (no bootstrap)
    await session.renewOrCheck();
    expect(bootstraps).toBe(1);
    expect(session.verified).toBe(true);
    expect(session.expiresAtMs).toBeNull();

    // Explicit renewNow overrides refusal and re-grants silently
    const until = await session.renewNow();
    expect(until).toBe(newEndMs);
    expect(bootstraps).toBe(2);
    expect(session.isRefused()).toBe(false);
    expect(session.verified).toBe(true);
    expect(session.expired).toBe(false);

    // Unused import sanity check for REFUSAL_COOLDOWN_MS
    expect(REFUSAL_COOLDOWN_MS).toBeGreaterThan(0);
  });

  it('P3-1: refuses to store a granted session already past its end on verificationUrl() and completeGrant()', async () => {
    const nowMs = endMs;
    const pastIso = startIso;
    const storage = memoryStorage();

    // Silent bootstrap grant already expired (skewed device clock)
    const s1 = new ZarzSession({
      appVersion: 'skew-boot@1',
      storage,
      fetchImpl: vi.fn<ZarzFetch>(async () => jsonResponse(grantBody(pastIso, 'expired-s', 'expired-k'))),
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    await expect(s1.verificationUrl()).rejects.toBeInstanceOf(ZarzError);
    expect(s1.verified).toBe(false);
    expect(s1.expiresAtMs).toBeNull();
    expect(storage.data['zarz_session_skew-boot']).toBeUndefined();

    // completeGrant returning an already-expired session
    const s2 = new ZarzSession({
      appVersion: 'skew-exchange@1',
      storage,
      fetchImpl: vi.fn<ZarzFetch>(async () => jsonResponse(grantBody(pastIso, 'expired-s2', 'expired-k2'))),
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    await expect(s2.completeGrant('gr_skew')).rejects.toBeInstanceOf(ZarzError);
    expect(s2.verified).toBe(false);
    expect(s2.expiresAtMs).toBeNull();
    expect(storage.data['zarz_session_skew-exchange']).toBeUndefined();
  });

  it('P3-4: renewEarly() re-grants a held past-end session on window return within 1h throttle and refusal window', async () => {
    let nowMs = startMs;
    let bootstraps = 0;
    let nextOk = false;
    const session = new ZarzSession({
      appVersion: 'past-end-early@1',
      storage: memoryStorage(),
      fetchImpl: vi.fn<ZarzFetch>(async (url) => {
        if (url.includes('/bootstrap')) {
          bootstraps++;
          if (bootstraps === 1) return jsonResponse(grantBody(endIso));
          if (!nextOk) return jsonResponse({ error: 'busy' }, 503);
          return jsonResponse(grantBody(newEndIso, 'early-regranted', 'sec2'));
        }
        return jsonResponse({}, 404);
      }),
      now: () => nowMs,
      sleep: async () => {},
      throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
    });
    await session.verificationUrl();
    nowMs = endMs;

    // 1st renewEarly tries silent re-grant (503 -> transient, returns false, keeps session)
    expect(await session.renewEarly()).toBe(false);
    expect(bootstraps).toBe(2);
    expect(session.verified).toBe(true);
    expect(session.pastEnd).toBe(true);

    // Within 1-hour EARLY_RENEW_INTERVAL_MS: throttled (0 broker calls)
    nextOk = true;
    nowMs += 10 * 60_000;
    expect(await session.renewEarly()).toBe(false);
    expect(bootstraps).toBe(2);

    // After 1 hour: re-grants silently and clears pastEnd
    nowMs += EARLY_RENEW_INTERVAL_MS;
    expect(await session.renewEarly()).toBe(true);
    expect(bootstraps).toBe(3);
    expect(session.verified).toBe(true);
    expect(session.pastEnd).toBe(false);
    expect(session.expiresAtMs).toBe(newEndMs);
  });

  it('P3-5: repeated HTML 403 and 3xx replies do not count as strikes and keep pastEnd true for manual verify', async () => {
    for (const makeReply of [
      () => new Response('<html><body>Cloudflare</body></html>', { status: 403, headers: { 'Content-Type': 'text/html' } }),
      () => new Response('', { status: 302, headers: { Location: 'https://portal.example/' } }),
    ]) {
      let nowMs = startMs;
      let bootstraps = 0;
      const session = new ZarzSession({
        appVersion: 'past-end-html3xx@1',
        storage: memoryStorage(),
        fetchImpl: vi.fn<ZarzFetch>(async () => {
          if (++bootstraps === 1) return jsonResponse(grantBody(endIso));
          return makeReply();
        }),
        now: () => nowMs,
        sleep: async () => {},
        throttle: new BrokerThrottle({ nowMs: () => nowMs, sleepMs: async () => {} }),
      });
      await session.verificationUrl();
      const lostSpy = vi.fn();
      session.onLost(lostSpy);

      nowMs = endMs;
      // 4 attempts past cooldown must NEVER trip the 3-strike drop
      for (let i = 0; i < 4; i++) {
        await expect(session.get('/stream')).rejects.toBeInstanceOf(ZarzError);
        nowMs += BOOTSTRAP_COOLDOWN_MS + 1_000;
      }
      expect(bootstraps).toBe(5);
      expect(session.verified).toBe(true);
      expect(session.pastEnd).toBe(true);
      expect(session.expired).toBe(false);
      expect(lostSpy).not.toHaveBeenCalled();
    }
  });
});
