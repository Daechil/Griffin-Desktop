// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { SpotifyTrack } from '@bitchord/shared/bridge';
import type { Track } from '@/data/music/types';
import { queryClient } from '@/lib/queryClient';
import { usePlayer } from '@/state/player';
import { deferred, type Deferred } from '@/testing/deferred';
import { TIP_IDS } from '@/griffin/guide/firstRun';
import { useGuide } from '@/griffin/guide/guideStore';
import { resetTipsForTests } from '@/griffin/guide/tips';
import PlaylistPage from './PlaylistPage';
import SpotifyPlaylistPage from './SpotifyPlaylistPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Spotify's track pages, each asked for by its offset and answered by the test. */
const asked: { offset: number; page: Deferred<unknown> }[] = [];
const call = (method: string, params: { offset: number }) => {
  if (method === 'spotify.playlist') return Promise.resolve({ name: '스포티파이 목록', imageUrl: null, owner: '', total: 2 });
  const page = deferred<unknown>();
  asked.push({ offset: params.offset, page });
  return page.promise;
};
vi.mock('@/extension/bridge', async (original) => ({ ...(await original<typeof import('@/extension/bridge')>()), getBridge: () => ({ call }) }));
vi.mock('@/extension/useExtension', async (original) => ({
  ...(await original<typeof import('@/extension/useExtension')>()),
  useExtension: () => ({ state: 'present', extension: { info: { capabilities: ['yt', 'spotify'] } } }),
}));
vi.mock('@/extension/useSpotifyAuth', () => ({
  useSpotifySignedIn: () => true,
  useSpotifyAuth: () => ({ state: 'ready', auth: { signedIn: true, user: { name: 'me' } } }),
}));
vi.mock('@/data/music/queries', async (original) => ({ ...(await original<typeof import('@/data/music/queries')>()), useSignedIn: () => true }));
/** Songs looked up on YouTube Music; "slow" is answered by the test, "lost" and "refused…" fail the first time, "empty" finds nothing then, "none" never does. */
const searched: string[] = [];
const slow = deferred<void>();
const createPlaylist = vi.hoisted(() => vi.fn(async (_title: string, _videoIds: string[], _description: string) => 'made'));
/** What YouTube lists of the playlist just made, one answer a read; the last one stays. */
const listings: Track[][] = [];
const fetchPlaylist = vi.hoisted(() => vi.fn(async (_id: string): Promise<unknown> => Promise.reject(new Error('offline'))));
vi.mock('@/data/music/api', async (original) => ({
  ...(await original<typeof import('@/data/music/api')>()),
  createPlaylist,
  fetchPlaylist,
  searchSongs: async (query: string) => {
    searched.push(query);
    if (query === 'slow') await slow.promise;
    if (query === 'lost' && searched.filter((q) => q === query).length === 1) throw new Error('offline');
    if (query.startsWith('refused') && searched.filter((q) => q === query).length === 1) throw new Error('Request failed with status code 403');
    if (query.startsWith('none')) return [];
    if (query === 'empty' && searched.filter((q) => q === query).length === 1) return [];
    return [{ videoId: `yt-${query}`, title: query, artists: [], album: null, durationSec: null, explicit: null, thumbnail: null, index: null, plays: null }];
  },
}));
vi.mock('@/components/music/TrackList', () => ({
  TrackList: ({ tracks, list }: { tracks: Track[]; list?: Track[] }) => <ol data-list={list?.map((t) => t.videoId).join()}>{tracks.map((t) => <li key={t.videoId}>{t.videoId}</li>)}</ol>,
}));
vi.mock('@/lib/artworkColor', () => ({ useArtworkColor: () => null }));

const song = (id: string): SpotifyTrack => ({ id, title: id, artist: '', album: '', durationMs: 0, imageUrl: null }) as SpotifyTrack;
/** GRIFFIN: lookups start 500 ms apart: long enough for the few a test has. */
const flush = async () => void (await vi.advanceTimersByTimeAsync(3_000));
beforeAll(() => void vi.useFakeTimers());
afterAll(() => void vi.useRealTimers());

async function open(id: string) {
  asked.length = searched.length = 0;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const menuItem = (text: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')].find((b) => b.textContent?.startsWith(text))!;
  const rows = () => [...host.querySelectorAll('li')].map((li) => li.textContent);

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[`/spotify/${id}`]}>
          <Routes>
            <Route path="/spotify/:id" element={<SpotifyPlaylistPage />} />
            <Route path="/playlist/:id" element={<PlaylistPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await flush();
  });
  const answer = (...ids: string[]) =>
    act(async () => {
      asked.at(-1)!.page.resolve({ items: ids.map(song), raw: ids.length, total: 3 });
      await flush();
    });
  const fail = () =>
    act(async () => {
      asked.at(-1)!.page.reject(new Error('offline'));
      await flush();
    });
  const retry = () =>
    act(async () => {
      [...host.querySelectorAll('button')].find((b) => b.textContent === '다시 시도')!.click();
      await flush();
    });
  const close = () => {
    act(() => root.unmount());
    host.remove();
  };
  /** A button by its text, in the page or a dialog over it. */
  const press = (text: string) =>
    act(async () => {
      [...document.body.querySelectorAll('button')].find((b) => b.textContent === text)!.click();
      await flush();
    });
  return { host, button, menuItem, rows, answer, fail, retry, press, close };
}

