import { DEFAULT_LOCALE, type Locale } from '@bitchord/shared/i18n';
import { desktopT } from '../../i18n';
import {
  VerificationCancelledError,
  VerificationTimeoutError,
  VerificationWindowClosedError,
  VerificationWindowLoadError,
  type LosslessVerifyStage,
} from './loopbackVerifier';
import type { LosslessProvider, LosslessStream, LosslessTrack } from './losslessProviders';
import type { LosslessAuthMode, LosslessConfigStore, LosslessProviderId } from './losslessStore';
import { VerificationRequiredError, ZarzError, ZarzTimeoutError } from './zarzProtocol';
import type { ZarzCallOptions } from './zarzSession';

export interface LosslessProviderSnapshot {
  id: LosslessProviderId;
  label: string;
  enabled: boolean;
  priority: number;
  verified: boolean;
  expired: boolean;
  expiresAtMs: number | null;
  pastEnd?: boolean;
  suppressed: boolean;
  refusedUntilMs: number | null;
}

export interface LosslessPendingSnapshot {
  providerId: LosslessProviderId;
  label: string;
  stage: LosslessVerifyStage;
  /** Where this attempt runs; can differ from the saved `authMode` after a one-off switch or a launch fallback. */
  authMode: LosslessAuthMode;
  /** True once Main has a live loopback relay URL (nonce-bearing URL itself is NEVER sent to renderer) (B4). */
  hasRelayUrl: boolean;
  error: string | null;
  queueIndex: number;
  queueTotal: number;
  attemptId: number;
}

/** Renderer-safe snapshot — NEVER includes `session_secret`, `session_id`, or `install_id`. */
export interface LosslessSnapshot {
  autoVerify: boolean;
  authMode: LosslessAuthMode;
  lastPersistError: string | null;
  providers: Record<LosslessProviderId, LosslessProviderSnapshot>;
  pending: LosslessPendingSnapshot | null;
}

export interface LosslessNotice {
  id: number;
  kind: 'verified' | 'expired' | 'expiring' | 'renewed' | 'info' | 'error';
  providerId?: LosslessProviderId;
  message: string;
}

export type VerifyRunner = (params: {
  provider: LosslessProvider;
  authMode: LosslessAuthMode;
  signal: AbortSignal;
  onRelayReady: (relayUrl: string) => void;
  onInAppWindow: () => void;
  onStage: (stage: LosslessVerifyStage) => void;
}) => Promise<{ silent: boolean }>;

export interface LosslessManagerOptions {
  store: LosslessConfigStore;
  tidal: LosslessProvider;
  qobuz: LosslessProvider;
  verifyRunner: VerifyRunner;
  openExternal: (url: string) => Promise<void>;
  copyText: (text: string) => boolean;
  bringToFront?: () => void;
  isWindowFocused?: () => boolean;
  getLocale?: () => Locale;
  now?: () => number;
  checkIntervalMs?: number;
  reminderLeadsMinutes?: readonly number[];
}

const CHECK_INTERVAL_MS = 5 * 60_000;
const DEFAULT_REMINDER_LEADS_MINUTES: readonly number[] = [60, 30];
const MAX_TIMEOUT_MS = 2_147_483_647; // Node setTimeout 32-bit signed max

const ALL_IDS: readonly LosslessProviderId[] = ['tidal', 'qobuz'];

/**
 * Coordinates built-in Tidal & Qobuz sessions, sequential `VerifierQueue`,
 * 5-minute background `renewOrCheck` upkeep, 60m/30m pre-expiry reminders,
 * and auto-disable / expiry notices when `autoVerify === false`.
 */
export class LosslessManager {
  private readonly store: LosslessConfigStore;
  private readonly providers: Record<LosslessProviderId, LosslessProvider>;
  private readonly verifyRunner: VerifyRunner;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly copyText: (text: string) => boolean;
  private readonly bringToFront?: () => void;
  private readonly isWindowFocused: () => boolean;
  private readonly getLocale: () => Locale;
  private readonly now: () => number;
  private readonly checkIntervalMs: number;
  private readonly reminderLeadsMinutes: readonly number[];

