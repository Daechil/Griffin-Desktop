import { isBetter, isLossless, statesNothingLossy, summary, unplayable } from '@/addons/format';
import type { AddonTrack } from '@/addons/models';
import type { ResolvedAddonStream } from '@/addons/resolve';
import { lengthSlackSec, type AddonConfig } from '@/addons/store';
import { selectBestAvailable } from '@/addons/upgrade';
import {
  canCompareQualityWith,
  compareConfidence,
  eligibleRows,
  isUnnamed,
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
import { FALLBACK_LENGTH_SEC, forCrossCatalogue } from '@/griffin/originalNames';
import { trackLog } from '@/playback/trackLog';
import { activeLosslessProviders, useGriffinLossless } from './losslessStore';
import type { LosslessCallOptions, LosslessProviderId, LosslessStreamPayload, LosslessTrack } from './types';

export const LOSSLESS_KEY_PREFIX = 'lossless:';
export const DASH_DATA_URI_PREFIX = 'data:application/dash+xml;base64,';

const MATCH_CANDIDATES = 10;
const STREAM_ATTEMPTS = 3;
const SAME_RECORDING_SEC = 3;
const SEARCH_CACHE_TTL_MS = 10 * 60_000;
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

export interface LosslessResolveTransport {
  isVerified(providerId: LosslessProviderId): boolean;
  search(
    providerId: LosslessProviderId,
    query: string,
    limit: number,
    opts?: LosslessCallOptions,
  ): Promise<LosslessTrack[]>;
  stream(
    providerId: LosslessProviderId,
    trackId: string,
    opts?: LosslessCallOptions,
  ): Promise<LosslessStreamPayload | null>;
}

const defaultTransport: LosslessResolveTransport = {
  isVerified: (id) => {
    const snap = useGriffinLossless.getState().snapshot;
    return Boolean(snap?.providers[id]?.enabled && snap?.providers[id]?.verified);
  },
  search: async (id, query, limit, opts) => (await desktop?.griffinLossless?.search(id, query, limit, opts)) ?? [],
  stream: async (id, trackId, opts) => (await desktop?.griffinLossless?.stream(id, trackId, opts)) ?? null,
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

const rememberedRows = new Map<string, LosslessTrack>();
const searchCache = new Map<string, { at: number; rows: LosslessTrack[] }>();

function rememberRow(providerId: LosslessProviderId, row: LosslessTrack): void {
  if (rememberedRows.size > 256) rememberedRows.clear();
  rememberedRows.set(losslessTrackKey(providerId, row.id), row);
}

async function cachedSearch(
  providerId: LosslessProviderId,
  query: string,
  limit: number,
  transport: LosslessResolveTransport,
  opts?: LosslessCallOptions,
): Promise<LosslessTrack[]> {
  const cacheKey = `${providerId}:${limit}:${query.trim().toLowerCase()}`;
  const hit = searchCache.get(cacheKey);
  if (hit && Date.now() - hit.at < SEARCH_CACHE_TTL_MS) {
    return hit.rows;
  }
  const rows = await transport.search(providerId, query, limit, opts);
  if (searchCache.size > 128) searchCache.clear();
  searchCache.set(cacheKey, { at: Date.now(), rows });
  return rows;
}

export function clearLosslessLookups(): void {
  searchCache.clear();
}

// ── Matching & streaming ───────────────────────────────────────────────────────

const toCandidate = (row: LosslessTrack): MatchCandidate => ({
  title: row.title,
  artist: row.artist,
  durationSec: row.durationSec,
  album: row.album || null,
  explicit: row.explicit ?? null,
});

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
  transport?: LosslessResolveTransport;
  lengthSlackSec?: number;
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
        found = await cachedSearch(providerId, query, MATCH_CANDIDATES, transport, callOpts);
      } catch (error) {
        failed = true;
        trackLog.w(`${label}: search failed (${safeLosslessErrorCode(error)})`);
        return [];
      }
      const usable = found.filter((r) => r.id && r.title).slice(0, MATCH_CANDIDATES);
      usable.forEach((row) => rememberRow(providerId, row));
      let matches = rankedForSource(
        usable.map((row): RowCandidate => ({ ...toCandidate(row), row })),
        asked,
      );
      if (strict) {
        matches = matches.filter((m) => withinSeconds(m.candidate, target, lengthLimit));
      }
      if (requireTargetArtist) {
        matches = matches.filter((m) => sharesArtist(target.artist ?? '', m.candidate.artist));
      }
      if (matches.length) return matches;
    }
    return [];
  };

  let matches = await searchWith(target, slack);

  if (!matches.length && !failed && !signal?.aborted && transport.isVerified(providerId)) {
    const targetArtist = target.artist ?? '';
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

  if (!matches.length) return null;

  const sameLen = strict ? Math.max(SAME_RECORDING_SEC, slack) : SAME_RECORDING_SEC;
  const eligible = eligibleRows(matches, target, sameLen);
  // Built-in Tidal/Qobuz rows are all stereo lossless candidates; preserve confidence order via preferredRows.
  const ordered = preferredRows(eligible, () => 1);
  const top = ordered.reduce<ScoredMatch<RowCandidate> | null>(
    (best, cur) => (!best || compareConfidence(cur, best) < 0 ? cur : best),
    null,
  );

  let floor: ResolvedAddonStream | null = null;
  for (const entry of ordered.slice(0, STREAM_ATTEMPTS)) {
    if (signal?.aborted) return null;
    if (floor && top && !canCompareQualityWith(entry, top)) break;
    const row = entry.candidate.row;
    let payload: LosslessStreamPayload | null;
    try {
      payload = await transport.stream(providerId, row.id, callOpts);
    } catch (error) {
      trackLog.w(`${label}: stream failed for ${row.id} (${safeLosslessErrorCode(error)})`);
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
  const valid: ResolvedAddonStream[] = [];
  for (const id of providerIds) {
    if (signal?.aborted) break;
    const res = await matchAndStreamLossless(id, target, signal, opts).catch(() => null);
    if (res) valid.push(res);
  }
  if (!valid.length) return null;
  const scored = valid.flatMap((stream) => (stream.match ? [{ match: stream.match, stream }] : []));
  if (scored.length) {
    const picked = selectBestAvailable(scored);
    if (picked) return picked.stream;
  }
  return valid.reduce((best, next) => (isBetter(next.format, best.format) ? next : best));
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
  if (isUnnamed(target.artist)) return;
  const query = queries(target)[0];
  if (!query) return;
  for (const provider of activeLosslessProviders()) {
    try {
      await cachedSearch(provider.id, query, MATCH_CANDIDATES, transport, { foreground: false });
    } catch {
      // Speculative prefetch failure is silently ignored.
    }
  }
}
