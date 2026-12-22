import { isBetter, isLossless, statesNothingLossy, summary, unplayable, type StreamFormat } from '@/addons/format';
import type { AddonTrack } from '@/addons/models';
import type { ResolvedAddonStream } from '@/addons/resolve';
import { lengthSlackSec, type AddonConfig } from '@/addons/store';
import { selectBestAvailable } from '@/addons/upgrade';
import {
  canCompareQualityWith,
  compareConfidence,
  eligibleRows,
  isUnnamed,
  parseTitle,
  preferredRows,
  queries,
  rankedForSource,
  sharesArtist,
  withinSeconds,
  type MatchCandidate,
  type MatchTarget,
  type ScoredMatch,
} from '@/data/match/trackMatcher';
import { desktop } from '@/desktop';
import {
  englishWorthTrying,
  FALLBACK_LENGTH_SEC,
  forCrossCatalogue,
  fromYouTubeMusicInEnglish,
  worthTrying,
} from '@/griffin/originalNames';
import { trackLog } from '@/playback/trackLog';
import { isAllowedHttpsUrl, MUZO_LABEL } from '@bitchord/shared/griffin/muzo';
import { activeLosslessProviders, useGriffinLossless } from './losslessStore';
import {
  clearAllLosslessMisses,
  clearAllSessionFailures,
  clearLosslessMiss,
  clearSessionFailuresForSource,
  clearSessionFailuresForTrack,
  exceedsSubstituteDurationLimit,
  formatLosslessMissReason,
  getLosslessMiss,
  getSessionFailedSources,
  MAX_SESSION_FAILED_TRACKS,
  MAX_SUBSTITUTE_DURATION_SEC,
  noteLosslessMiss,
  noteSessionSourceFailed,
  sanitizeLosslessMissText,
  sessionFailureCacheSize,
  sessionFailureTrackKey,
  useLosslessMiss,
  type LosslessMissReason,
  type SessionFailureTarget,
} from './losslessState';
import type {
  LosslessCallOptions,
  LosslessProviderId,
  LosslessStreamPayload,
  LosslessTrack,
  MuzoResolveResult,
} from './types';

export {
  clearAllLosslessMisses,
  clearAllSessionFailures,
  clearLosslessMiss,
  clearSessionFailuresForSource,
  clearSessionFailuresForTrack,
  exceedsSubstituteDurationLimit,
  formatLosslessMissReason,
  getLosslessMiss,
  getSessionFailedSources,
  MAX_SESSION_FAILED_TRACKS,
  MAX_SUBSTITUTE_DURATION_SEC,
  noteLosslessMiss,
  noteSessionSourceFailed,
  sanitizeLosslessMissText,
  sessionFailureCacheSize,
  sessionFailureTrackKey,
  useLosslessMiss,
  type LosslessMissReason,
  type SessionFailureTarget,
};

export const LOSSLESS_KEY_PREFIX = 'lossless:';
export const DASH_DATA_URI_PREFIX = 'data:application/dash+xml;base64,';

const MATCH_CANDIDATES = 10;
const STREAM_ATTEMPTS = 3;
const SAME_RECORDING_SEC = 3;
const SEARCH_CACHE_TTL_MS = 10 * 60_000;
const SEARCH_CACHE_MAX_ENTRIES = 128;
const DOWNLOADABLE_SEGMENTED_CODECS = new Set(['flac', 'alac', 'aac', 'he-aac', 'm4a', 'mp4']);

const PROVIDER_LABELS: Record<LosslessProviderId, string> = {
  tidal: 'Tidal',
  qobuz: 'Qobuz',
};

const SAFE_ERROR_CODE_RE = /^(?:VERIFICATION_REQUIRED|HTTP_\d{3}|TIMEOUT|NETWORK_ERROR|UPSTREAM_ERROR|ABORTED)$/;

/** Extracts only a safe categorized error code for playback logs — never raw upstream bodies or exception text. */
function safeLosslessErrorCode(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'ABORTED';
    if (error.name === 'TimeoutError') return 'TIMEOUT';
    // Electron ipcRenderer.invoke wraps thrown Error messages as "Error invoking remote method '...': Error: CODE".
    const match = /\b(VERIFICATION_REQUIRED|HTTP_\d{3}|TIMEOUT|NETWORK_ERROR|UPSTREAM_ERROR|ABORTED)\b/.exec(
      error.message,
    );
    if (match) return match[1]!;
    if (SAFE_ERROR_CODE_RE.test(error.message.trim())) return error.message.trim();
  }
  return 'UPSTREAM_ERROR';
}

export interface LosslessTransportCallOptions extends LosslessCallOptions {
  signal?: AbortSignal;
}

