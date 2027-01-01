// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAYLIST_PAGE_LIMIT, playlistQuery } from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import { extensionQueryKey } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import { setDownloadedEntry, songsToDownload, useDownloads } from '@/playback/downloadedStore';
import { usePlayer } from '@/state/player';
import { deferred, type Deferred } from '@/testing/deferred';
import PlaylistPage from './PlaylistPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The list itself is virtualised; what matters here is which songs it is given.
vi.mock('@/components/music/TrackList', () => ({
  TrackList: ({ tracks, list }: { tracks: Track[]; list?: Track[] }) => <ol data-list={list?.map((t) => t.title).join()}>{tracks.map((t) => <li key={t.videoId}>{t.title}</li>)}</ol>,
}));
const exists = vi.hoisted(() => vi.fn(async (_path: string) => true));
vi.mock('@/desktop', async (original) => ({ ...(await original<typeof import('@/desktop')>()), desktop: { downloads: { exists } } }));
const downloadAlbum = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));
vi.mock('@/playback/download', async (original) => ({ ...(await original<typeof import('@/playback/download')>()), downloadAlbum }));
vi.mock('@/lib/artworkColor', () => ({ useArtworkColor: () => null }));

const track = (title: string): Track => ({
  videoId: title,
  title,
  artists: [],
  album: null,
  durationSec: 100,
  explicit: null,
  thumbnail: null,
  index: null,
  plays: null,
});

let root: Root;
let host: HTMLDivElement;
/** The second page: asked for again after each failure. */
let page: Deferred<void>;
const HEADER = { id: 'VLPL1', tracks: [], title: '내 목록', subtitle: '', meta: '', description: null, thumbnail: null, artists: [], explicit: false, library: null };

