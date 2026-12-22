import crypto from 'node:crypto';

/**
 * Pure protocol helpers for the `api.zarz.moe` signed broker (`ZARZ-HMAC-V1`).
 * Ported from Griffin-Desktop `ZarzSession.kt` (originally Mornye `signed_session/`).
 */

export const ZARZ_BASE = 'https://api.zarz.moe/v2';
export const ZARZ_CALLBACK = 'mornye://session-grant';
export const ZARZ_SCHEME = 'ZARZ-HMAC-V1';
export const ZARZ_PREFIX = 'X-Zarz-';
export const ZARZ_PLATFORM = 'extension';
export const ZARZ_WINDOW_SECONDS = 300;
/** Default catalogue User-Agent for `tidal.com` / `qobuz.com`; broker calls use `brokerUserAgent(appVersion)`. */
export const ZARZ_DEFAULT_USER_AGENT = 'Mornye/5.5.1';
export const ZARZ_UNRECOGNIZED = '<unrecognized>';

export const BROKER_SHORT_WAIT_CEILING_SECONDS = 10;
export const BROKER_MAX_RATE_LIMIT_DELAY_SECONDS = 900;
export const BROKER_RATE_LIMIT_BASE_MS = 1_200;
export const BROKER_MAX_RATE_LIMIT_RETRIES = 2;
export const MAX_PROVIDER_RETRY_SECONDS = 3;

export const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{1,40}$/;

const KNOWN_ERROR_CODES = new Set<string>([
  'SESSION_INVALID',
  'REQUEST_AUTH_INVALID',
  'VERIFY_REQUIRED',
  'PROVIDER_UNAVAILABLE',
  'RATE_LIMITED',
  'TOO_MANY_REQUESTS',
  'INVALID_TICKET',
  'TICKET_EXPIRED',
  'NOT_FOUND',
  'BAD_REQUEST',
  'FORBIDDEN',
  'INTERNAL_ERROR',
  'UPSTREAM_ERROR',
  'CHALLENGE_REQUIRED',
  'CHALLENGE_EXPIRED',
  'GRANT_INVALID',
  'V2_BUSY',
]);

const KNOWN_ERROR_ORIGINS = new Set<string>(['gateway', 'provider', 'broker', 'client', 'upstream']);
const KNOWN_ERROR_ACTIONS = new Set<string>(['retry', 'reverify', 'refresh', 'bootstrap', 'abort', 'wait']);

const MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+(\d{2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+GMT$/i;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+(\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}|\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+GMT$/i;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/i;

/** Broker User-Agent aligned with Mornye signed-session protocol (`Mornye/${appVersion}`). */
export function brokerUserAgent(appVersion: string): string {
  return `Mornye/${appVersion}`;
}

/** The broker requires a one-time manual browser check (Turnstile) before serving streams. */
export class VerificationRequiredError extends Error {
  readonly url: string;

  constructor(url = '') {
    super('Verification required');
    this.name = 'VerificationRequiredError';
    this.url = url;
  }
}

/** Non-verification protocol or transport failure from `api.zarz.moe` or a lossless catalogue. */
export class ZarzError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly rateLimited: boolean;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    meta?: { status?: number; code?: string; rateLimited?: boolean; retryAfterSeconds?: number },
  ) {
    super(message);
    this.name = 'ZarzError';
    this.status = meta?.status;
    this.code = meta?.code;
    this.rateLimited = meta?.rateLimited ?? false;
    this.retryAfterSeconds = meta?.retryAfterSeconds;
  }
}

/** Internal network call timeout distinct from external/user cancellation (B9). */
export class ZarzTimeoutError extends ZarzError {
  constructor(message = 'Verification request timed out') {
    super(message, { code: 'TIMEOUT' });
    this.name = 'ZarzTimeoutError';
  }
}

export function sanitizeErrorCode(raw: string): string {
  const normalized = raw.trim().toUpperCase();
  if (!normalized) return '';
  if (SAFE_ERROR_CODE_RE.test(normalized) && KNOWN_ERROR_CODES.has(normalized)) return normalized;
  return ZARZ_UNRECOGNIZED;
}

