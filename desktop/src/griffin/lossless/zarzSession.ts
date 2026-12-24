import {
  BROKER_RATE_LIMIT_BASE_MS,
  BrokerThrottle,
  VerificationRequiredError,
  ZARZ_BASE,
  ZARZ_CALLBACK,
  ZARZ_PLATFORM,
  ZarzError,
  ZarzTimeoutError,
  brokerUserAgent,
  canRetryProvider,
  defaultAbortableSleep,
  formatZarzHttpError,
  parseRetryAfterMs,
  randomHex,
  rejectsSession,
  sanitizeErrorAction,
  sanitizeErrorCode,
  sanitizeErrorOrigin,
  sharedBrokerThrottle,
  signedHeaders,
  urlEncoded,
  withCallback,
} from './zarzProtocol';

export { BrokerThrottle, sharedBrokerThrottle };

/** Persisted per-provider session record (kept encrypted in Main process only). */
export interface ZarzSessionRecord {
  install_id: string;
  session_id: string;
  session_secret: string;
  expires_at: string;
}

export interface ZarzSessionStorage {
  read(key: string): string | null;
  write(key: string, value: string | null): void;
}

export type ZarzFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface ZarzCallOptions {
  foreground?: boolean;
  signal?: AbortSignal;
}

export type ZarzExtraHeaders =
  | Record<string, string>
  | ((attemptOpts: ZarzCallOptions) => Record<string, string> | Promise<Record<string, string>>);

interface CallAttemptContext {
  rateLimitState: { retries: number };
  regrantState: { done: boolean };
  headerDepth: number;
  ticketSessionId?: string;
}

const callAttemptContexts = new WeakMap<ZarzCallOptions, CallAttemptContext>();

export interface ZarzSessionOptions {
  appVersion: string;
  storage: ZarzSessionStorage;
  userAgent?: () => string;
  baseUrl?: string;
  fetchImpl?: ZarzFetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  randomHexImpl?: (bytes: number) => string;
  callTimeoutMs?: number;
  providerRetryDelayMs?: number;
  /** Shared 429 cooldown tracker across Tidal and Qobuz (`sharedBrokerThrottle` by default). */
  throttle?: BrokerThrottle;
  /** Optional guard checked immediately before persisting a new/refreshed session (e.g. provider still enabled). */
  canPersist?: () => boolean;
}

export const EARLY_RENEW_INTERVAL_MS = 60 * 60 * 1_000;
export const BOOTSTRAP_COOLDOWN_MS = 2_000;
export const REFUSAL_THRESHOLD = 2;
export const REFUSAL_COOLDOWN_MS = 30 * 60_000;

const CALL_TIMEOUT_MS = 30_000;
const PROVIDER_RETRY_DELAY_MS = 1_500;
const REFRESH_WINDOW_MS = 60 * 60 * 1_000;
const MAX_PROVIDER_RETRIES = 2;
const MAX_CONCURRENT_CRED_RETRIES = 2;
const MAX_AMBIGUOUS_BOOTSTRAP_FAILURES = 3;
const BOOTSTRAP_REJECTION_CODES = new Set<string>([
  'SESSION_INVALID',
  'REQUEST_AUTH_INVALID',
  'VERIFY_REQUIRED',
  'CHALLENGE_REQUIRED',
  'CHALLENGE_EXPIRED',
  'GRANT_INVALID',
]);
const RETRY_ACTIONS = new Set<string>(['retry', 'wait', 'retry_later', 'backoff', 'cooldown']);

type RefreshOutcome =
  | { kind: 'renewed' }
  | { kind: 'not_due' }
  | { kind: 'skipped' }
  | { kind: 'forgotten' }
  | { kind: 'rejected' }
  | { kind: 'challenge'; url: string }
  | { kind: 'transient'; error: Error };

type RecoveryOutcome =
  | { kind: 'recovered' }
  | { kind: 'forgotten' }
  | { kind: 'rejected' }
  | { kind: 'challenge'; url: string }
  | { kind: 'transient'; error: Error };

interface RawReply {
  status: number;
  text: string;
  retryAfterHeader: string | null;
  contentType: string | null;
}

function isHtmlReply(reply: RawReply): boolean {
  if (reply.contentType && /\btext\/html\b|\bapplication\/xhtml\+xml\b/i.test(reply.contentType)) return true;
  return /^\s*<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(reply.text);
}

function defaultRecord(randomFn: (bytes: number) => string): ZarzSessionRecord {
  return {
    install_id: randomFn(16),
    session_id: '',
    session_secret: '',
    expires_at: '',
  };
}

function parseRecord(raw: string | null, randomFn: (bytes: number) => string): ZarzSessionRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ZarzSessionRecord>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      install_id: typeof parsed.install_id === 'string' && parsed.install_id.trim() ? parsed.install_id : randomFn(16),
      session_id: typeof parsed.session_id === 'string' ? parsed.session_id : '',
      session_secret: typeof parsed.session_secret === 'string' ? parsed.session_secret : '',
      expires_at: typeof parsed.expires_at === 'string' ? parsed.expires_at : '',
    };
  } catch {
    return null;
  }
}

function parseExpiryMs(expiresAt: string): number | null {
  if (!expiresAt.trim()) return null;
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) ? ms : null;
}

function isHeld(record: ZarzSessionRecord): boolean {
  return Boolean(record.session_id.trim() && record.session_secret.trim());
}

function isUsable(record: ZarzSessionRecord, nowMs: number): boolean {
  if (!isHeld(record)) return false;
  const expiry = parseExpiryMs(record.expires_at);
  return expiry === null || nowMs < expiry;
}

function isBootstrapSessionRejection(
  statusCode: number,
  safeCode: string,
  safeOrigin: string,
  safeAction: string,
): boolean {
  if (statusCode < 400 || statusCode > 499) return false;
  if (safeOrigin !== '' && safeOrigin !== 'gateway' && safeOrigin !== 'broker') return false;
  if (rejectsSession(statusCode, safeCode, safeOrigin === 'broker' ? '' : safeOrigin)) return true;
  if (BOOTSTRAP_REJECTION_CODES.has(safeCode)) return true;
  return safeAction === 'reverify' && (safeOrigin === 'gateway' || safeOrigin === 'broker');
}

function sameCredentials(a: ZarzSessionRecord, b: ZarzSessionRecord): boolean {
  return a.session_id === b.session_id && a.session_secret === b.session_secret;
}

