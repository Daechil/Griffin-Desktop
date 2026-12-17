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
export const ZARZ_DEFAULT_USER_AGENT = 'Mornye/5.4.0';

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

  constructor(message: string, meta?: { status?: number; code?: string }) {
    super(message);
    this.name = 'ZarzError';
    this.status = meta?.status;
    this.code = meta?.code;
  }
}

/** Internal network call timeout distinct from external/user cancellation (B9). */
export class ZarzTimeoutError extends ZarzError {
  constructor(message = 'Verification request timed out') {
    super(message, { code: 'TIMEOUT' });
    this.name = 'ZarzTimeoutError';
  }
}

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
