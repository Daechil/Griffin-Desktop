// @vitest-environment happy-dom
// Where a sound came from, as the fetcher and the player's engine say it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedAddonStream } from '@/addons/resolve';

const { calls } = vi.hoisted(() => ({ calls: { local: vi.fn(), sabrOnly: false, exclusive: false } }));

vi.mock('@/playback/downloadedStore', () => ({ resolveLocalDownload: calls.local, useDownloads: { getState: () => ({ downloaded: {}, meta: {} }) } }));
vi.mock('@/extension/useYtAuth', () => ({ ytAuthSnapshot: () => ({ signedIn: false }) }));
vi.mock('@/playback/youtube/botguard', () => ({ botguard: { mint: async () => undefined } }));
vi.mock('@/playback/youtube/innertube', () => ({
  getInnertube: async () => ({ session: { context: { client: { clientName: 'WEB' } }, player: { decipher: async (url: string) => url } } }),
  getSignedInnertube: vi.fn(),
  renewAnonymousSession: async () => null,
}));
vi.mock('@/playback/youtube/resolver', () => ({
  CLIENT_ORDER: ['VISIONOS'],
  CLIENT_ATTEMPTS: 1,
  UnplayableError: class extends Error {},
  usesWebPo: () => false,
  resolvePlayer: async (yt: unknown, videoId: string, skip: Set<string>) => {
    if (skip.has('VISIONOS')) throw new Error('nobody left');
    const format = { has_audio: true, mime_type: 'audio/webm', bitrate: 1, itag: 251, content_length: '4', decipher: async () => 'https://media.test/a' };
    return {
      client: 'VISIONOS',
      videoId,
      signed: false,
      yt,
      info: { basic_info: { duration: 200 }, streaming_data: { server_abr_streaming_url: 'https://sabr.test', adaptive_formats: [calls.sabrOnly ? format : { ...format, url: 'u' }] } },
    };
  },
}));
vi.mock('googlevideo/sabr-stream', () => ({
  SabrStream: class {
    abort() {}
    start = async () => ({ audioStream: new Response(new Uint8Array(7)).body!, selectedFormats: { audioFormat: { contentLength: 7, mimeType: 'audio/webm' } } });
  },
}));
vi.mock('shaka-player/dist/shaka-player.compiled', () => ({
  default: {
    Player: { isBrowserSupported: () => true },
    polyfill: { installAll: () => {} },
    net: { NetworkingEngine: { PluginPriority: { FALLBACK: 1 }, registerScheme: () => {}, unregisterScheme: () => {} }, HttpFetchPlugin: { parse: () => {} } },
    util: { Error: Object.assign(class {}, { Severity: { CRITICAL: 2 }, Category: {}, Code: {} }) },
  },
}));
const native = { ok: true, state: { durationSec: 215.6, clockFlowing: true } };
vi.mock('@/playback/exclusiveTransport', () => ({
  clearExclusiveFallbackReason: () => {},
  isEligibleAddonStreamForExclusive: () => true,
  isExclusiveAudioRequested: async () => calls.exclusive,
  openExclusivePreparedPayload: async () => native,
  prepareExclusiveAddonPayload: async () => ({}),
  releaseExclusiveSession: async () => {},
  setActiveExclusivePlayhead: () => {},
  startExclusiveForAddon: async () => native,
}));

import { fetchTrackAudio } from '@/playback/automix/fetchAudio';
import { YouTubeEngine, type LoadedTrack } from '@/playback/youtube/engine';
import { audioKeyOf } from './audioIdentity';

beforeEach(() => {
  calls.local.mockReset().mockResolvedValue(null);
  calls.sabrOnly = calls.exclusive = false;
  vi.stubGlobal('fetch', async (url: URL | string) => new Response(new Uint8Array(String(url).startsWith('bitchord-local:') ? 9 : 4)));
});
afterEach(() => vi.unstubAllGlobals());

