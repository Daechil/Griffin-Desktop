import { describe, expect, it } from 'vitest';
import {
  albumVersionMarkers,
  best,
  canCompareQualityWith,
  foldLatin,
  isTranslationMatch,
  isUnnamed,
  parseTitle,
  primaryArtist,
  queries,
  ranked,
  rankedForSource,
  rankedScored,
  score,
  searchableTitle,
  sharesArtist,
  uniquelyMostCreditedCloseMatch,
  type MatchCandidate,
  type MatchTarget,
} from '@/data/match/trackMatcher';
import { formatOf, isLossless } from '@/addons/format';
import { parseSearch, parseStream, type AddonTrack } from '@/addons/models';
import { parseTrackKey, preferredScored, trackKey } from '@/addons/resolve';
import { selectBestAvailable } from '@/addons/upgrade';
import golden from './matchGolden.json';

function makeAddonTrack(c: {
  id: string;
  title: string;
  artist: string;
  durationSec: number | null;
  album: string | null;
  audioQuality: string;
  isHiRes: boolean;
}): AddonTrack {
  return {
    id: c.id,
    title: c.title,
    artist: c.artist,
    album: c.album ?? '',
    durationSec: c.durationSec,
    artwork: null,
    format: '',
    audioQuality: c.audioQuality,
    streamURL: null,
    isDolbyAtmos: false,
    isHiRes: c.isHiRes,
  };
}

