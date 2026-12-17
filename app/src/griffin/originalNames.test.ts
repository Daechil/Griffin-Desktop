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

    it('restricts romanised unshared-artist fallback to top row within ±2s', () => {
      // Top row within ±2s passes when queried with artist
      expect(
        pickAppleMatch(
          [{ title: 'Some', artist: 'BOL4', durationSec: 183 }],
          '썸 탈꺼야',
          '볼빨간사춘기',
          181,
          true,
        ),
      ).toEqual({ title: 'Some', artist: 'BOL4' });

      // Top row at +3s fails the stricter ±2s unshared-artist bar
      expect(
        pickAppleMatch(
          [{ title: 'Some', artist: 'BOL4', durationSec: 184 }],
          '썸 탈꺼야',
          '볼빨간사춘기',
          181,
          true,
        ),
      ).toBeNull();

      // Second row (not top) with unshared romanised artist is rejected even at exact duration
      expect(
        pickAppleMatch(
          [
            { title: 'Other Song', artist: 'Someone Else', durationSec: 240 },
            { title: 'Some', artist: 'BOL4', durationSec: 181 },
          ],
          '썸 탈꺼야',
          '볼빨간사춘기',
          181,
          true,
        ),
      ).toBeNull();
    });

    it('retries a cached untimed miss once a duration is available', async () => {
      const searchAppleMusic = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ title: 'Some', artist: 'BOL4', durationSec: 181 }]);
      configureOriginalNames({ transport: { searchAppleMusic } });

      expect(await fromAppleMusicUs('썸 탈꺼야', '볼빨간사춘기', null)).toBeNull();
      expect(await fromAppleMusicUs('썸 탈꺼야', '볼빨간사춘기', 181)).toEqual({ title: 'Some', artist: 'BOL4' });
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
          .mockResolvedValueOnce([{ title: 'Some', artist: 'BOL4', durationSec: 181 }]);
        configureOriginalNames({ transport: { searchAppleMusic } });

        expect(await fromAppleMusicUs('썸 탈꺼야', '볼빨간사춘기', 181)).toBeNull();
        // Still within TTL -> hits negative cache without re-fetching
        expect(await fromAppleMusicUs('썸 탈꺼야', '볼빨간사춘기', 181)).toBeNull();
        expect(searchAppleMusic).toHaveBeenCalledTimes(1);

        // Advance past failure TTL -> re-fetches and finds result
        vi.advanceTimersByTime(NEGATIVE_CACHE_TTL_MS + 1_000);
        expect(await fromAppleMusicUs('썸 탈꺼야', '볼빨간사춘기', 181)).toEqual({
          title: 'Some',
          artist: 'BOL4',
        });
        expect(searchAppleMusic).toHaveBeenCalledTimes(2);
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
        artist: '볼빨간사춘기',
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
      expect(await fromTier3('썸 탈꺼야', '볼빨간사춘기')).toEqual({ title: 'Some', artist: 'BOL4' });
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
  });
});
