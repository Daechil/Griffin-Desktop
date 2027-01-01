// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isBetter } from '@/addons/format';
import { canCompareQualityWith, preferredRows, rankedForSource } from '@/data/match/trackMatcher';
import { selectBestAvailable } from '@/addons/upgrade';
import {
  configureOriginalNames,
  fromYouTubeMusicInEnglish,
  resetOriginalNamesForTest,
  type OriginalName,
} from '@/griffin/originalNames';
import { parseDashSegments } from '@/playback/manifestFile';
import { trackLog } from '@/playback/trackLog';
import {
  clearLosslessLookups,
  DASH_DATA_URI_PREFIX,
  isLosslessKey,
  losslessTrackKey,
  matchAndStreamLossless,
  ownsLosslessKey,
  parseLosslessKey,
  resolveBuiltInLosslessSequential,
  searchBuiltInLossless,
  streamLosslessForKey,
  validateBuiltInLosslessUrl,
  warmLosslessSearch,
  type LosslessResolveTransport,
} from './losslessResolve';
import { useGriffinLossless } from './losslessStore';
import type { LosslessProviderId, LosslessStreamPayload, LosslessTrack } from './types';

const SAMPLE_TIDAL_MPD = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT3M58S">
  <Period>
    <AdaptationSet mimeType="audio/mp4" codecs="flac">
      <Representation id="1" bandwidth="1024000">
        <SegmentTemplate initialization="https://sp-ad-cf.audio.tidal.com/init.mp4" media="https://sp-ad-cf.audio.tidal.com/chunk_$Number$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="176400" r="2"/>
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

const SAMPLE_DASH_DATA_URI = `${DASH_DATA_URI_PREFIX}${btoa(SAMPLE_TIDAL_MPD)}`;

function makeTrack(overrides: Partial<LosslessTrack> & { id: string; title: string; artist: string }): LosslessTrack {
  return {
    album: null,
    durationSec: 238,
    coverUrl: null,
    explicit: false,
    ...overrides,
  };
}

