// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LosslessSnapshot, MuzoKeySaveResult, MuzoKeyStatus, MuzoResolveResult, MuzoTestResult } from './types';

const mocks = vi.hoisted(() => {
  const muzoKeyStatus = vi.fn<(configId: string) => Promise<MuzoKeyStatus | null>>();
  const muzoSetKey = vi.fn<(configId: string, apiKey: string) => Promise<MuzoKeySaveResult | null>>();
  const muzoDeleteKey = vi.fn<(configId: string) => Promise<boolean>>().mockResolvedValue(true);
  const muzoTestKey = vi.fn<(configId: string, opts?: { apiKey?: string }) => Promise<MuzoTestResult | null>>();
  const muzoResolveStream = vi.fn<
    (
      configId: string,
      videoId: string,
      opts?: { expectedDurationSec?: number | null; lengthSlackSec?: number },
    ) => Promise<MuzoResolveResult | null>
  >();
  const search = vi.fn().mockResolvedValue([]);
  const stream = vi.fn().mockResolvedValue(null);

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
    renewNow: vi.fn().mockResolvedValue(null),
    notifyWindowFocus: vi.fn().mockResolvedValue(undefined),
    search,
    stream,
    muzoKeyStatus,
    muzoSetKey,
    muzoDeleteKey,
    muzoTestKey,
    muzoResolveStream,
    onChange: vi.fn(() => () => {}),
    onNotice: vi.fn(() => () => {}),
  };

  (window as unknown as { bitchordDesktop?: unknown }).bitchordDesktop = {
    platform: 'win32',
    settings: {
      get: vi.fn().mockResolvedValue({ closeToTray: true, language: 'ko' }),
      set: vi.fn().mockResolvedValue({ closeToTray: true, language: 'ko' }),
    },
    griffinLossless,
  };

  return {
    griffinLossless,
    muzoKeyStatus,
    muzoSetKey,
    muzoDeleteKey,
    muzoTestKey,
    muzoResolveStream,
    search,
    stream,
  };
});

import { addonStreamFor, MUZO_HEDGE_DELAY_MS } from '@/addons/resolve';
import { addonsEditor, useAddons, type AddonConfig } from '@/addons/store';
import { extensionQueryKey } from '@/extension/useExtension';
import { setLocale } from '@/i18n';
import { queryClient } from '@/lib/queryClient';
import AddonsPage from '@/pages/AddonsPage';
import { NerdStats } from '@/shell/NerdStats';
import { usePlayer } from '@/state/player';
import { MUZO_ENDPOINT } from '@bitchord/shared/griffin/muzo';
import {
  clearAllLosslessMisses,
  clearAllSessionFailures,
  clearLosslessLookups,
  exceedsSubstituteDurationLimit,
  formatLosslessMissReason,
  getLosslessMiss,
  getSessionFailedSources,
  matchAndStreamLossless,
  MAX_SESSION_FAILED_TRACKS,
  MAX_SUBSTITUTE_DURATION_SEC,
  noteLosslessMiss,
  noteSessionSourceFailed,
  resolveBuiltInLosslessSequential,
  sanitizeLosslessMissText,
  sessionFailureCacheSize,
  type LosslessResolveTransport,
} from './losslessResolve';
import { resetLosslessStoreForTest } from './losslessStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function findButton(container: ParentNode, exactText: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll('button')).find((el) => el.textContent?.trim() === exactText);
  if (!btn) throw new Error(`Button "${exactText}" not found`);
  return btn;
}

