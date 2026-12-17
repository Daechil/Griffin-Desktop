import { describe, expect, it } from 'vitest';
import { rankedScored, type MatchCandidate, type MatchTarget } from '@/data/match/trackMatcher';
import {
  canCompareUpgradeQuality,
  isUpgradeAllowedForArtist,
  sameRecording,
  selectBestAvailable,
  targetDuration,
  worthSwapping,
} from './upgrade';

const flac = { codec: 'flac', kbps: null, sampleRateHz: 44_100, bitDepth: 16 };
const mp3 = (kbps: number) => ({ codec: 'mp3', kbps, sampleRateHz: null, bitDepth: null });

describe('worthSwapping (SourceResolver.worthSwapping)', () => {
  it('always swaps to lossless', () => {
    expect(worthSwapping(flac, 141)).toBe(true);
    expect(worthSwapping(flac, null)).toBe(true);
  });
  it('needs 96 kbps over a lossy stream', () => {
    expect(worthSwapping(mp3(320), 141)).toBe(true);
    expect(worthSwapping(mp3(192), 141)).toBe(false);
  });
  it('an unknown bitrate on either side is a no', () => {
    expect(worthSwapping({ codec: null, kbps: null, sampleRateHz: null, bitDepth: null }, 141)).toBe(false);
    expect(worthSwapping(mp3(320), null)).toBe(false);
  });
});

describe('sameRecording', () => {
  it('holds runtimes to the tolerance, and unknown is a no', () => {
    expect(sameRecording(228, 225, 5)).toBe(true);
    expect(sameRecording(228, 225, 2)).toBe(false);
    expect(sameRecording(null, 225, 5)).toBe(false);
  });
});

describe('targetDuration (effectiveTargetDuration)', () => {
  it('follows what is playing unless it is a different edit entirely', () => {
    expect(targetDuration(302, 300)).toBe(300);
    expect(targetDuration(302, 209)).toBe(302);
    expect(targetDuration(null, 209)).toBe(209);
    expect(targetDuration(302, null)).toBe(302);
  });
});

// GRIFFIN: strict unnamed-artist & same-recording Hi-Res guards (969924f3)
describe('Griffin strict upgrade guards', () => {
  it('blocks unnamed artists from external upgrade substitution', () => {
    for (const name of ['', '   ', 'Unknown', 'Unknown Artist', 'UNKNOWN ARTIST(S)', null, undefined]) {
      expect(isUpgradeAllowedForArtist(name)).toBe(false);
    }
    expect(isUpgradeAllowedForArtist('Eve')).toBe(true);
    expect(isUpgradeAllowedForArtist('비')).toBe(true);
  });

  it('prevents a Hi-Res track on a different album or with extra credits from displacing the exact recording', () => {
    const target: MatchTarget = { title: 'Dramaturgy', artist: 'Eve', durationSec: 238, album: 'Bunka' };
    const mk = (id: string, candidate: MatchCandidate, bitDepth: number) => ({
      match: rankedScored([candidate], target)[0]!,
      stream: { id, format: { codec: 'flac', kbps: null, sampleRateHz: bitDepth === 24 ? 96_000 : 44_100, bitDepth } },
    });

    const cd = mk('cd', { title: 'Dramaturgy', artist: 'Eve', durationSec: 238, album: 'Bunka' }, 16);
    const hiHits = mk('hi-hits', { title: 'Dramaturgy', artist: 'Eve', durationSec: 238, album: 'Hits' }, 24);
    const hiGuest = mk('hi-guest', { title: 'Dramaturgy', artist: 'Eve, Suis', durationSec: 238, album: 'Bunka' }, 24);
    const hiBunka = mk('hi-bunka', { title: 'Dramaturgy', artist: 'Eve', durationSec: 238, album: 'Bunka [24-bit]' }, 24);

    expect(selectBestAvailable([hiHits, cd])?.stream.id).toBe('cd');
    expect(selectBestAvailable([cd, hiHits])?.stream.id).toBe('cd');
    expect(selectBestAvailable([hiGuest, cd])?.stream.id).toBe('cd');
    expect(selectBestAvailable([cd, hiBunka])?.stream.id).toBe('hi-bunka');

    expect(canCompareUpgradeQuality(hiHits.match, cd.match)).toBe(false);
    expect(canCompareUpgradeQuality(hiGuest.match, cd.match)).toBe(false);
    expect(canCompareUpgradeQuality(hiBunka.match, cd.match)).toBe(true);
  });
});
