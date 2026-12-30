// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '@/i18n';
import { line } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import { useLyricsSettings } from '@/lyrics/settings';

const { lyrics } = vi.hoisted(() => ({ lyrics: { data: undefined as unknown } }));
vi.mock('@/lyrics/useLyrics', () => ({ useLyrics: () => lyrics }));

import { NerdStats } from '@/shell/NerdStats';
import { usePlayer } from '@/state/player';
import { useConnect } from '@/connect/session';
import { useDownloads } from '@/playback/downloadedStore';
import type { LoadedTrack, StreamStats } from '@/playback/youtube/engine';
import { noteAudioSource, useAudioIdentity } from './audioIdentity';
import { bodyDurationMs, lastLineGapMs } from './diagnostics';
import { setManualOffset, useSyncRecords } from './store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Made-up words: the assertions below look for them where they must not be.
const FIRST = 'zebra lantern';
const LAST = 'quartz umbrella';

function result(extra: Partial<LyricsResult> = {}): LyricsResult {
  return {
    source: 'lrc-red' as LyricsResult['source'],
    label: 'lrc.red',
    lines: [line(0, ''), line(5_000, FIRST), line(201_400, LAST), line(210_000, '')],
    ttml: `<tt><body dur="3:46.500"><div><p begin="5.0">${FIRST}</p></div></body></tt>`,
    rawFormat: 'ttml',
    wordSynced: false,
    synced: true,
    ...extra,
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale('ko');
  useLyricsSettings.setState({ offsetMs: 0 });
  useSyncRecords.setState({ records: new Map() });
  useAudioIdentity.setState({ trackId: null, audioKey: null });
  usePlayer.setState({
    showNerdStats: false,
    showLyricsSyncStats: true,
    automix: false,
    exclusiveState: null,
    nowPlaying: { videoId: 'v1', title: 'T', artist: 'A', artworkUrl: null, durationSec: 225, streamInfo: null, stream: null },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  usePlayer.setState({ showNerdStats: false, showLyricsSyncStats: false, nowPlaying: null });
  vi.restoreAllMocks();
});

const show = (data: LyricsResult | null | undefined) => {
  lyrics.data = data;
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <NerdStats />
      </QueryClientProvider>,
    ),
  );
  return host.querySelector('[data-testid="nerd-stats-lyrics"]')?.textContent ?? null;
};

