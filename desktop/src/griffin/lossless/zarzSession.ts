import {
  VerificationRequiredError,
  ZARZ_BASE,
  ZARZ_CALLBACK,
  ZARZ_DEFAULT_USER_AGENT,
  ZARZ_PLATFORM,
  ZarzError,
  ZarzTimeoutError,
  randomHex,
  signedHeaders,
  urlEncoded,
  withCallback,
} from './zarzProtocol';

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
  /** Optional guard checked immediately before persisting a new/refreshed session (e.g. provider still enabled). */
  canPersist?: () => boolean;
}

const CALL_TIMEOUT_MS = 30_000;
const PROVIDER_RETRY_DELAY_MS = 1_500;
const REFRESH_WINDOW_MS = 60 * 60 * 1_000;
const MAX_PROVIDER_RETRIES = 2;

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

function isUsable(record: ZarzSessionRecord, nowMs: number): boolean {
  if (!record.session_id.trim() || !record.session_secret.trim()) return false;
  const expiry = parseExpiryMs(record.expires_at);
  return expiry === null || nowMs < expiry;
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

const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{1,40}$/;

/**
 * Signed session with the `api.zarz.moe` broker, scoped per `appVersion`.
 * Ported 1:1 from Griffin-Desktop `ZarzSession.kt`.
 */
export class ZarzSession {
  readonly appVersion: string;
  readonly storageKey: string;

  private readonly storage: ZarzSessionStorage;
  private readonly userAgent: () => string;
  private readonly baseUrl: string;
  private readonly fetchImpl: ZarzFetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly randomHexImpl: (bytes: number) => string;
  private readonly callTimeoutMs: number;
  private readonly providerRetryDelayMs: number;
  private readonly canPersist?: () => boolean;

  private record: ZarzSessionRecord;
  private _verified = false;
  private _expiresAtMs: number | null = null;
  private _expired = false;
  private generation = 0;
  private readonly activeAborts = new Set<AbortController>();

  private lockTail: Promise<void> = Promise.resolve();
  private readonly lostListeners = new Set<() => void>();
  private readonly changeListeners = new Set<() => void>();

  constructor(options: ZarzSessionOptions) {
    this.appVersion = options.appVersion;
    this.storageKey = `zarz_session_${options.appVersion.split('@')[0]}`;
    this.storage = options.storage;
    this.userAgent = options.userAgent ?? (() => ZARZ_DEFAULT_USER_AGENT);
    this.baseUrl = (options.baseUrl ?? ZARZ_BASE).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.sleep =
      options.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        }));
    this.randomHexImpl = options.randomHexImpl ?? randomHex;
    this.callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
    this.providerRetryDelayMs = options.providerRetryDelayMs ?? PROVIDER_RETRY_DELAY_MS;
    this.canPersist = options.canPersist;

    this.record = parseRecord(this.storage.read(this.storageKey), this.randomHexImpl) ?? defaultRecord(this.randomHexImpl);
    this._verified = isUsable(this.record, this.now());
    this._expiresAtMs = this._verified ? parseExpiryMs(this.record.expires_at) : null;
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

  get expired(): boolean {
    return this._expired;
  }

  get installId(): string {
    return this.record.install_id;
  }

  onLost(listener: () => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Reports an expired session as lost immediately without waiting for the next request. */
  check(): void {
    if (!isUsable(this.record, this.now())) {
      this.lose(this.record);
    }
  }

  /** Renews in the last hour without captcha, then checks expiry. */
  async renewOrCheck(signal?: AbortSignal): Promise<void> {
    if (this.canPersist && !this.canPersist()) return;
    await this.refresh(true, signal);
    this.check();
  }

  /** Renews immediately regardless of time remaining; returns new expiry epoch ms or null. */
  async renewNow(signal?: AbortSignal): Promise<number | null> {
    if (this.canPersist && !this.canPersist()) return null;
    const renewed = await this.refresh(false, signal);
    this.check();
    return renewed ? this._expiresAtMs : null;
  }

  /** Re-reads the store (e.g. on startup after storage is wired) and detects expired sessions. */
  reload(): void {
    const loaded = parseRecord(this.storage.read(this.storageKey), this.randomHexImpl);
    if (loaded) this.record = loaded;
    const usable = isUsable(this.record, this.now());
    const nextExpiry = usable ? parseExpiryMs(this.record.expires_at) : null;
    const changed = this._verified !== usable || this._expiresAtMs !== nextExpiry;
    this._verified = usable;
    this._expiresAtMs = nextExpiry;
    if (!usable) {
      this.lose(this.record);
    } else if (changed) {
      this.emitChange();
    }
  }

  /** Aborts any in-flight network requests and invalidates pending session saves. */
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

  /** Drops the session by hand (user turned provider off): no `lost` event and `expired = false`. */
  forget(): void {
    this.abortInFlight();
    this._expired = false;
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
      const response = await this.send('GET', url, null, {}, signal);
      if (opGen !== this.generation || signal?.aborted) throw makeAbortError();
      if (response.status < 200 || response.status > 299) {
        throw new ZarzError(`Verification service returned HTTP ${response.status}`, { status: response.status });
      }
      const body = parseJsonObject(response.text);
      if (!body) throw new ZarzError('Verification service returned invalid JSON');

      const sessionId = strField(body, 'session_id');
      const sessionSecret = strField(body, 'session_secret');
      if (sessionId.trim() && sessionSecret.trim()) {
        const saved = this.saveIfCurrent(
          {
            ...this.record,
            session_id: sessionId,
            session_secret: sessionSecret,
            expires_at: strField(body, 'expires_at'),
          },
          opGen,
          signal,
        );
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
      const response = await this.send('POST', `${this.baseUrl}/session/exchange`, payload, {}, signal);
      if (opGen !== this.generation || signal?.aborted) throw makeAbortError();
      if (response.status < 200 || response.status > 299) {
        throw new ZarzError(`Verification was not accepted (HTTP ${response.status})`, { status: response.status });
      }
      const fields = parseJsonObject(response.text);
      const sessionId = strField(fields, 'session_id');
      const sessionSecret = strField(fields, 'session_secret');
      if (!sessionId.trim() || !sessionSecret.trim()) {
        throw new ZarzError('Verification response held no session');
      }
      const saved = this.saveIfCurrent(
        {
          ...this.record,
          session_id: sessionId,
          session_secret: sessionSecret,
          expires_at: strField(fields, 'expires_at'),
        },
        opGen,
        signal,
      );
      if (!saved) throw makeAbortError();
    });
  }

  /** Signed POST to [path] under `/v2`. */
  async post(
    path: string,
    body: Record<string, unknown>,
    extraHeaders: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    return this.call('POST', path, JSON.stringify(body), extraHeaders);
  }

  /** Signed GET to [path] under `/v2` (query string excluded from signature). */
  async get(path: string): Promise<Record<string, unknown>> {
    return this.call('GET', path, null, {});
  }

  private async call(
    method: string,
    path: string,
    text: string | null,
    extraHeaders: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    await this.refresh(true);
    let providerRetries = 0;

    for (;;) {
      const current = this.record;
      if (!isUsable(current, this.now())) {
        await this.withLock(async () => this.lose(current));
        throw new VerificationRequiredError();
      }
      const cleanPath = `/v2${path.split('?')[0] ?? path}`;
      const signed = signedHeaders({
        sessionId: current.session_id,
        sessionSecret: current.session_secret,
        appVersion: this.appVersion,
        method,
        path: cleanPath,
        body: text ?? '',
        nowMs: this.now(),
        nonce: this.randomHexImpl(12),
      });
      const response = await this.send(method, `${this.baseUrl}${path}`, text, {
        ...signed,
        ...extraHeaders,
      });
      const parsed = parseJsonObject(response.text);
      const code = strField(parsed, 'code').toUpperCase();
      const origin = strField(parsed, 'origin').toLowerCase();

      if (response.status >= 200 && response.status <= 299) {
        if (!parsed) throw new ZarzError(`Invalid JSON response for ${path.split('?')[0]}`);
        return parsed;
      }
      if (
        response.status === 503 &&
        origin === 'provider' &&
        code === 'PROVIDER_UNAVAILABLE' &&
        providerRetries < MAX_PROVIDER_RETRIES
      ) {
        providerRetries++;
        await this.sleep(this.providerRetryDelayMs);
        continue;
      }
      if (
        (response.status === 401 && code === 'SESSION_INVALID') ||
        (response.status === 428 && code === 'VERIFY_REQUIRED')
      ) {
        await this.withLock(async () => this.lose(current));
        throw new VerificationRequiredError();
      }
      // Never include raw upstream error body text in thrown exceptions.
      const safeCode = SAFE_ERROR_CODE_RE.test(code) ? code : undefined;
      throw new ZarzError(
        `HTTP ${response.status} for ${path.split('?')[0]}${safeCode ? ` (${safeCode})` : ''}`,
        { status: response.status, code: safeCode },
      );
    }
  }

  /** Refreshes within the last hour (or immediately when `onlyIfDue = false`); failures keep the old session. */
  private async refresh(onlyIfDue: boolean, signal?: AbortSignal): Promise<boolean> {
    const opGen = this.generation;
    return this.withLock(async () => {
      if (opGen !== this.generation || signal?.aborted) return false;
      if (this.canPersist && !this.canPersist()) return false;
      const nowMs = this.now();
      const expiryMs = parseExpiryMs(this.record.expires_at);
      if (expiryMs === null) return false;
      if (!isUsable(this.record, nowMs)) return false;
      if (onlyIfDue && expiryMs - nowMs > REFRESH_WINDOW_MS) return false;

      const text = JSON.stringify({ install_id: this.record.install_id });
      try {
        const signed = signedHeaders({
          sessionId: this.record.session_id,
          sessionSecret: this.record.session_secret,
          appVersion: this.appVersion,
          method: 'POST',
          path: '/v2/session/refresh',
          body: text,
          nowMs,
          nonce: this.randomHexImpl(12),
        });
        const response = await this.send('POST', `${this.baseUrl}/session/refresh`, text, signed, signal);
        if (opGen !== this.generation || signal?.aborted) return false;
        if (response.status < 200 || response.status > 299) {
          return false;
        }
        const fields = parseJsonObject(response.text);
        if (!fields) return false;
        return this.saveIfCurrent(
          {
            ...this.record,
            session_id: strField(fields, 'session_id').trim() || this.record.session_id,
            session_secret: strField(fields, 'session_secret').trim() || this.record.session_secret,
            expires_at: strField(fields, 'expires_at').trim() || this.record.expires_at,
          },
          opGen,
          signal,
        );
      } catch (error) {
        if (isAbortError(error)) {
          if (opGen !== this.generation) return false;
          throw error;
        }
        return false;
      }
    });
  }

  private async send(
    method: string,
    url: string,
    body: string | null,
    headers: Record<string, string>,
    externalSignal?: AbortSignal,
  ): Promise<{ status: number; text: string }> {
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
      return { status: res.status, text };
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

  private saveUnchecked(next: ZarzSessionRecord): void {
    this.record = next;
    this.storage.write(this.storageKey, JSON.stringify(next));
    const usable = isUsable(next, this.now());
    this._verified = usable;
    this._expiresAtMs = usable ? parseExpiryMs(next.expires_at) : null;
    if (usable) this._expired = false;
    this.emitChange();
  }

  private lose(stale: ZarzSessionRecord): void {
    if (this.record !== stale || !stale.session_id.trim()) return;
    this.record = clearedRecord(stale);
    this.storage.write(this.storageKey, JSON.stringify(this.record));
    this._verified = false;
    this._expiresAtMs = null;
    this._expired = true;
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
