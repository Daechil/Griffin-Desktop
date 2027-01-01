import { describe, expect, it } from 'vitest';
import {
  artistNames,
  best,
  foldLatin,
  hasConflictingAlbums,
  matches,
  parseTitle,
  preferredRows,
  primaryArtist,
  queries,
  rankedForSource,
  rankedScored,
  romajiOf,
  score,
  searchableTitle,
  sharesArtist,
  uniquelyMostCreditedCloseMatch,
  type MatchCandidate,
} from './trackMatcher';

// Ported from app/src/test/…/SourcesTest.kt ("Cross-source matching" and
// "Choosing between candidates"); durations there are "m:ss" text.
const secs = (text?: string) => (text ? text.split(':').reduce((t, p) => t * 60 + Number(p), 0) : null);
const song = (title: string, artist: string, duration?: string, album: string | null = null): MatchCandidate => ({
  title,
  artist,
  durationSec: secs(duration),
  album,
});

// GRIFFIN: the same cases as TrackMatcherAccentsTest.kt
describe('official uploads named after their artist', () => {
  const core = (title: string, artist = '') => parseTitle(title, artist).core;

  it('keeps the title of a song named like its artist', () => {
    for (const title of ['Crush', 'Crush (크러쉬)', 'Crush (크러쉬) - Crush (Official Audio)', "Crush (크러쉬) 'Crush' MV", 'Crush (크러쉬) - Official Audio', "Crush (크러쉬) 'Official Audio'"]) {
      expect(core(title, '크러쉬').startsWith('crush'), title).toBe(true);
    }
    expect(core("비 (RAIN) '비'", '비')).toBe('비');
    // Both readings are "Crush", so no length is asked for.
    expect(matches(song('Crush', '크러쉬'), 'Crush (크러쉬) - Crush (Official Audio)', '크러쉬')).toBe(true);
  });

  it('reads an apostrophe inside a title as before', () => {
    const title = "Don't Stop 'Til You Get Enough";
    for (const artist of ['', 'Michael Jackson', "Don't Stop"]) expect(core(title, artist)).toBe('dontstoptilyougetenough');
    expect(core(`Michael Jackson '${title}' Official Video`, 'Michael Jackson')).toBe('dontstoptilyougetenough');
    expect(core("IU 'Don't Stop' (Director's Cut) MV", 'IU')).toBe('dontstop');
  });

  it('takes a name off only on proof that it is the artist', () => {
    const upload = 'ISEGYE IDOL (이세계아이돌) ‘Smile For You’ (Official Audio)';
    expect(core(upload)).toBe('isegyeidolsmileforyou');
    expect(core(upload, 'Other Singer')).toBe('isegyeidolsmileforyou');
    expect(core("(여자)아이들 ((G)I-DLE) 'Nxde' Official Music Video", '(G)I-DLE')).toBe('nxde');
    // A guest is not another name of the title, and a teaser or a live clip is not the song.
    expect(core('Soulmate (feat. IU) - Single (Official Audio)', 'ZICO, IU')).toBe('soulmate');
    expect(core('Soulmate (Zion.T feat. IU) - Single (Official Audio)', 'IU')).toBe('soulmate');
    expect(core("IU (아이유) 'Celebrity' MV Teaser", 'IU')).toBe('iucelebritymvteaser');
    expect(core("IU (아이유) 'Celebrity' Live Clip", 'IU')).toBe('iucelebrityliveclip');
    // "Official" in the name itself is no label, and a quote inside an aside opens nothing.
    expect(core('Official髭男dism (Official HIGE DANdism) - Pretender', 'Official HIGE DANdism')).toBe('official髭男dism');
    expect(core('Crush (From "Movie")', 'Crush')).toBe('crush');
  });

  it('holds the dash form to ten seconds, from uploadSec when durationSec is left out', () => {
    const title = 'Crush (크러쉬) - may i be your may (Official Audio)';
    const row = song('may i be your may', '크러쉬', '2:58');
    const hit = (target: object) => score(row, { title, artist: '크러쉬', isVideo: true, ...target }) !== null;
    expect(hit({ uploadSec: 188 })).toBe(true);
    expect(hit({ uploadSec: 189 })).toBe(false);
    expect(hit({ uploadSec: 168 })).toBe(true);
    expect(hit({ durationSec: 189 })).toBe(false);
    expect(hit({})).toBe(false);
    expect(score({ ...row, durationSec: null }, { title, artist: '크러쉬', uploadSec: 178 })).toBeNull();
    // The upload as the row, and the upload against itself.
    expect(score(song(title, '크러쉬', '3:08'), { title: 'may i be your may', artist: '크러쉬', durationSec: 178 })).not.toBeNull();
    expect(score(song(title, '크러쉬', '3:09'), { title: 'may i be your may', artist: '크러쉬', durationSec: 178 })).toBeNull();
    expect(matches(song(title, '크러쉬'), title, '크러쉬')).toBe(true);
    // Quoted titles, and an artist named without its alias, never needed the length.
    expect(matches(song('Love wins all', '아이유'), "IU (아이유) 'Love wins all' MV", '아이유')).toBe(true);
    expect(matches(row, title, 'Crush, 크러쉬')).toBe(true);
    expect(matches(song('Nxde', '(여자)아이들', '2:58'), '(여자)아이들 - Nxde (Official Video)', '(여자)아이들', 200)).toBe(true);
  });
});

