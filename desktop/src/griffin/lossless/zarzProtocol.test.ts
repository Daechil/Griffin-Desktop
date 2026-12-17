import { describe, expect, it } from 'vitest';
import {
  ZARZ_WINDOW_SECONDS,
  grantFrom,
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
});