export function sanitizeErrorOrigin(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return '';
  return KNOWN_ERROR_ORIGINS.has(normalized) ? normalized : ZARZ_UNRECOGNIZED;
}

export function sanitizeErrorAction(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return '';
  return KNOWN_ERROR_ACTIONS.has(normalized) ? normalized : ZARZ_UNRECOGNIZED;
}

export function formatZarzHttpError(
  statusCode: number,
  cleanPath: string,
  error: Record<string, unknown> | null,
  retryAfterSeconds?: number,
): string {
  const rawCode = typeof error?.code === 'string' ? error.code : '';
  const rawOrigin = typeof error?.origin === 'string' ? error.origin : '';
  const rawAction = typeof error?.action === 'string' ? error.action : '';
  const code = sanitizeErrorCode(rawCode);
  const origin = sanitizeErrorOrigin(rawOrigin);
  const action = sanitizeErrorAction(rawAction);
  const parts: string[] = [];
  if (code) parts.push(`code=${code}`);
  if (origin) parts.push(`origin=${origin}`);
  if (action) parts.push(`action=${action}`);
  if (statusCode === 429) {
    const retrySec = retryAfterSeconds ?? Math.ceil((parseRetryAfterMs(null, error) ?? 0) / 1_000);
    if (Number.isFinite(retrySec) && retrySec > 0) parts.push(`retryAfter=${Math.ceil(retrySec)}s`);
  }
  return `HTTP ${statusCode} for ${cleanPath}${parts.length ? ` [${parts.join(', ')}]` : ''}`;
}

/**
 * Recognizes gateway-originated session rejections (`401 SESSION_INVALID`, `403 REQUEST_AUTH_INVALID`,
 * `428 VERIFY_REQUIRED`). Rejections originating from `provider` (or other non-gateway origins) must
 * NOT drop the broker session.
 */
export function rejectsSession(statusCode: number, safeCode: string, safeOrigin: string): boolean {
  if (safeOrigin !== '' && safeOrigin !== 'gateway') return false;
  return (
    (statusCode === 401 && safeCode === 'SESSION_INVALID') ||
    (statusCode === 403 && safeCode === 'REQUEST_AUTH_INVALID') ||
    (statusCode === 428 && safeCode === 'VERIFY_REQUIRED')
  );
}

/**
 * Strict gate for `503 PROVIDER_UNAVAILABLE` retries: requires `origin === 'provider'`,
 * `code === 'PROVIDER_UNAVAILABLE'`, `retryable !== false`, `retry_mode` in `['', 'same_operation']`,
 * and `Retry-After <= 3s` (Fail-Fast when `> 3s`).
 */
export function canRetryProvider(
  statusCode: number,
  safeCode: string,
  safeOrigin: string,
  error: Record<string, unknown> | null,
  retryAfterMs: number | null,
): boolean {
  if (statusCode !== 503 || safeOrigin !== 'provider' || safeCode !== 'PROVIDER_UNAVAILABLE') return false;
  const retryable = error?.retryable;
  if (retryable === false || (typeof retryable === 'string' && retryable.trim().toLowerCase() === 'false')) {
    return false;
  }
  const rawMode = typeof error?.retry_mode === 'string' ? error.retry_mode.trim().toLowerCase() : '';
  if (rawMode !== '' && rawMode !== 'same_operation') return false;
  if (retryAfterMs !== null && retryAfterMs > MAX_PROVIDER_RETRY_SECONDS * 1_000) return false;
  return true;
}

function buildValidUtcMs(year: number, month: number, day: number, hour: number, min: number, sec: number): number | null {
  if (hour > 23 || min > 59 || sec > 59 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month, day, hour, min, sec);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== min ||
    check.getUTCSeconds() !== sec
  ) {
    return null;
  }
  return ms;
}