  private readonly queue: LosslessProviderId[] = [];
  private readonly suppressedInSession = new Set<LosslessProviderId>();
  private batchCompleted = 0;
  /** User moved the current batch to the external browser; the saved `authMode` stays as it is. */
  private batchInBrowser = false;
  private currentProviderId: LosslessProviderId | null = null;
  private attemptSeq = 0;
  private pending: LosslessPendingSnapshot | null = null;
  /** Kept strictly in Main process — never exposed over IPC snapshots to renderer (B4). */
  private activeRelayUrl: string | null = null;
  private activeAbort: AbortController | null = null;
  private readonly providerGen: Record<LosslessProviderId, number> = { tidal: 0, qobuz: 0 };

  private noticeSeq = 0;
  private disposed = false;
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private readonly reminderTimers = new Map<LosslessProviderId, ReturnType<typeof setTimeout>[]>();
  private readonly unsubs: Array<() => void> = [];
  private readonly changeListeners = new Set<(snapshot: LosslessSnapshot) => void>();
  private readonly noticeListeners = new Set<(notice: LosslessNotice) => void>();

  constructor(options: LosslessManagerOptions) {
    this.store = options.store;
    this.providers = { tidal: options.tidal, qobuz: options.qobuz };
    this.verifyRunner = options.verifyRunner;
    this.openExternal = options.openExternal;
    this.copyText = options.copyText;
    this.bringToFront = options.bringToFront;
    this.isWindowFocused = options.isWindowFocused ?? (() => false);
    this.getLocale = options.getLocale ?? (() => DEFAULT_LOCALE);
    this.now = options.now ?? (() => Date.now());
    this.checkIntervalMs = options.checkIntervalMs ?? CHECK_INTERVAL_MS;
    this.reminderLeadsMinutes = options.reminderLeadsMinutes ?? DEFAULT_REMINDER_LEADS_MINUTES;
  }

  /** Wires session listeners, reloads stored sessions, and starts upkeep/reminder timers. */
  start(): void {
    if (this.disposed) return;

    this.unsubs.push(this.store.onPersistErrorChange(() => this.emitChange()));

    for (const id of ALL_IDS) {
      const provider = this.providers[id];
      this.unsubs.push(
        provider.session.onChange(() => {
          this.scheduleRemindersFor(id);
          this.emitChange();
        }),
      );
      this.unsubs.push(
        provider.session.onLost(() => {
          this.handleSessionLost(id);
        }),
      );
    }

    // Reload persisted sessions; expired ones emit `lost` and get handled cleanly.
    for (const id of ALL_IDS) {
      this.providers[id].session.reload();
      this.scheduleRemindersFor(id);
    }

    // Proactively renew enabled & verified sessions on startup (per-provider 1-hour throttle).
    void this.renewEarlyAll();

    // 5-minute background renewOrCheck loop (enabled providers only).
    this.checkTimer = setInterval(() => {
      if (this.disposed) return;
      for (const id of ALL_IDS) {
        if (!this.store.providerConfig(id).enabled) continue;
        void this.providers[id].session.renewOrCheck().catch(() => {});
      }
    }, this.checkIntervalMs);
    this.checkTimer.unref?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelVerify(false);
    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
    for (const id of ALL_IDS) {
      this.providerGen[id]++;
      this.providers[id].session.dispose();
      this.clearRemindersFor(id);
    }
    for (const unsub of this.unsubs.splice(0)) unsub();
    this.changeListeners.clear();
    this.noticeListeners.clear();
  }

