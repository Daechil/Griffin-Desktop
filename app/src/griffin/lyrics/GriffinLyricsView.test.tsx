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

const { mockTranslate, mockGetStatus } = vi.hoisted(() => ({
  mockTranslate: vi.fn(),
  mockGetStatus: vi.fn(),
}));

vi.mock('@/desktop', () => ({
  desktop: {
    platform: 'win32',
    griffinClaude: {
      getStatus: (...args: unknown[]) => mockGetStatus(...args),
      translate: (...args: unknown[]) => mockTranslate(...args),
      reading: vi.fn().mockResolvedValue({ ok: false }),
      furigana: vi.fn().mockResolvedValue({ ok: false }),
      explainSong: vi.fn().mockResolvedValue({ kind: 'no_key' }),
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
    expect(host.querySelector('button[aria-label="Furigana"]')).not.toBeNull();

    // Toggle Translate ON -> switches to <GriffinLyricsView> and renders translation
    const translateBtn = host.querySelector('button[aria-label="Translate"]') as HTMLButtonElement;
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
});
