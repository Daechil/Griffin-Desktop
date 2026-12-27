// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddonConfig } from '@/addons/store';
import type { AddonStream, AddonTrack } from '@/addons/models';
import { mapSearch } from '@/data/music/mappers';
import {
  configureOriginalNames,
  registerTier3Resolver,
  resetOriginalNamesForTest,
} from './originalNames';

const manifestMock = vi.fn();
const searchMock = vi.fn();
const streamMock = vi.fn();

const testSource: AddonConfig = {
  id: 'addon-1',
  baseUrl: 'https://addon.example',
  label: 'Test Lossless Addon',
  enabled: true,
  qualityOptions: [],
  pickedQuality: null,
  bitchordAuth: null,
  downloadsAllowed: true,
};

vi.mock('@/addons/store', () => ({
  ensureAddonsLoaded: async () => {},
  useAddons: { getState: () => ({ playFromAddons: true }) },
  activeAddons: () => [testSource],
  addonById: (id: string) => (id === testSource.id ? testSource : null),
  addonName: (s: AddonConfig) => s.label,
  clientFor: () => ({
    manifest: manifestMock,
    search: searchMock,
    stream: streamMock,
    clearCompletedTrackCalls: () => {},
  }),
  lengthSlackSec: () => 5,
  recordPolicy: () => {},
}));

const { addonStreamFor } = await import('@/addons/resolve');

const makeRow = (overrides: Partial<AddonTrack> & { id: string; title: string; artist: string }): AddonTrack => ({
  album: '',
  durationSec: 180,
  artwork: null,
  format: 'flac',
  audioQuality: 'LOSSLESS',
  streamURL: null,
  isDolbyAtmos: false,
  isHiRes: false,
  ...overrides,
});

const flacStream = (id: string): AddonStream => ({
  url: `https://cdn.example/${id}.flac`,
  format: 'flac',
  qualityText: 'LOSSLESS FLAC',
  statedCodec: 'flac',
  statedContainer: 'flac',
  mimeType: 'audio/flac',
  transport: null,
  isEncrypted: false,
  sampleRateHz: 44_100,
  bits: 16,
  kbps: null,
  isDolbyAtmos: false,
  error: null,
});

