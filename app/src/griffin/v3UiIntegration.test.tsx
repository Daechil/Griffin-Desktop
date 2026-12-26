// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LosslessNotice, LosslessSnapshot } from './lossless/types';
import type {
  ClaudeCacheStats,
  ClaudeKeySaveError,
  ClaudeStatus,
  ClaudeTranslateResponse,
  ClaudeUsageSnapshot,
  GriffinLyricsState,
  SongMeaningResult,
} from './lyrics/types';

// Install mocked `window.bitchordDesktop` BEFORE importing `@/desktop`, `@/config`, or any component,
// so the real `@/desktop` and `@/config` modules bind to it with zero live network calls.
const mocks = vi.hoisted(() => {
  const settingsGet = vi.fn().mockResolvedValue({ closeToTray: true, language: 'ko' });
  const settingsSet = vi.fn().mockImplementation(async (patch: Record<string, unknown>) => ({
    closeToTray: true,
    language: 'ko',
    ...patch,
  }));

  let losslessChangeCb: ((snapshot: LosslessSnapshot) => void) | null = null;
  let losslessNoticeCb: ((notice: LosslessNotice) => void) | null = null;

  const griffinLossless = {
    snapshot: vi.fn<() => Promise<LosslessSnapshot | null>>().mockResolvedValue(null),
    setEnabled: vi.fn().mockResolvedValue(null),
    setAutoVerify: vi.fn().mockResolvedValue(null),
    setAuthMode: vi.fn().mockResolvedValue(null),
    verify: vi.fn().mockResolvedValue(null),
    verifyAll: vi.fn().mockResolvedValue(null),
    retryVerify: vi.fn().mockResolvedValue(null),
    cancelVerify: vi.fn().mockResolvedValue(null),
    reopenBrowser: vi.fn().mockResolvedValue(true),
    copyRelayUrl: vi.fn().mockResolvedValue(true),
    renewNow: vi.fn().mockResolvedValue(Date.now() + 3_600_000),
    notifyWindowFocus: vi.fn().mockResolvedValue(undefined),
    search: vi.fn().mockResolvedValue([]),
    stream: vi.fn().mockResolvedValue(null),
    onChange: vi.fn((cb: (snapshot: LosslessSnapshot) => void) => {
      losslessChangeCb = cb;
      return () => {
        if (losslessChangeCb === cb) losslessChangeCb = null;
      };
    }),
    onNotice: vi.fn((cb: (notice: LosslessNotice) => void) => {
      losslessNoticeCb = cb;
      return () => {
        if (losslessNoticeCb === cb) losslessNoticeCb = null;
      };
    }),
  };

  const griffinClaude = {
    getStatus: vi.fn<(provider?: string, model?: string) => Promise<ClaudeStatus>>(),
    setEnabled: vi.fn<(enabled: boolean) => Promise<boolean>>().mockResolvedValue(true),
    setActiveConfig: vi.fn<(config: unknown) => Promise<unknown>>().mockResolvedValue(null),
    setApiKey: vi.fn<(key: string, provider?: string) => Promise<{ ok: boolean; error?: ClaudeKeySaveError; status: ClaudeStatus }>>(),
    clearApiKey: vi.fn<(provider?: string) => Promise<ClaudeStatus>>(),
    clearKeyRejection: vi.fn<(provider?: string) => Promise<ClaudeStatus>>(),
    getUsage: vi.fn<() => Promise<ClaudeUsageSnapshot>>(),
    setMonthlyLimit: vi.fn<(limitUsd: number) => Promise<ClaudeUsageSnapshot>>(),
    setGeminiFreeTier: vi.fn<(freeTier: boolean) => Promise<ClaudeUsageSnapshot>>(),
    resetUsage: vi.fn<(provider?: string) => Promise<ClaudeUsageSnapshot>>(),
    getDiagnostics: vi.fn().mockResolvedValue([]),
    clearDiagnostics: vi.fn().mockResolvedValue(undefined),
    getCacheStats: vi.fn<() => Promise<ClaudeCacheStats>>(),
    clearCache: vi.fn().mockResolvedValue({ files: 0, bytes: 0 }),
    translate: vi.fn().mockResolvedValue({ ok: false }),
    reading: vi.fn().mockResolvedValue({ ok: false }),
    furigana: vi.fn().mockResolvedValue({ ok: false }),
    ensureBackground: vi.fn().mockResolvedValue(null),
    getStoredBackground: vi.fn().mockResolvedValue(null),
    explainSong: vi.fn<() => Promise<SongMeaningResult>>(),
    nativeName: vi.fn().mockResolvedValue({ kind: 'not_foreign' }),
  };

  const mockDesktop = {
    platform: 'win32',
    settings: { get: settingsGet, set: settingsSet },
    griffinLossless,
    griffinClaude,
  };

  (window as unknown as { bitchordDesktop?: typeof mockDesktop }).bitchordDesktop = mockDesktop;

  return {
    settingsGet,
    settingsSet,
    griffinLossless,
    griffinClaude,
    emitLosslessChange: (snapshot: LosslessSnapshot) => losslessChangeCb?.(snapshot),
    emitLosslessNotice: (notice: LosslessNotice) => losslessNoticeCb?.(notice),
  };
});

vi.mock('@uimaxbai/am-lyrics/am-lyrics.js', () => ({}));

vi.mock('@/extension/useExtension', () => ({
  useExtension: () => ({ state: 'missing' as const }),
}));

import { setLocale } from '@/i18n';
import AppearanceSettingsPage from '@/pages/AppearanceSettingsPage';
import { FullScreenPlayer } from '@/shell/FullScreenPlayer';
import { usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { BuiltInLosslessSection } from './lossless/BuiltInLosslessSection';
import { resetLosslessStoreForTest, useGriffinLossless } from './lossless/losslessStore';
import { LosslessVerifyHost } from './lossless/LosslessVerifyHost';
import { ClaudeSettingsSection } from './lyrics/ClaudeSettingsSection';
import { SongMeaningModal } from './lyrics/SongMeaningModal';
import { resolveTargetLanguage, useGriffinTranslationSettings } from './lyrics/translationSettings';
import { useGriffinLyrics } from './lyrics/useGriffinLyrics';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function findButton(container: ParentNode, exactText: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll('button')).find(
    (el) => el.textContent?.trim() === exactText,
  );
  if (!btn) {
    throw new Error(`Button with text "${exactText}" not found`);
  }
  return btn;
}

