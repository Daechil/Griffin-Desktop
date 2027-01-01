// @vitest-environment happy-dom
// GRIFFIN: how a playlist's songs are looked up: three outcomes, two at a time, paced, stopped by a refusal, resumable.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { SpotifyTrack } from '@bitchord/shared/bridge';
import { useSpotifyRows, type SpotifyRows } from './queries';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/extension/useSpotifyAuth', () => ({
  useSpotifySignedIn: () => true,
  useSpotifyAuth: () => ({ state: 'ready', auth: { signedIn: true, user: { name: 'me' } } }),
}));

/** Each playlist's pages of song ids; a page is held back until [nextPage]. */
const pages = new Map<string, string[][]>();
let nextPage: () => void = () => {};
vi.mock('@/extension/bridge', async (original) => ({
  ...(await original<typeof import('@/extension/bridge')>()),
  getBridge: () => ({
    call: async (_method: string, { playlistId, offset }: { playlistId: string; offset: number }) => {
      const all = pages.get(playlistId)!;
      const total = all.flat().length;
      let start = 0;
      const page = all.find((p) => (start += p.length) > offset)!;
      if (offset > 0) await new Promise<void>((resolve) => (nextPage = resolve));
      return { items: page.map(song), raw: page.length, total };
    },
  }),
}));

/** What YouTube Music answers a search with; anything not listed is found. */
type Answer = 'found' | 'empty' | 'other' | 'below' | Error;
const answers = new Map<string, Answer>();
const searches: { query: string; at: number; signal?: AbortSignal }[] = [];
let running = 0;
let mostRunning = 0;
/** How long a search takes. */
let takes = 100;
vi.mock('@/data/music/api', async (original) => ({
  ...(await original<typeof import('@/data/music/api')>()),
  searchSongs: async (query: string, signal?: AbortSignal) => {
    searches.push({ query, at: performance.now(), signal });
    mostRunning = Math.max(mostRunning, ++running);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, takes);
        signal?.addEventListener('abort', () => (clearTimeout(timer), reject(new DOMException('Aborted', 'AbortError'))));
      });
    } finally {
      running--;
    }
    const answer = answers.get(query) ?? 'found';
    if (answer instanceof Error) throw answer;
    const row = (videoId: string, title: string) => ({ videoId, title, artists: [], album: null, durationSec: null, explicit: null, thumbnail: null, index: null, plays: null });
    const other = row('yt-other', 'Gravity');
    if (answer === 'other') return [other];
    return answer === 'empty' ? [] : [...(answer === 'below' ? [other] : []), row(`yt-${query}`, query)];
  },
}));

const song = (id: string) => ({ id, title: id, artist: '', album: '', durationMs: 0, imageUrl: null }) as SpotifyTrack;
const refused = (status: number) => new Error(`Request to https://music.youtube.com/youtubei/v1/search failed with status code ${status}`);

beforeAll(() => void vi.useFakeTimers());
afterAll(() => void vi.useRealTimers());
beforeEach(async () => {
  await vi.advanceTimersByTimeAsync(10_000);
  answers.clear();
  searches.length = mostRunning = 0;
  takes = 100;
});

const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

async function open(id: string) {
  let state!: SpotifyRows & { retry: () => void };
  const Rows = () => {
    state = useSpotifyRows(id);
    return null;
  };
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Rows />));
  return {
    rows: () => state.rows.map((r) => r.unavailable ?? r.videoId),
    state: () => state,
    resume: () => act(async () => state.retry()),
    close: () => act(async () => root.unmount()),
  };
}
const queries = () => searches.map((s) => s.query);

it.each([
  ['403', refused(403)],
  ['429', refused(429)],
  ['the abortable search’s 403', new Error('YouTube Music search failed: 403')],
  ['a dropped connection', new TypeError('Failed to fetch')],
])('takes a search that failed (%s) for unsettled, and only an answered one for missing', async (name, error) => {
  const id = `fail-${name}`;
  pages.set(id, [[`${id}-none`, `${id}-bad`]]);
  answers.set(`${id}-none`, 'empty').set(`${id}-bad`, error);
  const page = await open(id);
  await wait(5_000);
  expect(page.rows()).toEqual(['missing', 'unsettled']);
  expect(page.state().matching).toBe(0);
  await page.close();
});

it('takes a search that brought back only another song for missing, and finds the song below one', async () => {
  pages.set('others', [['Now or Never', 'Rockstar']]);
  answers.set('Now or Never', 'other').set('Rockstar', 'below');
  const page = await open('others');
  await wait(5_000);
  expect(page.rows()).toEqual(['missing', 'yt-Rockstar']);
  await page.close();
});

