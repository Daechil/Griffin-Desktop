import { describe, expect, it } from 'vitest';
// GRIFFIN: cover examples shared byte for byte with Android
import coverGolden from '@/griffin/coverGolden.json';
import {
  albumIdOf,
  connectionSpeedTier,
  matches,
  motionUrls,
  normalizeForMatch,
  ranked,
  rankedLevelIndices,
  resolveMotionLevelPlan,
  resolveMotionPlacement,
  score,
  splitArtists,
} from './motion';

const song = (name: string, artistName: string, albumName: string, url = '') => ({ attributes: { name, artistName, albumName, url } });

describe('Apple motion artwork matching', () => {
  // GRIFFIN: letters of every script stay, as on the phone
  it('folds accents, case and punctuation, and keeps the letters of every script', () => {
    expect(normalizeForMatch('Beyoncé - CRAZY IN LOVE (feat. JAY-Z)')).toBe('beyonce crazy in love feat jay z');
  });

  it('splits credit lines on every separator the services use', () => {
    expect(splitArtists('Anuv Jain, AP Dhillon')).toEqual(['anuv jain', 'ap dhillon']);
    expect(splitArtists('Calvin Harris feat. Rihanna')).toEqual(['calvin harris', 'rihanna']);
    expect(splitArtists('A x B & C')).toEqual(['a', 'b', 'c']);
  });

  it('ranks the exact hit first and drops another artist and compilations', () => {
    const hits = [
      song('Lavender Haze', 'Taylor Swift', 'Midnights'),
      song('Anti-Hero', 'Taylor Swift', 'Midnights'),
      song('Anti-Hero', 'Somebody Else', 'Midnights'),
      song('Anti-Hero', 'Taylor Swift', "Today's Hits"),
    ];
    const out = ranked(hits, 'Anti-Hero', 'Taylor Swift', 'Midnights');
    expect(out[0]).toBe(hits[1]);
    expect(out).not.toContain(hits[2]);
    expect(out).not.toContain(hits[3]);
    // Another song on the right album clears the bar, as on the phone; the re-check is what turns it away.
    expect(matches({ title: 'Lavender Haze', artist: 'Taylor Swift', album: 'Midnights' }, 'Anti-Hero', 'Taylor Swift', 'Midnights')).toBe(false);
  });

  it('prefers the plain album over a deluxe edition on an album search', () => {
    const plain = { attributes: { name: 'Midnights', artistName: 'Taylor Swift' } };
    const deluxe = { attributes: { name: 'Midnights (The Til Dawn Edition)', artistName: 'Taylor Swift' } };
    expect(ranked([deluxe, plain], 'Midnights', 'Taylor Swift', 'Midnights', true)[0]).toBe(plain);
  });

  it('takes the square rendition first, the next one as the retry', () => {
    expect(
      motionUrls({ motionDetailTall: { video: 'tall.m3u8' }, motionDetailSquare: { video: 'square.m3u8' } }),
    ).toEqual({ url: 'square.m3u8', fallbackUrl: 'tall.m3u8' });
    expect(motionUrls({})).toBeNull();
  });

  it('finds the album id in a relationship or at the end of the web URL', () => {
    expect(albumIdOf({ relationships: { albums: { data: [{ id: '1649434004' }] } } })).toBe('1649434004');
    expect(albumIdOf(song('x', 'y', 'z', 'https://music.apple.com/us/album/midnights/1649434004?i=1649434012'))).toBe('1649434004');
    expect(albumIdOf({ relationships: { albums: { data: [{ id: 'pl.123' }] } } })).toBeNull();
  });

  it('re-checks an answer: the album only counts when both sides know it', () => {
    const found = { title: 'Afsos', artist: 'Anuv Jain, AP Dhillon', album: 'Afsos - Single' };
    expect(matches(found, 'Afsos', 'Anuv Jain, AP Dhillon', null)).toBe(true);
    expect(matches(found, 'Afsos', 'Anuv Jain', 'Something Else')).toBe(false);
    expect(matches({ title: 'Afsos', artist: 'Anuv Jain, AP Dhillon', album: 'Afsos - Single' }, 'Husn', 'Anuv Jain', null)).toBe(false);
  });
});