  onChange(listener: (snapshot: LosslessSnapshot) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  onNotice(listener: (notice: LosslessNotice) => void): () => void {
    this.noticeListeners.add(listener);
    return () => this.noticeListeners.delete(listener);
  }

  snapshot(): LosslessSnapshot {
    const buildProvider = (id: LosslessProviderId): LosslessProviderSnapshot => {
      const cfg = this.store.providerConfig(id);
      const p = this.providers[id];
      return {
        id,
        label: p.label,
        enabled: cfg.enabled,
        priority: cfg.priority,
        verified: p.session.verified,
        expired: p.session.expired,
        expiresAtMs: p.session.expiresAtMs,
        pastEnd: p.session.pastEnd,
        suppressed: this.suppressedInSession.has(id),
        refusedUntilMs: p.session.refusedUntilMs,
      };
    };

    return {
      autoVerify: this.store.autoVerify,
      authMode: this.store.authMode,
      lastPersistError: this.store.lastPersistError,
      providers: {
        tidal: buildProvider('tidal'),
        qobuz: buildProvider('qobuz'),
      },
      pending: this.pending ? { ...this.pending } : null,
    };
  }

  isSuppressed(id: LosslessProviderId): boolean {
    return this.suppressedInSession.has(id);
  }

  clearSuppression(id: LosslessProviderId): void {
    if (this.suppressedInSession.delete(id)) {
      this.emitChange();
    }
  }

  setAutoVerify(on: boolean): LosslessSnapshot {
    this.store.setAutoVerify(on);
    this.emitChange();
    return this.snapshot();
  }

  setAuthMode(mode: LosslessAuthMode): LosslessSnapshot {
    this.batchInBrowser = false;
    this.store.setAuthMode(mode);
    this.emitChange();
    return this.snapshot();
  }

  setEnabled(id: LosslessProviderId, enabled: boolean): LosslessSnapshot {
    if (!enabled) {
      this.providerGen[id]++;
      this.store.setProviderEnabled(id, false);
      this.cancelProvider(id);
      this.providers[id].session.forget();
      this.emitChange();
      return this.snapshot();
    }
    this.store.setProviderEnabled(id, true);
    this.suppressedInSession.delete(id);
    if (!this.providers[id].session.verified) {
      this.request(id, true);
    } else {
      this.emitChange();
    }
    return this.snapshot();
  }

  /** Enqueues [id] unless disabled, already verified (unless manual on past-end), active, or suppressed for auto-verify. */
  request(id: LosslessProviderId, userInitiated = true): void {
    if (this.disposed) return;
    if (!this.store.providerConfig(id).enabled) return;
    const session = this.providers[id].session;
    if (session.verified && !(userInitiated && session.pastEnd)) return;

    if (userInitiated) {
      this.suppressedInSession.delete(id);
    } else if (this.suppressedInSession.has(id)) {
      return;
    }

    const active = this.activeAbort !== null && !this.activeAbort.signal.aborted;
    const existing = this.pending;
    if (active && this.currentProviderId === id && existing?.error === null) {
      return;
    }
    if (active && this.currentProviderId !== id) {
      if (!this.queue.includes(id)) {
        this.queue.push(id);
        if (existing) {
          this.pending = {
            ...existing,
            queueTotal: this.batchCompleted + 1 + this.queue.length,
          };
          this.emitChange();
        }
      }
      return;
    }
    if (existing?.providerId === id && existing.error !== null) {
      this.activeAbort?.abort();
      this.activeAbort = null;
    }

    this.currentProviderId = id;
    const index = this.batchCompleted + 1;
    const total = this.batchCompleted + 1 + this.queue.length;
    this.startVerification(id, index, total);
  }

  /** Enables both Tidal & Qobuz and sequentially verifies any unverified ones (`(1/2)`, `(2/2)`). */
  verifyAll(): LosslessSnapshot {
    for (const id of ALL_IDS) {
      this.store.setProviderEnabled(id, true);
      this.suppressedInSession.delete(id);
    }
    const unverified = ALL_IDS.filter(
      (id) => !this.providers[id].session.verified || this.providers[id].session.pastEnd,
    );
    for (const id of unverified) {
      this.request(id, true);
    }
    this.emitChange();
    return this.snapshot();
  }

  retryCurrent(): void {
    const id = this.pending?.providerId;
    if (!id) return;
    this.request(id, true);
  }

  /**
   * Opens the pending verification in the external browser. An in-app attempt is cancelled first
   * (closing its window and loopback server) and started over there, as is the rest of the batch.
   */
  async reopenBrowser(): Promise<boolean> {
    const pending = this.pending;
    if (!pending) return false;
    if (pending.authMode === 'in-app') {
      if (pending.stage === 'EXCHANGING' && pending.error === null) return false;
      this.activeAbort?.abort();
      this.batchInBrowser = true;
      this.startVerification(pending.providerId, pending.queueIndex, pending.queueTotal);
      return true;
    }
    const url = this.activeRelayUrl;
    if (!url) return false;
    try {
      await this.openExternal(url);
      return true;
    } catch {
      return false;
    }
  }

  copyRelayUrl(): boolean {
    const url = this.activeRelayUrl;
    if (!url || !this.pending) return false;
    return this.copyText(url);
  }

  /**
   * Cancels active + queued verifications, records `suppressedInSession` when requested,
   * and switches off unverified cancelled providers when `autoVerify === false`.
   */
  cancelVerify(suppressAutoVerify = true): LosslessProviderId[] {
    const affectedSet = new Set<LosslessProviderId>();
    const activeId = this.currentProviderId ?? this.pending?.providerId;
    if (activeId) affectedSet.add(activeId);
    for (const queuedId of this.queue) affectedSet.add(queuedId);
    const affected = [...affectedSet];

    if (suppressAutoVerify) {
      for (const id of affected) this.suppressedInSession.add(id);
    }

    for (const id of affected) {
      this.providerGen[id]++;
      this.providers[id].session.abortInFlight();
    }

    this.activeAbort?.abort();
    this.activeAbort = null;
    this.queue.length = 0;
    this.currentProviderId = null;
    this.batchCompleted = 0;
    this.batchInBrowser = false;
    this.activeRelayUrl = null;
    this.pending = null;

    if (suppressAutoVerify && !this.store.autoVerify) {
      for (const id of affected) {
        if (!this.providers[id].session.verified && this.store.providerConfig(id).enabled) {
          this.store.setProviderEnabled(id, false);
        }
      }
    }

    this.emitChange();
    return affected;
  }

  /** Cancels only [id], advancing to the next queued provider if any. */
  cancelProvider(id: LosslessProviderId): void {
    this.providerGen[id]++;
    this.providers[id].session.abortInFlight();
    const idx = this.queue.indexOf(id);
    if (idx >= 0) this.queue.splice(idx, 1);

    if (this.currentProviderId === id) {
      this.activeAbort?.abort();
      this.activeAbort = null;
      this.currentProviderId = null;
      const next = this.queue.shift();
      if (next) {
        this.currentProviderId = next;
        const index = this.batchCompleted + 1;
        const total = this.batchCompleted + 1 + this.queue.length;
        this.startVerification(next, index, total);
        return;
      }
      this.batchCompleted = 0;
      this.batchInBrowser = false;
      this.activeRelayUrl = null;
      this.pending = null;
      this.emitChange();
      return;
    }

    if (this.pending) {
      this.pending = {
        ...this.pending,
        queueTotal: this.batchCompleted + 1 + this.queue.length,
      };
      this.emitChange();
    }
  }

  /**
   * Proactively renews all enabled & verified providers sequentially (each governed by its own
   * 1-hour `renewEarly()` throttle, guaranteeing zero redundant broker calls).
   */
  async renewEarlyAll(): Promise<void> {
    if (this.disposed) return;
    for (const id of ALL_IDS) {
      if (this.disposed) return;
      if (!this.store.providerConfig(id).enabled) continue;
      const provider = this.providers[id];
      if (!provider.session.verified) continue;
      await provider.session.renewEarly().catch(() => false);
    }
  }

  /**
   * Called when the main window gains focus: proactively renews verified sessions (1h throttle)
   * and auto-verifies enabled unverified unsuppressed providers when `autoVerify` is enabled.
   */
  onWindowFocus(): void {
    if (this.disposed) return;
    void this.renewEarlyAll();
    if (!this.store.autoVerify || this.pending !== null) return;
    const next = ALL_IDS.find(
      (id) =>
        this.store.providerConfig(id).enabled &&
        !this.providers[id].session.verified &&
        !this.suppressedInSession.has(id),
    );
    if (next) {
      this.request(next, false);
    }
  }

  /** Immediately attempts a captcha-free session renewal and emits a notice. */
  async renewNow(id: LosslessProviderId): Promise<number | null> {
    if (!this.store.providerConfig(id).enabled) return null;
    const gen = this.providerGen[id];
    const provider = this.providers[id];
    const untilMs = await provider.session.renewNow().catch(() => null);
    if (this.disposed || this.providerGen[id] !== gen || !this.store.providerConfig(id).enabled) {
      return null;
    }
    if (untilMs !== null) {
      this.emitNotice('renewed', desktopT(this.getLocale(), 'lossless.noticeRenewed', { label: provider.label }), id);
    } else {
      this.emitNotice('error', desktopT(this.getLocale(), 'lossless.noticeRenewFailed', { label: provider.label }), id);
    }
    this.emitChange();
    return untilMs;
  }

  async search(id: LosslessProviderId, query: string, limit = 10, opts?: ZarzCallOptions): Promise<LosslessTrack[]> {
    const provider = this.providers[id];
    if (!this.store.providerConfig(id).enabled || !provider.session.verified || provider.session.isRefused() || !query.trim()) {
      return [];
    }
    try {
      return await provider.search(query, limit, opts);
    } catch (error) {
      if (provider.session.isRefused()) return [];
      throw new Error(sanitizeIpcErrorCode(error));
    }
  }

  async stream(id: LosslessProviderId, trackId: string, opts?: ZarzCallOptions): Promise<LosslessStream | null> {
    const provider = this.providers[id];
    if (!this.store.providerConfig(id).enabled || !provider.session.verified || provider.session.isRefused() || !trackId.trim()) {
      return null;
    }
    try {
      return await provider.stream(trackId, opts);
    } catch (error) {
      if (provider.session.isRefused()) throw new Error('PROVIDER_REFUSED');
      throw new Error(sanitizeIpcErrorCode(error));
    }
  }

  private startVerification(id: LosslessProviderId, queueIndex: number, queueTotal: number): void {
    const provider = this.providers[id];
    const attemptId = ++this.attemptSeq;
    const gen = this.providerGen[id];
    const controller = new AbortController();
    this.activeAbort = controller;

    const authMode = this.batchInBrowser ? 'external' : this.store.authMode;
    let hadBrowser = false;
    this.activeRelayUrl = null;
    this.pending = {
      providerId: id,
      label: provider.label,
      stage: 'PREPARING',
      authMode,
      hasRelayUrl: false,
      error: null,
      queueIndex,
      queueTotal,
      attemptId,
    };
    this.emitChange();

    const ownUpdate = (mutate: (p: LosslessPendingSnapshot) => LosslessPendingSnapshot) => {
      if (this.pending?.attemptId !== attemptId || this.providerGen[id] !== gen) return;
      this.pending = mutate(this.pending);
      this.emitChange();
    };

    void this.verifyRunner({
      provider,
      authMode,
      signal: controller.signal,
      onRelayReady: (relayUrl) => {
        if (this.pending?.attemptId !== attemptId || this.providerGen[id] !== gen) return;
        hadBrowser = true;
        this.activeRelayUrl = relayUrl;
        ownUpdate((p) => ({ ...p, hasRelayUrl: true }));
      },
      onInAppWindow: () => {
        ownUpdate((p) => ({ ...p, authMode: 'in-app' }));
      },
      onStage: (stage) => {
        ownUpdate((p) => ({ ...p, stage }));
      },
    }).then(
      ({ silent }) => {
        // Superseded by dismiss/cancel/disable/retry — ignore stale completion.
        if (
          this.pending?.attemptId !== attemptId ||
          this.providerGen[id] !== gen ||
          !this.store.providerConfig(id).enabled
        ) {
          return;
        }
        if (this.activeAbort === controller) this.activeAbort = null;
        if (hadBrowser && !silent) {
          this.bringToFront?.();
        }
        this.emitNotice('verified', desktopT(this.getLocale(), 'lossless.noticeVerified', { label: provider.label }), id);
        this.advanceQueueAfterSuccess(id);
      },
      (error: unknown) => {
        if (this.pending?.attemptId !== attemptId || this.providerGen[id] !== gen) return;
        if (this.activeAbort === controller) this.activeAbort = null;
        // GRIFFIN: ignore ONLY genuine external/user cancellation; internal timeouts (ZarzTimeoutError) enter error state with Retry (B9).
        if (
          controller.signal.aborted ||
          error instanceof VerificationCancelledError ||
          (error instanceof Error && error.name === 'AbortError')
        ) {
          return;
        }
        this.activeRelayUrl = null;
        ownUpdate((p) => ({ ...p, hasRelayUrl: false, error: failureMessage(error, this.getLocale()) }));
      },
    );
  }

  private advanceQueueAfterSuccess(completedId: LosslessProviderId): void {
    if (this.currentProviderId !== completedId) return;
    const next = this.queue.shift();
    if (next) {
      this.batchCompleted++;
      this.currentProviderId = next;
      const index = this.batchCompleted + 1;
      const total = this.batchCompleted + 1 + this.queue.length;
      this.startVerification(next, index, total);
      return;
    }
    this.currentProviderId = null;
    this.batchCompleted = 0;
    this.batchInBrowser = false;
    this.activeRelayUrl = null;
    this.pending = null;
    this.emitChange();
    // If autoVerify is on and another enabled provider is still unverified & unsuppressed, check on next tick.
  }

  private handleSessionLost(id: LosslessProviderId): void {
    if (this.disposed) return;
    const cfg = this.store.providerConfig(id);
    if (!cfg.enabled) {
      this.emitChange();
      return;
    }
    if (this.store.autoVerify) {
      if (this.isWindowFocused() && this.pending === null && !this.suppressedInSession.has(id)) {
        this.request(id, false);
        return;
      }
      this.emitChange();
      return;
    }
    this.store.setProviderEnabled(id, false);
    const label = this.providers[id].label;
    this.emitNotice(
      'expired',
      desktopT(this.getLocale(), 'lossless.noticeExpired', { label }),
      id,
    );
    this.emitChange();
  }

  private clearRemindersFor(id: LosslessProviderId): void {
    const timers = this.reminderTimers.get(id);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    this.reminderTimers.delete(id);
  }

  private scheduleRemindersFor(id: LosslessProviderId): void {
    this.clearRemindersFor(id);
    if (this.disposed) return;
    const provider = this.providers[id];
    const endMs = provider.session.expiresAtMs;
    if (endMs === null) return;

    const nowMs = this.now();
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const leadMin of this.reminderLeadsMinutes) {
      const fireAt = endMs - leadMin * 60_000;
      const delayMs = fireAt - nowMs;
      if (delayMs <= 0 || delayMs > MAX_TIMEOUT_MS) continue;
      const timer = setTimeout(() => {
        if (this.disposed) return;
        void this.onReminderFire(id, leadMin);
      }, delayMs);
      timer.unref?.();
      timers.push(timer);
    }
    if (timers.length) this.reminderTimers.set(id, timers);
  }

