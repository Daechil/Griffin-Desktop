// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { remote } = vi.hoisted(() => ({ remote: { on: false } }));
vi.mock('@/state/player', async (original) => ({
  ...(await original<typeof import('@/state/player')>()),
  isRemote: () => remote.on,
}));

import { TrackMenu } from '@/components/music/TrackMenu';
import { setLocale } from '@/i18n';
import { useLyricsSettings } from '@/lyrics/settings';
import { usePlayer } from '@/state/player';
import { songRecord, useSyncRecords } from './store';
import { useShownLyrics } from './useEffectiveOffset';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

const track = (videoId: string) => ({
  videoId,
  title: `Title ${videoId}`,
  artists: [{ name: 'Artist', id: null }],
  album: null,
  durationSec: 180,
  explicit: false,
  thumbnail: null,
  index: null,
  plays: null,
});

/** The player on [videoId], with its menu. */
function play(videoId: string, lyricsId: string | null = 'L1') {
  act(() => {
    usePlayer.setState({
      nowPlaying: { videoId, title: 'T', artist: 'A', artworkUrl: null, durationSec: 180, streamInfo: null, stream: null },
    });
    useShownLyrics.setState({ trackId: videoId, lyricsId });
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TrackMenu track={track(videoId)} variant="now-playing" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

const buttons = () => [...document.body.querySelectorAll('button')];
const button = (text: string) => buttons().find((b) => b.textContent?.includes(text));
const click = (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  act(() => (el as HTMLElement).click());
};
const press = (label: string, times = 1) => {
  for (let i = 0; i < times; i++) click(document.body.querySelector(`button[aria-label="${label}"]`));
};
const plus = (times = 1) => press('가사를 더 늦게 보이기', times);
const minus = (times = 1) => press('가사를 더 빨리 보이기', times);
const byId = (id: string) => document.body.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
const readout = () => byId('lyrics-offset-readout');
const tab = () => document.body.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
const slider = () => document.body.querySelector('[role="slider"]')!;

const openMenu = () => click(host.querySelector('button[aria-haspopup="menu"]'));
const openSheet = () => {
  openMenu();
  click(button('가사 시간 맞추기'));
};
const manual = (id = 'song-a') => songRecord(id)?.manual;

beforeEach(() => {
  setLocale('ko');
  remote.on = false;
  useLyricsSettings.setState({ offsetMs: 0 });
  useSyncRecords.setState({ records: new Map() });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  usePlayer.setState({ nowPlaying: null });
  useShownLyrics.setState({ trackId: null, lyricsId: null });
  vi.restoreAllMocks();
});

describe('lyrics sync sheet', () => {
  it('opens on this song and changes only this song', () => {
    play('song-a');
    openSheet();
    expect(tab()).toBe('이 곡');
    expect(readout()).toBe('+0.0 s');
    expect(button('직접 맞춘 값 지우기')).toBeUndefined();
    plus(3);
    expect(readout()).toBe('+0.3 s');
    expect(manual()).toMatchObject({ ms: 300, baseMs: 0, lyricsId: 'L1' });
    expect(useLyricsSettings.getState().offsetMs).toBe(0);
    expect(byId('lyrics-sync-source')).toBe('직접 맞춤');
    expect(byId('lyrics-sync-applied')).toBe('지금 적용: +0.3초 (이 곡 +0.3초)');
  });

  it('changes only the global value from the other tab, whatever the song holds', () => {
    play('song-a');
    openSheet();
    plus(13);
    click(button('전체'));
    expect(readout()).toBe('+0.0 s');
    plus();
    expect(readout()).toBe('+0.1 s');
    expect(useLyricsSettings.getState().offsetMs).toBe(100);
    expect(manual()?.ms).toBe(1_300);
    expect(byId('lyrics-sync-applied')).toBe('지금 적용: +1.4초 (이 곡 +1.3초 · 전체 +0.1초)');
  });

  it('reaches 10 s either way for a song and 5 s for all', () => {
    play('song-a');
    openSheet();
    expect(slider().getAttribute('aria-valuemin')).toBe('-10000');
    expect(slider().getAttribute('aria-valuemax')).toBe('10000');
    act(() => void slider().dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
    expect(manual()?.ms).toBe(10_000);
    click(button('전체'));
    expect(slider().getAttribute('aria-valuemax')).toBe('5000');
  });

  it('tells a manual 0 from no manual value', () => {
    play('song-a');
    openSheet();
    plus();
    minus();
    expect(readout()).toBe('+0.0 s');
    expect(manual()?.ms).toBe(0);
    expect(byId('lyrics-sync-source')).toBe('직접 맞춤');

    click(button('직접 맞춘 값 지우기'));
    expect(manual()).toBeUndefined();
    expect(readout()).toBe('+0.0 s');
    expect(byId('lyrics-sync-source')).toBeNull();
    expect(button('직접 맞춘 값 지우기')).toBeUndefined();
  });

  it('turns to the next song when it changes underneath, and keeps the first one', () => {
    play('song-a');
    openSheet();
    plus(10);
    play('song-b');
    expect(readout()).toBe('+0.0 s');
    plus(2);
    expect(manual('song-b')?.ms).toBe(200);
    play('song-a');
    expect(readout()).toBe('+1.0 s');
  });

  it('starts from the value in use, to 0.1 s', () => {
    const deltas = [{ toAudio: 'addon:x:1', ms: 40, confidence: 1, algo: 1, at: 1, verified: false }];
    const set = { ms: 1_300, baseMs: 40, epoch: 0, lyricsId: 'L1', setAt: 1 };
    useSyncRecords.setState({ records: new Map([['song-a', { v: 1, trackKey: 'song-a', manual: set, deltas }]]) });
    play('song-a');
    openSheet();
    expect(readout()).toBe('+1.3 s');
  });

  it('says so when the value was set for other lyrics, and saves anew with no base', () => {
    const set = { ms: 800, baseMs: 23_000, epoch: 0, lyricsId: 'L0', setAt: 1 };
    useSyncRecords.setState({ records: new Map([['song-a', { v: 1, trackKey: 'song-a', manual: set }]]) });
    play('song-a', 'L1');
    openSheet();
    expect(readout()).toBe('+0.8 s');
    expect(byId('lyrics-sync-notice')).toBe('직접 맞춘 값(+0.8초)은 다른 가사에 맞춘 값이에요');
    plus();
    expect(manual()).toMatchObject({ ms: 900, baseMs: 0, lyricsId: 'L1' });
    expect(readout()).toBe('+0.9 s');
    expect(byId('lyrics-sync-notice')).toBeNull();
  });

  it('shows the applied value in the menu, not the global one', () => {
    useLyricsSettings.setState({ offsetMs: 500 });
    play('song-a');
    openSheet();
    plus(8);
    click(button('뒤로'));
    expect(useLyricsSettings.getState().offsetMs).toBe(500);
    expect(button('가사 시간 맞추기')?.textContent).toBe('가사 시간 맞추기+1.3 s');
  });

  it('offers only the global value while a phone plays', () => {
    useLyricsSettings.setState({ offsetMs: 500 });
    const set = { ms: 800, baseMs: 0, epoch: 0, lyricsId: 'L1', setAt: 1 };
    useSyncRecords.setState({ records: new Map([['song-a', { v: 1, trackKey: 'song-a', manual: set }]]) });
    remote.on = true;
    play('song-a');
    openMenu();
    expect(button('가사 시간 맞추기')?.textContent).toBe('가사 시간 맞추기+0.5 s');
    click(button('가사 시간 맞추기'));
    expect(tab()).toBe('전체');
    expect(button('이 곡')?.disabled).toBe(true);
    expect(byId('lyrics-sync-notice')).toBe('폰에서 재생하는 동안은 전체 값만 써요');
    expect(byId('lyrics-sync-applied')).toBe('지금 적용: +0.5초 (전체 +0.5초)');
  });

  it('reads in English too', () => {
    setLocale('en');
    play('song-a');
    openMenu();
    click(button('Adjust lyrics timing'));
    press('Show lyrics earlier', 7);
    expect(tab()).toBe('This song');
    expect(byId('lyrics-sync-applied')).toBe('In use: -0.7 s (this song -0.7 s)');
    expect(button('Clear my value')?.textContent).toBe('Clear my value · back to 0.0 s');
  });
});
