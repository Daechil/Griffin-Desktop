import { describe, expect, it } from 'vitest';
import {
  BrokerThrottle,
  ZARZ_DEFAULT_USER_AGENT,
  ZARZ_UNRECOGNIZED,
  ZARZ_WINDOW_SECONDS,
  ZarzError,
  brokerUserAgent,
  canRetryProvider,
  formatZarzHttpError,
  grantFrom,
  parseRetryAfterMs,
  rejectsSession,
  sanitizeErrorAction,
  sanitizeErrorCode,
  sanitizeErrorOrigin,
  sha256Hex,
  signedHeaders,
  withCallback,
} from './zarzProtocol';

describe('zarzProtocol (ZARZ-HMAC-V1)', () => {
  it('matches the exact Mornye fixed HMAC test vector from ZarzSessionTest.kt', () => {
    const headers = signedHeaders({
      sessionId: 'sess_abc',
      sessionSecret: 's3cret',
      appVersion: 'tidal-web@1.2.5',
      method: 'POST',
      path: '/v2/dl/tid',
      body: '{"id":"1"}',
      nowMs: 1763600000123,
      nonce: '0123456789abcdef01234567',
    });

    expect(headers['X-Zarz-Session']).toBe('sess_abc');
    expect(headers['X-Zarz-Timestamp']).toBe('2025-11-20T00:53:20.123Z');
    expect(headers['X-Zarz-Nonce']).toBe('0123456789abcdef01234567');
    expect(headers['X-Zarz-Body-SHA256']).toBe(
      '5811967f540d300d249ab30ae681359a7815fdb5d3dc71a94be1d491006a6b27',
    );
    expect(headers['X-Zarz-Signature']).toBe('-Sc29Qr3jhQm3NKVc0iNBUBdh8cTtk6NkgQw9GLRd6I');
    expect(headers['X-Zarz-App-Version']).toBe('tidal-web@1.2.5');
    expect(headers['X-Zarz-Platform']).toBe('extension');
    expect(Object.keys(headers)).toHaveLength(7);
  });

  it('rotates the rolling key strictly on the 300-second window boundary', () => {
    const base = {
      sessionId: 'sess_1',
      sessionSecret: 'secret_1',
      appVersion: 'qobuz-web@1.2.21',
      method: 'GET',
      path: '/v2/qbz/track/search',
      body: '',
      nonce: 'aabbccddeeff001122334455',
    };
    const windowMs = ZARZ_WINDOW_SECONDS * 1000;
    const beforeBoundary = signedHeaders({ ...base, nowMs: windowMs - 1 });
    const onBoundary = signedHeaders({ ...base, nowMs: windowMs });

    expect(beforeBoundary['X-Zarz-Timestamp']).toBe('1970-01-01T00:04:59.999Z');
    expect(onBoundary['X-Zarz-Timestamp']).toBe('1970-01-01T00:05:00.000Z');
    expect(beforeBoundary['X-Zarz-Signature']).not.toBe(onBoundary['X-Zarz-Signature']);
  });

  it('hashes empty body for GET and strips query string from the signed path', () => {
    const withoutQuery = signedHeaders({
      sessionId: 'sess_q',
      sessionSecret: 'sec_q',
      appVersion: 'qobuz-web@1.2.21',
      method: 'GET',
      path: '/v2/qbz/track/search',
      body: '',
      nowMs: 1763600000000,
      nonce: '00112233445566778899aabb',
    });
    const withQuery = signedHeaders({
      sessionId: 'sess_q',
      sessionSecret: 'sec_q',
      appVersion: 'qobuz-web@1.2.21',
      method: 'GET',
      path: '/v2/qbz/track/search?query=hello&limit=10&app_id=798273057',
      body: '',
      nowMs: 1763600000000,
      nonce: '00112233445566778899aabb',
    });

    expect(withoutQuery['X-Zarz-Body-SHA256']).toBe(sha256Hex(''));
    expect(withoutQuery['X-Zarz-Body-SHA256']).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(withQuery['X-Zarz-Signature']).toBe(withoutQuery['X-Zarz-Signature']);
  });

  it('extracts grant only from exact mornye://session-grant callbacks and validates expected state nonce (P2-2)', () => {
    expect(grantFrom('mornye://session-grant?cb_version=v2grant&state=n&grant=gr_4%2F56')).toBe('gr_4/56');
    expect(grantFrom('mornye://session-grant?cb_version=v2grant&state=nonce_ok&grant=gr_4%2F56', 'nonce_ok')).toBe('gr_4/56');
    expect(grantFrom('mornye://session-grant?cb_version=v2grant&state=wrong&grant=gr_4%2F56', 'nonce_ok')).toBeNull();
    expect(grantFrom('mornye://session-grant?grant=gr_no_state', 'nonce_ok')).toBeNull();
    expect(grantFrom('mornye://session-grant-evil?grant=gr_spoof')).toBeNull();
    expect(grantFrom('mornye://session-grant/extra?grant=gr_spoof')).toBeNull();
    expect(grantFrom('mornye://session-grant?state=n')).toBeNull();
    expect(grantFrom('https://evil.example/?grant=x')).toBeNull();
    expect(grantFrom('mornye://session-grant?grant=')).toBeNull();
  });

  it('replaces cb query parameter on HTTP(S) challenge URLs and keeps non-URLs intact', () => {
    const page = 'https://api.zarz.moe/v2/challenge?id=ch_1&cb=mornye%3A%2F%2Fsession-grant%3Fcb_version%3Dv2grant';
    const moved = withCallback(page, 'http://127.0.0.1:5123/session-grant');
    expect(moved).toBe(
      'https://api.zarz.moe/v2/challenge?id=ch_1&cb=http%3A%2F%2F127.0.0.1%3A5123%2Fsession-grant',
    );
    expect(withCallback('not a url', 'http://127.0.0.1:1/x')).toBe('not a url');
    expect(withCallback('javascript:alert(1)', 'http://127.0.0.1:1/x')).toBe('javascript:alert(1)');
  });

  it('separates broker User-Agent (Mornye/$appVersion) from catalogue default (Mornye/5.5.1)', () => {
    expect(ZARZ_DEFAULT_USER_AGENT).toBe('Mornye/5.5.1');
    expect(brokerUserAgent('tidal-web@1.2.5')).toBe('Mornye/tidal-web@1.2.5');
    expect(brokerUserAgent('qobuz-web@1.2.21')).toBe('Mornye/qobuz-web@1.2.21');
  });

  it('parses Retry-After integer, HTTP dates (IMF-fixdate, RFC 850, asctime), and JSON fields capped at 900s', () => {
    const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0); // 2026-12-18T12:00:00Z

    // Integer & decimal seconds
    expect(parseRetryAfterMs('5', null, nowMs)).toBe(5_000);
    expect(parseRetryAfterMs('0', null, nowMs)).toBe(0);
    expect(parseRetryAfterMs('-3', null, nowMs)).toBe(0);
    expect(parseRetryAfterMs('1.5', null, nowMs)).toBe(1_500);
    expect(parseRetryAfterMs('3600', null, nowMs)).toBe(900_000); // clamped to 15 min

    // IMF-fixdate (RFC 1123): +45s
    expect(parseRetryAfterMs('Fri, 18 Dec 2026 12:00:45 GMT', null, nowMs)).toBe(45_000);
    // IMF-fixdate past -> 0
    expect(parseRetryAfterMs('Fri, 18 Dec 2026 11:59:00 GMT', null, nowMs)).toBe(0);
    // IMF-fixdate far future -> clamped to 900s
    expect(parseRetryAfterMs('Fri, 18 Dec 2026 13:00:00 GMT', null, nowMs)).toBe(900_000);

    // RFC 850 (2-digit year & 4-digit year): +30s
    expect(parseRetryAfterMs('Friday, 18-Dec-26 12:00:30 GMT', null, nowMs)).toBe(30_000);
    // RFC 850 2-digit year pivot (>50 years in future means 1994, in the past -> 0)
    expect(parseRetryAfterMs('Sunday, 06-Nov-94 08:49:37 GMT', null, nowMs)).toBe(0);

    // ANSI C asctime() with double-space single-digit day: +20s
    const novNowMs = Date.UTC(2026, 10, 6, 8, 49, 17);
    expect(parseRetryAfterMs('Fri Nov  6 08:49:37 2026', null, novNowMs)).toBe(20_000);

    // JSON body fallbacks (retry_after_seconds, retry_after) & header precedence
    expect(parseRetryAfterMs(null, { retry_after_seconds: 12 }, nowMs)).toBe(12_000);
    expect(parseRetryAfterMs(null, { retry_after: '7' }, nowMs)).toBe(7_000);
    expect(parseRetryAfterMs(null, { retry_after_seconds: 1500 }, nowMs)).toBe(900_000);
    expect(parseRetryAfterMs('4', { retry_after_seconds: 99 }, nowMs)).toBe(4_000);
    expect(parseRetryAfterMs('not-a-date', null, nowMs)).toBeNull();
  });

  it('enforces BrokerThrottle <=10s retry vs >10s Fail-Fast and background tail skip', async () => {
    let nowMs = 1_000_000;
    const sleeps: number[] = [];
    const throttle = new BrokerThrottle({
      nowMs: () => nowMs,
      sleepMs: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
    });

    // Short cooldown (<= 10s): default 1200ms base backoff retries up to 2 times
    expect(await throttle.onRateLimited(null, 0, { foreground: true })).toBe(true);
    expect(await throttle.onRateLimited(null, 1, { foreground: true })).toBe(true);
    expect(await throttle.onRateLimited(null, 2, { foreground: true })).toBe(false);
    expect(sleeps).toEqual([1_200, 2_400]);

    // Long cooldown (> 10s): Fail-Fast immediately with no sleep
    throttle.reset();
    sleeps.length = 0;
    expect(await throttle.onRateLimited(30_000, 0, { foreground: true })).toBe(false);
    expect(sleeps).toEqual([]);
    expect(throttle.isRateLimited()).toBe(true);
    expect(throttle.remainingMs()).toBe(30_000);

    // Foreground Fails-Fast while >10s remains
    await expect(throttle.beforeRequest({ foreground: true })).rejects.toMatchObject({
      name: 'ZarzError',
      status: 429,
      rateLimited: true,
      retryAfterSeconds: 30,
    });

    // Advance into final 5s tail of the long cooldown:
    // background (foreground: false) still Fails-Fast without waiting, while foreground waits.
    nowMs += 25_000;
    expect(throttle.remainingMs()).toBe(5_000);
    await expect(throttle.beforeRequest({ foreground: false })).rejects.toBeInstanceOf(ZarzError);
    expect(sleeps).toEqual([]);

    await throttle.beforeRequest({ foreground: true });
    expect(sleeps).toEqual([5_000]);
    expect(throttle.isRateLimited()).toBe(false);
  });

  it('enforces origin filter on rejectsSession, strict 503 canRetryProvider, and allowlist sanitization', () => {
    // Session rejection accepts empty or gateway origin only
    expect(rejectsSession(401, 'SESSION_INVALID', '')).toBe(true);
    expect(rejectsSession(401, 'SESSION_INVALID', 'gateway')).toBe(true);
    expect(rejectsSession(403, 'REQUEST_AUTH_INVALID', 'gateway')).toBe(true);
    expect(rejectsSession(403, 'REQUEST_AUTH_INVALID', '')).toBe(true);
    expect(rejectsSession(428, 'VERIFY_REQUIRED', 'gateway')).toBe(true);
    expect(rejectsSession(401, 'SESSION_INVALID', 'provider')).toBe(false);
    expect(rejectsSession(403, 'REQUEST_AUTH_INVALID', 'provider')).toBe(false);
    expect(rejectsSession(428, 'VERIFY_REQUIRED', 'provider')).toBe(false);

    // Strict 503 retry gate
    expect(canRetryProvider(503, 'PROVIDER_UNAVAILABLE', 'provider', {}, null)).toBe(true);
    expect(canRetryProvider(503, 'PROVIDER_UNAVAILABLE', 'provider', { retryable: true, retry_mode: 'same_operation' }, 3_000)).toBe(true);
    expect(canRetryProvider(503, 'PROVIDER_UNAVAILABLE', 'provider', { retryable: false }, 1_000)).toBe(false);
    expect(canRetryProvider(503, 'PROVIDER_UNAVAILABLE', 'provider', { retry_mode: 'rebootstrap' }, 1_000)).toBe(false);
    expect(canRetryProvider(503, 'PROVIDER_UNAVAILABLE', 'provider', {}, 3_001)).toBe(false);
    expect(canRetryProvider(503, 'PROVIDER_UNAVAILABLE', 'gateway', {}, 1_000)).toBe(false);

    // Upstream allowlist sanitization
    expect(sanitizeErrorCode('request_auth_invalid')).toBe('REQUEST_AUTH_INVALID');
    expect(sanitizeErrorCode('CUSTOM_LEAKED_CODE')).toBe(ZARZ_UNRECOGNIZED);
    expect(sanitizeErrorOrigin('gateway')).toBe('gateway');
    expect(sanitizeErrorOrigin('evil-origin')).toBe(ZARZ_UNRECOGNIZED);
    expect(sanitizeErrorAction('reverify')).toBe('reverify');
    expect(sanitizeErrorAction('drop_table')).toBe(ZARZ_UNRECOGNIZED);
    expect(
      formatZarzHttpError(502, '/dl/tid', {
        code: 'SECRET_CUSTOM_CODE',
        origin: 'unknown_host',
        action: 'weird_action',
        error: 'raw sensitive text',
      }),
    ).toBe('HTTP 502 for /dl/tid [code=<unrecognized>, origin=<unrecognized>, action=<unrecognized>]');
  });

  it('recognizes V2_BUSY and appends retry seconds to 429 formatted errors only', () => {
    expect(sanitizeErrorCode('V2_BUSY')).toBe('V2_BUSY');
    expect(
      formatZarzHttpError(429, '/dl/tid', {
        error: 'Server busy, retry shortly',
        code: 'V2_BUSY',
        retry_after_seconds: 7,
      }),
    ).toBe('HTTP 429 for /dl/tid [code=V2_BUSY, retryAfter=7s]');
    expect(formatZarzHttpError(429, '/dl/tid', { code: 'V2_BUSY' }, 12)).toBe(
      'HTTP 429 for /dl/tid [code=V2_BUSY, retryAfter=12s]',
    );
    expect(formatZarzHttpError(503, '/dl/tid', { code: 'PROVIDER_UNAVAILABLE', retry_after_seconds: 7 }, 7)).toBe(
      'HTTP 503 for /dl/tid [code=PROVIDER_UNAVAILABLE]',
    );
  });
});
