// @vitest-environment happy-dom
// Upstream BitChord #2727, with the names a Korean or Japanese song is filed under kept.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { genius } from '@/lyrics/providers';

const net = vi.hoisted(() => ({ hits: [] as { title: string; artist_names: string; path: string; url: string }[] }));
vi.mock('@/lyrics/http', async (original) => ({
  ...(await original<typeof import('@/lyrics/http')>()),
  lyricsGet: async (url: string) =>
    url.startsWith('https://genius.com/api/search/multi')
      ? JSON.stringify({ response: { sections: [{ type: 'song', hits: net.hits.map((result) => ({ result })) }] } })
      : `<div data-lyrics-container="true">${url}</div>`,
}));

type Song = readonly [title: string, artist: string];
/** Which of [hits] the words were taken from, as "title / artist". */
const taken = (song: Song, ...hits: Song[]) => takenKnowing(null, song, ...hits);
/** The same, with what the artist is called in English. */
async function takenKnowing(english: string | null, [title, artist]: Song, ...hits: Song[]): Promise<string | null> {
  net.hits = hits.map(([t, a]) => ({ title: t, artist_names: a, path: '/page', url: `${t} / ${a}` }));
  const found = await genius({ videoId: 'v', title, artist, durationMs: 200_000, album: null, isrc: null }, async () => english);
  return found?.lines[0]?.text ?? null;
}
const nameOf = ([title, artist]: Song) => `${title} / ${artist}`;
beforeEach(() => {
  net.hits = [];
});