it.each([403, 429])('fires no search after a %i, and a resume looks up only what is unsettled, in place', async (status) => {
  const [a, none, bad, c, d] = ['a', 'none', 'bad', 'c', 'd'].map((s) => `${s}-${status}`) as [string, string, string, string, string];
  pages.set(`stop-${status}`, [[a, none, bad, c, bad, d, a]]);
  answers.set(none, 'empty').set(bad, refused(status));
  const page = await open(`stop-${status}`);
  await wait(60_000);
  expect(queries()).toEqual([a, none, bad]);
  expect(page.rows()).toEqual([`yt-${a}`, 'missing', 'unsettled', 'unsettled', 'unsettled', 'unsettled', `yt-${a}`]);

  // Still refused: one search finds that out.
  searches.length = 0;
  await page.resume();
  await wait(60_000);
  expect(queries()).toEqual([bad]);
  expect(page.rows()).toEqual([`yt-${a}`, 'missing', 'unsettled', 'unsettled', 'unsettled', 'unsettled', `yt-${a}`]);

  searches.length = 0;
  answers.delete(bad);
  await page.resume();
  expect(page.state().matching).toBe(4);
  await wait(60_000);
  expect(queries()).toEqual([bad, c, d]);
  expect(page.rows()).toEqual([`yt-${a}`, 'missing', `yt-${bad}`, `yt-${c}`, `yt-${bad}`, `yt-${d}`, `yt-${a}`]);
  expect(page.state().status).toBe('ready');
  await page.close();
});

it('keeps the answer of the search that was out when another was refused', async () => {
  pages.set('landing', [['l-bad', 'l-slow', 'l-next']]);
  answers.set('l-bad', refused(403));
  takes = 700;
  const page = await open('landing');
  await wait(750);
  expect(page.rows()).toEqual(['unsettled', 'matching', 'unsettled']);
  await wait(60_000);
  expect(page.rows()).toEqual(['unsettled', 'yt-l-slow', 'unsettled']);
  expect(queries()).toEqual(['l-bad', 'l-slow']);
  await page.close();
});

it('goes on past a connection error, which says nothing about the next search', async () => {
  pages.set('dropped', [['d-bad', 'd-next']]);
  answers.set('d-bad', new TypeError('Failed to fetch'));
  const page = await open('dropped');
  await wait(5_000);
  expect(page.rows()).toEqual(['unsettled', 'yt-d-next']);
  await page.close();
});

it('adds the songs of a page read after a refusal as unsettled, without a search', async () => {
  pages.set('paged', [['p-bad', 'p-b'], ['p-c']]);
  answers.set('p-bad', refused(429));
  const page = await open('paged');
  await wait(5_000);
  expect(page.state().status).toBe('loading');
  nextPage();
  await wait(5_000);
  expect(page.rows()).toEqual(['unsettled', 'unsettled', 'unsettled']);
  expect(queries()).toEqual(['p-bad']);
  await page.close();
});

it('runs two searches at most, each started 500 ms or more after the one before', async () => {
  const ids = Array.from({ length: 8 }, (_, i) => `pace-${i}`);
  pages.set('pace', [ids]);
  takes = 1_300;
  const page = await open('pace');
  await wait(60_000);
  expect(page.rows()).toEqual(ids.map((id) => `yt-${id}`));
  expect(mostRunning).toBe(2);
  const gaps = searches.slice(1).map((s, i) => s.at - searches[i]!.at);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(500);

  // Songs found already are there at once in another playlist.
  searches.length = 0;
  await page.close();
  pages.set('pace again', [ids]);
  const again = await open('pace again');
  expect(again.rows()).toEqual(ids.map((id) => `yt-${id}`));
  expect(queries()).toEqual([]);
  await again.close();
});

it('stops when the page is left, and goes on from there when it is opened again', async () => {
  pages.set('left', [['x-1', 'x-2', 'x-3', 'x-4']]);
  takes = 700;
  let page = await open('left');
  await wait(750);
  expect(queries()).toEqual(['x-1', 'x-2']);
  await page.close();
  expect(searches[1]!.signal?.aborted).toBe(true);
  expect(running).toBe(0);
  await wait(60_000);
  expect(queries()).toEqual(['x-1', 'x-2']);

  searches.length = 0;
  page = await open('left');
  expect(page.rows()).toEqual(['yt-x-1', 'matching', 'matching', 'matching']);
  await wait(60_000);
  expect(queries()).toEqual(['x-2', 'x-3', 'x-4']);
  expect(page.rows()).toEqual(['yt-x-1', 'yt-x-2', 'yt-x-3', 'yt-x-4']);
  await page.close();
});