describe('addonStreamFor strict guards & OriginalNames fallback integration', () => {
  beforeEach(() => {
    localStorage.clear();
    resetOriginalNamesForTest();
    manifestMock.mockReset().mockResolvedValue({ downloadsAllowed: true });
    searchMock.mockReset();
    streamMock.mockReset().mockImplementation(async (id: string) => flacStream(id));
  });

  afterEach(() => {
    resetOriginalNamesForTest();
  });

  it('unnamed artist guard skips addon search and OriginalNames completely', async () => {
    const fetchYouTubeEnglish = vi.fn();
    const searchAppleMusic = vi.fn();
    configureOriginalNames({ transport: { fetchYouTubeEnglish, searchAppleMusic } });

    for (const artist of ['', 'Unknown', ' Unknown Artist ', 'UNKNOWN ARTIST(S)']) {
      const result = await addonStreamFor({ title: 'Dramaturgy', artist, durationSec: 238, album: null });
      expect(result).toBeNull();
    }
    expect(searchMock).not.toHaveBeenCalled();
    expect(fetchYouTubeEnglish).not.toHaveBeenCalled();
    expect(searchAppleMusic).not.toHaveBeenCalled();
  });

  it('looks up a song played from the search top card', async () => {
    const run = (text: string) => ({ text });
    const { top } = mapSearch({
      contents: [{
        type: 'MusicCardShelf',
        title: { text: '사라지네 (Vocal. 이스마엘)' },
        subtitle: { text: '노래 • ProjectMoon • 3:27', runs: ['노래', ' • ', 'ProjectMoon', ' • ', '3:27'].map(run) },
        on_tap: { payload: { videoId: 'vid00000001' } },
      }],
    });
    const item = top[0]!;
    searchMock.mockResolvedValue([makeRow({ id: 't1', title: item.title, artist: 'ProjectMoon', durationSec: 207 })]);
    const result = await addonStreamFor({
      title: item.title,
      artist: item.artists.map((a) => a.name).join(', '),
      album: null,
      durationSec: 207,
    });
    expect(searchMock).toHaveBeenCalled();
    expect(result).not.toBeNull();
  });

  it('retries localized Hangul miss with English OriginalNames within ±3s', async () => {
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: vi.fn().mockResolvedValue({ title: 'Through the Night', artist: 'IU' }),
        searchAppleMusic: vi.fn().mockResolvedValue([]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([]),
        currentLanguage: () => 'ko-KR',
      },
    });
    searchMock.mockImplementation(async (query: string) => {
      if (query.toLowerCase().includes('through the night')) {
        return [
          makeRow({ id: 'far', title: 'Through the Night', artist: 'IU', durationSec: 260 }),
          makeRow({ id: 'near', title: 'Through the Night', artist: 'IU', durationSec: 255 }),
        ];
      }
      return [];
    });

    const resolved = await addonStreamFor({
      videoId: 'BzYnNdJhZQw',
      title: '밤편지',
      artist: '아이유(IU)',
      durationSec: 253,
      album: null,
    });
    expect(resolved?.trackId).toBe('near');
  });

  it('matches spaced Lee Young Ji via LEE YOUNGJI fallback while rejecting Trip Lee', async () => {
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: vi.fn().mockResolvedValue({ title: 'ROBOT', artist: 'LEE YOUNGJI' }),
        searchAppleMusic: vi.fn().mockResolvedValue([]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([]),
        currentLanguage: () => 'ko-KR',
      },
    });
    searchMock.mockImplementation(async (query: string) => {
      switch (query.toLowerCase()) {
        case 'robot':
          return [makeRow({ id: 'wrong', title: 'Robot', artist: 'Trip Lee', durationSec: 210 })];
        case 'robot lee youngji':
          return [
            makeRow({ id: 'wrong-trip', title: 'Robot', artist: 'Trip Lee', durationSec: 210 }),
            makeRow({ id: 'right-robot', title: 'ROBOT', artist: 'Lee Young Ji', durationSec: 210 }),
          ];
        default:
          return [];
      }
    });

    const resolved = await addonStreamFor({
      videoId: 'RobotYtId11',
      title: 'ROBOT',
      artist: '이영지',
      durationSec: 210,
      album: null,
    });
    expect(resolved?.trackId).toBe('right-robot');
  });

  it('never awaits Tier 3 during realtime playback, but permits Tier 3 on offline download', async () => {
    const tier3 = vi.fn().mockResolvedValue({ kind: 'found', title: 'Some', artist: 'BOL4' });
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: vi.fn().mockResolvedValue(null),
        searchAppleMusic: vi.fn().mockResolvedValue([]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([]),
        currentLanguage: () => 'ko-KR',
      },
    });
    registerTier3Resolver(tier3);
    searchMock.mockImplementation(async (query: string) => {
      if (query.toLowerCase().includes('some')) {
        return [makeRow({ id: 'bol4-some', title: 'Some', artist: 'BOL4', durationSec: 181 })];
      }
      return [];
    });

    // Realtime playback path: Tier 3 is NOT called
    const live = await addonStreamFor({ title: '썸 탈꺼야', artist: '볼빨간사춘기 (BOL4)', durationSec: 181, album: null });
    expect(live).toBeNull();
    expect(tier3).not.toHaveBeenCalled();

    // Offline download path: Tier 3 IS permitted when artist agrees with original credit
    const download = await addonStreamFor(
      { title: '썸 탈꺼야', artist: '볼빨간사춘기 (BOL4)', durationSec: 181, album: null },
      undefined,
      { forDownload: true },
    );
    expect(download?.trackId).toBe('bol4-some');
    expect(tier3).toHaveBeenCalledTimes(1);
  });

  it('does not substitute a different artist song returned by YouTube search (P1-7)', async () => {
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: vi.fn().mockResolvedValue(null),
        searchAppleMusic: vi.fn().mockResolvedValue([]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([
          { videoId: 'OtherVid999', title: 'Snowflower', artist: 'Other Band', durationSec: 240 },
        ]),
        currentLanguage: () => 'ko-KR',
      },
    });
    searchMock.mockImplementation(async (query: string) => {
      if (query.toLowerCase().includes('snowflower')) {
        return [makeRow({ id: 'wrong-artist', title: 'Snowflower', artist: 'Other Band', durationSec: 240 })];
      }
      return [];
    });

    const resolved = await addonStreamFor({
      videoId: 'OrigVid1111',
      title: '눈꽃',
      artist: '박효신',
      durationSec: 240,
      album: null,
    });
    expect(resolved).toBeNull();
  });

  it('blocks Apple Music non-Latin cross-artist substitution even within ±2s without verified alias (A3)', async () => {
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: vi.fn().mockResolvedValue(null),
        searchAppleMusic: vi.fn().mockResolvedValue([
          { title: 'Some', artist: 'Completely Different Artist', durationSec: 181 },
        ]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([]),
        currentLanguage: () => 'ko-KR',
      },
    });
    searchMock.mockImplementation(async (query: string) => {
      if (query.toLowerCase().includes('some')) {
        return [makeRow({ id: 'wrong-artist-row', title: 'Some', artist: 'Completely Different Artist', durationSec: 181 })];
      }
      return [];
    });

    const resolved = await addonStreamFor({
      videoId: 'OrigVid2222',
      title: '썸 탈꺼야',
      artist: '볼빨간사춘기',
      durationSec: 181,
      album: null,
    });
    expect(resolved).toBeNull();
  });

  it('enforces explicit/clean rejection end-to-end while treating null as unknown (P1-8)', async () => {
    searchMock.mockResolvedValue([
      makeRow({ id: 'clean-row', title: 'Humble', artist: 'Kendrick Lamar', durationSec: 177, explicit: false }),
      makeRow({ id: 'explicit-row', title: 'Humble', artist: 'Kendrick Lamar', durationSec: 177, explicit: true }),
    ]);

    const explicitPick = await addonStreamFor({
      title: 'Humble',
      artist: 'Kendrick Lamar',
      durationSec: 177,
      album: null,
      isExplicit: true,
    });
    expect(explicitPick?.trackId).toBe('explicit-row');

    const cleanPick = await addonStreamFor({
      title: 'Humble',
      artist: 'Kendrick Lamar',
      durationSec: 177,
      album: null,
      isExplicit: false,
    });
    expect(cleanPick?.trackId).toBe('clean-row');

    // Clean-only catalogue must be rejected for an explicit source track
    searchMock.mockResolvedValue([
      makeRow({ id: 'only-clean', title: 'Humble', artist: 'Kendrick Lamar', durationSec: 177, explicit: false }),
    ]);
    expect(
      await addonStreamFor({
        title: 'Humble',
        artist: 'Kendrick Lamar',
        durationSec: 177,
        album: null,
        isExplicit: true,
      }),
    ).toBeNull();

    // Unknown explicitness (null) remains eligible
    searchMock.mockResolvedValue([
      makeRow({ id: 'unknown-exp', title: 'Humble', artist: 'Kendrick Lamar', durationSec: 177, explicit: null }),
    ]);
    const unknownPick = await addonStreamFor({
      title: 'Humble',
      artist: 'Kendrick Lamar',
      durationSec: 177,
      album: null,
      isExplicit: true,
    });
    expect(unknownPick?.trackId).toBe('unknown-exp');
  });
});