/** Parses IMF-fixdate (RFC 1123), RFC 850, and ANSI C `asctime()` HTTP date formats into UTC epoch ms. */
export function parseHttpDateMs(value: string, nowMs: number = Date.now()): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  const imf = IMF_FIXDATE_RE.exec(trimmed);
  if (imf) {
    const day = Number.parseInt(imf[1]!, 10);
    const month = MONTHS[imf[2]!.toLowerCase()]!;
    const year = Number.parseInt(imf[3]!, 10);
    const hour = Number.parseInt(imf[4]!, 10);
    const min = Number.parseInt(imf[5]!, 10);
    const sec = Number.parseInt(imf[6]!, 10);
    return buildValidUtcMs(year, month, day, hour, min, sec);
  }

  const rfc850 = RFC850_DATE_RE.exec(trimmed);
  if (rfc850) {
    const day = Number.parseInt(rfc850[1]!, 10);
    const month = MONTHS[rfc850[2]!.toLowerCase()]!;
    const rawYear = rfc850[3]!;
    let year = Number.parseInt(rawYear, 10);
    if (rawYear.length === 2) {
      const nowYear = new Date(nowMs).getUTCFullYear();
      const century = Math.floor(nowYear / 100) * 100;
      year = century + year;
      // RFC 7231 §7.1.1.1: 2-digit year more than 50 years in the future refers to previous century.
      if (year - nowYear > 50) year -= 100;
    }
    const hour = Number.parseInt(rfc850[4]!, 10);
    const min = Number.parseInt(rfc850[5]!, 10);
    const sec = Number.parseInt(rfc850[6]!, 10);
    return buildValidUtcMs(year, month, day, hour, min, sec);
  }

  const normalizedSpaces = trimmed.replace(/\s+/g, ' ');
  const asctime = ASCTIME_DATE_RE.exec(normalizedSpaces);
  if (asctime) {
    const month = MONTHS[asctime[1]!.toLowerCase()]!;
    const day = Number.parseInt(asctime[2]!, 10);
    const hour = Number.parseInt(asctime[3]!, 10);
    const min = Number.parseInt(asctime[4]!, 10);
    const sec = Number.parseInt(asctime[5]!, 10);
    const year = Number.parseInt(asctime[6]!, 10);
    return buildValidUtcMs(year, month, day, hour, min, sec);
  }

  return null;
}

function parseRetryAfterRawValue(raw: unknown, nowMs: number): number | null {
  const maxMs = BROKER_MAX_RATE_LIMIT_DELAY_SECONDS * 1_000;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return Math.min(maxMs, Math.max(0, Math.trunc(raw * 1_000)));
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[+-]?\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds)) return null;
    return Math.min(BROKER_MAX_RATE_LIMIT_DELAY_SECONDS, Math.max(0, seconds)) * 1_000;
  }
  if (/^[+-]?(?:\d+\.\d*|\.\d+)$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return null;
    return Math.min(maxMs, Math.max(0, Math.trunc(seconds * 1_000)));
  }
  const dateMs = parseHttpDateMs(trimmed, nowMs);
  if (dateMs === null) return null;
  return Math.min(maxMs, Math.max(0, dateMs - nowMs));
}

/**
 * Parses HTTP `Retry-After` (integer seconds, IMF-fixdate, RFC 850, ANSI C `asctime()`) and
 * JSON body `retry_after_seconds` / `retry_after`, clamped to `900s` (15 minutes).
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  body: Record<string, unknown> | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  const fromHeader = parseRetryAfterRawValue(headerValue, nowMs);
  if (fromHeader !== null) return fromHeader;
  const fromRetryAfterSeconds = parseRetryAfterRawValue(body?.retry_after_seconds, nowMs);
  if (fromRetryAfterSeconds !== null) return fromRetryAfterSeconds;
  return parseRetryAfterRawValue(body?.retry_after, nowMs);
}

function makeThrottleAbortError(): Error {
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  return err;
}

export function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(makeThrottleAbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeThrottleAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface BrokerThrottleOptions {
  nowMs?: () => number;
  sleepMs?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Shared HTTP 429 cooldown tracker across Tidal and Qobuz for `api.zarz.moe`.
 * Cooldowns <= 10s wait and retry up to 2 times (`1200ms` base); cooldowns > 10s (capped at 900s)
 * Fail-Fast immediately. Non-foreground callers Fail-Fast on any remaining tail of a long cooldown.
 */
