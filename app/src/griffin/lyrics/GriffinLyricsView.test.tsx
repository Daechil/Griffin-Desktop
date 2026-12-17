// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { line, type LyricLine } from '@/lyrics/model';
import { useLyricsSettings } from '@/lyrics/settings';
import { GriffinLyricsView } from './GriffinLyricsView';
import type { GriffinLineOverlay } from './types';

// Mock @uimaxbai/am-lyrics side-effect import so happy-dom doesn't load Lit web component bundle
vi.mock('@uimaxbai/am-lyrics/am-lyrics.js', () => ({}));

const { mockTranslate, mockReading, mockGetStatus, mockFurigana, mockExplainSong } = vi.hoisted(() => ({
  mockTranslate: vi.fn(),
  mockReading: vi.fn(),
  mockGetStatus: vi.fn(),
  mockFurigana: vi.fn(),
  mockExplainSong: vi.fn(),
}));

vi.mock('@/desktop', () => ({
  desktop: {
    platform: 'win32',
    griffinClaude: {
      getStatus: (...args: unknown[]) => mockGetStatus(...args),
      setEnabled: vi.fn().mockResolvedValue(true),
      translate: (...args: unknown[]) => mockTranslate(...args),
      reading: (...args: unknown[]) => mockReading(...args),
      furigana: (...args: unknown[]) => mockFurigana(...args),
      explainSong: (...args: unknown[]) => mockExplainSong(...args),
      getUsage: vi.fn().mockResolvedValue(null),
      getCacheStats: vi.fn().mockResolvedValue(null),
      getDiagnostics: vi.fn().mockResolvedValue([]),
      clearDiagnostics: vi.fn().mockResolvedValue(undefined),
      clearCache: vi.fn().mockResolvedValue({ files: 0, bytes: 0 }),
      setApiKey: vi.fn(),
      clearApiKey: vi.fn(),
      clearKeyRejection: vi.fn(),
      setMonthlyLimit: vi.fn(),
      resetUsage: vi.fn(),
      ensureBackground: vi.fn(),
      getStoredBackground: vi.fn(),
      nativeName: vi.fn(),
    },
  },
}));

vi.mock('@/lib/usePageTint', () => ({
  useIsDarkTheme: () => true,
}));

