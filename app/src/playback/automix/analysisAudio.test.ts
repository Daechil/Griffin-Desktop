// @vitest-environment happy-dom
// GRIFFIN: AutoMix's analysis audio: which route it takes, and how often it is asked for when YouTube refuses it.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  premium: false,
  signedIn: false,
  renew: vi.fn(),
  resolvePlayer: vi.fn(),
}));
vi.mock('@/playback/downloadedStore', () => ({ resolveLocalDownload: async () => null }));
vi.mock('@/extension/useYtAuth', () => ({ ytAuthSnapshot: () => ({ signedIn: calls.signedIn }) }));
vi.mock('@/playback/youtube/premium', () => ({ premiumRouteActive: () => calls.premium }));
vi.mock('@/playback/youtube/botguard', () => ({ botguard: { mint: async () => undefined } }));
vi.mock('@/playback/youtube/innertube', () => ({
  getInnertube: async () => ({ name: 'anonymous', session: {} }),
  getSignedInnertube: async () => ({ name: 'signed', session: {} }),
  renewAnonymousSession: calls.renew,
}));
vi.mock('@/playback/youtube/resolver', () => ({
  CLIENT_ORDER: ['VISIONOS', 'YTMUSIC', 'WEB', 'MWEB'],
  UnplayableError: class extends Error {},
  usesWebPo: () => false,
  resolvePlayer: calls.resolvePlayer,
}));
vi.mock('./db', () => ({ getAnalysis: async () => null, putAnalysis: async () => {} }));

const { fetchTrackAudio } = await import('./fetchAudio');
const { analyzer } = await import('./analysis/analyzer');

/** Every client answers with a direct URL naming it. */
const answer = async (yt: { name: string }, videoId: string, skip: Set<string>) => {
  const client = ['VISIONOS', 'YTMUSIC', 'WEB', 'MWEB'].find((c) => !skip.has(c));
  if (!client) throw new Error('No YouTube client would play this track');
  const format = { has_audio: true, url: 'u', mime_type: 'audio/webm', bitrate: 1, itag: 251, content_length: '4', decipher: async () => `https://media.test/${yt.name}/${client}/${videoId}` };
  return { client, videoId, signed: yt.name === 'signed', yt, info: { streaming_data: { adaptive_formats: [format] } } };
};
let fetched: string[] = [];
let refuses: (path: string) => boolean = () => false;
let now = 0;

beforeEach(() => {
  fetched = [];
  refuses = () => false;
  calls.premium = calls.signedIn = false;
  calls.resolvePlayer.mockReset().mockImplementation(answer);
  calls.renew.mockReset().mockResolvedValue(null);
  vi.stubGlobal('fetch', async (url: URL) => {
    fetched.push(url.pathname);
    return refuses(url.pathname) ? new Response(null, { status: 403 }) : new Response(new Uint8Array(4), { status: 200 });
  });
  now = 1_700_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('asks signed in while YouTube Premium audio is on', async () => {
  calls.premium = calls.signedIn = true;
  await analyzer.audioBytes('premium');
  expect(fetched).toEqual(['/signed/VISIONOS/premium']);
});

it('stays anonymous while it is off, signed in or not', async () => {
  calls.signedIn = true;
  await analyzer.audioBytes('plain');
  expect(fetched).toEqual(['/anonymous/VISIONOS/plain']);
});

it('tries a refused client again on a new session only, and otherwise the next client', async () => {
  let refusals = 0;
  refuses = (path) => path.includes('VISIONOS') && refusals++ < 1;
  calls.renew.mockResolvedValueOnce({ name: 'renewed' });
  await fetchTrackAudio('renewed');
  expect(fetched).toEqual(['/anonymous/VISIONOS/renewed', '/anonymous/VISIONOS/renewed']);

  fetched = [];
  refuses = (path) => path.includes('VISIONOS');
  await fetchTrackAudio('moved');
  expect(fetched).toEqual(['/anonymous/VISIONOS/moved', '/anonymous/YTMUSIC/moved']);
});

it('waits longer after every failure, however often it is asked', async () => {
  refuses = () => true;
  const ask = async (seconds: number) => {
    fetched = [];
    for (let s = 0; s < seconds; s++) {
      await analyzer.audioBytes('refused').catch(() => {});
      now += 1000;
    }
    return fetched.length;
  };
  // One go is three requests: the first and two refusals answered.
  expect(await ask(50)).toBe(3);
  expect(await ask(20)).toBe(3);
  expect(await ask(100)).toBe(0);
  expect(await ask(3600)).toBeLessThanOrEqual(3 * 9);
  refuses = () => false;
  now += 10 * 60_000;
  await expect(analyzer.audioBytes('refused')).resolves.toBeInstanceOf(ArrayBuffer);
});