describe('TrackMatcher', () => {
  it('matches the same recording across differing catalogue titles', () => {
    expect(matches(song('Bohemian Rhapsody (Remastered 2011)', 'Queen'), 'Bohemian Rhapsody', 'Queen')).toBe(true);
    expect(matches(song('Sunflower', 'Post Malone, Swae Lee'), 'Sunflower (feat. Swae Lee)', 'Post Malone')).toBe(true);
    expect(matches(song("Don't Stop Me Now", 'QUEEN'), 'Dont Stop Me Now', 'Queen')).toBe(true);
  });

  it('matches CJK titles across punctuation and spacing differences', () => {
    expect(matches(song('夜に駆ける', 'YOASOBI', '4:20'), '夜 に 駆ける！', 'YOASOBI', 261)).toBe(true);
    expect(matches(song('좋은 날', 'IU'), '좋은날', 'IU')).toBe(true);
  });

  it('bans title substring matching across all lengths (Griffin strict rule)', () => {
    // GRIFFIN: substring matching is intentionally banned (969924f3) so "Some" never matches "Someday".
    expect(matches(song('愛情', 'Artist'), '愛', 'Artist')).toBe(false);
    expect(matches(song('봄날', 'Artist'), '봄', 'Artist')).toBe(false);
    expect(matches(song('Someday (feat. Ha Hyun Sang)', 'BOL4', '3:02'), 'Some', 'BOL4', 181)).toBe(false);
  });

  it('matches a film credit against a bare catalogue listing', () => {
    expect(
      matches(song('Paniyon Sa', 'Atif Aslam, Tulsi Kumar', '4:07'), 'Paniyon Sa (From "Satyameva Jayate")', 'Atif Aslam', 247),
    ).toBe(true);
    expect(matches(song('Paniyon Sa (From "Satyameva Jayate")', 'Atif Aslam'), 'Paniyon Sa', 'Atif Aslam, Tulsi Kumar')).toBe(true);
  });

  it('strips upload labelling from either side', () => {
    expect(matches(song('Tum Hi Ho', 'Arijit Singh'), 'Tum Hi Ho Full Song', 'Arijit Singh')).toBe(true);
    expect(matches(song('Kesariya', 'Arijit Singh'), 'Kesariya - Brahmastra | Official Video', 'Arijit Singh')).toBe(true);
    expect(matches(song('Believer', 'Imagine Dragons'), 'Imagine Dragons - Believer', 'Imagine Dragons')).toBe(true);
  });

  it('refuses a different song by the same artist, and a cover by another', () => {
    expect(matches(song('The Show Must Go On', 'Queen'), 'Bohemian Rhapsody', 'Queen')).toBe(false);
    expect(matches(song('Hurt', 'Johnny Cash'), 'Hurt', 'Nine Inch Nails')).toBe(false);
  });

  it('accepts a shared artist when catalogues credit differently', () => {
    expect(matches(song('Numb / Encore', 'Jay-Z & Linkin Park'), 'Numb / Encore', 'Linkin Park')).toBe(true);
  });

  it('accepts a composer credit against a singer credit only on exact album and <=1s runtime (Griffin strict waiver)', () => {
    // GRIFFIN: updated from upstream (969924f3) — artist credit waiver strictly requires >=2 Latin words,
    // matching album, and CREDIT_OVERRIDE_SEC = 1. Without a matching album, different artists are rejected.
    expect(
      best([song('Jhak Maar Ke', 'Neeraj Shridhar', '3:53', 'Desi Boyz')], {
        title: 'Jhak Maar Ke',
        artist: 'Pritam',
        durationSec: 233,
        album: 'Desi Boyz',
      }),
    ).not.toBeNull();
    expect(matches(song('Jhak Maar Ke', 'Neeraj Shridhar', '3:53'), 'Jhak Maar Ke', 'Pritam', 233)).toBe(false);
    expect(matches(song('Jhak Maar Ke', 'Leo Lz Mix', '4:01', 'Desi Boyz'), 'Jhak Maar Ke', 'Pritam', 233)).toBe(false);
    expect(matches(song('Jhak Maar Ke', 'Neeraj Shridhar', undefined, 'Desi Boyz'), 'Jhak Maar Ke', 'Pritam')).toBe(false);
    expect(matches(song('Jhak Maar Ke', 'Neeraj Shridhar', '3:53', 'Desi Boyz'), 'Jhak Maar Ke', 'Pritam', null)).toBe(false);
  });

  it('prefers a credited match over a runtime-vouched one', () => {
    const vouched = song('Jhak Maar Ke', 'Some Uploader', '3:53', 'Desi Boyz');
    const credited = song('Jhak Maar Ke', 'Neeraj Shridhar', '3:53', 'Desi Boyz');
    expect(
      best([vouched, credited], {
        title: 'Jhak Maar Ke',
        artist: 'Pritam, Neeraj Shridhar',
        durationSec: 233,
        album: 'Desi Boyz',
      }),
    ).toBe(credited);
  });

  it('refuses an artist whose name merely contains the one asked for', () => {
    expect(matches(song('No One Knows', 'Queens of the Stone Age'), 'No One Knows', 'Queen')).toBe(false);
  });

  it('refuses a different take of the same song', () => {
    expect(matches(song('Shape of You (Acoustic)', 'Ed Sheeran'), 'Shape of You', 'Ed Sheeran')).toBe(false);
    expect(matches(song('Shape of You', 'Ed Sheeran'), 'Shape of You (Acoustic)', 'Ed Sheeran')).toBe(false);
    expect(matches(song('Creep (Live)', 'Radiohead'), 'Creep', 'Radiohead')).toBe(false);
    expect(matches(song('Faded', 'Alan Walker'), 'Faded (Slowed + Reverb)', 'Alan Walker')).toBe(false);
    expect(
      matches(
        song('Apna Bana Le - Arijit Singh Vocals Only', 'Arijit Singh, Sachin-Jigar'),
        'Apna Bana Le (From "Bhediya")',
        'Arijit Singh',
      ),
    ).toBe(false);
    expect(matches(song('Kesariya (Instrumental)', 'Arijit Singh'), 'Kesariya', 'Arijit Singh')).toBe(false);
    expect(matches(song('Creep (Live)', 'Radiohead'), 'Creep [Live]', 'Radiohead')).toBe(true);
  });

  it('treats an album or radio version as the plain track', () => {
    expect(matches(song('Africa', 'Toto'), 'Africa (Album Version)', 'Toto')).toBe(true);
    expect(matches(song('Clocks', 'Coldplay'), 'Clocks (Radio Edit)', 'Coldplay')).toBe(true);
  });

  it('refuses a candidate whose runtime is nowhere near', () => {
    expect(matches(song('Levitating', 'Dua Lipa', '1:00:12'), 'Levitating', 'Dua Lipa', 203)).toBe(false);
    expect(matches(song('Levitating', 'Dua Lipa', '3:25'), 'Levitating', 'Dua Lipa', 203)).toBe(true);
  });

  it('falls back to title alone when no artist is known', () => {
    expect(matches(song('Clair de Lune', 'Debussy'), 'Clair de Lune', '')).toBe(true);
    expect(matches(song('Reverie', 'Debussy'), 'Clair de Lune', '')).toBe(false);
  });

  it('picks the closest candidate rather than the first acceptable one', () => {
    const wrongLength = song('Paniyon Sa', 'Atif Aslam', '4:32');
    const right = song('Paniyon Sa', 'Atif Aslam, Tulsi Kumar', '4:06');
    expect(best([wrongLength, right], { title: 'Paniyon Sa', artist: 'Atif Aslam', durationSec: 247 })).toBe(right);
  });

  it('uses the album to separate duplicate recordings', () => {
    const wanted = song('Brown Rang', 'Yo Yo Honey Singh', '2:59', 'International Villager');
    const closer = song('Brown Rang', 'Yo Yo Honey Singh', '2:54', 'Chaar Ikke');
    expect(
      best([closer, wanted], { title: 'Brown Rang', artist: 'Yo Yo Honey Singh', durationSec: 175, album: 'International Villager' }),
    ).toBe(wanted);
    expect(hasConflictingAlbums([closer, wanted], { title: 'Brown Rang', artist: 'Yo Yo Honey Singh', durationSec: 175 })).toBe(true);
  });

  it('resolves a collision only by a unique fullest credit', () => {
    const target = { title: 'Ek Dil Ek Jaan', artist: 'Shivam Pathak', durationSec: 220 };
    const full = song('Ek Dil Ek Jaan', 'Shivam Pathak, Shashwat Singh', '3:40', 'Padmaavat');
    const short = song('Ek Dil Ek Jaan', 'Shivam Pathak', '3:41', 'Romance');
    expect(uniquelyMostCreditedCloseMatch([short, full], target)).toBe(full);
  });

  it('transliterates kana and asks in the other script', () => {
    expect(romajiOf('コイコガレ')).toBe('koikogare');
    expect(romajiOf('しゃしん')).toBe('shashin');
    expect(romajiOf('がっこう')).toBe('gakkou');
    expect(queries({ title: 'コイコガレ', artist: 'milet' })).toEqual(['コイコガレ milet', 'コイコガレ', 'koikogare']);
    expect(queries({ title: 'Paniyon Sa (From "Satyameva Jayate")', artist: 'Atif Aslam, Tulsi Kumar' })).toEqual([
      'paniyon sa atif aslam',
      'paniyon sa',
    ]);
  });

  it('matches a bracketed CJK translation against its Latin filing', () => {
    expect(matches(song('Love', 'Singer', '2:53'), '愛(Love)', 'Singer', 174)).toBe(true);
    expect(matches(song('Love (愛)', 'Singer', '2:53'), '愛', 'Singer', 174)).toBe(true);
    // Same-script packaging must not rescue a different title.
    expect(matches(song('Film Name', 'Some Artist', '4:07'), 'Song Name (From "Film Name")', 'Singer', 247)).toBe(false);
    // One word of a longer aside is not the whole title.
    expect(matches(song('Night', 'Singer', '4:20'), '夜に駆ける (Racing Into The Night)', 'Singer', 260)).toBe(false);
  });
});