describe('lyrics diagnostics line', () => {
  it('measures the last sung line against the song length, ignoring trailing gaps', () => {
    expect(lastLineGapMs(result().lines, 225)).toBe(-23_600);
    expect(lastLineGapMs(result().lines, 197)).toBe(4_400);
    expect(lastLineGapMs(result().lines, 0)).toBeNull();
    expect(lastLineGapMs([line(0, ''), line(4_000, '')], 225)).toBeNull();
    expect(lastLineGapMs([line(0, FIRST), line(0, LAST)], 225)).toBeNull();
  });

  it('reads <body dur> only from a document the provider sent', () => {
    expect(bodyDurationMs(result())).toBe(226_500);
    expect(bodyDurationMs(result({ ttml: '<tt><body><div dur="9.0"/></body></tt>' }))).toBeNull();
    expect(bodyDurationMs(result({ rawFormat: 'lrc' }))).toBeNull();
    for (const dur of ['0', '0:00.000', '-5.0']) expect(bodyDurationMs(result({ ttml: `<tt><body dur="${dur}"/></tt>` }))).toBeNull();
  });

  it('shows provider, last-line gap, document length and the global offset in Developer Stats', () => {
    useLyricsSettings.setState({ offsetMs: -700 });
    expect(show(result())).toBe('가사 lrc.red · 끝 줄 -23.6 s (곡 길이 기준) · 전체 싱크 -0.7 s · body dur 3:46.5');
    act(() => setLocale('en'));
    expect(host.querySelector('[data-testid="nerd-stats-lyrics"]')?.textContent).toBe(
      'Lyrics lrc.red · last line -23.6 s from the song length · global offset -0.7 s · body dur 3:46.5',
    );
  });

  it('has a setting of its own: Stats for Nerds shows the sound and AutoMix only, and either shows without the other', () => {
    const stream = { codec: 'Opus', itag: '251', bitrateKbps: 141, sampleRateHz: 48000, channels: 2, mode: 'direct' as const, client: 'c' };
    const set = (showNerdStats: boolean, showLyricsSyncStats: boolean) =>
      act(() => usePlayer.setState((s) => ({ showNerdStats, showLyricsSyncStats, nowPlaying: { ...s.nowPlaying!, stream } })));
    set(true, false);
    expect(show(result())).toBeNull();
    expect(host.textContent).toContain('Opus · 48 kHz · 141 kbps');
    expect(host.textContent).not.toContain('가사');
    set(true, true);
    expect(host.textContent).toContain('Opus · 48 kHz · 141 kbps');
    expect(host.textContent).toContain('가사 lrc.red');
    set(false, true);
    expect(host.textContent).not.toContain('Opus');
    expect(host.textContent).toContain('가사 lrc.red');
    set(false, false);
    expect(host.innerHTML).toBe('');
  });

  it('wraps instead of cutting its end off, and says all of it again in its tooltip', () => {
    show(result());
    const row = host.querySelector<HTMLElement>('[data-testid="nerd-stats-lyrics"]')!;
    // `truncate` hid the sound's name, the last thing on the line, below 1920 px.
    expect(row.classList.contains('truncate')).toBe(false);
    expect(row.classList.contains('[overflow-wrap:anywhere]')).toBe(true); // a key has no spaces to break at
    expect(row.title).toBe('가사 lrc.red · 끝 줄 -23.6 s (곡 길이 기준) · 전체 싱크 +0.0 s · body dur 3:46.5');
    expect(row.title).toBe(row.textContent);
  });

  it('adds the song value once the song has one', () => {
    act(() => setManualOffset('v1', 1_300, { audioKey: null, lyricsId: null }));
    expect(show(result({ rawFormat: 'lrc' }))).toBe('가사 lrc.red · 끝 줄 -23.6 s (곡 길이 기준) · 전체 싱크 +0.0 s · 이 곡 +1.3 s');
  });

  describe('the sound that plays', () => {
    const BASE = '가사 lrc.red · 끝 줄 -23.6 s (곡 길이 기준) · 전체 싱크 +0.0 s';
    const play = (mode: StreamStats['mode'], addon: LoadedTrack['addon'] = null, videoId = 'v1') => {
      const stream = { codec: null, itag: null, bitrateKbps: null, sampleRateHz: null, channels: null, mode };
      usePlayer.setState((s) => ({ nowPlaying: { ...s.nowPlaying!, stream: { ...stream, client: 'c' } } }));
      noteAudioSource({ videoId, title: '', author: '', durationSec: 225, thumbnails: [], client: 'c', addon, format: '', stream, loudnessDb: null }, 225);
      return show(result({ rawFormat: 'lrc' }));
    };

    it('is named by its key, and follows a change of source', () => {
      expect(play('direct')).toBe(`${BASE} · 소리 yt:v1`);
      act(() => void play('addon', { configId: 'lossless:tidal', name: 'Tidal', trackId: '4411' }));
      expect(show(result({ rawFormat: 'lrc' }))).toBe(`${BASE} · 소리 addon:lossless:tidal:4411`);
      expect(host.querySelector<HTMLElement>('[data-testid="nerd-stats-lyrics"]')!.title).toContain('소리 addon:lossless:tidal:4411');
      act(() => setLocale('en'));
      expect(show(result({ rawFormat: 'lrc' }))).toContain(' · sound addon:lossless:tidal:4411');
    });

    it('gives away neither the path of a file nor an address', () => {
      const path = 'C:\\Users\\Somebody\\Music\\Quartz.flac';
      useDownloads.setState({ downloaded: { v1: path }, meta: { v1: { track: {} as never, ext: 'flac', sizeBytes: 1, downloadedAt: 2 } } });
      expect(play('local')).toMatch(/ · 소리 local:[0-9a-f]{16}$/);
      for (const part of ['Users', 'Somebody', 'Quartz', 'flac']) expect(host.innerHTML).not.toContain(part);
      expect(play('addon', { configId: 'cfg', name: 'A', trackId: 'https://cdn.test/a?token=hush' })).toMatch(/ · 소리 addon:cfg:h[0-9a-f]{16}$/);
      expect(host.innerHTML).not.toContain('hush');
      useDownloads.setState({ downloaded: {}, meta: {} });
    });

    it("is left out while it is unknown, another song's, still loading, or a phone's", () => {
      expect(play('direct', null, 'v2')).toBe(BASE);
      expect(play('addon', { configId: 'cfg', name: 'A', trackId: '' })).toBe(`${BASE} · 소리 addon:cfg:d225`);
      act(() => usePlayer.setState((s) => ({ nowPlaying: { ...s.nowPlaying!, stream: null } })));
      expect(show(result({ rawFormat: 'lrc' }))).toBe(BASE);
      expect(play('direct')).toBe(`${BASE} · 소리 yt:v1`);
      const { remote } = useConnect.getState();
      act(() => useConnect.setState({ remote: 'phone' }));
      expect(show(result({ rawFormat: 'lrc' }))).toBe(BASE);
      act(() => useConnect.setState({ remote }));
    });
  });

  it('marks what is unknown instead of guessing, and stays away while there are no lyrics', () => {
    expect(show(result({ synced: false, lines: [line(0, FIRST)], rawFormat: 'lrc' }))).toBe(
      '가사 lrc.red · 끝 줄 ? (곡 길이 기준) · 전체 싱크 +0.0 s',
    );
    expect(show(null)).toBeNull();
    expect(show(undefined)).toBeNull();
  });

  it('puts no lyric text on screen or in the log', () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    show(result());
    const logged = JSON.stringify(logs.flatMap((l) => l.mock.calls));
    for (const word of `${FIRST} ${LAST}`.split(' ')) {
      expect(host.innerHTML).not.toContain(word);
      expect(logged).not.toContain(word);
    }
  });
});