import { LyricsView } from '@/shell/LyricsPanel';
import { useGriffinTranslationSettings } from './translationSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  useLyricsSettings.setState({ offsetMs: 0 });
  useGriffinTranslationSettings.getState().reset();
  mockGetStatus.mockReset();
  mockTranslate.mockReset();
  mockReading.mockReset().mockResolvedValue({ ok: false });
  mockFurigana.mockReset().mockResolvedValue({ ok: false });
  mockExplainSong.mockReset().mockResolvedValue({ kind: 'no_key' });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('GriffinLyricsView & Option B Hybrid Switch', () => {
  const sampleLines: LyricLine[] = [
    line(10_000, '抜錨を見て', {
      words: [
        { startMs: 10_000, endMs: 11_000, text: '抜錨', syllables: [] },
        { startMs: 11_000, endMs: 11_400, text: 'を', syllables: [] },
        { startMs: 11_400, endMs: 12_000, text: '見', syllables: [] },
        { startMs: 12_000, endMs: 12_500, text: 'て', syllables: [] },
      ],
      background: line(11_500, '今すぐ', {
        words: [{ startMs: 11_500, endMs: 12_200, text: '今すぐ', syllables: [] }],
      }),
    }),
    line(15_000, '風に乗ろう'),
  ];

  const sampleOverlays: GriffinLineOverlay[] = [
    {
      furigana: '{抜錨|ばつびょう}を{見|み}て',
      reading: '바츠뵤오 미테',
      translation: '닻을 올리는 걸 봐',
      backgroundReading: '이마스구',
      backgroundTranslation: '지금 당장',
    },
    {
      furigana: '{風|かぜ}に{乗|の}ろう',
      reading: '카제니 노로오',
      translation: '바람을 타자',
    },
  ];

  it('renders <ruby> furigana, Hangul reading, translation, and backing vocal translation', () => {
    const onSeek = vi.fn();
    const onRetranslate = vi.fn();

    act(() => {
      root.render(
        <GriffinLyricsView
          lines={sampleLines}
          overlays={sampleOverlays}
          trackId="ja-1"
          full={false}
          paused={true}
          isLightPanel={false}
          subLineSize={1}
          onSeek={onSeek}
          onRetranslate={onRetranslate}
        />,
      );
    });

    // <ruby><rb>...</rb><rt>...</rt></ruby> furigana rendered
    const rubies = Array.from(host.querySelectorAll('ruby'));
    expect(rubies.length).toBeGreaterThanOrEqual(2);
    expect(rubies[0]!.querySelector('rb')?.textContent).toBe('抜錨');
    expect(rubies[0]!.querySelector('rt')?.textContent).toBe('ばつびょう');
    expect(rubies[1]!.querySelector('rb')?.textContent).toBe('見');
    expect(rubies[1]!.querySelector('rt')?.textContent).toBe('み');

    // Hangul reading & translation sublines
    const readings = Array.from(host.querySelectorAll('[data-griffin-reading]')).map((el) => el.textContent);
    expect(readings).toEqual(['바츠뵤오 미테', '카제니 노로오']);

    const translations = Array.from(host.querySelectorAll('[data-griffin-translation]')).map((el) => el.textContent);
    expect(translations).toEqual(['닻을 올리는 걸 봐', '바람을 타자']);

    // Backing vocal translation & reading
    expect(host.querySelector('[data-griffin-backing-translation]')?.textContent).toBe('지금 당장');
    expect(host.querySelector('[data-griffin-backing-reading]')?.textContent).toBe('이마스구');

    // Click-to-seek honors offsetMs
    const firstLineEl = host.querySelector('[data-line-index="0"]') as HTMLElement;
    act(() => {
      useLyricsSettings.setState({ offsetMs: 500 });
      firstLineEl.click();
    });
    expect(onSeek).toHaveBeenCalledWith(10.5);

    // Context menu triggers fresh re-translate
    act(() => {
      firstLineEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(onRetranslate).toHaveBeenCalledTimes(1);
  });

  it('keeps upstream <am-lyrics> active when Griffin overlays are OFF and switches to GriffinLyricsView when Translate is toggled ON', async () => {
    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    mockGetStatus.mockResolvedValue({ hasKey: true, keyRejected: false, modelGone: false, persistError: null });
    mockTranslate.mockResolvedValue({
      ok: true,
      texts: ['닻을 올리는 걸 봐', '지금 당장', '바람을 타자'],
      sourceLanguage: 'ja',
      fromCache: false,
      kept: true,
      sonnetStandIn: false,
    });

    act(() => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={sampleLines}
          title="抜錨"
          artist="ナナホシ管弦楽団"
          full={false}
          trackId="ja-hybrid-1"
          paused={true}
        />,
      );
    });

    // When all 3 Griffin overlays are OFF, upstream <am-lyrics> is mounted and GriffinLyricsView is NOT
    expect(host.querySelector('am-lyrics')).not.toBeNull();
    expect(host.querySelector('[data-griffin-lyrics-view]')).toBeNull();
    // Japanese with kanji enables the ふ button
    expect(host.querySelector('button[aria-label="후리가나"]')).not.toBeNull();

    // Toggle Translate ON -> switches to <GriffinLyricsView> and renders translation
    const translateBtn = host.querySelector('button[aria-label="번역"]') as HTMLButtonElement;
    await act(async () => {
      translateBtn.click();
    });

    await vi.waitFor(() => {
      expect(host.querySelector('[data-griffin-lyrics-view]')).not.toBeNull();
      expect(host.querySelector('am-lyrics')).toBeNull();
      expect(host.querySelector('[data-griffin-translation]')?.textContent).toBe('닻을 올리는 걸 봐');
      expect(host.querySelector('[data-griffin-backing-translation]')?.textContent).toBe('지금 당장');
    });

    // Toggle Translate back OFF -> restores upstream <am-lyrics> cleanly
    await act(async () => {
      translateBtn.click();
    });
    expect(host.querySelector('am-lyrics')).not.toBeNull();
    expect(host.querySelector('[data-griffin-lyrics-view]')).toBeNull();
  });

  it('passes cacheOnly + claudeEnabled=false for furigana when Claude is disabled (P1-1)', async () => {
    useGriffinTranslationSettings.getState().setClaudeEnabled(false);

    act(() => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={sampleLines}
          title="抜錨"
          artist="ナナホシ管弦楽団"
          full={false}
          trackId="ja-furi-disabled"
          paused={true}
        />,
      );
    });

    const furiBtn = host.querySelector('button[aria-label="후리가나"]') as HTMLButtonElement;
    expect(furiBtn).not.toBeNull();
    await act(async () => {
      furiBtn.click();
    });

    await vi.waitFor(() => {
      expect(mockFurigana).toHaveBeenCalledTimes(1);
    });
    expect(mockFurigana.mock.calls[0]?.[0]).toMatchObject({
      claudeEnabled: false,
      cacheOnly: true,
    });
  });

  it('suppresses AI requests while transitioning and memoizes lines for SongMeaningModal across re-renders (P1-2)', async () => {
    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    useGriffinTranslationSettings.getState().setAutoTranslate(true);
    mockGetStatus.mockResolvedValue({ hasKey: true, keyRejected: false, modelGone: false, persistError: null });
    mockTranslate.mockResolvedValue({
      ok: true,
      texts: ['번역1', '번역배경', '번역2'],
      sourceLanguage: 'ja',
      fromCache: false,
    });
    mockExplainSong.mockResolvedValue({
      kind: 'ready',
      meaning: { summary: '요약', meaning: '해설', highlights: [], background: '', backgroundSources: [] },
      background: null,
    });

    // While transitioning=true, auto-translate must NOT send AI requests
    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={sampleLines}
          title="抜錨"
          artist="ナナホシ管弦楽団"
          full={false}
          trackId="ja-transition"
          paused={true}
          transitioning={true}
        />,
      );
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(mockTranslate).not.toHaveBeenCalled();

    // Once transition ends, open SongMeaningModal and re-render parent without changing lines
    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={sampleLines}
          title="抜錨"
          artist="ナナホシ管弦楽団"
          full={false}
          trackId="ja-transition"
          paused={true}
          transitioning={false}
        />,
      );
    });
    const meaningBtn = host.querySelector('button[aria-label="곡 해설"]') as HTMLButtonElement;
    await act(async () => {
      meaningBtn.click();
    });
    await vi.waitFor(() => {
      expect(mockExplainSong).toHaveBeenCalledTimes(1);
    });

    // Re-render LyricsView with toggled `noBlur` -> SongMeaningModal must NOT re-fetch
    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={sampleLines}
          title="抜錨"
          artist="ナナホシ管弦楽団"
          full={false}
          trackId="ja-transition"
          paused={true}
          noBlur={true}
          transitioning={false}
        />,
      );
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(mockExplainSong).toHaveBeenCalledTimes(1);
  });

  it('keys overlays by full lyrics hash, updates auto-translate bidirectionally, and consumes fresh flag once (P2-6)', async () => {
    useGriffinTranslationSettings.getState().setTranslationLanguage('ko');
    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    useGriffinTranslationSettings.getState().setAutoTranslate(true);
    mockGetStatus.mockResolvedValue({ hasKey: true, keyRejected: false, modelGone: false, persistError: null });
    mockTranslate.mockImplementation(async (req: { slots: Array<{ text: string }> }) => ({
      ok: true,
      texts: req.slots.map((s) => `TR:${s.text}`),
      sourceLanguage: 'ja',
      fromCache: false,
    }));

    const editionA: LyricLine[] = [line(1000, '抜錨を見て'), line(2000, '風に乗ろう')];
    const editionB: LyricLine[] = [line(1000, '抜錨を見て'), line(2000, '海へ出よう')]; // same 1st line & count, different 2nd line
    const koreanTrack: LyricLine[] = [
      line(1000, '이 밤 그날의 반딧불을 당신의 창 가까이 보낼게요'),
      line(2000, '음 사랑한다는 말이에요'),
    ];

    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={editionA}
          title="抜錨"
          artist="Eve"
          full={false}
          trackId="p2-6-track"
          paused={true}
        />,
      );
    });

    await vi.waitFor(() => {
      const trs = Array.from(host.querySelectorAll('[data-griffin-translation]')).map((el) => el.textContent);
      expect(trs).toEqual(['TR:抜錨を見て', 'TR:風に乗ろう']);
    });

    // Trigger one-shot fresh retranslate via context menu
    const firstLine = host.querySelector('[data-line-index="0"]') as HTMLElement;
    await act(async () => {
      firstLine.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(mockTranslate).toHaveBeenCalledTimes(2);
    });
    expect(mockTranslate.mock.calls[1]?.[0]).toMatchObject({ fresh: true });

    // Changing speech setting afterwards must NOT stay stuck on fresh=true
    await act(async () => {
      useGriffinTranslationSettings.getState().setTranslationSpeech('polite');
    });
    await vi.waitFor(() => {
      expect(mockTranslate).toHaveBeenCalledTimes(3);
    });
    expect(mockTranslate.mock.calls[2]?.[0]).toMatchObject({ fresh: false });

    // Switching to editionB (same trackId, same first line, same line count, changed 2nd line) must reset & re-translate
    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={editionB}
          title="抜錨"
          artist="Eve"
          full={false}
          trackId="p2-6-track"
          paused={true}
        />,
      );
    });
    await vi.waitFor(() => {
      const trs = Array.from(host.querySelectorAll('[data-griffin-translation]')).map((el) => el.textContent);
      expect(trs).toEqual(['TR:抜錨を見て', 'TR:海へ出よう']);
    });

    // Switching to a same-language Korean track with autoTranslate ON must turn translation OFF cleanly
    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={koreanTrack}
          title="밤편지"
          artist="아이유"
          full={false}
          trackId="ko-track"
          paused={true}
        />,
      );
    });
    await vi.waitFor(() => {
      expect(host.querySelector('am-lyrics')).not.toBeNull();
      expect(host.querySelector('[data-griffin-lyrics-view]')).toBeNull();
    });
  });

  it('never replays a consumed one-shot fresh translation or Claude reading when navigating A -> B -> A (P1-2 / B8)', async () => {
    useGriffinTranslationSettings.getState().setTranslationLanguage('ko');
    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    useGriffinTranslationSettings.getState().setAutoTranslate(true);
    mockGetStatus.mockResolvedValue({ hasKey: true, keyRejected: false, modelGone: false, persistError: null });
    mockTranslate.mockImplementation(async (req: { slots: Array<{ text: string }> }) => ({
      ok: true,
      texts: req.slots.map((s) => `TR:${s.text}`),
      sourceLanguage: 'ja',
      fromCache: false,
    }));
    mockReading.mockImplementation(async (req: { slots: Array<{ text: string }> }) => ({
      ok: true,
      texts: req.slots.map((s) => `RD:${s.text}`),
      sourceLanguage: 'ja',
      fromCache: false,
    }));

    const linesA: LyricLine[] = [line(1000, '抜錨を見て')];
    const linesB: LyricLine[] = [line(1000, '夜に駆ける')];

    // 1) Render song A -> initial cached translation (fresh: false)
    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={linesA}
          title="Song A"
          artist="Artist A"
          full={false}
          trackId="track-A"
          paused={true}
        />,
      );
    });
    await vi.waitFor(() => expect(mockTranslate).toHaveBeenCalledTimes(1));
    expect(mockTranslate.mock.calls[0]?.[0]).toMatchObject({ trackId: 'track-A', fresh: false });

    // 2) User manually triggers one-shot fresh translation AND one-shot Claude reading on A
    const translateBtn = host.querySelector('button[aria-label="번역"]') as HTMLButtonElement;
    const readingBtn = host.querySelector('button[aria-label="발음"]') as HTMLButtonElement;
    await act(async () => {
      translateBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      readingBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(mockTranslate).toHaveBeenCalledTimes(2);
      expect(mockReading).toHaveBeenCalledTimes(1);
    });
    expect(mockTranslate.mock.calls[1]?.[0]).toMatchObject({ trackId: 'track-A', fresh: true });
    expect(mockReading.mock.calls[0]?.[0]).toMatchObject({ trackId: 'track-A', fresh: true });

    // 3) Navigate to song B (same mounted <LyricsView>)
    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={linesB}
          title="Song B"
          artist="Artist B"
          full={false}
          trackId="track-B"
          paused={true}
        />,
      );
    });
    await vi.waitFor(() => expect(mockTranslate).toHaveBeenCalledTimes(3));
    expect(mockTranslate.mock.calls[2]?.[0]).toMatchObject({ trackId: 'track-B', fresh: false });

    // 4) Navigate BACK to song A -> must NOT replay fresh: true or forced Claude reading!
    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={linesA}
          title="Song A"
          artist="Artist A"
          full={false}
          trackId="track-A"
          paused={true}
        />,
      );
    });
    await vi.waitFor(() => expect(mockTranslate).toHaveBeenCalledTimes(4));
    expect(mockTranslate.mock.calls[3]?.[0]).toMatchObject({ trackId: 'track-A', fresh: false });
    await new Promise((r) => setTimeout(r, 20));
    // Forced Claude reading from previous visit to A was discarded and never replayed
    expect(mockReading).toHaveBeenCalledTimes(1);
  });

  it('closes SongMeaningModal immediately on crossfade track switch without transitioning=true and never fetches song B (P1-3 / B1)', async () => {
    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    mockExplainSong.mockResolvedValue({
      kind: 'ready',
      meaning: { summary: 'A 요약', meaning: 'A 해설', highlights: [], background: '', backgroundSources: [] },
      background: null,
    });

    const linesA: LyricLine[] = [line(1000, 'Song A lyric')];
    const linesB: LyricLine[] = [line(1000, 'Song B lyric')];

    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={linesA}
          title="Song A"
          artist="Artist A"
          full={false}
          trackId="crossfade-A"
          paused={false}
          transitioning={false}
        />,
      );
    });

    // Open SongMeaningModal on Song A
    const meaningBtn = host.querySelector('button[aria-label="곡 해설"]') as HTMLButtonElement;
    await act(async () => {
      meaningBtn.click();
    });
    await vi.waitFor(() => expect(mockExplainSong).toHaveBeenCalledTimes(1));
    expect(mockExplainSong.mock.calls[0]?.[0]).toMatchObject({ trackId: 'crossfade-A' });
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    // Immediate crossfade to Song B (transitioning stays false, <LyricsView> stays mounted)
    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={linesB}
          title="Song B"
          artist="Artist B"
          full={false}
          trackId="crossfade-B"
          paused={false}
          transitioning={false}
        />,
      );
    });
    await new Promise((r) => setTimeout(r, 25));
    // Modal must be unmounted and Song B must NEVER trigger explainSong
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(mockExplainSong).toHaveBeenCalledTimes(1);

    // Navigating back to Song A must NOT unexpectedly re-open the modal either
    await act(async () => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={linesA}
          title="Song A"
          artist="Artist A"
          full={false}
          trackId="crossfade-A"
          paused={false}
          transitioning={false}
        />,
      );
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(mockExplainSong).toHaveBeenCalledTimes(1);
  });
});
