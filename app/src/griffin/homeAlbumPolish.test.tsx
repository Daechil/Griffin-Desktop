// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlbumPage as AlbumData } from '@/data/music/types';
import { setLocale } from '@/i18n';
import { usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const musicMocks = vi.hoisted(() => ({
  homeError: null as unknown,
  homeRefetch: vi.fn(),
  albumData: null as AlbumData | null,
  albumError: null as unknown,
  albumRefetch: vi.fn(),
}));

vi.mock('@/data/music/queries', () => ({
  useYouTubeReady: () => ({ ready: true, missing: false }),
  useSignedIn: () => false,
  useSetListSaved: () => ({ isPending: false, mutate: vi.fn() }),
  useHome: () => ({
    data: undefined,
    isError: Boolean(musicMocks.homeError),
    error: musicMocks.homeError,
    refetch: musicMocks.homeRefetch,
    hasNextPage: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: vi.fn(),
  }),
  useLibrary: () => ({ data: undefined }),
  useAlbum: () => ({
    data: musicMocks.albumData ?? undefined,
    isError: Boolean(musicMocks.albumError),
    error: musicMocks.albumError,
    refetch: musicMocks.albumRefetch,
  }),
}));

vi.mock('@/data/apple/motionArt', () => ({
  useAlbumMotion: () => null,
}));

vi.mock('@/lib/artworkColor', () => ({
  useArtworkColor: () => null,
}));

vi.mock('@/lib/usePageTint', () => ({
  usePageTint: () => {},
}));

import { DetailHeader } from '@/components/music/DetailHeader';
import { isInnertubeParserError, LoadError } from '@/components/music/States';
import AlbumPage from '@/pages/AlbumPage';
import HomePage from '@/pages/HomePage';

function makeEmptyAlbum(overrides: Partial<AlbumData> = {}): AlbumData {
  return {
    id: 'MPREb_SjkPQ0Tt3Gn',
    playlistId: null,
    title: 'Love poem',
    artists: [{ name: 'IU', id: 'UC123' }],
    subtitle: 'EP · 2019',
    meta: '6 songs · 25 minutes',
    description:
      'Love Poem is the fifth Korean-language extended play by South Korean singer-songwriter IU. Released in 2019 through Kakao M.',
    thumbnail: null,
    explicit: false,
    library: null,
    tracks: [],
    more: [],
    ...overrides,
  };
}

function setInputValue(el: HTMLInputElement, value: string): void {
  const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  proto?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Desktop v3 polish regressions (/home parser error, empty album state, detail layout)', () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    setLocale('ko');
    musicMocks.homeError = null;
    musicMocks.homeRefetch.mockReset();
    musicMocks.albumData = null;
    musicMocks.albumError = null;
    musicMocks.albumRefetch.mockReset();
    useUi.setState({ sidePanel: null, fullScreen: false });

    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    queryClient.clear();
    setLocale('ko');
  });

  it('replaces raw InnerTube /home parser exception with friendly localized copy (ko & en) and keeps retry working', async () => {
    const rawParserError = new Error(
      'Expected node of any type MusicCarouselShelf, MusicTasteBuilderShelf, got ItemSection',
    );
    expect(isInnertubeParserError(rawParserError)).toBe(true);
    musicMocks.homeError = rawParserError;

    // Korean locale
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/home']}>
            <HomePage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    expect(host.textContent).toContain('이 페이지를 불러오지 못했어요');
    expect(host.textContent).toContain('홈 피드를 불러오지 못했어요');
    expect(host.textContent).toContain('YouTube Music');
    expect(host.textContent).not.toContain('Expected node of any type');
    expect(host.textContent).not.toContain('ItemSection');

    const retryBtnKo = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('다시 시도'));
    expect(retryBtnKo).toBeTruthy();
    await act(async () => {
      retryBtnKo!.click();
    });
    expect(musicMocks.homeRefetch).toHaveBeenCalledTimes(1);

    // English locale
    await act(async () => {
      setLocale('en');
    });
    expect(host.textContent).toContain('Couldn’t load this page');
    expect(host.textContent).toContain('Couldn’t load the Home feed');
    expect(host.textContent).not.toContain('Expected node of any type');
    expect(host.textContent).not.toContain('ItemSection');

    const retryBtnEn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Try again'));
    expect(retryBtnEn).toBeTruthy();
    await act(async () => {
      retryBtnEn!.click();
    });
    expect(musicMocks.homeRefetch).toHaveBeenCalledTimes(2);
  });

  it('also wraps generic InnerTube parser exceptions inside LoadError without leaking raw English node names', async () => {
    const retry = vi.fn();
    await act(async () => {
      root.render(
        <LoadError
          error={new Error('Expected node of any type MusicCarouselShelf, got ItemSection')}
          onRetry={retry}
        />,
      );
    });
    expect(host.textContent).toContain('YouTube Music 응답을 처리하지 못했어요');
    expect(host.textContent).not.toContain('ItemSection');
  });

  it('renders dedicated localized empty-album copy instead of empty-quotes filter copy when album has 0 tracks (ko & en)', async () => {
    musicMocks.albumData = makeEmptyAlbum({ tracks: [] });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/album/MPREb_SjkPQ0Tt3Gn']}>
            <Routes>
              <Route path="/album/:id" element={<AlbumPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // Korean empty-album state must NOT render ""와 일치하는 노래가 없어요
    expect(host.textContent).toContain('이 앨범에 표시할 노래가 없어요');
    expect(host.textContent).not.toContain('일치하는 노래가 없어요');
    expect(host.textContent).not.toContain('“”');

    // English empty-album state
    await act(async () => {
      setLocale('en');
    });
    expect(host.textContent).toContain('No songs available in this album');
    expect(host.textContent).not.toContain('No songs matching');
  });

  it('uses albumNoMatches only when a non-empty filter query yields 0 matching tracks (ko & en)', async () => {
    musicMocks.albumData = makeEmptyAlbum({
      tracks: [
        {
          videoId: 'vid-1',
          title: 'Blueming',
          artists: [{ name: 'IU', id: 'UC123' }],
          album: { name: 'Love poem', id: 'MPREb_SjkPQ0Tt3Gn' },
          durationSec: 217,
          thumbnail: null,
          explicit: false,
          index: 1,
          plays: null,
        },
      ],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/album/MPREb_SjkPQ0Tt3Gn']}>
            <Routes>
              <Route path="/album/:id" element={<AlbumPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // Open album search filter and enter a non-matching query
    const searchBtn = host.querySelector('button[aria-label="앨범 내 검색"]') as HTMLButtonElement;
    expect(searchBtn).toBeTruthy();
    await act(async () => {
      searchBtn.click();
    });

    const filterInput = host.querySelector('input[aria-label="앨범 노래 필터링"]') as HTMLInputElement;
    expect(filterInput).toBeTruthy();
    await act(async () => {
      setInputValue(filterInput, '없는노래XYZ');
    });

    expect(host.textContent).toContain('“없는노래XYZ”와 일치하는 노래가 없어요');
    expect(host.textContent).not.toContain('이 앨범에 표시할 노래가 없어요');

    await act(async () => {
      setLocale('en');
    });
    expect(host.textContent).toContain('No songs matching “없는노래XYZ”');
    expect(host.textContent).not.toContain('No songs available in this album');
  });

  it('says which of the album’s own rows is played, sorted or searched', async () => {
    const song = (videoId: string, title: string) => ({ videoId, title, artists: [], album: null, durationSec: 200, thumbnail: null, explicit: false, index: null, plays: null });
    musicMocks.albumData = makeEmptyAlbum({ tracks: [song('a', 'Echo'), song('b', 'Blueming'), song('a', 'Echo')] });
    const playTracks = vi.fn();
    const before = usePlayer.getState().playTracks;
    usePlayer.setState({ playTracks });
    const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
    const play = (at: number) => click([...host.querySelectorAll('button[aria-label^="Echo"], button[aria-label*="Echo"]')].filter((b) => !b.getAttribute('aria-haspopup'))[at]);
    const played = () => {
      const [tracks, at, , rows] = playTracks.mock.lastCall!;
      return { ids: tracks.map((t: { videoId: string }) => t.videoId), at, rows };
    };
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/album/MPREb_SjkPQ0Tt3Gn']}>
            <Routes>
              <Route path="/album/:id" element={<AlbumPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await click(host.querySelector('button[aria-label="앨범 정렬"]'));
    await click([...document.body.querySelectorAll('[role^="menuitem"]')].find((el) => el.textContent === '역순'));
    await play(1);
    expect(played()).toEqual({ ids: ['a', 'b', 'a'], at: 2, rows: [2, 1, 0] });
    await click(host.querySelector('button[aria-label="앨범 내 검색"]'));
    await act(async () => setInputValue(host.querySelector('input[aria-label="앨범 노래 필터링"]') as HTMLInputElement, 'echo'));
    await play(0);
    expect(played()).toEqual({ ids: ['a', 'b', 'a'], at: 0, rows: [2, 1, 0] });
    usePlayer.setState({ playTracks: before });
  });

  it('applies container-responsive min-w-0 and word-wrapping classes on DetailHeader description', async () => {
    const album = makeEmptyAlbum();
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <DetailHeader info={album} canPlay={false} onPlay={vi.fn()} onShuffle={vi.fn()} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const descParagraph = host.querySelector('p.break-words');
    expect(descParagraph).toBeTruthy();
    expect(descParagraph?.className).toContain('min-w-0');
    expect(descParagraph?.parentElement?.className).toContain('min-w-0');
  });
});
