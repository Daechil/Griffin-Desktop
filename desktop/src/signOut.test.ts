import { describe, expect, it, vi } from 'vitest';
import type { BridgeRequest } from '@bitchord/shared/bridge';
import { forgetSession, signOutOf, type CookieEntryLike, type SessionLike } from './signOut';

function makeFakeSession(initialCookies: CookieEntryLike[]) {
  const removed: Array<{ url: string; name: string }> = [];
  const clearedOrigins: Array<{ origin?: string; storages?: string[] }> = [];
  let flushed = 0;

  const fake: SessionLike = {
    cookies: {
      get: vi.fn(async () => initialCookies),
      remove: vi.fn(async (url: string, name: string) => {
        removed.push({ url, name });
      }),
      flushStore: vi.fn(async () => {
        flushed++;
      }),
    },
    clearStorageData: vi.fn(async (opts) => {
      clearedOrigins.push(opts);
    }),
  };

  return { fake, removed, clearedOrigins, get flushed() { return flushed; } };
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

    // 1) YouTube sign-out
    const ytSess = makeFakeSession(allCookies);
    await forgetSession('youtube', ytSess.fake);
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

    // 2) Spotify sign-out
    const spSess = makeFakeSession(allCookies);
    await forgetSession('spotify', spSess.fake);
    expect(spSess.removed.map((r) => `${r.url}:${r.name}`)).toEqual(['https://spotify.com/:sp_dc']);
    expect(spSess.clearedOrigins.map((o) => o.origin)).toEqual([
      'https://accounts.spotify.com',
      'https://open.spotify.com',
      'https://www.spotify.com',
    ]);
    expect(spSess.flushed).toBe(1);

    // 3) Discord sign-out
    const dcSess = makeFakeSession(allCookies);
    await forgetSession('discord', dcSess.fake);
    expect(dcSess.removed.map((r) => `${r.url}:${r.name}`)).toEqual(['https://discord.com/:__dcfduid']);
    expect(dcSess.clearedOrigins.map((o) => o.origin)).toEqual([
      'https://discord.com',
      'https://www.discord.com',
    ]);
    expect(dcSess.flushed).toBe(1);
  });
});