it('holds the menu and Import back until every page is in, and reads a list whose page failed again from the start', async () => {
  const { button, menuItem, rows, answer, fail, retry, close } = await open('s1');
  const locked = () => menuItem('모두 다운로드').disabled && menuItem('다음 곡 목록에 추가').disabled;
  await answer('one', 'slow');

  // One of the first page is matched; the second page is still on its way.
  expect(rows()).toEqual(['yt-one', 'spotify:slow']);
  expect(button('YouTube Music으로 가져오기 (매칭 중…)').disabled).toBe(true);
  await act(async () => button('스포티파이 목록 추가 옵션').click());
  expect(locked()).toBe(true);

  await fail();
  expect(rows()).toEqual(['yt-one', 'spotify:slow']);
  expect(locked()).toBe(true);
  expect(button('더 불러오지 못했어요.').disabled).toBe(true);

  // Meanwhile a song was put first: reading on from the failed page would skip it and repeat another.
  await retry();
  await answer('new', 'one');
  expect(rows()).toEqual(['yt-new', 'yt-one']);

  // A page with nothing in it, short of the total, doesn't make the list whole either.
  await answer();
  expect(locked()).toBe(true);
  await retry();
  await answer('new', 'one', 'slow');
  expect(asked.map((a) => a.offset)).toEqual([0, 2, 0, 2, 0]);

  // The answer still out since the first try lands on its own song, wherever that is now.
  expect(rows()).toEqual(['yt-new', 'yt-one', 'spotify:slow']);
  await act(async () => {
    slow.resolve();
    await flush();
  });
  expect(rows()).toEqual(['yt-new', 'yt-one', 'yt-slow']);
  expect(searched).toEqual(['one', 'slow', 'new']);
  expect(locked()).toBe(false);
  expect(button('YouTube Music으로 가져오기').disabled).toBe(false);
  close();
});

it.each(['lost', 'empty'])('looks a song it could not find (%s) up again on a retry, not with every page', async (song) => {
  const { rows, answer, fail, retry, close } = await open(`s2-${song}`);
  const other = `two-${song}`;
  await answer(song);
  await answer(other);
  expect(rows()).toEqual([`spotify:${song}`, `yt-${other}`]);
  expect(searched).toEqual([song, other]);
  await fail();
  await retry();
  await answer(song, other);
  expect(rows()).toEqual([`yt-${song}`, `yt-${other}`]);
  expect(searched).toEqual([song, other, song]);
  close();
});

it('tells a sorted row by its place in the playlist', async () => {
  const playTracks = vi.fn();
  const before = usePlayer.getState().playTracks;
  usePlayer.setState({ playTracks });
  const { button, menuItem, rows, answer, close } = await open('s5');
  await answer('b', 'c', 'a');
  await act(async () => button('재생목록 정렬').click());
  await act(async () => menuItem('제목순').click());
  expect(rows()).toEqual(['yt-a', 'yt-b', 'yt-c']);
  expect(document.querySelector('ol')!.dataset.list).toBe('yt-b,yt-c,yt-a');
  await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === '재생')!.click());
  expect(playTracks.mock.lastCall![3]).toEqual([2, 0, 1]);
  close();
  usePlayer.setState({ playTracks: before });
});

it('tells songs YouTube Music does not have from songs it could not check, and resumes only those', async () => {
  const { host, rows, answer, press, close } = await open('s6');
  await answer('none-6', 'refused-6', 'later-6');
  expect(host.textContent).toContain('1곡은 YouTube Music에 없어요');
  expect(host.textContent).toContain('2곡은 아직 확인하지 못했어요 · 이어서 찾기');
  await press('이어서 찾기');
  expect(searched).toEqual(['none-6', 'refused-6', 'refused-6', 'later-6']);
  expect(rows()).toEqual(['spotify:none-6', 'yt-refused-6', 'yt-later-6']);
  expect(host.textContent).toContain('1곡은 YouTube Music에 없어요');
  expect(host.textContent).not.toContain('아직 확인하지 못했어요');
  close();
});

