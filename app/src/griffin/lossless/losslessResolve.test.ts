// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { selectBestAvailable } from '@/addons/upgrade';
import { configureOriginalNames, resetOriginalNamesForTest } from '@/griffin/originalNames';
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
import type { LosslessStreamPayload, LosslessTrack } from './types';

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
    clearLosslessLookups();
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

      await warmLosslessSearch({ title: 'Through the Night', artist: 'IU', durationSec: 253, album: null }, transport);
      expect(maxInFlight).toBe(1);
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
});
