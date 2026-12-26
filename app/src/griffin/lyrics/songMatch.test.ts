import { describe, expect, it } from 'vitest';
import { sameArtists, sameEntry, sameNames, sameSong, sameTitle, versionOf } from './songMatch';

/** The cases of the Android app's SongMatchTest, one for one, then the length's edges. */
const same = (title: string, artist: string, ms: number, foundTitle: string | null, foundArtist: string | null, seconds: number | null) =>
  sameSong({ title, artist, durationMs: ms }, { title: foundTitle, artist: foundArtist, durationSec: seconds });

describe('sameSong (SongMatchTest)', () => {
  it('refuses another song by the same artist', () => {
    expect(same('ピースサイン - Peace Sign', 'Kenshi Yonezu', 237_000, 'ゆめくいしょうじょ', 'Kenshi Yonezu', 236)).toBe(false);
    expect(same('Peace Sign', 'Kenshi Yonezu', 237_000, 'Lemon', 'Kenshi Yonezu', 255)).toBe(false);
  });

  it('takes the same song written two ways', () => {
    expect(same('ピースサイン - Peace Sign', 'Kenshi Yonezu', 237_000, 'ピースサイン', 'Kenshi Yonezu', 237)).toBe(true);
    expect(same('Peace Sign', 'Kenshi Yonezu', 237_000, 'Peace Sign', '米津玄師', 238)).toBe(true);
    expect(same('Dracula (Remastered 2011)', 'Tame Impala', 205_000, 'Dracula', 'Tame Impala', 206)).toBe(true);
    expect(same('golden hour', 'JVKE', 209_000, 'golden hour', 'JVKE', 209)).toBe(true);
    expect(same('APT.', 'ROSÉ & Bruno Mars', 170_000, 'APT.', 'ROSÉ', 170)).toBe(true);
  });

  it('needs the length to agree for a different artist', () => {
    expect(same('Peace Sign', 'Kenshi Yonezu', 237_000, 'Peace Sign', '米津玄師', 250)).toBe(false);
    expect(same('Hello', 'Adele', 295_000, 'Hello', 'Lionel Richie', 330)).toBe(false);
  });

  it('takes a far length for another recording', () => {
    expect(same('Bohemian Rhapsody', 'Queen', 355_000, 'Bohemian Rhapsody', 'Queen', 65)).toBe(false);
  });

  it('takes a remix or live cut for another recording', () => {
    expect(same('Dynamite', 'BTS', 200_000, 'Dynamite (Slow Jam Remix)', 'BTS', 200)).toBe(false);
    expect(same('Subtitle', 'Official HIGE DANDism', 306_000, 'Subtitle (Live at Tokyo Dome)', 'Official HIGE DANDism', 306)).toBe(false);
    expect(same('Dynamite', 'BTS', 200_000, 'Dynamite (Remastered)', 'BTS', 200)).toBe(true);
  });

  it('refuses a cover by another artist', () => {
    expect(same('Pretender', 'Official Hige Dandism', 327_000, 'Pretender', 'Tokyo Arrow', 325)).toBe(false);
  });

  it('compares credited artists exactly', () => {
    expect(sameArtists('Billie Eilish', 'Billie Eilish')).toBe(true);
    expect(sameArtists('Billie Eilish', 'Billie Eilish, Justin Bieber')).toBe(false);
  });

  it('falls back on the length for names in mixed or other scripts', () => {
    expect(same('Pretender', 'Official Hige Dandism', 327_000, 'Pretender', 'Official髭男dism', 326)).toBe(true);
    expect(same('晴天', '周杰倫', 270_000, '晴天', '周杰伦', 269)).toBe(true);
    expect(same('Spring Day', 'BTS', 275_000, 'Spring Day (Japanese ver.)', 'BTS', 274)).toBe(false);
  });
});