describe("GRIFFIN: one singer's version of a song (TrackMatcherAccentsTest)", () => {
  const named = (label: string) => parseTitle(`노래 ${label}`);

  it.each([
    '(Vocal. 이스마엘)', '(Vocal by 이스마엘)', '(Vocals by 이스마엘)', '(Vo: 이스마엘)', '(보컬: 이스마엘)', '(ボーカル 이스마엘)',
    '(CV.이스마엘)', '(성우 이스마엘)', '(声優：이스마엘)', '(이스마엘 버전)', '(이스마엘 バージョン)', '(이스마엘 Vocal Ver.)',
    '(Main Vocal. 이스마엘)', '(Vocals. 이스마엘)', '(Vocals: 이스마엘)', '(Vocal. by 이스마엘)', '(Vocal. 이스마엘 feat. 단테)', '[Vocal. 이스마엘', '- Vo. 이스마엘', '| 이스마엘 ver.',
  ])('reads the singer out of %s', (label) => {
    expect(named(label)).toMatchObject({ core: '노래', voices: new Set(['이스마엘']), versions: new Set() });
  });

  it.each([
    '(Vocal. A, B)', '(A & B ver.)', '(CV. A/B)', '(Vocal. B×A)', '(Vo. A、B)', '(A + B Version)', '(Vocal. A·B)',
    '(A ver. / B ver.)', '(A ver. B ver.)', '(A Vocal Ver. / B Vocal Ver.)', '(CV. A ver. / CV. B ver.)', '(A バージョン、B バージョン)',
    '(Vo. A / Vo. B)', '(CV. A / CV. B)', '(보컬: A, 보컬: B)', '(성우 A / 성우 B)', '(Vocal by A / Vocal by B)', '(Vocals. A / Vocals. B)',
  ])('reads both singers out of %s', (label) => expect([...(named(label).voices ?? [])].sort()).toEqual(['a', 'b']));

  it.each([
    ['(성우 ver.)', ['성우']], ['(보컬 버전)', ['보컬']],
    ['(Vocal. Vo Ha Tram)', ['vo ha tram']], ['(Vocal. Vo Ha Tram, Byron)', ['vo ha tram', 'byron']],
  ])('drops a label only where a name follows it, and never a part of a name: %s', (label, names) => {
    expect(named(label)).toMatchObject({ core: '노래', voices: new Set(names), versions: new Set() });
  });

  it.each([
    ['(Vocal)', 'vocal'], ['(Vocals Only)', 'vocals'], ['(Vocal Only)', 'vocal'], ['(New Version)', 'version'], ['(Live ver.)', 'live'],
    ['(이스마엘 Live ver.)', 'live'], ['(English Ver.)', 'englishver'], ['(2024 Mix)', 'mix'], ['(Off Vocal)', 'instrumental'],
    ['(Piano ver.)', 'piano'], ['(2024 Ver.)'], ['(Official MV Ver.)'], ['(Radio Edit)'], ['(보컬로이드 이스마엘)'], ['(Vol. 2)'],
    ['(feat. 이스마엘)'], ['(Remastered 2024)'], ['(이스마엘버전)'], ['(CV이스마엘)'],
  ])('takes no singer from %s', (label, version?: string) => {
    expect(named(label)).toMatchObject({ core: '노래', voices: new Set(), versions: new Set(version ? [version] : []) });
  });

  it('does not make a title of a named version on its own', () => {
    expect(parseTitle('(이스마엘 ver.)').core).toBe('');
  });

  it.each<[string, string | null, string, string | null, boolean]>([
    ['노래', '노래 (Vocal. 이스마엘)', '노래', '노래 (Vocal. 히스클리프)', false],
    ['노래', '노래 (Vocal. 이스마엘)', '노래', '노래 (이스마엘 ver.)', true],
    ['노래', null, '노래', '노래 (Vocal. 히스클리프)', true],
    ['노래 (Vocal. 이스마엘)', null, '노래 (Vocal. 이스마엘)', '노래 (Vocal. 히스클리프)', true],
    ['노래 (Vocal. 이스마엘)', null, '노래 (Vocal. Ishmael)', null, false],
  ])('asks a release for the singer only where the titles do not say: %s [%s] / %s [%s]', (title, album, got, from, fits) => {
    expect(score(song(got, 'A', undefined, from), { title, artist: 'A', album }) !== null).toBe(fits);
  });

  it('searches by name first, and in the other script without it', () => {
    expect(queries({ title: '노래 (Vocal. 이스마엘)' })).toEqual(['노래 이스마엘', '노래']);
    expect(queries({ title: 'コイコガレ (Vocal. 이스마엘)', artist: 'milet' })).toEqual([
      'コイコガレ 이스마엘 milet', 'コイコガレ milet', 'koikogare',
    ]);
  });

  it('never lets a better quality bring the other version', () => {
    const right = { ...song('노래 (Vocal. 이스마엘)', 'A', '3:27'), bits: 16 };
    const wrong = { ...song('노래 (Vocal. 히스클리프)', 'A', '3:27'), bits: 24 };
    expect(preferredRows(rankedForSource([wrong, right], right), (row) => row.bits).map((m) => m.candidate)).toEqual([right]);
  });
});

