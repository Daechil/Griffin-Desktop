import { create } from 'zustand';
import { t as i18nT } from '@/i18n';

/** Automatic lossless substitution cutoff: tracks longer than 15 minutes (900s) stay on YouTube. */
export const MAX_SUBSTITUTE_DURATION_SEC = 900;

/** Maximum number of tracks remembered in session-scoped playback failure LRU memory. */
export const MAX_SESSION_FAILED_TRACKS = 256;

const MAX_MISS_ENTRIES = 128;
const MAX_MISS_TEXT_LEN = 64;

/** Returns true when a track's duration exceeds the 15-minute (900s) auto-substitution cutoff. */
export function exceedsSubstituteDurationLimit(durationSec: number | null | undefined): boolean {
  return typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > MAX_SUBSTITUTE_DURATION_SEC;
}

// ── Bounded LRU in-session failed external/lossless source memory ──────────────

export interface SessionFailureTarget {
  title?: string | null;
  artist?: string | null;
  videoId?: string | null;
}

const sessionFailedMap = new Map<string, Set<string>>();

export function sessionFailureTrackKey(target: SessionFailureTarget): string | null {
  const title = target.title?.trim() ?? '';
  if (title) {
    const artist = target.artist?.trim() ?? '';
    return `${title}|${artist}`.toLowerCase();
  }
  const videoId = target.videoId?.trim() ?? '';
  return videoId ? `v:${videoId}` : null;
}

/** Records that [configId] failed to play [target] during this session so retries skip it. */
export function noteSessionSourceFailed(target: SessionFailureTarget, configId: string): void {
  const id = configId.trim();
  if (!id) return;
  const key = sessionFailureTrackKey(target);
  if (!key) return;
  const existing = sessionFailedMap.get(key);
  const next = new Set(existing ?? []);
  next.add(id);
  // Refresh LRU recency by deleting before re-inserting at the tail.
  sessionFailedMap.delete(key);
  sessionFailedMap.set(key, next);
  while (sessionFailedMap.size > MAX_SESSION_FAILED_TRACKS) {
    const oldest = sessionFailedMap.keys().next().value;
    if (oldest === undefined) break;
    sessionFailedMap.delete(oldest);
  }
}

/** Returns external/lossless source config IDs already ruled out for [target] in this session. */
export function getSessionFailedSources(target: SessionFailureTarget): Set<string> {
  const key = sessionFailureTrackKey(target);
  if (!key) return new Set();
  const hit = sessionFailedMap.get(key);
  if (!hit) return new Set();
  // Touch LRU entry so frequently retried tracks stay hot.
  sessionFailedMap.delete(key);
  sessionFailedMap.set(key, hit);
  return new Set(hit);
}

/** Clears recorded session failures for a source that was edited, deleted, or toggled. */
export function clearSessionFailuresForSource(configId: string): void {
  const id = configId.trim();
  if (!id) return;
  for (const [key, sources] of sessionFailedMap.entries()) {
    if (!sources.has(id)) continue;
    sources.delete(id);
    if (sources.size === 0) {
      sessionFailedMap.delete(key);
    }
  }
}

/** Clears recorded session failures for a specific track (e.g. manual "Upgrade quality"). */
export function clearSessionFailuresForTrack(target: SessionFailureTarget): void {
  const key = sessionFailureTrackKey(target);
  if (key) sessionFailedMap.delete(key);
}

/** Clears all session playback failures (session resets / tests). */
export function clearAllSessionFailures(): void {
  sessionFailedMap.clear();
}

/** Current entry count in the bounded LRU session failure cache. */
export function sessionFailureCacheSize(): number {
  return sessionFailedMap.size;
}

// ── Lossless miss / fallback reasons for NerdStats ─────────────────────────────

export type LosslessMissReason =
  | { kind: 'duration_too_long'; durationSec?: number | null }
  | { kind: 'rate_limited'; sourceName?: string | null }
  | { kind: 'duration_mismatch'; sourceName?: string | null; actualSec: number; expectedSec: number }
  | { kind: 'not_found' }
  | { kind: 'source_error'; sourceName?: string | null; detail?: string | null }
  | { kind: 'source_skipped'; sourceName?: string | null };

const URL_RE = /\b(?:https?|bitchord-media|data):\/\/\S+|\bdata:[^\s,;]+/gi;
const BEARER_RE = /\bBearer\s+\S+/gi;
const SECRET_KV_RE = /\b(api[_-]?key|x-api-key|authorization|token|secret|session_secret|password|key)\s*[:=]\s*\S+/gi;
const PREFIXED_KEY_RE = /\b(?:sk-ant-|gr_|mz_|pk_|sk_)[A-Za-z0-9._-]{4,}\b/gi;
const LONG_TOKEN_RE = /\b(?=[A-Za-z0-9._-]{24,}\b)(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9._-]+\b/g;
const MULTI_SPACE_RE = /\s+/g;

/**
 * Strips raw URLs, API keys, Bearer tokens, secret key-value pairs, long opaque tokens,
 * and control characters so NerdStats can NEVER leak sensitive data.
 */
