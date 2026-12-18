import {
  computeQuotaResetMs,
  extractMuzoServerSaid,
  FLAC_HEADER_BYTES,
  isAllowedHttpsUrl,
  maskMuzoSecret,
  MUZO_ACCOUNT_PATH,
  MUZO_ENDPOINT,
  MUZO_HOST,
  parseFlacStreamInfo,
  validateMuzoApiKey,
  type FlacStreamInfo,
} from '@bitchord/shared/griffin/muzo';
import type { LosslessConfigStore, MuzoKeySaveResult, MuzoKeyStatus } from './losslessStore';

export type MuzoFetchImpl = (input: string, init: RequestInit) => Promise<Response>;

export interface MuzoClientOptions {
  store: LosslessConfigStore;
  fetchImpl: MuzoFetchImpl;
  userAgent: () => string;
  nowMs?: () => number;
}

export type MuzoTestErrorCode =
  | 'key_required'
  | 'invalid_key'
  | 'redirect_blocked'
  | 'key_refused'
  | 'no_account_endpoint'
  | 'rate_limited'
  | 'server_error'
  | 'http_error'
  | 'https_required'
  | 'network_error';

export interface MuzoTestResult {
  ok: boolean;
  kind: 'ok' | 'rejected' | 'rate_limited' | 'unreachable';
  statusCode?: number;
  errorCode?: MuzoTestErrorCode;
  /** Masked, control-char-free, length-bounded detail suitable for UI display. */
  reason?: string;
  cooldownUntilMs?: number;
}

export interface MuzoResolvedStream {
  url: string;
  mirrors: string[];
  durationSec: number;
  format: {
    codec: 'flac';
    bitDepth: number | null;
    sampleRateHz: number | null;
    kbps: number | null;
  };
}

export type MuzoResolveResult =
  | { ok: true; stream: MuzoResolvedStream }
  | {
      ok: false;
      kind:
        | 'no_key'
        | 'rate_limited'
        | 'not_found'
        | 'duration_mismatch'
        | 'key_refused'
        | 'redirect_blocked'
        | 'source_error'
        | 'unreachable';
      statusCode?: number;
      errorCode?: string;
      reason?: string;
      cooldownUntilMs?: number;
      actualDurationSec?: number;
      expectedDurationSec?: number;
    };

const ACCOUNT_PROBE_URL = `https://${MUZO_HOST}${MUZO_ACCOUNT_PATH}`;
const API_TIMEOUT_MS = 20_000;
const FLAC_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_LENGTH_SLACK_SEC = 5;

function isRedirectResponse(response: Response): boolean {
  return (response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect';
}

function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const slash = header.lastIndexOf('/');
  if (slash < 0) return null;
  const raw = header.slice(slash + 1).trim();
  if (!/^\d+$/.test(raw)) return null;
  const total = Number(raw);
  return Number.isFinite(total) && total > 0 ? total : null;
}

function parseContentLength(header: string | null): number | null {
  if (!header) return null;
  const raw = header.trim();
  if (!/^\d+$/.test(raw)) return null;
  const total = Number(raw);
  return Number.isFinite(total) && total > 0 ? total : null;
}