export class BrokerThrottle {
  nowMs: () => number;
  sleepMs: (ms: number, signal?: AbortSignal) => Promise<void>;

  private blockedUntilMs = 0;
  private lastWindowLong = false;

  constructor(options?: BrokerThrottleOptions) {
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.sleepMs = options?.sleepMs ?? defaultAbortableSleep;
  }

  remainingMs(now: number = this.nowMs()): number {
    const rem = this.blockedUntilMs - now;
    if (rem <= 0) {
      this.lastWindowLong = false;
      return 0;
    }
    return rem;
  }

  isRateLimited(now: number = this.nowMs()): boolean {
    return this.remainingMs(now) > 0;
  }

  isLongWindow(now: number = this.nowMs()): boolean {
    if (this.blockedUntilMs <= now) {
      this.lastWindowLong = false;
      return false;
    }
    return this.lastWindowLong;
  }

  /** Records a broker cooldown of [delayMs] (clamped to [0, 900s]). */
  recordRateLimit(delayMs: number, now: number = this.nowMs()): number {
    const maxMs = BROKER_MAX_RATE_LIMIT_DELAY_SECONDS * 1_000;
    const clamped = Math.min(maxMs, Math.max(0, Math.trunc(delayMs)));
    const until = now + clamped;
    if (until > this.blockedUntilMs) {
      this.blockedUntilMs = until;
    }
    if (clamped > BROKER_SHORT_WAIT_CEILING_SECONDS * 1_000) {
      this.lastWindowLong = true;
    }
    return clamped;
  }

  /**
   * Checks the shared cooldown before issuing a broker call.
   * Throws a rate-limited `ZarzError` immediately on >10s cooldowns (or for background callers
   * during any remaining tail of a long cooldown).
   */
  async beforeRequest(opts?: { foreground?: boolean; signal?: AbortSignal }): Promise<void> {
    const foreground = opts?.foreground ?? true;
    const now = this.nowMs();
    const rem = this.blockedUntilMs - now;
    if (rem <= 0) {
      this.lastWindowLong = false;
      return;
    }
    if (rem > BROKER_SHORT_WAIT_CEILING_SECONDS * 1_000 || (!foreground && this.lastWindowLong)) {
      const secs = Math.ceil(rem / 1_000);
      throw new ZarzError(`Broker rate-limited (retry after ${secs}s)`, {
        status: 429,
        code: 'RATE_LIMITED',
        rateLimited: true,
        retryAfterSeconds: secs,
      });
    }
    await this.sleepMs(rem, opts?.signal);
  }

  /**
   * Handles an HTTP 429 reply. Records the shared cooldown, then either sleeps and returns `true`
   * to retry (cooldown <= 10s, within 2 retries, allowed for foreground) or returns `false` to Fail-Fast.
   */
  async onRateLimited(
    retryAfterMs: number | null,
    attempt: number,
    opts?: { foreground?: boolean; signal?: AbortSignal },
  ): Promise<boolean> {
    const foreground = opts?.foreground ?? true;
    const exp = Math.min(4, Math.max(0, attempt));
    const rawDelay = retryAfterMs ?? BROKER_RATE_LIMIT_BASE_MS * (1 << exp);
    const clamped = this.recordRateLimit(rawDelay);
    const longNow = clamped > BROKER_SHORT_WAIT_CEILING_SECONDS * 1_000 || this.isLongWindow();
    if (clamped > BROKER_SHORT_WAIT_CEILING_SECONDS * 1_000) return false;
    if (!foreground && longNow) return false;
    if (attempt >= BROKER_MAX_RATE_LIMIT_RETRIES) return false;
    if (clamped > 0) {
      await this.sleepMs(clamped, opts?.signal);
    }
    return true;
  }

  /** Resets cooldown state (and optionally restores default clock/sleeper). */
  reset(restoreDefaults = false): void {
    this.blockedUntilMs = 0;
    this.lastWindowLong = false;
    if (restoreDefaults) {
      this.nowMs = () => Date.now();
      this.sleepMs = defaultAbortableSleep;
    }
  }
}

