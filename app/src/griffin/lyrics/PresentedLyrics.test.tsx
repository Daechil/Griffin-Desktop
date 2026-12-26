// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '@/i18n';
import { line } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import { useLyricsSettings } from '@/lyrics/settings';
import { writeTtml } from '@/lyrics/ttml';
import { useLyricsUi } from '@/lyrics/useLyrics';
import { useKaraoke } from '@/playback/karaoke/store';
import { usePlayer } from '@/state/player';

vi.mock('@uimaxbai/am-lyrics/am-lyrics.js', () => ({}));
vi.mock('@/lib/usePageTint', () => ({ useIsDarkTheme: () => true }));
const griffin = vi.hoisted(() => ({ translationOn: false }));
vi.mock('./useGriffinLyrics', () => ({
  useGriffinLyrics: () => ({ translationOn: griffin.translationOn, readingOn: false, furiganaOn: false, overlays: [], requestClaudeReadingOnce: () => {}, retranslateFresh: () => {} }),
}));

import { LyricsPanel } from '@/shell/LyricsPanel';
import { lyricsIdOf } from '@/griffin/lyricsSync/lyricsId';
import { useShownLyrics } from '@/griffin/lyricsSync/useEffectiveOffset';
import { GriffinLyricsView } from './GriffinLyricsView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const lines = [line(1000, 'first'), line(60_000, 'second'), line(120_000, 'third')];
const result: LyricsResult = {
  source: 'better-lyrics', label: 'BetterLyrics', lines, ttml: writeTtml(lines), lrc: '', rawFormat: 'ttml', wordSynced: false, synced: true, matchedDurationSec: 208,
};
let host: HTMLDivElement;
let root: Root;
const scrolled = vi.fn();

beforeEach(() => {
  griffin.translationOn = false;
  scrolled.mockReset();
  Element.prototype.scrollIntoView = scrolled;
  Object.defineProperty(document, 'fonts', { configurable: true, value: { load: vi.fn().mockResolvedValue([]) } });
  useLyricsUi.setState({ picked: {} });
  usePlayer.setState({
    queue: [], index: -1, deck: 0, status: 'playing',
    nowPlaying: { videoId: 'v', title: 'Song', artist: 'Artist', artworkUrl: null, durationSec: 200, streamInfo: null, stream: null },
  } as never);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function show(data: LyricsResult, picked?: 'better-lyrics') {
  if (picked) useLyricsUi.setState({ picked: { v: picked } });
  const { order, disabled, preferSyllables } = useLyricsSettings.getState();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const sources = order.filter((id) => !disabled.includes(id)).join(',');
  client.setQueryData(['lyrics', 'v', 'Song', 'Artist', null, 200, picked ?? null, null, sources, preferSyllables], data);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LyricsPanel paused />
      </QueryClientProvider>,
    ),
  );
}
const note = () => host.querySelector('[data-lyrics-timing-note]')?.textContent ?? null;
const drawnTtml = () => (host.querySelector('am-lyrics') as unknown as { ttml: string }).ttml;
const drawnLines = () => [...host.querySelectorAll('[data-line-index]')].map((el) => el.textContent);
const current = () => host.querySelectorAll('[data-line-index][data-active]').length;

describe('doubtful words in the lyrics panel', () => {
  it('are drawn without times by the default view, under a line that says so', async () => {
    await show({ ...result, timingSuspect: true });
    expect(note()).toBe(t('lyrics.timingSuspect'));
    expect(drawnTtml()).toContain('<p>second</p>');
    expect(drawnTtml()).not.toContain('begin=');
  });

  it('are the same words, as untimed, in the translated view', async () => {
    griffin.translationOn = true;
    await show({ ...result, timingSuspect: true });
    expect(note()).toBe(t('lyrics.timingSuspect'));
    expect(host.querySelector('am-lyrics')).toBeNull();
    expect(drawnLines()).toEqual(['first', 'second', 'third']);
    expect(current()).toBe(0);
  });

  it('keep their times from a provider picked by hand, with only a warning', async () => {
    await show({ ...result, timingSuspect: true }, 'better-lyrics');
    expect(note()).toBe(t('lyrics.timingSuspectPicked'));
    expect(drawnTtml()).toBe(result.ttml);
  });

  it('that fit are drawn as they came, with nothing above them', async () => {
    await show(result);
    expect(note()).toBeNull();
    expect(drawnTtml()).toBe(result.ttml);
  });
});

describe('what else is told about doubtful words', () => {
  it.each([['default', false], ['translated', true]])('is which lyrics they are, by the times they came with, in the %s view', async (_, translationOn) => {
    griffin.translationOn = translationOn;
    await show({ ...result, timingSuspect: true });
    expect(lyricsIdOf(lines)).not.toBeNull();
    expect(useShownLyrics.getState()).toEqual({ trackId: 'v', lyricsId: lyricsIdOf(lines) });
  });

  it('is that they cannot be sung to, unless their provider was picked by hand', async () => {
    const words = [line(1000, 'first', { words: [{ startMs: 1000, endMs: 1500, text: 'first', syllables: [] }] })];
    const sung = { ...result, lines: words, ttml: writeTtml(words), wordSynced: true };
    const singable = async (...shown: Parameters<typeof show>) => {
      act(() => root.render(null)); // a mounted query keeps the client it began with
      await show(...shown);
      return useKaraoke.getState().singable;
    };
    expect(await singable(sung)).toBe('v');
    expect(await singable({ ...sung, timingSuspect: true })).toBeNull();
    expect(await singable({ ...sung, timingSuspect: true }, 'better-lyrics')).toBe('v');
  });
});

describe('the translated view', () => {
  const view = (shown: typeof lines) =>
    act(() => root.render(<GriffinLyricsView lines={shown} overlays={[]} trackId="v" full={false} paused isLightPanel={false} subLineSize={1} />));

  it('has no current line for words without any times, does not scroll to the last, and shows them all plainly', () => {
    view(['one', 'two', 'three'].map((text) => line(0, text)));
    expect(drawnLines()).toEqual(['one', 'two', 'three']);
    expect(current()).toBe(0);
    expect(scrolled).not.toHaveBeenCalled();
    expect(host.querySelector('[data-griffin-lyrics-view]')!.className).toContain('[&_[data-line-index]]:opacity-100');
  });

  it('still follows timed words', () => {
    // Before the song starts only a line at 0 has begun; a later one gives the words their times.
    view([line(0, 'one'), line(5000, 'two')]);
    expect(current()).toBe(1);
    expect(host.querySelector('[data-active]')!.textContent).toBe('one');
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-griffin-lyrics-view]')!.className).not.toContain('[&_[data-line-index]]:opacity-100');
  });
});
