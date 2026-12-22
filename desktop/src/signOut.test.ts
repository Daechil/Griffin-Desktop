import { describe, expect, it, vi } from 'vitest';
import type { BridgeRequest, BridgeResponse } from '@bitchord/shared/bridge';
import { createSignOutBridgeHandler, forgetSession, signOutOf, type CookieEntryLike, type SessionLike } from './signOut';

function makeFakeSession(
  initialCookies: CookieEntryLike[],
  opts?: { keepCookieNames?: Set<string>; failSecondGet?: boolean; failClearStorage?: boolean },
) {
  let store = [...initialCookies];
  const removed: Array<{ url: string; name: string }> = [];
  const clearedOrigins: Array<{ origin?: string; storages?: string[] }> = [];
  let flushed = 0;
  let getCalls = 0;

  const fake: SessionLike = {
    cookies: {
      get: vi.fn(async () => {
        getCalls++;
        if (opts?.failSecondGet && getCalls >= 2) {
          throw new Error('cookie store locked');
        }
        return [...store];
      }),
      remove: vi.fn(async (url: string, name: string) => {
        removed.push({ url, name });
        if (opts?.keepCookieNames?.has(name)) {
          throw new Error(`failed removing ${name}`);
        }
        store = store.filter((c) => c.name !== name);
      }),
      flushStore: vi.fn(async () => {
        flushed++;
      }),
    },
    clearStorageData: vi.fn(async (o) => {
      clearedOrigins.push(o);
      if (opts?.failClearStorage) {
        throw new Error('storage clear failed');
      }
    }),
  };

  return {
    fake,
    removed,
    clearedOrigins,
    get flushed() {
      return flushed;
    },
  };
}