describe('Latin accents (TrackMatcherAccentsTest)', () => {
  it('matches a Turkish title to its unaccented upload, both ways', () => {
    expect(matches(song('Simarik', 'Tarkan'), 'Şımarık', 'Tarkan')).toBe(true);
    expect(matches(song('Şımarık', 'Tarkan'), 'Simarik', 'Tarkan')).toBe(true);
  });

  it('matches an accented artist to its unaccented spelling', () => {
    expect(matches(song('Nilüfer', 'Muslum Gurses'), 'Nilüfer', 'Müslüm Gürses')).toBe(true);
  });

  it('still refuses a different title', () => {
    expect(matches(song('Kuzu Kuzu', 'Tarkan'), 'Şımarık', 'Tarkan')).toBe(false);
  });

  it('keeps the marks of other scripts', () => {
    expect(foldLatin('दिल')).not.toBe(foldLatin('दल'));
  });
});

// The same cases as the end of Android's TrackMatcherAccentsTest.
describe('names in every script (TrackMatcherAccentsTest)', () => {
  const same = (a: string, b: string) => matches(song(b, 'A'), a, 'A') && matches(song(a, 'A'), b, 'A');
  const tierOf = (artist: string, wanted: string) =>
    rankedScored([song('Song', artist)], { title: 'Song', artist: wanted })[0]?.identityTier;

  it('takes upload labels off a CJK title, and leaves the words that can be its own', () => {
    for (const label of ['Official Audio', 'Official Video', 'Lyrics', 'Lyric Video', 'Lyrical', 'HD', 'HQ', '4K', 'MP3']) {
      expect(same('밤', `밤 ${label}`), label).toBe(true);
      expect(same('夜', `夜 ${label}`), label).toBe(true);
    }
    for (const word of ['Song', 'Songs', 'Full', 'OST', 'Soundtrack']) {
      expect(same('아기상어', `아기상어 ${word}`), word).toBe(false);
      expect(parseTitle(`아기상어 ${word}`).core).toBe(`아기상어${word.toLowerCase()}`);
    }
    // In a Latin title they are still labels, and the last word always stays.
    expect(same('Love', 'Love Song')).toBe(true);
    expect(parseTitle('Audio').core).toBe('audio');
  });

  it('reads a take printed without brackets after a CJK title', () => {
    for (const [bare, bracketed] of [['밤 Remix', '밤 (Remix)'], ['밤 인스트', '밤 (Instrumental)'], ['밤 노래방', '밤 (Karaoke)']] as const) {
      expect(same(bare, bracketed), bare).toBe(true);
      expect(same(bare, '밤'), bare).toBe(false);
    }
    expect(same('눈 Remix Audio', '눈 (Remix)')).toBe(true);
    expect(searchableTitle('밤 Remix')).toBe('밤 remix');
  });

  it('keeps the long vowel mark, unless one side spells it another way', () => {
    expect(same('カード', 'カド')).toBe(false);
    expect(same('コンピューター', 'コンピュータ')).toBe(false);
    expect(same('ハハ', 'パパ')).toBe(false);
    for (const [a, b] of [
      ['カード', 'かーど'], ['ラーメン', 'ラ~メン'], ['ラーメン', 'ラ〜メン'], ['スーパー', 'ス-パ-'], ['コーヒー', 'Koohii'],
      ['コーヒー', 'Kohi'], ['コイコガレ', 'Koi Kogare'], ['真夜中のドア〜stay with me', '真夜中のドア stay with me'],
    ] as const) {
      expect(same(a, b), `${a} / ${b}`).toBe(true);
    }
  });

  it('reads the two obsolete kana alike in either syllabary', () => {
    expect(romajiOf('ヰヱ')).toBe(romajiOf('ゐゑ'));
    expect(same('ヰスキー', 'ゐすきー')).toBe(true);
  });

  it('matches a one-character artist only to itself, an alias or its romanisation', () => {
    for (const [a, b] of [
      ['X', 'X'], ['V', 'V (BTS)'], ['뷔', '뷔 (V)'], ['비', '비 (정지훈)'], ['비', '비 RAIN'], ['嵐', '嵐 ARASHI'], ['林', '林'],
      ['Lil Nas X', 'Lil Nas X & Jack Harlow'], ['A. R. Rahman', 'AR Rahman'],
    ] as const) {
      expect(sharesArtist(a, b), `${a} / ${b}`).toBe(true);
      expect(sharesArtist(b, a), `${b} / ${a}`).toBe(true);
    }
    for (const [a, b] of [
      ['X', 'Malcolm X'], ['X', 'Guest'], ['비', '비 정지훈'], ['비', '비비'], ['林', '林 俊杰'], ['林', '林俊杰'], ['A', 'A B'], ['A. R. Rahman', 'A'],
    ] as const) {
      expect(sharesArtist(a, b), `${a} / ${b}`).toBe(false);
      expect(sharesArtist(b, a), `${b} / ${a}`).toBe(false);
    }
  });

  it('splits a credit at an x between names, and never at one that ends a name', () => {
    expect(artistNames('소유X정기고')).toEqual([['소유'], ['정기고']]);
    expect(artistNames('뷔 x 아이유')).toEqual([['뷔'], ['아이유']]);
    expect(artistNames('X x Y')).toEqual([['x'], ['y']]);
    expect(artistNames('아이유feat.슈가')).toEqual([['아이유'], ['슈가']]);
    expect(artistNames('몬스타X')).toEqual([['몬스타x']]);
    expect(primaryArtist('Lil Nas X')).toBe('lil nas x');
    expect(primaryArtist(' X & Y')).toBe('x');
    expect(tierOf(' X & Y', 'Y')).toBe('EXTRA_ARTIST');
  });

  it('counts a rare kanji as one letter', () => {
    expect(sharesArtist('𠮷 太郎', '𠮷')).toBe(false);
    expect(sharesArtist('𠮷野 家', '𠮷野家')).toBe(false);
    expect(parseTitle('Song (𠮷𠮷)').context.size).toBe(0);
    // Nor is it Latin: the same album and runtime do not make up for the credit.
    const row = song('Stay With Me', '𠮷𠮷', '3:20', 'A');
    expect(score(row, { title: 'Stay With Me', artist: 'IU', durationSec: 200, album: 'A' })).toBeNull();
  });

  it('ignores the marks a spelling can leave out, and no others', () => {
    for (const [a, b] of [
      ['שָׁלוֹם', 'שלום'], ['Mø', 'Mo'], ['Sơn', 'Son'], ['Ǽther', 'Æther'], ['ΟΔΟΣ', 'Οδός'], ['1️⃣', '1'], ['밤 Café', '밤 Cafe'], ['밤+낮', '밤낮'],
    ] as const) {
      expect(same(a, b), `${a} / ${b}`).toBe(true);
    }
    for (const [a, b] of [['かき', 'がき'], ['ёлка', 'елка'], ['दिल', 'दल']] as const) {
      expect(same(a, b), `${a} / ${b}`).toBe(false);
    }
    expect(sharesArtist('محمّد عبده', 'محمد عبده')).toBe(true);
    expect(sharesArtist('D´Angelo', "D'Angelo")).toBe(true);
    // The engines disagree on which capital sigma ends a word.
    expect(foldLatin('ας’β')).toBe(foldLatin('ασ’β'));
  });
});