function makeLosslessSnapshot(overrides: Partial<LosslessSnapshot> = {}): LosslessSnapshot {
  const expiresAtMs = Date.now() + 2 * 60 * 60 * 1000;
  return {
    autoVerify: true,
    authMode: 'external',
    lastPersistError: 'OS secure storage unavailable; previous session preserved',
    providers: {
      tidal: {
        id: 'tidal',
        label: 'Tidal',
        enabled: true,
        priority: 0,
        verified: true,
        expired: false,
        expiresAtMs,
        suppressed: false,
      },
      qobuz: {
        id: 'qobuz',
        label: 'Qobuz',
        enabled: true,
        priority: 1,
        verified: false,
        expired: false,
        expiresAtMs: null,
        suppressed: false,
      },
    },
    pending: null,
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  setLocale('ko');
  useGriffinTranslationSettings.getState().reset();
  resetLosslessStoreForTest(null);

  mocks.settingsGet.mockClear();
  mocks.settingsSet.mockClear();
  for (const fn of Object.values(mocks.griffinLossless)) {
    if ('mockClear' in fn) fn.mockClear();
  }
  for (const fn of Object.values(mocks.griffinClaude)) {
    if ('mockClear' in fn) fn.mockClear();
  }

  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  usePlayer.setState({ nowPlaying: null, status: 'idle', showNerdStats: false });
  useUi.setState({ fullScreen: false, fullScreenPhase: 'closed', fullScreenPanel: null });
  setLocale('ko');
  localStorage.clear();
});

