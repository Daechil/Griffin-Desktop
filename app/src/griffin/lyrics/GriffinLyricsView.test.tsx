// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { line, type LyricLine } from '@/lyrics/model';
import { useLyricsSettings } from '@/lyrics/settings';
import { setKaraokeOn, useKaraoke } from '@/playback/karaoke/store';
import { usePlayer } from '@/state/player';
import { GriffinLyricsView } from './GriffinLyricsView';
import type { GriffinLineOverlay } from './types';

// Mock @uimaxbai/am-lyrics side-effect import so happy-dom doesn't load Lit web component bundle
vi.mock('@uimaxbai/am-lyrics/am-lyrics.js', () => ({}));

const { mockTranslate, mockReading, mockGetStatus, mockFurigana, mockExplainSong, mockDesktop } = vi.hoisted(() => {
  const mockTranslate = vi.fn();
  const mockReading = vi.fn();
  const mockGetStatus = vi.fn();
  const mockFurigana = vi.fn();
  const mockExplainSong = vi.fn();
  const mockDesktop: {
    platform: string;
    windowControls?: { minimize: () => void; maximize: () => void; close: () => void };
    griffinClaude: Record<string, unknown>;
  } = {
    platform: 'win32',
    windowControls: undefined,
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
  };
  return { mockTranslate, mockReading, mockGetStatus, mockFurigana, mockExplainSong, mockDesktop };
});

vi.mock('@/desktop', () => ({
  desktop: mockDesktop,
}));

// Karaoke's session runs its model in a worker, which happy-dom has none of.
const karaoke = vi.hoisted(() => ({ started: 0 }));
vi.mock('@/playback/karaoke/session', () => ({
  startKaraoke: () => {
    karaoke.started++;
    return () => {};
  },
}));

vi.mock('@/lib/usePageTint', () => ({
  useIsDarkTheme: () => true,
}));