export interface LosslessResolveTransport {
  isVerified(providerId: LosslessProviderId): boolean;
  search(
    providerId: LosslessProviderId,
    query: string,
    limit: number,
    opts?: LosslessTransportCallOptions,
  ): Promise<LosslessTrack[]>;
  stream(
    providerId: LosslessProviderId,
    trackId: string,
    opts?: LosslessTransportCallOptions,
  ): Promise<LosslessStreamPayload | null>;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isRateLimitError(error: unknown): boolean {
  if (safeLosslessErrorCode(error) === 'HTTP_429') return true;
  if (error && typeof error === 'object') {
    const rec = error as { status?: unknown; rateLimited?: unknown; code?: unknown };
    if (rec.status === 429 || rec.rateLimited === true || rec.code === 'RATE_LIMITED') return true;
  }
  return false;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function toIpcCallOptions(opts?: LosslessTransportCallOptions): LosslessCallOptions | undefined {
  return opts?.foreground !== undefined ? { foreground: opts.foreground } : undefined;
}

const defaultTransport: LosslessResolveTransport = {
  isVerified: (id) => {
    const snap = useGriffinLossless.getState().snapshot;
    return Boolean(snap?.providers[id]?.enabled && snap?.providers[id]?.verified);
  },
  search: async (id, query, limit, opts) => {
    if (opts?.signal?.aborted) throw createAbortError(opts.signal.reason);
    const call = (desktop?.griffinLossless?.search(id, query, limit, toIpcCallOptions(opts)) ?? Promise.resolve([])).then(
      (rows) => rows ?? [],
    );
    return raceWithAbort(call, opts?.signal);
  },
  stream: async (id, trackId, opts) => {
    if (opts?.signal?.aborted) throw createAbortError(opts.signal.reason);
    const call = (desktop?.griffinLossless?.stream(id, trackId, toIpcCallOptions(opts)) ?? Promise.resolve(null)).then(
      (payload) => payload ?? null,
    );
    return raceWithAbort(call, opts?.signal);
  },
};

// ── Keys (`lossless:{tidal|qobuz}:{trackId}`) ──────────────────────────────────

export function losslessTrackKey(providerId: LosslessProviderId, trackId: string): string {
  return `${LOSSLESS_KEY_PREFIX}${providerId}:${trackId}`;
}

export function parseLosslessKey(key: string): { providerId: LosslessProviderId; trackId: string } | null {
  if (!key.startsWith(LOSSLESS_KEY_PREFIX)) return null;
  const rest = key.slice(LOSSLESS_KEY_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  const provider = rest.slice(0, sep);
  const trackId = rest.slice(sep + 1);
  if ((provider !== 'tidal' && provider !== 'qobuz') || !trackId) return null;
  return { providerId: provider, trackId };
}

export function isLosslessKey(key: string): boolean {
  return parseLosslessKey(key) !== null;
}

export function ownsLosslessKey(providerId: LosslessProviderId, key: string): boolean {
  const parsed = parseLosslessKey(key);
  return parsed !== null && parsed.providerId === providerId;
}

export function losslessConfigId(providerId: LosslessProviderId): string {
  return `${LOSSLESS_KEY_PREFIX}${providerId}`;
}

// ── Trusted built-in stream URL & inline DASH validation ───────────────────────

function decodeBase64Utf8(b64: string): string | null {
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Validates a stream URL returned by the trusted built-in Tidal/Qobuz Main engine.
 * - For `transport === 'dash'`, only inline `data:application/dash+xml;base64,...` containing
 *   an `<MPD` document and NO `<ContentProtection>` is accepted.
 * - For direct streams, only standard `http:` / `https:` URLs without doubled origins are accepted.
 */
export function validateBuiltInLosslessUrl(url: string, transport: 'dash' | null): boolean {
  if (!url) return false;
  if (transport === 'dash') {
    if (!url.startsWith(DASH_DATA_URI_PREFIX)) return false;
    const b64 = url.slice(DASH_DATA_URI_PREFIX.length).trim();
    if (!b64) return false;
    const xml = decodeBase64Utf8(b64);
    if (!xml) return false;
    if (!/<MPD[\s>]/i.test(xml)) return false;
    if (/<ContentProtection\b/i.test(xml)) return false;
    return true;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    return url.indexOf(parsed.origin, parsed.origin.length) < 0;
  } catch {
    return false;
  }
}

// ── Row & search caches ────────────────────────────────────────────────────────

interface CompletedSearchEntry {
  providerId: LosslessProviderId;
  at: number;
  rows: LosslessTrack[];
}

interface InFlightSearchEntry {
  providerId: LosslessProviderId;
  foreground: boolean;
  controller: AbortController;
  waiters: number;
  promise: Promise<LosslessTrack[]>;
}

const rememberedRows = new Map<string, LosslessTrack>();
const completedSearches = new Map<string, CompletedSearchEntry>();
const inFlightSearches = new Map<string, InFlightSearchEntry>();
const providerCacheGen: Record<LosslessProviderId, number> = { tidal: 0, qobuz: 0 };

function rememberRow(providerId: LosslessProviderId, row: LosslessTrack): void {
  if (rememberedRows.size > 256) rememberedRows.clear();
  rememberedRows.set(losslessTrackKey(providerId, row.id), row);
}

function storeCompletedSearch(cacheKey: string, providerId: LosslessProviderId, rows: LosslessTrack[]): void {
  completedSearches.delete(cacheKey);
  completedSearches.set(cacheKey, { providerId, at: Date.now(), rows });
  while (completedSearches.size > SEARCH_CACHE_MAX_ENTRIES) {
    const oldest = completedSearches.keys().next().value;
    if (oldest === undefined) break;
    completedSearches.delete(oldest);
  }
}

function clearProviderSearchCache(providerId: LosslessProviderId): void {
  providerCacheGen[providerId]++;
  for (const [key, entry] of completedSearches) {
    if (entry.providerId === providerId) completedSearches.delete(key);
  }
  for (const [key, entry] of inFlightSearches) {
    if (entry.providerId === providerId) {
      inFlightSearches.delete(key);
      if (!entry.controller.signal.aborted) entry.controller.abort();
    }
  }
}

useGriffinLossless.subscribe((state, prevState) => {
  const prev = prevState.snapshot;
  const next = state.snapshot;
  if (!prev) return;
  for (const id of ['tidal', 'qobuz'] as const) {
    const prevP = prev.providers[id];
    const nextP = next?.providers[id];
    if (!nextP || (prevP.enabled && !nextP.enabled) || (prevP.verified && !nextP.verified)) {
      clearProviderSearchCache(id);
    }
  }
});

async function cachedSearch(
  providerId: LosslessProviderId,
  query: string,
  limit: number,
  transport: LosslessResolveTransport,
  opts?: LosslessCallOptions,
  signal?: AbortSignal,
): Promise<LosslessTrack[]> {
  if (signal?.aborted) throw createAbortError(signal.reason);

  const cacheKey = `${providerId}:${limit}:${query.trim().toLowerCase()}`;
  const hit = completedSearches.get(cacheKey);
  if (hit) {
    if (Date.now() - hit.at < SEARCH_CACHE_TTL_MS) {
      // Refresh LRU recency.
      completedSearches.delete(cacheKey);
      completedSearches.set(cacheKey, hit);
      return hit.rows;
    }
    completedSearches.delete(cacheKey);
  }

  const callerForeground = opts?.foreground !== false;
  let entry = inFlightSearches.get(cacheKey);
  if (!entry) {
    const controller = new AbortController();
    const gen = providerCacheGen[providerId];
    const callOpts: LosslessTransportCallOptions =
      opts?.foreground !== undefined ? { foreground: opts.foreground, signal: controller.signal } : { signal: controller.signal };
    const created: InFlightSearchEntry = {
      providerId,
      foreground: callerForeground,
      controller,
      waiters: 0,
      promise: Promise.resolve([]),
    };
    created.promise = (async () => {
      try {
        const rows = await transport.search(providerId, query, limit, callOpts);
        if (inFlightSearches.get(cacheKey) === created) inFlightSearches.delete(cacheKey);
        if (!controller.signal.aborted && providerCacheGen[providerId] === gen) {
          storeCompletedSearch(cacheKey, providerId, rows);
        }
        return rows;
      } catch (error) {
        if (inFlightSearches.get(cacheKey) === created) inFlightSearches.delete(cacheKey);
        throw error;
      }
    })();
    created.promise.catch(() => {});
    inFlightSearches.set(cacheKey, created);
    entry = created;
  }

  const current = entry;
  current.waiters++;

  return new Promise<LosslessTrack[]>((resolve, reject) => {
    let settled = false;
    const release = (didAbort: boolean) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      current.waiters = Math.max(0, current.waiters - 1);
      if (didAbort && current.waiters === 0) {
        if (inFlightSearches.get(cacheKey) === current) inFlightSearches.delete(cacheKey);
        if (!current.controller.signal.aborted) current.controller.abort();
      }
    };

    const onAbort = () => {
      release(true);
      reject(createAbortError(signal?.reason));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    current.promise.then(
      (rows) => {
        if (settled) return;
        release(false);
        if (signal?.aborted) {
          reject(createAbortError(signal.reason));
          return;
        }
        resolve(rows);
      },
      (error: unknown) => {
        if (settled) return;
        release(false);
        if (signal?.aborted) {
          reject(createAbortError(signal.reason));
          return;
        }
        // A foreground caller joining a background search that failed fast on 429 retries under foreground rules.
        if (callerForeground && !current.foreground && isRateLimitError(error)) {
          void cachedSearch(providerId, query, limit, transport, { ...opts, foreground: true }, signal).then(resolve, reject);
          return;
        }
        reject(error);
      },
    );
  });
}

export function clearLosslessLookups(providerId?: LosslessProviderId): void {
  if (providerId) {
    clearProviderSearchCache(providerId);
    return;
  }
  completedSearches.clear();
}

// ── Matching & streaming ───────────────────────────────────────────────────────

const toCandidate = (row: LosslessTrack): MatchCandidate => ({
  title: row.title,
  artist: row.artist,
  durationSec: row.durationSec,
  album: row.album || null,
  explicit: row.explicit ?? null,
});

function advertisedQualityRank(row: LosslessTrack): number {
  const bitDepth = row.maxBitDepth != null && row.maxBitDepth > 0 ? row.maxBitDepth : 0;
  const sampleRateHz = row.maxSampleRateHz != null && row.maxSampleRateHz > 0 ? row.maxSampleRateHz : 0;
  if (bitDepth === 0 && sampleRateHz === 0) return 0;
  return bitDepth * 10_000_000 + sampleRateHz;
}

function toOpenableStream(
  providerId: LosslessProviderId,
  trackId: string,
  payload: LosslessStreamPayload,
  durationSec: number | null,
): ResolvedAddonStream | null {
  const label = PROVIDER_LABELS[providerId];
  if (!validateBuiltInLosslessUrl(payload.url, payload.transport)) {
    trackLog.w(`${label}: rejected invalid or encrypted stream URL for ${trackId}`);
    return null;
  }
  const refusal = unplayable(payload.format);
  if (refusal) {
    trackLog.w(`${label}: answered with ${summary(payload.format)}, but ${refusal}; passing`);
    return null;
  }
  return {
    url: payload.url,
    transport: payload.transport,
    format: payload.format,
    durationSec,
    configId: losslessConfigId(providerId),
    sourceName: label,
    trackId,
    belowRequest: false,
  };
}

export interface MatchLosslessOptions {
  forDownload?: boolean;
  requireLossless?: boolean;
  foreground?: boolean;
  allowLongTrack?: boolean;
  transport?: LosslessResolveTransport;
  lengthSlackSec?: number;
  /** Internal Option A gate: skip opening rows that cannot beat an already-resolved higher-ranked stream. */
  beatStream?: ResolvedAddonStream | null;
}

const TIDAL_CEILING_FORMAT: StreamFormat = {
  codec: 'flac',
  kbps: null,
  bitDepth: 16,
  sampleRateHz: 44_100,
};

function hasKnownLosslessQuality(format: StreamFormat): boolean {
  return (
    isLossless(format) === true &&
    format.bitDepth != null &&
    format.bitDepth > 0 &&
    format.sampleRateHz != null &&
    format.sampleRateHz > 0
  );
}

function isUnbeatableConfidence(match: ScoredMatch<MatchCandidate>, target: MatchTarget): boolean {
  if (!match.albumEligible) return false;
  if (target.durationSec != null && !match.closeDuration) return false;
  const maxTier = target.album?.trim() ? 'EXACT_ALL' : 'EXACT_CREDIT';
  if (match.identityTier !== maxTier) return false;
  const maxExplicitBonus = target.isExplicit != null ? 20 : 0;
  const maxContextBonus =
    parseTitle(target.title, target.artist ?? '').context.size > 0 || worthTrying(target.title, target.artist ?? '')
      ? 20
      : 0;
  if (match.metadataBonus >= maxExplicitBonus + maxContextBonus) return true;
  const albumSafe = Boolean(target.album?.trim()) || !match.candidate.album?.trim();
  const explicitSafe = target.isExplicit != null || match.candidate.explicit == null;
  return albumSafe && explicitSafe;
}

function canProviderBeatCurrent(
  providerId: LosslessProviderId,
  current: ResolvedAddonStream,
  target: MatchTarget,
): boolean {
  if (providerId === 'tidal') {
    if (isBetter(TIDAL_CEILING_FORMAT, current.format)) return true;
    return !current.match || !isUnbeatableConfidence(current.match, target);
  }
  return true;
}

function canRowBeatCurrent(
  providerId: LosslessProviderId,
  entry: ScoredMatch<MatchCandidate & { row: LosslessTrack }>,
  current: ResolvedAddonStream,
): boolean {
  if (!current.match || !hasKnownLosslessQuality(current.format)) return true;
  if (compareConfidence(entry, current.match) < 0 && !canCompareQualityWith(current.match, entry)) return true;
  if (!canCompareQualityWith(entry, current.match)) return false;
  if (providerId === 'tidal') {
    return isBetter(TIDAL_CEILING_FORMAT, current.format);
  }
  const { maxBitDepth, maxSampleRateHz } = entry.candidate.row;
  if (maxBitDepth == null || maxBitDepth <= 0 || maxSampleRateHz == null || maxSampleRateHz <= 0) return true;
  return isBetter(
    { codec: 'flac', kbps: null, bitDepth: maxBitDepth, sampleRateHz: maxSampleRateHz },
    current.format,
  );
}

function pickBestStream(valid: readonly ResolvedAddonStream[]): ResolvedAddonStream | null {
  if (!valid.length) return null;
  const scored = valid.flatMap((stream) => (stream.match ? [{ match: stream.match, stream }] : []));
  if (scored.length) {
    const picked = selectBestAvailable(scored);
    if (picked) return picked.stream;
  }
  return valid.reduce((best, next) => (isBetter(next.format, best.format) ? next : best));
}

export interface MuzoResolveTransport {
  resolveStream(
    configId: string,
    videoId: string,
    opts?: { expectedDurationSec?: number | null; lengthSlackSec?: number },
  ): Promise<MuzoResolveResult | null>;
}

const defaultMuzoTransport: MuzoResolveTransport = {
  resolveStream: async (configId, videoId, opts) =>
    (await desktop?.griffinLossless?.muzoResolveStream?.(configId, videoId, opts)) ?? null,
};

/**
 * Resolves a YouTube `videoId` directly against a keyed Muzo addon via Electron Main
 * (where the encrypted API key lives, HTTPS + `redirect: 'manual'` is enforced, and
 * 42-byte FLAC `STREAMINFO` + CDN mirror failover runs).
 */
export async function resolveMuzoStream(
  source: Pick<AddonConfig, 'id' | 'label'>,
  target: MatchTarget,
  opts: {
    allowLongTrack?: boolean;
    lengthSlackSec?: number;
    transport?: MuzoResolveTransport;
    signal?: AbortSignal;
  } = {},
): Promise<ResolvedAddonStream | null> {
  if (opts.signal?.aborted) return null;
  if (!opts.allowLongTrack && exceedsSubstituteDurationLimit(target.durationSec)) {
    noteLosslessMiss(target.videoId, { kind: 'duration_too_long', durationSec: target.durationSec });
    return null;
  }
  const videoId = target.videoId?.trim() ?? '';
  if (!videoId || videoId.startsWith('src:') || videoId.startsWith('lossless:') || videoId.startsWith('disk:')) {
    return null;
  }
  const sourceName = source.label.trim() || MUZO_LABEL;
  const transport = opts.transport ?? defaultMuzoTransport;
  const slack = opts.lengthSlackSec ?? lengthSlackSec();

  let result: MuzoResolveResult | null;
  try {
    result = await raceWithAbort(
      transport.resolveStream(source.id, videoId, {
        expectedDurationSec: target.durationSec,
        lengthSlackSec: slack,
      }),
      opts.signal,
    );
  } catch (error) {
    if (opts.signal?.aborted || isAbortError(error)) return null;
    noteLosslessMiss(videoId, { kind: 'source_error', sourceName, detail: 'UPSTREAM_ERROR' });
    return null;
  }

  if (!result) return null;
  if (!result.ok) {
    if (result.kind === 'rate_limited') {
      noteLosslessMiss(videoId, { kind: 'rate_limited', sourceName });
    } else if (
      result.kind === 'duration_mismatch' &&
      typeof result.actualDurationSec === 'number' &&
      typeof result.expectedDurationSec === 'number'
    ) {
      noteLosslessMiss(videoId, {
        kind: 'duration_mismatch',
        sourceName,
        actualSec: result.actualDurationSec,
        expectedSec: result.expectedDurationSec,
      });
    } else if (
      result.kind === 'key_refused' ||
      result.kind === 'redirect_blocked' ||
      result.kind === 'source_error' ||
      result.kind === 'unreachable'
    ) {
      noteLosslessMiss(videoId, {
        kind: 'source_error',
        sourceName,
        detail: result.errorCode ?? result.reason ?? null,
      });
    }
    return null;
  }

  if (!isAllowedHttpsUrl(result.stream.url)) {
    noteLosslessMiss(videoId, { kind: 'source_error', sourceName, detail: 'https_required' });
    return null;
  }

  const verifiedMirrors = (result.stream.mirrors ?? []).filter((u) => isAllowedHttpsUrl(u));
  const candidate: MatchCandidate = {
    title: target.title,
    artist: target.artist ?? '',
    durationSec: result.stream.durationSec,
    album: target.album ?? null,
    explicit: target.isExplicit ?? null,
  };
  const syntheticMatch: ScoredMatch<MatchCandidate> = {
    candidate,
    score: 1_000_000,
    identityTier: 'EXACT_ALL',
    albumEligible: true,
    closeDuration: true,
    metadataBonus: 0,
  };

  clearLosslessMiss(videoId);
  trackLog.d(`${sourceName} resolved videoId ${videoId} (${result.stream.durationSec}s) → ${summary(result.stream.format)}`);
  return {
    url: result.stream.url,
    mirrors: verifiedMirrors,
    transport: null,
    format: result.stream.format,
    durationSec: result.stream.durationSec,
    configId: source.id,
    sourceName,
    trackId: videoId,
    belowRequest: false,
    match: syntheticMatch,
  };
}

/**
 * Resolves [target] against a built-in lossless provider (`tidal` or `qobuz`) using
 * Phase 1's strict `TrackMatcher`, `isUnnamed` early guard, `OriginalNames.forCrossCatalogue`
 * `±3s` fallback, and same-recording peer ranking.
 */
export async function matchAndStreamLossless(
  providerId: LosslessProviderId,
  target: MatchTarget,
  signal?: AbortSignal,
  opts: MatchLosslessOptions = {},
): Promise<ResolvedAddonStream | null> {
  if (!target.title.trim() || target.isVideo || isUnnamed(target.artist)) return null;
  if (!opts.allowLongTrack && exceedsSubstituteDurationLimit(target.durationSec)) {
    trackLog.d(`skipping built-in lossless for '${target.title}' (${target.durationSec}s > ${MAX_SUBSTITUTE_DURATION_SEC}s)`);
    noteLosslessMiss(target.videoId, { kind: 'duration_too_long', durationSec: target.durationSec });
    return null;
  }
  const transport = opts.transport ?? defaultTransport;
  if (!transport.isVerified(providerId)) return null;

  const label = PROVIDER_LABELS[providerId];
  const callOpts: LosslessCallOptions | undefined =
    opts.foreground !== undefined ? { foreground: opts.foreground } : undefined;
  type RowCandidate = MatchCandidate & { row: LosslessTrack };
  const strict = target.durationSec != null;
  const slack = opts.lengthSlackSec ?? lengthSlackSec();
  let failed = false;

  const searchWith = async (
    asked: MatchTarget,
    lengthLimit: number,
    requireTargetArtist = false,
  ): Promise<ScoredMatch<RowCandidate>[]> => {
    for (const query of queries(asked)) {
      if (signal?.aborted) return [];
      let found: LosslessTrack[];
      try {
        found = await cachedSearch(providerId, query, MATCH_CANDIDATES, transport, callOpts, signal);
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) return [];
        failed = true;
        const code = safeLosslessErrorCode(error);
        trackLog.w(`${label}: search failed (${code})`);
        if (code === 'HTTP_429') {
          noteLosslessMiss(target.videoId, { kind: 'rate_limited', sourceName: label });
        } else {
          noteLosslessMiss(target.videoId, { kind: 'source_error', sourceName: label, detail: code });
        }
        return [];
      }
      const usable = found.filter((r) => r.id && r.title).slice(0, MATCH_CANDIDATES);
      usable.forEach((row) => rememberRow(providerId, row));
      let matches = rankedForSource(
        usable.map((row): RowCandidate => ({ ...toCandidate(row), row })),
        asked,
      );
      if (strict) {
        const outside = matches.filter((m) => !withinSeconds(m.candidate, target, lengthLimit));
        matches = matches.filter((m) => withinSeconds(m.candidate, target, lengthLimit));
        if (!matches.length && outside.length && outside[0]?.candidate.durationSec != null && target.durationSec != null) {
          noteLosslessMiss(target.videoId, {
            kind: 'duration_mismatch',
            sourceName: label,
            actualSec: outside[0].candidate.durationSec,
            expectedSec: target.durationSec,
          });
        }
      }
      if (requireTargetArtist) {
        matches = matches.filter((m) => sharesArtist(target.artist ?? '', m.candidate.artist));
      }
      if (matches.length) return matches;
    }
    return [];
  };

  const targetArtist = target.artist ?? '';
  const tier1VideoId =
    target.videoId &&
    !signal?.aborted &&
    worthTrying(target.title, targetArtist) &&
    englishWorthTrying(target.videoId, target.title, targetArtist)
      ? target.videoId
      : null;
  let tier1Abort: AbortController | null = null;
  const stopTier1Prewarm = () => {
    if (tier1Abort && !tier1Abort.signal.aborted) tier1Abort.abort();
  };
  if (tier1VideoId) {
    tier1Abort = new AbortController();
    signal?.addEventListener('abort', stopTier1Prewarm, { once: true });
    // Overlap free YouTube Music hl=en lookup with primary catalogue search; evaluation order stays unchanged.
    void fromYouTubeMusicInEnglish(tier1VideoId, target.title, targetArtist, tier1Abort.signal).catch(() => null);
  }

  let matches: ScoredMatch<RowCandidate>[] = [];
  try {
    matches = await searchWith(target, slack);

    if (!matches.length && !failed && !signal?.aborted && transport.isVerified(providerId)) {
      await forCrossCatalogue({
        videoId: target.videoId,
        title: target.title,
        artist: targetArtist,
        durationSec: target.durationSec,
        allowTier3: Boolean(opts.forDownload),
        signal,
        onCandidate: async (alt, meta) => {
          if (isUnnamed(alt.artist)) return false;
          const verifiedByVideoId = meta?.verifiedByVideoId === true;
          const verifiedAlias = meta?.verifiedAlias === true;
          const sharesOriginalArtist = sharesArtist(targetArtist, alt.artist);
          // GRIFFIN: require original artist match, verified same-videoId, or verified alias before adopting an alternate artist (A3)
          if (!verifiedByVideoId && !verifiedAlias && !sharesOriginalArtist) return false;
          const altTarget: MatchTarget = { ...target, title: alt.title, artist: alt.artist };
          const requireTargetArtist = !strict || sharesOriginalArtist;
          matches = await searchWith(altTarget, FALLBACK_LENGTH_SEC, requireTargetArtist);
          if (matches.length) {
            trackLog.d(`${label}: '${target.title}' -> '${alt.title}' / '${alt.artist}' matched`);
          }
          return matches.length > 0 || failed;
        },
      });
    }
  } finally {
    signal?.removeEventListener('abort', stopTier1Prewarm);
    stopTier1Prewarm();
  }

  if (!matches.length) return null;

  const sameLen = strict ? Math.max(SAME_RECORDING_SEC, slack) : SAME_RECORDING_SEC;
  const eligible = eligibleRows(matches, target, sameLen);
  // Order same-recording peers by advertised bit depth / sample rate while keeping confidence tiers intact.
  const ordered = preferredRows(eligible, (c) => advertisedQualityRank(c.row));
  const top = ordered.reduce<ScoredMatch<RowCandidate> | null>(
    (best, cur) => (!best || compareConfidence(cur, best) < 0 ? cur : best),
    null,
  );

  let floor: ResolvedAddonStream | null = null;
  const streamOpts: LosslessTransportCallOptions | undefined =
    callOpts || signal ? { ...(callOpts ?? {}), ...(signal ? { signal } : {}) } : undefined;
  for (const entry of ordered.slice(0, STREAM_ATTEMPTS)) {
    if (signal?.aborted) return null;
    if (floor && top && !canCompareQualityWith(entry, top)) break;
    if (opts.beatStream && !canRowBeatCurrent(providerId, entry, opts.beatStream)) continue;
    const row = entry.candidate.row;
    let payload: LosslessStreamPayload | null;
    try {
      payload = await transport.stream(providerId, row.id, streamOpts);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) return null;
      const code = safeLosslessErrorCode(error);
      trackLog.w(`${label}: stream failed for ${row.id} (${code})`);
      if (code === 'HTTP_429') {
        noteLosslessMiss(target.videoId, { kind: 'rate_limited', sourceName: label });
      } else {
        noteLosslessMiss(target.videoId, { kind: 'source_error', sourceName: label, detail: code });
      }
      continue;
    }
    if (!payload) continue;
    const stream = toOpenableStream(providerId, row.id, payload, row.durationSec);
    if (!stream) continue;
    if (opts.forDownload && stream.transport && !DOWNLOADABLE_SEGMENTED_CODECS.has(stream.format.codec ?? '')) {
      continue;
    }
    if (opts.requireLossless && isLossless(stream.format) !== true) continue;

    const withMatch: ResolvedAddonStream = {
      ...stream,
      match: { ...entry, candidate: toCandidate(row) },
    };
    if (isLossless(stream.format) === true || statesNothingLossy(stream.format)) {
      clearLosslessMiss(target.videoId);
      trackLog.d(`${label} matched '${row.title}' by '${row.artist}' (${row.durationSec ?? '?'}s) → ${summary(stream.format)}`);
      return withMatch;
    }
    if (!floor || isBetter(stream.format, floor.format)) {
      floor = { ...withMatch, belowRequest: true };
    }
  }

  return floor;
}

/** Opens a stream for a directly-selected built-in row (`lossless:{tidal|qobuz}:{id}`). */
export async function streamLosslessForKey(
  key: string,
  opts: { transport?: LosslessResolveTransport } = {},
): Promise<ResolvedAddonStream | null> {
  const parsed = parseLosslessKey(key);
  if (!parsed) return null;
  const transport = opts.transport ?? defaultTransport;
  if (!transport.isVerified(parsed.providerId)) return null;
  let payload: LosslessStreamPayload | null;
  try {
    payload = await transport.stream(parsed.providerId, parsed.trackId);
  } catch (error) {
    trackLog.w(`${PROVIDER_LABELS[parsed.providerId]}: stream failed for ${parsed.trackId} (${safeLosslessErrorCode(error)})`);
    return null;
  }
  if (!payload) return null;
  const remembered = rememberedRows.get(key);
  return toOpenableStream(parsed.providerId, parsed.trackId, payload, remembered?.durationSec ?? null);
}

/** Synthetic AddonConfig descriptor so SearchPage renders built-in lossless rows seamlessly. */
function syntheticAddonConfig(providerId: LosslessProviderId): AddonConfig {
  return {
    id: losslessConfigId(providerId),
    label: PROVIDER_LABELS[providerId],
    baseUrl: 'https://api.zarz.moe/v2',
    enabled: true,
    qualityOptions: [],
    pickedQuality: null,
    bitchordAuth: false,
    downloadsAllowed: true,
  };
}

function toAddonTrack(row: LosslessTrack): AddonTrack {
  return {
    id: row.id,
    title: row.title,
    artist: row.artist,
    album: row.album ?? '',
    durationSec: row.durationSec,
    artwork: row.coverUrl,
    format: 'flac',
    // Do not pre-label search hits as Hi-Res before actual stream quality is confirmed (P2-9).
    audioQuality: '',
    streamURL: null,
    isDolbyAtmos: false,
    isHiRes: false,
    explicit: row.explicit ?? null,
  };
}

/**
 * Evaluates built-in Tidal & Qobuz lossless providers **sequentially** in priority order
 * (never concurrent `Promise.all` fan-out against `api.zarz.moe`), preserving same-recording
 * Hi-Res peer selection when multiple built-in providers answer.
 */
export async function resolveBuiltInLosslessSequential(
  providerIds: readonly LosslessProviderId[],
  target: MatchTarget,
  signal?: AbortSignal,
  opts: MatchLosslessOptions = {},
): Promise<ResolvedAddonStream | null> {
  if (!opts.allowLongTrack && exceedsSubstituteDurationLimit(target.durationSec)) {
    noteLosslessMiss(target.videoId, { kind: 'duration_too_long', durationSec: target.durationSec });
    return null;
  }
  const failedSources = getSessionFailedSources(target);
  const eligible = providerIds.filter((id) => !failedSources.has(losslessConfigId(id)));
  if (!eligible.length) {
    if (providerIds.length > 0 && failedSources.size > 0) {
      const skipped = providerIds.map((id) => PROVIDER_LABELS[id]).join(', ');
      noteLosslessMiss(target.videoId, { kind: 'source_skipped', sourceName: skipped });
    }
    return null;
  }
  const valid: ResolvedAddonStream[] = [];
  for (const id of eligible) {
    if (signal?.aborted) break;
    const currentBest = pickBestStream(valid);
    if (currentBest && !canProviderBeatCurrent(id, currentBest, target)) continue;
    const res = await matchAndStreamLossless(id, target, signal, {
      ...opts,
      ...(currentBest ? { beatStream: currentBest } : {}),
    }).catch(() => null);
    if (res) valid.push(res);
  }
  const picked = pickBestStream(valid);
  if (!picked) return null;
  clearLosslessMiss(target.videoId);
  return picked;
}

/** Searches all enabled & verified built-in lossless providers sequentially for SearchPage's Addons tab. */
export async function searchBuiltInLossless(
  query: string,
  limit = 15,
  transport: LosslessResolveTransport = defaultTransport,
): Promise<{ key: string; row: AddonTrack; source: AddonConfig }[]> {
  const active = activeLosslessProviders();
  if (!active.length || !query.trim()) return [];

  const results: { key: string; row: AddonTrack; source: AddonConfig }[] = [];
  for (const provider of active) {
    try {
      const found = await cachedSearch(provider.id, query, limit, transport);
      const source = syntheticAddonConfig(provider.id);
      for (const row of found) {
        if (!row.id || !row.title) continue;
        rememberRow(provider.id, row);
        results.push({
          key: losslessTrackKey(provider.id, row.id),
          row: toAddonTrack(row),
          source,
        });
      }
    } catch (error) {
      trackLog.w(`${provider.label}: search failed (${safeLosslessErrorCode(error)})`);
    }
  }

  return results;
}

/**
 * Pre-warms the first catalogue query for active built-in providers sequentially while the current
 * track plays, marking calls `foreground: false` so long broker cooldowns Fail-Fast without waiting.
 */
export async function warmLosslessSearch(
  target: MatchTarget,
  transport: LosslessResolveTransport = defaultTransport,
): Promise<void> {
  if (isUnnamed(target.artist) || exceedsSubstituteDurationLimit(target.durationSec)) return;
  const query = queries(target)[0];
  if (!query) return;
  let tidalHit = false;
  for (const provider of activeLosslessProviders()) {
    // Avoid speculative Qobuz broker search when higher-priority Tidal already returned candidates.
    if (provider.id === 'qobuz' && tidalHit) continue;
    try {
      const rows = await cachedSearch(provider.id, query, MATCH_CANDIDATES, transport, { foreground: false });
      if (provider.id === 'tidal' && rows.length > 0) tidalHit = true;
    } catch {
      // Speculative prefetch failure is silently ignored.
    }
  }
}