export function sanitizeLosslessMissText(raw: string | null | undefined): string {
  if (!raw) return '';
  let text = raw
    .replace(URL_RE, '')
    .replace(BEARER_RE, 'Bearer ***')
    .replace(SECRET_KV_RE, '$1=***')
    .replace(PREFIXED_KEY_RE, '***')
    .replace(LONG_TOKEN_RE, '***');

  let cleaned = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      cleaned += ' ';
    } else if (code >= 0x20 && code !== 0x7f) {
      cleaned += text[i];
    }
  }
  return cleaned.replace(MULTI_SPACE_RE, ' ').trim().slice(0, MAX_MISS_TEXT_LEN).trim();
}

function sanitizeMissReason(reason: LosslessMissReason): LosslessMissReason {
  switch (reason.kind) {
    case 'duration_too_long':
      return {
        kind: 'duration_too_long',
        durationSec: typeof reason.durationSec === 'number' && Number.isFinite(reason.durationSec) ? Math.round(reason.durationSec) : null,
      };
    case 'rate_limited':
      return {
        kind: 'rate_limited',
        sourceName: sanitizeLosslessMissText(reason.sourceName) || null,
      };
    case 'duration_mismatch':
      return {
        kind: 'duration_mismatch',
        sourceName: sanitizeLosslessMissText(reason.sourceName) || null,
        actualSec: Math.max(0, Math.round(reason.actualSec)),
        expectedSec: Math.max(0, Math.round(reason.expectedSec)),
      };
    case 'not_found':
      return { kind: 'not_found' };
    case 'source_error':
      return {
        kind: 'source_error',
        sourceName: sanitizeLosslessMissText(reason.sourceName) || null,
        detail: sanitizeLosslessMissText(reason.detail) || null,
      };
    case 'source_skipped':
      return {
        kind: 'source_skipped',
        sourceName: sanitizeLosslessMissText(reason.sourceName) || null,
      };
  }
}

interface LosslessMissState {
  byVideoId: Record<string, LosslessMissReason>;
}

const missOrder: string[] = [];

export const useLosslessMiss = create<LosslessMissState>()(() => ({
  byVideoId: {},
}));

/**
 * Records a sanitized lossless miss/fallback reason for [videoId].
 * A generic `not_found` will not overwrite an already-recorded specific reason for the same track.
 */
export function noteLosslessMiss(videoId: string | null | undefined, reason: LosslessMissReason): void {
  const id = videoId?.trim();
  if (!id) return;
  const safe = sanitizeMissReason(reason);
  const current = useLosslessMiss.getState().byVideoId[id];
  if (safe.kind === 'not_found' && current && current.kind !== 'not_found') {
    return;
  }

  const next = { ...useLosslessMiss.getState().byVideoId, [id]: safe };
  const idx = missOrder.indexOf(id);
  if (idx >= 0) missOrder.splice(idx, 1);
  missOrder.push(id);
  while (missOrder.length > MAX_MISS_ENTRIES) {
    const oldest = missOrder.shift();
    if (oldest) delete next[oldest];
  }
  useLosslessMiss.setState({ byVideoId: next });
}

export function clearLosslessMiss(videoId: string | null | undefined): void {
  const id = videoId?.trim();
  if (!id) return;
  const current = useLosslessMiss.getState().byVideoId;
  if (!(id in current)) return;
  const next = { ...current };
  delete next[id];
  const idx = missOrder.indexOf(id);
  if (idx >= 0) missOrder.splice(idx, 1);
  useLosslessMiss.setState({ byVideoId: next });
}

export function clearAllLosslessMisses(): void {
  missOrder.length = 0;
  useLosslessMiss.setState({ byVideoId: {} });
}

export function getLosslessMiss(videoId: string | null | undefined): LosslessMissReason | null {
  const id = videoId?.trim();
  if (!id) return null;
  return useLosslessMiss.getState().byVideoId[id] ?? null;
}

function formatClockSec(sec: number): string {
  const safe = Math.max(0, Math.round(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** Formats a sanitized miss reason using the active locale (ko 해요체 / en). */
export function formatLosslessMissReason(reason: LosslessMissReason): string {
  switch (reason.kind) {
    case 'duration_too_long':
      return i18nT('stats.losslessMissTooLong');
    case 'rate_limited': {
      const source = sanitizeLosslessMissText(reason.sourceName);
      return source
        ? i18nT('stats.losslessMissRateLimited', { source })
        : i18nT('stats.losslessMissRateLimitedGeneric');
    }
    case 'duration_mismatch': {
      const source = sanitizeLosslessMissText(reason.sourceName);
      const actual = formatClockSec(reason.actualSec);
      const expected = formatClockSec(reason.expectedSec);
      return source
        ? i18nT('stats.losslessMissDurationMismatch', { source, actual, expected })
        : i18nT('stats.losslessMissDurationMismatchGeneric', { actual, expected });
    }
    case 'not_found':
      return i18nT('stats.losslessMissNotFound');
    case 'source_skipped': {
      const source = sanitizeLosslessMissText(reason.sourceName);
      return source
        ? i18nT('stats.losslessMissSourceSkipped', { source })
        : i18nT('stats.losslessMissSourceSkippedGeneric');
    }
    case 'source_error': {
      const source = sanitizeLosslessMissText(reason.sourceName);
      return source
        ? i18nT('stats.losslessMissSourceError', { source })
        : i18nT('stats.losslessMissSourceErrorGeneric');
    }
  }
}