import { LyricsPanel, LyricsView } from '@/shell/LyricsPanel';
import { TIP_IDS } from '@/griffin/guide/firstRun';
import { useGuide } from '@/griffin/guide/guideStore';
import { resetTipsForTests } from '@/griffin/guide/tips';
import { useGriffinTranslationSettings } from './translationSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  mockDesktop.platform = 'win32';
  mockDesktop.windowControls = undefined;
  useLyricsSettings.setState({ offsetMs: 0 });
  useGriffinTranslationSettings.getState().reset();
  setKaraokeOn(false);
  useKaraoke.setState({ on: false, status: 'off', singable: null });
  usePlayer.setState({ nowPlaying: null, status: 'idle', automix: false, crossfadeSec: 0 });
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
    const meaningBtn = host.querySelector('button[aria-label="노래 해석"]') as HTMLButtonElement;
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
    const meaningBtn = host.querySelector('button[aria-label="노래 해석"]') as HTMLButtonElement;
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

  it('clears Windows/Linux side-panel window controls + ProviderPicker and offsets KaraokeNote (D-1)', async () => {
    const winControls = { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn() };
    mockDesktop.platform = 'win32';
    mockDesktop.windowControls = winControls;

    // 1. Windows side panel (!full): GriffinLyricsView uses pt-24 so status banner & Retranslate button stay below ProviderPicker
    act(() => {
      root.render(
        <GriffinLyricsView
          lines={sampleLines}
          overlays={sampleOverlays}
          trackId="d1-win"
          full={false}
          paused={true}
          isLightPanel={false}
          subLineSize={1}
          statusMessage="한국어 번역"
          onRetranslate={vi.fn()}
        />,
      );
    });
    const winView = host.querySelector('[data-griffin-lyrics-view]') as HTMLElement;
    expect(winView.className).toContain('pt-24');
    expect(winView.className).not.toContain('pt-14');

    // 2. macOS side panel: no top-11 window controls -> keeps pt-14
    mockDesktop.platform = 'darwin';
    act(() => {
      root.render(
        <GriffinLyricsView
          lines={sampleLines}
          overlays={sampleOverlays}
          trackId="d1-mac"
          full={false}
          paused={true}
          isLightPanel={false}
          subLineSize={1}
        />,
      );
    });
    const macView = host.querySelector('[data-griffin-lyrics-view]') as HTMLElement;
    expect(macView.className).toContain('pt-14');
    expect(macView.className).not.toContain('pt-24');

    // 3. Full-screen mode on Windows keeps pt-14 (ProviderPicker is in-flow above lyrics)
    mockDesktop.platform = 'win32';
    act(() => {
      root.render(
        <GriffinLyricsView
          lines={sampleLines}
          overlays={sampleOverlays}
          trackId="d1-full"
          full={true}
          paused={true}
          isLightPanel={false}
          subLineSize={1}
        />,
      );
    });
    const fullView = host.querySelector('[data-griffin-lyrics-view]') as HTMLElement;
    expect(fullView.className).toContain('pt-14');
    expect(fullView.className).not.toContain('pt-24');

    // 4. KaraokeNote inside LyricsPanel gets mt-11 in Windows side panel, and no mt-11 in full mode or on macOS
    if (!('fonts' in document) || !document.fonts) {
      Object.defineProperty(document, 'fonts', {
        configurable: true,
        value: { load: vi.fn().mockResolvedValue([]) },
      });
    }
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const lyricsSettings = useLyricsSettings.getState();
    const order = lyricsSettings.order.filter((id) => !lyricsSettings.disabled.includes(id)).join(',');
    const wordSyncedTtml =
      '<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="1.0" end="3.0"><span begin="1.0" end="2.0">抜錨</span> <span begin="2.0" end="3.0">を見て</span></p></div></body></tt>';
    qc.setQueryData(
      ['lyrics', 'karaoke-1', '抜錨', 'ナナホシ管弦楽団', null, 200, null, null, order, lyricsSettings.preferSyllables],
      {
        source: 'apple',
        ttml: wordSyncedTtml,
        lines: sampleLines,
      },
    );
    usePlayer.setState({
      nowPlaying: {
        videoId: 'karaoke-1',
        title: '抜錨',
        artist: 'ナナホシ管弦楽団',
        artworkUrl: null,
        durationSec: 200,
        streamInfo: null,
        stream: null,
      },
      status: 'playing',
      automix: true,
      crossfadeSec: 0,
    });
    karaoke.started = 0;
    useKaraoke.setState({ on: true, status: 'failed', singable: 'karaoke-1' });
    await vi.waitFor(() => expect(karaoke.started).toBe(1));

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <LyricsPanel variant="panel" paused={true} />
        </QueryClientProvider>,
      );
    });
    const winNote = host.querySelector('p[role="status"]') as HTMLElement | null;
    expect(winNote).not.toBeNull();
    expect(winNote!.className).toContain('mt-11');

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <LyricsPanel variant="full" paused={true} />
        </QueryClientProvider>,
      );
    });
    const fullNote = host.querySelector('p[role="status"]') as HTMLElement | null;
    expect(fullNote).not.toBeNull();
    expect(fullNote!.className).not.toContain('mt-11');

    mockDesktop.platform = 'darwin';
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <LyricsPanel variant="panel" paused={true} />
        </QueryClientProvider>,
      );
    });
    const macNote = host.querySelector('p[role="status"]') as HTMLElement | null;
    expect(macNote).not.toBeNull();
    expect(macNote!.className).not.toContain('mt-11');
  });

  // GRIFFIN: one-time tips
  it('points a tip at the translate button, keeping the buttons in sight meanwhile', () => {
    useGuide.setState({ phase: 'closed', closedTips: [] });
    resetTipsForTests();
    act(() => root.render(<LyricsView ttml="<tt></tt>" lines={sampleLines} title="t" artist="a" full={false} trackId="tip" paused={true} />));
    const capsule = host.querySelector<HTMLElement>('[data-lyrics-capsule]')!;
    const button = capsule.querySelector<HTMLElement>('button[aria-label="번역"]')!;
    expect(capsule.querySelector('[data-tip=lyrics_translate]')).not.toBeNull();
    expect(capsule.hasAttribute('data-tipped')).toBe(true);
    expect(button.className).toContain('ring-key');
    act(() => useGuide.getState().closeTip('lyrics_translate'));
    expect(capsule.querySelector('[data-tip]')).toBeNull();
    expect(capsule.hasAttribute('data-tipped')).toBe(false);
    expect(button.className).not.toContain('ring-key');
    useGuide.setState({ closedTips: [...TIP_IDS] });
  });

  it('lifts the floating AI capsule to bottom-16 only in darkSurface video overlay without affecting normal layouts (D-2)', async () => {
    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    mockGetStatus.mockResolvedValue({ hasKey: true, keyRejected: false, modelGone: false, persistError: null });
    mockTranslate.mockResolvedValue({
      ok: true,
      texts: ['닻을 올리는 걸 봐', '지금 당장', '바람을 타자'],
      sourceLanguage: 'ja',
      fromCache: false,
    });

    // Normal side panel keeps bottom-4 & pb-24
    act(() => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={sampleLines}
          title="抜錨"
          artist="ナナホシ管弦楽団"
          full={false}
          darkSurface={false}
          trackId="d2-panel"
          paused={true}
        />,
      );
    });
    const panelCapsule = host.querySelector('[data-lyrics-capsule]') as HTMLElement;
    expect(panelCapsule.className).toContain('bottom-4');
    expect(panelCapsule.className).not.toContain('bottom-16');

    // Normal full-screen keeps bottom-4
    act(() => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={sampleLines}
          title="抜錨"
          artist="ナナホシ管弦楽団"
          full={true}
          darkSurface={false}
          trackId="d2-full"
          paused={true}
        />,
      );
    });
    const fullCapsule = host.querySelector('[data-lyrics-capsule]') as HTMLElement;
    expect(fullCapsule.className).toContain('bottom-4');
    expect(fullCapsule.className).not.toContain('bottom-16');

    // Full-screen video overlay (darkSurface) lifts capsule to bottom-16 & expands GriffinLyricsView bottom padding to pb-32
    mockDesktop.platform = 'win32';
    mockDesktop.windowControls = { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn() };
    act(() => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={sampleLines}
          title="抜錨"
          artist="ナナホシ管弦楽団"
          full={false}
          darkSurface={true}
          trackId="d2-video"
          paused={true}
        />,
      );
    });
    const videoCapsule = host.querySelector('[data-lyrics-capsule]') as HTMLElement;
    expect(videoCapsule.className).toContain('bottom-16');
    expect(videoCapsule.className).not.toContain('bottom-4');

    const translateBtn = host.querySelector('button[aria-label="번역"]') as HTMLButtonElement;
    await act(async () => {
      translateBtn.click();
    });
    await vi.waitFor(() => {
      const view = host.querySelector('[data-griffin-lyrics-view]') as HTMLElement | null;
      expect(view).not.toBeNull();
      expect(view!.className).toContain('pb-32');
      // Video overlay uses flushTop ProviderPicker (top-2), so it should NOT add pt-24
      expect(view!.className).toContain('pt-14');
      expect(view!.className).not.toContain('pt-24');
    });
  });

  it('applies top/bottom fade mask-image with -webkit-mask-image only in full mode on GriffinLyricsView (D-3)', () => {
    act(() => {
      root.render(
        <GriffinLyricsView
          lines={sampleLines}
          overlays={sampleOverlays}
          trackId="d3-full"
          full={true}
          paused={true}
          isLightPanel={false}
          subLineSize={1}
        />,
      );
    });
    const fullView = host.querySelector('[data-griffin-lyrics-view]') as HTMLElement;
    expect(fullView.className).toContain('[mask-image:linear-gradient(180deg,transparent_0px,#000_48px,#000_calc(100%-88px),transparent_100%)]');
    expect(fullView.className).toContain('[-webkit-mask-image:linear-gradient(180deg,transparent_0px,#000_48px,#000_calc(100%-88px),transparent_100%)]');

    act(() => {
      root.render(
        <GriffinLyricsView
          lines={sampleLines}
          overlays={sampleOverlays}
          trackId="d3-panel"
          full={false}
          paused={true}
          isLightPanel={false}
          subLineSize={1}
        />,
      );
    });
    const panelView = host.querySelector('[data-griffin-lyrics-view]') as HTMLElement;
    expect(panelView.className).not.toContain('mask-image');
  });

  it('dispatches translation, reading, furigana, and song meaning with selected Gemini 3.5 Flash-Lite provider and renders Gemini attribution & tooltip (P1-02, P2-08)', async () => {
    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    useGriffinTranslationSettings.getState().setAiProvider('gemini');
    useGriffinTranslationSettings.getState().setGeminiModel('gemini-3.5-flash-lite');
    mockGetStatus.mockResolvedValue({ hasKey: true, keyRejected: false, modelGone: false, persistError: null });
    mockTranslate.mockResolvedValue({
      ok: true,
      texts: ['닻을 올리는 걸 봐', '지금 당장', '바람을 타자'],
      sourceLanguage: 'ja',
      fromCache: false,
      kept: true,
      provider: 'gemini',
    });
    mockFurigana.mockResolvedValue({
      ok: true,
      texts: ['{抜錨|ばつびょう}を{見|み}て', '{今|いま}すぐ', '{風|かぜ}に{乗|の}ろう'],
      sourceLanguage: 'ja',
      fromCache: false,
      provider: 'gemini',
    });
    mockExplainSong.mockResolvedValue({
      kind: 'ready',
      provider: 'gemini',
      meaning: {
        summary: 'Gemini 요약이에요.',
        meaning: 'Gemini가 분석한 가사 해설이에요.',
        highlights: [],
        background: '',
        backgroundSources: [],
      },
      background: null,
    });

    act(() => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={sampleLines}
          title="抜錨"
          artist="ナナホシ管弦楽団"
          full={false}
          trackId="ja-gemini-1"
          paused={true}
        />,
      );
    });

    // P2-08: Pronunciation tooltip reflects active provider (Gemini, not hardcoded Claude)
    const pronounceBtn = host.querySelector('button[aria-label="발음"]') as HTMLButtonElement;
    expect(pronounceBtn.title).toContain('Gemini');
    expect(pronounceBtn.title).not.toContain('Claude');

    // Trigger translation with Gemini
    const translateBtn = host.querySelector('button[aria-label="번역"]') as HTMLButtonElement;
    await act(async () => {
      translateBtn.click();
    });
    await vi.waitFor(() => {
      expect(mockTranslate).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[data-griffin-engine-badge]')?.textContent).toBe('Gemini 번역');
    });
    expect(mockGetStatus).toHaveBeenCalledWith('gemini');
    expect(mockTranslate.mock.calls[0]?.[0]).toMatchObject({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
    });

    // Trigger furigana with Gemini
    const furiBtn = host.querySelector('button[aria-label="후리가나"]') as HTMLButtonElement;
    await act(async () => {
      furiBtn.click();
    });
    await vi.waitFor(() => {
      expect(mockFurigana).toHaveBeenCalledTimes(1);
    });
    expect(mockFurigana.mock.calls[0]?.[0]).toMatchObject({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
    });

    // Open SongMeaningModal with Gemini -> verifies provider arg & Gemini badge/attribution
    const meaningBtn = host.querySelector('button[aria-label="노래 해석"]') as HTMLButtonElement;
    await act(async () => {
      meaningBtn.click();
    });
    await vi.waitFor(() => {
      expect(mockExplainSong).toHaveBeenCalledTimes(1);
      expect(document.body.querySelector('[data-meaning-provider-badge]')?.textContent).toBe('Gemini');
    });
    expect(mockExplainSong.mock.calls[0]?.[0]).toMatchObject({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
    });
    expect(document.body.textContent).toContain('Gemini가 가사를 바탕으로 쓴 해석이에요.');
  });

  it('scopes overlays & engine badges by (provider, model) and clears engine on same-language responses while preserving toggles (P2-06)', async () => {
    useGriffinTranslationSettings.getState().setTranslationLanguage('ko');
    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    useGriffinTranslationSettings.getState().setAiProvider('claude');
    mockGetStatus.mockResolvedValue({ hasKey: true, keyRejected: false, modelGone: false, persistError: null });

    let resolveGemini!: (v: unknown) => void;
    const geminiPending = new Promise((r) => {
      resolveGemini = r;
    });
    mockTranslate
      .mockResolvedValueOnce({
        ok: true,
        texts: ['클로드 번역 1', '클로드 배경', '클로드 번역 2'],
        sourceLanguage: 'ja',
        fromCache: false,
        provider: 'claude',
      })
      .mockReturnValueOnce(geminiPending);

    act(() => {
      root.render(
        <LyricsView
          ttml="<tt></tt>"
          lines={sampleLines}
          title="抜錨"
          artist="ナナホシ管弦楽団"
          full={false}
          trackId="ja-p2-06"
          paused={true}
        />,
      );
    });

    const translateBtn = host.querySelector('button[aria-label="번역"]') as HTMLButtonElement;
    await act(async () => {
      translateBtn.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-griffin-translation]')?.textContent).toBe('클로드 번역 1');
      expect(host.querySelector('[data-griffin-engine-badge]')?.textContent).toBe('Claude 번역');
    });

    // Switch provider to Gemini while translation toggle stays ON -> old Claude overlay & badge MUST vanish immediately!
    await act(async () => {
      useGriffinTranslationSettings.getState().setAiProvider('gemini');
    });
    expect(host.querySelector('[data-griffin-lyrics-view]')).not.toBeNull(); // Toggle preserved!
    expect(host.querySelector('[data-griffin-translation]')).toBeNull();
    expect(host.querySelector('[data-griffin-engine-badge]')).toBeNull();

    // Resolve Gemini with same-language ('ko') -> engine & badge stay cleared (no stale badge!)
    await act(async () => {
      resolveGemini({
        ok: true,
        texts: ['抜錨を見て', '今すぐ', '風に乗ろう'],
        sourceLanguage: 'ko',
        fromCache: false,
        provider: 'gemini',
      });
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('이미 번역 대상 언어로 된 가사예요');
    });
    expect(host.querySelector('[data-griffin-translation]')).toBeNull();
    expect(host.querySelector('[data-griffin-engine-badge]')).toBeNull();
  });
});
