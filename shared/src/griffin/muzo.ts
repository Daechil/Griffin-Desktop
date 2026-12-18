/**
 * Shared Muzo (`data.kouzu.in`) URL detection/normalization, API key validation,
 * secret masking, 42-byte FLAC STREAMINFO parsing, and HTTP 429 cooldown helpers.
 *
 * Security invariants:
 * - ZERO default or hardcoded API keys anywhere in code, config, or build scripts.
 * - Strict HTTPS enforcement for all keyed API and CDN requests.
 * - Secret masking removes raw API keys, Bearer tokens, and control characters from diagnostics.
 */

export const MUZO_HOST = 'data.kouzu.in';
export const MUZO_ENDPOINT = `https://${MUZO_HOST}/api/v1/stream/lossless`;
export const MUZO_ACCOUNT_PATH = '/api/v1/user/me';
export const MUZO_LABEL = 'Muzo';

export const FLAC_HEADER_BYTES = 42;
export const SERVER_SAID_MAX_LEN = 120;
export const MAX_MUZO_API_KEY_CHARS = 512;
export const MUZO_DAY_MS = 86_400_000;

export type MuzoApiKeyValidationError = 'empty_or_invalid' | 'too_long';

export type MuzoApiKeyValidationResult =
  | { ok: true; key: string }
  | { ok: false; error: MuzoApiKeyValidationError };

export interface FlacStreamInfo {
  durationSec: number;
  sampleRateHz: number;
  bitDepth: number;
  channels: number;
}

const BEARER_TOKEN_RE = /\bBearer\s+\S+/gi;
const SECRET_PARAM_RE = /\b(X-API-Key|api[_-]?key|token)\s*[:=]\s*\S+/gi;
const MULTI_SPACE_RE = /\s+/g;

/**
 * Returns true if [raw] addresses Muzo (`data.kouzu.in`), accepting bare hostnames,
 * `http://`, `https://`, trailing slashes, or subpaths. Rejects lookalike hosts and
 * non-HTTP(S) schemes.
 */
export function isMuzoUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const candidate = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;
  return parsed.hostname.toLowerCase() === MUZO_HOST;
}

/** Normalizes any Muzo URL form to the canonical HTTPS lossless stream endpoint. */
export function normalizeMuzoUrl(raw: string): string | null {
  return isMuzoUrl(raw) ? MUZO_ENDPOINT : null;
}

/** Keeps only printable ASCII characters valid in an HTTP header (`!`..`~`). */
export function cleanMuzoApiKey(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x21 && code <= 0x7e) out += raw[i];
  }
  return out;
}

/**
 * Validates a user-entered Muzo API key:
 * - Outer whitespace is trimmed; empty, internal whitespace, control chars, or non-ASCII are rejected.
 * - Length must not exceed 512 chars.
 */
export function validateMuzoApiKey(rawKey: unknown): MuzoApiKeyValidationResult {
  if (typeof rawKey !== 'string') {
    return { ok: false, error: 'empty_or_invalid' };
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    return { ok: false, error: 'empty_or_invalid' };
  }
  if (trimmed.length > MAX_MUZO_API_KEY_CHARS) {
    return { ok: false, error: 'too_long' };
  }
  const cleaned = cleanMuzoApiKey(trimmed);
  if (!cleaned || cleaned !== trimmed) {
    return { ok: false, error: 'empty_or_invalid' };
  }
  return { ok: true, key: cleaned };
}

/** Produces a safe masked hint for UI display (never reveals the full or usable key). */
export function maskMuzoKeyHint(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length >= 10) {
    return `••••${trimmed.slice(-4)}`;
  }
  return '••••';
}

/** Strictly requires `https://`, a valid host, and no doubled-origin artifacts. */
export function isAllowedHttpsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (!parsed.hostname) return false;
  return trimmed.indexOf(parsed.origin, parsed.origin.length) < 0;
}