describe('Griffin TrackMatcher shared golden fixture (matchGolden.json)', () => {
  describe('matches', () => {
    for (const tc of golden.matches) {
      it(`[${tc.id}] ${tc.name}`, () => {
        const result = score(tc.candidate as MatchCandidate, tc.target as MatchTarget);
        expect(result !== null).toBe(tc.expectedMatch);
      });
    }
  });

  describe('sharesArtist', () => {
    for (const tc of golden.sharesArtist) {
      it(`[${tc.id}] ${tc.name}`, () => {
        expect(sharesArtist(tc.wanted, tc.got)).toBe(tc.expected);
      });
    }
  });

  describe('parseTitle', () => {
    for (const tc of golden.parseTitle) {
      it(`[${tc.id}] ${tc.name}`, () => {
        const parsed = parseTitle(tc.raw);
        expect(parsed.core).toBe(tc.expectedCore);
        if ('expectedVersions' in tc && Array.isArray(tc.expectedVersions)) {
          expect([...parsed.versions].sort()).toEqual([...tc.expectedVersions].sort());
        }
        if ('expectedContextEmpty' in tc && tc.expectedContextEmpty) {
          expect(parsed.context.size).toBe(0);
        }
      });
    }
  });

  describe('searchableTitle', () => {
    for (const tc of golden.searchableTitle) {
      it(`[${tc.id}] ${tc.name}`, () => {
        expect(searchableTitle(tc.title, tc.artist)).toBe(tc.expected);
      });
    }
  });

  describe('primaryArtist', () => {
    for (const tc of golden.primaryArtist) {
      it(`[${tc.id}] ${tc.name}`, () => {
        expect(primaryArtist(tc.artist)).toBe(tc.expected);
      });
    }
  });

  describe('queries', () => {
    for (const tc of golden.queries) {
      it(`[${tc.id}] ${tc.name}`, () => {
        const got = queries(tc.target as MatchTarget);
        if ('expectedExact' in tc && tc.expectedExact) {
          expect(got).toEqual(tc.expectedExact);
        }
        if ('expectedContains' in tc && tc.expectedContains) {
          expect(got).toContain(tc.expectedContains);
        }
        if ('expectedNonEmpty' in tc && tc.expectedNonEmpty) {
          expect(got.length).toBeGreaterThan(0);
        }
        if ('expectedEmpty' in tc && tc.expectedEmpty) {
          expect(got).toEqual([]);
        }
      });
    }
  });

  describe('albumVersionMarkers', () => {
    for (const tc of golden.albumVersionMarkers) {
      it(`[${tc.id}] ${tc.name}`, () => {
        expect([...albumVersionMarkers(tc.album)].sort()).toEqual([...tc.expected].sort());
      });
    }
  });

  describe('ranking', () => {
    for (const tc of golden.ranking) {
      it(`[${tc.id}] ${tc.name}`, () => {
        const candidates = tc.candidates as (MatchCandidate & { id: string })[];
        const target = tc.target as MatchTarget;
        if ('sourceOnly' in tc && tc.sourceOnly) {
          const got = rankedForSource(candidates, target).map((m) => m.candidate.id);
          expect(got).toEqual(tc.expectedIds);
          return;
        }
        const got = ranked(candidates, target).map((c) => c.id);
        if ('expectedIds' in tc && tc.expectedIds) {
          expect(got).toEqual(tc.expectedIds);
        }
        if ('expectedTopId' in tc && tc.expectedTopId) {
          expect(got[0]).toBe(tc.expectedTopId);
        }
      });
    }
  });

  describe('identityTiers', () => {
    for (const tc of golden.identityTiers) {
      it(`[${tc.id}] ${tc.name}`, () => {
        const matched = rankedScored([tc.candidate as MatchCandidate], tc.target as MatchTarget);
        expect(matched).toHaveLength(1);
        expect(matched[0]!.identityTier).toBe(tc.expectedTier);
        if ('expectedScore' in tc && typeof tc.expectedScore === 'number') {
          expect(matched[0]!.score).toBe(tc.expectedScore);
        }
      });
    }
  });

  describe('preferred (same-recording Hi-Res guard)', () => {
    for (const tc of golden.preferred) {
      it(`[${tc.id}] ${tc.name}`, () => {
        const target = tc.target as MatchTarget;
        const rows = tc.candidates.map((c) => ({
          title: c.title,
          artist: c.artist,
          durationSec: c.durationSec,
          album: c.album,
          row: makeAddonTrack(c),
        }));
        const scored = rankedForSource(rows, target);
        const ordered = preferredScored(scored, target, tc.sameLengthSec ?? 2, tc.wantsLossless);
        expect(ordered.map((m) => m.candidate.row.id)).toEqual(tc.expectedOrderIds);
      });
    }
  });

  describe('bestAvailable (cross-source Hi-Res guard)', () => {
    for (const tc of golden.bestAvailable) {
      it(`[${tc.id}] ${tc.name}`, () => {
        const target = tc.target as MatchTarget;
        const answers = tc.answers.map((ans) => {
          const candidate: MatchCandidate & { id: string } = {
            id: ans.id,
            title: ans.title,
            artist: ans.artist,
            durationSec: ans.durationSec,
            album: ans.album,
          };
          const match = rankedScored([candidate], target)[0]!;
          return {
            match,
            stream: {
              id: ans.id,
              format: { codec: 'flac', kbps: null, sampleRateHz: 44_100, bitDepth: ans.bitDepth },
            },
          };
        });
        // Order-independent check
        expect(selectBestAvailable(answers)?.stream.id).toBe(tc.expectedWinnerId);
        expect(selectBestAvailable([...answers].reverse())?.stream.id).toBe(tc.expectedWinnerId);
      });
    }
  });

  describe('qualityCompareIsrc', () => {
    it('holds 8 cases', () => expect(golden.qualityCompareIsrc).toHaveLength(8));
    for (const tc of golden.qualityCompareIsrc) {
      it(`[${tc.id}] ${tc.name}`, () => {
        const [a, b] = [tc.a, tc.b].map((row) => {
          const matched = rankedScored([row as MatchCandidate], tc.target as MatchTarget);
          expect(matched).toHaveLength(1);
          return matched[0]!;
        });
        expect(canCompareQualityWith(a!, b!)).toBe(tc.expected);
        expect(canCompareQualityWith(b!, a!)).toBe(tc.expected);
      });
    }
  });

  describe('unnamedGuard', () => {
    for (const tc of golden.unnamedGuard) {
      it(`[${tc.id}] "${tc.artist}" -> ${tc.expectedUnnamed}`, () => {
        expect(isUnnamed(tc.artist)).toBe(tc.expectedUnnamed);
      });
    }
  });

  describe('translationMatch & foldLatinDistinct & uniquelyMostCredited', () => {
    for (const tc of golden.translationMatch) {
      it(`[${tc.id}] ${tc.name}`, () => {
        const a = parseTitle(tc.a);
        const b = parseTitle(tc.b);
        expect(isTranslationMatch(a, b)).toBe(tc.expected);
        expect(isTranslationMatch(b, a)).toBe(tc.expected);
      });
    }
    for (const tc of golden.foldLatinDistinct) {
      it(`[${tc.id}] ${tc.name}`, () => {
        expect(foldLatin(tc.a)).not.toBe(foldLatin(tc.b));
      });
    }
    for (const tc of golden.uniquelyMostCredited) {
      it(`[${tc.id}] ${tc.name}`, () => {
        const winner = uniquelyMostCreditedCloseMatch(
          tc.candidates as (MatchCandidate & { id: string })[],
          tc.target as MatchTarget,
        );
        expect(winner?.id ?? null).toBe(tc.expectedId);
      });
    }
  });
});

