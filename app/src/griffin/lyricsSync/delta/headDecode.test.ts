// @vitest-environment happy-dom
// The analyzer, the manifest reader and the address rewriting are the real ones; the network and the decoder are not.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchTrackAudio } = vi.hoisted(() => ({ fetchTrackAudio: vi.fn<(...args: unknown[]) => Promise<unknown>>() }));
vi.mock('@/playback/automix/fetchAudio', () => ({ fetchTrackAudio }));
vi.mock('@/playback/automix/db', () => ({ getAnalysis: async () => undefined, putAnalysis: async () => {} }));
vi.mock('@/config', async (original) => {
  const { config } = await original<typeof import('@/config')>();
  return { config: { ...config, desktop: true } };
});

import { analyzer } from '@/playback/automix/analysis/analyzer';
import { fetchManifestAudio } from '@/playback/manifestFile';
import { compareHeads } from './correlate';
import { headBytes, losslessHead, youtubeHead, type LosslessStream } from './headDecode';
import { song } from './testSounds';

const MB = 1024 * 1024;
const RATE = 11025;

/** What the next bytes decode to: a sound, or nothing. [asked]: how many bytes were to be decoded each time. */
const decoder = { sound: null as Float32Array | null, asked: [] as number[], rates: [] as number[] };
class FakeContext {
  constructor({ sampleRate }: { sampleRate: number }) {
    decoder.rates.push(sampleRate);
  }
  async decodeAudioData(bytes: ArrayBuffer) {
    decoder.asked.push(bytes.byteLength);
    structuredClone(bytes, { transfer: [bytes] }); // as in a browser, the bytes are gone
    const { sound } = decoder;
    if (!sound) throw new DOMException('Unable to decode audio data', 'EncodingError');
    return { length: sound.length, duration: sound.length / RATE, sampleRate: RATE, numberOfChannels: 2, getChannelData: () => sound };
  }
}

/** A body that has [chunks] of [size] bytes to give, and counts how many were taken. */
function body(size: number, chunks: number) {
  const seen = { taken: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (seen.taken >= chunks) return controller.close();
        seen.taken++;
        controller.enqueue(new Uint8Array(size));
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, seen };
}

const stream = (over: Partial<LosslessStream> = {}): LosslessStream => ({
  url: 'https://cdn.test/a.flac',
  transport: null,
  format: { codec: 'flac', kbps: 900, sampleRateHz: 44100, bitDepth: 16 },
  ...over,
});
const never = () => new AbortController().signal;
let net: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
const asked = () => net.mock.calls.map(([url]) => url);