// GRIFFIN: the same 65 answers are checked on Android
describe('Griffin animated cover shared golden fixture (coverGolden.json)', () => {
  for (const tc of coverGolden.matches) {
    it(`[${tc.id}] ${tc.name}`, () => {
      expect(matches(tc.found, tc.wanted.title, tc.wanted.artist, tc.wanted.album)).toBe(tc.expectedMatch);
    });
  }
});

// GRIFFIN: names in any script, read the same way as on Android
describe('Griffin multilingual cover matching', () => {
  it.each([
    ['Мата', 'мата'],
    ['Мета', 'мета'],
    ['中島美嘉', '中島美嘉'],
    ['माता', 'माता'],
    ['밤편지 (Through the Night)', '밤편지 through the night'],
    ['Beyoncé', 'beyonce'],
    ['MØ', 'mo'],
    ['Łódź', 'lodz'],
    ['\u0130stanbul', 'istanbul'],
    ['Αγαπώ', 'αγαπω'],
    ['Song™', 'song'],
    ['Can\u00B4t Stop', 'can t stop'],
    ['사랑 \u2764\uFE0F', '사랑'],
    ['1\uFE0F\u20E3', '1'],
    ['चाँद', 'चांद'],
    ['نسّم', 'نسم'],
    ['?', ''],
  ])('normalizes %s', (raw, expected) => {
    expect(normalizeForMatch(raw)).toBe(expected);
  });

  it('keeps the voicing marks of kana while folding Latin accents', () => {
    expect(normalizeForMatch('がき')).toBe('がき');
    expect(normalizeForMatch('か\u3099き')).toBe('がき');
    expect(normalizeForMatch('かき')).not.toBe(normalizeForMatch('がき'));
  });

  it('reads decomposed Hangul as the composed spelling', () => {
    expect(normalizeForMatch('밤편지'.normalize('NFD'))).toBe('밤편지');
  });

  it('drops a combining mark left with no letter ahead of it', () => {
    expect(normalizeForMatch('밤 \u093E편지')).toBe('밤 편지');
  });

  it.each([
    ['소유X정기고', ['소유', '정기고']],
    ['林、嵐', ['林', '嵐']],
    ['아이유feat.슈가', ['아이유', '슈가']],
    ['Lil Nas X', ['lil nas x']],
    ['Lil Nas X & Jack Harlow', ['lil nas x', 'jack harlow']],
    ['Lil Nas X feat. Cardi B', ['lil nas x', 'cardi b']],
    ['X', ['x']],
    ['MC몽', ['mc몽']],
  ])('splits the credit %s', (raw, expected) => {
    expect(splitArtists(raw)).toEqual(expected);
  });

  const kept = (hits: ReturnType<typeof song>[], title: string, artist: string, album: string | null) =>
    hits
      .filter((hit) => ranked(hits, title, artist, album).includes(hit))
      .map((hit) => hit.attributes)
      .filter((a) => matches({ title: a.name, artist: a.artistName, album: a.albumName || null }, title, artist, album))
      .map((a) => a.name);

  it('leaves only the Korean song that was asked for', () => {
    expect(kept([song('겨울잠', 'IU', ''), song('밤편지', 'IU', '')], '밤편지', 'IU', null)).toEqual(['밤편지']);
    expect(kept([song('밤편지', '아이유', 'Palette'), song('팔레트', '아이유', 'Palette')], '밤편지', '아이유', 'Palette')).toEqual(['밤편지']);
  });

  it('scores a translated title as the same title, not a partial one', () => {
    const hit = song('Through the Night', 'IU', '');
    expect(score(hit, '밤편지 (Through the Night)', '아이유(IU)', null)).toBe(score(hit, 'Through the Night', 'IU', null));
  });

  it('scores a translated album as the same album', () => {
    const hit = song('내 손을 잡아', 'IU', '최고의 사랑');
    expect(score(hit, '내 손을 잡아', 'IU', '최고의 사랑 (The Greatest Love)')).toBe(score(hit, '내 손을 잡아', 'IU', '최고의 사랑'));
  });

  // The same pairs as Android's.
  it.each([
    ['Ｌｅｍｏｎ － Ｓｉｎｇｌｅ', 'Lemon'],
    ['Lemon\u00A0-\u00A0EP', 'Lemon'],
    ['Lemon \u2014 Single', 'Lemon'],
    ['Lemon \u2212 EP', 'Lemon'],
    ['Lemon -EP', 'Lemon'],
    ['밤편지 (Through the Night) - Single', '밤편지 - Single'],
    ['EP - EP', 'EP'],
    ['Lemon (Deluxe) - EP', 'Lemon (Deluxe)'],
    ['Lemon - Single', 'Lemon (Single)'],
  ])('reads the album %s as %s', (a, b) => {
    expect(matches({ title: 'Song', artist: 'IU', album: a }, 'Song', 'IU', b)).toBe(true);
    expect(matches({ title: 'Song', artist: 'IU', album: b }, 'Song', 'IU', a)).toBe(true);
  });

  it.each([
    ['Lemon-EP', 'Lemon'],
    ['Lemon EP', 'Lemon'],
    ['Lemon (Single)', 'Lemon'],
    ['Lemon - Singles', 'Lemon'],
    ['Lemon - EP 2', 'Lemon'],
    ['Lemon - Single - EP', 'Lemon'],
    ['Lemon (Deluxe) - EP', 'Lemon'],
    ['Lemon (Live) - Single', 'Lemon'],
    ['? - Single', 'Single'],
    ['? - EP', '! - EP'],
    ['- EP', 'Lemon'],
    ['-', '- Single'],
    ['Single', 'EP'],
  ])('does not read the album %s as %s', (a, b) => {
    expect(matches({ title: 'Song', artist: 'IU', album: a }, 'Song', 'IU', b)).toBe(false);
    expect(matches({ title: 'Song', artist: 'IU', album: b }, 'Song', 'IU', a)).toBe(false);
  });

  it("puts a single's own name behind the exact album and ahead of a partial one", () => {
    const on = (album: string) => score(song('Lemon', 'Kenshi Yonezu', album), 'Lemon', 'Kenshi Yonezu', 'Lemon');
    expect([on('Lemon'), on('Lemon - Single'), on('Lemon Tree - Single'), on('Lemon Essentials - EP')]).toEqual([45, 40, 35, null]);
  });

  it('gives a symbol-only title or album no credit for being part of another', () => {
    expect(ranked([song('?', 'X', '')], 'Love', 'X', null)).toEqual([]);
    expect(ranked([song('Love', 'X', '')], '?', 'X', null)).toEqual([]);
    expect(score(song('Love', 'X', '='), 'Love', 'X', 'Hate')).toBe(score(song('Love', 'X', ''), 'Love', 'X', 'Hate'));
    expect(ranked([song('?', 'X', '')], '?', 'X', null)).toHaveLength(1);
  });

  it.each(['Remix', 'Live', 'Inst.', 'Vocal. 이스마엘', 'Deluxe', '2024 Remaster'])('does not read (%s) as a translated title', (aside) => {
    expect(matches({ title: '사랑', artist: 'IU', album: null }, `사랑 (${aside})`, 'IU', null)).toBe(false);
    expect(matches({ title: `사랑 (${aside})`, artist: 'IU', album: null }, '사랑', 'IU', null)).toBe(false);
  });

  it('does not read an aside in the same script as a translated title', () => {
    expect(matches({ title: '봄', artist: 'IU', album: null }, '봄 (겨울)', 'IU', null)).toBe(false);
    expect(matches({ title: 'Love', artist: 'IU', album: null }, 'Love (Poem)', 'IU', null)).toBe(false);
  });

  it('finds each asked artist whatever joins the credit that was found', () => {
    for (const artist of ['Calvin Harris feat. Rihanna', 'Calvin Harris x Rihanna', 'Calvin Harris & Rihanna']) {
      expect(matches({ title: 'This Is What You Came For', artist, album: null }, 'This Is What You Came For', 'Calvin Harris, Rihanna', null)).toBe(true);
    }
    expect(matches({ title: 'Some', artist: '소유X정기고', album: null }, 'Some', '정기고', null)).toBe(true);
  });

  it('refuses an artist found in part only', () => {
    expect(matches({ title: 'Song', artist: 'Malcolm X', album: null }, 'Song', 'X', null)).toBe(false);
    expect(matches({ title: 'Song', artist: '林 俊杰', album: null }, 'Song', '林', null)).toBe(false);
    expect(matches({ title: 'Song', artist: 'IU', album: null }, 'Song', 'IU, 슈가', null)).toBe(false);
  });
});