it('says how many songs are left out before it makes the playlist', async () => {
  createPlaylist.mockClear();
  const { button, answer, press, close } = await open('s7');
  await answer('a-7', 'none-7', 'b-7');
  await act(async () => button('YouTube Music으로 가져오기').click());
  const dialog = document.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain('2곡으로 비공개 재생목록을 만들까요?');
  expect(dialog.textContent).toContain('1곡은 YouTube Music에 없어서 빠져요.');
  expect(dialog.textContent).not.toContain('이어서 찾기');
  await press('취소');
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(createPlaylist).not.toHaveBeenCalled();
  await act(async () => button('YouTube Music으로 가져오기').click());
  await press('재생목록 만들기');
  expect(createPlaylist.mock.calls.map((c) => c[1])).toEqual([['yt-a-7', 'yt-b-7']]);
  close();
});

it.each(['이어서 찾기', '찾은 곡만 저장'])('asks to keep looking first while songs are unchecked (%s)', async (choice) => {
  createPlaylist.mockClear();
  const n = choice === '이어서 찾기' ? 'resume' : 'save';
  const { button, answer, press, rows, close } = await open(`s8-${n}`);
  await answer(`a-${n}`, `refused-${n}`, `b-${n}`);
  await act(async () => button('YouTube Music으로 가져오기').click());
  const dialog = document.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain('2곡은 아직 확인하지 못했어요.');
  expect(document.activeElement?.textContent).toBe('이어서 찾기');
  if (choice === '이어서 찾기') {
    await act(async () => (document.activeElement as HTMLButtonElement).click());
    await act(flush);
    expect(createPlaylist).not.toHaveBeenCalled();
    expect(rows()).toEqual([`yt-a-${n}`, `yt-refused-${n}`, `yt-b-${n}`]);
  } else {
    await press(choice);
    expect(createPlaylist.mock.calls.map((c) => c[1])).toEqual([[`yt-a-${n}`]]);
  }
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  close();
});

// ---- The playlist just made, opened while YouTube does not list its songs yet ----

const listed = (videoId: string) => ({ videoId, title: `listed ${videoId}`, artists: [], album: null, durationSec: 1, explicit: null, thumbnail: null, index: null, plays: null }) as Track;

/** Saves the two songs of playlist [id] as the YouTube Music playlist [made], which YouTube then answers with [answers]. */
async function save(id: string, made: string, answers: Track[][]) {
  listings.splice(0, listings.length, ...answers);
  fetchPlaylist.mockClear();
  fetchPlaylist.mockImplementation(async (of: string) => {
    const tracks = listings.length > 1 ? listings.shift()! : listings[0]!;
    return { page: { id: of, title: '스포티파이 목록', subtitle: '', meta: '', description: null, thumbnail: null, artists: [], explicit: false, library: null, tracks }, more: null };
  });
  createPlaylist.mockResolvedValueOnce(made);
  const page = await open(id);
  await page.answer(`a-${id}`, `b-${id}`, `none-${id}`);
  await act(async () => page.button('YouTube Music으로 가져오기').click());
  await act(async () => [...document.body.querySelectorAll('button')].find((b) => b.textContent === '재생목록 만들기')!.click());
  await pass(200);
  await pass(200);
  return page;
}
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

it('shows the saved songs at once, and YouTube’s own rows once it lists them', async () => {
  const { host, rows, close } = await save('s9', 'made-9', [[], [], [listed('yt-a-s9'), listed('yt-b-s9')]]);
  expect(host.textContent).toContain('스포티파이 목록');
  expect(rows()).toEqual(['yt-a-s9', 'yt-b-s9']);
  await pass(20_000);
  expect(rows()).toEqual(['yt-a-s9', 'yt-b-s9']);
  const { playlistCachedTracks } = await import('@/data/music/queries');
  expect(playlistCachedTracks('VLmade-9').map((t) => t.title)).toEqual(['listed yt-a-s9', 'listed yt-b-s9']);
  expect(fetchPlaylist).toHaveBeenCalledTimes(3);
  close();
});

it('keeps the saved songs while YouTube lists none, and takes its word on the next visit', async () => {
  const { rows, close } = await save('s10', 'made-10', [[]]);
  await pass(20_000);
  expect(rows()).toEqual(['yt-a-s10', 'yt-b-s10']);
  close();

  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/playlist/VLmade-10']}>
          <Routes>
            <Route path="/playlist/:id" element={<PlaylistPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await pass(1_000);
  expect(host.querySelectorAll('li')).toHaveLength(0);
  act(() => root.unmount());
});

// GRIFFIN: one-time tip
it('explains dimmed songs the first time a list has one', async () => {
  useGuide.setState({ phase: 'closed', closedTips: [] });
  resetTipsForTests();
  const { host, answer, close } = await open('tip');
  const tip = () => host.querySelector('[data-tip=spotify_playlist]')?.textContent;
  await answer('one', 'two');
  expect(tip()).toBeUndefined();
  await answer('none-such');
  expect(tip()).toContain('흐린 곡은 못 찾은 곡이에요. 남은 곡은 "이어서 찾기"를 눌러요');
  close();
  useGuide.setState({ closedTips: [...TIP_IDS] });
});
