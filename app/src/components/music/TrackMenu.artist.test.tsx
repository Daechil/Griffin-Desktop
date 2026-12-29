// @vitest-environment happy-dom
// GRIFFIN: upstream BitChord-PC 4f20acc3 + 9d655a74: a song by several artists asks which one to open.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ArtistRef } from '@/data/music/types';
import { setLocale } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const asked = vi.hoisted(() => vi.fn(async (_videoId: string, _artist: unknown) => '/artist/x'));
vi.mock('@/shell/nowPlayingLinks', async (original) => ({ ...(await original<typeof import('@/shell/nowPlayingLinks')>()), artistPageFor: asked }));
vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
const { TrackMenu } = await import('./TrackMenu');

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setLocale('ko');
  asked.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const rows = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const pick = (label: string) => act(async () => rows().find((el) => el.textContent?.startsWith(label))!.click());
async function open(artists: ArtistRef[]) {
  const track = { videoId: 'BzYnNdJhZQw', title: 'Song', artists, album: null, durationSec: 253, explicit: false, thumbnail: null, index: null, plays: null };
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <TrackMenu track={track} variant="outside" />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await act(async () => host.querySelector('button')!.click());
}

it('opens the only artist at once', async () => {
  await open([{ name: '가수', id: 'UC1' }]);
  await pick('아티스트로 이동');
  expect(asked).toHaveBeenCalledWith('BzYnNdJhZQw', { name: '가수', id: 'UC1' });
});

it('asks which of several, and can go back', async () => {
  await open([{ name: '첫째', id: 'UC1' }, { name: '둘째', id: 'UC2' }]);
  await pick('아티스트로 이동');
  expect(asked).not.toHaveBeenCalled();
  expect(rows().map((el) => el.textContent)).toEqual(['뒤로', '첫째', '둘째']);
  await pick('뒤로');
  expect(rows().length).toBeGreaterThan(3);
  await pick('아티스트로 이동');
  await pick('둘째');
  expect(asked).toHaveBeenCalledWith('BzYnNdJhZQw', { name: '둘째', id: 'UC2' });
});

it('has nothing to open for a song that names nobody', async () => {
  await open([]);
  expect(rows().some((el) => el.textContent?.startsWith('아티스트로 이동'))).toBe(false);
});