describe('Motion artwork quality selection', () => {
  const levels = [
    { width: 720, height: 720, bitrate: 1_200_000 },
    { width: 480, height: 480, bitrate: 500_000 },
    { width: 1080, height: 1080, bitrate: 4_500_000 },
  ];

  it('classifies connection speed tiers accurately', () => {
    expect(connectionSpeedTier(undefined)).toBe('high');
    expect(connectionSpeedTier({ saveData: true, effectiveType: '4g', downlink: 10 })).toBe('low');
    expect(connectionSpeedTier({ effectiveType: '2g', downlink: 0.3 })).toBe('low');
    expect(connectionSpeedTier({ effectiveType: '4g', downlink: 3 })).toBe('medium');
    expect(connectionSpeedTier({ effectiveType: '4g', downlink: 10 })).toBe('high');
  });

  it('ranks HLS levels ascending by resolution then bitrate', () => {
    expect(rankedLevelIndices(levels)).toEqual([1, 0, 2]);
  });

  it('selects highest quality on fast Auto and High, and lowest on Low or slow Auto', () => {
    expect(resolveMotionLevelPlan(levels, 'auto', 'high')).toEqual({
      startLevel: 2,
      lockedLevel: -1,
      autoLevelCapping: -1,
      ordered: [1, 0, 2],
    });
    expect(resolveMotionLevelPlan(levels, 'auto', 'low')).toEqual({
      startLevel: 1,
      lockedLevel: 1,
      autoLevelCapping: 1,
      ordered: [1, 0, 2],
    });
    expect(resolveMotionLevelPlan(levels, 'high', 'low')).toEqual({
      startLevel: 2,
      lockedLevel: 2,
      autoLevelCapping: -1,
      ordered: [1, 0, 2],
    });
    expect(resolveMotionLevelPlan(levels, 'low', 'high')).toEqual({
      startLevel: 1,
      lockedLevel: 1,
      autoLevelCapping: 1,
      ordered: [1, 0, 2],
    });
  });

  it('preserves aspect ratio and picks focal positioning by layout and clip dimensions', () => {
    // 1:1 square clip on wide apple-hero keeps its square centered box unstretched.
    expect(
      resolveMotionPlacement({
        videoWidth: 1080,
        videoHeight: 1080,
        containerWidth: 1200,
        containerHeight: 600,
        layout: 'apple-hero',
      }),
    ).toEqual({
      naturalAspect: 1,
      objectFit: 'contain',
      objectPosition: '50% 20%',
      preserveCenteredBox: true,
    });

    // 16:9 wide clip matching container aspect avoids unnecessary cropping.
    expect(
      resolveMotionPlacement({
        videoWidth: 1920,
        videoHeight: 1080,
        containerWidth: 1280,
        containerHeight: 720,
        layout: 'apple-hero',
      }),
    ).toEqual({
      naturalAspect: 16 / 9,
      objectFit: 'contain',
      objectPosition: '50% 50%',
      preserveCenteredBox: false,
    });

    // Wide clip inside an ultrawide hero uses upper focal framing instead of blind center.
    expect(
      resolveMotionPlacement({
        videoWidth: 1920,
        videoHeight: 1080,
        containerWidth: 1660,
        containerHeight: 704,
        layout: 'apple-hero',
      }),
    ).toEqual({
      naturalAspect: 16 / 9,
      objectFit: 'cover',
      objectPosition: '50% 22%',
      preserveCenteredBox: false,
    });

    // 3:4 portrait clip inside a 1:1 album cover anchors higher than 50% center.
    expect(
      resolveMotionPlacement({
        videoWidth: 720,
        videoHeight: 960,
        containerWidth: 270,
        containerHeight: 270,
        layout: 'cover',
      }),
    ).toEqual({
      naturalAspect: 0.75,
      objectFit: 'cover',
      objectPosition: '50% 24%',
      preserveCenteredBox: false,
    });
  });
});
