import { describe, expect, it } from 'vitest';
import raw from './benchmark64.fixture.json?raw';

/**
 * The 64 songs automatic sync is tuned on (24) and judged by (40). The Android
 * app keeps the same file, byte for byte; Benchmark64Test holds it to the same.
 */
type Song = {
  no: number;
  set: string;
  category: string;
  title: string;
  artist: string;
  language: string;
  videoId: string;
  audioKind: string;
  youtubeType: string;
  durationSec: number;
  lossless: string;
  tags: string[];
  lyrics: { source: string; lineTimed: boolean };
  expectedMs: number | null;
};
const { songs } = JSON.parse(raw) as { songs: Song[] };

const count = (test: (s: Song) => boolean) => songs.filter(test).length;
const plain = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

describe('benchmark songs', () => {
  it.each([
    ['already_aligned', 10, 20],
    ['likely_misaligned', 6, 10],
    ['rap', 3, 5],
    ['instrumental_heavy', 2, 2],
    ['music_video', 3, 3],
  ])('%s: %i to tune on, %i to judge by', (category, tuning, pass) => {
    expect(count((s) => s.category === category && s.set === 'tuning')).toBe(tuning);
    expect(count((s) => s.category === category && s.set === 'pass')).toBe(pass);
  });

  it('are 64, with no song, video or artist twice', () => {
    expect(songs.map((s) => s.no)).toEqual(Array.from({ length: 64 }, (_, i) => i + 1));
    expect(count((s) => s.set === 'tuning')).toBe(24);
    expect(count((s) => s.set === 'pass')).toBe(40);
    for (const key of [(s: Song) => s.videoId, (s: Song) => plain(s.title), (s: Song) => plain(s.artist)]) {
      expect(new Set(songs.map(key)).size).toBe(64);
    }
  });

  it('say all that is needed to play and sort them, and nothing else', () => {
    for (const s of songs) {
      expect(Object.keys(s)).toEqual([
        'no', 'set', 'category', 'title', 'artist', 'language', 'videoId', 'audioKind',
        'youtubeType', 'durationSec', 'lossless', 'tags', 'lyrics', 'expectedMs',
      ]);
      expect(Object.keys(s.lyrics)).toEqual(['source', 'lineTimed']);
      expect(s.videoId).toMatch(/^[\w-]{11}$/);
      expect(['ko', 'en', 'ja']).toContain(s.language);
      expect(['ATV', 'OMV', 'UGC']).toContain(s.youtubeType);
      expect(['confirmed', 'unknown']).toContain(s.lossless);
      expect(s.lyrics.source).toBe('LRCLIB');
      expect(typeof s.lyrics.lineTimed).toBe('boolean');
      expect(s.durationSec).toBeGreaterThanOrEqual(60);
      expect(s.audioKind).toBe(s.category === 'music_video' ? 'music_video' : 'audio');
    }
  });

  it('cover what the plan asks for', () => {
    expect(count((s) => s.audioKind === 'music_video')).toBe(6);
    expect(count((s) => s.lossless === 'confirmed')).toBeGreaterThanOrEqual(8);
    expect(count((s) => s.durationSec < 90)).toBeGreaterThanOrEqual(2);
    expect(count((s) => s.tags.includes('long_intro'))).toBeGreaterThanOrEqual(2);
    expect(count((s) => s.tags.includes('live') || s.tags.includes('remaster'))).toBeGreaterThanOrEqual(2);
    expect(count((s) => s.set === 'tuning' && (s.tags.includes('quiet_intro') || s.tags.includes('fading_end')))).toBeGreaterThanOrEqual(2);
    for (const language of ['ko', 'en', 'ja']) expect(count((s) => s.language === language)).toBeGreaterThan(0);
  });

  it('have no expected value yet: only a person can set it', () => {
    for (const s of songs) expect(s.expectedMs).toBeNull();
  });

  it('hold no lyrics and no address', () => {
    expect(raw).not.toMatch(/[\r\n]|\\n|\[\d+:\d|https?:|token|[A-Z]:\\/i);
    for (const s of songs) for (const text of [s.title, s.artist, ...s.tags]) expect(text.length).toBeLessThanOrEqual(80);
  });
});