/** Masks [apiKey] and bearer/header secrets and strips control characters from diagnostic text. */
export function maskMuzoSecret(raw: string, apiKey?: string): string {
  let text = raw;
  const trimmedKey = apiKey?.trim() ?? '';
  if (trimmedKey) {
    text = text.split(trimmedKey).join('***');
  }
  text = text.replace(BEARER_TOKEN_RE, 'Bearer ***');
  text = text.replace(SECRET_PARAM_RE, '$1=***');
  let cleaned = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      cleaned += ' ';
    } else if (code >= 0x20 && code !== 0x7f) {
      cleaned += text[i];
    }
  }
  return cleaned.replace(MULTI_SPACE_RE, ' ').trim();
}

/** Extracts a masked, bounded `: <error>` suffix from a JSON refusal body. */
export function extractMuzoServerSaid(body: string, apiKey?: string): string {
  if (!body.trim()) return '';
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const candidate =
      typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.message === 'string'
          ? parsed.message
          : null;
    if (!candidate) return '';
    const sanitized = maskMuzoSecret(candidate, apiKey).slice(0, SERVER_SAID_MAX_LEN).trim();
    return sanitized ? `: ${sanitized}` : '';
  } catch {
    return '';
  }
}

/**
 * Parses FLAC STREAMINFO from the first 42 bytes (`fLaC` magic + 4-byte block header + 34-byte STREAMINFO).
 * Returns null if the magic, block type/length, sample rate, or total samples are invalid.
 */
export function parseFlacStreamInfo(head: Uint8Array): FlacStreamInfo | null {
  if (head.byteLength < FLAC_HEADER_BYTES) return null;
  // "fLaC" magic
  if (head[0] !== 0x66 || head[1] !== 0x4c || head[2] !== 0x61 || head[3] !== 0x43) {
    return null;
  }
  // Metadata block 0 must be STREAMINFO (type 0) with exact length 34 bytes.
  const blockType = head[4]! & 0x7f;
  const blockLength = ((head[5]! << 16) | (head[6]! << 8) | head[7]!) >>> 0;
  if (blockType !== 0 || blockLength !== 34) return null;

  const b = (i: number): number => head[8 + i]!;
  // Bytes 10..17 of STREAMINFO:
  // - 20 bits sample rate
  // - 3 bits (channels - 1)
  // - 5 bits (bits per sample - 1)
  // - 36 bits total samples
  const sampleRateHz = ((b(10) << 12) | (b(11) << 4) | (b(12) >>> 4)) >>> 0;
  const channels = ((b(12) >>> 1) & 0x07) + 1;
  const bitDepth = (((b(12) & 0x01) << 4) | (b(13) >>> 4)) + 1;
  const totalSamplesHigh = b(13) & 0x0f;
  const totalSamplesLow = (((b(14) << 24) >>> 0) + (b(15) << 16) + (b(16) << 8) + b(17)) >>> 0;
  const totalSamples = totalSamplesHigh * 4294967296 + totalSamplesLow;

  if (sampleRateHz <= 0 || totalSamples <= 0) return null;
  const durationSec = Math.floor(totalSamples / sampleRateHz);
  if (durationSec <= 0) return null;

  return {
    durationSec,
    sampleRateHz,
    bitDepth,
    channels,
  };
}

/**
 * Computes the HTTP 429 cooldown deadline in epoch milliseconds:
 * - Positive numeric `Retry-After` seconds
 * - Valid RFC-1123 HTTP-date `Retry-After` in the future
 * - Otherwise the next `00:00 UTC` daily quota reset
 */
export function computeQuotaResetMs(retryAfterHeader: string | null | undefined, nowMs = Date.now()): number {
  const trimmed = retryAfterHeader?.trim() ?? '';
  if (trimmed) {
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const secs = Number(trimmed);
      if (Number.isFinite(secs) && secs > 0) {
        return nowMs + Math.round(secs * 1000);
      }
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
      return parsedDate;
    }
  }
  return (Math.floor(nowMs / MUZO_DAY_MS) + 1) * MUZO_DAY_MS;
}