  /** Attempts captcha-free `renewNow()` before notifying the user (LosslessReminders.kt). */
  private async onReminderFire(id: LosslessProviderId, minutesLeft: number): Promise<void> {
    if (!this.store.providerConfig(id).enabled) return;
    const provider = this.providers[id];
    if (!provider.session.verified || provider.session.isRefused()) return;
    const renewed = await provider.session.renewNow(undefined, false).catch(() => null);
    if (renewed !== null || provider.session.isRefused()) return;
    this.emitNotice(
      'expiring',
      desktopT(this.getLocale(), 'lossless.noticeExpiring', { label: provider.label, minutes: minutesLeft }),
      id,
    );
  }

  private emitChange(): void {
    if (this.disposed) return;
    const snap = this.snapshot();
    for (const listener of this.changeListeners) {
      try {
        listener(snap);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  private emitNotice(kind: LosslessNotice['kind'], message: string, providerId?: LosslessProviderId): void {
    if (this.disposed) return;
    const notice: LosslessNotice = {
      id: ++this.noticeSeq,
      kind,
      ...(providerId ? { providerId } : {}),
      message,
    };
    for (const listener of this.noticeListeners) {
      try {
        listener(notice);
      } catch {
        // Ignore listener errors.
      }
    }
  }
}

function sanitizeIpcErrorCode(error: unknown): string {
  if (error instanceof VerificationRequiredError) return 'VERIFICATION_REQUIRED';
  if (error instanceof ZarzError) {
    if (typeof error.status === 'number' && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
      return `HTTP_${error.status}`;
    }
    if (error.rateLimited) return 'HTTP_429';
    const statusMatch = /\bHTTP\s+(\d{3})\b/.exec(error.message);
    if (statusMatch) return `HTTP_${statusMatch[1]}`;
    return 'UPSTREAM_ERROR';
  }
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'TIMEOUT';
    if (error instanceof TypeError) return 'NETWORK_ERROR';
  }
  return 'UPSTREAM_ERROR';
}

function failureMessage(error: unknown, locale: Locale): string {
  if (error instanceof VerificationTimeoutError || error instanceof ZarzTimeoutError) {
    return desktopT(locale, 'lossless.errorTimeout');
  }
  if (error instanceof VerificationWindowClosedError) {
    return desktopT(locale, 'lossless.errorWindowClosed');
  }
  if (error instanceof VerificationWindowLoadError) {
    return desktopT(locale, 'lossless.errorWindowLoad');
  }
  if (error instanceof ZarzError) {
    return desktopT(locale, 'lossless.errorFailed');
  }
  if (error instanceof TypeError || (error instanceof Error && /fetch|network|ECONN|ENOTFOUND/i.test(error.message))) {
    return desktopT(locale, 'lossless.errorUnreachable');
  }
  return desktopT(locale, 'lossless.errorFailed');
}