describe('sameEntry (SongMatchTest)', () => {
  const entry = (a: string, aa: string, am: number, b: string, bb: string, bm: number) =>
    sameEntry({ title: a, artist: aa, durationMs: am }, { title: b, artist: bb, durationMs: bm });

  it('knows one song filed twice', () => {
    expect(entry('Ditto', 'NewJeans', 185_000, 'Ditto', 'NewJeans', 186_000)).toBe(true);
    expect(entry('Love wins all', 'IU', 271_000, 'Love wins all (Remastered)', 'IU', 272_000)).toBe(true);
    expect(entry('Die With A Smile', 'Lady Gaga, Bruno Mars', 251_000, 'Die With A Smile (feat. Bruno Mars)', 'Lady Gaga', 251_000)).toBe(true);
    expect(entry('ピースサイン - Peace Sign', 'Kenshi Yonezu', 238_000, 'ピースサイン', '米津玄師', 238_000)).toBe(true);
  });

  it('keeps different songs and versions apart', () => {
    expect(entry('Lemon', 'Kenshi Yonezu', 255_000, 'Lemonade', 'Kenshi Yonezu', 255_000)).toBe(false);
    expect(entry('Love', 'IU', 200_000, 'Love Story', 'IU', 200_000)).toBe(false);
    expect(entry('Dynamite', 'BTS', 199_000, 'Dynamite (Slow Jam Remix)', 'BTS', 199_000)).toBe(false);
    expect(entry('Subtitle', 'Official HIGE DANDism', 306_000, 'Subtitle', 'Official HIGE DANDism', 330_000)).toBe(false);
    expect(entry('Hello', 'Adele', 295_000, 'Hello', 'Lionel Richie', 296_000)).toBe(false);
  });
});

describe('the length, at its edges', () => {
  it('passes exactly 10 s apart and refuses anything more', () => {
    expect(same('Song', 'Artist', 200_000, 'Song', 'Artist', 210)).toBe(true);
    expect(same('Song', 'Artist', 200_000, 'Song', 'Artist', 190)).toBe(true);
    expect(same('Song', 'Artist', 200_000, 'Song', 'Artist', 210.001)).toBe(false);
    expect(same('Song', 'Artist', 200_000, 'Song', 'Artist', 189.999)).toBe(false);
  });

  it('stands in for an artist in another script up to exactly 3 s', () => {
    expect(same('Song', 'Kenshi Yonezu', 200_000, 'Song', '米津玄師', 203)).toBe(true);
    expect(same('Song', 'Kenshi Yonezu', 200_000, 'Song', '米津玄師', 203.001)).toBe(false);
  });

  it('is left out while either length is unknown, and then stands in for no one', () => {
    expect(same('Song', 'Artist', 0, 'Song', 'Artist', 500)).toBe(true);
    expect(same('Song', 'Artist', 200_000, 'Song', 'Artist', null)).toBe(true);
    expect(same('Song', 'Artist', 200_000, 'Song', 'Artist', 0)).toBe(true);
    expect(same('Song', 'Kenshi Yonezu', 0, 'Song', '米津玄師', 200)).toBe(false);
  });
});

describe('names', () => {
  it('refuses an answer without a title and lets a missing artist through', () => {
    expect(same('Song', 'Artist', 200_000, null, 'Artist', 200)).toBe(false);
    expect(same('Song', 'Artist', 200_000, '  ', 'Artist', 200)).toBe(false);
    expect(same('Song', 'Artist', 200_000, 'Song', null, 200)).toBe(true);
    expect(same('Song', '', 200_000, 'Song', 'Artist', 200)).toBe(true);
  });

  it('are the very same only when title and artists agree whole', () => {
    const wanted = { title: 'Déjà Vu', artist: 'A & B' };
    expect(sameNames(wanted, { title: 'deja vu', artist: 'B, A' })).toBe(true);
    expect(sameNames(wanted, { title: 'Déjà Vu (Live)', artist: 'A & B' })).toBe(false);
    expect(sameNames(wanted, { title: 'Déjà Vu', artist: 'A' })).toBe(false);
    expect(sameNames({ title: 'Song', artist: '' }, { title: 'Song', artist: null })).toBe(false);
  });

  it('matches any part of a title, but a short one only whole', () => {
    expect(sameTitle('밤편지 (Through the Night)', 'Through the Night')).toBe(true);
    expect(sameTitle('Love', 'Love Story')).toBe(true);
    expect(sameTitle('Go', 'Gone')).toBe(false);
    expect(sameTitle('(Live)', 'Song')).toBe(false);
  });

  it('reads version words from brackets and after a dash only', () => {
    expect([...versionOf('Live Forever')]).toEqual([]);
    expect([...versionOf('Song (Live) - Acoustic')].sort()).toEqual(['acoustic', 'live']);
    expect([...versionOf('Song（Remastered）')]).toEqual([]);
  });
});