beforeEach(() => {
  Object.assign(decoder, { sound: song(1), asked: [], rates: [] });
  net = vi.fn(async () => new Response(new Uint8Array(5000), { status: 206 }));
  vi.stubGlobal('fetch', net);
  vi.stubGlobal('OfflineAudioContext', FakeContext);
  fetchTrackAudio.mockReset().mockImplementation(async () => ({ bytes: new Uint8Array(MB).buffer, musicVideo: false, mime: '', truncated: true, origin: 'youtube' }));
  analyzer.bytes.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('how much is asked for', () => {
  it.each<[number | null, number]>([
    [null, 12 * MB],
    [0, 12 * MB],
    [NaN, 12 * MB],
    [96, 2 * MB],
    [900, 900 * 125 * 30 + 1.5 * MB],
    [1632, 1632 * 125 * 30 + 1.5 * MB],
    [4608, 12 * MB],
  ])('at %s kbps: %d bytes', (kbps, bytes) => {
    expect(headBytes(kbps)).toBe(bytes);
  });
});

describe('a lossless file', () => {
  it('is asked for its beginning, through the desktop app, and becomes a curve at 11,025 Hz', async () => {
    const curve = await losslessHead(stream(), never());
    expect(curve).toHaveLength(2997);
    expect(net).toHaveBeenCalledTimes(1);
    const [url, init] = net.mock.calls[0]!;
    expect(url).toBe('bitchord-media://cdn.test/a.flac');
    expect(init).toMatchObject({ headers: { Range: `bytes=0-${headBytes(900) - 1}` }, credentials: 'omit' });
    expect(decoder).toMatchObject({ asked: [5000], rates: [RATE] });
  });

  it.each([206, 200])('is cut at that size and the connection closed, though the server goes on (%d)', async (status) => {
    const { stream: endless, seen } = body(MB / 2, 80);
    net.mockResolvedValue(new Response(endless, { status }));
    expect(await losslessHead(stream(), never())).not.toBeNull();
    expect(decoder.asked).toEqual([headBytes(900)]);
    expect(seen.cancelled).toBe(true);
    expect(seen.taken).toBe(Math.floor(headBytes(900) / (MB / 2)) + 1);
  });

  it('is asked of each mirror once, in order, until one has it', async () => {
    const mirrors = ['https://m1.test/a', 'https://m2.test/a', 'https://m3.test/a'];
    net.mockResolvedValueOnce(new Response('no', { status: 403 })).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await losslessHead(stream({ mirrors }), never())).not.toBeNull();
    expect(asked()).toEqual(['bitchord-media://cdn.test/a.flac', 'bitchord-media://m1.test/a', 'bitchord-media://m2.test/a']);

    net.mockClear().mockImplementation(async () => new Response('no', { status: 403 }));
    expect(await losslessHead(stream({ mirrors }), never())).toBeNull();
    expect(asked()).toHaveLength(4);
  });

  it('on a server of this computer that turns the page away is left at that', async () => {
    net.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await losslessHead(stream({ url: 'http://127.0.0.1:4533/a.flac' }), never())).toBeNull();
    expect(asked()).toEqual(['http://127.0.0.1:4533/a.flac']);
  });

  it.each<[string, () => void]>([
    ['cannot be decoded from its beginning', () => (decoder.sound = null)],
    ['holds under 10 s', () => (decoder.sound = song(1, { sec: 9.9 }))],
    ['meets no decoder at all', () => vi.stubGlobal('OfflineAudioContext', undefined)],
  ])('that %s is not known, and not fetched again', async (_name, given) => {
    given();
    expect(await losslessHead(stream({ mirrors: ['https://m1.test/a'] }), never())).toBeNull();
    expect(net).toHaveBeenCalledTimes(1);
  });

  it('is let go at once when the song is left, while it is fetched or decoded', async () => {
    const leaving = new AbortController();
    let heard: AbortSignal | null | undefined;
    net.mockImplementation((_url, init) => new Promise(() => (heard = init?.signal)));
    const work = losslessHead(stream({ mirrors: ['https://m1.test/a'] }), leaving.signal);
    await vi.waitFor(() => expect(net).toHaveBeenCalled());
    leaving.abort();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    expect(heard!.aborted).toBe(true);
    expect(net).toHaveBeenCalledTimes(1);
    await expect(losslessHead(stream(), leaving.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(net).toHaveBeenCalledTimes(1);
  });
});

describe('a lossless sound in segments', () => {
  const box = (type: string, size: number) => {
    const out = new Uint8Array(size);
    new DataView(out.buffer).setUint32(0, size);
    [...type].forEach((c, i) => (out[4 + i] = c.charCodeAt(0)));
    return out;
  };
  const SEGMENTS = 40;
  const KB = 1024;
  const hls = ['#EXTM3U', '#EXT-X-MAP:URI="init.mp4"', ...Array.from({ length: SEGMENTS }, (_, i) => `seg${i}.m4s`)].join('\n');
  const dash = `<MPD><Period><AdaptationSet><Representation id="1" bandwidth="1"><SegmentTemplate timescale="1" initialization="init.mp4" media="seg$Number$.m4s" startNumber="0"><SegmentTimeline><S t="0" d="4" r="${SEGMENTS - 1}"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>`;
  const world = { now: 0, most: 0, segments: 0, failing: -1, aborted: 0 };

  beforeEach(() => {
    Object.assign(world, { now: 0, most: 0, segments: 0, failing: -1, aborted: 0 });
    net.mockImplementation(async (url, init) => {
      if (url.endsWith('.m3u8')) return new Response(hls);
      if (url.endsWith('.mpd')) return new Response(dash);
      if (url.endsWith('init.mp4')) return new Response(box('moov', 600));
      world.segments++;
      world.most = Math.max(world.most, ++world.now);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 2);
        init?.signal?.addEventListener('abort', () => (clearTimeout(timer), world.aborted++, reject(init.signal!.reason as Error)));
      }).finally(() => world.now--);
      return url.endsWith(`seg${world.failing}.m4s`) ? new Response('no', { status: 403 }) : new Response(box('mdat', 300 * KB));
    });
  });
  const segmented = (over: Partial<LosslessStream> = {}) => stream({ url: 'https://cdn.test/a.m3u8', transport: 'hls', format: { codec: 'aac', kbps: 96, sampleRateHz: null, bitDepth: null }, ...over });

  it.each<[string, Partial<LosslessStream>]>([
    ['HLS', {}],
    ['DASH', { url: 'https://cdn.test/a.mpd', transport: 'dash' }],
  ])('is asked for three at a time and no further than its beginning needs: %s', async (_name, over) => {
    expect(await losslessHead(segmented(over), never())).not.toBeNull();
    expect(world.most).toBe(3);
    // 2 MB are seven of 300 KB; the two asked for beside the last come too.
    expect(world.segments).toBeGreaterThanOrEqual(7);
    expect(world.segments).toBeLessThanOrEqual(9);
    expect(decoder.asked[0]!).toBeGreaterThanOrEqual(2 * MB);
  });

  it('is given up with everything still on its way when one is refused', async () => {
    world.failing = 1;
    expect(await losslessHead(segmented(), never())).toBeNull();
    const { segments } = world;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(world.segments).toBe(segments);
    expect(segments).toBeLessThanOrEqual(5);
    expect(world.now).toBe(0);
  });

  it('comes eight at a time and whole to a download and to exclusive output, as before', async () => {
    const whole = await fetchManifestAudio('https://cdn.test/a.m3u8', 'hls', 'aac', () => {});
    expect(world.most).toBe(8);
    expect(world.segments).toBe(SEGMENTS);
    expect(whole.bytes.byteLength).toBe(600 + SEGMENTS * 300 * KB);
  });
});