const titles = () => [...host.querySelectorAll('li')].map((li) => li.textContent);
const button = (label: string) => document.body.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const menuItem = (text: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')].find((b) => b.textContent?.startsWith(text))!;
const playButton = () => [...host.querySelectorAll('button')].find((b) => b.textContent === '재생')!;
const click = (el: HTMLElement) => act(async () => el.click());

beforeEach(async () => {
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt'] } });
  queryClient.setDefaultOptions({ queries: { retry: false } });
  exists.mockClear();
  downloadAlbum.mockClear();
  useDownloads.setState({ downloaded: {}, meta: {}, collections: {} });
  queryClient.setQueryData(playlistQuery('VLPL1').queryKey, {
    pages: [
      {
        header: HEADER,
        tracks: [track('b'), track('c')],
        next: async () => {
          page = deferred<void>();
          await page.promise;
          return { data: [track('a')], next: null };
        },
      },
    ],
    pageParams: [null],
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/playlist/VLPL1']}>
          <Routes>
            <Route path="/playlist/:id" element={<PlaylistPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  queryClient.clear();
});

/** Answers the page being waited for, and lets React Query's zero-delay timers hand it on. */
const answer = (settle: () => void) =>
  act(async () => {
    settle();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
const arrive = () => answer(() => page.resolve());
const fail = () => answer(() => page.reject(new Error('offline')));

describe('playlist page controls', () => {
  it('sorts only the whole list, never the part loaded so far', async () => {
    expect(titles()).toEqual(['b', 'c']);
    await click(button('재생목록 정렬'));
    await click(menuItem('제목순'));
    expect(titles()).toEqual([]);
    expect(host.textContent).toContain('노래를 더 불러오는 중…');
    await arrive();
    expect(titles()).toEqual(['a', 'b', 'c']);
  });

  it('tells a sorted or searched row by its place in the playlist', async () => {
    const playTracks = vi.fn();
    const before = usePlayer.getState().playTracks;
    usePlayer.setState({ playTracks });
    await click(button('재생목록 정렬'));
    await click(menuItem('제목순'));
    await arrive();
    expect(titles()).toEqual(['a', 'b', 'c']);
    expect(host.querySelector('ol')!.dataset.list).toBe('b,c,a');
    await click(playButton());
    expect(playTracks.mock.lastCall![3]).toEqual([2, 0, 1]);
    usePlayer.setState({ playTracks: before });
  });

  it('searches the whole list', async () => {
    await click(button('재생목록 내 검색'));
    await arrive();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="재생목록 노래 필터링"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'a');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(titles()).toEqual(['a']);
  });

  it('offers the album menu, holding Download all until every page is in', async () => {
    await click(button('내 목록 추가 옵션'));
    expect(menuItem('모두 다운로드').disabled).toBe(true);
    expect(menuItem('다음 곡 목록에 추가').disabled).toBe(true);
    expect(menuItem('공유')).toBeTruthy();
    await arrive();
    expect(menuItem('모두 다운로드').disabled).toBe(false);
    expect(menuItem('다음 곡 목록에 추가').disabled).toBe(false);
  });

  it('keeps whole-list actions off after a failed page, until a retry brings it in', async () => {
    await click(button('내 목록 추가 옵션'));
    await fail();
    expect(menuItem('모두 다운로드').disabled).toBe(true);
    expect(menuItem('모두 다운로드').textContent).toContain('더 불러오지 못했어요.');
    expect(menuItem('바로 다음에 재생').disabled).toBe(true);
    expect(menuItem('다음 곡 목록에 추가').disabled).toBe(true);
    await click(menuItem('다시 시도'));
    await arrive();
    expect(menuItem('모두 다운로드').disabled).toBe(false);
    expect(menuItem('다음 곡 목록에 추가').disabled).toBe(false);
  });

  it('neither shows nor plays a sorted part when a page fails', async () => {
    await click(button('재생목록 정렬'));
    await click(menuItem('제목순'));
    await fail();
    expect(titles()).toEqual([]);
    expect(playButton().disabled).toBe(true);
    expect(host.textContent).toContain('더 불러오지 못했어요.');
    await click([...host.querySelectorAll('button')].find((b) => b.textContent === '다시 시도')!);
    await arrive();
    expect(titles()).toEqual(['a', 'b', 'c']);
    expect(playButton().disabled).toBe(false);
  });

  it('says only part was loaded at the page limit, with whole-list actions still off', async () => {
    const next = vi.fn();
    await act(async () => {
      queryClient.setQueryData(playlistQuery('VLPL1').queryKey, {
        pages: Array.from({ length: PLAYLIST_PAGE_LIMIT }, (_, i) => ({ header: i ? null : HEADER, tracks: [track(`t${i}`)], next })),
        pageParams: Array.from({ length: PLAYLIST_PAGE_LIMIT }, () => null),
      });
    });
    await click(button('내 목록 추가 옵션'));
    expect(menuItem('모두 다운로드').disabled).toBe(true);
    expect(menuItem('다음 곡 목록에 추가').disabled).toBe(true);
    expect(host.textContent).toContain('일부만 불러왔어요');
    expect(next).not.toHaveBeenCalled();
  });
});

describe('downloading a playlist', () => {
  const openWhole = async () => {
    await click(button('내 목록 추가 옵션'));
    await arrive();
  };
  const dialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"]');
  const press = (label: string) => click([...dialog()!.querySelectorAll('button')].find((b) => b.textContent === label)!);

  it('says how many songs it would really download, and starts only once confirmed', async () => {
    useDownloads.setState({ downloaded: { b: 'b.flac' } });
    await openWhole();
    await click(menuItem('모두 다운로드'));
    expect(dialog()!.textContent).toContain('2곡');
    await press('취소');
    expect(dialog()).toBeNull();
    expect(downloadAlbum).not.toHaveBeenCalled();

    await click(button('내 목록 추가 옵션'));
    await click(menuItem('모두 다운로드'));
    // One of them starts downloading elsewhere while it asks.
    await act(async () => useDownloads.setState({ active: { a: 0 } }));
    expect(dialog()!.textContent).toContain('1곡');
    await act(async () => useDownloads.setState({ active: {} }));
    await press('다운로드');
    expect(downloadAlbum).toHaveBeenCalledTimes(1);
    expect(songsToDownload(downloadAlbum.mock.calls[0]![2] as Track[]).map((t) => t.videoId)).toEqual(['c', 'a']);
  });

  it('waits for the saved files to be looked for, and downloads the ones that are gone', async () => {
    const answers = { b: deferred<boolean>(), c: deferred<boolean>() };
    exists.mockImplementation((path) => answers[path[0] as 'b' | 'c'].promise);
    useDownloads.setState({ downloaded: { b: 'b.flac', c: 'c.flac' } });
    await openWhole();
    expect(menuItem('모두 다운로드').disabled).toBe(true);
    // One of them is saved again, elsewhere, before the answer about its old file.
    exists.mockImplementation(async () => true);
    await act(async () => setDownloadedEntry('c', 'c2.flac'));
    await answer(() => {
      answers.b.resolve(false);
      answers.c.resolve(false);
    });
    expect(useDownloads.getState().downloaded).toEqual({ c: 'c2.flac' });
    expect(menuItem('모두 다운로드').disabled).toBe(false);
    await click(menuItem('모두 다운로드'));
    expect(dialog()!.textContent).toContain('2곡');
    await press('다운로드');
    expect(songsToDownload(downloadAlbum.mock.lastCall![2] as Track[]).map((t) => t.videoId)).toEqual(['b', 'a']);
  });

  it('offers no bulk remove once everything is saved', async () => {
    useDownloads.setState({ downloaded: { a: 'a.flac', b: 'b.flac', c: 'c.flac' } });
    await openWhole();
    expect(menuItem('다운로드됨').disabled).toBe(true);
    expect(menuItem('다운로드됨').textContent).not.toContain('제거');
  });

  it('looks for each saved file once, however often the store changes', async () => {
    useDownloads.setState({ downloaded: { a: 'a.flac', b: 'b.flac', c: 'c.flac' } });
    await click(button('내 목록 추가 옵션'));
    expect(exists).not.toHaveBeenCalled();
    await arrive();
    for (const id of ['x', 'y', 'z']) await act(async () => setDownloadedEntry(id, `${id}.flac`));
    expect(exists.mock.calls.map(([path]) => path).sort()).toEqual(['a.flac', 'b.flac', 'c.flac']);
  });
});
