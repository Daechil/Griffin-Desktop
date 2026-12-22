// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
  auth: {} as unknown,
  home: {} as Record<string, unknown>,
  explore: {} as Record<string, unknown>,
  recent: [] as { videoId: string }[],
}));

vi.mock('@/data/music/queries', () => ({
  useYouTubeReady: () => ({ ready: true, missing: false }),
  useHome: () => state.home,
  useExplore: () => state.explore,
  useLibrary: () => ({ data: { pages: [{ data: { tracks: state.recent } }] } }),
}));
vi.mock('@/extension/useYtAuth', () => ({
  useYtAuth: () => state.auth,
  useSelectChannel: () => ({ mutate: vi.fn() }),
  useSetConnected: () => ({ mutate: vi.fn() }),
  useRefreshYtAuth: () => ({ mutate: vi.fn() }),
  useYtSignInAgain: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@/components/music/ShelfView', () => ({
  Shelves: ({ shelves }: { shelves: { title: string }[] }) => shelves.map((s) => <h2 key={s.title}>{s.title}</h2>),
  TrackShelf: ({ title }: { title: string }) => <h2 data-testid="recent">{title}</h2>,
}));
vi.mock('@/skeletons/PageSkeletons', () => ({
  HomeSkeleton: () => <div data-testid="skeleton" />,
  NewSkeleton: () => <div data-testid="skeleton" />,
}));
vi.mock('@/skeletons/ShelfSkeleton', () => ({ ShelfSkeleton: () => <div data-testid="skeleton" /> }));

vi.mock('@/components/PrefetchLink', () => ({ PrefetchLink: () => null }));

import HomePage from './HomePage';
import NewPage from './NewPage';

const signedOut = {
  state: 'ready',
  auth: { browserSignedIn: false, connected: true, signedIn: false, accounts: [], active: null, problem: null },
};
const signedIn = { state: 'ready', auth: { ...signedOut.auth, browserSignedIn: true, signedIn: true } };
const SIGN_IN = '로그인하면 피드를 볼 수 있어요';
const FAILED = '피드를 표시하지 못했어요';

const feed = (over: Record<string, unknown> = {}) => ({
  data: { pages: [{ data: [] }] },
  isError: false,
  isFetching: false,
  hasNextPage: false,
  isFetchingNextPage: false,
  isFetchNextPageError: false,
  fetchNextPage: vi.fn(),
  refetch: vi.fn(),
  ...over,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  state.auth = signedOut;
  state.home = feed();
  state.explore = { data: [], isError: false, isFetching: false, refetch: vi.fn() };
  state.recent = [];
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function show(page: React.ReactElement) {
  act(() => root.render(<MemoryRouter>{page}</MemoryRouter>));
  return host.textContent ?? '';
}
const retryButton = () => Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '다시 시도');
const skeleton = () => host.querySelector('[data-testid="skeleton"]');

describe.each([
  ['/home', HomePage, 'home' as const],
  ['/new', NewPage, 'explore' as const],
])('%s with no shelves', (_path, Page, key) => {
  it('signed out: says signing in shows the feed and offers sign-in', () => {
    expect(show(<Page />)).toContain(SIGN_IN);
    expect(host.querySelector('a[href^="https://accounts.google.com/"]')).not.toBeNull();
  });

  it('signed in: says the feed could not be shown and offers retry', () => {
    state.auth = signedIn;
    expect(show(<Page />)).toContain(FAILED);
    act(() => retryButton()!.click());
    expect(state[key].refetch).toHaveBeenCalled();
  });

  it('shows a skeleton, not the notice, while refetching or before auth answers', () => {
    state[key] = { ...state[key], isFetching: true };
    expect(show(<Page />)).not.toContain(SIGN_IN);
    expect(skeleton()).not.toBeNull();
    state[key] = { ...state[key], isFetching: false };
    state.auth = { state: 'checking' };
    const text = show(<Page />);
    expect(text).not.toContain(SIGN_IN);
    expect(text).not.toContain(FAILED);
    expect(skeleton()).not.toBeNull();
  });
});

describe('/home specifics', () => {
  it('shows only the skeleton while the first page loads', () => {
    state.home = feed({ data: undefined, isFetching: true });
    expect(show(<HomePage />)).not.toContain(SIGN_IN);
    expect(skeleton()).not.toBeNull();
  });

  it('does not treat an empty first page with a continuation as final', () => {
    state.home = feed({ hasNextPage: true });
    const text = show(<HomePage />);
    expect(text).not.toContain(SIGN_IN);
    expect(skeleton()).not.toBeNull();
  });

  it('shows the notice with retry when that continuation fails', () => {
    state.auth = signedIn;
    state.home = feed({ hasNextPage: true, isFetchNextPageError: true });
    expect(show(<HomePage />)).toContain(FAILED);
    expect(skeleton()).toBeNull();
  });

  it('keeps recently played and puts the notice below it', () => {
    state.auth = signedIn;
    state.recent = [{ videoId: 'a' }];
    const text = show(<HomePage />);
    expect(host.querySelector('[data-testid="recent"]')).not.toBeNull();
    expect(text.indexOf(FAILED)).toBeGreaterThan(text.indexOf('최근'));
  });
});
