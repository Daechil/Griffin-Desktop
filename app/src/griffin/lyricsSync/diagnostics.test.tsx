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
  usePlayer.setState({
    showNerdStats: true,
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
  usePlayer.setState({ showNerdStats: false, nowPlaying: null });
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

  it('adds the song value once the song has one', () => {
    act(() => setManualOffset('v1', 1_300, { audioKey: null, lyricsId: null }));
    expect(show(result({ rawFormat: 'lrc' }))).toBe('가사 lrc.red · 끝 줄 -23.6 s (곡 길이 기준) · 전체 싱크 +0.0 s · 이 곡 +1.3 s');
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