async function readHeadBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    return buf.byteLength > maxBytes ? buf.subarray(0, maxBytes) : buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let collected = 0;
  try {
    while (collected < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      collected += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const size = Math.min(collected, maxBytes);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, size - offset);
    if (take <= 0) break;
    out.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

function normalizeBitrateKbps(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.trunc(n > 3000 ? n / 1000 : n);
}

/**
 * Main-process Muzo client (`https://data.kouzu.in`).
 *
 * Security invariants:
 * - Reads user API keys solely from `LosslessConfigStore` (`safeStorage`-encrypted); never returns raw keys.
 * - Enforces `https://` + `redirect: 'manual'` on every API call and every 42-byte FLAC CDN probe.
 * - Never sends `X-API-Key` or `Authorization` headers to CDN media hosts during FLAC probes.
 * - Masks API keys and Bearer tokens from all returned error strings (`serverSaid`).
 */
export class MuzoClient {
  private readonly store: LosslessConfigStore;
  private readonly fetchImpl: MuzoFetchImpl;
  private readonly userAgent: () => string;
  private readonly nowMs: () => number;
  private readonly cooldowns = new Map<string, number>();

  constructor(options: MuzoClientOptions) {
    this.store = options.store;
    this.fetchImpl = options.fetchImpl;
    this.userAgent = options.userAgent;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  getCooldownUntil(configId: string): number {
    const until = this.cooldowns.get(configId.trim()) ?? 0;
    return until > this.nowMs() ? until : 0;
  }

  getStatus(configId: string): MuzoKeyStatus {
    return this.store.getMuzoKeyStatus(configId, this.getCooldownUntil(configId));
  }

  setKey(configId: string, rawKey: string): MuzoKeySaveResult {
    const id = configId.trim();
    const res = this.store.saveMuzoKey(id, rawKey);
    if (res.ok) {
      this.cooldowns.delete(id);
    }
    return {
      ...res,
      status: this.getStatus(id),
    };
  }

  deleteKey(configId: string): boolean {
    const id = configId.trim();
    const ok = this.store.deleteMuzoKey(id);
    if (ok) {
      this.cooldowns.delete(id);
    }
    return ok;
  }

  /**
   * Tests a Muzo personal API key against the quota-free account endpoint (`GET /api/v1/user/me`).
   * If [overrideApiKey] is supplied, tests that key in-memory without persisting or returning it.
   */
  async testKey(configId: string, overrideApiKey?: string): Promise<MuzoTestResult> {
    const id = configId.trim();
    let apiKey: string;
    if (typeof overrideApiKey === 'string') {
      const validation = validateMuzoApiKey(overrideApiKey);
      if (!validation.ok) {
        return {
          ok: false,
          kind: 'rejected',
          errorCode: validation.error === 'too_long' ? 'invalid_key' : 'key_required',
        };
      }
      apiKey = validation.key;
    } else {
      const stored = this.store.readMuzoKey(id);
      if (!stored) {
        return { ok: false, kind: 'rejected', errorCode: 'key_required' };
      }
      apiKey = stored;
      const cooldownUntilMs = this.getCooldownUntil(id);
      if (cooldownUntilMs > 0) {
        return { ok: false, kind: 'rate_limited', statusCode: 429, errorCode: 'rate_limited', cooldownUntilMs };
      }
    }

    if (!isAllowedHttpsUrl(ACCOUNT_PROBE_URL)) {
      return { ok: false, kind: 'rejected', errorCode: 'https_required' };
    }

    let response: Response;
    try {
      response = await this.fetchImpl(ACCOUNT_PROBE_URL, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': this.userAgent(),
          'X-API-Key': apiKey,
          Authorization: `Bearer ${apiKey}`,
        },
        redirect: 'manual',
        credentials: 'omit',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, kind: 'unreachable', errorCode: 'network_error' };
    }

    if (isRedirectResponse(response)) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        kind: 'rejected',
        statusCode: response.status,
        errorCode: 'redirect_blocked',
      };
    }

    const bodyText = await response.text().catch(() => '');
    if (response.status === 401 || response.status === 403) {
      const said = extractMuzoServerSaid(bodyText, apiKey);
      return {
        ok: false,
        kind: 'rejected',
        statusCode: response.status,
        errorCode: 'key_refused',
        reason: `HTTP ${response.status}${said}`,
      };
    }
    if (response.status === 404) {
      return { ok: false, kind: 'rejected', statusCode: 404, errorCode: 'no_account_endpoint', reason: 'HTTP 404' };
    }
    if (response.status === 429) {
      const cooldownUntilMs = computeQuotaResetMs(response.headers.get('retry-after'), this.nowMs());
      if (id) this.cooldowns.set(id, cooldownUntilMs);
      return {
        ok: false,
        kind: 'rate_limited',
        statusCode: 429,
        errorCode: 'rate_limited',
        cooldownUntilMs,
      };
    }
    if (response.status >= 500) {
      return { ok: false, kind: 'unreachable', statusCode: response.status, errorCode: 'server_error', reason: `HTTP ${response.status}` };
    }
    if (!response.ok) {
      const said = extractMuzoServerSaid(bodyText, apiKey);
      return {
        ok: false,
        kind: 'rejected',
        statusCode: response.status,
        errorCode: 'http_error',
        reason: `HTTP ${response.status}${said}`,
      };
    }
    return { ok: true, kind: 'ok', statusCode: response.status };
  }

  /**
   * Reads the first 42 bytes (`Range: bytes=0-41`) of a candidate HTTPS CDN URL to verify
   * `fLaC` + `STREAMINFO` magic and extract true track duration and PCM metadata.
   * Never sends API keys or follows redirects.
   */
  async probeFlacHeader(url: string): Promise<{ info: FlacStreamInfo; totalBytes: number | null } | null> {
    if (!isAllowedHttpsUrl(url)) return null;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Range: `bytes=0-${FLAC_HEADER_BYTES - 1}`,
          'User-Agent': this.userAgent(),
        },
        redirect: 'manual',
        credentials: 'omit',
        signal: AbortSignal.timeout(FLAC_PROBE_TIMEOUT_MS),
      });
    } catch {
      return null;
    }

    if (isRedirectResponse(response) || response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    let head: Uint8Array;
    try {
      head = await readHeadBytes(response, FLAC_HEADER_BYTES);
    } catch {
      return null;
    }
    const info = parseFlacStreamInfo(head);
    if (!info) return null;

    const totalBytes =
      response.status === 206
        ? parseContentRangeTotal(response.headers.get('content-range'))
        : parseContentLength(response.headers.get('content-length'));

    return { info, totalBytes };
  }

  /**
   * Resolves a lossless FLAC stream directly by YouTube `videoId` (`?id=<videoId>`),
   * verifies HTTPS mirrors with a 42-byte FLAC `STREAMINFO` probe, checks duration alignment,
   * and records HTTP 429 cooldowns (`Retry-After` or next `00:00 UTC`).
   */
  async resolveStream(
    configId: string,
    videoId: string,
    opts?: { expectedDurationSec?: number | null; lengthSlackSec?: number },
  ): Promise<MuzoResolveResult> {
    const id = configId.trim();
    const cleanVideoId = videoId.trim();
    if (!id || !cleanVideoId) {
      return { ok: false, kind: 'not_found' };
    }

    const activeCooldown = this.getCooldownUntil(id);
    if (activeCooldown > 0) {
      return { ok: false, kind: 'rate_limited', statusCode: 429, cooldownUntilMs: activeCooldown };
    }

    const apiKey = this.store.readMuzoKey(id);
    if (!apiKey) {
      return { ok: false, kind: 'no_key' };
    }

    const requestUrl = `${MUZO_ENDPOINT}?id=${encodeURIComponent(cleanVideoId)}`;
    if (!isAllowedHttpsUrl(requestUrl)) {
      return { ok: false, kind: 'source_error', errorCode: 'https_required' };
    }

    let response: Response;
    try {
      response = await this.fetchImpl(requestUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': this.userAgent(),
          'X-API-Key': apiKey,
          Authorization: `Bearer ${apiKey}`,
        },
        redirect: 'manual',
        credentials: 'omit',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, kind: 'unreachable', errorCode: 'network_error' };
    }

    if (isRedirectResponse(response)) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, kind: 'redirect_blocked', statusCode: response.status, errorCode: 'redirect_blocked' };
    }

    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, kind: 'not_found', statusCode: 404 };
    }

    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      const cooldownUntilMs = computeQuotaResetMs(response.headers.get('retry-after'), this.nowMs());
      this.cooldowns.set(id, cooldownUntilMs);
      return { ok: false, kind: 'rate_limited', statusCode: 429, cooldownUntilMs };
    }

    const bodyText = await response.text().catch(() => '');
    if (response.status === 401 || response.status === 403) {
      const said = extractMuzoServerSaid(bodyText, apiKey);
      return {
        ok: false,
        kind: 'key_refused',
        statusCode: response.status,
        errorCode: 'key_refused',
        reason: `HTTP ${response.status}${said}`,
      };
    }

    if (response.status >= 500) {
      return { ok: false, kind: 'unreachable', statusCode: response.status, errorCode: 'server_error', reason: `HTTP ${response.status}` };
    }

    if (!response.ok) {
      const said = extractMuzoServerSaid(bodyText, apiKey);
      return {
        ok: false,
        kind: 'source_error',
        statusCode: response.status,
        errorCode: 'http_error',
        reason: `HTTP ${response.status}${said}`,
      };
    }

    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(bodyText) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, kind: 'source_error', errorCode: 'invalid_json' };
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      return { ok: false, kind: 'source_error', errorCode: 'invalid_json' };
    }

    const rawUrls: string[] = [];
    if (typeof parsed.url === 'string' && parsed.url.trim()) {
      rawUrls.push(parsed.url.trim());
    }
    if (Array.isArray(parsed.urls)) {
      for (const entry of parsed.urls) {
        if (typeof entry === 'string' && entry.trim()) rawUrls.push(entry.trim());
      }
    }
    const uniqueRawUrls = Array.from(new Set(rawUrls));
    if (uniqueRawUrls.length === 0) {
      const rawErr = typeof parsed.error === 'string' ? maskMuzoSecret(parsed.error, apiKey).slice(0, 120) : undefined;
      return { ok: false, kind: 'not_found', ...(rawErr ? { reason: rawErr } : {}) };
    }

    const httpsUrls = uniqueRawUrls.filter((u) => isAllowedHttpsUrl(u));
    if (httpsUrls.length === 0) {
      return { ok: false, kind: 'source_error', errorCode: 'https_required' };
    }

    // Sequentially probe CDN mirrors with 42-byte FLAC STREAMINFO check (no API key sent, redirect: manual).
    let servedUrl: string | null = null;
    let probed: { info: FlacStreamInfo; totalBytes: number | null } | null = null;
    for (const candidateUrl of httpsUrls) {
      const result = await this.probeFlacHeader(candidateUrl);
      if (result) {
        servedUrl = candidateUrl;
        probed = result;
        break;
      }
    }

    if (!servedUrl || !probed) {
      return { ok: false, kind: 'source_error', errorCode: 'flac_probe_failed' };
    }

    const expectedSec = opts?.expectedDurationSec;
    const slackSec =
      typeof opts?.lengthSlackSec === 'number' && Number.isFinite(opts.lengthSlackSec) && opts.lengthSlackSec >= 0
        ? opts.lengthSlackSec
        : DEFAULT_LENGTH_SLACK_SEC;

    if (typeof expectedSec === 'number' && Number.isFinite(expectedSec) && expectedSec > 0) {
      if (Math.abs(probed.info.durationSec - expectedSec) > slackSec) {
        return {
          ok: false,
          kind: 'duration_mismatch',
          actualDurationSec: probed.info.durationSec,
          expectedDurationSec: expectedSec,
        };
      }
    }

    const calculatedKbps =
      probed.totalBytes && probed.info.durationSec > 0
        ? Math.round((probed.totalBytes * 8) / probed.info.durationSec / 1000) || null
        : null;
    const kbps = normalizeBitrateKbps(parsed.bitrate) ?? calculatedKbps;
    const servedIdx = httpsUrls.indexOf(servedUrl);
    const mirrors = servedIdx >= 0 ? httpsUrls.slice(servedIdx + 1) : [];

    return {
      ok: true,
      stream: {
        url: servedUrl,
        mirrors,
        durationSec: probed.info.durationSec,
        format: {
          codec: 'flac',
          bitDepth: probed.info.bitDepth,
          sampleRateHz: probed.info.sampleRateHz,
          kbps,
        },
      },
    };
  }
}
