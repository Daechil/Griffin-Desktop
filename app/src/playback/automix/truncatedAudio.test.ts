// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockResolveLocalDownload = vi.fn();
const mockGetAnalysis = vi.fn();
const mockPutAnalysis = vi.fn();
const mockFetchTrackAudioOverride = vi.fn();

vi.mock('@/playback/downloadedStore', () => ({
  resolveLocalDownload: (...args: unknown[]) => mockResolveLocalDownload(...args),
}));

vi.mock('./db', () => ({
  getAnalysis: (...args: unknown[]) => mockGetAnalysis(...args),
  putAnalysis: (...args: unknown[]) => mockPutAnalysis(...args),
}));

vi.mock('./fetchAudio', async () => {
  const actual = await vi.importActual<typeof import('./fetchAudio')>('./fetchAudio');
  return {
    ...actual,
    fetchTrackAudio: (...args: Parameters<typeof actual.fetchTrackAudio>) => {
      if (mockFetchTrackAudioOverride.getMockImplementation()) {
        return mockFetchTrackAudioOverride(...args);
      }
      return actual.fetchTrackAudio(...args);
    },
  };
});

import { fetchTrackAudio, MAX_AUTOMIX_AUDIO_BYTES } from './fetchAudio';
import { analyzer } from './analysis/analyzer';
import { startKaraoke } from '@/playback/karaoke/session';
import { useKaraoke } from '@/playback/karaoke/store';
import { usePlayer } from '@/state/player';

function makeOversizedLocalStream(chunkSize: number, totalChunks: number) {
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= totalChunks) {
        controller.close();
        return;
      }
      pulled++;
      controller.enqueue(new Uint8Array(chunkSize).fill(0x55));
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    stream,
    get pulled() {
      return pulled;
    },
    get cancelled() {
      return cancelled;
    },
  };
}

describe('truncated local audio safety guards (P2-2)', () => {
  beforeEach(() => {
    mockResolveLocalDownload.mockReset();
    mockGetAnalysis.mockReset().mockResolvedValue(null);
    mockPutAnalysis.mockReset().mockResolvedValue(undefined);
    mockFetchTrackAudioOverride.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('marks local audio as truncated while cancelling the stream early at the byte cap', async () => {
    expect(MAX_AUTOMIX_AUDIO_BYTES).toBe(160 * 1024 * 1024);
    mockResolveLocalDownload.mockResolvedValue({ url: 'bitchord-local://track/BigHiRes.flac', ext: 'flac' });
    const src = makeOversizedLocalStream(1024, 30); // 30 KiB total
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(src.stream, { status: 200, headers: { 'content-type': 'audio/flac' } })),
    );

    const res = await fetchTrackAudio('vid-trunc-1', undefined, { maxBytes: 4096 });
    expect(res.truncated).toBe(true);
    expect(res.bytes.byteLength).toBe(4096);
    expect(src.cancelled).toBe(true);
    expect(src.pulled).toBeLessThan(10);
  });

  it('refuses to analyse or persist a truncated local track in Automix analyzer', async () => {
    const decodeSpy = vi.fn();
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        decodeAudioData = decodeSpy;
      },
    );
    mockFetchTrackAudioOverride.mockResolvedValue({
      bytes: new Uint8Array(64).buffer,
      musicVideo: false,
      mime: 'audio/flac',
      truncated: true,
    });

    analyzer.request('vid-trunc-automix', { title: 'HiRes Song', artist: 'Artist' }, true);

    await vi.waitFor(() => {
      expect(analyzer.statusOf('vid-trunc-automix')).toBe('error');
    });
    expect(decodeSpy).not.toHaveBeenCalled();
    expect(mockPutAnalysis).not.toHaveBeenCalled();
    expect(analyzer.get('vid-trunc-automix')).toBeNull();
  });

  it('marks Karaoke failed cleanly instead of decoding a truncated local track', async () => {
    const decodeSpy = vi.fn();
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        decodeAudioData = decodeSpy;
      },
    );
    vi.stubGlobal(
      'Worker',
      class {
        onmessage: ((e: MessageEvent) => void) | null = null;
        postMessage = vi.fn();
        terminate = vi.fn();
      },
    );
    vi.stubGlobal(
      'AudioWorkletNode',
      class {
        port = { postMessage: vi.fn() };
        disconnect = vi.fn();
      },
    );
    mockFetchTrackAudioOverride.mockResolvedValue({
      bytes: new Uint8Array(64).buffer,
      musicVideo: false,
      mime: 'audio/flac',
      truncated: true,
    });

    const fakeCtx = {
      sampleRate: 44100,
      currentTime: 0,
      audioWorklet: { addModule: vi.fn(async () => {}) },
    } as unknown as AudioContext;
    const fakeAudio = {
      currentTime: 0,
      duration: 300,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLAudioElement;
    const fakeDeck = { setInsert: vi.fn() };

    const playerMod = await import('@/state/player');
    vi.spyOn(playerMod, 'karaokeRoute').mockResolvedValue({
      ctx: fakeCtx,
      audio: fakeAudio,
      deck: fakeDeck as never,
    });
    usePlayer.setState({
      nowPlaying: {
        videoId: 'vid-trunc-karaoke',
        title: 'HiRes Karaoke',
        author: 'Artist',
        durationSec: 300,
        thumbnails: [],
        client: 'Local Storage',
        addon: null,
        format: 'FLAC',
        stream: {
          codec: 'FLAC',
          itag: null,
          bitrateKbps: null,
          sampleRateHz: 192000,
          channels: 2,
          bitDepth: 24,
          mode: 'local',
          client: 'Local Storage',
        },
        loudnessDb: null,
      },
      queue: [],
      index: -1,
    });

    const stop = startKaraoke();
    try {
      await vi.waitFor(() => {
        expect(useKaraoke.getState().status).toBe('failed');
      });
      expect(decodeSpy).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });
});