describe('losslessResolve', () => {
  beforeEach(() => {
    localStorage.clear();
    clearLosslessLookups();
    resetOriginalNamesForTest();
  });

  afterEach(() => {
    clearLosslessLookups('tidal');
    clearLosslessLookups('qobuz');
    resetOriginalNamesForTest();
  });

  it('blocks unnamed artists before calling search or OriginalNames', async () => {
    const fetchYouTubeEnglish = vi.fn();
    configureOriginalNames({ transport: { fetchYouTubeEnglish } });
    const search = vi.fn();
    const stream = vi.fn();
    const transport: LosslessResolveTransport = {
      isVerified: () => true,
      search,
      stream,
    };

    for (const artist of ['', 'Unknown', ' Unknown Artist ', 'UNKNOWN ARTIST(S)']) {
      const result = await matchAndStreamLossless(
        'tidal',
        { title: 'Dramaturgy', artist, durationSec: 238, album: null },
        undefined,
        { transport, lengthSlackSec: 5 },
      );
      expect(result).toBeNull();
    }
    expect(search).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect(fetchYouTubeEnglish).not.toHaveBeenCalled();
  });

  it('matches localized CJK tracks via OriginalNames fallback within ±3s and returns inline DASH URI compatible with parseDashSegments()', async () => {
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: vi.fn().mockResolvedValue({ title: 'Through the Night', artist: 'IU' }),
        searchAppleMusic: vi.fn().mockResolvedValue([]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([]),
        currentLanguage: () => 'ko-KR',
      },
    });

    const transport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn(async (_id, query) => {
        if (query.toLowerCase().includes('through the night')) {
          return [
            makeTrack({ id: 'too-far', title: 'Through the Night', artist: 'IU', durationSec: 260 }),
            makeTrack({ id: 'right-one', title: 'Through the Night', artist: 'IU', durationSec: 255 }),
          ];
        }
        return [];
      }),
      stream: vi.fn(async (): Promise<LosslessStreamPayload> => ({
        url: SAMPLE_DASH_DATA_URI,
        format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
        transport: 'dash',
      })),
    };

    const resolved = await matchAndStreamLossless(
      'tidal',
      { videoId: 'BzYnNdJhZQw', title: '밤편지', artist: '아이유(IU)', durationSec: 253, album: null },
      undefined,
      { transport, lengthSlackSec: 5 },
    );

    expect(resolved).not.toBeNull();
    expect(resolved?.trackId).toBe('right-one');
    expect(resolved?.configId).toBe('lossless:tidal');
    expect(resolved?.sourceName).toBe('Tidal');
    expect(resolved?.transport).toBe('dash');
    expect(resolved?.url.startsWith(DASH_DATA_URI_PREFIX)).toBe(true);

    // Verify full compatibility with manifestFile.parseDashSegments()
    const mpdText = atob(resolved!.url.slice(DASH_DATA_URI_PREFIX.length));
    const parsed = parseDashSegments(mpdText, null);
    expect('initialization' in parsed).toBe(true);
    if ('initialization' in parsed) {
      expect(parsed.initialization).toBe('https://sp-ad-cf.audio.tidal.com/init.mp4');
      expect(parsed.media).toEqual([
        'https://sp-ad-cf.audio.tidal.com/chunk_1.m4s',
        'https://sp-ad-cf.audio.tidal.com/chunk_2.m4s',
        'https://sp-ad-cf.audio.tidal.com/chunk_3.m4s',
      ]);
    }
  });

  it('enforces lossless:{provider}:{id} key parsing and strict provider ownership', () => {
    const tidalKey = losslessTrackKey('tidal', '12345');
    expect(tidalKey).toBe('lossless:tidal:12345');
    expect(isLosslessKey(tidalKey)).toBe(true);
    expect(parseLosslessKey(tidalKey)).toEqual({ providerId: 'tidal', trackId: '12345' });
    expect(ownsLosslessKey('tidal', tidalKey)).toBe(true);
    expect(ownsLosslessKey('qobuz', tidalKey)).toBe(false);

    expect(isLosslessKey('dQw4w9WgXcQ')).toBe(false);
    expect(isLosslessKey('src:addon-1::123')).toBe(false);
    expect(isLosslessKey('lossless:spotify:123')).toBe(false);
    expect(isLosslessKey('lossless:tidal:')).toBe(false);
  });

  it('validates trusted built-in DASH base64 URIs and rejects DRM/non-MPD or malformed URLs', async () => {
    expect(validateBuiltInLosslessUrl(SAMPLE_DASH_DATA_URI, 'dash')).toBe(true);
    expect(validateBuiltInLosslessUrl('https://cdn.example/track.flac', null)).toBe(true);

    const drmDash = `${DASH_DATA_URI_PREFIX}${btoa('<MPD><ContentProtection schemeIdUri="urn:drm"/></MPD>')}`;
    const badDash = `${DASH_DATA_URI_PREFIX}${btoa('<html>not dash</html>')}`;
    expect(validateBuiltInLosslessUrl(drmDash, 'dash')).toBe(false);
    expect(validateBuiltInLosslessUrl(badDash, 'dash')).toBe(false);
    expect(validateBuiltInLosslessUrl('javascript:alert(1)', null)).toBe(false);
    expect(validateBuiltInLosslessUrl('https://a.com/https://a.com/doubled', null)).toBe(false);

    // streamLosslessForKey must refuse DRM DASH stream
    const transport: LosslessResolveTransport = {
      isVerified: () => true,
      search: async () => [],
      stream: async () => ({
        url: drmDash,
        format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
        transport: 'dash',
      }),
    };
    expect(await streamLosslessForKey('lossless:tidal:999', { transport })).toBeNull();
  });

  it('prefers same-recording Hi-Res Qobuz over Tidal 16/44.1 while rejecting a lower-confidence Hi-Res remix', async () => {
    const target = { title: 'Dramaturgy', artist: 'Eve', durationSec: 238, album: 'Bunka' };
    const tidalTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: async () => [makeTrack({ id: 't1', title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238 })],
      stream: async () => ({
        url: SAMPLE_DASH_DATA_URI,
        format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
        transport: 'dash',
      }),
    };
    const qobuzSameTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: async () => [makeTrack({ id: 'q1', title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238 })],
      stream: async () => ({
        url: 'https://cdn.qobuz.example/q1.flac',
        format: { codec: 'flac', kbps: null, sampleRateHz: 96000, bitDepth: 24 },
        transport: null,
      }),
    };

    const tidal = await matchAndStreamLossless('tidal', target, undefined, { transport: tidalTransport, lengthSlackSec: 5 });
    const qobuz = await matchAndStreamLossless('qobuz', target, undefined, { transport: qobuzSameTransport, lengthSlackSec: 5 });
    expect(tidal?.match).toBeDefined();
    expect(qobuz?.match).toBeDefined();

    const picked = selectBestAvailable([
      { match: tidal!.match!, stream: tidal! },
      { match: qobuz!.match!, stream: qobuz! },
    ]);
    expect(picked?.stream.configId).toBe('lossless:qobuz');
    expect(picked?.stream.format.bitDepth).toBe(24);
    expect(picked?.stream.format.sampleRateHz).toBe(96000);
  });

  it('logs only sanitized error codes and never raw exception messages into trackLog (P1-4)', async () => {
    const warnSpy = vi.spyOn(trackLog, 'w');
    try {
      const failingTransport: LosslessResolveTransport = {
        isVerified: () => true,
        search: vi.fn().mockRejectedValue(new Error('HTTP 502 raw_secret_signature=abc123 echoed_lyrics')),
        stream: vi.fn().mockRejectedValue(new Error("Error invoking remote method 'griffin-lossless:stream': Error: HTTP_503")),
      };

      const res = await matchAndStreamLossless(
        'tidal',
        { title: 'Dramaturgy', artist: 'Eve', durationSec: 238, album: null },
        undefined,
        { transport: failingTransport },
      );
      expect(res).toBeNull();
      const sRes = await streamLosslessForKey('lossless:tidal:123', { transport: failingTransport });
      expect(sRes).toBeNull();

      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).not.toContain('raw_secret_signature');
      expect(logged).not.toContain('echoed_lyrics');
      expect(logged).toContain('(UPSTREAM_ERROR)');
      expect(logged).toContain('(HTTP_503)');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('rejects clean/explicit mismatches and prevents cross-version Hi-Res comparison (P1-8)', async () => {
    const tidalClean: LosslessResolveTransport = {
      isVerified: () => true,
      search: async () => [
        makeTrack({ id: 't-clean', title: 'Humble', artist: 'Kendrick Lamar', album: 'DAMN.', durationSec: 177, explicit: false }),
      ],
      stream: async () => ({
        url: SAMPLE_DASH_DATA_URI,
        format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
        transport: 'dash',
      }),
    };
    const qobuzExplicit: LosslessResolveTransport = {
      isVerified: () => true,
      search: async () => [
        makeTrack({ id: 'q-exp', title: 'Humble', artist: 'Kendrick Lamar', album: 'DAMN.', durationSec: 177, explicit: true }),
      ],
      stream: async () => ({
        url: 'https://cdn.qobuz.example/q-exp.flac',
        format: { codec: 'flac', kbps: null, sampleRateHz: 96000, bitDepth: 24 },
        transport: null,
      }),
    };

    // Explicit source rejects clean Tidal row
    expect(
      await matchAndStreamLossless(
        'tidal',
        { title: 'Humble', artist: 'Kendrick Lamar', album: 'DAMN.', durationSec: 177, isExplicit: true },
        undefined,
        { transport: tidalClean, lengthSlackSec: 5 },
      ),
    ).toBeNull();

    // Even when target isExplicit is unknown (null), clean Tidal and explicit Qobuz must NOT compare as Hi-Res peers
    const tidalMatch = await matchAndStreamLossless(
      'tidal',
      { title: 'Humble', artist: 'Kendrick Lamar', album: 'DAMN.', durationSec: 177, isExplicit: null },
      undefined,
      { transport: tidalClean, lengthSlackSec: 5 },
    );
    const qobuzMatch = await matchAndStreamLossless(
      'qobuz',
      { title: 'Humble', artist: 'Kendrick Lamar', album: 'DAMN.', durationSec: 177, isExplicit: null },
      undefined,
      { transport: qobuzExplicit, lengthSlackSec: 5 },
    );
    expect(tidalMatch?.match?.candidate.explicit).toBe(false);
    expect(qobuzMatch?.match?.candidate.explicit).toBe(true);
    const picked = selectBestAvailable([
      { match: tidalMatch!.match!, stream: tidalMatch! },
      { match: qobuzMatch!.match!, stream: qobuzMatch! },
    ]);
    // Keeps primary clean peer instead of promoting an explicit Hi-Res copy from a different version
    expect(picked?.stream.configId).toBe('lossless:tidal');
  });

  it('does not pre-label Qobuz search rows as Hi-Res before stream quality confirmation (P2-9)', async () => {
    const prevSnapshot = useGriffinLossless.getState().snapshot;
    useGriffinLossless.setState({
      snapshot: {
        autoVerify: false,
        authMode: 'external',
        lastPersistError: null,
        pending: null,
        providers: {
          tidal: { id: 'tidal', label: 'Tidal', enabled: false, priority: 0, verified: false, expired: false, expiresAtMs: null, suppressed: false },
          qobuz: { id: 'qobuz', label: 'Qobuz', enabled: true, priority: 1, verified: true, expired: false, expiresAtMs: null, suppressed: false },
        },
      },
    });
    try {
      const transport: LosslessResolveTransport = {
        isVerified: (id) => id === 'qobuz',
        search: async () => [makeTrack({ id: 'q1', title: 'Through the Night', artist: 'IU', explicit: true })],
        stream: async () => null,
      };
      const rows = await searchBuiltInLossless('Through the Night', 10, transport);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.key).toBe('lossless:qobuz:q1');
      expect(rows[0]!.row.isHiRes).toBe(false);
      expect(rows[0]!.row.audioQuality).toBe('');
      expect(rows[0]!.row.explicit).toBe(true);
    } finally {
      useGriffinLossless.setState({ snapshot: prevSnapshot });
    }
  });

  it('evaluates Tidal and Qobuz sequentially in priority order without concurrent fan-out and still picks Hi-Res peer', async () => {
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const transport: LosslessResolveTransport = {
      isVerified: () => true,
      search: async (id) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        events.push(`search-start:${id}`);
        await new Promise((r) => setTimeout(r, 10));
        events.push(`search-end:${id}`);
        inFlight--;
        return [makeTrack({ id: `${id}-1`, title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238 })];
      },
      stream: async (id) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        events.push(`stream-start:${id}`);
        await new Promise((r) => setTimeout(r, 10));
        events.push(`stream-end:${id}`);
        inFlight--;
        if (id === 'tidal') {
          return {
            url: SAMPLE_DASH_DATA_URI,
            format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
            transport: 'dash',
          };
        }
        return {
          url: 'https://cdn.qobuz.example/q1.flac',
          format: { codec: 'flac', kbps: null, sampleRateHz: 96000, bitDepth: 24 },
          transport: null,
        };
      },
    };

    const picked = await resolveBuiltInLosslessSequential(
      ['tidal', 'qobuz'],
      { title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238 },
      undefined,
      { transport, lengthSlackSec: 5 },
    );

    expect(maxInFlight).toBe(1);
    expect(events).toEqual([
      'search-start:tidal',
      'search-end:tidal',
      'stream-start:tidal',
      'stream-end:tidal',
      'search-start:qobuz',
      'search-end:qobuz',
      'stream-start:qobuz',
      'stream-end:qobuz',
    ]);
    expect(picked?.configId).toBe('lossless:qobuz');
    expect(picked?.format.bitDepth).toBe(24);
  });

  it('runs searchBuiltInLossless and warmLosslessSearch sequentially and forwards foreground:false on prefetch', async () => {
    const prevSnapshot = useGriffinLossless.getState().snapshot;
    useGriffinLossless.setState({
      snapshot: {
        autoVerify: false,
        authMode: 'external',
        lastPersistError: null,
        pending: null,
        providers: {
          tidal: { id: 'tidal', label: 'Tidal', enabled: true, priority: 0, verified: true, expired: false, expiresAtMs: null, suppressed: false },
          qobuz: { id: 'qobuz', label: 'Qobuz', enabled: true, priority: 1, verified: true, expired: false, expiresAtMs: null, suppressed: false },
        },
      },
    });
    try {
      let inFlight = 0;
      let maxInFlight = 0;
      const seenCalls: Array<{ id: string; foreground?: boolean }> = [];

      const transport: LosslessResolveTransport = {
        isVerified: () => true,
        search: async (id, _query, _limit, opts) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          seenCalls.push({ id, foreground: opts?.foreground });
          await new Promise((r) => setTimeout(r, 10));
          inFlight--;
          return [makeTrack({ id: `${id}-row`, title: 'Night', artist: 'IU' })];
        },
        stream: async () => null,
      };

      const rows = await searchBuiltInLossless('Night', 10, transport);
      expect(rows).toHaveLength(2);
      expect(maxInFlight).toBe(1);
      expect(seenCalls).toEqual([
        { id: 'tidal', foreground: undefined },
        { id: 'qobuz', foreground: undefined },
      ]);

      clearLosslessLookups();
      seenCalls.length = 0;
      maxInFlight = 0;

      // Tidal priority 0 hits -> skips speculative Qobuz broker search
      await warmLosslessSearch({ title: 'Through the Night', artist: 'IU', durationSec: 253, album: null }, transport);
      expect(maxInFlight).toBe(1);
      expect(seenCalls).toEqual([{ id: 'tidal', foreground: false }]);

      // Tidal priority 0 misses -> warms Qobuz with foreground:false
      clearLosslessLookups();
      seenCalls.length = 0;
      const missTidalTransport: LosslessResolveTransport = {
        ...transport,
        search: async (id, _query, _limit, opts) => {
          seenCalls.push({ id, foreground: opts?.foreground });
          return id === 'tidal' ? [] : [makeTrack({ id: 'q-row', title: 'Night', artist: 'IU' })];
        },
      };
      await warmLosslessSearch({ title: 'Through the Night', artist: 'IU', durationSec: 253, album: null }, missTidalTransport);
      expect(seenCalls).toEqual([
        { id: 'tidal', foreground: false },
        { id: 'qobuz', foreground: false },
      ]);
    } finally {
      useGriffinLossless.setState({ snapshot: prevSnapshot });
    }
  });

  it('orders same-recording Qobuz peers by advertised Hi-Res metadata without letting lower-confidence rows overtake (D1)', async () => {
    const openedIds: string[] = [];
    const target = { title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238 };

    const peerTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn(async () => [
        makeTrack({ id: 'q-cd', title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238, maxBitDepth: 16, maxSampleRateHz: 44100 }),
        makeTrack({ id: 'q-hires', title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238, maxBitDepth: 24, maxSampleRateHz: 96000 }),
      ]),
      stream: vi.fn(async (_id, trackId): Promise<LosslessStreamPayload> => {
        openedIds.push(trackId);
        return trackId === 'q-hires'
          ? { url: 'https://cdn.qobuz.example/hires.flac', format: { codec: 'flac', kbps: null, sampleRateHz: 96000, bitDepth: 24 }, transport: null }
          : { url: 'https://cdn.qobuz.example/cd.flac', format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 }, transport: null };
      }),
    };

    const picked = await matchAndStreamLossless('qobuz', target, undefined, { transport: peerTransport, lengthSlackSec: 5 });
    expect(picked?.trackId).toBe('q-hires');
    expect(picked?.format.bitDepth).toBe(24);
    expect(picked?.format.sampleRateHz).toBe(96000);
    expect(openedIds).toEqual(['q-hires']);

    // Lower-confidence 24/96 row (wrong album) MUST NOT overtake a higher-confidence 16/44.1 row
    clearLosslessLookups();
    openedIds.length = 0;
    const confidenceTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn(async () => [
        makeTrack({ id: 'q-wrong-album-hires', title: 'Dramaturgy', artist: 'Eve', album: 'Other Compilation', durationSec: 238, maxBitDepth: 24, maxSampleRateHz: 192000 }),
        makeTrack({ id: 'q-right-album-cd', title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238, maxBitDepth: 16, maxSampleRateHz: 44100 }),
      ]),
      stream: vi.fn(async (_id, trackId): Promise<LosslessStreamPayload> => {
        openedIds.push(trackId);
        return { url: `https://cdn.qobuz.example/${trackId}.flac`, format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 }, transport: null };
      }),
    };

    const safePick = await matchAndStreamLossless('qobuz', target, undefined, { transport: confidenceTransport, lengthSlackSec: 5 });
    expect(safePick?.trackId).toBe('q-right-album-cd');
    expect(openedIds).toEqual(['q-right-album-cd']);

    // If the top advertised 24/96 peer fails to open, falls back to the 16/44.1 peer
    clearLosslessLookups();
    openedIds.length = 0;
    const fallbackTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn(async () => [
        makeTrack({ id: 'q-cd-ok', title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238, maxBitDepth: 16, maxSampleRateHz: 44100 }),
        makeTrack({ id: 'q-hires-null', title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238, maxBitDepth: 24, maxSampleRateHz: 96000 }),
      ]),
      stream: vi.fn(async (_id, trackId): Promise<LosslessStreamPayload | null> => {
        openedIds.push(trackId);
        if (trackId === 'q-hires-null') return null;
        return { url: 'https://cdn.qobuz.example/cd.flac', format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 }, transport: null };
      }),
    };

    const fbPick = await matchAndStreamLossless('qobuz', target, undefined, { transport: fallbackTransport, lengthSlackSec: 5 });
    expect(fbPick?.trackId).toBe('q-cd-ok');
    expect(openedIds).toEqual(['q-hires-null', 'q-cd-ok']);
  });

  it('deduplicates concurrent in-flight searches, caches empty answers for 10m, and never caches streams (D2)', async () => {
    let releaseSearch!: (rows: LosslessTrack[]) => void;
    const searchCalls: Array<{ id: string; query: string; foreground?: boolean }> = [];
    let streamCalls = 0;

    const transport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn((id, query, _limit, opts) => {
        searchCalls.push({ id, query, foreground: opts?.foreground });
        if (searchCalls.length === 1) {
          return new Promise<LosslessTrack[]>((resolve) => {
            releaseSearch = resolve;
          });
        }
        return Promise.resolve([]);
      }),
      stream: vi.fn(async () => {
        streamCalls++;
        return {
          url: `https://cdn.qobuz.example/s${streamCalls}.flac`,
          format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
          transport: null,
        };
      }),
    };

    const target = { title: 'Dramaturgy', artist: 'Eve', durationSec: 238, album: null };
    const p1 = matchAndStreamLossless('qobuz', target, undefined, { transport, foreground: false, lengthSlackSec: 5 });
    const p2 = matchAndStreamLossless('qobuz', target, undefined, { transport, foreground: true, lengthSlackSec: 5 });

    // Both callers share a single in-flight transport.search call
    expect(searchCalls).toHaveLength(1);
    releaseSearch([makeTrack({ id: 'q1', title: 'Dramaturgy', artist: 'Eve', durationSec: 238 })]);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1?.trackId).toBe('q1');
    expect(r2?.trackId).toBe('q1');
    expect(searchCalls).toHaveLength(1);
    // Stream URLs / tickets are NEVER cached by searchCache
    expect(streamCalls).toBe(2);

    // Clean empty list [] IS cached for 10 minutes
    const emptyTarget = { title: 'Unlisted Track', artist: 'Nobody', durationSec: 200, album: null };
    const emptyTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn(async () => []),
      stream: vi.fn(async () => null),
    };
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(1_000_000);
      await matchAndStreamLossless('qobuz', emptyTarget, undefined, { transport: emptyTransport });
      const callsAfterFirst = (emptyTransport.search as ReturnType<typeof vi.fn>).mock.calls.length;
      expect(callsAfterFirst).toBeGreaterThan(0);

      // Within 10m -> cache hit, 0 new search calls
      nowSpy.mockReturnValue(1_000_000 + 9 * 60_000);
      await matchAndStreamLossless('qobuz', emptyTarget, undefined, { transport: emptyTransport });
      expect((emptyTransport.search as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfterFirst);

      // After 10m -> expired, re-queries
      nowSpy.mockReturnValue(1_000_000 + 10 * 60_000 + 1);
      await matchAndStreamLossless('qobuz', emptyTarget, undefined, { transport: emptyTransport });
      expect((emptyTransport.search as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfterFirst * 2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps shared search alive when one caller cancels, and caches a clean answer even after every caller leaves (D2)', async () => {
    let releaseShared!: (rows: LosslessTrack[]) => void;
    let seenSignal: AbortSignal | undefined;

    const transport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn((_id, _query, _limit, opts) => {
        seenSignal = opts?.signal;
        return new Promise<LosslessTrack[]>((resolve) => {
          releaseShared = resolve;
        });
      }),
      stream: vi.fn(async () => ({
        url: 'https://cdn.qobuz.example/live.flac',
        format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
        transport: null,
      })),
    };

    const target = { title: 'Shared Song', artist: 'Artist', durationSec: 210, album: null };
    const abortA = new AbortController();
    const pA = matchAndStreamLossless('qobuz', target, abortA.signal, { transport });
    const pB = matchAndStreamLossless('qobuz', target, undefined, { transport });

    expect(transport.search).toHaveBeenCalledTimes(1);
    abortA.abort();

    // Cancelled caller returns null; shared transport signal stays live for Caller B
    expect(await pA).toBeNull();
    expect(seenSignal?.aborted).toBe(false);

    releaseShared([makeTrack({ id: 'live-1', title: 'Shared Song', artist: 'Artist', durationSec: 210 })]);
    const resB = await pB;
    expect(resB?.trackId).toBe('live-1');

    // Clean result was cached for subsequent callers
    const resC = await matchAndStreamLossless('qobuz', target, undefined, { transport });
    expect(resC?.trackId).toBe('live-1');
    expect(transport.search).toHaveBeenCalledTimes(1);

    // Already-aborted caller never sends an unsent request
    clearLosslessLookups();
    const preAborted = new AbortController();
    preAborted.abort();
    const unsentTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn(async () => []),
      stream: vi.fn(async () => null),
    };
    expect(await matchAndStreamLossless('qobuz', target, preAborted.signal, { transport: unsentTransport })).toBeNull();
    expect(unsentTransport.search).not.toHaveBeenCalled();

    // When EVERY in-flight caller aborts, the IPC search still finishes
    let lastSignal: AbortSignal | undefined;
    let releaseOrphan!: (rows: LosslessTrack[]) => void;
    let searchCount = 0;
    const allAbortTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn((_id, _query, _limit, opts) => {
        searchCount++;
        lastSignal = opts?.signal;
        if (searchCount === 1) {
          return new Promise<LosslessTrack[]>((resolve) => {
            releaseOrphan = resolve;
          });
        }
        return Promise.resolve([makeTrack({ id: 'fresh-1', title: 'Orphan Song', artist: 'Artist', durationSec: 200 })]);
      }),
      stream: vi.fn(async () => ({
        url: 'https://cdn.qobuz.example/fresh.flac',
        format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
        transport: null,
      })),
    };

    const orphanTarget = { title: 'Orphan Song', artist: 'Artist', durationSec: 200, album: null };
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const w1 = matchAndStreamLossless('qobuz', orphanTarget, ac1.signal, { transport: allAbortTransport });
    const w2 = matchAndStreamLossless('qobuz', orphanTarget, ac2.signal, { transport: allAbortTransport });
    ac1.abort();
    expect(lastSignal?.aborted).toBe(false);
    ac2.abort();
    expect(lastSignal?.aborted).toBe(false);
    expect(await w1).toBeNull();
    expect(await w2).toBeNull();
    releaseOrphan([makeTrack({ id: 'late', title: 'Orphan Song', artist: 'Artist', durationSec: 200 })]);
    await Promise.resolve();

    const recovered = await matchAndStreamLossless('qobuz', orphanTarget, undefined, { transport: allAbortTransport });
    expect(recovered?.trackId).toBe('late');
    expect(searchCount).toBe(1);
  });

  it('retries under foreground rules when a foreground caller joins a background search that hits 429 (D2)', async () => {
    let rejectBg!: (err: Error) => void;
    const seenForeground: Array<boolean | undefined> = [];

    const transport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn((_id, _query, _limit, opts) => {
        seenForeground.push(opts?.foreground);
        if (opts?.foreground === false) {
          return new Promise<LosslessTrack[]>((_resolve, reject) => {
            rejectBg = reject;
          });
        }
        return Promise.resolve([makeTrack({ id: 'fg-ok', title: 'RateLimited Song', artist: 'Artist', durationSec: 215 })]);
      }),
      stream: vi.fn(async () => ({
        url: 'https://cdn.qobuz.example/fg-ok.flac',
        format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
        transport: null,
      })),
    };

    const target = { title: 'RateLimited Song', artist: 'Artist', durationSec: 215, album: null };
    const bgPromise = matchAndStreamLossless('qobuz', target, undefined, { transport, foreground: false });
    const fgPromise = matchAndStreamLossless('qobuz', target, undefined, { transport, foreground: true });

    // Foreground caller joined the in-flight background search (only 1 call so far)
    expect(seenForeground).toEqual([false]);

    // Background search fails fast with 429
    rejectBg(new Error('HTTP_429'));

    const [bgRes, fgRes] = await Promise.all([bgPromise, fgPromise]);
    expect(bgRes).toBeNull();
    expect(fgRes?.trackId).toBe('fg-ok');
    expect(seenForeground).toEqual([false, true]);
  });

  it('never caches 401/403/428/429/500/timeout errors and evicts only the LRU entry past 128 items (D2)', async () => {
    const errors = [
      new Error('HTTP_401'),
      new Error('HTTP_403'),
      new Error('HTTP_428'),
      new Error('HTTP_429'),
      new Error('HTTP_500'),
      Object.assign(new Error('Request timed out'), { name: 'TimeoutError' }),
    ];

    for (let i = 0; i < errors.length; i++) {
      let calls = 0;
      const transport: LosslessResolveTransport = {
        isVerified: () => true,
        search: vi.fn(async () => {
          calls++;
          if (calls === 1) throw errors[i];
          return [makeTrack({ id: `ok-${i}`, title: `ErrTrack ${i}`, artist: 'Artist', durationSec: 200 })];
        }),
        stream: vi.fn(async () => ({
          url: `https://cdn.qobuz.example/ok-${i}.flac`,
          format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
          transport: null,
        })),
      };
      const target = { title: `ErrTrack ${i}`, artist: 'Artist', durationSec: 200, album: null };
      expect(await matchAndStreamLossless('qobuz', target, undefined, { transport })).toBeNull();
      const second = await matchAndStreamLossless('qobuz', target, undefined, { transport });
      expect(second?.trackId).toBe(`ok-${i}`);
      expect(calls).toBe(2);
    }

    // LRU eviction at 128 entries
    clearLosslessLookups();
    const seenQueries: string[] = [];
    const lruTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn(async (_id, query) => {
        seenQueries.push(query);
        const idx = query.split(' ')[0]!;
        return [makeTrack({ id: idx, title: idx, artist: 'Artist', durationSec: 200 })];
      }),
      stream: vi.fn(async (_id, trackId) => ({
        url: `https://cdn.qobuz.example/${trackId}.flac`,
        format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
        transport: null,
      })),
    };

    // Populate 128 distinct cached search entries (track0..track127)
    for (let i = 0; i < 128; i++) {
      await matchAndStreamLossless('qobuz', { title: `track${i}`, artist: 'Artist', durationSec: 200, album: null }, undefined, {
        transport: lruTransport,
      });
    }
    expect(seenQueries).toHaveLength(128);

    // Touch track0 so it becomes most recently used (0 new searches)
    await matchAndStreamLossless('qobuz', { title: 'track0', artist: 'Artist', durationSec: 200, album: null }, undefined, {
      transport: lruTransport,
    });
    expect(seenQueries).toHaveLength(128);

    // Insert track128 -> evicts ONLY track1 (LRU), keeping track0 and track2..track128
    await matchAndStreamLossless('qobuz', { title: 'track128', artist: 'Artist', durationSec: 200, album: null }, undefined, {
      transport: lruTransport,
    });
    expect(seenQueries).toHaveLength(129);

    // track0 and track2 remain cached
    await matchAndStreamLossless('qobuz', { title: 'track0', artist: 'Artist', durationSec: 200, album: null }, undefined, {
      transport: lruTransport,
    });
    await matchAndStreamLossless('qobuz', { title: 'track2', artist: 'Artist', durationSec: 200, album: null }, undefined, {
      transport: lruTransport,
    });
    expect(seenQueries).toHaveLength(129);

    // track1 was evicted -> triggers a fresh search
    await matchAndStreamLossless('qobuz', { title: 'track1', artist: 'Artist', durationSec: 200, album: null }, undefined, {
      transport: lruTransport,
    });
    expect(seenQueries).toHaveLength(130);
  });

  it('clears search cache on provider off, session forget, and manual upgrade clear (D2)', async () => {
    const prevSnapshot = useGriffinLossless.getState().snapshot;
    const baseSnap = {
      autoVerify: false,
      authMode: 'external' as const,
      lastPersistError: null,
      pending: null,
      providers: {
        tidal: { id: 'tidal' as const, label: 'Tidal', enabled: true, priority: 0, verified: true, expired: false, expiresAtMs: null, suppressed: false },
        qobuz: { id: 'qobuz' as const, label: 'Qobuz', enabled: true, priority: 1, verified: true, expired: false, expiresAtMs: null, suppressed: false },
      },
    };
    useGriffinLossless.setState({ snapshot: baseSnap });
    try {
      const counts: Record<LosslessProviderId, number> = { tidal: 0, qobuz: 0 };
      const transport: LosslessResolveTransport = {
        isVerified: () => true,
        search: vi.fn(async (id: LosslessProviderId) => {
          counts[id]++;
          return [makeTrack({ id: `${id}-1`, title: 'ClearTest', artist: 'Artist', durationSec: 200 })];
        }),
        stream: vi.fn(async (id: LosslessProviderId): Promise<LosslessStreamPayload> => ({
          url: `https://cdn.${id}.example/1.flac`,
          format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
          transport: null,
        })),
      };
      const target = { title: 'ClearTest', artist: 'Artist', durationSec: 200, album: null };

      await matchAndStreamLossless('tidal', target, undefined, { transport });
      await matchAndStreamLossless('qobuz', target, undefined, { transport });
      expect(counts).toEqual({ tidal: 1, qobuz: 1 });

      // Provider off for tidal clears ONLY tidal cache, leaving qobuz cached
      useGriffinLossless.setState({
        snapshot: {
          ...baseSnap,
          providers: { ...baseSnap.providers, tidal: { ...baseSnap.providers.tidal, enabled: false } },
        },
      });
      await matchAndStreamLossless('tidal', target, undefined, { transport });
      await matchAndStreamLossless('qobuz', target, undefined, { transport });
      expect(counts).toEqual({ tidal: 2, qobuz: 1 });

      // Session forget (verified: true -> false) for qobuz clears qobuz cache
      useGriffinLossless.setState({ snapshot: baseSnap });
      useGriffinLossless.setState({
        snapshot: {
          ...baseSnap,
          providers: { ...baseSnap.providers, qobuz: { ...baseSnap.providers.qobuz, verified: false } },
        },
      });
      await matchAndStreamLossless('qobuz', target, undefined, { transport });
      expect(counts).toEqual({ tidal: 2, qobuz: 2 });

      // Manual upgrade (clearLosslessLookups) clears both providers
      clearLosslessLookups();
      await matchAndStreamLossless('tidal', target, undefined, { transport });
      await matchAndStreamLossless('qobuz', target, undefined, { transport });
      expect(counts).toEqual({ tidal: 3, qobuz: 3 });

      for (const key of ['enabled', 'verified'] as const) {
        useGriffinLossless.setState({ snapshot: baseSnap });
        clearLosslessLookups();
        let release!: (rows: LosslessTrack[]) => void;
        const search = vi.fn((...args: Parameters<LosslessResolveTransport['search']>) => transport.search(...args)).mockImplementationOnce(() => new Promise<LosslessTrack[]>((resolve) => { release = resolve; }));
        const opts = { transport: { ...transport, search } };
        const pending = matchAndStreamLossless('qobuz', target, undefined, opts);
        useGriffinLossless.setState({ snapshot: {
          ...baseSnap, providers: { ...baseSnap.providers, qobuz: { ...baseSnap.providers.qobuz, [key]: false } },
        } });
        expect(search.mock.calls[0]?.[3]?.signal?.aborted).toBe(true);
        useGriffinLossless.setState({ snapshot: baseSnap });
        release([makeTrack({ ...target, id: 'stale' })]);
        expect(await pending).toBeNull();
        expect((await matchAndStreamLossless('qobuz', target, undefined, opts))?.trackId).toBe('qobuz-1');
        expect(search).toHaveBeenCalledTimes(2);
      }
    } finally {
      useGriffinLossless.setState({ snapshot: prevSnapshot });
    }
  });

  describe('multi-row lossless selection', () => {
    const title = 'Song (From "Movie")';
    const target = { title, artist: 'Artist', album: null, durationSec: 238 };
    const row = (id: string, album = 'Alpha', bits = 16, hz = 44100, name = title) =>
      makeTrack({ ...target, title: name, id, album, maxBitDepth: bits, maxSampleRateHz: hz });
    const format = (r: LosslessTrack) => ({
      codec: 'flac', kbps: null, bitDepth: r.maxBitDepth ?? 24, sampleRateHz: r.maxSampleRateHz ?? 96000,
    });
    async function run(qobuz: LosslessTrack[], tidal: LosslessTrack[], first: LosslessProviderId, asked = target) {
      clearLosslessLookups();
      const rows = { tidal, qobuz };
      const opened: string[] = [];
      const transport: LosslessResolveTransport = {
        isVerified: (id) => rows[id].length > 0,
        search: async (id) => rows[id],
        stream: async (id, key) => {
          opened.push(key);
          if (key.startsWith('dead')) return null;
          return { format: format(rows[id].find((r) => r.id === key)!), url: 'https://cdn.example/audio.flac', transport: null };
        },
      };
      const order: LosslessProviderId[] = first === 'tidal' ? ['tidal', 'qobuz'] : ['qobuz', 'tidal'];
      const picked = await resolveBuiltInLosslessSequential(order, asked, undefined, { transport });
      return { picked, opened, order };
    }

    it.each(['tidal', 'qobuz'] as const)('takes the 24-bit copy of the same recording number whoever it is credited to (%s first)', async (first) => {
      const asked = { ...target, artist: 'Artist, Guest' };
      const pick = async (tidalIsrc: string | null, qobuzIsrc: string | null) =>
        (
          await run(
            [{ ...row('q', 'Alpha', 24, 96000), isrc: qobuzIsrc }],
            [{ ...row('t'), artist: asked.artist, isrc: tidalIsrc }],
            first,
            asked,
          )
        ).picked?.trackId;
      expect(await pick('USAAA1300001', 'us-aaa-13-00001')).toBe('q');
      expect(await pick(null, null)).toBe('t');
      expect(await pick('USAAA1300001', null)).toBe('t');
      expect(await pick('USAAA1300001', 'USAAA1300002')).toBe('t');
    });

    it('keeps the title context bonus ahead of a higher-rate peer', async () => {
      const { picked } = await run([row('top', 'Beta', 24), row('peer', 'Beta', 24, 96000, 'Song')], [row('t')], 'qobuz');
      expect(picked?.trackId).toBe('top');
    });

    it("plays the asked singer's 16-bit version, never another's 24-bit one", async () => {
      const asked = { ...target, title: 'Song (Vocal. 이스마엘)' };
      const wrong = row('wrong', 'Alpha', 24, 96000, 'Song (Vocal. 히스클리프)');
      const right = row('right', 'Alpha', 16, 44100, asked.title);
      expect((await run([wrong, right], [], 'qobuz', asked)).picked?.trackId).toBe('right');
      expect((await run([wrong], [right], 'qobuz', asked)).picked?.trackId).toBe('right');
      expect((await run([wrong], [], 'qobuz', asked)).picked).toBeNull();
    });

    it('does not switch albums after skipping an equal-quality peer', async () => {
      const { picked, opened } = await run([row('q'), row('other', 'Beta')], [row('t', 'Alpha', 16, 44100, 'Song')], 'tidal');
      expect(picked?.trackId).toBe('t');
      expect(opened).toEqual(['t']);
    });

    it('reserves an attempt for the original top row even with three broken peers', async () => {
      const { picked, opened } = await run([row('top'), ...[1, 2, 3].map((n) => row('dead' + n, 'Alpha', 24))], [], 'qobuz');
      expect(picked?.trackId).toBe('top');
      expect(opened).toHaveLength(3);
    });

    it.each([{}, { maxBitDepth: 24 }, { maxSampleRateHz: 96000 }])('keeps order for incomplete labels %j', async (label) => {
      const { picked } = await run([makeTrack({ ...target, album: 'Alpha', id: 'unknown', ...label }), row('cd')], [], 'qobuz');
      expect(picked?.trackId).toBe('unknown');
    });

    it('keeps the old recording and at least its quality across 2500 seeded catalogues', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      try {
        let seed = 73821;
        const next = (n: number) => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) >>> 8) % n;
        const generate = (provider: LosslessProviderId) => Array.from({ length: 1 + next(3) }, (_, i) => {
          const quality = provider === 'tidal' ? 0 : next(3);
          return row(provider + i, next(2) ? 'Alpha' : 'Beta', quality ? 24 : 16, quality === 2 ? 96000 : 44100, next(2) ? title : 'Song');
        });
        for (let i = 0; i < 2500; i++) {
          const rows = { tidal: generate('tidal'), qobuz: generate('qobuz') };
          const { picked, order } = await run(rows.qobuz, rows.tidal, next(2) ? 'tidal' : 'qobuz');
          // All rows open and have identical duration. The old resolver opened the first ranked row per provider.
          const old = selectBestAvailable(order.map((id) => {
            const match = preferredRows(rankedForSource(rows[id], target), () => 1)[0]!;
            return { match, stream: { format: format(match.candidate) } };
          }))!;
          if (!picked?.match || !canCompareQualityWith(picked.match, old.match) || isBetter(old.stream.format, picked.format)) {
            throw new Error(JSON.stringify({ i, order, rows, expected: old.match.candidate.id, actual: picked?.trackId }));
          }
        }
      } finally {
        debugSpy.mockRestore();
        logSpy.mockRestore();
      }
    }, 30_000);
  });

  it('preserves identical final choice across Tidal/Qobuz quality table while cutting unnecessary broker calls (D3)', async () => {
    type AnswerKind = '16/44.1' | '24/96' | 'unknown->16/44.1' | 'unknown->24/96' | 'unknown-stream' | 'missing' | 'error';

    interface TableCase {
      name: string;
      order: readonly ('tidal' | 'qobuz')[];
      tidal: AnswerKind;
      qobuz: AnswerKind;
      tidalAlbum?: string;
      qobuzAlbum?: string;
      expectedConfigId: string | null;
      expectedBitDepth?: number | null;
      expectedTidalStreamCalls: number;
      expectedQobuzSearchCalls: number;
      expectedQobuzStreamCalls: number;
      expectedTidalSearchCalls?: number;
    }

    const cases: TableCase[] = [
      // Tidal first, Qobuz second (Option A)
      {
        name: 'Tidal 16/44.1 + Qobuz 16/44.1 -> keeps Tidal, 0 Qobuz stream calls',
        order: ['tidal', 'qobuz'],
        tidal: '16/44.1',
        qobuz: '16/44.1',
        expectedConfigId: 'lossless:tidal',
        expectedBitDepth: 16,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 0,
      },
      {
        name: 'Tidal 16/44.1 + Qobuz 24/96 -> opens Qobuz and upgrades to 24/96',
        order: ['tidal', 'qobuz'],
        tidal: '16/44.1',
        qobuz: '24/96',
        expectedConfigId: 'lossless:qobuz',
        expectedBitDepth: 24,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
      },
      {
        name: 'Tidal 16/44.1 + Qobuz unknown->24/96 -> opens Qobuz and upgrades to 24/96',
        order: ['tidal', 'qobuz'],
        tidal: '16/44.1',
        qobuz: 'unknown->24/96',
        expectedConfigId: 'lossless:qobuz',
        expectedBitDepth: 24,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
      },
      {
        name: 'Tidal 16/44.1 + Qobuz unknown->16/44.1 -> opens Qobuz, tie keeps Tidal',
        order: ['tidal', 'qobuz'],
        tidal: '16/44.1',
        qobuz: 'unknown->16/44.1',
        expectedConfigId: 'lossless:tidal',
        expectedBitDepth: 16,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
      },
      {
        name: 'Tidal unknown stream quality + Qobuz 16/44.1 -> keeps today behavior, opens Qobuz and picks Qobuz',
        order: ['tidal', 'qobuz'],
        tidal: 'unknown-stream',
        qobuz: '16/44.1',
        expectedConfigId: 'lossless:qobuz',
        expectedBitDepth: 16,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
      },
      {
        name: 'Tidal missing + Qobuz 16/44.1 -> picks Qobuz',
        order: ['tidal', 'qobuz'],
        tidal: 'missing',
        qobuz: '16/44.1',
        expectedConfigId: 'lossless:qobuz',
        expectedBitDepth: 16,
        expectedTidalStreamCalls: 0,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
      },
      {
        name: 'Tidal error + Qobuz 24/96 -> picks Qobuz',
        order: ['tidal', 'qobuz'],
        tidal: 'error',
        qobuz: '24/96',
        expectedConfigId: 'lossless:qobuz',
        expectedBitDepth: 24,
        expectedTidalStreamCalls: 0,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
      },
      {
        name: 'Tidal 16/44.1 + Qobuz missing -> keeps Tidal',
        order: ['tidal', 'qobuz'],
        tidal: '16/44.1',
        qobuz: 'missing',
        expectedConfigId: 'lossless:tidal',
        expectedBitDepth: 16,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 2,
        expectedQobuzStreamCalls: 0,
      },
      {
        name: 'Tidal 16/44.1 + Qobuz error -> keeps Tidal',
        order: ['tidal', 'qobuz'],
        tidal: '16/44.1',
        qobuz: 'error',
        expectedConfigId: 'lossless:tidal',
        expectedBitDepth: 16,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 0,
      },
      // Qobuz first, Tidal second (early stop via isBetter + tie rule)
      {
        name: 'Qobuz 16/44.1 + Tidal 16/44.1 -> early stop skips Tidal completely (tie rule)',
        order: ['qobuz', 'tidal'],
        tidal: '16/44.1',
        qobuz: '16/44.1',
        expectedConfigId: 'lossless:qobuz',
        expectedBitDepth: 16,
        expectedTidalSearchCalls: 0,
        expectedTidalStreamCalls: 0,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
      },
      {
        name: 'Qobuz 24/96 + Tidal 16/44.1 -> early stop skips Tidal completely',
        order: ['qobuz', 'tidal'],
        tidal: '16/44.1',
        qobuz: '24/96',
        expectedConfigId: 'lossless:qobuz',
        expectedBitDepth: 24,
        expectedTidalSearchCalls: 0,
        expectedTidalStreamCalls: 0,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
      },
      {
        name: 'Qobuz unknown stream quality + Tidal 16/44.1 -> does NOT skip Tidal, picks Tidal',
        order: ['qobuz', 'tidal'],
        tidal: '16/44.1',
        qobuz: 'unknown-stream',
        expectedConfigId: 'lossless:tidal',
        expectedBitDepth: 16,
        expectedTidalSearchCalls: 1,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
      },
      {
        name: 'Qobuz missing + Tidal 16/44.1 -> falls back to Tidal',
        order: ['qobuz', 'tidal'],
        tidal: '16/44.1',
        qobuz: 'missing',
        expectedConfigId: 'lossless:tidal',
        expectedBitDepth: 16,
        expectedTidalSearchCalls: 1,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 2,
        expectedQobuzStreamCalls: 0,
      },
      {
        name: 'Qobuz error + Tidal 16/44.1 -> falls back to Tidal',
        order: ['qobuz', 'tidal'],
        tidal: '16/44.1',
        qobuz: 'error',
        expectedConfigId: 'lossless:tidal',
        expectedBitDepth: 16,
        expectedTidalSearchCalls: 1,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 0,
      },
      // Confidence-anchored cases (Decision 10) and mirror
      {
        name: 'Qobuz 1st lower-confidence 24/96 + Tidal 2nd higher-confidence 16/44.1 -> searches & picks Tidal',
        order: ['qobuz', 'tidal'],
        qobuz: '24/96',
        qobuzAlbum: 'Greatest Hits',
        tidal: '16/44.1',
        tidalAlbum: 'Bunka',
        expectedConfigId: 'lossless:tidal',
        expectedBitDepth: 16,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
        expectedTidalSearchCalls: 1,
        expectedTidalStreamCalls: 1,
      },
      {
        name: 'Qobuz 1st lower-confidence 24/96 + Tidal 2nd equal lower-confidence 16/44.1 -> searches Tidal (0 broker), skips Tidal stream',
        order: ['qobuz', 'tidal'],
        qobuz: '24/96',
        qobuzAlbum: 'Greatest Hits',
        tidal: '16/44.1',
        tidalAlbum: 'Other Compilation',
        expectedConfigId: 'lossless:qobuz',
        expectedBitDepth: 24,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
        expectedTidalSearchCalls: 1,
        expectedTidalStreamCalls: 0,
      },
      {
        name: 'Mirror: Tidal 1st lower-confidence 16/44.1 + Qobuz 2nd higher-confidence 16/44.1 -> opens & picks Qobuz',
        order: ['tidal', 'qobuz'],
        tidal: '16/44.1',
        tidalAlbum: 'Greatest Hits',
        qobuz: '16/44.1',
        qobuzAlbum: 'Bunka',
        expectedConfigId: 'lossless:qobuz',
        expectedBitDepth: 16,
        expectedTidalSearchCalls: 1,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 1,
      },
      {
        name: 'Mirror: Tidal 1st higher-confidence 16/44.1 + Qobuz 2nd lower-confidence 24/96 -> skips Qobuz stream, keeps Tidal',
        order: ['tidal', 'qobuz'],
        tidal: '16/44.1',
        tidalAlbum: 'Bunka',
        qobuz: '24/96',
        qobuzAlbum: 'Greatest Hits',
        expectedConfigId: 'lossless:tidal',
        expectedBitDepth: 16,
        expectedTidalSearchCalls: 1,
        expectedTidalStreamCalls: 1,
        expectedQobuzSearchCalls: 1,
        expectedQobuzStreamCalls: 0,
      },
    ];

    const target = { title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238 };

    for (const tc of cases) {
      clearLosslessLookups();
      const searchCount: Record<LosslessProviderId, number> = { tidal: 0, qobuz: 0 };
      const streamCount: Record<LosslessProviderId, number> = { tidal: 0, qobuz: 0 };

      const transport: LosslessResolveTransport = {
        isVerified: () => true,
        search: vi.fn(async (id: LosslessProviderId) => {
          searchCount[id]++;
          const kind = tc[id];
          if (kind === 'missing') return [];
          if (kind === 'error') throw new Error('HTTP_500');
          const meta =
            kind === '16/44.1'
              ? { maxBitDepth: 16, maxSampleRateHz: 44100 }
              : kind === '24/96'
                ? { maxBitDepth: 24, maxSampleRateHz: 96000 }
                : {};
          const album = id === 'tidal' ? (tc.tidalAlbum ?? 'Bunka') : (tc.qobuzAlbum ?? 'Bunka');
          return [makeTrack({ id: `${id}-1`, title: 'Dramaturgy', artist: 'Eve', album, durationSec: 238, ...meta })];
        }),
        stream: vi.fn(async (id: LosslessProviderId): Promise<LosslessStreamPayload> => {
          streamCount[id]++;
          const kind = tc[id];
          const url = id === 'tidal' ? SAMPLE_DASH_DATA_URI : 'https://cdn.qobuz.example/q.flac';
          const transportKind: 'dash' | null = id === 'tidal' ? 'dash' : null;
          if (kind === '24/96' || kind === 'unknown->24/96') {
            return { url, format: { codec: 'flac', kbps: null, sampleRateHz: 96000, bitDepth: 24 }, transport: transportKind };
          }
          if (kind === 'unknown-stream') {
            return { url, format: { codec: 'flac', kbps: null, sampleRateHz: null, bitDepth: null }, transport: transportKind };
          }
          return { url, format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 }, transport: transportKind };
        }),
      };

      const picked = await resolveBuiltInLosslessSequential(tc.order, target, undefined, { transport, lengthSlackSec: 5 });
      expect(picked?.configId ?? null, tc.name).toBe(tc.expectedConfigId);
      if (tc.expectedBitDepth !== undefined) {
        expect(picked?.format.bitDepth ?? null, tc.name).toBe(tc.expectedBitDepth);
      }
      expect(streamCount.tidal, `${tc.name} tidal streams`).toBe(tc.expectedTidalStreamCalls);
      expect(searchCount.qobuz, `${tc.name} qobuz searches`).toBe(tc.expectedQobuzSearchCalls);
      expect(streamCount.qobuz, `${tc.name} qobuz streams`).toBe(tc.expectedQobuzStreamCalls);
      if (tc.expectedTidalSearchCalls !== undefined) {
        expect(searchCount.tidal, `${tc.name} tidal searches`).toBe(tc.expectedTidalSearchCalls);
      }
    }
  });

  it('skips Qobuz stream open when a 24/96 Qobuz row is not a same-recording peer of Tidal (D3)', async () => {
    const streamCount: Record<LosslessProviderId, number> = { tidal: 0, qobuz: 0 };
    const target = { title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238 };
    const transport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn(async (id: LosslessProviderId) =>
        id === 'tidal'
          ? [makeTrack({ id: 't1', title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238 })]
          : [makeTrack({ id: 'q-other', title: 'Dramaturgy', artist: 'Eve', album: 'Greatest Hits', durationSec: 238, maxBitDepth: 24, maxSampleRateHz: 96000 })],
      ),
      stream: vi.fn(async (id: LosslessProviderId): Promise<LosslessStreamPayload> => {
        streamCount[id]++;
        return {
          url: id === 'tidal' ? SAMPLE_DASH_DATA_URI : 'https://cdn.qobuz.example/q.flac',
          format: { codec: 'flac', kbps: null, sampleRateHz: id === 'tidal' ? 44100 : 96000, bitDepth: id === 'tidal' ? 16 : 24 },
          transport: id === 'tidal' ? 'dash' : null,
        };
      }),
    };

    const picked = await resolveBuiltInLosslessSequential(['tidal', 'qobuz'], target, undefined, { transport, lengthSlackSec: 5 });
    expect(picked?.configId).toBe('lossless:tidal');
    expect(streamCount).toEqual({ tidal: 1, qobuz: 0 });
  });

  it('propagates abort signal directly to in-flight broker stream calls and stops remaining providers (D3)', async () => {
    let streamSignal: AbortSignal | undefined;
    const called: string[] = [];
    const controller = new AbortController();

    const transport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn(async (id) => {
        called.push(`search:${id}`);
        return [makeTrack({ id: `${id}-1`, title: 'Dramaturgy', artist: 'Eve', durationSec: 238 })];
      }),
      stream: vi.fn((id, _trackId, opts) => {
        called.push(`stream:${id}`);
        streamSignal = opts?.signal;
        return new Promise<LosslessStreamPayload | null>((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }),
    };

    const promise = resolveBuiltInLosslessSequential(
      ['tidal', 'qobuz'],
      { title: 'Dramaturgy', artist: 'Eve', durationSec: 238, album: null },
      controller.signal,
      { transport },
    );

    await vi.waitFor(() => expect(streamSignal).toBeDefined());
    expect(streamSignal?.aborted).toBe(false);

    controller.abort();
    expect(streamSignal?.aborted).toBe(true);
    expect(await promise).toBeNull();
    expect(called).toEqual(['search:tidal', 'stream:tidal']);
  });

  it('overlaps only YouTube Music hl=en with localized primary search, preserves order, and cancels on hit or abort (D4)', async () => {
    let releasePrimarySearch!: (rows: LosslessTrack[]) => void;
    let tier1StartedDuringPrimary = false;
    let primaryResolved = false;

    const searchAppleMusic = vi.fn().mockResolvedValue([]);
    const searchYouTubeMusic = vi.fn().mockResolvedValue([]);
    const fetchYouTubeEnglish = vi.fn(async () => {
      if (!primaryResolved) tier1StartedDuringPrimary = true;
      return { title: 'Through the Night', artist: 'IU' };
    });

    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish,
        searchAppleMusic,
        searchYouTubeMusic,
        currentLanguage: () => 'ko-KR',
      },
    });

    let firstQuery = true;
    const transport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn((_id, query) => {
        if (firstQuery) {
          firstQuery = false;
          return new Promise<LosslessTrack[]>((resolve) => {
            releasePrimarySearch = (rows) => {
              primaryResolved = true;
              resolve(rows);
            };
          });
        }
        if (query.toLowerCase().includes('through the night')) {
          return Promise.resolve([
            makeTrack({ id: 'en-hit', title: 'Through the Night', artist: 'IU', durationSec: 253 }),
          ]);
        }
        return Promise.resolve([]);
      }),
      stream: vi.fn(async (): Promise<LosslessStreamPayload> => ({
        url: SAMPLE_DASH_DATA_URI,
        format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
        transport: 'dash',
      })),
    };

    const lookupPromise = matchAndStreamLossless(
      'tidal',
      { videoId: 'BzYnNdJhZQw', title: '밤편지', artist: '아이유(IU)', durationSec: 253, album: null },
      undefined,
      { transport, lengthSlackSec: 5 },
    );

    // Tier 1 hl=en MUST already have started while primary search is still pending, whereas Tier 2/YT search MUST NOT.
    await vi.waitFor(() => expect(fetchYouTubeEnglish).toHaveBeenCalledTimes(1));
    expect(tier1StartedDuringPrimary).toBe(true);
    expect(searchAppleMusic).not.toHaveBeenCalled();
    expect(searchYouTubeMusic).not.toHaveBeenCalled();

    releasePrimarySearch([]);
    const resolved = await lookupPromise;
    expect(resolved?.trackId).toBe('en-hit');
    // Reused the pre-started Tier 1 call via once() — never called twice
    expect(fetchYouTubeEnglish).toHaveBeenCalledTimes(1);

    // Primary hit keeps primary match and aborts unneeded Tier 1 without unhandled rejection
    clearLosslessLookups();
    resetOriginalNamesForTest();
    let hitTier1Signal: AbortSignal | undefined;
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: vi.fn((_vid: string, sig?: AbortSignal) => {
          hitTier1Signal = sig;
          return new Promise<OriginalName | null>((_resolve, reject) => {
            sig?.addEventListener('abort', () => reject(new Error('Tier1 aborted')));
          });
        }),
        searchAppleMusic: vi.fn().mockResolvedValue([]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([]),
        currentLanguage: () => 'ko-KR',
      },
    });
    const primaryHitTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn(async () => [makeTrack({ id: 'kr-primary', title: '밤편지', artist: '아이유(IU)', durationSec: 253 })]),
      stream: vi.fn(async (): Promise<LosslessStreamPayload> => ({
        url: SAMPLE_DASH_DATA_URI,
        format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
        transport: 'dash',
      })),
    };
    const primaryPicked = await matchAndStreamLossless(
      'tidal',
      { videoId: 'BzYnNdJhZQ2', title: '밤편지', artist: '아이유(IU)', durationSec: 253, album: null },
      undefined,
      { transport: primaryHitTransport, lengthSlackSec: 5 },
    );
    expect(primaryPicked?.trackId).toBe('kr-primary');
    expect(hitTier1Signal?.aborted).toBe(true);

    // Lookup abort cancels pre-started Tier 1 signal immediately
    clearLosslessLookups();
    resetOriginalNamesForTest();
    let abortTier1Signal: AbortSignal | undefined;
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: vi.fn((_vid: string, sig?: AbortSignal) => {
          abortTier1Signal = sig;
          return new Promise<OriginalName | null>(() => {});
        }),
        searchAppleMusic: vi.fn().mockResolvedValue([]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([]),
        currentLanguage: () => 'ko-KR',
      },
    });
    const pendingTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn((_id, _q, _l, opts) => new Promise<LosslessTrack[]>((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
        });
      })),
      stream: vi.fn(async () => null),
    };
    const ac = new AbortController();
    const abortedLookup = matchAndStreamLossless(
      'tidal',
      { videoId: 'BzYnNdJhZQ3', title: '밤편지', artist: '아이유(IU)', durationSec: 253, album: null },
      ac.signal,
      { transport: pendingTransport },
    );
    await vi.waitFor(() => expect(abortTier1Signal).toBeDefined());
    expect(abortTier1Signal?.aborted).toBe(false);
    ac.abort();
    expect(abortTier1Signal?.aborted).toBe(true);
    expect(await abortedLookup).toBeNull();
  });

  it('does not cancel a shared in-flight hl=en caller or cache an abort as no English name on primary hit (D4)', async () => {
    // 1) Another caller (e.g. lyrics / another deck) shares the same in-flight hl=en lookup when primary hits
    let sharedSignal: AbortSignal | undefined;
    let releaseShared!: (val: OriginalName | null) => void;
    const sharedFetch = vi.fn((_vid: string, sig?: AbortSignal) => {
      sharedSignal = sig;
      return new Promise<OriginalName | null>((resolve) => {
        releaseShared = resolve;
      });
    });
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: sharedFetch,
        searchAppleMusic: vi.fn().mockResolvedValue([]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([]),
        currentLanguage: () => 'ko-KR',
      },
    });

    const otherCaller = fromYouTubeMusicInEnglish('BzYnNdJhZQ4', '밤편지', '아이유(IU)');
    await vi.waitFor(() => expect(sharedFetch).toHaveBeenCalledTimes(1));

    const hitTransport: LosslessResolveTransport = {
      isVerified: () => true,
      search: vi.fn(async () => [makeTrack({ id: 'kr-hit', title: '밤편지', artist: '아이유(IU)', durationSec: 253 })]),
      stream: vi.fn(async (): Promise<LosslessStreamPayload> => ({
        url: SAMPLE_DASH_DATA_URI,
        format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
        transport: 'dash',
      })),
    };

    const picked = await matchAndStreamLossless(
      'tidal',
      { videoId: 'BzYnNdJhZQ4', title: '밤편지', artist: '아이유(IU)', durationSec: 253, album: null },
      undefined,
      { transport: hitTransport, lengthSlackSec: 5 },
    );
    expect(picked?.trackId).toBe('kr-hit');
    // Primary hit aborted ONLY matchAndStreamLossless's own signal; shared hl=en fetch stays alive for otherCaller
    expect(sharedSignal?.aborted).toBe(false);
    expect(sharedFetch).toHaveBeenCalledTimes(1);

    releaseShared({ title: 'Through the Night', artist: 'IU' });
    expect(await otherCaller).toEqual({ title: 'Through the Night', artist: 'IU' });

    // 2) Sole caller aborting on primary hit MUST NOT store a negative "no English name" cache entry
    clearLosslessLookups();
    resetOriginalNamesForTest();
    let callNum = 0;
    let releaseLateNull!: (val: OriginalName | null) => void;
    const retryFetch = vi.fn((_vid: string, sig?: AbortSignal) => {
      callNum++;
      if (callNum === 1) {
        return new Promise<OriginalName | null>((resolve) => {
          releaseLateNull = resolve;
        });
      }
      expect(sig?.aborted).toBe(false);
      return Promise.resolve({ title: 'Through the Night', artist: 'IU' });
    });
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: retryFetch,
        searchAppleMusic: vi.fn().mockResolvedValue([]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([]),
        currentLanguage: () => 'ko-KR',
      },
    });

    const hit2 = await matchAndStreamLossless(
      'tidal',
      { videoId: 'BzYnNdJhZQ5', title: '밤편지', artist: '아이유(IU)', durationSec: 253, album: null },
      undefined,
      { transport: hitTransport, lengthSlackSec: 5 },
    );
    expect(hit2?.trackId).toBe('kr-hit');
    // Even if the aborted first fetch resolves null late, it must NOT poison the negative cache
    releaseLateNull(null);
    await Promise.resolve();

    const later = await fromYouTubeMusicInEnglish('BzYnNdJhZQ5', '밤편지', '아이유(IU)');
    expect(later).toEqual({ title: 'Through the Night', artist: 'IU' });
    expect(retryFetch).toHaveBeenCalledTimes(2);
  });

  it('skips refused providers across playback, download, prefetch, and search without name lookups or cached misses, and drops remaining candidates at once (Rule 3)', async () => {
    vi.useFakeTimers();
    const prevSnapshot = useGriffinLossless.getState().snapshot;
    try {
      const t0 = Date.parse('2026-12-23T02:00:00.000Z');
      vi.setSystemTime(t0);
      const fetchYouTubeEnglish = vi.fn().mockResolvedValue({ title: 'Through the Night', artist: 'IU' });
      configureOriginalNames({
        transport: {
          fetchYouTubeEnglish,
          searchAppleMusic: vi.fn().mockResolvedValue([]),
          searchYouTubeMusic: vi.fn().mockResolvedValue([]),
          currentLanguage: () => 'ko-KR',
        },
      });

      const makeSnap = (qobuzRefusedUntilMs: number | null) => ({
        autoVerify: true,
        authMode: 'external' as const,
        lastPersistError: null,
        pending: null,
        providers: {
          tidal: {
            id: 'tidal' as const,
            label: 'Tidal',
            enabled: true,
            priority: 1,
            verified: true,
            expired: false,
            expiresAtMs: t0 + 4 * 3_600_000,
            suppressed: false,
            refusedUntilMs: null,
          },
          qobuz: {
            id: 'qobuz' as const,
            label: 'Qobuz',
            enabled: true,
            priority: 0,
            verified: true,
            expired: false,
            expiresAtMs: t0 + 4 * 3_600_000,
            suppressed: false,
            refusedUntilMs: qobuzRefusedUntilMs,
          },
        },
      });

      const search = vi.fn(async (id: LosslessProviderId, query: string) =>
        query.includes('좋은 날')
          ? [makeTrack({ id: `${id}-gd`, title: '좋은 날', artist: '아이유', durationSec: 235 })]
          : [
              makeTrack({ id: `${id}-1`, title: '밤편지', artist: '아이유', durationSec: 253 }),
              makeTrack({ id: `${id}-2`, title: '밤편지', artist: '아이유', durationSec: 253 }),
              makeTrack({ id: `${id}-3`, title: '밤편지', artist: '아이유', durationSec: 253 }),
            ],
      );
      const stream = vi.fn(async (id: LosslessProviderId, trackId: string): Promise<LosslessStreamPayload | null> => {
        if (id === 'qobuz' && trackId === 'qobuz-1') {
          useGriffinLossless.setState({ snapshot: makeSnap(t0 + 30 * 60_000) });
          throw new Error('PROVIDER_REFUSED');
        }
        return {
          url: `https://cdn.example/${id}/${trackId}.flac`,
          format: { codec: 'flac', kbps: null, sampleRateHz: 44100, bitDepth: 16 },
          transport: null,
        };
      });
      const transport: LosslessResolveTransport = {
        isVerified: (id) => {
          const p = useGriffinLossless.getState().snapshot?.providers[id];
          return Boolean(p?.enabled && p?.verified && !(typeof p.refusedUntilMs === 'number' && p.refusedUntilMs > Date.now()));
        },
        search,
        stream,
      };

      // 1) Mid-song refusal on candidate #1 drops candidates #2 and #3 at once and advances to Tidal immediately
      useGriffinLossless.setState({ loaded: true, snapshot: makeSnap(null) });
      const target = { videoId: 'vid-refusal-1', title: '밤편지', artist: '아이유', durationSec: 253, album: null };
      const picked = await resolveBuiltInLosslessSequential(['qobuz', 'tidal'], target, undefined, {
        transport,
        lengthSlackSec: 5,
      });
      expect(picked?.configId).toBe('lossless:tidal');
      expect(stream.mock.calls.filter(([id]) => id === 'qobuz')).toEqual([['qobuz', 'qobuz-1', undefined]]);

      // 2) While Qobuz is refused: playback/download/prefetch/source-search skip Qobuz with 0 search/stream/name calls
      search.mockClear();
      stream.mockClear();
      fetchYouTubeEnglish.mockClear();
      const target2 = { videoId: 'vid-refusal-2', title: '좋은 날', artist: '아이유', durationSec: 235, album: null };
      expect(await matchAndStreamLossless('qobuz', target2, undefined, { transport, forDownload: true })).toBeNull();
      expect(await streamLosslessForKey('lossless:qobuz:qobuz-1', { transport })).toBeNull();
      await warmLosslessSearch(target2, transport);
      const searchHits = await searchBuiltInLossless('아이유', 10, transport);
      expect(search.mock.calls.some(([id]) => id === 'qobuz')).toBe(false);
      expect(stream.mock.calls.some(([id]) => id === 'qobuz')).toBe(false);
      expect(fetchYouTubeEnglish).not.toHaveBeenCalled();
      expect(searchHits.every((h) => h.source.id === 'lossless:tidal')).toBe(true);

      // 3) After 30 minutes pass, no miss was cached and the same song is looked up on Qobuz again
      vi.advanceTimersByTime(30 * 60_000);
      stream.mockImplementation(async (id, trackId) => ({
        url: `https://cdn.example/${id}/${trackId}.flac`,
        format: { codec: 'flac', kbps: null, sampleRateHz: 96000, bitDepth: 24 },
        transport: null,
      }));
      search.mockClear();
      const retryAfter30m = await matchAndStreamLossless('qobuz', target2, undefined, { transport, lengthSlackSec: 5 });
      expect(search.mock.calls.some(([id]) => id === 'qobuz')).toBe(true);
      expect(retryAfter30m?.configId).toBe('lossless:qobuz');
    } finally {
      useGriffinLossless.setState({ snapshot: prevSnapshot });
      vi.useRealTimers();
    }
  });
});
