// @vitest-environment happy-dom
// GRIFFIN: AutoMix's analysis audio: which route it takes, and how often it is asked for when YouTube refuses it.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  premium: false,
  signedIn: false,
  renew: vi.fn(),
  signed: vi.fn(),
  resolvePlayer: vi.fn(),
}));
vi.mock('@/playback/downloadedStore', () => ({ resolveLocalDownload: async () => null }));
vi.mock('@/extension/useYtAuth', () => ({ ytAuthSnapshot: () => ({ signedIn: calls.signedIn }) }));
vi.mock('@/playback/youtube/premium', () => ({ premiumRouteActive: () => calls.premium }));
vi.mock('@/playback/youtube/botguard', () => ({ botguard: { mint: async () => undefined } }));
vi.mock('@/playback/youtube/innertube', () => ({
  getInnertube: async () => ({ name: 'anonymous', session: { context: { client: { clientName: 'WEB' } }, player: { decipher: async (url: string) => url } } }),
  getSignedInnertube: calls.signed,
  renewAnonymousSession: calls.renew,
}));
vi.mock('@/playback/youtube/resolver', () => ({
  CLIENT_ORDER: ['VISIONOS', 'YTMUSIC', 'WEB', 'MWEB'],
  UnplayableError: class extends Error {
    constructor(message: string, readonly ageGated = false) {
      super(message);
    }
  },
  usesWebPo: () => false,
  resolvePlayer: calls.resolvePlayer,
}));
/** What a SABR stream hands over, told apart from a direct answer's four bytes. */
vi.mock('googlevideo/sabr-stream', () => ({
  SabrStream: class {
    abort() {}
    start = async () => ({
      audioStream: new Response(new Uint8Array(7)).body!,
      selectedFormats: { audioFormat: { contentLength: 7, mimeType: 'audio/webm' } },
    });
  },
}));
vi.mock('./db', () => ({ getAnalysis: async () => null, putAnalysis: async () => {} }));

const { fetchTrackAudio } = await import('./fetchAudio');
const { UnplayableError } = await import('@/playback/youtube/resolver');
const { analyzer } = await import('./analysis/analyzer');

/** Every client answers with a direct URL naming it. */
const answer = async (yt: { name: string }, videoId: string, skip: Set<string>) => {
  const client = ['VISIONOS', 'YTMUSIC', 'WEB', 'MWEB'].find((c) => !skip.has(c));
  if (!client) throw new Error('No YouTube client would play this track');
  const format = { has_audio: true, url: 'u', mime_type: 'audio/webm', bitrate: 1, itag: 251, content_length: '4', decipher: async () => `https://media.test/${yt.name}/${client}/${videoId}` };
  return { client, videoId, signed: yt.name === 'signed', yt, info: { streaming_data: { adaptive_formats: [format] } } };
};
/** As YouTube does now: only VISIONOS has direct URLs, the web clients stream over SABR. */
const answerAsYouTube = async (yt: { name: string }, videoId: string, skip: Set<string>) => {
  const resolved = await answer(yt, videoId, skip);
  if (resolved.client === 'VISIONOS') return resolved;
  const { url: _url, ...format } = resolved.info.streaming_data.adaptive_formats[0]!;
  return { ...resolved, info: { basic_info: { duration: 200 }, streaming_data: { server_abr_streaming_url: 'https://sabr.test', adaptive_formats: [format] } } };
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
  calls.signed.mockReset().mockResolvedValue({ name: 'signed', session: {} });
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

it.each([
  ['the direct stream is refused', () => void (refuses = (path) => path.includes('/anonymous/'))],
  ['no client has a direct stream', () => void calls.resolvePlayer.mockImplementation((yt, id, skip) => answerAsYouTube(yt, id, new Set([...skip, 'VISIONOS'])))],
  ['one client asks for an age while another plays', () =>
    void calls.resolvePlayer.mockImplementation(async (yt, id, skip) => {
      if (skip.has('YTMUSIC')) throw new UnplayableError('Sign in to confirm your age', true);
      return answerAsYouTube(yt, id, new Set([...skip, 'VISIONOS']));
    })],
  ['the track cannot be played', () => void calls.resolvePlayer.mockRejectedValue(new UnplayableError('removed'))],
])('never asks signed in while YouTube Premium audio is off, though %s', async (_, given) => {
  calls.signedIn = true;
  calls.resolvePlayer.mockImplementation(answerAsYouTube);
  given();
  await fetchTrackAudio('plain', undefined, { premium: false }).catch(() => {});
  expect(calls.signed).not.toHaveBeenCalled();
  expect(fetched.filter((path) => path.startsWith('/signed/'))).toEqual([]);
});

it.each([true, false])('asks signed in for an age gate all the same, if there is an account (%s)', async (signedIn) => {
  calls.signedIn = signedIn;
  calls.resolvePlayer.mockImplementation(async (yt, id, skip) => {
    if (yt.name === 'anonymous') throw new UnplayableError('Sign in to confirm your age', true);
    return answerAsYouTube(yt, id, skip);
  });
  await fetchTrackAudio('gated', undefined, { premium: false }).catch(() => {});
  expect(calls.signed).toHaveBeenCalledTimes(signedIn ? 1 : 0);
  expect(fetched).toEqual(signedIn ? ['/signed/VISIONOS/gated'] : []);
});

it('takes the SABR stream when the direct one is refused before its first byte', async () => {
  calls.resolvePlayer.mockImplementation(answerAsYouTube);
  refuses = () => true;
  const { bytes } = await fetchTrackAudio('empty');
  expect(bytes.byteLength).toBe(7);
  expect(fetched).toEqual(['/anonymous/VISIONOS/empty']);
});

it('does not join a SABR stream to the bytes it already has', async () => {
  const chunk = 1024 * 1024;
  calls.resolvePlayer.mockImplementation(async (yt, id, skip) => {
    const resolved = await answerAsYouTube(yt, id, skip);
    if (resolved.client === 'VISIONOS') Object.assign(resolved.info.streaming_data.adaptive_formats[0]!, { content_length: String(2 * chunk) });
    return resolved;
  });
  vi.stubGlobal('fetch', async () => (fetched.push('') === 1 ? new Response(new Uint8Array(chunk)) : new Response(null, { status: 403 })));
  await expect(fetchTrackAudio('partial')).rejects.toThrow('SABR mid-download');
  expect(fetched).toHaveLength(2);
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