/** Shared broker cooldown singleton across built-in Tidal and Qobuz sessions (`api.zarz.moe`). */
export const sharedBrokerThrottle = new BrokerThrottle();

export interface SignedHeadersInput {
  sessionId: string;
  sessionSecret: string;
  appVersion: string;
  method: string;
  path: string;
  body: string;
  nowMs: number;
  nonce: string;
}

/** Lowercase hex SHA-256 digest of UTF-8 [text]. */
export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** HMAC-SHA256 encoded as unpadded base64url. */
export function hmacSha256Base64UrlNoPad(key: string, message: string): string {
  return crypto
    .createHmac('sha256', Buffer.from(key, 'utf8'))
    .update(message, 'utf8')
    .digest('base64url')
    .replace(/=+$/, '');
}

/** Cryptographically secure lowercase hex string of [bytes] random bytes. */
export function randomHex(bytes: number): string {
  return crypto.randomBytes(bytes).toString('hex');
}

/** RFC 3986 percent-encoding (spaces as `%20`, matching Kotlin `urlEncoded`). */
export function urlEncoded(text: string): string {
  return encodeURIComponent(text);
}

/**
 * Computes the 7 `X-Zarz-*` HMAC headers for a signed broker call.
 *
 * - Query strings are stripped from [path] before signing (matches Mornye & ZarzSession.kt).
 * - Line 4 of the signing string is intentionally blank (`""`).
 * - Rolling key window rotates every `ZARZ_WINDOW_SECONDS` (300s).
 */
export function signedHeaders(input: SignedHeadersInput): Record<string, string> {
  const { sessionId, sessionSecret, appVersion, method, body, nowMs, nonce } = input;
  const cleanPath = input.path.split('?')[0] ?? input.path;
  const timestamp = new Date(Math.trunc(nowMs)).toISOString();
  const bodyHash = sha256Hex(body);
  const window = Math.floor(Math.floor(Math.trunc(nowMs) / 1000) / ZARZ_WINDOW_SECONDS);
  const rollingKey = hmacSha256Base64UrlNoPad(sessionSecret, `${window}:${sessionId}`);
  const signingString = [
    ZARZ_SCHEME,
    method,
    cleanPath,
    '',
    bodyHash,
    timestamp,
    nonce,
    sessionId,
    appVersion,
    ZARZ_PLATFORM,
  ].join('\n');
  const signature = hmacSha256Base64UrlNoPad(rollingKey, signingString);

  return {
    [`${ZARZ_PREFIX}Session`]: sessionId,
    [`${ZARZ_PREFIX}Timestamp`]: timestamp,
    [`${ZARZ_PREFIX}Nonce`]: nonce,
    [`${ZARZ_PREFIX}Body-SHA256`]: bodyHash,
    [`${ZARZ_PREFIX}Signature`]: signature,
    [`${ZARZ_PREFIX}App-Version`]: appVersion,
    [`${ZARZ_PREFIX}Platform`]: ZARZ_PLATFORM,
  };
}

/**
 * Extracts the `grant` parameter from an exact `mornye://session-grant` callback URL, or null.
 * Rejects prefix-spoofed hosts (e.g. `mornye://session-grant-evil`) and, when [expectedState] is
 * provided, requires a matching `state` query parameter bound to the active verification attempt.
 */
export function grantFrom(url: string, expectedState?: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'mornye:' || parsed.hostname.toLowerCase() !== 'session-grant') return null;
  if (parsed.pathname !== '' && parsed.pathname !== '/') return null;
  if (expectedState !== undefined) {
    const actualState = parsed.searchParams.get('state');
    if (!actualState || actualState !== expectedState) return null;
  }
  const grant = parsed.searchParams.get('grant')?.trim() ?? '';
  return grant.length > 0 ? grant : null;
}

/**
 * Replaces the `cb` query parameter on an HTTP(S) challenge URL with [callback].
 * Returns [page] unchanged if it is not a valid HTTP(S) URL.
 */
export function withCallback(page: string, callback: string): string {
  try {
    const parsed = new URL(page);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return page;
    parsed.searchParams.set('cb', callback);
    return parsed.toString();
  } catch {
    return page;
  }
}