describe('signOut', () => {
  it('detects only YouTube, Spotify, and Discord disconnect bridge requests', () => {
    const req = (method: string, params: unknown) => ({ id: '1', method, params }) as unknown as BridgeRequest;
    expect(signOutOf(req('yt.setConnected', { connected: false }))).toBe('youtube');
    expect(signOutOf(req('yt.setConnected', { connected: true }))).toBeNull();
    expect(signOutOf(req('spotify.setConnected', { connected: false }))).toBe('spotify');
    expect(signOutOf(req('spotify.setConnected', { connected: true }))).toBeNull();
    expect(signOutOf(req('discord.disconnect', {}))).toBe('discord');
    expect(signOutOf(req('yt.authState', {}))).toBeNull();
  });

  it('clears only the disconnected service cookies and origins, leaving lossless/AI/other services untouched', async () => {
    const allCookies: CookieEntryLike[] = [
      { domain: '.google.com', name: 'SID', path: '/', secure: true },
      { domain: '.google.co.kr', name: 'NID', path: '/', secure: true },
      { domain: 'music.youtube.com', name: 'SAPISID', path: '/', secure: true },
      { domain: '.spotify.com', name: 'sp_dc', path: '/', secure: true },
      { domain: '.discord.com', name: '__dcfduid', path: '/', secure: true },
      { domain: 'api.zarz.moe', name: 'cf_clearance', path: '/', secure: true },
      { domain: '.tidal.com', name: 'tidal_sess', path: '/', secure: true },
      { domain: '.qobuz.com', name: 'qobuz_sess', path: '/', secure: true },
      { domain: 'muzo.example', name: 'muzo_tok', path: '/', secure: true },
      { domain: 'api.anthropic.com', name: 'anth_sess', path: '/', secure: true },
      { domain: 'notgoogle.com', name: 'spoof', path: '/', secure: true },
    ];

    const ytSess = makeFakeSession(allCookies);
    expect(await forgetSession('youtube', ytSess.fake)).toBe(true);
    expect(ytSess.removed.map((r) => `${r.url}:${r.name}`)).toEqual([
      'https://google.com/:SID',
      'https://google.co.kr/:NID',
      'https://music.youtube.com/:SAPISID',
    ]);
    expect(ytSess.clearedOrigins.map((o) => o.origin)).toEqual([
      'https://accounts.google.com',
      'https://myaccount.google.com',
      'https://www.google.com',
      'https://music.youtube.com',
      'https://www.youtube.com',
    ]);
    expect(ytSess.flushed).toBe(1);

    const spSess = makeFakeSession(allCookies);
    expect(await forgetSession('spotify', spSess.fake)).toBe(true);
    expect(spSess.removed.map((r) => `${r.url}:${r.name}`)).toEqual(['https://spotify.com/:sp_dc']);
    expect(spSess.clearedOrigins.map((o) => o.origin)).toEqual([
      'https://accounts.spotify.com',
      'https://open.spotify.com',
      'https://www.spotify.com',
    ]);
    expect(spSess.flushed).toBe(1);

    const dcSess = makeFakeSession(allCookies);
    expect(await forgetSession('discord', dcSess.fake)).toBe(true);
    expect(dcSess.removed.map((r) => `${r.url}:${r.name}`)).toEqual(['https://discord.com/:__dcfduid']);
    expect(dcSess.clearedOrigins.map((o) => o.origin)).toEqual([
      'https://discord.com',
      'https://www.discord.com',
    ]);
    expect(dcSess.flushed).toBe(1);
  });

  it('re-checks cookies after clearing and returns false when a cookie remains or verification throws (P2-5)', async () => {
    const cookies: CookieEntryLike[] = [
      { domain: '.google.com', name: 'SID', path: '/', secure: true },
      { domain: 'music.youtube.com', name: 'SAPISID', path: '/', secure: true },
    ];

    const stubborn = makeFakeSession(cookies, { keepCookieNames: new Set(['SAPISID']) });
    expect(await forgetSession('youtube', stubborn.fake)).toBe(false);

    const locked = makeFakeSession(cookies, { failSecondGet: true });
    expect(await forgetSession('youtube', locked.fake)).toBe(false);
  });

  it('handleBridge resets connected:true only when cookies are confirmed cleared, and forwards connected:false otherwise (P2-5, P3-9)', async () => {
    const req = (method: string, params: unknown) => ({ id: 'req-1', method, params }) as unknown as BridgeRequest;
    const okRes = { id: 'req-1', ok: true, data: {} } as unknown as BridgeResponse;

    // 1) Confirmed cleared -> rewrites yt.setConnected(false) to connected: true
    const dispatchOk = vi.fn(async () => okRes);
    const ytGood = makeFakeSession([{ domain: 'music.youtube.com', name: 'SAPISID', path: '/', secure: true }]);
    const handlerOk = createSignOutBridgeHandler(dispatchOk, (svc) => forgetSession(svc, ytGood.fake));

    const res1 = await handlerOk(req('yt.setConnected', { connected: false }), { senderKey: '1:main' });
    expect(res1).toBe(okRes);
    expect(dispatchOk).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'yt.setConnected', params: { connected: true } }),
      { senderKey: '1:main' },
    );

    // 2) Cookie remains -> forwards original connected: false
    const dispatchFallback = vi.fn(async () => okRes);
    const spStubborn = makeFakeSession([{ domain: '.spotify.com', name: 'sp_dc', path: '/', secure: true }], {
      keepCookieNames: new Set(['sp_dc']),
    });
    const handlerStubborn = createSignOutBridgeHandler(dispatchFallback, (svc) => forgetSession(svc, spStubborn.fake));

    await handlerStubborn(req('spotify.setConnected', { connected: false }), { senderKey: '1:main' });
    expect(dispatchFallback).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'spotify.setConnected', params: { connected: false } }),
      { senderKey: '1:main' },
    );

    // 3) Re-check throws -> forwards original connected: false
    const dispatchErr = vi.fn(async () => okRes);
    const ytLocked = makeFakeSession([{ domain: '.google.com', name: 'SID', path: '/', secure: true }], {
      failSecondGet: true,
    });
    const handlerLocked = createSignOutBridgeHandler(dispatchErr, (svc) => forgetSession(svc, ytLocked.fake));

    await handlerLocked(req('yt.setConnected', { connected: false }), { senderKey: '1:main' });
    expect(dispatchErr).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'yt.setConnected', params: { connected: false } }),
      { senderKey: '1:main' },
    );

    // 4) Discord dispatches first, then forgets session
    const order: string[] = [];
    const dispatchDiscord = vi.fn(async () => {
      order.push('dispatch');
      return okRes;
    });
    const forgetDiscord = vi.fn(async () => {
      order.push('forget');
      return true;
    });
    const handlerDiscord = createSignOutBridgeHandler(dispatchDiscord, forgetDiscord);
    await handlerDiscord(req('discord.disconnect', {}), { senderKey: '1:main' });
    expect(order).toEqual(['dispatch', 'forget']);
  });

  it('ignores consent/visitor/CDN cookies during post-clear check while still catching remaining sign-in cookies and Discord storage failures (R-2)', async () => {
    const req = (method: string, params: unknown) => ({ id: 'req-r2', method, params }) as unknown as BridgeRequest;
    const okRes = { id: 'req-r2', ok: true, data: {} } as unknown as BridgeResponse;

    // 1) YouTube: CONSENT / VISITOR_INFO1_LIVE / NID survive clear, but real sign-in cookies (SAPISID / __Secure-3PAPISID / SID) are cleared -> succeeds (connected: true)
    const ytConsentSess = makeFakeSession(
      [
        { domain: '.google.com', name: 'CONSENT', path: '/', secure: true },
        { domain: '.youtube.com', name: 'VISITOR_INFO1_LIVE', path: '/', secure: true },
        { domain: '.google.co.kr', name: 'NID', path: '/', secure: true },
        { domain: 'music.youtube.com', name: 'SAPISID', path: '/', secure: true },
        { domain: '.youtube.com', name: '__Secure-3PAPISID', path: '/', secure: true },
      ],
      { keepCookieNames: new Set(['CONSENT', 'VISITOR_INFO1_LIVE', 'NID']) },
    );
    const dispatchYtOk = vi.fn(async () => okRes);
    const ytHandler = createSignOutBridgeHandler(dispatchYtOk, (svc) => forgetSession(svc, ytConsentSess.fake));
    await ytHandler(req('yt.setConnected', { connected: false }), { senderKey: '1:main' });
    expect(dispatchYtOk).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'yt.setConnected', params: { connected: true } }),
      { senderKey: '1:main' },
    );

    // 2) YouTube: __Secure-1PSID remains -> fails verification (connected: false)
    const ytAuthStuck = makeFakeSession(
      [{ domain: '.google.com', name: '__Secure-1PSID', path: '/', secure: true }],
      { keepCookieNames: new Set(['__Secure-1PSID']) },
    );
    expect(await forgetSession('youtube', ytAuthStuck.fake)).toBe(false);

    // 3) Spotify: sp_t / OptanonConsent survive, sp_dc / sp_key cleared -> succeeds (connected: true)
    const spVisitorSess = makeFakeSession(
      [
        { domain: '.spotify.com', name: 'sp_t', path: '/', secure: true },
        { domain: '.spotify.com', name: 'OptanonConsent', path: '/', secure: true },
        { domain: '.spotify.com', name: 'sp_dc', path: '/', secure: true },
        { domain: '.spotify.com', name: 'sp_key', path: '/', secure: true },
      ],
      { keepCookieNames: new Set(['sp_t', 'OptanonConsent']) },
    );
    const dispatchSpOk = vi.fn(async () => okRes);
    const spHandler = createSignOutBridgeHandler(dispatchSpOk, (svc) => forgetSession(svc, spVisitorSess.fake));
    await spHandler(req('spotify.setConnected', { connected: false }), { senderKey: '1:main' });
    expect(dispatchSpOk).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'spotify.setConnected', params: { connected: true } }),
      { senderKey: '1:main' },
    );

    // 4) Spotify: sp_key remains -> fails verification
    const spKeyStuck = makeFakeSession(
      [{ domain: '.spotify.com', name: 'sp_key', path: '/', secure: true }],
      { keepCookieNames: new Set(['sp_key']) },
    );
    expect(await forgetSession('spotify', spKeyStuck.fake)).toBe(false);

    // 5) Discord: non-auth CDN cookie (__cf_bm) remains but localStorage cleared -> true; clearStorageData fails -> false
    const dcCdnSess = makeFakeSession(
      [{ domain: '.discord.com', name: '__cf_bm', path: '/', secure: true }],
      { keepCookieNames: new Set(['__cf_bm']) },
    );
    expect(await forgetSession('discord', dcCdnSess.fake)).toBe(true);

    const dcStorageFail = makeFakeSession([], { failClearStorage: true });
    expect(await forgetSession('discord', dcStorageFail.fake)).toBe(false);
  });
});
