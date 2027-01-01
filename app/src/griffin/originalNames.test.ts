// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPLE_DRIFT_SECONDS,
  MAX_EXTERNAL_CONCURRENCY,
  NEGATIVE_CACHE_TTL_MS,
  configureOriginalNames,
  englishName,
  forCrossCatalogue,
  fromAppleMusicUs,
  fromTier3,
  fromYouTubeMusic,
  fromYouTubeMusicInEnglish,
  parseWatchQueueEnglishName,
  pickAppleMatch,
  registerTier3Resolver,
  resetOriginalNamesForTest,
  type OriginalNameCacheEntry,
} from './originalNames';

const { getInnertube } = vi.hoisted(() => ({ getInnertube: vi.fn() }));
vi.mock('@/playback/youtube/innertube', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/playback/youtube/innertube')>()),
  getInnertube,
}));

describe('OriginalNames', () => {
  beforeEach(() => {
    localStorage.clear();
    resetOriginalNamesForTest();
  });

  afterEach(() => {
    resetOriginalNamesForTest();
  });

  describe('englishName tidying & watch-queue parsing', () => {
    it('strips Hangul asides in brackets and keeps primary artist', () => {
      expect(englishName('Through the Night (밤편지)', 'IU, SUGA', '밤편지', '아이유(IU)')).toEqual({
        title: 'Through the Night',
        artist: 'IU',
      });
      // Returns null when it adds nothing new
      expect(englishName('Through the Night', 'IU', 'Through the Night', 'IU')).toBeNull();
      // Several artists are compared whole, before only the first of them is kept.
      expect(englishName('사라지네', '가수A, 가수B', '사라지네', '가수A, 가수B')).toBeNull();
      expect(englishName('사라지네', '가수A & 가수B', '사라지네', '가수A, 가수B')).toBeNull();
      expect(englishName('사라지네', 'Singer A, Singer B', '사라지네', '가수A, 가수B')?.artist).toBe('Singer A');
      // Does not split FTISLAND as feat.
      expect(englishName('Severely', 'FTISLAND', '지독하게', 'FT아일랜드')).toEqual({
        title: 'Severely',
        artist: 'FTISLAND',
      });
    });

    it('extracts matching videoId title and artist from watch-queue response', () => {
      const root = {
        contents: {
          singleColumnMusicWatchNextResultsRenderer: {
            tabbedRenderer: {
              watchNextTabbedResultsRenderer: {
                tabs: [
                  {
                    tabRenderer: {
                      content: {
                        musicQueueRenderer: {
                          content: {
                            playlistPanelRenderer: {
                              contents: [
                                {
                                  playlistPanelVideoRenderer: {
                                    videoId: 'BzYnNdJhZQw',
                                    title: { runs: [{ text: 'Through the Night' }] },
                                    longBylineText: {
                                      runs: [
                                        { text: 'IU' },
                                        { text: ' • ' },
                                        { text: 'Palette' },
                                        { text: ' • ' },
                                        { text: '2017' },
                                      ],
                                    },
                                  },
                                },
                              ],
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      };
      expect(parseWatchQueueEnglishName(root, 'BzYnNdJhZQw')).toEqual({
        title: 'Through the Night',
        artist: 'IU',
      });
      expect(parseWatchQueueEnglishName(root, 'otherVideo1')).toBeNull();
    });
  });

  describe('Tier 1: YouTube Music hl=en lookup', () => {
    it('asks as WEB_REMIX with a YouTube Music version, not the session\'s plain YouTube one', async () => {
      // The session is YouTube.js's WEB client; music.youtube.com answers WEB_REMIX with a 2.x version 404.
      getInnertube.mockResolvedValue({
        session: {
          api_key: 'test-key',
          context: { client: { clientName: 'WEB', clientVersion: '2.20260708.00.00', hl: 'ko', gl: 'KR' } },
        },
      });
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
      try {
        configureOriginalNames({ transport: { currentLanguage: () => 'ko-KR' } });
        await fromYouTubeMusicInEnglish('BzYnNdJhZQw', '밤편지', '아이유');

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
        expect(body.videoId).toBe('BzYnNdJhZQw');
        expect(body.context.client).toMatchObject({ clientName: 'WEB_REMIX', hl: 'en', gl: 'US' });
        expect(body.context.client.clientVersion).toMatch(/^1\./);
      } finally {
        fetchMock.mockRestore();
      }
    });

    it('fetches English name by videoId and caches both hits and misses locally', async () => {
      const fetchYouTubeEnglish = vi.fn().mockResolvedValue({ title: 'Through the Night (밤편지)', artist: 'IU' });
      configureOriginalNames({ transport: { fetchYouTubeEnglish, currentLanguage: () => 'ko-KR' } });

      const first = await fromYouTubeMusicInEnglish('BzYnNdJhZQw', '밤편지', '아이유(IU)');
      const second = await fromYouTubeMusicInEnglish('BzYnNdJhZQw', '밤편지', '아이유(IU)');

      expect(first).toEqual({ title: 'Through the Night', artist: 'IU' });
      expect(second).toEqual({ title: 'Through the Night', artist: 'IU' });
      expect(fetchYouTubeEnglish).toHaveBeenCalledTimes(1);

      // Verify persistence to localStorage across in-memory reset
      const raw = localStorage.getItem('griffin:original-names:v1');
      expect(raw).toContain('Through the Night');
    });

    it('deduplicates concurrent in-flight requests for the same videoId', async () => {
      let resolveFetch!: (value: { title: string; artist: string } | null) => void;
      const pending = new Promise<{ title: string; artist: string } | null>((resolve) => {
        resolveFetch = resolve;
      });
      const fetchYouTubeEnglish = vi.fn(() => pending);
      configureOriginalNames({ transport: { fetchYouTubeEnglish, currentLanguage: () => 'ko-KR' } });

      const p1 = fromYouTubeMusicInEnglish('BzYnNdJhZQw', '밤편지', '아이유(IU)');
      const p2 = fromYouTubeMusicInEnglish('BzYnNdJhZQw', '밤편지', '아이유(IU)');
      resolveFetch({ title: 'Through the Night', artist: 'IU' });

      expect(await Promise.all([p1, p2])).toEqual([
        { title: 'Through the Night', artist: 'IU' },
        { title: 'Through the Night', artist: 'IU' },
      ]);
      expect(fetchYouTubeEnglish).toHaveBeenCalledTimes(1);
    });
  });

  describe('Tier 2: Apple Music US lookup with ±3s verification & artist validation', () => {
    it('enforces ±3s duration drift for shared-artist matches', () => {
      expect(APPLE_DRIFT_SECONDS).toBe(3);
      // Exact +3s passes
      expect(
        pickAppleMatch(
          [{ title: 'Through the Night', artist: 'IU', durationSec: 256 }],
          '밤편지',
          '아이유(IU)',
          253,
          true,
        ),
      ).toEqual({ title: 'Through the Night', artist: 'IU' });

      // +4s exceeds ±3s and is rejected
      expect(
        pickAppleMatch(
          [{ title: 'Through the Night', artist: 'IU', durationSec: 257 }],
          '밤편지',
          '아이유(IU)',
          253,
          true,
        ),
      ).toBeNull();
    });

    it('picks nearest valid candidate within ±3s and rejects take mismatches', () => {
      const picked = pickAppleMatch(
        [
          { title: 'Through the Night (Live)', artist: 'IU', durationSec: 253 },
          { title: 'Through the Night', artist: 'IU', durationSec: 255 },
          { title: 'Through the Night', artist: 'IU', durationSec: 254 },
        ],
        '밤편지',
        '아이유(IU)',
        253,
        true,
      );
      expect(picked).toEqual({ title: 'Through the Night', artist: 'IU' });
    });

    it('closes the Apple Music first-candidate bypass and requires original artist or verified alias basis (A3)', () => {
      // Unshared non-Latin artist is REJECTED even when top row is within ±2s
      expect(
        pickAppleMatch(
          [{ title: 'Some', artist: 'BOL4', durationSec: 183 }],
          '썸 탈꺼야',
          '볼빨간사춘기',
          181,
          true,
        ),
      ).toBeNull();

      // Same candidate is REJECTED without duration too when artist does not match
      expect(
        pickAppleMatch(
          [{ title: 'Some', artist: 'BOL4', durationSec: null }],
          '썸 탈꺼야',
          '볼빨간사춘기',
          null,
          true,
        ),
      ).toBeNull();

      // With a verified alias basis (e.g. from same-videoId lookup), match succeeds within ±3s
      expect(
        pickAppleMatch(
          [{ title: 'Some', artist: 'BOL4', durationSec: 183 }],
          '썸 탈꺼야',
          '볼빨간사춘기',
          181,
          true,
          ['BOL4'],
        ),
      ).toEqual({ title: 'Some', artist: 'BOL4' });

      // Outside ±3s still fails even with verified alias
      expect(
        pickAppleMatch(
          [{ title: 'Some', artist: 'BOL4', durationSec: 185 }],
          '썸 탈꺼야',
          '볼빨간사춘기',
          181,
          true,
          ['BOL4'],
        ),
      ).toBeNull();
    });

    it('retries a cached untimed miss once a duration is available', async () => {
      const searchAppleMusic = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ title: 'Some', artist: 'BOL4', durationSec: 181 }]);
      configureOriginalNames({ transport: { searchAppleMusic } });

      expect(await fromAppleMusicUs('썸 탈꺼야', '볼빨간사춘기 (BOL4)', null)).toBeNull();
      expect(await fromAppleMusicUs('썸 탈꺼야', '볼빨간사춘기 (BOL4)', 181)).toEqual({ title: 'Some', artist: 'BOL4' });
      expect(searchAppleMusic).toHaveBeenCalledTimes(2);
    });
  });

  describe('YouTube Music cross-script search (P1-7)', () => {
    it('accepts cross-script YouTube result with verified artist overlap or exact videoId within ±3s', async () => {
      const searchYouTubeMusic = vi
        .fn()
        .mockResolvedValueOnce([
          { videoId: 'SameVidId11', title: '抜錨', artist: 'ナナホシ管弦楽団', durationSec: 201 },
        ])
        .mockResolvedValueOnce([{ title: 'Through the Night', artist: 'IU', durationSec: 254 }])
        .mockResolvedValueOnce([{ title: '밤편지', artist: '아이유', durationSec: 253 }]);
      configureOriginalNames({ transport: { searchYouTubeMusic } });

      // Exact same videoId basis succeeds even across scripts
      expect(await fromYouTubeMusic('발묘', '나나호시 관현악단', 200_000, undefined, 'SameVidId11')).toEqual({
        title: '抜錨',
        artist: 'ナナホシ管弦楽団',
      });
      // Shared alias artist within ±3s succeeds
      expect(await fromYouTubeMusic('밤편지', '아이유(IU)', 253_000)).toEqual({
        title: 'Through the Night',
        artist: 'IU',
      });
      // Same Hangul title returns null
      expect(await fromYouTubeMusic('밤편지', '아이유', 253_000)).toBeNull();
    });

    it('rejects unverified different-artist YouTube search hits even with matching duration (P1-7)', async () => {
      const searchYouTubeMusic = vi.fn().mockResolvedValue([
        { videoId: 'OtherVid111', title: 'Snowflower', artist: 'Completely Different Band', durationSec: 240 },
      ]);
      configureOriginalNames({ transport: { searchYouTubeMusic } });

      expect(await fromYouTubeMusic('눈꽃', '박효신', 240_000, undefined, 'OrigVid1111')).toBeNull();
      expect(await fromYouTubeMusic('눈꽃', '박효신', 240_000)).toBeNull();
    });

    it('rejects unverified artist swap in forCrossCatalogue when original artist has Latin credit (P1-7)', async () => {
      const fetchYouTubeEnglish = vi.fn().mockResolvedValue(null);
      const searchAppleMusic = vi.fn().mockResolvedValue([]);
      const searchYouTubeMusic = vi.fn().mockResolvedValue([]);
      const tier3 = vi.fn().mockResolvedValue({ kind: 'found', title: 'Other Song', artist: 'Wrong Artist' });
      configureOriginalNames({
        transport: { fetchYouTubeEnglish, searchAppleMusic, searchYouTubeMusic, currentLanguage: () => 'ko-KR' },
      });
      registerTier3Resolver(tier3);

      const onCandidate = vi.fn().mockReturnValue(true);
      const result = await forCrossCatalogue({
        title: '밤편지',
        artist: '아이유(IU)',
        durationSec: 253,
        allowTier3: true,
        onCandidate,
      });

      expect(result).toBeNull();
      expect(onCandidate).not.toHaveBeenCalled();
    });
  });

  describe("one singer's version of a song", () => {
    const ISHMAEL = '사라지네 (Vocal. 이스마엘)';
    const row = (title: string, videoId?: string) => ({ title, artist: 'ProjectMoon', durationSec: 207, videoId });
    it("takes no other singer's row from Apple Music or a YouTube search", async () => {
      const asked = '사라지네 (Vocal. Ishmael)';
      const apple = (...titles: string[]) => pickAppleMatch(titles.map((t) => row(t)), asked, 'ProjectMoon', 207, true)?.title;
      expect(apple('Vanish (Vocal. Heathcliff)', 'Vanish')).toBeUndefined();
      expect(apple('Vanish (Vocal. Heathcliff)', 'Vanish (ISHMAEL ver.)')).toBe('Vanish (ISHMAEL ver.)');
      const searchYouTubeMusic = vi.fn().mockResolvedValue([row('Vanish (Vocal. Heathcliff)'), row('Vanish (Vo. Ishmael)')]);
      configureOriginalNames({ transport: { searchYouTubeMusic } });
      expect((await fromYouTubeMusic(asked, 'ProjectMoon', 207_000))?.title).toBe('Vanish (Vo. Ishmael)');
    });

    it("lets the same video and an AI translation write the singer otherwise, but not leave them out", async () => {
      const offered = async (title: string, from: 'english' | 'search' | 'ai') => {
        localStorage.clear();
        resetOriginalNamesForTest();
        configureOriginalNames({
          transport: {
            currentLanguage: () => 'ko-KR',
            fetchYouTubeEnglish: async () => (from === 'english' ? row(title) : null),
            searchAppleMusic: async () => [],
            searchYouTubeMusic: async () => (from === 'search' ? [row(title, 'SameVidId11')] : []),
          },
        });
        registerTier3Resolver(async () => (from === 'ai' ? { kind: 'found', title, artist: 'ProjectMoon' } : { kind: 'not_foreign' }));
        const request = { videoId: 'SameVidId11', title: ISHMAEL, artist: 'ProjectMoon', durationSec: 207, allowTier3: true };
        return (await forCrossCatalogue({ ...request, onCandidate: () => true }))?.title;
      };
      for (const from of ['english', 'search', 'ai'] as const) {
        expect(await offered('Vanish (Vocal. Ishmael)', from), from).toBe('Vanish (Vocal. Ishmael)');
        expect(await offered('Vanish', from), from).toBeUndefined();
      }
    });

    it("remembers each singer's version on its own, and other songs under the key they had", async () => {
      configureOriginalNames({ transport: { searchAppleMusic: async () => [] } });
      registerTier3Resolver(async () => ({ kind: 'not_foreign' }));
      for (const title of ['사라지네', ISHMAEL, '사라지네 (Vocal. 히스클리프)']) {
        await fromAppleMusicUs(title, 'ProjectMoon', null);
        await fromTier3(title, 'ProjectMoon');
      }
      const keys = Object.keys(JSON.parse(localStorage.getItem('griffin:original-names:v1')!).entries);
      expect(new Set(keys).size).toBe(6);
      expect(keys.slice(0, 2)).toEqual(['apple\0사라지네\0projectmoon\0\0none\0', 'ai\0사라지네\0projectmoon\0']);
    });
  });

  describe('cache key isolation, abort isolation, failure TTL & concurrency cap (P2-4)', () => {
    it('separates Apple Music and YouTube search cache entries by duration', async () => {
      const searchAppleMusic = vi
        .fn()
        .mockResolvedValueOnce([{ title: 'Short Cut', artist: 'IU', durationSec: 180 }])
        .mockResolvedValueOnce([{ title: 'Extended Cut', artist: 'IU', durationSec: 260 }]);
      configureOriginalNames({ transport: { searchAppleMusic } });

      expect(await fromAppleMusicUs('밤편지', '아이유(IU)', 180)).toEqual({ title: 'Short Cut', artist: 'IU' });
      expect(await fromAppleMusicUs('밤편지', '아이유(IU)', 260)).toEqual({ title: 'Extended Cut', artist: 'IU' });
      expect(searchAppleMusic).toHaveBeenCalledTimes(2);
    });

    it('isolates per-caller AbortSignal so one caller aborting does not fail concurrent waiters', async () => {
      let capturedSignal: AbortSignal | undefined;
      let resolveFetch!: (value: { title: string; artist: string } | null) => void;
      let fetchStarted!: () => void;
      const waitForFetchStart = new Promise<void>((resolve) => {
        fetchStarted = resolve;
      });
      const fetchYouTubeEnglish = vi.fn((_id: string, sig?: AbortSignal) => {
        capturedSignal = sig;
        fetchStarted();
        return new Promise<{ title: string; artist: string } | null>((resolve) => {
          resolveFetch = resolve;
        });
      });
      configureOriginalNames({ transport: { fetchYouTubeEnglish, currentLanguage: () => 'ko-KR' } });

      const c1 = new AbortController();
      const c2 = new AbortController();
      const p1 = fromYouTubeMusicInEnglish('BzYnNdJhZQw', '밤편지', '아이유(IU)', c1.signal);
      const p2 = fromYouTubeMusicInEnglish('BzYnNdJhZQw', '밤편지', '아이유(IU)', c2.signal);
      await waitForFetchStart;

      c1.abort();
      expect(await p1).toBeNull();
      expect(capturedSignal?.aborted).toBe(false);

      resolveFetch({ title: 'Through the Night', artist: 'IU' });
      expect(await p2).toEqual({ title: 'Through the Night', artist: 'IU' });
      expect(fetchYouTubeEnglish).toHaveBeenCalledTimes(1);
    });

    it('aborts the shared underlying request once all waiters abort', async () => {
      let capturedSignal: AbortSignal | undefined;
      let fetchStarted!: () => void;
      const waitForFetchStart = new Promise<void>((resolve) => {
        fetchStarted = resolve;
      });
      const fetchYouTubeEnglish = vi.fn((_id: string, sig?: AbortSignal) => {
        capturedSignal = sig;
        fetchStarted();
        return new Promise<{ title: string; artist: string } | null>(() => {});
      });
      configureOriginalNames({ transport: { fetchYouTubeEnglish, currentLanguage: () => 'ko-KR' } });

      const c1 = new AbortController();
      const c2 = new AbortController();
      const p1 = fromYouTubeMusicInEnglish('AbCdEfGhIjK', '밤편지', '아이유(IU)', c1.signal);
      const p2 = fromYouTubeMusicInEnglish('AbCdEfGhIjK', '밤편지', '아이유(IU)', c2.signal);
      await waitForFetchStart;

      c1.abort();
      expect(await p1).toBeNull();
      expect(capturedSignal?.aborted).toBe(false);

      c2.abort();
      expect(await p2).toBeNull();
      expect(capturedSignal?.aborted).toBe(true);
    });

    it('expires negative cache entries after NEGATIVE_CACHE_TTL_MS', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-12-17T00:00:00Z'));
        const searchAppleMusic = vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ title: 'Some', artist: 'BOL4', durationSec: 181 }]);
        configureOriginalNames({ transport: { searchAppleMusic } });

        expect(await fromAppleMusicUs('썸 탈꺼야', '볼빨간사춘기 (BOL4)', 181)).toBeNull();
        // Still within TTL -> hits negative cache without re-fetching
        expect(await fromAppleMusicUs('썸 탈꺼야', '볼빨간사춘기 (BOL4)', 181)).toBeNull();
        expect(searchAppleMusic).toHaveBeenCalledTimes(2);

        // Advance past failure TTL -> re-fetches and finds result
        vi.advanceTimersByTime(NEGATIVE_CACHE_TTL_MS + 1_000);
        expect(await fromAppleMusicUs('썸 탈꺼야', '볼빨간사춘기 (BOL4)', 181)).toEqual({
          title: 'Some',
          artist: 'BOL4',
        });
        expect(searchAppleMusic).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('enforces MAX_EXTERNAL_CONCURRENCY cap across parallel external lookups', async () => {
      let inFlightCount = 0;
      let peakInFlight = 0;
      const releases: Array<() => void> = [];
      const fetchYouTubeEnglish = vi.fn(
        () =>
          new Promise<{ title: string; artist: string } | null>((resolve) => {
            inFlightCount++;
            peakInFlight = Math.max(peakInFlight, inFlightCount);
            releases.push(() => {
              inFlightCount--;
              resolve({ title: 'English Song', artist: 'Artist' });
            });
          }),
      );
      configureOriginalNames({ transport: { fetchYouTubeEnglish, currentLanguage: () => 'ko-KR' } });

      const total = MAX_EXTERNAL_CONCURRENCY + 5;
      const promises = Array.from({ length: total }, (_, i) =>
        fromYouTubeMusicInEnglish(`VidId00000${i}`, `노래 ${i}`, '가수'),
      );

      // Flush microtasks so initial slots fill up
      await new Promise((r) => setTimeout(r, 10));
      expect(peakInFlight).toBeLessThanOrEqual(MAX_EXTERNAL_CONCURRENCY);
      expect(inFlightCount).toBe(MAX_EXTERNAL_CONCURRENCY);

      // Drain queue in waves
      while (releases.length > 0) {
        const batch = releases.splice(0, releases.length);
        for (const fn of batch) fn();
        await new Promise((r) => setTimeout(r, 5));
      }

      const results = await Promise.all(promises);
      expect(results).toHaveLength(total);
      expect(peakInFlight).toBe(MAX_EXTERNAL_CONCURRENCY);
    });
  });

  describe('Tier 3 hook & realtime non-blocking guarantee', () => {
    it('NEVER calls or awaits Tier 3 on realtime playback path (allowTier3=false/default)', async () => {
      const fetchYouTubeEnglish = vi.fn().mockResolvedValue(null);
      const searchAppleMusic = vi.fn().mockResolvedValue([]);
      const searchYouTubeMusic = vi.fn().mockResolvedValue([]);
      // A deliberately hanging Tier 3 resolver that would deadlock realtime playback if awaited
      const tier3 = vi.fn(() => new Promise<never>(() => {}));

      configureOriginalNames({
        transport: { fetchYouTubeEnglish, searchAppleMusic, searchYouTubeMusic, currentLanguage: () => 'ko-KR' },
      });
      registerTier3Resolver(tier3);

      const accepted = await forCrossCatalogue({
        videoId: 'BzYnNdJhZQw',
        title: '썸 탈꺼야',
        artist: '볼빨간사춘기',
        durationSec: 181,
        onCandidate: () => false,
      });

      expect(accepted).toBeNull();
      expect(tier3).not.toHaveBeenCalled();
    });

    it('invokes Tier 3 only when allowTier3=true (non-realtime/download path) and caches result', async () => {
      const fetchYouTubeEnglish = vi.fn().mockResolvedValue(null);
      const searchAppleMusic = vi.fn().mockResolvedValue([]);
      const searchYouTubeMusic = vi.fn().mockResolvedValue([]);
      const tier3 = vi.fn().mockResolvedValue({ kind: 'found', title: 'Some', artist: 'BOL4' });

      configureOriginalNames({
        transport: { fetchYouTubeEnglish, searchAppleMusic, searchYouTubeMusic, currentLanguage: () => 'ko-KR' },
      });
      registerTier3Resolver(tier3);

      const seen: { title: string; artist: string }[] = [];
      const accepted = await forCrossCatalogue({
        videoId: 'BzYnNdJhZQw',
        title: '썸 탈꺼야',
        artist: '볼빨간사춘기 (BOL4)',
        durationSec: 181,
        allowTier3: true,
        onCandidate: (name) => {
          seen.push(name);
          return true;
        },
      });

      expect(accepted).toEqual({ title: 'Some', artist: 'BOL4' });
      expect(seen).toEqual([{ title: 'Some', artist: 'BOL4' }]);
      expect(tier3).toHaveBeenCalledTimes(1);

      // Subsequent direct call hits cache without re-invoking Tier 3
      expect(await fromTier3('썸 탈꺼야', '볼빨간사춘기 (BOL4)')).toEqual({ title: 'Some', artist: 'BOL4' });
      expect(tier3).toHaveBeenCalledTimes(1);
    });

    it('falls back cleanly to in-memory cache when persistent cacheStore fails', async () => {
      const entries: Record<string, OriginalNameCacheEntry> = {};
      const failingStore = {
        load: vi.fn().mockRejectedValue(new Error('storage disabled')),
        save: vi.fn().mockRejectedValue(new Error('quota exceeded')),
      };
      const searchAppleMusic = vi.fn().mockResolvedValue([{ title: 'Through the Night', artist: 'IU', durationSec: 253 }]);
      configureOriginalNames({ cacheStore: failingStore, transport: { searchAppleMusic } });

      expect(await fromAppleMusicUs('밤편지', '아이유(IU)', 253)).toEqual({ title: 'Through the Night', artist: 'IU' });
      expect(await fromAppleMusicUs('밤편지', '아이유(IU)', 253)).toEqual({ title: 'Through the Night', artist: 'IU' });
      expect(searchAppleMusic).toHaveBeenCalledTimes(1);
      expect(Object.keys(entries)).toHaveLength(0);
    });
  });

  describe('forCrossCatalogue stage ordering & take filtering', () => {
    it('tries Tier 1 first and stops before Tier 2 when accepted', async () => {
      const fetchYouTubeEnglish = vi.fn().mockResolvedValue({ title: 'Through the Night', artist: 'IU' });
      const searchAppleMusic = vi.fn();
      configureOriginalNames({ transport: { fetchYouTubeEnglish, searchAppleMusic, currentLanguage: () => 'ko-KR' } });

      const winner = await forCrossCatalogue({
        videoId: 'BzYnNdJhZQw',
        title: '밤편지',
        artist: '아이유(IU)',
        durationSec: 253,
        onCandidate: (n) => n.title === 'Through the Night',
      });

      expect(winner).toEqual({ title: 'Through the Night', artist: 'IU' });
      expect(fetchYouTubeEnglish).toHaveBeenCalledTimes(1);
      expect(searchAppleMusic).not.toHaveBeenCalled();
    });

    it('rejects fallback candidates that change the take (e.g. Live for studio track)', async () => {
      const fetchYouTubeEnglish = vi.fn().mockResolvedValue({ title: 'Through the Night (Live)', artist: 'IU' });
      const searchAppleMusic = vi.fn().mockResolvedValue([{ title: 'Through the Night', artist: 'IU', durationSec: 253 }]);
      configureOriginalNames({ transport: { fetchYouTubeEnglish, searchAppleMusic, currentLanguage: () => 'ko-KR' } });

      const seen: string[] = [];
      const winner = await forCrossCatalogue({
        videoId: 'BzYnNdJhZQw',
        title: '밤편지',
        artist: '아이유(IU)',
        durationSec: 253,
        onCandidate: (n) => {
          seen.push(n.title);
          return true;
        },
      });

      expect(seen).toEqual(['Through the Night']);
      expect(winner).toEqual({ title: 'Through the Night', artist: 'IU' });
    });

    it('preserves verifiedByVideoId through cache and forCrossCatalogue for YouTube search matches (A3)', async () => {
      const searchYouTubeMusic = vi.fn().mockResolvedValue([
        { videoId: 'SameVidId11', title: '抜錨', artist: 'ナナホシ管弦楽団', durationSec: 201 },
      ]);
      configureOriginalNames({
        transport: {
          fetchYouTubeEnglish: vi.fn().mockResolvedValue(null),
          searchAppleMusic: vi.fn().mockResolvedValue([]),
          searchYouTubeMusic,
          currentLanguage: () => 'ko-KR',
        },
      });

      const metas: Array<{ verifiedByVideoId: boolean; verifiedAlias?: boolean } | undefined> = [];
      // 1) Fresh lookup
      const first = await forCrossCatalogue({
        videoId: 'SameVidId11',
        title: '발묘',
        artist: '나나호시 관현악단',
        durationSec: 200,
        onCandidate: (_name, meta) => {
          metas.push(meta);
          return true;
        },
      });
      expect(first).toEqual({ title: '抜錨', artist: 'ナナホシ管弦楽団' });
      expect(metas[0]?.verifiedByVideoId).toBe(true);

      // 2) Cached lookup must STILL preserve verifiedByVideoId=true without re-fetching
      const second = await forCrossCatalogue({
        videoId: 'SameVidId11',
        title: '발묘',
        artist: '나나호시 관현악단',
        durationSec: 200,
        onCandidate: (_name, meta) => {
          metas.push(meta);
          return true;
        },
      });
      expect(second).toEqual({ title: '抜錨', artist: 'ナナホシ管弦楽団' });
      expect(metas[1]?.verifiedByVideoId).toBe(true);
      expect(searchYouTubeMusic).toHaveBeenCalledTimes(1);
    });

    it('evicts in-flight entry immediately when the last waiter aborts so a retry starts fresh (B6)', async () => {
      let calls = 0;
      let firstStarted!: () => void;
      const waitFirst = new Promise<void>((r) => {
        firstStarted = r;
      });
      const fetchYouTubeEnglish = vi.fn((_id: string, sig?: AbortSignal) => {
        calls++;
        if (calls === 1) {
          firstStarted();
          return new Promise<{ title: string; artist: string } | null>(() => {});
        }
        expect(sig?.aborted).toBe(false);
        return Promise.resolve({ title: 'Through the Night', artist: 'IU' });
      });
      configureOriginalNames({ transport: { fetchYouTubeEnglish, currentLanguage: () => 'ko-KR' } });

      const c1 = new AbortController();
      const p1 = fromYouTubeMusicInEnglish('RetryVidId1', '밤편지', '아이유(IU)', c1.signal);
      await waitFirst;

      // Abort the only waiter -> must evict in-flight entry immediately
      c1.abort();
      expect(await p1).toBeNull();

      // Immediate retry must NOT join the aborted promise; must start a fresh lookup and succeed!
      const p2 = await fromYouTubeMusicInEnglish('RetryVidId1', '밤편지', '아이유(IU)');
      expect(p2).toEqual({ title: 'Through the Night', artist: 'IU' });
      expect(fetchYouTubeEnglish).toHaveBeenCalledTimes(2);
    });

    it('never caches a YouTube Music search timeout/abort for 24h as no match (P2-4 / B6)', async () => {
      let attempt = 0;
      const searchYouTubeMusic = vi.fn(async () => {
        attempt++;
        if (attempt === 1) {
          throw new DOMException('The operation timed out', 'TimeoutError');
        }
        return [{ videoId: 'TimeoutVid1', title: 'Through the Night', artist: 'IU', durationSec: 253 }];
      });
      configureOriginalNames({ transport: { searchYouTubeMusic } });

      // First call times out -> returns null, MUST NOT poison 24h negative cache
      const first = await fromYouTubeMusic('밤편지', '아이유', 253_000, undefined, 'TimeoutVid1');
      expect(first).toBeNull();
      expect(searchYouTubeMusic).toHaveBeenCalledTimes(1);

      // Second call immediately retries instead of hitting a cached negative miss
      const second = await fromYouTubeMusic('밤편지', '아이유', 253_000, undefined, 'TimeoutVid1');
      expect(second).toEqual({ title: 'Through the Night', artist: 'IU' });
      expect(searchYouTubeMusic).toHaveBeenCalledTimes(2);
    });

    it('isolates Tier 3 upper cache, once dedupe, and failure backoff by (provider, model) while keeping Claude keys unchanged (P2-05)', async () => {
      let savedEntries: Record<string, unknown> = {};
      configureOriginalNames({
        cacheStore: {
          load: async () => savedEntries as Record<string, never>,
          save: async (entries) => {
            savedEntries = { ...entries };
          },
        },
      });

      let activeCtx: { provider: 'claude' | 'gemini'; model: string; settingsGeneration: number } = {
        provider: 'claude',
        model: 'claude-haiku-5-5',
        settingsGeneration: 1,
      };
      const receivedContexts: Array<{ provider?: string; model?: string } | undefined> = [];

      const resolver = vi.fn(async (_title: string, _artist: string, _sig?: AbortSignal, ctx?: { provider: string; model: string }) => {
        receivedContexts.push(ctx);
        if (ctx?.provider === 'claude') {
          return { kind: 'unavailable' as const, retryLater: false };
        }
        if (ctx?.model === 'gemini-3.5-flash-lite') {
          return { kind: 'found' as const, title: '抜錨', artist: 'ナナホシ管弦楽団' };
        }
        return { kind: 'found' as const, title: '抜錨 (Lite)', artist: 'ナナホシ管弦楽団' };
      });
      registerTier3Resolver(resolver, () => ({ ...activeCtx }));

      // 1) Claude non-retryable failure sets backoff ONLY for Claude key
      expect(await fromTier3('발묘', '나나호시 관현악단')).toBeNull();
      expect(resolver).toHaveBeenCalledTimes(1);

      // 2) Switching to Gemini 3.5 Flash-Lite is NOT blocked by Claude's failure backoff!
      activeCtx = { provider: 'gemini', model: 'gemini-3.5-flash-lite', settingsGeneration: 2 };
      expect(await fromTier3('발묘', '나나호시 관현악단')).toEqual({
        title: '抜錨',
        artist: 'ナナホシ管弦楽団',
      });
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(receivedContexts[1]).toMatchObject({ provider: 'gemini', model: 'gemini-3.5-flash-lite' });

      // 3) Switching to Gemini 2.5 Flash-Lite uses a separate model-scoped cache key
      activeCtx = { provider: 'gemini', model: 'gemini-2.5-flash-lite', settingsGeneration: 3 };
      expect(await fromTier3('발묘', '나나호시 관현악단')).toEqual({
        title: '抜錨 (Lite)',
        artist: 'ナナホシ管弦楽団',
      });
      expect(resolver).toHaveBeenCalledTimes(3);

      // Verify Gemini cache keys are model-scoped while Claude keeps legacy prefix without provider/model segment
      const keys = Object.keys(savedEntries);
      expect(keys.some((k) => k.startsWith('ai\0gemini\0gemini-3.5-flash-lite\0'))).toBe(true);
      expect(keys.some((k) => k.startsWith('ai\0gemini\0gemini-2.5-flash-lite\0'))).toBe(true);

      // Verify Claude positive cache still writes legacy `ai\0<cacheKey>\0<takes>` key
      activeCtx = { provider: 'claude', model: 'claude-haiku-5-5', settingsGeneration: 4 };
      resolver.mockResolvedValueOnce({ kind: 'found', title: 'Through the Night', artist: 'IU' });
      expect(await fromTier3('밤편지', '아이유')).toEqual({ title: 'Through the Night', artist: 'IU' });
      expect(Object.keys(savedEntries).some((k) => k.startsWith('ai\0') && !k.startsWith('ai\0gemini\0'))).toBe(true);
    });
  });
});