function clearedRecord(record: ZarzSessionRecord): ZarzSessionRecord {
  return {
    install_id: record.install_id,
    session_id: '',
    session_secret: '',
    expires_at: '',
  };
}

function strField(obj: Record<string, unknown> | null, name: string): string {
  if (!obj) return '';
  const value = obj[name];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function makeAbortError(): Error {
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  return err;
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // Keep detached promise rejection handled so caller abort never causes unhandledRejection.
    promise.catch(() => {});
    return Promise.reject(makeAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(makeAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function toTransientError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new ZarzError('Transient broker error');
}

/**
 * Signed session with the `api.zarz.moe` broker, scoped per `appVersion`.
 * Ported from Griffin-Desktop `ZarzSession.kt` with shared 429 throttling,
 * 1st-rejection recovery, detached single-flight refresh, and proactive early renewal.
 */
export class ZarzSession {
  readonly appVersion: string;
  readonly storageKey: string;

  private readonly storage: ZarzSessionStorage;
  private readonly userAgent: () => string;
  private readonly baseUrl: string;
  private readonly fetchImpl: ZarzFetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly randomHexImpl: (bytes: number) => string;
  private readonly callTimeoutMs: number;
  private readonly providerRetryDelayMs: number;
  private readonly throttle: BrokerThrottle;
  private readonly canPersist?: () => boolean;

  private record: ZarzSessionRecord;
  private _verified = false;
  private _expiresAtMs: number | null = null;
  private _pastEnd = false;
  private _expired = false;
  private generation = 0;
  private lastEarlyRenewAttemptMs: number | null = null;
  private lastBootstrapFailureMs: number | null = null;
  private ambiguousBootstrapFailures = 0;
  private consecutiveRefusals = 0;
  private _refusedUntilMs: number | null = null;
  private refreshInFlight: Promise<RefreshOutcome> | null = null;
  private regrantInFlight: Promise<RecoveryOutcome> | null = null;
  private readonly activeAborts = new Set<AbortController>();

  private lockTail: Promise<void> = Promise.resolve();
  private readonly lostListeners = new Set<() => void>();
  private readonly changeListeners = new Set<() => void>();

  constructor(options: ZarzSessionOptions) {
    this.appVersion = options.appVersion;
    this.storageKey = `zarz_session_${options.appVersion.split('@')[0]}`;
    this.storage = options.storage;
    // Broker calls to api.zarz.moe send Mornye/${appVersion} by default.
    this.userAgent = options.userAgent ?? (() => brokerUserAgent(options.appVersion));
    this.baseUrl = (options.baseUrl ?? ZARZ_BASE).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep
      ? (ms, signal) => {
          if (signal?.aborted) return Promise.reject(makeAbortError());
          return options.sleep!(ms);
        }
      : defaultAbortableSleep;
    this.randomHexImpl = options.randomHexImpl ?? randomHex;
    this.callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
    this.providerRetryDelayMs = options.providerRetryDelayMs ?? PROVIDER_RETRY_DELAY_MS;
    this.throttle = options.throttle ?? sharedBrokerThrottle;
    this.canPersist = options.canPersist;

    this.record = parseRecord(this.storage.read(this.storageKey), this.randomHexImpl) ?? defaultRecord(this.randomHexImpl);
    const initNow = this.now();
    this._verified = isHeld(this.record);
    const initUsable = isUsable(this.record, initNow);
    this._expiresAtMs = initUsable ? parseExpiryMs(this.record.expires_at) : null;
    this._pastEnd = this._verified && !initUsable;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get verified(): boolean {
    return this._verified;
  }

  get expiresAtMs(): number | null {
    return this._expiresAtMs;
  }

  /** True when a session is held in storage but its `expires_at` has already passed. */
  get pastEnd(): boolean {
    return isHeld(this.record) && !isUsable(this.record, this.now());
  }

  get expired(): boolean {
    return this._expired;
  }

  get installId(): string {
    return this.record.install_id;
  }

  /** Epoch ms until which this provider is skipped after consecutive opaque 403 refusals (in memory only). */
  get refusedUntilMs(): number | null {
    const until = this._refusedUntilMs;
    if (until === null) return null;
    if (this.now() >= until) {
      this._refusedUntilMs = null;
      this.consecutiveRefusals = 0;
      return null;
    }
    return until;
  }

  /** True while this provider is temporarily skipped due to consecutive opaque 403 refusals. */
  isRefused(): boolean {
    return this.refusedUntilMs !== null;
  }

  /** True while the shared `api.zarz.moe` broker cooldown is active. */
  isRateLimited(): boolean {
    return this.throttle.isRateLimited();
  }

  /** Remaining milliseconds of the shared broker cooldown, or 0 when clear. */
  rateLimitRemainingMs(): number {
    return this.throttle.remainingMs();
  }

  onLost(listener: () => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /**
   * Tries to silently re-grant a held session past its `expires_at` without waiting for the next request.
   * Respects the refusal window, shared throttle, and `canPersist`; transient failures keep the session intact.
   */
  async check(opts?: { foreground?: boolean; signal?: AbortSignal; allowWhileRefused?: boolean }): Promise<boolean> {
    if (this.canPersist && !this.canPersist()) return false;
    const nowMs = this.now();
    if (!isHeld(this.record) || isUsable(this.record, nowMs)) return false;
    this.clearExpiredTimestampIfPastEnd(nowMs);
    try {
      const outcome = await this.runSingleFlightRegrant({
        foreground: opts?.foreground ?? false,
        callerSignal: opts?.signal,
        allowWhileRefused: opts?.allowWhileRefused ?? false,
      });
      return outcome.kind === 'recovered';
    } catch (error) {
      if (isAbortError(error) && opts?.signal?.aborted) throw error;
      return false;
    }
  }

  /** Renews in the last hour without captcha, then checks expiry (silently re-granting if past end). */
  async renewOrCheck(signal?: AbortSignal): Promise<void> {
    if (this.canPersist && !this.canPersist()) return;
    if (!this.isRefused()) await this.refresh(true, { foreground: false, signal });
    await this.check({ foreground: false, signal, allowWhileRefused: false });
  }

  /** Renews immediately regardless of time remaining; returns new expiry epoch ms or null. */
  async renewNow(signal?: AbortSignal, allowWhileRefused = true): Promise<number | null> {
    if (this.canPersist && !this.canPersist()) return null;
    const renewed = await this.refresh(false, { foreground: false, signal }, allowWhileRefused);
    const regranted = await this.check({ foreground: false, signal, allowWhileRefused });
    return renewed || regranted ? this._expiresAtMs : null;
  }

  /**
   * Proactively renews an active session (or silently re-grants a held past-end session)
   * on startup or window focus, throttled to at most once per hour (`EARLY_RENEW_INTERVAL_MS`)
   * per provider. Swallows transient errors and preserves the stored session intact.
   */
  async renewEarly(): Promise<boolean> {
    if (this.canPersist && !this.canPersist()) return false;
    if (this.isRefused()) return false;
    const nowMs = this.now();
    if (!isHeld(this.record)) return false;
    if (this.lastEarlyRenewAttemptMs !== null && nowMs - this.lastEarlyRenewAttemptMs < EARLY_RENEW_INTERVAL_MS) {
      return false;
    }
    this.lastEarlyRenewAttemptMs = nowMs;
    try {
      if (!isUsable(this.record, nowMs)) {
        return await this.check({ foreground: false, allowWhileRefused: false });
      }
      const outcome = await this.runSingleFlightRefresh({ onlyIfDue: false, foreground: false });
      return outcome.kind === 'renewed';
    } catch {
      return false;
    }
  }

  /** Re-reads the store (e.g. on startup after storage is wired) and kicks off background re-grant if past end. */
  reload(): void {
    const loaded = parseRecord(this.storage.read(this.storageKey), this.randomHexImpl);
    if (loaded) this.record = loaded;
    const nowMs = this.now();
    const held = isHeld(this.record);
    const usable = isUsable(this.record, nowMs);
    const nextExpiry = usable ? parseExpiryMs(this.record.expires_at) : null;
    const nextPastEnd = held && !usable;
    const changed = this._verified !== held || this._expiresAtMs !== nextExpiry || this._pastEnd !== nextPastEnd;
    this._verified = held;
    this._expiresAtMs = nextExpiry;
    this._pastEnd = nextPastEnd;
    if (changed) {
      this.emitChange();
    }
    if (nextPastEnd && (!this.canPersist || this.canPersist())) {
      void this.check({ foreground: false, allowWhileRefused: false }).catch(() => {});
    }
  }

  /** Aborts any in-flight network requests (including detached refreshes) and invalidates pending session saves. */
  abortInFlight(): void {
    this.generation++;
    for (const controller of [...this.activeAborts]) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors.
      }
    }
    this.activeAborts.clear();
  }

  /** Disposes this session, aborting any in-flight network requests and detached refreshes. */
  dispose(): void {
    this.abortInFlight();
  }

  /** Drops the session by hand (user turned provider off): no `lost` event and `expired = false`. */
  forget(): void {
    this.abortInFlight();
    this.regrantInFlight = null;
    this._expired = false;
    this.lastEarlyRenewAttemptMs = null;
    this.lastBootstrapFailureMs = null;
    this.ambiguousBootstrapFailures = 0;
    this.saveUnchecked(clearedRecord(this.record));
  }

  /**
   * Calls `/v2/bootstrap`. Returns `""` if the broker granted a session directly (silent grant),
   * or a challenge URL with `cb` replaced by [callback].
   */
  async verificationUrl(callback: string = ZARZ_CALLBACK, signal?: AbortSignal): Promise<string> {
    const opGen = this.generation;
    return this.withLock(async () => {
      if (opGen !== this.generation || signal?.aborted) throw makeAbortError();
      const url = `${this.baseUrl}/bootstrap?app_version=${urlEncoded(this.appVersion)}&install_id=${urlEncoded(this.record.install_id)}`;
      const response = await this.sendWithRateLimit('GET', url, null, {}, {
        foreground: true,
        signal,
        label: '/bootstrap',
      });
      if (opGen !== this.generation || signal?.aborted) throw makeAbortError();
      if (response.status < 200 || response.status > 299) {
        const parsedErr = parseJsonObject(response.text);
        const safeCode = sanitizeErrorCode(strField(parsedErr, 'code'));
        throw new ZarzError(formatZarzHttpError(response.status, '/bootstrap', parsedErr), {
          status: response.status,
          code: safeCode || undefined,
        });
      }
      const body = parseJsonObject(response.text);
      if (!body) throw new ZarzError('Verification service returned invalid JSON');

      const sessionId = strField(body, 'session_id');
      const sessionSecret = strField(body, 'session_secret');
      if (sessionId.trim() && sessionSecret.trim()) {
        const next: ZarzSessionRecord = {
          ...this.record,
          session_id: sessionId,
          session_secret: sessionSecret,
          expires_at: strField(body, 'expires_at'),
        };
        if (!isUsable(next, this.now())) {
          throw new ZarzError('Verification returned an already-expired session; check device clock');
        }
        const saved = this.saveIfCurrent(next, opGen, signal);
        if (!saved) throw makeAbortError();
        return '';
      }

      const authUrl = strField(body, 'auth_url');
      const challengeUrl = strField(body, 'challenge_url');
      const challengeId = strField(body, 'challenge_id');
      const resolvedUrl =
        authUrl.trim() ||
        challengeUrl.trim() ||
        (challengeId.trim()
          ? `${this.baseUrl}/challenge?id=${urlEncoded(challengeId)}&cb=${urlEncoded(`${ZARZ_CALLBACK}?cb_version=v2grant`)}`
          : '');
      if (!resolvedUrl) {
        throw new ZarzError('Verification service returned neither a session nor a challenge');
      }
      if (callback === ZARZ_CALLBACK) return resolvedUrl;
      return withCallback(challengeUrl.trim() || resolvedUrl, callback);
    });
  }

  /** Exchanges a manual Turnstile `gr_*` grant for a signed session. */
  async completeGrant(grant: string, signal?: AbortSignal): Promise<void> {
    const opGen = this.generation;
    await this.withLock(async () => {
      if (opGen !== this.generation || signal?.aborted) throw makeAbortError();
      const payload = JSON.stringify({
        grant,
        install_id: this.record.install_id,
        app_version: this.appVersion,
        platform: ZARZ_PLATFORM,
      });
      const response = await this.sendWithRateLimit('POST', `${this.baseUrl}/session/exchange`, payload, {}, {
        foreground: true,
        signal,
        label: '/session/exchange',
      });
      if (opGen !== this.generation || signal?.aborted) throw makeAbortError();
      if (response.status < 200 || response.status > 299) {
        const parsedErr = parseJsonObject(response.text);
        const safeCode = sanitizeErrorCode(strField(parsedErr, 'code'));
        throw new ZarzError(formatZarzHttpError(response.status, '/session/exchange', parsedErr), {
          status: response.status,
          code: safeCode || undefined,
        });
      }
      const fields = parseJsonObject(response.text);
      const sessionId = strField(fields, 'session_id');
      const sessionSecret = strField(fields, 'session_secret');
      if (!sessionId.trim() || !sessionSecret.trim()) {
        throw new ZarzError('Verification response held no session');
      }
      const next: ZarzSessionRecord = {
        ...this.record,
        session_id: sessionId,
        session_secret: sessionSecret,
        expires_at: strField(fields, 'expires_at'),
      };
      if (!isUsable(next, this.now())) {
        throw new ZarzError('Verification returned an already-expired session; check device clock');
      }
      const saved = this.saveIfCurrent(next, opGen, signal);
      if (!saved) throw makeAbortError();
    });
  }

  /** Signed POST to [path] under `/v2`. When [extraHeaders] is a function, it runs fresh on every attempt. */
  async post(
    path: string,
    body: Record<string, unknown>,
    extraHeaders: ZarzExtraHeaders = {},
    opts?: ZarzCallOptions,
  ): Promise<Record<string, unknown>> {
    return this.call('POST', path, JSON.stringify(body), extraHeaders, opts);
  }

  /** Signed GET to [path] under `/v2` (query string excluded from signature). */
  async get(path: string, opts?: ZarzCallOptions): Promise<Record<string, unknown>> {
    return this.call('GET', path, null, {}, opts);
  }

  private async sendWithRateLimit(
    method: string,
    url: string,
    body: string | null,
    headers: Record<string, string>,
    opts: { foreground: boolean; signal?: AbortSignal; label: string },
  ): Promise<RawReply> {
    let rateLimitRetries = 0;
    for (;;) {
      await this.throttle.beforeRequest({ foreground: opts.foreground, signal: opts.signal });
      const response = await this.send(method, url, body, headers, opts.signal);
      if (response.status !== 429) return response;
      const parsed = parseJsonObject(response.text);
      const retryAfterMs = parseRetryAfterMs(response.retryAfterHeader, parsed, this.now());
      if (await this.throttle.onRateLimited(retryAfterMs, rateLimitRetries, { foreground: opts.foreground, signal: opts.signal })) {
        rateLimitRetries++;
        continue;
      }
      const secs =
        retryAfterMs !== null ? Math.ceil(retryAfterMs / 1_000) : Math.ceil(this.throttle.remainingMs() / 1_000);
      const safeCode = sanitizeErrorCode(strField(parsed, 'code'));
      throw new ZarzError(formatZarzHttpError(429, opts.label, parsed, secs > 0 ? secs : undefined), {
        status: 429,
        code: safeCode || 'RATE_LIMITED',
        rateLimited: true,
        retryAfterSeconds: secs > 0 ? secs : undefined,
      });
    }
  }

  private async call(
    method: string,
    path: string,
    text: string | null,
    extraHeaders: ZarzExtraHeaders,
    opts?: ZarzCallOptions,
  ): Promise<Record<string, unknown>> {
    const foreground = opts?.foreground ?? true;
    const signal = opts?.signal;
    const inheritedCtx = opts ? callAttemptContexts.get(opts) : undefined;
    const rateLimitState = inheritedCtx?.rateLimitState ?? { retries: 0 };
    const regrantState = inheritedCtx?.regrantState ?? { done: false };
    const headerDepth = inheritedCtx?.headerDepth ?? 0;

    if (typeof extraHeaders === 'function' && headerDepth > 0) {
      throw new ZarzError('Nested dynamic headers are not allowed');
    }

    await this.refresh(true, { foreground, signal });

    let providerRetries = 0;
    let concurrentCredRetries = 0;
    let sessionMismatchRetries = 0;
    let recoveredOnce = false;
    const cleanPath = path.split('?')[0] ?? path;

    for (;;) {
      if (signal?.aborted) throw makeAbortError();
      const preCurrent = this.record;
      if (!isHeld(preCurrent)) {
        throw new VerificationRequiredError();
      }
      this.clearExpiredTimestampIfPastEnd();
      if (this.isRefused()) throw new ZarzError('Provider temporarily refusing requests', { status: 403, code: 'FORBIDDEN' });
      if (!isUsable(preCurrent, this.now())) {
        if (recoveredOnce || regrantState.done) {
          await this.withLock(async () => this.lose(preCurrent));
          throw new VerificationRequiredError();
        }
        await this.regrantPastEndOrThrow(foreground, signal);
        recoveredOnce = true;
        regrantState.done = true;
        continue;
      }
      await this.throttle.beforeRequest({ foreground, signal });

      let resolvedExtraHeaders: Record<string, string>;
      let attemptCtx: CallAttemptContext | undefined;
      if (typeof extraHeaders === 'function') {
        const attemptOpts: ZarzCallOptions = { foreground, signal };
        attemptCtx = {
          rateLimitState,
          regrantState,
          headerDepth: headerDepth + 1,
        };
        callAttemptContexts.set(attemptOpts, attemptCtx);
        resolvedExtraHeaders = await extraHeaders(attemptOpts);
        if (signal?.aborted) throw makeAbortError();
      } else {
        resolvedExtraHeaders = extraHeaders;
      }

      if (typeof extraHeaders === 'function') {
        await this.throttle.beforeRequest({ foreground, signal });
      }

      const opGen = this.generation;
      const current = this.record;
      if (!isHeld(current)) {
        throw new VerificationRequiredError();
      }
      if (!isUsable(current, this.now())) {
        if (recoveredOnce || regrantState.done) {
          await this.withLock(async () => this.lose(current));
          throw new VerificationRequiredError();
        }
        await this.regrantPastEndOrThrow(foreground, signal);
        recoveredOnce = true;
        regrantState.done = true;
        continue;
      }
      // P3-1: if credentials rotated between ticket issuance and signing, re-mint so ticket and HMAC share the same session.
      if (
        attemptCtx?.ticketSessionId &&
        attemptCtx.ticketSessionId !== current.session_id &&
        sessionMismatchRetries < MAX_CONCURRENT_CRED_RETRIES
      ) {
        sessionMismatchRetries++;
        continue;
      }

      const signed = signedHeaders({
        sessionId: current.session_id,
        sessionSecret: current.session_secret,
        appVersion: this.appVersion,
        method,
        path: `/v2${cleanPath}`,
        body: text ?? '',
        nowMs: this.now(),
        nonce: this.randomHexImpl(12),
      });
      const response = await this.send(
        method,
        `${this.baseUrl}${path}`,
        text,
        {
          ...signed,
          ...resolvedExtraHeaders,
        },
        signal,
      );
      const parsed = parseJsonObject(response.text);

      if (response.status >= 200 && response.status <= 299) {
        if (!parsed) throw new ZarzError(`Invalid JSON response for ${cleanPath}`);
        if (cleanPath === '/tickets') this.clearRefusal();
        if (inheritedCtx) {
          inheritedCtx.ticketSessionId = current.session_id;
        } else if (cleanPath !== '/tickets') {
          this.ambiguousBootstrapFailures = 0;
        }
        return parsed;
      }

      const safeCode = sanitizeErrorCode(strField(parsed, 'code'));
      const safeOrigin = sanitizeErrorOrigin(strField(parsed, 'origin'));
      const retryAfterMs = parseRetryAfterMs(response.retryAfterHeader, parsed, this.now());

      if (response.status === 429) {
        if (await this.throttle.onRateLimited(retryAfterMs, rateLimitState.retries, { foreground, signal })) {
          rateLimitState.retries++;
          continue;
        }
        const secs =
          retryAfterMs !== null ? Math.ceil(retryAfterMs / 1_000) : Math.ceil(this.throttle.remainingMs() / 1_000);
        throw new ZarzError(formatZarzHttpError(429, cleanPath, parsed, secs > 0 ? secs : undefined), {
          status: 429,
          code: safeCode || 'RATE_LIMITED',
          rateLimited: true,
          retryAfterSeconds: secs > 0 ? secs : undefined,
        });
      }

      if (
        canRetryProvider(response.status, safeCode, safeOrigin, parsed, retryAfterMs) &&
        providerRetries < MAX_PROVIDER_RETRIES
      ) {
        providerRetries++;
        await this.sleep(retryAfterMs !== null ? Math.max(0, retryAfterMs) : this.providerRetryDelayMs, signal);
        continue;
      }

      if (rejectsSession(response.status, safeCode, safeOrigin)) {
        const challenge = this.extractChallengeUrl(parsed);
        if (challenge) {
          await this.withLock(async () => this.lose(current));
          throw new VerificationRequiredError(challenge);
        }

        // Fast-path: if a concurrent refresh already rotated credentials, re-sign & retry immediately.
        const latest = this.record;
        if (!sameCredentials(latest, current) && isUsable(latest, this.now()) && concurrentCredRetries < MAX_CONCURRENT_CRED_RETRIES) {
          concurrentCredRetries++;
          continue;
        }

        // Confirmed 2nd rejection after recovery -> drop session now.
        if (recoveredOnce || regrantState.done) {
          await this.withLock(async () => this.lose(current));
          throw new VerificationRequiredError();
        }

        // 1st rejection without challengeUrl: on 428 go straight to silent /v2/bootstrap;
        // on 401/403 try forced refresh once, then silent /v2/bootstrap once.
        const recovery = await this.recoverRejectedSession(current, response.status, opGen, foreground, signal);
        if (recovery.kind === 'recovered') {
          recoveredOnce = true;
          continue;
        }
        if (recovery.kind === 'forgotten') {
          throw new VerificationRequiredError();
        }
        if (recovery.kind === 'challenge') {
          await this.withLock(async () => this.lose(current));
          throw new VerificationRequiredError(recovery.url);
        }
        if (recovery.kind === 'transient') {
          // Preserve stored session on transient recovery failure (429 / 5xx / network / timeout).
          throw recovery.error;
        }
        await this.withLock(async () => this.lose(current));
        throw new VerificationRequiredError();
      }

      if (response.status === 403 && cleanPath === '/tickets') {
        this.recordOpaqueRefusal();
      }
      // Never include raw upstream error body text in thrown exceptions.
      throw new ZarzError(formatZarzHttpError(response.status, cleanPath, parsed), {
        status: response.status,
        code: safeCode || undefined,
      });
    }
  }

  private async recoverRejectedSession(
    used: ZarzSessionRecord,
    statusCode: number,
    opGen: number,
    foreground: boolean,
    signal?: AbortSignal,
  ): Promise<RecoveryOutcome> {
    if (statusCode === 428) {
      return this.trySilentBootstrap(used, opGen, foreground, signal);
    }
    const refreshOutcome = await this.runSingleFlightRefresh({
      onlyIfDue: false,
      foreground,
      callerSignal: signal,
    });
    if (refreshOutcome.kind === 'renewed') return { kind: 'recovered' };
    if (refreshOutcome.kind === 'forgotten') return { kind: 'forgotten' };
    if (refreshOutcome.kind === 'challenge') return { kind: 'challenge', url: refreshOutcome.url };
    if (refreshOutcome.kind === 'transient') return { kind: 'transient', error: refreshOutcome.error };

    // Forced refresh was rejected/skipped without challenge -> attempt silent GET /v2/bootstrap once.
    return this.trySilentBootstrap(used, opGen, foreground, signal);
  }

  private async regrantPastEndOrThrow(foreground: boolean, signal?: AbortSignal): Promise<void> {
    const outcome = await this.runSingleFlightRegrant({
      foreground,
      callerSignal: signal,
      allowWhileRefused: false,
    });
    if (outcome.kind === 'recovered') return;
    if (outcome.kind === 'challenge') throw new VerificationRequiredError(outcome.url);
    if (outcome.kind === 'transient') throw outcome.error;
    throw new VerificationRequiredError();
  }

  /**
   * Detached single-flight silent re-grant for a held session past its `expires_at`.
   * Caller `AbortSignal` unsubscribes the caller without aborting an in-flight bootstrap/save,
   * while `forget()` / `dispose()` (`generation`) and `canPersist` still win.
   */
  private runSingleFlightRegrant(opts: {
    foreground: boolean;
    callerSignal?: AbortSignal;
    allowWhileRefused?: boolean;
  }): Promise<RecoveryOutcome> {
    if (opts.callerSignal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    let run = this.regrantInFlight;
    if (!run) {
      if (this.canPersist && !this.canPersist()) {
        return Promise.resolve({ kind: 'forgotten' });
      }
      const nowMs = this.now();
      if (!isHeld(this.record)) {
        return Promise.resolve({ kind: 'forgotten' });
      }
      if (isUsable(this.record, nowMs)) {
        return Promise.resolve({ kind: 'recovered' });
      }
      this.clearExpiredTimestampIfPastEnd(nowMs);
      if (!opts.allowWhileRefused && this.isRefused()) {
        return Promise.resolve({
          kind: 'transient',
          error: new ZarzError('Provider temporarily refusing requests', { status: 403, code: 'FORBIDDEN' }),
        });
      }
      const opGen = this.generation;
      const used = this.record;
      const created = this.performRegrantPastEnd(used, opGen, opts.foreground, Boolean(opts.allowWhileRefused)).finally(() => {
        if (this.regrantInFlight === created) {
          this.regrantInFlight = null;
        }
      });
      this.regrantInFlight = created;
      run = created;
    }
    return awaitWithSignal(run, opts.callerSignal);
  }

  private async performRegrantPastEnd(
    used: ZarzSessionRecord,
    opGen: number,
    foreground: boolean,
    allowWhileRefused: boolean,
  ): Promise<RecoveryOutcome> {
    const res = await this.trySilentBootstrap(used, opGen, foreground, undefined, {
      forExpired: true,
      allowWhileRefused,
    });
    if (res.kind === 'challenge' || res.kind === 'rejected') {
      await this.withLock(async () => {
        if (opGen === this.generation && (!this.canPersist || this.canPersist())) {
          this.lose(used);
        }
      });
    }
    return res;
  }

  private async trySilentBootstrap(
    used: ZarzSessionRecord,
    opGen: number,
    foreground: boolean,
    signal?: AbortSignal,
    opts?: { forExpired?: boolean; allowWhileRefused?: boolean },
  ): Promise<RecoveryOutcome> {
    return this.withLock(async (): Promise<RecoveryOutcome> => {
      if (opGen !== this.generation || (this.canPersist && !this.canPersist())) {
        return { kind: 'forgotten' };
      }
      if (signal?.aborted) throw makeAbortError();

      const nowMs = this.now();
      if (opts?.forExpired && isUsable(this.record, nowMs)) {
        return { kind: 'recovered' };
      }
      if (!opts?.forExpired && !sameCredentials(this.record, used) && isUsable(this.record, nowMs)) {
        return { kind: 'recovered' };
      }
      if (!opts?.allowWhileRefused && this.isRefused()) {
        return {
          kind: 'transient',
          error: new ZarzError('Provider temporarily refusing requests', { status: 403, code: 'FORBIDDEN' }),
        };
      }
      if (this.lastBootstrapFailureMs !== null && nowMs - this.lastBootstrapFailureMs < BOOTSTRAP_COOLDOWN_MS) {
        return {
          kind: 'transient',
          error: new ZarzError('Silent bootstrap cooling down after recent transient failure', {
            code: 'UPSTREAM_ERROR',
          }),
        };
      }

      const url = `${this.baseUrl}/bootstrap?app_version=${urlEncoded(this.appVersion)}&install_id=${urlEncoded(this.record.install_id)}`;
      let response: RawReply;
      try {
        await this.throttle.beforeRequest({ foreground, signal });
        response = await this.send('GET', url, null, {}, signal);
      } catch (error) {
        if (error instanceof ZarzTimeoutError || error instanceof ZarzError) {
          this.lastBootstrapFailureMs = this.now();
          return { kind: 'transient', error };
        }
        if (isAbortError(error)) {
          if (opGen !== this.generation) return { kind: 'forgotten' };
          throw error;
        }
        this.lastBootstrapFailureMs = this.now();
        return { kind: 'transient', error: toTransientError(error) };
      }

      if (opGen !== this.generation || (this.canPersist && !this.canPersist())) {
        return { kind: 'forgotten' };
      }

      const parsed = parseJsonObject(response.text);
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.retryAfterHeader, parsed, this.now());
        const clamped = this.throttle.recordRateLimit(retryAfterMs ?? BROKER_RATE_LIMIT_BASE_MS);
        this.lastBootstrapFailureMs = this.now();
        const safeCode = sanitizeErrorCode(strField(parsed, 'code'));
        const secs = Math.ceil(clamped / 1_000);
        return {
          kind: 'transient',
          error: new ZarzError(formatZarzHttpError(429, '/bootstrap', parsed, secs > 0 ? secs : undefined), {
            status: 429,
            code: safeCode || 'RATE_LIMITED',
            rateLimited: true,
            retryAfterSeconds: secs,
          }),
        };
      }
      if (response.status === 408 || response.status === 425 || (response.status >= 500 && response.status <= 599)) {
        this.lastBootstrapFailureMs = this.now();
        const safeCode = sanitizeErrorCode(strField(parsed, 'code'));
        return {
          kind: 'transient',
          error: new ZarzError(formatZarzHttpError(response.status, '/bootstrap', parsed), {
            status: response.status,
            code: safeCode || undefined,
          }),
        };
      }
      if (response.status < 200 || response.status > 299) {
        const challenge = this.extractChallengeUrl(parsed);
        if (challenge) return { kind: 'challenge', url: challenge };
        const safeCode = sanitizeErrorCode(strField(parsed, 'code'));
        const safeOrigin = sanitizeErrorOrigin(strField(parsed, 'origin'));
        const safeAction = sanitizeErrorAction(strField(parsed, 'action'));
        const rawAction = strField(parsed, 'action').trim().toLowerCase();
        // P2-4: only explicit broker session-rejection codes drop the session immediately.
        if (isBootstrapSessionRejection(response.status, safeCode, safeOrigin, safeAction)) {
          return { kind: 'rejected' };
        }
        const err = new ZarzError(formatZarzHttpError(response.status, '/bootstrap', parsed), {
          status: response.status,
          code: safeCode || undefined,
        });
        if (parsed?.retryable === true || RETRY_ACTIONS.has(rawAction)) {
          this.lastBootstrapFailureMs = this.now();
          return { kind: 'transient', error: err };
        }
        // R-3: JSON 4xx replies count toward the 3-strike verification threshold; 3xx and HTML never count.
        if (response.status >= 400 && response.status <= 499 && !isHtmlReply(response) && parsed !== null) {
          return this.recordAmbiguousBootstrapFailure(err);
        }
        this.lastBootstrapFailureMs = this.now();
        return { kind: 'transient', error: err };
      }
      if (isHtmlReply(response)) {
        this.lastBootstrapFailureMs = this.now();
        return { kind: 'transient', error: new ZarzError('Verification service returned HTML instead of JSON') };
      }
      if (!parsed) {
        // R-3: empty or malformed non-HTML 2xx counts toward the 3-strike threshold.
        return this.recordAmbiguousBootstrapFailure(new ZarzError('Verification service returned invalid JSON'));
      }

      const sessionId = strField(parsed, 'session_id');
      const sessionSecret = strField(parsed, 'session_secret');
      if (sessionId.trim() && sessionSecret.trim()) {
        const next: ZarzSessionRecord = {
          ...this.record,
          session_id: sessionId,
          session_secret: sessionSecret,
          expires_at: strField(parsed, 'expires_at'),
        };
        if (!isUsable(next, this.now())) {
          return { kind: 'rejected' };
        }
        const saved = this.saveIfCurrent(next, opGen);
        return saved ? { kind: 'recovered' } : { kind: 'forgotten' };
      }

      const challenge = this.extractChallengeUrl(parsed);
      if (challenge) return { kind: 'challenge', url: challenge };
      // R-3: empty/ambiguous 2xx JSON without session or challenge counts toward the 3-strike threshold.
      return this.recordAmbiguousBootstrapFailure(
        new ZarzError('Verification service returned neither a session nor a challenge'),
      );
    });
  }

  private recordAmbiguousBootstrapFailure(error: Error): RecoveryOutcome {
    this.ambiguousBootstrapFailures++;
    if (this.ambiguousBootstrapFailures >= MAX_AMBIGUOUS_BOOTSTRAP_FAILURES) {
      this.ambiguousBootstrapFailures = 0;
      this.lastBootstrapFailureMs = null;
      return { kind: 'rejected' };
    }
    this.lastBootstrapFailureMs = this.now();
    return { kind: 'transient', error };
  }

  /** Refreshes within the last hour (or immediately when `onlyIfDue = false`); failures keep the old session. */
  private async refresh(onlyIfDue: boolean, opts?: ZarzCallOptions, allowWhileRefused = false): Promise<boolean> {
    const outcome = await this.runSingleFlightRefresh({
      onlyIfDue,
      foreground: opts?.foreground ?? false,
      callerSignal: opts?.signal,
      allowWhileRefused,
    });
    return outcome.kind === 'renewed';
  }

  /**
   * Detached single-flight refresh: runs via `refreshInFlight` backed only by its own internal
   * timeout `AbortController` (aborted on `forget()`/`dispose()`), so caller `AbortSignal`
   * cancellation never aborts an in-flight token rotation & `safeStorage` persist while still
   * strictly honoring `generation`/`canPersist`.
   */
  private runSingleFlightRefresh(opts: {
    onlyIfDue: boolean;
    foreground: boolean;
    callerSignal?: AbortSignal;
    allowWhileRefused?: boolean;
  }): Promise<RefreshOutcome> {
    if (opts.callerSignal?.aborted) {
      return Promise.reject(makeAbortError());
    }

    let run = this.refreshInFlight;
    if (!run) {
      if (this.canPersist && !this.canPersist()) {
        return Promise.resolve({ kind: 'skipped' });
      }
      if (!opts.allowWhileRefused && this.isRefused()) return Promise.resolve({ kind: 'skipped' });
      const nowMs = this.now();
      if (!isUsable(this.record, nowMs)) {
        return Promise.resolve({ kind: 'skipped' });
      }
      const expiryMs = parseExpiryMs(this.record.expires_at);
      if (opts.onlyIfDue && (expiryMs === null || expiryMs - nowMs > REFRESH_WINDOW_MS)) {
        return Promise.resolve({ kind: 'not_due' });
      }

      const created = this.performRefreshLocked(opts.onlyIfDue, opts.foreground, Boolean(opts.allowWhileRefused)).finally(() => {
        if (this.refreshInFlight === created) {
          this.refreshInFlight = null;
        }
      });
      this.refreshInFlight = created;
      run = created;
    }

    return awaitWithSignal(run, opts.callerSignal);
  }

  private performRefreshLocked(onlyIfDue: boolean, foreground: boolean, allowWhileRefused = false): Promise<RefreshOutcome> {
    const opGen = this.generation;
    return this.withLock(async (): Promise<RefreshOutcome> => {
      if (opGen !== this.generation) return { kind: 'forgotten' };
      if (this.canPersist && !this.canPersist()) return { kind: 'skipped' };
      const wasRefused = this.isRefused();
      if (!allowWhileRefused && wasRefused) return { kind: 'skipped' };

      const nowMs = this.now();
      const snap = this.record;
      if (!isUsable(snap, nowMs)) return { kind: 'skipped' };
      const expiryMs = parseExpiryMs(snap.expires_at);
      if (onlyIfDue && (expiryMs === null || expiryMs - nowMs > REFRESH_WINDOW_MS)) {
        return { kind: 'not_due' };
      }

      const text = JSON.stringify({ install_id: snap.install_id });
      try {
        await this.throttle.beforeRequest({ foreground });
        const signed = signedHeaders({
          sessionId: snap.session_id,
          sessionSecret: snap.session_secret,
          appVersion: this.appVersion,
          method: 'POST',
          path: '/v2/session/refresh',
          body: text,
          nowMs,
          nonce: this.randomHexImpl(12),
        });
        // Detached from caller AbortSignal: only internal callTimeoutMs & forget()/dispose() abort this call.
        const response = await this.send('POST', `${this.baseUrl}/session/refresh`, text, signed);
        if (opGen !== this.generation) return { kind: 'forgotten' };
        if (this.canPersist && !this.canPersist()) return { kind: 'skipped' };

        const fields = parseJsonObject(response.text);
        if (response.status >= 200 && response.status <= 299) {
          if (!fields) return { kind: 'transient', error: new ZarzError('Invalid JSON from /session/refresh') };
          const next: ZarzSessionRecord = {
            ...snap,
            session_id: strField(fields, 'session_id').trim() || snap.session_id,
            session_secret: strField(fields, 'session_secret').trim() || snap.session_secret,
            expires_at: strField(fields, 'expires_at').trim() || snap.expires_at,
          };
          if (!isUsable(next, this.now())) {
            return {
              kind: 'transient',
              error: new ZarzError('Session refresh returned an already-expired session; check device clock'),
            };
          }
          const saved = this.saveIfCurrent(next, opGen);
          if (!saved) {
            return opGen !== this.generation ? { kind: 'forgotten' } : { kind: 'skipped' };
          }
          return { kind: 'renewed' };
        }

        if (response.status === 429) {
          const retryAfterMs = parseRetryAfterMs(response.retryAfterHeader, fields, this.now());
          const clamped = this.throttle.recordRateLimit(retryAfterMs ?? BROKER_RATE_LIMIT_BASE_MS);
          const safeCode = sanitizeErrorCode(strField(fields, 'code'));
          const secs = Math.ceil(clamped / 1_000);
          return {
            kind: 'transient',
            error: new ZarzError(formatZarzHttpError(429, '/session/refresh', fields, secs > 0 ? secs : undefined), {
              status: 429,
              code: safeCode || 'RATE_LIMITED',
              rateLimited: true,
              retryAfterSeconds: secs,
            }),
          };
        }
        if (response.status >= 500 && response.status <= 599) {
          const safeCode = sanitizeErrorCode(strField(fields, 'code'));
          return {
            kind: 'transient',
            error: new ZarzError(formatZarzHttpError(response.status, '/session/refresh', fields), {
              status: response.status,
              code: safeCode || undefined,
            }),
          };
        }

        const challenge = this.extractChallengeUrl(fields);
        const safeCode = sanitizeErrorCode(strField(fields, 'code'));
        const safeOrigin = sanitizeErrorOrigin(strField(fields, 'origin'));
        if (response.status === 403 && !challenge && !rejectsSession(response.status, safeCode, safeOrigin)) {
          this.recordOpaqueRefusal(wasRefused);
        }
        return challenge ? { kind: 'challenge', url: challenge } : { kind: 'rejected' };
      } catch (error) {
        if (isAbortError(error)) {
          if (opGen !== this.generation) return { kind: 'forgotten' };
          return { kind: 'transient', error: toTransientError(error) };
        }
        return { kind: 'transient', error: toTransientError(error) };
      }
    });
  }

  private extractChallengeUrl(body: Record<string, unknown> | null): string {
    if (!body) return '';
    const challengeUrl = strField(body, 'challenge_url').trim();
    if (challengeUrl) return challengeUrl;
    const authUrl = strField(body, 'auth_url').trim();
    if (authUrl) return authUrl;
    const challengeId = strField(body, 'challenge_id').trim();
    if (challengeId) {
      return `${this.baseUrl}/challenge?id=${urlEncoded(challengeId)}&cb=${urlEncoded(`${ZARZ_CALLBACK}?cb_version=v2grant`)}`;
    }
    return '';
  }

  private async send(
    method: string,
    url: string,
    body: string | null,
    headers: Record<string, string>,
    externalSignal?: AbortSignal,
  ): Promise<RawReply> {
    if (externalSignal?.aborted) throw makeAbortError();
    const controller = new AbortController();
    this.activeAborts.add(controller);
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.callTimeoutMs);
    try {
      const reqHeaders: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': this.userAgent(),
        ...headers,
      };
      if (body !== null) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      const res = await this.fetchImpl(url, {
        method,
        headers: reqHeaders,
        body: body ?? undefined,
        redirect: 'manual',
        signal: controller.signal,
      });
      const text = await res.text();
      const retryAfterHeader = typeof res.headers?.get === 'function' ? res.headers.get('Retry-After') : null;
      const contentType = typeof res.headers?.get === 'function' ? res.headers.get('Content-Type') : null;
      return { status: res.status, text, retryAfterHeader, contentType };
    } catch (error) {
      // GRIFFIN: distinguish internal 30s timeout from external user cancellation so UI shows error + Retry (B9).
      if (timedOut && !externalSignal?.aborted) {
        throw new ZarzTimeoutError('Verification request timed out');
      }
      throw error;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      this.activeAborts.delete(controller);
    }
  }

  private saveIfCurrent(next: ZarzSessionRecord, expectedGen: number, signal?: AbortSignal): boolean {
    if (expectedGen !== this.generation || signal?.aborted) return false;
    if (this.canPersist && !this.canPersist()) return false;
    this.saveUnchecked(next);
    return true;
  }

  private clearRefusal(): void {
    const hadRefusal = this._refusedUntilMs !== null;
    this.consecutiveRefusals = 0;
    this._refusedUntilMs = null;
    if (hadRefusal) this.emitChange();
  }

  private recordOpaqueRefusal(forceRefuse = false): void {
    this.refusedUntilMs; // Clears expired refusal window & counter before counting.
    this.consecutiveRefusals++;
    if (forceRefuse || this.consecutiveRefusals >= REFUSAL_THRESHOLD) {
      this._refusedUntilMs = this.now() + REFUSAL_COOLDOWN_MS;
      this.emitChange();
    }
  }

  private clearExpiredTimestampIfPastEnd(nowMs = this.now()): void {
    const pastEndNow = isHeld(this.record) && !isUsable(this.record, nowMs);
    if (pastEndNow && (this._expiresAtMs !== null || !this._pastEnd)) {
      this._expiresAtMs = null;
      this._pastEnd = true;
      this.emitChange();
    }
  }

  private saveUnchecked(next: ZarzSessionRecord): void {
    this.record = next;
    this.storage.write(this.storageKey, JSON.stringify(next));
    const nowMs = this.now();
    const held = isHeld(next);
    const usable = isUsable(next, nowMs);
    this._verified = held;
    this._expiresAtMs = usable ? parseExpiryMs(next.expires_at) : null;
    this._pastEnd = held && !usable;
    this.consecutiveRefusals = 0;
    this._refusedUntilMs = null;
    if (usable) {
      this._expired = false;
      this.ambiguousBootstrapFailures = 0;
      this.lastBootstrapFailureMs = null;
    }
    this.emitChange();
  }

  private lose(stale: ZarzSessionRecord): void {
    if (this.record !== stale || !stale.session_id.trim()) return;
    this.record = clearedRecord(stale);
    this.storage.write(this.storageKey, JSON.stringify(this.record));
    this._verified = false;
    this._expiresAtMs = null;
    this._pastEnd = false;
    this._expired = true;
    this.consecutiveRefusals = 0;
    this._refusedUntilMs = null;
    this.ambiguousBootstrapFailures = 0;
    this.lastBootstrapFailureMs = null;
    this.emitChange();
    for (const listener of this.lostListeners) {
      try {
        listener();
      } catch {
        // Isolate listener failures.
      }
    }
  }

  private emitChange(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        // Isolate listener failures.
      }
    }
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lockTail.then(fn, fn);
    this.lockTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