describe('Additional Kotlin parity assertions (TrackMatcherAccentsTest & DesktopSourceMatchTest)', () => {
  it('canCompareQualityWith enforces <=10 identity score delta, close duration, and explicit agreement', () => {
    const target: MatchTarget = { title: 'Dramaturgy', artist: 'Eve', durationSec: 238 };
    const original: MatchCandidate = { title: 'Dramaturgy', artist: 'Eve', durationSec: 238, album: null };
    const top = rankedScored([original], target)[0]!;
    expect(canCompareQualityWith({ ...top, score: top.score - 10 }, top)).toBe(true);
    expect(canCompareQualityWith({ ...top, score: top.score - 11 }, top)).toBe(false);

    // Extra unrequested artist loses by 40 points and cannot compare quality with solo top
    for (const extra of [
      { ...original, artist: 'Eve, Suis' },
      { ...original, title: 'Dramaturgy (feat. Suis)' },
    ]) {
      const list = rankedScored([extra, original], target);
      expect(list[0]!.score - list[1]!.score).toBe(40);
      expect(canCompareQualityWith(list[1]!, list[0]!)).toBe(false);
    }

    // Metadata bonus window ignores explicit/context bonus gap (40 pts) but rejects explicit conflicts
    const songRow: MatchCandidate = { title: 'Song (From Movie)', artist: 'Eve', album: 'Bunka', durationSec: 238 };
    const cleanTarget: MatchTarget = { ...songRow, isExplicit: false };
    const full = rankedScored([{ ...songRow, explicit: false }], cleanTarget)[0]!;
    const sparse = rankedScored([{ ...songRow, title: 'Song' }], cleanTarget)[0]!;
    expect(full.score - sparse.score).toBe(40);
    expect(canCompareQualityWith(sparse, full)).toBe(true);
    const far = rankedScored([{ ...songRow, title: 'Song', durationSec: 242 }], cleanTarget)[0]!;
    expect(canCompareQualityWith(far, full)).toBe(false);

    const unknownTarget: MatchTarget = { ...songRow, isExplicit: null };
    const clean = rankedScored([{ ...songRow, explicit: false }], unknownTarget)[0]!;
    const explicit = rankedScored([{ ...songRow, explicit: true }], unknownTarget)[0]!;
    expect(canCompareQualityWith(clean, explicit)).toBe(false);
    expect(canCompareQualityWith(explicit, clean)).toBe(false);
    expect(score({ ...songRow, explicit: true }, cleanTarget)).toBeNull();
  });

  it('unnamed credit allows direct best() when title matches, but blocks rankedForSource()', () => {
    const row: MatchCandidate = { title: 'Home', artist: 'Other Artist', durationSec: 201, album: null };
    expect(best([row], { title: 'Home', artist: '', durationSec: 200 })).toBe(row);
    for (const name of ['', 'Unknown', 'Unknown Artist', 'unknown artist(s)']) {
      expect(rankedForSource([row], { title: 'Home', artist: name, durationSec: 200 })).toEqual([]);
    }
    // Uncredited candidate row is also blocked by rankedForSource
    for (const name of ['', 'Unknown Artist']) {
      expect(rankedForSource([{ ...row, artist: name }], { title: 'Home', artist: 'Other Artist', durationSec: 200 })).toEqual([]);
    }
  });

  it('parses free-text Hi-Res FLAC (DASH) label as lossless and encrypted="none" as non-DRM', () => {
    const rows = parseSearch({
      tracks: [{ id: 'tidal:1', title: 'Shayar', artist: 'Prabhakar Raj', duration: 247.0, audioQuality: 'HI_RES_LOSSLESS', format: 'dash' }],
    });
    expect(rows[0]!.isHiRes).toBe(true);
    const stream = parseStream({
      url: 'https://im-fa.manifest.tidal.com/1/manifests/abc',
      format: 'dash',
      quality: 'Tidal · Hi-Res FLAC (DASH)',
      streamQuality: '[Tidal] HI_RES_LOSSLESS',
      encrypted: 'none',
    });
    expect(stream.isEncrypted).toBe(false);
    expect(isLossless(formatOf(stream, stream.url))).toBe(true);
  });

  it('addon track keys retain source config id and reject non-prefixed YouTube IDs (DesktopSourceParityTest)', () => {
    const key = trackKey('custom-id', 'tidal:track-42');
    expect(parseTrackKey(key)).toEqual({ configId: 'custom-id', trackId: 'tidal:track-42' });
    expect(parseTrackKey('youtube-video-id')).toBeNull();
  });
});