describe('the audio fetched for an analysis', () => {
  const download = () => calls.local.mockResolvedValue({ url: 'bitchord-local://track/a.flac', ext: 'flac' });

  it('says a downloaded copy is one', async () => {
    download();
    expect(await fetchTrackAudio('v1')).toMatchObject({ origin: 'local', mime: expect.any(String) });
  });

  it.each([false, true])('is YouTube\'s with a download there, once local copies are refused (SABR %s)', async (sabrOnly) => {
    download();
    calls.sabrOnly = sabrOnly;
    const audio = await fetchTrackAudio('v1', undefined, { allowLocal: false });
    expect(audio.origin).toBe('youtube');
    expect(audio.bytes.byteLength).toBe(sabrOnly ? 7 : 4);
    expect(calls.local).not.toHaveBeenCalled();
  });

  it("is YouTube's where there is no download", async () => {
    expect((await fetchTrackAudio('v1')).origin).toBe('youtube');
  });
});

describe("the engine's word on an addon's stream", () => {
  const stream = (trackId: string): ResolvedAddonStream => ({
    url: 'https://cdn.test/a.flac',
    transport: null,
    format: { codec: 'flac', container: 'flac', kbps: 1411, sampleRateHz: 44100, bitDepth: 16, lossless: true, isDolbyAtmos: false } as ResolvedAddonStream['format'],
    durationSec: 213,
    configId: 'lossless:tidal',
    sourceName: 'Tidal',
    trackId,
    belowRequest: false,
  });

  function engineOver() {
    const audio = Object.assign(document.createElement('audio'), { play: async () => {}, pause: () => {}, load: () => {} });
    Object.defineProperties(audio, { duration: { value: 215.6 }, paused: { value: false }, currentTime: { value: 40, writable: true } });
    const engine = new YouTubeEngine(audio);
    const inside = engine as unknown as {
      addonPlaying: { trackId: string } | null;
      generation: number;
      smoothSwapToExclusive(key: string, meta: null, stream: ResolvedAddonStream, generation: number): Promise<boolean>;
    };
    const player = { unload: async () => {}, load: async () => {}, seekRange: () => ({ end: 215.6 }), getVariantTracks: () => [] };
    Object.assign(engine, { ensurePlayer: async () => player, player, firstAudio: async () => {} });
    return { engine, inside };
  }

  it.each([['shared', false], ['exclusive', true]])('has the track number, playing on %s output', async (_name, exclusive) => {
    calls.exclusive = exclusive;
    const { engine, inside } = engineOver();
    const track = await engine.loadAddonStream('v1', stream('4411'), null, 40, true);
    expect(engine.isExclusiveActive()).toBe(exclusive);
    expect(track.addon).toEqual({ configId: 'lossless:tidal', name: 'Tidal', trackId: '4411' });
    expect(audioKeyOf(track, engine.durationSec())).toBe('addon:lossless:tidal:4411');
    expect(inside.addonPlaying?.trackId).toBe('4411');
  });

  it('has it as well when a playing song moves over to exclusive output', async () => {
    const { engine, inside } = engineOver();
    const recovered: LoadedTrack[] = [];
    engine.onRecovered = (track) => recovered.push(track);
    expect(await inside.smoothSwapToExclusive('v1', null, stream('4412'), inside.generation)).toBe(true);
    expect(engine.isExclusiveActive()).toBe(true);
    expect(recovered.map((track) => audioKeyOf(track, engine.durationSec()))).toEqual(['addon:lossless:tidal:4412']);
    expect(inside.addonPlaying?.trackId).toBe('4412');
  });

  it("has the length the player found where there is no number, not the queue's", async () => {
    const { engine } = engineOver();
    const track = await engine.loadAddonStream('v1', stream(''), null, 0, true);
    expect(track.durationSec).toBe(213);
    expect(audioKeyOf(track, engine.durationSec())).toBe('addon:lossless:tidal:d216');
  });
});
