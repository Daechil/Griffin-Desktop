// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { playlistQuery } from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import { extensionQueryKey } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import PlaylistPage from './PlaylistPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The list itself is virtualised; what matters here is which songs it is given.
vi.mock('@/components/music/TrackList', () => ({
  TrackList: ({ tracks }: { tracks: Track[] }) => <ol>{tracks.map((t) => <li key={t.videoId}>{t.title}</li>)}</ol>,
}));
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
let release: () => void;

const titles = () => [...host.querySelectorAll('li')].map((li) => li.textContent);
const button = (label: string) => document.body.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const menuItem = (text: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')].find((b) => b.textContent?.startsWith(text))!;
const click = (el: HTMLElement) => act(async () => el.click());

beforeEach(async () => {
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt'] } });
  const held = new Promise<void>((resolve) => (release = resolve));
  queryClient.setQueryData(playlistQuery('VLPL1').queryKey, {
    pages: [
      {
        header: { id: 'VLPL1', tracks: [], title: '내 목록', subtitle: '', meta: '', description: null, thumbnail: null, artists: [], explicit: false, library: null },
        tracks: [track('b'), track('c')],
        next: async () => {
          await held;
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

const arrive = () =>
  act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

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
    expect(menuItem('대기열에 추가').disabled).toBe(true);
    expect(menuItem('공유')).toBeTruthy();
    await arrive();
    expect(menuItem('모두 다운로드').disabled).toBe(false);
    expect(menuItem('대기열에 추가').disabled).toBe(false);
  });
});