describe('Griffin v3 cross-feature Korean/English UI integration', () => {
  it('switches AppearanceSettingsPage between Korean 해요체 and English and syncs Phase 4 target language', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <AppearanceSettingsPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // Starts in Korean 해요체
    expect(host.textContent).toContain('화면 및 모양');
    expect(host.textContent).toContain('언어');
    expect(host.textContent).toContain('화면, 트레이, 작업 표시줄에 바로 적용돼요.');
    expect(host.textContent).toContain('다크');
    expect(document.documentElement.lang).toBe('ko');
    expect(resolveTargetLanguage('')).toBe('ko');

    // Switch to English via the language radio pill
    const koRadioGroup = host.querySelector('[role="radiogroup"][aria-label="언어"]')!;
    const enRadio = findButton(koRadioGroup, 'English');
    await act(async () => {
      enRadio.click();
    });

    expect(host.textContent).toContain('Appearance');
    expect(host.textContent).toContain('Language');
    expect(host.textContent).toContain('Applies right away across screens, tray, and taskbar.');
    expect(host.textContent).toContain('Dark');
    expect(document.documentElement.lang).toBe('en');
    expect(mocks.settingsSet).toHaveBeenCalledWith({ language: 'en' });
    expect(resolveTargetLanguage('')).toBe('en');

    // Switch back to Korean
    const enRadioGroup = host.querySelector('[role="radiogroup"][aria-label="Language"]')!;
    const koRadio = findButton(enRadioGroup, '한국어');
    await act(async () => {
      koRadio.click();
    });

    expect(host.textContent).toContain('화면 및 모양');
    expect(host.textContent).toContain('화면, 트레이, 작업 표시줄에 바로 적용돼요.');
    expect(document.documentElement.lang).toBe('ko');
    expect(mocks.settingsSet).toHaveBeenCalledWith({ language: 'ko' });
    expect(resolveTargetLanguage('')).toBe('ko');
  });

  it('renders BuiltInLosslessSection & LosslessVerifyHost in Korean and dispatches mocked griffinLossless IPCs', async () => {
    const initialSnapshot = makeLosslessSnapshot();
    mocks.griffinLossless.snapshot.mockResolvedValue(initialSnapshot);
    mocks.griffinLossless.setEnabled.mockResolvedValue(initialSnapshot);
    mocks.griffinLossless.setAutoVerify.mockResolvedValue({ ...initialSnapshot, autoVerify: false });
    mocks.griffinLossless.verify.mockResolvedValue(initialSnapshot);
    mocks.griffinLossless.verifyAll.mockResolvedValue(initialSnapshot);
    mocks.griffinLossless.cancelVerify.mockResolvedValue({ ...initialSnapshot, pending: null });
    mocks.griffinLossless.retryVerify.mockResolvedValue(initialSnapshot);

    useGriffinLossless.setState({ loaded: true, snapshot: initialSnapshot });

    await act(async () => {
      root.render(
        <>
          <BuiltInLosslessSection />
          <LosslessVerifyHost />
        </>,
      );
    });

    // Verified expiry timestamp, unverified provider status, localized persistError, and buttons
    expect(host.textContent).toContain('내장 무손실 음원');
    expect(host.textContent).toContain('Tidal');
    expect(host.textContent).toContain('인증됨 · ');
    expect(host.textContent).toContain('까지');
    expect(host.textContent).toContain('Qobuz');
    expect(host.textContent).toContain('인증 필요 · 다음에 앱을 열 때 다시 안내해요');
    expect(host.textContent).toContain('보안 저장소 경고: OS 보안 저장소를 사용할 수 없어서 기존 세션을 유지했어요.');
    expect(host.textContent).not.toContain('OS secure storage unavailable');

    // Click Renew Now (Tidal), Verify (Qobuz), Verify Both, and toggle Tidal & Auto re-verify
    await act(async () => {
      findButton(host, '지금 갱신').click();
    });
    expect(mocks.griffinLossless.renewNow).toHaveBeenCalledWith('tidal');

    await act(async () => {
      findButton(host, '인증').click();
    });
    expect(mocks.griffinLossless.verify).toHaveBeenCalledWith('qobuz');

    await act(async () => {
      findButton(host, 'Tidal + Qobuz 한 번에 인증').click();
    });
    expect(mocks.griffinLossless.verifyAll).toHaveBeenCalledTimes(1);

    const tidalSwitch = host.querySelector('input[aria-label="Tidal 사용"]') as HTMLInputElement;
    await act(async () => {
      tidalSwitch.click();
    });
    expect(mocks.griffinLossless.setEnabled).toHaveBeenCalledWith('tidal', false);

    const autoVerifyLabel = Array.from(host.querySelectorAll('label')).find((el) =>
      el.textContent?.includes('만료 시 자동 재인증'),
    )!;
    const autoVerifySwitch = autoVerifyLabel.querySelector('input[type="checkbox"], [role="switch"]') as HTMLElement;
    await act(async () => {
      autoVerifySwitch.click();
    });
    expect(mocks.griffinLossless.setAutoVerify).toHaveBeenCalledWith(false);

    // Push pending verification snapshot into LosslessVerifyHost (WAITING_BROWSER)
    await act(async () => {
      useGriffinLossless.setState({
        loaded: true,
        snapshot: makeLosslessSnapshot({
          pending: {
            providerId: 'qobuz',
            label: 'Qobuz',
            stage: 'WAITING_BROWSER',
            authMode: 'external',
            hasRelayUrl: true,
            error: null,
            queueIndex: 1,
            queueTotal: 2,
            attemptId: 1,
          },
        }),
      });
    });

    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('(1/2) Qobuz 인증');
    expect(dialog.textContent).toContain(
      '브라우저에서 Cloudflare 확인을 마쳐 주세요. 완료되면 Griffin이 자동으로 이어받아요.',
    );

    await act(async () => {
      findButton(dialog, '링크 복사').click();
    });
    expect(mocks.griffinLossless.copyRelayUrl).toHaveBeenCalledTimes(1);

    await act(async () => {
      findButton(dialog, '브라우저 다시 열기').click();
    });
    expect(mocks.griffinLossless.reopenBrowser).toHaveBeenCalledTimes(1);

    await act(async () => {
      findButton(dialog, '취소').click();
    });
    expect(mocks.griffinLossless.cancelVerify).toHaveBeenCalledTimes(1);

    // Error state in LosslessVerifyHost exposes localized Retry action
    await act(async () => {
      useGriffinLossless.setState({
        loaded: true,
        snapshot: makeLosslessSnapshot({
          pending: {
            providerId: 'qobuz',
            label: 'Qobuz',
            stage: 'WAITING_BROWSER',
            authMode: 'external',
            hasRelayUrl: false,
            error: 'Verification timed out',
            queueIndex: 1,
            queueTotal: 1,
            attemptId: 2,
          },
        }),
      });
    });

    const retryDialog = document.body.querySelector('[role="dialog"]')!;
    expect(retryDialog.textContent).toContain('Verification timed out');
    await act(async () => {
      findButton(retryDialog, '다시 시도').click();
    });
    expect(mocks.griffinLossless.retryVerify).toHaveBeenCalledTimes(1);
  });

  it('switches the verification place in settings and shows in-app copy with a browser fallback', async () => {
    const inApp = makeLosslessSnapshot({ authMode: 'in-app' });
    mocks.griffinLossless.snapshot.mockResolvedValue(inApp);
    mocks.griffinLossless.setAuthMode.mockImplementation(async (authMode: LosslessSnapshot['authMode']) => ({
      ...inApp,
      authMode,
    }));
    useGriffinLossless.setState({ loaded: true, snapshot: inApp });
    await act(async () => {
      root.render(
        <>
          <BuiltInLosslessSection />
          <LosslessVerifyHost />
        </>,
      );
    });

    const externalSwitch = () =>
      Array.from(host.querySelectorAll('label'))
        .find((el) => el.textContent?.includes('외부 브라우저에서 인증'))!
        .querySelector('input[type="checkbox"], [role="switch"]') as HTMLInputElement;
    expect(host.textContent).toContain('기본은 외부 브라우저예요. 끄면 앱 안의 인증 창을 쓰고, 인증이 끝나면 창이 자동으로 닫혀요.');
    expect(externalSwitch().checked).toBe(false);
    await act(async () => externalSwitch().click());
    expect(mocks.griffinLossless.setAuthMode).toHaveBeenLastCalledWith('external');
    expect(externalSwitch().checked).toBe(true);
    await act(async () => externalSwitch().click());
    expect(mocks.griffinLossless.setAuthMode).toHaveBeenLastCalledWith('in-app');

    const showPending = async (pending: Partial<NonNullable<LosslessSnapshot['pending']>>) => {
      await act(async () => {
        useGriffinLossless.setState({
          snapshot: {
            ...inApp,
            pending: {
              providerId: 'qobuz',
              label: 'Qobuz',
              stage: 'WAITING_BROWSER',
              authMode: 'in-app',
              hasRelayUrl: true,
              error: null,
              queueIndex: 1,
              queueTotal: 1,
              attemptId: 1,
              ...pending,
            },
          },
        });
      });
      return document.body.querySelector('[role="dialog"]')!;
    };
    const buttons = (dialog: Element) => Array.from(dialog.querySelectorAll('button')).map((b) => b.textContent?.trim());

    const waiting = await showPending({});
    expect(waiting.textContent).toContain('인증 창에서 Cloudflare 확인을 마쳐 주세요. 완료되면 창이 자동으로 닫혀요.');
    expect(buttons(waiting)).toEqual(['취소', '외부 브라우저로 열기']);
    await act(async () => findButton(waiting, '외부 브라우저로 열기').click());
    expect(mocks.griffinLossless.reopenBrowser).toHaveBeenCalledTimes(1);

    // Window closed or failed: only the error, with both ways to go on.
    const failed = await showPending({ hasRelayUrl: false, error: '인증 창이 닫혔어요' });
    expect(failed.textContent).toContain('인증 창이 닫혔어요');
    expect(failed.textContent).not.toContain('확인을 마쳐 주세요');
    expect(buttons(failed)).toEqual(['취소', '외부 브라우저로 열기', '다시 시도']);

    // A grant is being saved: nothing left to switch.
    expect(buttons(await showPending({ stage: 'EXCHANGING' }))).toEqual(['취소']);

    // English copy
    await act(async () => setLocale('en'));
    const english = await showPending({});
    expect(english.textContent).toContain('Complete the Cloudflare check in the verification window.');
    expect(buttons(english)).toEqual(['Cancel', 'Open in browser']);
    expect(host.textContent).toContain('Verify in external browser');
    expect(host.textContent).toContain('Your external browser is the default.');
  });

  it('keeps Claude API keys out of DOM in ClaudeSettingsSection and wires localized budget/key IPCs', async () => {
    const STORED_SECRET_SENTINEL = 'sk-ant-api03-SECRET-NEVER-IN-DOM';

    const initialStatus: ClaudeStatus = {
      hasKey: true,
      keyRejected: false,
      modelGone: false,
      persistError: 'Failed to encrypt Claude API key',
    };
    const initialUsage: ClaudeUsageSnapshot = {
      month: '2026-12',
      inputByModel: { 'claude-haiku-5-5': 12000 },
      outputByModel: { 'claude-haiku-5-5': 3400 },
      previousMonthUsd: 1.25,
      inputTokens: 12000,
      outputTokens: 3400,
      estimatedUsd: 1.5,
      monthlyLimitUsd: 5,
      overBudget: false,
    };
    const initialCache: ClaudeCacheStats = {
      cacheFiles: 2,
      cacheBytes: 2048,
      keptFiles: 4,
      keptBytes: 4096,
      meaningFiles: 3,
      meaningBytes: 1024,
      backgroundFiles: 2,
      backgroundBytes: 512,
    };

    mocks.griffinClaude.getStatus.mockResolvedValue(initialStatus);
    mocks.griffinClaude.getUsage.mockResolvedValue(initialUsage);
    mocks.griffinClaude.getCacheStats.mockResolvedValue(initialCache);
    mocks.griffinClaude.setApiKey.mockResolvedValue({
      ok: true,
      status: { hasKey: true, keyRejected: false, modelGone: false, persistError: null },
    });
    mocks.griffinClaude.clearApiKey.mockResolvedValue({
      hasKey: false,
      keyRejected: false,
      modelGone: false,
      persistError: null,
    });
    mocks.griffinClaude.setMonthlyLimit.mockImplementation(async (limitUsd: number) => ({
      ...initialUsage,
      monthlyLimitUsd: limitUsd,
    }));
    mocks.griffinClaude.resetUsage.mockResolvedValue({
      ...initialUsage,
      inputTokens: 0,
      outputTokens: 0,
      estimatedUsd: 0,
    });

    await act(async () => {
      root.render(<ClaudeSettingsSection />);
    });

    await vi.waitFor(() => {
      expect(host.textContent).toContain('암호화되어 저장됨');
      expect(host.textContent).toContain('2026-12: $1.50 / $5.00');
    });

    // Security invariant: raw stored API key is NEVER rendered in DOM or input value
    const keyInput = host.querySelector('input[aria-label="Anthropic API 키"]') as HTMLInputElement;
    expect(keyInput.type).toBe('password');
    expect(keyInput.value).toBe('');
    expect(host.innerHTML).not.toContain(STORED_SECRET_SENTINEL);
    expect(document.body.innerHTML).not.toContain(STORED_SECRET_SENTINEL);

    // Localized Korean persistError & monthly budget display
    expect(host.textContent).toContain('Claude API 키를 암호화하지 못해서 기존 키를 유지했어요.');
    expect(host.textContent).not.toContain('Failed to encrypt Claude API key');
    expect(host.textContent).toContain('지난달: $1.25');

    // Save new key -> calls griffinClaude.setApiKey and clears password input
    await act(async () => {
      setInputValue(keyInput, 'sk-ant-replacement-test-key');
    });
    await act(async () => {
      findButton(host, '저장').click();
    });
    expect(mocks.griffinClaude.setApiKey).toHaveBeenCalledWith('sk-ant-replacement-test-key');
    expect(keyInput.value).toBe('');

    // Clear key -> calls griffinClaude.clearApiKey and updates status label
    await act(async () => {
      findButton(host, '지우기').click();
    });
    expect(mocks.griffinClaude.clearApiKey).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('설정 안 됨');

    // Monthly USD budget save & reset
    const limitInput = host.querySelector('input[aria-label="월간 USD 예산 한도"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(limitInput, '8');
    });
    await act(async () => {
      findButton(host, '한도 저장').click();
    });
    expect(mocks.griffinClaude.setMonthlyLimit).toHaveBeenCalledWith(8);
    expect(host.textContent).toContain('2026-12: $1.50 / $8.00');

    await act(async () => {
      findButton(host, '초기화').click();
    });
    expect(mocks.griffinClaude.resetUsage).toHaveBeenCalledWith('claude');
  });

  it('renders SongMeaningModal in Korean and English with localized confidence badges, highlights, and sources', async () => {
    const cases: Array<{
      confidence: 'high' | 'medium' | 'low';
      koBadge: string;
      enBadge: string;
    }> = [
      { confidence: 'high', koBadge: '신뢰도: 높음', enBadge: 'High confidence' },
      { confidence: 'medium', koBadge: '신뢰도: 보통', enBadge: 'Medium confidence' },
      { confidence: 'low', koBadge: '신뢰도: 낮음', enBadge: 'Low confidence' },
    ];

    for (const tc of cases) {
      mocks.griffinClaude.explainSong.mockResolvedValue({
        kind: 'ready',
        meaning: {
          summary: '한 줄 요약 텍스트',
          meaning: '첫 번째 문단 해석이에요.\n\n두 번째 문단 해석이에요.',
          highlights: [{ line: '抜錨を見て', note: '출항의 결의를 담은 표현이에요.' }],
          background: '',
          backgroundSources: [],
        },
        background: {
          found: true,
          background: '위키 기반 곡 배경 설명이에요.',
          notes: [{ phrase: '抜錨', meaning: '닻을 올리고 출항함' }],
          confidence: tc.confidence,
          sources: ['namu.wiki', 'uta-net.com'],
          at: Date.now(),
          searches: 1,
          language: 'ko',
          title: '抜錨',
        },
      });

      // Render in Korean
      await act(async () => {
        setLocale('ko');
        root.render(
          <SongMeaningModal
            trackId={`track-${tc.confidence}`}
            title="抜錨"
            artist="ナナホシ管弦楽団"
            lines={['抜錨を見て', '風に乗ろう']}
            onClose={vi.fn()}
          />,
        );
      });

      await vi.waitFor(() => {
        const dialog = document.body.querySelector('[role="dialog"]');
        expect(dialog?.textContent).toContain(tc.koBadge);
      });

      const koDialog = document.body.querySelector('[role="dialog"]')!;
      expect(koDialog.textContent).toContain('곡 해설');
      expect(koDialog.textContent).toContain('한 줄 요약 텍스트');
      expect(koDialog.textContent).toContain('첫 번째 문단 해석이에요.');
      expect(koDialog.textContent).toContain('주요 구절');
      expect(koDialog.textContent).toContain('抜錨を見て');
      expect(koDialog.textContent).toContain('출항의 결의를 담은 표현이에요.');
      expect(koDialog.textContent).toContain('웹 배경 정보');
      expect(koDialog.textContent).toContain('표현 해설');
      expect(koDialog.textContent).toContain('namu.wiki');
      expect(koDialog.textContent).toContain('uta-net.com');

      // Switch to English and verify localized labels & confidence badge
      await act(async () => {
        setLocale('en');
      });

      await vi.waitFor(() => {
        const dialog = document.body.querySelector('[role="dialog"]');
        expect(dialog?.textContent).toContain(tc.enBadge);
      });

      const enDialog = document.body.querySelector('[role="dialog"]')!;
      expect(enDialog.textContent).toContain('Song Meaning');
      expect(enDialog.textContent).toContain('Meaning');
      expect(enDialog.textContent).toContain('Key Lines');
      expect(enDialog.textContent).toContain('Web Background');
      expect(enDialog.textContent).toContain('Expression Notes');
      expect(enDialog.textContent).toContain('namu.wiki');
      expect(enDialog.textContent).toContain('uta-net.com');
    }
  });

  it('keeps delete failure retry visible and clears raw key input on failed save in ClaudeSettingsSection (P2-7)', async () => {
    mocks.griffinClaude.getStatus.mockResolvedValue({
      hasKey: true,
      keyRejected: false,
      modelGone: false,
      persistError: null,
    });
    mocks.griffinClaude.getUsage.mockResolvedValue({
      month: '2026-12',
      inputByModel: {},
      outputByModel: {},
      previousMonthUsd: null,
      inputTokens: 0,
      outputTokens: 0,
      estimatedUsd: 0,
      monthlyLimitUsd: 5,
      overBudget: false,
    });
    mocks.griffinClaude.getCacheStats.mockResolvedValue({
      cacheFiles: 0,
      cacheBytes: 0,
      keptFiles: 0,
      keptBytes: 0,
      meaningFiles: 0,
      meaningBytes: 0,
      backgroundFiles: 0,
      backgroundBytes: 0,
    });
    mocks.griffinClaude.setApiKey.mockResolvedValue({
      ok: false,
      status: {
        hasKey: true,
        keyRejected: false,
        modelGone: false,
        persistError: 'Failed to write Claude API key store to disk; existing key preserved',
      },
    });
    mocks.griffinClaude.clearApiKey.mockResolvedValue({
      hasKey: true,
      keyRejected: false,
      modelGone: false,
      persistError: 'Failed to delete Claude API key from disk; existing key still stored',
    });

    await act(async () => {
      root.render(<ClaudeSettingsSection />);
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('암호화되어 저장됨');
    });

    // Failed save must still clear raw typed key from input state
    const keyInput = host.querySelector('input[aria-label="Anthropic API 키"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(keyInput, 'sk-ant-failed-save-secret');
    });
    await act(async () => {
      findButton(host, '저장').click();
    });
    expect(keyInput.value).toBe('');

    // Failed delete must preserve Clear button + display localized delete error & Retry action
    await act(async () => {
      findButton(host, '지우기').click();
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('디스크에서 Claude API 키를 삭제하지 못했어요. 다시 시도해 주세요.');
    });
    expect(findButton(host, '지우기')).toBeTruthy();
    expect(findButton(host, '다시 시도')).toBeTruthy();
  });

  it('guards SongMeaningModal against stale track A responses and disabled Claude state (P1-1, P1-2)', async () => {
    // 1. Disabled Claude sends cacheOnly=true, claudeEnabled=false and shows localized disabled state
    useGriffinTranslationSettings.getState().setClaudeEnabled(false);
    mocks.griffinClaude.explainSong.mockResolvedValueOnce({ kind: 'disabled' });

    await act(async () => {
      root.render(
        <SongMeaningModal
          trackId="disabled-track"
          title="Song Off"
          artist="Artist"
          lines={['Line 1']}
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Claude 가사 기능이 꺼져 있어요');
    });
    expect(mocks.griffinClaude.explainSong).toHaveBeenLastCalledWith(
      expect.objectContaining({
        claudeEnabled: false,
        cacheOnly: true,
        fresh: false,
      }),
    );

    // 2. Race: Track A resolves AFTER Track B starts -> Track A must NOT overwrite state or clear loading
    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    let resolveA!: (v: SongMeaningResult) => void;
    let resolveB!: (v: SongMeaningResult) => void;
    const promiseA = new Promise<SongMeaningResult>((r) => {
      resolveA = r;
    });
    const promiseB = new Promise<SongMeaningResult>((r) => {
      resolveB = r;
    });
    mocks.griffinClaude.explainSong.mockReset();
    mocks.griffinClaude.explainSong.mockReturnValueOnce(promiseA).mockReturnValueOnce(promiseB);

    await act(async () => {
      root.render(
        <SongMeaningModal
          trackId="track-A"
          title="Song A"
          artist="Artist A"
          lines={['Line A']}
          onClose={vi.fn()}
        />,
      );
    });
    await act(async () => {
      root.render(
        <SongMeaningModal
          trackId="track-B"
          title="Song B"
          artist="Artist B"
          lines={['Line B']}
          onClose={vi.fn()}
        />,
      );
    });

    // Resolve stale Track A first -> modal MUST stay in loading state and NOT show Track A summary
    await act(async () => {
      resolveA({
        kind: 'ready',
        meaning: { summary: 'STALE_A_SUMMARY', meaning: 'Stale A', highlights: [], background: '', backgroundSources: [] },
        background: null,
      });
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain('STALE_A_SUMMARY');
    expect(document.body.textContent).toContain('Claude로 가사를 분석하는 중…');

    // Now resolve Track B -> displays Track B summary cleanly
    await act(async () => {
      resolveB({
        kind: 'ready',
        meaning: { summary: 'FRESH_B_SUMMARY', meaning: 'Fresh B', highlights: [], background: '', backgroundSources: [] },
        background: null,
      });
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('FRESH_B_SUMMARY');
    });
    expect(document.body.textContent).not.toContain('STALE_A_SUMMARY');
  });

  it('displays typed key validation errors without crashing or clearing existing key in ClaudeSettingsSection (A7)', async () => {
    mocks.griffinClaude.getStatus.mockResolvedValue({
      hasKey: true,
      keyRejected: false,
      modelGone: false,
      persistError: null,
    });
    mocks.griffinClaude.setApiKey
      .mockResolvedValueOnce({
        ok: false,
        error: 'empty_or_invalid',
        status: { hasKey: true, keyRejected: false, modelGone: false, persistError: null },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: 'too_long',
        status: { hasKey: true, keyRejected: false, modelGone: false, persistError: null },
      });

    await act(async () => {
      root.render(<ClaudeSettingsSection />);
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('암호화되어 저장됨');
    });

    const keyInput = host.querySelector('input[type="password"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(keyInput, '한글만붙여넣기');
    });
    await act(async () => {
      findButton(host, '저장').click();
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('유효한 ASCII API 키를 입력해 주세요');
    });
    expect(host.textContent).toContain('암호화되어 저장됨');

    await act(async () => {
      setInputValue(keyInput, `sk-ant-${'x'.repeat(520)}`);
    });
    await act(async () => {
      findButton(host, '저장').click();
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('API 키 길이가 너무 길어요');
    });
    expect(host.textContent).toContain('암호화되어 저장됨');
  });

  it('locks automatic and manual SongMeaningModal requests while transitioning (B1)', async () => {
    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    mocks.griffinClaude.explainSong.mockReset();
    mocks.griffinClaude.explainSong.mockResolvedValue({
      kind: 'ready',
      meaning: { summary: 'Song A Summary', meaning: 'Detail A', highlights: [], background: '', backgroundSources: [] },
      background: null,
    });

    await act(async () => {
      root.render(
        <SongMeaningModal
          trackId="track-A"
          title="Song A"
          artist="Artist A"
          lines={['Line A']}
          locked={false}
          onClose={vi.fn()}
        />,
      );
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Song A Summary');
    });
    expect(mocks.griffinClaude.explainSong).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <SongMeaningModal
          trackId="track-A"
          title="Song A"
          artist="Artist A"
          lines={['Line A']}
          locked={true}
          onClose={vi.fn()}
        />,
      );
    });
    await act(async () => {
      useGriffinTranslationSettings.getState().setSongBackground(true);
    });
    const refreshBtn = document.body.querySelector('button[aria-label="곡 해설 새로고침"]') as HTMLButtonElement | null;
    expect(refreshBtn?.disabled).toBe(true);
    await act(async () => {
      refreshBtn?.click();
    });
    expect(mocks.griffinClaude.explainSong).toHaveBeenCalledTimes(1);
  });

  it('keys furigana/overlay toggles by lyricsKey, consumes one-shot fresh before IPC resolves, and updates same-key autoTranslate/targetLanguage (A6, B8)', async () => {
    useGriffinTranslationSettings.getState().reset();
    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    useGriffinTranslationSettings.getState().setAutoTranslate(false);
    useGriffinTranslationSettings.getState().setTranslationLanguage('ko');

    mocks.griffinClaude.getStatus.mockResolvedValue({
      hasKey: true,
      keyRejected: false,
      modelGone: false,
      persistError: null,
    });
    mocks.griffinClaude.furigana.mockReset();
    mocks.griffinClaude.furigana.mockResolvedValue({ ok: true, texts: ['夜[よる]に駆[か]ける'] });
    mocks.griffinClaude.translate.mockReset();

    let resolveFirstTranslate!: (v: ClaudeTranslateResponse) => void;
    const firstTranslatePromise = new Promise<ClaudeTranslateResponse>((r) => {
      resolveFirstTranslate = r;
    });
    mocks.griffinClaude.translate
      .mockReturnValueOnce(firstTranslatePromise)
      .mockResolvedValue({ ok: true, texts: ['밤을 달리다'], sourceLanguage: 'ja' });

    let latestState!: GriffinLyricsState;
    function Harness(props: { trackId: string; title: string; text: string }) {
      const lines = useMemo(
        () => [{ timeMs: 0, sungUntilMs: 5000, text: props.text, words: [], background: null, alignment: 'start' as const }],
        [props.text],
      );
      const state = useGriffinLyrics({
        trackId: props.trackId,
        title: props.title,
        artist: 'YOASOBI',
        lines,
      });
      latestState = state;
      return null;
    }

    // 1) A6: Turn furigana ON for Japanese Song A, then switch directly to Japanese Song B while mounted
    await act(async () => {
      root.render(<Harness trackId="jp-A" title="夜に駆ける" text="夜に駆ける" />);
    });
    await act(async () => {
      latestState.toggleFurigana();
    });
    await vi.waitFor(() => {
      expect(mocks.griffinClaude.furigana).toHaveBeenCalledTimes(1);
    });
    expect(mocks.griffinClaude.furigana).toHaveBeenLastCalledWith(expect.objectContaining({ trackId: 'jp-A' }));

    await act(async () => {
      root.render(<Harness trackId="jp-B" title="群青" text="群青の空" />);
    });
    expect(latestState.furiganaOn).toBe(false);
    expect(mocks.griffinClaude.furigana).toHaveBeenCalledTimes(1);

    // 2) B8: Trigger retranslateFresh on jp-B, then change setting mid-flight before first translate resolves
    await act(async () => {
      latestState.retranslateFresh();
    });
    await vi.waitFor(() => {
      expect(mocks.griffinClaude.translate).toHaveBeenCalledTimes(1);
    });
    expect(mocks.griffinClaude.translate.mock.calls[0]?.[0]).toMatchObject({ trackId: 'jp-B', fresh: true });

    await act(async () => {
      useGriffinTranslationSettings.getState().setTranslationMode('literal');
    });
    await vi.waitFor(() => {
      expect(mocks.griffinClaude.translate).toHaveBeenCalledTimes(2);
    });
    expect(mocks.griffinClaude.translate.mock.calls[1]?.[0]).toMatchObject({ trackId: 'jp-B', fresh: false });
    await act(async () => {
      resolveFirstTranslate({ ok: true, texts: ['군청의 하늘'], sourceLanguage: 'ja' });
      await Promise.resolve();
    });

    // 3) B8: Same-key autoTranslate toggle ON and targetLanguage change update translationOn immediately
    await act(async () => {
      useGriffinTranslationSettings.getState().setTranslationLanguage('en');
      root.render(<Harness trackId="ko-same" title="밤편지" text="이 밤 그날의 반딧불을 당신의 창 가까이 보낼게요" />);
    });
    expect(latestState.translationOn).toBe(false);
    await act(async () => {
      useGriffinTranslationSettings.getState().setAutoTranslate(true);
    });
    expect(latestState.translationOn).toBe(true);
    await act(async () => {
      useGriffinTranslationSettings.getState().setTranslationLanguage('ko');
    });
    expect(latestState.translationOn).toBe(false);
  });

  it('enforces sk-ant- prefix in ClaudeSettingsSection without clearing an existing stored key', async () => {
    mocks.griffinClaude.getStatus.mockResolvedValue({
      hasKey: true,
      keyRejected: false,
      modelGone: false,
      persistError: null,
    });
    mocks.griffinClaude.setApiKey.mockReset();
    mocks.griffinClaude.setApiKey.mockResolvedValue({
      ok: true,
      status: { hasKey: true, keyRejected: false, modelGone: false, persistError: null },
    });

    await act(async () => {
      root.render(<ClaudeSettingsSection />);
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('암호화되어 저장됨');
    });

    const keyInput = host.querySelector('input[type="password"]') as HTMLInputElement;
    mocks.griffinClaude.setApiKey.mockClear();

    // Reject non-sk-ant- ASCII input locally before IPC and preserve existing saved key
    await act(async () => {
      setInputValue(keyInput, 'not-a-valid-anthropic-key-123');
    });
    await act(async () => {
      findButton(host, '저장').click();
    });
    expect(mocks.griffinClaude.setApiKey).not.toHaveBeenCalled();
    expect(host.textContent).toContain('sk-ant-');
    expect(host.textContent).toContain('기존 저장된 키는 유지했어요');
    expect(host.textContent).toContain('암호화되어 저장됨');
    expect(keyInput.value).toBe('');

    // Reject too-short sk-ant- prefix locally as well
    await act(async () => {
      setInputValue(keyInput, 'sk-ant-12345');
    });
    await act(async () => {
      findButton(host, '저장').click();
    });
    expect(mocks.griffinClaude.setApiKey).not.toHaveBeenCalled();
    expect(host.textContent).toContain('sk-ant-');

    // Valid sk-ant- dummy key passes validation and reaches IPC
    await act(async () => {
      setInputValue(keyInput, '  sk-ant-api03-test-key-0000  ');
    });
    await act(async () => {
      findButton(host, '저장').click();
    });
    await vi.waitFor(() => {
      expect(mocks.griffinClaude.setApiKey).toHaveBeenCalledWith('sk-ant-api03-test-key-0000');
    });
    expect(host.textContent).not.toContain('기존 저장된 키는 유지했어요');
  });

  it('guards BuiltInLosslessSection verify-both row wrapping and expands FullScreenPlayer --art clearance when NerdStats is ON (D-4)', async () => {
    const initialSnapshot = makeLosslessSnapshot();
    useGriffinLossless.setState({ loaded: true, snapshot: initialSnapshot });

    await act(async () => {
      root.render(<BuiltInLosslessSection />);
    });

    const verifyBothBtn = findButton(host, 'Tidal + Qobuz 한 번에 인증');
    expect(verifyBothBtn.className).toContain('flex-none');
    expect(verifyBothBtn.className).toContain('whitespace-nowrap');

    const verifyBothRow = verifyBothBtn.parentElement as HTMLElement;
    expect(verifyBothRow.className).toContain('flex-wrap');
    expect(verifyBothRow.className).toContain('gap-y-2');

    const textCol = verifyBothRow.firstElementChild as HTMLElement;
    expect(textCol.className).toContain('min-w-0');
    expect(textCol.className).toContain('flex-1');

    // FullScreenPlayer adjusts --art height headroom from 330px to 370px when showNerdStats is ON
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    usePlayer.setState({
      nowPlaying: {
        videoId: 'd4-track',
        title: 'Test Track',
        artist: 'Test Artist',
        artworkUrl: null,
        durationSec: 210,
        streamInfo: '251 opus 141kbps via VISIONOS',
        stream: {
          codec: 'Opus',
          sampleRateHz: 48000,
          bitrateKbps: 141,
          channels: 2,
          itag: '251',
          client: 'VISIONOS',
          mode: 'direct',
        },
      },
      status: 'paused',
      showNerdStats: false,
    });
    useUi.setState({ fullScreen: true, fullScreenPhase: 'open', fullScreenPanel: null });

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <FullScreenPlayer />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const fsRootOff = host.querySelector('[data-full-screen]') as HTMLElement;
    expect(fsRootOff).not.toBeNull();
    expect(fsRootOff.className).toContain('calc(100dvh-330px)');
    expect(fsRootOff.className).not.toContain('calc(100dvh-370px)');

    await act(async () => {
      usePlayer.setState({ showNerdStats: true });
    });

    const fsRootOn = host.querySelector('[data-full-screen]') as HTMLElement;
    expect(fsRootOn.className).toContain('calc(100dvh-370px)');
    expect(fsRootOn.className).not.toContain('calc(100dvh-330px)');
  });

  it('supports single-choice Claude/Gemini switching, AQ. keys, scoped resetUsage, free 3.5 search notice, and per-model modelGone UI (P1-01, P1-02, P1-05, P2-04)', async () => {
    const GEMINI_AQ_KEY = `AQ.Ab8RN6UiIntegrationKey_${'k'.repeat(160)}_90ab`;
    const CLAUDE_KEY = ['sk', 'ant', 'api03', 'ui-integration-key-1234'].join('-');

    const usageSnap: ClaudeUsageSnapshot = {
      month: '2026-12',
      inputByModel: {},
      outputByModel: {},
      previousMonthUsd: null,
      inputTokens: 0,
      outputTokens: 0,
      estimatedUsd: 0,
      monthlyLimitUsd: 5,
      overBudget: false,
      geminiFreeTier: true,
      geminiDay: '2026-12-19',
      geminiRequestsToday: 7,
      geminiSearchesThisMonth: 2,
      geminiInputTokens: 3200,
      geminiOutputTokens: 1100,
      geminiPaidUsd: 0.042,
      geminiEstimatedUsd: 0,
      geminiOverBudget: false,
    };

    mocks.griffinClaude.getStatus.mockImplementation(async (provider?: string, model?: string) => ({
      hasKey: provider === 'gemini' ? false : true,
      keyRejected: false,
      modelGone: provider === 'gemini' && model === 'gemini-3.5-flash-lite',
      persistError: null,
    }));
    mocks.griffinClaude.getUsage.mockResolvedValue(usageSnap);
    mocks.griffinClaude.getCacheStats.mockResolvedValue({
      cacheFiles: 0,
      cacheBytes: 0,
      keptFiles: 0,
      keptBytes: 0,
      meaningFiles: 0,
      meaningBytes: 0,
      backgroundFiles: 0,
      backgroundBytes: 0,
    });
    mocks.griffinClaude.setApiKey.mockResolvedValue({
      ok: true,
      status: { hasKey: true, keyRejected: false, modelGone: false, persistError: null },
    });
    mocks.griffinClaude.setGeminiFreeTier.mockImplementation(async (freeTier: boolean) => ({
      ...usageSnap,
      geminiFreeTier: freeTier,
      geminiEstimatedUsd: freeTier ? 0 : 0.042,
    }));
    mocks.griffinClaude.resetUsage.mockResolvedValue({
      ...usageSnap,
      geminiRequestsToday: 0,
    });

    await act(async () => {
      root.render(<ClaudeSettingsSection />);
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('AI 제공자');
    });

    // 1. Pasting a new Gemini AQ.... key while Claude is selected shows cross-provider Korean 해요체 guidance
    const claudeInput = host.querySelector('input[aria-label="Anthropic API 키"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(claudeInput, GEMINI_AQ_KEY);
    });
    await act(async () => {
      findButton(host, '저장').click();
    });
    expect(claudeInput.value).toBe('');
    expect(mocks.griffinClaude.setApiKey).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Gemini API 키(“AQ....” 또는 “AIza...”)처럼 보여요.');

    // 2. Switch single-choice provider to Gemini -> shows 3.5 Flash-Lite free-tier search notice & per-model modelGone
    const providerGroup = host.querySelector('[role="radiogroup"][aria-label="AI 제공자 선택"]')!;
    await act(async () => {
      findButton(providerGroup, 'Gemini').click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('input[aria-label="Gemini API 키"]')).not.toBeNull();
      expect(host.textContent).toContain('무료 티어 · $0 · 오늘 7회 요청');
      expect(host.textContent).toContain('Gemini 3.5 Flash-Lite 무료 티어에서는 새 웹 배경 조사를 건너뛰어요.');
      expect(host.textContent).toContain('모델 지원 종료 · 앱을 업데이트해 주세요');
    });

    // P2-04: Switching Gemini model to 2.5 Flash-Lite clears the 3.5 modelGone status notice!
    const geminiModelSelect = host.querySelector('select[aria-label="Gemini 모델"]') as HTMLSelectElement;
    await act(async () => {
      geminiModelSelect.value = 'gemini-2.5-flash-lite';
      geminiModelSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(host.textContent).not.toContain('모델 지원 종료 · 앱을 업데이트해 주세요');
      expect(host.textContent).toContain('기존 2.5 이용 이력이 있는 계정에서만');
    });

    // 3. Pasting a Claude sk-ant-... key while Gemini is selected shows cross-provider guidance
    const geminiInput = host.querySelector('input[aria-label="Gemini API 키"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(geminiInput, CLAUDE_KEY);
    });
    await act(async () => {
      findButton(host, '저장').click();
    });
    expect(geminiInput.value).toBe('');
    expect(mocks.griffinClaude.setApiKey).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Claude API 키(“sk-ant-...”)처럼 보여요.');

    // 4. Saving a valid Gemini AQ. key (>128 chars) calls setApiKey(key, 'gemini') and clears input immediately
    await act(async () => {
      setInputValue(geminiInput, GEMINI_AQ_KEY);
    });
    await act(async () => {
      findButton(host, '저장').click();
    });
    expect(mocks.griffinClaude.setApiKey).toHaveBeenCalledWith(GEMINI_AQ_KEY, 'gemini');
    expect(geminiInput.value).toBe('');
    expect(host.innerHTML).not.toContain(GEMINI_AQ_KEY);

    // P1-05: Reset button on Gemini tab passes 'gemini' to resetUsage
    await act(async () => {
      findButton(host, '초기화').click();
    });
    expect(mocks.griffinClaude.resetUsage).toHaveBeenCalledWith('gemini');

    // 5. Toggling Gemini free tier OFF switches usage card to estimated USD display
    const freeTierLabel = Array.from(host.querySelectorAll('div')).find(
      (el) => el.textContent === 'Gemini 무료 티어 사용 중',
    )!.parentElement!.parentElement!;
    const freeTierSwitch = freeTierLabel.querySelector('input[type="checkbox"], [role="switch"]') as HTMLElement;
    await act(async () => {
      freeTierSwitch.click();
    });
    await vi.waitFor(() => {
      expect(mocks.griffinClaude.setGeminiFreeTier).toHaveBeenCalledWith(false);
      expect(host.textContent).toContain('2026-12: $0.0420 / $5.00');
    });
  });

  it('offers Gemini Helium on both tiers and Gemini Neon only on the paid tier', async () => {
    let usageSnap: ClaudeUsageSnapshot = {
      month: '2026-12',
      inputByModel: {},
      outputByModel: {},
      previousMonthUsd: null,
      inputTokens: 0,
      outputTokens: 0,
      estimatedUsd: 0,
      monthlyLimitUsd: 5,
      overBudget: false,
      geminiFreeTier: true,
    };
    mocks.griffinClaude.getUsage.mockImplementation(async () => usageSnap);
    mocks.griffinClaude.setGeminiFreeTier.mockImplementation(async (geminiFreeTier: boolean) => {
      usageSnap = { ...usageSnap, geminiFreeTier };
      return usageSnap;
    });
    const settings = () => useGriffinTranslationSettings.getState();
    settings().reset();
    settings().setAiProvider('gemini');
    await act(async () => {
      root.render(<ClaudeSettingsSection />);
    });
    await vi.waitFor(() => expect(host.textContent).toContain('무료 티어 · $0'));

    const select = host.querySelector('select[aria-label="Gemini 모델"]') as HTMLSelectElement;
    const pick = (value: string) =>
      act(async () => {
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    const toggleFree = () =>
      act(async () => {
        const row = Array.from(host.querySelectorAll('div')).find((el) => el.textContent === 'Gemini 무료 티어 사용 중')!
          .parentElement!.parentElement!;
        (row.querySelector('input[type="checkbox"], [role="switch"]') as HTMLElement).click();
      });
    const neon = () => select.querySelector('option[value="gemini-4-neon"]') as HTMLOptionElement;

    expect(select.value).toBe('gemini-3.5-flash-lite');
    expect(neon().disabled).toBe(true);
    expect(neon().textContent).toContain('유료 전용');
    expect(host.querySelector('[data-gemini-neon-paid-note]')).not.toBeNull();

    await pick('gemini-helium');
    expect(settings().geminiModel).toBe('gemini-helium');
    expect(host.textContent).toContain('Gemini Helium 무료 티어에서는 새 웹 배경 조사를 건너뛰어요.');

    await toggleFree();
    await vi.waitFor(() => expect(neon().disabled).toBe(false));
    expect(settings().geminiModel).toBe('gemini-helium');
    expect(host.querySelector('[data-gemini-neon-paid-note]')).toBeNull();
    expect(host.querySelector('[data-gemini-free-search-note]')).toBeNull();
    expect(host.textContent).toContain('Gemini Helium 검색은');

    await pick('gemini-4-neon');
    expect(settings().geminiModel).toBe('gemini-4-neon');
    expect(host.textContent).toContain('Gemini Neon 검색은');

    // Turning the free tier back on leaves Neon for the default model.
    await toggleFree();
    await vi.waitFor(() => expect(select.value).toBe('gemini-3.5-flash-lite'));
    expect(neon().disabled).toBe(true);
    expect(mocks.griffinClaude.setActiveConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'gemini-3.5-flash-lite', freeTier: true }),
    );
  });

  it('migrates legacy gemini-2.5-flash setting to gemini-3.5-flash-lite and filters invalid Gemini sources in SongMeaningModal (P1-02, P1-08)', async () => {
    const { sanitizeGeminiModelSetting } = await import('./lyrics/translationSettings');
    expect(sanitizeGeminiModelSetting('gemini-2.5-flash')).toBe('gemini-3.5-flash-lite');
    expect(sanitizeGeminiModelSetting('gemini-2.5-flash-lite')).toBe('gemini-2.5-flash-lite');
    expect(sanitizeGeminiModelSetting('gemini-3.5-flash-lite')).toBe('gemini-3.5-flash-lite');

    useGriffinTranslationSettings.getState().setClaudeEnabled(true);
    useGriffinTranslationSettings.getState().setAiProvider('gemini');
    mocks.griffinClaude.explainSong.mockResolvedValueOnce({
      kind: 'ready',
      provider: 'gemini',
      meaning: {
        summary: '요약',
        meaning: '해설',
        highlights: [],
        background: '배경',
        backgroundSources: ['Not A Hostname', 'namu.wiki', 'vertexaisearch.cloud.google.com'],
      },
      background: null,
    });

    await act(async () => {
      root.render(
        <SongMeaningModal
          trackId="gemini-src-filter"
          title="Test"
          artist="Artist"
          lines={['Line 1']}
          onClose={vi.fn()}
        />,
      );
    });
    await vi.waitFor(() => {
      const dialog = document.body.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain('namu.wiki');
    });
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).not.toContain('Not A Hostname');
    expect(dialog.textContent).not.toContain('vertexaisearch.cloud.google.com');
  });

  it('shows neutral refused text in BuiltInLosslessSection (KO/EN) and returns to verified automatically when 30m passes (Rule 6)', async () => {
    vi.useFakeTimers();
    try {
      const t0 = new Date(2026, 11, 23, 3, 0, 0).getTime();
      vi.setSystemTime(t0);
      const refusedUntilMs = t0 + 30 * 60_000;
      const expiresAtMs = t0 + 4 * 60 * 60_000;

      const snap = makeLosslessSnapshot({
        lastPersistError: null,
        providers: {
          tidal: {
            id: 'tidal',
            label: 'Tidal',
            enabled: true,
            priority: 0,
            verified: true,
            expired: false,
            expiresAtMs,
            suppressed: false,
            refusedUntilMs: null,
          },
          qobuz: {
            id: 'qobuz',
            label: 'Qobuz',
            enabled: true,
            priority: 1,
            verified: true,
            expired: false,
            expiresAtMs,
            suppressed: false,
            refusedUntilMs,
          },
        },
      });
      mocks.griffinLossless.snapshot.mockResolvedValue(snap);
      useGriffinLossless.setState({ loaded: true, snapshot: snap });

      // KO neutral text
      setLocale('ko');
      await act(async () => {
        root.render(<BuiltInLosslessSection />);
      });
      expect(host.textContent).toContain('요청이 거절돼');
      expect(host.textContent).toContain('까지 건너뛰고 있어요');
      const qobuzRowKo = Array.from(host.querySelectorAll('span')).find((el) => el.textContent === 'Qobuz')!.closest('.flex-wrap')!;
      expect(qobuzRowKo.querySelector('.bg-tertiary')).not.toBeNull();
      expect(qobuzRowKo.querySelector('.bg-green')).toBeNull();
      expect(qobuzRowKo.querySelector('.text-red')).toBeNull();

      // EN neutral text
      await act(async () => {
        setLocale('en');
      });
      expect(host.textContent).toContain('Refusing requests · skipped until ');

      // Time passes with screen open -> automatically returns to normal verified line
      await act(async () => {
        vi.advanceTimersByTime(30 * 60_000);
      });
      expect(host.textContent).not.toContain('Refusing requests · skipped until ');
      const qobuzRowAfter = Array.from(host.querySelectorAll('span')).find((el) => el.textContent === 'Qobuz')!.closest('.flex-wrap')!;
      expect(qobuzRowAfter.textContent).toContain('Verified · until ');
      expect(qobuzRowAfter.querySelector('.bg-green')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