describe('Desktop v3 Laya optional items 1, 3, and 4', () => {
  beforeEach(() => {
    localStorage.clear();
    setLocale('ko');
    clearAllSessionFailures();
    clearAllLosslessMisses();
    clearLosslessLookups();
    resetLosslessStoreForTest(null);
    useAddons.setState({ loaded: true, sources: [], playFromAddons: true, directSourceStream: false, lengthSlackSec: 5 });
    usePlayer.setState({ showNerdStats: false, nowPlaying: null, automix: false, exclusiveState: null });

    mocks.muzoKeyStatus.mockReset();
    mocks.muzoSetKey.mockReset();
    mocks.muzoDeleteKey.mockReset().mockResolvedValue(true);
    mocks.muzoTestKey.mockReset();
    mocks.muzoResolveStream.mockReset();
    mocks.griffinLossless.snapshot.mockReset().mockResolvedValue(null);
    mocks.search.mockReset().mockResolvedValue([]);
    mocks.stream.mockReset().mockResolvedValue(null);

    queryClient.setQueryData(extensionQueryKey, {
      bridge: {
        call: vi.fn(async (method: string) => {
          if (method === 'addon.loadSources') return { sources: useAddons.getState().sources };
          if (method === 'addon.saveSources') return {};
          return {};
        }),
      },
    });
  });

  afterEach(() => {
    queryClient.removeQueries({ queryKey: extensionQueryKey });
    clearAllSessionFailures();
    clearAllLosslessMisses();
    clearLosslessLookups();
    setLocale('ko');
    document.body.innerHTML = '';
  });

  it('enforces bounded LRU cap of 256 in session failed source memory and clears on addon edit/delete/toggle', () => {
    expect(MAX_SESSION_FAILED_TRACKS).toBe(256);

    for (let i = 0; i < 270; i++) {
      noteSessionSourceFailed({ title: `Track ${i}`, artist: 'Artist' }, 'muzo-1');
    }
    expect(sessionFailureCacheSize()).toBe(256);
    // Oldest entries (0..13) were evicted; newest entries remain
    expect(getSessionFailedSources({ title: 'Track 0', artist: 'Artist' }).has('muzo-1')).toBe(false);
    expect(getSessionFailedSources({ title: 'Track 269', artist: 'Artist' }).has('muzo-1')).toBe(true);

    // Touching Track 14 refreshes its LRU recency so inserting one more evicts Track 15 instead
    expect(getSessionFailedSources({ title: 'Track 14', artist: 'Artist' }).has('muzo-1')).toBe(true);
    noteSessionSourceFailed({ title: 'Track 270', artist: 'Artist' }, 'muzo-1');
    expect(getSessionFailedSources({ title: 'Track 14', artist: 'Artist' }).has('muzo-1')).toBe(true);
    expect(getSessionFailedSources({ title: 'Track 15', artist: 'Artist' }).has('muzo-1')).toBe(false);

    // Editing, toggling, or removing an addon clears its failures from cache
    const custom: AddonConfig = {
      id: 'muzo-1',
      label: 'Muzo',
      baseUrl: MUZO_ENDPOINT,
      enabled: true,
      qualityOptions: [],
      pickedQuality: null,
      bitchordAuth: false,
    };
    useAddons.setState({ sources: [custom], loaded: true });
    addonsEditor.setEnabled('muzo-1', false);
    expect(sessionFailureCacheSize()).toBe(0);

    noteSessionSourceFailed({ title: 'Track A', artist: 'Artist' }, 'muzo-1');
    expect(sessionFailureCacheSize()).toBe(1);
    addonsEditor.remove('muzo-1');
    expect(sessionFailureCacheSize()).toBe(0);
    expect(mocks.muzoDeleteKey).toHaveBeenCalledWith('muzo-1');
  });

  it('fails over sequentially across Muzo -> Tidal -> Qobuz -> YouTube as sources fail in session', async () => {
    const muzo: AddonConfig = {
      id: 'muzo-top',
      label: 'Muzo',
      baseUrl: MUZO_ENDPOINT,
      enabled: true,
      qualityOptions: [],
      pickedQuality: null,
      bitchordAuth: false,
    };
    addonsEditor.add(muzo);
    const losslessSnap: LosslessSnapshot = {
      autoVerify: false,
      authMode: 'external',
      lastPersistError: null,
      pending: null,
      providers: {
        tidal: { id: 'tidal', label: 'Tidal', enabled: true, priority: 0, verified: true, expired: false, expiresAtMs: null, suppressed: false },
        qobuz: { id: 'qobuz', label: 'Qobuz', enabled: true, priority: 1, verified: true, expired: false, expiresAtMs: null, suppressed: false },
      },
    };
    mocks.griffinLossless.snapshot.mockResolvedValue(losslessSnap);
    resetLosslessStoreForTest(losslessSnap);

    mocks.muzoResolveStream.mockResolvedValue({
      ok: true,
      stream: {
        url: 'https://cdn.muzo.example/track.flac',
        mirrors: [],
        durationSec: 238,
        format: { codec: 'flac', bitDepth: 16, sampleRateHz: 44100, kbps: 950 },
      },
    });
    mocks.search.mockImplementation(async (id: string) => [
      { id: `${id}-track`, title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238, coverUrl: null, explicit: false },
    ]);
    mocks.stream.mockImplementation(async (id: string) => ({
      url: `https://cdn.${id}.example/track.flac`,
      format: { codec: 'flac', bitDepth: 16, sampleRateHz: 44100, kbps: null },
      transport: null,
    }));

    const target = { videoId: 'ytVid123', title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238 };

    // 1st attempt: Muzo wins (top priority ahead of Tidal & Qobuz)
    const first = await addonStreamFor(target);
    expect(first?.configId).toBe('muzo-top');
    expect(first?.sourceName).toBe('Muzo');

    // Muzo fails playback -> next resolve skips Muzo and picks Tidal
    noteSessionSourceFailed(target, 'muzo-top');
    const second = await addonStreamFor(target);
    expect(second?.configId).toBe('lossless:tidal');

    // Tidal fails playback -> next resolve skips Muzo & Tidal and picks Qobuz
    noteSessionSourceFailed(target, 'lossless:tidal');
    const third = await addonStreamFor(target);
    expect(third?.configId).toBe('lossless:qobuz');

    // Qobuz fails playback -> all lossless exhausted -> null (YouTube fallback) + source_skipped miss reason
    noteSessionSourceFailed(target, 'lossless:qobuz');
    const fourth = await addonStreamFor(target);
    expect(fourth).toBeNull();
    expect(getLosslessMiss('ytVid123')?.kind).toBe('source_skipped');
  });

  it('enforces MAX_SUBSTITUTE_DURATION_SEC = 900 boundary (900s allowed, 901s excluded with miss reason)', async () => {
    expect(MAX_SUBSTITUTE_DURATION_SEC).toBe(900);
    expect(exceedsSubstituteDurationLimit(900)).toBe(false);
    expect(exceedsSubstituteDurationLimit(901)).toBe(true);
    expect(exceedsSubstituteDurationLimit(null)).toBe(false);

    const search = vi.fn().mockResolvedValue([
      { id: 't-900', title: 'Long Song', artist: 'Artist', album: null, durationSec: 900, coverUrl: null, explicit: false },
    ]);
    const stream = vi.fn().mockResolvedValue({
      url: 'https://cdn.tidal.example/900.flac',
      format: { codec: 'flac', bitDepth: 16, sampleRateHz: 44100, kbps: null },
      transport: null,
    });
    const transport: LosslessResolveTransport = {
      isVerified: () => true,
      search,
      stream,
    };

    // 900s is allowed
    const atLimit = await matchAndStreamLossless(
      'tidal',
      { videoId: 'vid900', title: 'Long Song', artist: 'Artist', album: null, durationSec: 900 },
      undefined,
      { transport },
    );
    expect(atLimit).not.toBeNull();
    expect(getLosslessMiss('vid900')).toBeNull();

    // 901s is excluded without calling search and records duration_too_long miss reason
    search.mockClear();
    const overLimit = await matchAndStreamLossless(
      'tidal',
      { videoId: 'vid901', title: 'Too Long Mix', artist: 'Artist', album: null, durationSec: 901 },
      undefined,
      { transport },
    );
    expect(overLimit).toBeNull();
    expect(search).not.toHaveBeenCalled();
    expect(getLosslessMiss('vid901')).toEqual({ kind: 'duration_too_long', durationSec: 901 });

    // Sequential resolver also enforces 901s cutoff
    const seqOver = await resolveBuiltInLosslessSequential(
      ['tidal'],
      { videoId: 'vid901b', title: 'Podcast', artist: 'Host', album: null, durationSec: 901 },
      undefined,
      { transport },
    );
    expect(seqOver).toBeNull();
    expect(getLosslessMiss('vid901b')?.kind).toBe('duration_too_long');
  });

  it('renders localized lossless miss reasons in NerdStats and strictly masks secrets, tokens, and raw URLs', async () => {
    const rawSecret = 'mz_live_NEVER_SHOW_99887766';
    const leakedUrl = 'https://data.kouzu.in/api/v1/stream/lossless?id=abc&token=secret123';
    expect(sanitizeLosslessMissText(`Failed ${leakedUrl} Bearer ${rawSecret}`)).not.toContain(rawSecret);
    expect(sanitizeLosslessMissText(`Failed ${leakedUrl} Bearer ${rawSecret}`)).not.toContain('https://');
    expect(sanitizeLosslessMissText(`Failed ${leakedUrl} Bearer ${rawSecret}`)).not.toContain('data.kouzu.in');

    const host = document.createElement('div');
    document.body.append(host);
    const root: Root = createRoot(host);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      usePlayer.setState({
        showNerdStats: true,
        nowPlaying: {
          videoId: 'vidMiss1',
          title: 'Long Track',
          artist: 'Artist',
          artworkUrl: null,
          durationSec: 950,
          streamInfo: '251 opus',
          stream: { codec: 'Opus', itag: '251', bitrateKbps: 141, sampleRateHz: 48000, channels: 2, mode: 'direct', client: 'VISIONOS' },
        },
      });
      noteLosslessMiss('vidMiss1', { kind: 'duration_too_long', durationSec: 950 });

      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <NerdStats />
          </QueryClientProvider>,
        );
      });

      const missEl = host.querySelector('[data-testid="nerd-stats-lossless-miss"]');
      expect(missEl?.textContent).toBe('무손실 미적용: 15분 초과 트랙은 자동 무손실에서 제외해요');

      // Switch to English
      await act(async () => {
        setLocale('en');
      });
      expect(host.querySelector('[data-testid="nerd-stats-lossless-miss"]')?.textContent).toBe(
        'Lossless skipped: Tracks over 15 minutes skip automatic lossless',
      );

      // Secret/URL passed in sourceName must be masked before rendering
      await act(async () => {
        setLocale('ko');
        noteLosslessMiss('vidMiss1', {
          kind: 'rate_limited',
          sourceName: `Muzo ${leakedUrl} Bearer ${rawSecret}`,
        });
      });
      const maskedText = host.querySelector('[data-testid="nerd-stats-lossless-miss"]')?.textContent ?? '';
      expect(maskedText).toContain('요청 한도 초과 (429)');
      expect(maskedText).not.toContain(rawSecret);
      expect(maskedText).not.toContain('https://');
      expect(maskedText).not.toContain('data.kouzu.in');

      // When playing an addon (lossless applied), miss line MUST be hidden
      await act(async () => {
        usePlayer.setState({
          nowPlaying: {
            videoId: 'vidMiss1',
            title: 'Long Track',
            artist: 'Artist',
            artworkUrl: null,
            durationSec: 200,
            streamInfo: 'FLAC',
            stream: { codec: 'FLAC', itag: null, bitrateKbps: 900, sampleRateHz: 44100, channels: 2, bitDepth: 16, mode: 'addon', client: 'Muzo' },
          },
        });
      });
      expect(host.querySelector('[data-testid="nerd-stats-lossless-miss"]')).toBeNull();

      // Verify duration mismatch & not_found formatters in ko
      expect(
        formatLosslessMissReason({ kind: 'duration_mismatch', sourceName: 'Muzo', actualSec: 200, expectedSec: 240 }),
      ).toBe('Muzo 재생 길이 불일치 (3:20 / 원곡 4:00)');
      expect(formatLosslessMissReason({ kind: 'not_found' })).toBe('일치하는 무손실 음원이 없어요');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('switches AddonsPage dialog to masked Muzo API key input, blocks empty key, places Muzo first, and keeps raw key out of DOM', async () => {
    const SECRET_SENTINEL = 'mz_ui_secret_NEVER_EXPOSED_4321';
    const existingAddon: AddonConfig = {
      id: 'existing-1',
      label: 'Existing Addon',
      baseUrl: 'https://addon.example',
      enabled: true,
      qualityOptions: [],
      pickedQuality: null,
      bitchordAuth: false,
    };
    useAddons.setState({ loaded: true, sources: [existingAddon] });

    mocks.muzoTestKey.mockResolvedValue({ ok: true, kind: 'ok', statusCode: 200 });
    mocks.muzoSetKey.mockResolvedValue({
      ok: true,
      status: { hasKey: true, maskedHint: '••••4321', cooldownUntilMs: 0, lastPersistError: null },
    });
    mocks.muzoKeyStatus.mockResolvedValue({
      hasKey: true,
      maskedHint: '••••4321',
      cooldownUntilMs: 0,
      lastPersistError: null,
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root: Root = createRoot(host);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <MemoryRouter>
              <AddonsPage />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });

      // Open "애드온 추가" dialog
      const addRowBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('애드온 추가'))!;
      await act(async () => {
        addRowBtn.click();
      });

      const dialog = document.body.querySelector('[role="dialog"]')!;
      expect(dialog.querySelector('input[aria-label="사용자 지정 User-Agent (선택)"]')).not.toBeNull();

      // Typing bare Muzo host swaps User-Agent input to masked password API key input
      const urlInput = dialog.querySelector('input[aria-label="애드온 URL"]') as HTMLInputElement;
      await act(async () => {
        setInputValue(urlInput, 'data.kouzu.in');
      });

      expect(dialog.querySelector('input[aria-label="사용자 지정 User-Agent (선택)"]')).toBeNull();
      const keyInput = dialog.querySelector('input[aria-label="Muzo API 키"]') as HTMLInputElement;
      expect(keyInput).not.toBeNull();
      expect(keyInput.type).toBe('password');
      expect(keyInput.value).toBe('');

      // Empty key blocks Add and Test buttons
      expect(findButton(dialog, '추가').disabled).toBe(true);
      expect(findButton(dialog, '키 테스트').disabled).toBe(true);

      // Enter key and test against /api/v1/user/me
      await act(async () => {
        setInputValue(keyInput, SECRET_SENTINEL);
      });
      await act(async () => {
        findButton(dialog, '키 테스트').click();
      });
      await vi.waitFor(() => {
        expect(dialog.textContent).toContain('API 키가 정상적으로 확인됐어요.');
      });
      expect(mocks.muzoTestKey).toHaveBeenCalledWith('', { apiKey: SECRET_SENTINEL });

      // Save Muzo addon -> placed at index 0 ahead of existing addon, with normalized endpoint & NO apiKey on AddonConfig
      await act(async () => {
        findButton(dialog, '추가').click();
      });
      await vi.waitFor(() => {
        expect(useAddons.getState().sources).toHaveLength(2);
      });
      const sources = useAddons.getState().sources;
      expect(sources[0]!.label).toBe('Muzo');
      expect(sources[0]!.baseUrl).toBe(MUZO_ENDPOINT);
      expect(sources[1]!.id).toBe('existing-1');
      expect(JSON.stringify(sources)).not.toContain(SECRET_SENTINEL);
      expect(localStorage.getItem('bitchord:addons') ?? '').not.toContain(SECRET_SENTINEL);

      // Subsequent manual reorder is respected
      await act(async () => {
        addonsEditor.move(sources[0]!.id, 1);
      });
      expect(useAddons.getState().sources[0]!.id).toBe('existing-1');
      expect(useAddons.getState().sources[1]!.label).toBe('Muzo');

      // DOM never exposes raw saved key (only masked hint)
      await vi.waitFor(() => {
        expect(host.textContent).toContain('API 키 저장됨 (••••4321)');
      });
      expect(host.innerHTML).not.toContain(SECRET_SENTINEL);
      expect(document.body.innerHTML).not.toContain(SECRET_SENTINEL);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('defers built-in lookup behind Muzo with 1500 ms hedge, starts immediately on miss, and aborts on win (D3)', async () => {
    expect(MUZO_HEDGE_DELAY_MS).toBe(1_500);
    const muzo: AddonConfig = {
      id: 'muzo-hedge',
      label: 'Muzo',
      baseUrl: MUZO_ENDPOINT,
      enabled: true,
      qualityOptions: [],
      pickedQuality: null,
      bitchordAuth: false,
    };
    addonsEditor.add(muzo);
    const losslessSnap: LosslessSnapshot = {
      autoVerify: false,
      authMode: 'external',
      lastPersistError: null,
      pending: null,
      providers: {
        tidal: { id: 'tidal', label: 'Tidal', enabled: true, priority: 0, verified: true, expired: false, expiresAtMs: null, suppressed: false },
        qobuz: { id: 'qobuz', label: 'Qobuz', enabled: true, priority: 1, verified: true, expired: false, expiresAtMs: null, suppressed: false },
      },
    };
    mocks.griffinLossless.snapshot.mockResolvedValue(losslessSnap);
    resetLosslessStoreForTest(losslessSnap);

    const muzoOk: MuzoResolveResult = {
      ok: true,
      stream: {
        url: 'https://cdn.muzo.example/track.flac',
        mirrors: [],
        durationSec: 238,
        format: { codec: 'flac', bitDepth: 16, sampleRateHz: 44100, kbps: 950 },
      },
    };
    const target = { videoId: 'ytHedge01', title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238 };

    vi.useFakeTimers();
    try {
      // 1) Fast Muzo win (< 1500ms) -> built-in Tidal/Qobuz NEVER started (0 broker calls)
      mocks.muzoResolveStream.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(muzoOk), 200)),
      );
      mocks.search.mockResolvedValue([
        { id: 't1', title: 'Dramaturgy', artist: 'Eve', album: 'Bunka', durationSec: 238, coverUrl: null, explicit: false, maxBitDepth: 16, maxSampleRateHz: 44100 },
      ]);
      mocks.stream.mockResolvedValue({
        url: 'https://cdn.tidal.example/t1.flac',
        format: { codec: 'flac', bitDepth: 16, sampleRateHz: 44100, kbps: null },
        transport: null,
      });

      const fastWinPromise = addonStreamFor(target);
      await vi.advanceTimersByTimeAsync(200);
      const fastWin = await fastWinPromise;
      expect(fastWin?.configId).toBe('muzo-hedge');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.search).not.toHaveBeenCalled();
      expect(mocks.stream).not.toHaveBeenCalled();

      // 2) Fast Muzo miss/error (< 1500ms) -> built-in starts immediately at 200ms without waiting 1500ms
      clearLosslessLookups();
      mocks.search.mockClear();
      mocks.stream.mockClear();
      mocks.muzoResolveStream.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve({ ok: false, kind: 'not_found' }), 200)),
      );

      const fastMissPromise = addonStreamFor(target);
      await vi.advanceTimersByTimeAsync(199);
      expect(mocks.search).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const fastMiss = await fastMissPromise;
      expect(fastMiss?.configId).toBe('lossless:tidal');
      expect(mocks.search).toHaveBeenCalled();

      // 3) Slow Muzo (> 1500ms) that eventually wins -> built-in starts at 1500ms, then aborts when Muzo wins at 2000ms
      clearLosslessLookups();
      mocks.search.mockClear();
      mocks.stream.mockClear();
      let releaseTidalStream!: (v: null) => void;
      mocks.muzoResolveStream.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(muzoOk), 2_000)),
      );
      mocks.stream.mockImplementation(
        () => new Promise((resolve) => {
          releaseTidalStream = resolve;
        }),
      );

      const slowWinPromise = addonStreamFor(target);
      await vi.advanceTimersByTimeAsync(1_499);
      expect(mocks.search).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      // At 1500ms built-in hedge starts Tidal search + stream
      expect(mocks.search).toHaveBeenCalledWith('tidal', expect.any(String), expect.any(Number), undefined);
      expect(mocks.stream).toHaveBeenCalledTimes(1);

      // At 2000ms Muzo wins -> raceAbort aborts built-in so Qobuz is NEVER started even after Tidal stream resolves
      await vi.advanceTimersByTimeAsync(500);
      const slowWin = await slowWinPromise;
      expect(slowWin?.configId).toBe('muzo-hedge');
      releaseTidalStream(null);
      await vi.advanceTimersByTimeAsync(50);
      expect(mocks.search).not.toHaveBeenCalledWith('qobuz', expect.any(String), expect.any(Number), expect.anything());

      // 4) Slow Muzo (> 1500ms) that fails -> hedged built-in already started at 1500ms and delivers lossless
      clearLosslessLookups();
      mocks.search.mockClear();
      mocks.stream.mockClear();
      mocks.muzoResolveStream.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve({ ok: false, kind: 'unreachable' }), 2_000)),
      );
      mocks.stream.mockResolvedValue({
        url: 'https://cdn.tidal.example/t1.flac',
        format: { codec: 'flac', bitDepth: 16, sampleRateHz: 44100, kbps: null },
        transport: null,
      });

      const slowFailPromise = addonStreamFor(target);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(mocks.search).toHaveBeenCalledWith('tidal', expect.any(String), expect.any(Number), undefined);
      await vi.advanceTimersByTimeAsync(500);
      const slowFail = await slowFailPromise;
      expect(slowFail?.configId).toBe('lossless:tidal');

      // 5) External abort during Muzo hedge cancels timer and never starts built-in
      clearLosslessLookups();
      mocks.search.mockClear();
      mocks.stream.mockClear();
      mocks.muzoResolveStream.mockImplementation(() => new Promise(() => {}));
      const externalAbort = new AbortController();
      const abortedPromise = addonStreamFor(target, externalAbort.signal);
      await vi.advanceTimersByTimeAsync(500);
      externalAbort.abort();
      expect(await abortedPromise).toBeNull();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.search).not.toHaveBeenCalled();

      // 6) Muzo + Tidal + Qobuz table: same final choice as before across 16/44.1, 24/96, unknown, missing, error
      type MuzoCase = '16/44.1' | '24/96' | 'unknown' | 'missing' | 'error';
      const table: Array<{
        muzo: MuzoCase;
        tidal: '16/44.1' | 'missing' | 'error';
        qobuz: '16/44.1' | '24/96' | 'missing';
        expectedConfigId: string | null;
        expectedBuiltInSearchCalls: number;
      }> = [
        { muzo: '16/44.1', tidal: '16/44.1', qobuz: '24/96', expectedConfigId: 'muzo-hedge', expectedBuiltInSearchCalls: 0 },
        { muzo: '24/96', tidal: '16/44.1', qobuz: '24/96', expectedConfigId: 'muzo-hedge', expectedBuiltInSearchCalls: 0 },
        { muzo: 'unknown', tidal: '16/44.1', qobuz: '24/96', expectedConfigId: 'muzo-hedge', expectedBuiltInSearchCalls: 0 },
        { muzo: 'missing', tidal: '16/44.1', qobuz: '16/44.1', expectedConfigId: 'lossless:tidal', expectedBuiltInSearchCalls: 2 },
        { muzo: 'missing', tidal: '16/44.1', qobuz: '24/96', expectedConfigId: 'lossless:qobuz', expectedBuiltInSearchCalls: 2 },
        { muzo: 'error', tidal: 'missing', qobuz: '24/96', expectedConfigId: 'lossless:qobuz', expectedBuiltInSearchCalls: 3 },
        { muzo: 'error', tidal: 'error', qobuz: 'missing', expectedConfigId: null, expectedBuiltInSearchCalls: 3 },
      ];

      for (const tc of table) {
        clearLosslessLookups();
        mocks.search.mockReset();
        mocks.stream.mockReset();
        mocks.muzoResolveStream.mockReset();

        mocks.muzoResolveStream.mockImplementation(async () => {
          if (tc.muzo === 'missing') return { ok: false, kind: 'not_found' };
          if (tc.muzo === 'error') throw new Error('MUZO_BOOM');
          const fmt =
            tc.muzo === '24/96'
              ? { codec: 'flac' as const, bitDepth: 24, sampleRateHz: 96000, kbps: null }
              : tc.muzo === 'unknown'
                ? { codec: 'flac' as const, bitDepth: null, sampleRateHz: null, kbps: null }
                : { codec: 'flac' as const, bitDepth: 16, sampleRateHz: 44100, kbps: 950 };
          return {
            ok: true,
            stream: { url: 'https://cdn.muzo.example/track.flac', mirrors: [], durationSec: 238, format: fmt },
          };
        });
        mocks.search.mockImplementation(async (id: string) => {
          const mode = id === 'tidal' ? tc.tidal : tc.qobuz;
          if (mode === 'missing') return [];
          if (mode === 'error') throw new Error('HTTP_500');
          return [
            {
              id: `${id}-row`,
              title: 'Dramaturgy',
              artist: 'Eve',
              album: 'Bunka',
              durationSec: 238,
              coverUrl: null,
              explicit: false,
              ...(mode === '24/96'
                ? { maxBitDepth: 24, maxSampleRateHz: 96000 }
                : { maxBitDepth: 16, maxSampleRateHz: 44100 }),
            },
          ];
        });
        mocks.stream.mockImplementation(async (id: string) => {
          const mode = id === 'tidal' ? tc.tidal : tc.qobuz;
          return {
            url: `https://cdn.${id}.example/track.flac`,
            format:
              mode === '24/96'
                ? { codec: 'flac', bitDepth: 24, sampleRateHz: 96000, kbps: null }
                : { codec: 'flac', bitDepth: 16, sampleRateHz: 44100, kbps: null },
            transport: null,
          };
        });

        const picked = await addonStreamFor(target);
        expect(picked?.configId ?? null, JSON.stringify(tc)).toBe(tc.expectedConfigId);
        expect(mocks.search.mock.calls.length, JSON.stringify(tc)).toBe(tc.expectedBuiltInSearchCalls);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