describe('Genius takes the words of this song alone (#2727)', () => {
  it.each<[string, Song, Song]>([
    ['the same title by another artist', ['Rainfall', 'Robbins Island Music Group'], ['Rainfall', 'Stormzy (Ft. Tiana Major9)']],
    ['the same title by another Korean artist', ['안녕', '폴킴'], ['안녕', '조이']],
    ['the same title by another artist, where one name is also given in Latin letters', ['Hello', '아이유 (IU)'], ['Hello', 'Adele']],
    ['a short name inside a longer one', ['Hello', 'IU'], ['Hello', 'Stadium X']],
    ['another song by the same artist', ['Hello', 'Adele'], ['Skyfall', 'Adele']],
    ['another song by the same artist with the same version named', ['Hello (Korean Ver.)', 'TWICE'], ['Likey (Korean Ver.)', 'TWICE']],
    ['another song whose title only begins alike', ['봄', '아이유'], ['봄날', '아이유']],
    ['a longer title in another script', ['Lemon', '米津玄師'], ['Lemon Tree', 'Fools Garden']],
    // What Genius really answers 米津玄師's song with.
    ['a Latin title where no name can be compared', ['Lemon', '米津玄師'], ['Lemon', 'N.E.R.D. & Rihanna']],
    ['the same the other way round', ['Lemon', 'Kenshi Yonezu'], ['Lemon', '米津玄師']],
    ['a short title where no name can be compared', ['안녕', '폴킴'], ['안녕', 'Joy']],
    ['a one-letter title where no name can be compared', ['花', '藤井風'], ['花', 'Orange Range']],
    ['a hit without a title', ['Hello', 'Adele'], ['', 'Adele']],
    ['a hit without an artist', ['Hello', 'Adele'], ['Hello', '']],
    ['a romanised page', ['밤편지', '아이유'], ['IU - 밤편지 (Through the Night) (Romanized)', 'Genius Romanizations']],
  ])('refuses %s', async (_name, song, hit) => {
    expect(await taken(song, hit)).toBeNull();
  });

  it.each<[string, Song, Song]>([
    ['IU for 아이유 by a title in its own script', ['밤편지', '아이유'], ['밤편지', 'IU']],
    ['a page naming a guest in the other script', ['밤편지', '아이유'], ['밤편지', 'IU (Ft. 지드래곤)']],
    ['a longer title in kanji', ['打上花火', '米津玄師'], ['打上花火', 'DAOKO']],
    ['IU for 아이유', ['밤편지', 'IU'], ['밤편지', '아이유']],
    ['a page that gives both names', ['밤편지', '아이유'], ['밤편지 (Through the Night)', 'IU (아이유)']],
    ['a Latin name both sides give', ['Celebrity', '이지은 (IU)'], ['Celebrity', 'IU (아이유)']],
    ['a page with the Japanese and the English name', ['Lemon', 'Kenshi Yonezu'], ['Lemon', '米津玄師 (Kenshi Yonezu)']],
    ['a guest only the page names', ['Umbrella', 'Rihanna'], ['Umbrella', 'Rihanna (Ft. JAY-Z)']],
    ['a guest only the song names', ['Umbrella (feat. JAY-Z)', 'Rihanna & JAY-Z'], ['Umbrella', 'Rihanna']],
    ['accents and joining words', ['Perfect Duet', 'Ed Sheeran, Beyoncé'], ['Perfect Duet', 'Ed Sheeran & Beyonce']],
    ['another apostrophe', ["Don't Stop Me Now", 'Queen'], ['Don’t Stop Me Now', 'Queen']],
    ['the title in both languages', ['꽃', '지수'], ['꽃 (FLOWER)', '지수 (JISOO)']],
    ['a video named "Artist - Title" on another channel', ['Doja Cat - Woman', 'Some Channel'], ['Woman', 'Doja Cat']],
    ['a VEVO channel', ['Hello', 'EdSheeranVEVO'], ['Hello', 'Ed Sheeran']],
    ['a title of symbols alone', ['?', 'XXXTENTACION'], ['?', 'XXXTENTACION']],
  ])('takes %s', async (_name, song, hit) => {
    expect(await taken(song, hit)).toBe(nameOf(hit));
  });

  it.each<[string, string, Song, Song]>([
    ['IU', 'IU', ['Blueming', '아이유'], ['Blueming', 'IU']],
    ['a guest on the page', 'IU', ['Palette', '아이유'], ['Palette', 'IU (Ft. 지드래곤)']],
    ['Kenshi Yonezu', 'Kenshi Yonezu', ['Lemon', '米津玄師'], ['Lemon', 'Kenshi Yonezu']],
    ['YOASOBI', 'YOASOBI', ['Idol', 'ヨアソビ'], ['Idol', 'YOASOBI']],
  ])('knows the artist by the English name: %s', async (_name, english, song, hit) => {
    expect(await takenKnowing(english, song, hit)).toBe(nameOf(hit));
  });

  it.each<[string, string, Song, Song]>([
    ['a Latin title', 'Kenshi Yonezu', ['Lemon', '米津玄師'], ['Lemon', 'N.E.R.D. & Rihanna']],
    ['a Korean title', 'IU', ['좋은 날', '아이유'], ['좋은 날', 'Park Hyo Shin']],
    ['an English name that is the same one again', '아이유', ['Hello', '아이유'], ['Hello', 'Adele']],
  ])('tells another artist apart by the English name: %s', async (_name, english, song, hit) => {
    expect(await takenKnowing(english, song, hit)).toBeNull();
  });

  it('passes over the other artist for the page after it', async () => {
    const own: Song = ['Lemon', 'Kenshi Yonezu'];
    expect(await takenKnowing('Kenshi Yonezu', ['Lemon', '米津玄師'], ['Lemon', 'N.E.R.D. & Rihanna'], own)).toBe(nameOf(own));
  });

  it('asks for the English name only when the artist has no Latin letter', async () => {
    const ask = vi.fn(async () => 'IU');
    const query = { videoId: 'v', title: 'Palette', durationMs: 200_000, album: null, isrc: null };
    await genius({ ...query, artist: '아이유 (IU)' }, ask);
    await genius({ ...query, artist: 'IU' }, ask);
    expect(ask).not.toHaveBeenCalled();
    await genius({ ...query, artist: '아이유' }, ask);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('prefers the artist it can recognise to a name it cannot compare', async () => {
    const own: Song = ['밤편지 (Through the Night)', 'IU (아이유)'];
    expect(await taken(['밤편지', '아이유'], ['밤편지', 'Somebody Else'], own)).toBe(nameOf(own));
  });

  it('goes by the title when the artist is not known', async () => {
    expect(await taken(['Hello', ''], ['Skyfall', 'Adele'], ['Hello', 'Adele'])).toBe('Hello / Adele');
  });
});
