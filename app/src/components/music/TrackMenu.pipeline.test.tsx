// @vitest-environment happy-dom
// GRIFFIN: a lossy song has no quality badge any more, and that badge was the only way to the audio pipeline.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setLocale } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Nothing here is about the network, and a test has no business on it.
vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
const { setRemoteHooks, usePlayer } = await import('@/state/player');
const { useUi } = await import('@/state/ui');
const { AudioPipelineDialog } = await import('@/shell/AudioPipelineDialog');
const { QualityBadge } = await import('@/shell/QualityBadge');
const { TrackMenu } = await import('./TrackMenu');

const ID = 'BzYnNdJhZQw';
const track = { videoId: ID, title: 'Song', artists: [{ name: 'Artist', id: null }], album: { name: 'Album', id: null }, durationSec: 253, explicit: false, thumbnail: null, index: null, plays: null };
const LOSSY = { codec: 'Opus', itag: '251', bitrateKbps: 141, sampleRateHz: 48000, channels: 2, mode: 'direct', client: 'VISIONOS' };
const LOSSLESS = { codec: 'FLAC', itag: null, bitrateKbps: 1411, sampleRateHz: 44100, bitDepth: 16, channels: 2, mode: 'addon', client: 'Tidal' };

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setLocale('ko');
  useUi.setState({ audioPipelineOpen: false });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useUi.setState({ audioPipelineOpen: false });
  usePlayer.setState({ nowPlaying: null, status: 'idle' });
});

const openMenu = async (variant: 'now-playing' | 'outside', stream: object | null) => {
  usePlayer.setState({ status: 'playing', nowPlaying: { videoId: ID, title: 'Song', artist: 'Artist', artworkUrl: null, durationSec: 253, streamInfo: null, stream } as never });
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <span data-badge>
            <QualityBadge />
          </span>
          <TrackMenu track={track} variant={variant} />
          <AudioPipelineDialog />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click());
};
const row = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === label);

it.each([
  ['a lossy song', LOSSY],
  ['a lossless one', LOSSLESS],
  ['one whose stream is still loading', null],
])('opens the audio pipeline of %s from the playing song\'s menu', async (_name, stream) => {
  await openMenu('now-playing', stream);
  if (stream === LOSSY) expect(host.querySelector('[data-badge] button')).toBeNull(); // there is no other way
  await act(async () => row('오디오 파이프라인 보기')!.click());
  expect(useUi.getState().audioPipelineOpen).toBe(true);
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('오디오 파이프라인');
});

it('names it in English too, and leaves it out of the menus of songs in a list', async () => {
  setLocale('en');
  await openMenu('now-playing', LOSSY);
  expect(row('Audio pipeline')).toBeDefined();
  act(() => root.render(null));
  await openMenu('outside', LOSSY);
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  expect(row('Audio pipeline')).toBeUndefined();
});

it('is not offered while a phone plays: that sound does not go through this computer', async () => {
  setRemoteHooks({ active: () => true } as never);
  await openMenu('now-playing', null);
  expect(row('로그 복사')).toBeDefined();
  expect(row('오디오 파이프라인 보기')).toBeUndefined();
  setRemoteHooks(null);
});
