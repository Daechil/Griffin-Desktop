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
async function taken([title, artist]: Song, ...hits: Song[]): Promise<string | null> {
  net.hits = hits.map(([t, a]) => ({ title: t, artist_names: a, path: '/page', url: `${t} / ${a}` }));
  const found = await genius({ videoId: 'v', title, artist, durationMs: 200_000, album: null, isrc: null });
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
    ['a hit without a title', ['Hello', 'Adele'], ['', 'Adele']],
    ['a hit without an artist', ['Hello', 'Adele'], ['Hello', '']],
    ['a romanised page', ['밤편지', '아이유'], ['IU - 밤편지 (Through the Night) (Romanized)', 'Genius Romanizations']],
  ])('refuses %s', async (_name, song, hit) => {
    expect(await taken(song, hit)).toBeNull();
  });

  it.each<[string, Song, Song]>([
    ['아이유 for IU', ['Blueming', '아이유'], ['Blueming', 'IU']],
    ['IU for 아이유', ['밤편지', 'IU'], ['밤편지', '아이유']],
    ['a page that gives both names', ['밤편지', '아이유'], ['밤편지 (Through the Night)', 'IU (아이유)']],
    ['a Latin name both sides give', ['Celebrity', '이지은 (IU)'], ['Celebrity', 'IU (아이유)']],
    ['a Japanese name for an English one', ['Lemon', '米津玄師'], ['Lemon', 'Kenshi Yonezu']],
    ['an English name for a Japanese one', ['Lemon', 'Kenshi Yonezu'], ['Lemon', '米津玄師']],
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

  it('prefers the artist it can recognise to a name it cannot compare', async () => {
    const own: Song = ['밤편지 (Through the Night)', 'IU (아이유)'];
    expect(await taken(['밤편지', '아이유'], ['밤편지', 'Somebody Else'], own)).toBe(nameOf(own));
  });

  it('goes by the title when the artist is not known', async () => {
    expect(await taken(['Hello', ''], ['Skyfall', 'Adele'], ['Hello', 'Adele'])).toBe('Hello / Adele');
  });
});
