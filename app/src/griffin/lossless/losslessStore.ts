import { create } from 'zustand';
import { desktop } from '@/desktop';
import { clearSessionFailuresForSource } from './losslessState';
import type {
  LosslessAuthMode,
  LosslessNotice,
  LosslessProviderId,
  LosslessProviderSnapshot,
  LosslessSnapshot,
} from './types';

interface GriffinLosslessState {
  loaded: boolean;
  snapshot: LosslessSnapshot | null;
  setEnabled: (id: LosslessProviderId, enabled: boolean) => Promise<void>;
  setAutoVerify: (on: boolean) => Promise<void>;
  setAuthMode: (mode: LosslessAuthMode) => Promise<void>;
  verify: (id: LosslessProviderId) => Promise<void>;
  verifyAll: () => Promise<void>;
  retryVerify: () => Promise<void>;
  cancelVerify: () => Promise<void>;
  reopenBrowser: () => Promise<boolean>;
  copyRelayUrl: () => Promise<boolean>;
  renewNow: (id: LosslessProviderId) => Promise<number | null>;
  notifyWindowFocus: () => Promise<void>;
}

const noticeListeners = new Set<(notice: LosslessNotice) => void>();

export function subscribeLosslessNotices(listener: (notice: LosslessNotice) => void): () => void {
  noticeListeners.add(listener);
  return () => noticeListeners.delete(listener);
}

const api = () => desktop?.griffinLossless ?? null;

export const useGriffinLossless = create<GriffinLosslessState>()((set) => {
  const apply = (snapshot: LosslessSnapshot | null) => {
    if (snapshot) set({ snapshot, loaded: true });
  };

  return {
    loaded: !api(),
    snapshot: null,
    setEnabled: async (id, enabled) => {
      clearSessionFailuresForSource(`lossless:${id}`);
      apply((await api()?.setEnabled(id, enabled)) ?? null);
    },
    setAutoVerify: async (on) => apply((await api()?.setAutoVerify(on)) ?? null),
    setAuthMode: async (mode) => apply((await api()?.setAuthMode(mode)) ?? null),
    verify: async (id) => apply((await api()?.verify(id)) ?? null),
    verifyAll: async () => apply((await api()?.verifyAll()) ?? null),
    retryVerify: async () => apply((await api()?.retryVerify()) ?? null),
    cancelVerify: async () => apply((await api()?.cancelVerify()) ?? null),
    reopenBrowser: async () => (await api()?.reopenBrowser()) ?? false,
    copyRelayUrl: async () => (await api()?.copyRelayUrl()) ?? false,
    renewNow: async (id) => (await api()?.renewNow(id)) ?? null,
    notifyWindowFocus: async () => {
      await api()?.notifyWindowFocus();
    },
  };
});

let loadingPromise: Promise<void> | null = null;
let subscribed = false;

/** Loads the initial snapshot from Main once and subscribes to live IPC updates. */
export function ensureLosslessLoaded(): Promise<void> {
  const bridge = api();
  if (!bridge) {
    if (!useGriffinLossless.getState().loaded) {
      useGriffinLossless.setState({ loaded: true });
    }
    return Promise.resolve();
  }

  if (!subscribed) {
    subscribed = true;
    bridge.onChange((snapshot) => {
      useGriffinLossless.setState({ snapshot, loaded: true });
    });
    bridge.onNotice((notice) => {
      for (const listener of noticeListeners) {
        try {
          listener(notice);
        } catch {
          // Isolate UI listener errors.
        }
      }
    });
  }

  loadingPromise ??= bridge
    .snapshot()
    .then((snapshot) => {
      useGriffinLossless.setState({ snapshot, loaded: true });
    })
    .catch(() => {
      useGriffinLossless.setState({ loaded: true });
    });

  return loadingPromise;
}

/** True while a provider snapshot is inside its temporary opaque-403 refusal window. */
export function isProviderRefused(
  provider: Pick<LosslessProviderSnapshot, 'refusedUntilMs'> | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  return typeof provider?.refusedUntilMs === 'number' && provider.refusedUntilMs > nowMs;
}

/** Built-in lossless providers that are currently enabled, verified, and not refused, ordered by priority. */
export function activeLosslessProviders(): LosslessProviderSnapshot[] {
  const snapshot = useGriffinLossless.getState().snapshot;
  if (!snapshot) return [];
  const nowMs = Date.now();
  return [snapshot.providers.tidal, snapshot.providers.qobuz]
    .filter((p) => p.enabled && p.verified && !isProviderRefused(p, nowMs))
    .sort((a, b) => a.priority - b.priority);
}

/** True when at least one built-in Tidal/Qobuz lossless provider is enabled and verified. */
export function hasActiveLosslessProviders(): boolean {
  return activeLosslessProviders().length > 0;
}

/** Test helper: resets store state cleanly. */
export function resetLosslessStoreForTest(snapshot: LosslessSnapshot | null = null): void {
  loadingPromise = null;
  useGriffinLossless.setState({ loaded: true, snapshot });
}