describe("YouTube's sound", () => {
  const held = (origin: 'youtube' | 'local') => {
    const audio = { bytes: new Uint8Array(3 * MB).buffer, musicVideo: false, mime: '', origin };
    analyzer.bytes.set('v', Promise.resolve(audio));
    return audio;
  };

  it('is fetched for its first MB, never from a downloaded file', async () => {
    const signal = never();
    expect(await youtubeHead('v', signal)).toHaveLength(2997);
    expect(fetchTrackAudio).toHaveBeenCalledExactlyOnceWith('v', signal, { allowLocal: false, maxBytes: MB });
  });

  it("is the analyzer's when that is YouTube's, which stays whole", async () => {
    const audio = held('youtube');
    expect(await youtubeHead('v', never())).toHaveLength(2997);
    expect(fetchTrackAudio).not.toHaveBeenCalled();
    expect(decoder.asked).toEqual([MB]);
    expect(audio.bytes.byteLength).toBe(3 * MB);
  });

  it("is fetched when the analyzer's is a downloaded file, or failed", async () => {
    held('local');
    expect(await youtubeHead('v', never())).not.toBeNull();
    expect(fetchTrackAudio).toHaveBeenCalledTimes(1);
    const failed = Promise.reject(new Error('403'));
    failed.catch(() => {});
    analyzer.bytes.set('v', failed);
    expect(await youtubeHead('v', never())).not.toBeNull();
    expect(fetchTrackAudio).toHaveBeenCalledTimes(2);
  });

  it('is not known when it cannot be had, is another one, or cannot be decoded', async () => {
    fetchTrackAudio.mockRejectedValueOnce(new Error('403'));
    expect(await youtubeHead('v', never())).toBeNull();
    fetchTrackAudio.mockResolvedValueOnce({ bytes: new ArrayBuffer(8), origin: 'local' });
    expect(await youtubeHead('v', never())).toBeNull();
    expect(decoder.asked).toEqual([]);
    decoder.sound = null;
    expect(await youtubeHead('v', never())).toBeNull();
  });

  it('is let go at once when the song is left, though the analyzer goes on fetching it', async () => {
    const leaving = new AbortController();
    analyzer.bytes.set('v', new Promise(() => {}));
    const work = youtubeHead('v', leaving.signal);
    leaving.abort();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchTrackAudio).not.toHaveBeenCalled();
  });
});

it('from bytes to the difference: the lossless sound starts 1.3 s later', async () => {
  decoder.sound = song(1, { gain: 0.42, hiss: 0.01 });
  const youtube = await youtubeHead('v', never());
  decoder.sound = song(1, { hiss: 0.002, lateSec: 1.3 });
  const lossless = await losslessHead(stream(), never());
  expect(compareHeads(youtube!, lossless!)).toMatchObject({ ms: 1300, unknown: null });
});
