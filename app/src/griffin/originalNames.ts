/**
 * Multilingual title / English name fallback ported from Griffin-Desktop `OriginalNames.kt`.
 *
 * Lookup order (cheapest first, lazy per stage):
 *  1. Tier 1: YouTube Music `hl=en` watch-queue lookup by `videoId` (same recording, free).
 *  2. Tier 2: Apple Music US iTunes Search API with ±3s duration verification & artist validation (free).
 *  3. YouTube Music song search for Hangul/CJK covers whose original is in another script (free, ±15s).
 *  4. Tier 3: Optional non-realtime hook (ready for Phase 4 Claude integration). NEVER awaited on
 *     the realtime playback path (`allowTier3` defaults to `false`).
 */

import {
  hasFilingLatin,
  normalize,
  parseTitle,
  primaryArtist,
  searchableTitle,
  sharesArtist,
  voiceKeys,
} from '@/data/match/trackMatcher';
import { lyricsGet } from '@/lyrics/http';
import { getInnertube } from '@/playback/youtube/innertube';

export interface OriginalName {
  title: string;
  artist: string;
}

export interface AppleCandidate {
  title: string;
  artist: string;
  durationSec: number | null;
}

export interface YouTubeSearchCandidate {
  title: string;
  artist: string;
  durationSec: number | null;
  videoId?: string | null;
}

export interface OriginalNameCandidateMeta {
  /** True when the candidate came from an exact same-videoId lookup (e.g. YouTube hl=en or matching videoId). */
  verifiedByVideoId: boolean;
  /** True when the candidate's artist matches the original artist or a verified alias (A3). */
  verifiedAlias?: boolean;
}

export type Tier3ResolverResult =
  | { kind: 'found'; title: string; artist: string }
  | { kind: 'not_foreign' }
  | { kind: 'unavailable'; retryLater: boolean };

export interface Tier3ExecutionContext {
  provider: 'claude' | 'gemini';
  model: string;
  settingsGeneration?: number;
}

export type Tier3ContextProvider = () => Tier3ExecutionContext | null;

export type Tier3Resolver = (
  title: string,
  artist: string,
  signal?: AbortSignal,
  context?: Tier3ExecutionContext,
) => Promise<Tier3ResolverResult>;

export interface OriginalNameCacheEntry {
  youtubeChecked?: boolean;
  youtubeCheckedAt?: number;
  youtubeTitle?: string | null;
  youtubeArtist?: string | null;
  /** Preserves whether a cached YouTube search hit matched the exact source videoId (A3). */
  youtubeMatchedByVideoId?: boolean;
  appleChecked?: boolean;
  appleCheckedAt?: number;
  appleTitle?: string | null;
  appleArtist?: string | null;
  appleHadDuration?: boolean;
  /** Preserves whether a cached Apple hit was supported by a verified artist/alias basis (A3). */
  appleVerifiedAlias?: boolean;
  aiChecked?: boolean;
  aiCheckedAt?: number;
  aiTitle?: string | null;
  aiArtist?: string | null;
  aiVersion?: number;
}

export interface OriginalNamesCacheStore {
  load(): Promise<Record<string, OriginalNameCacheEntry>>;
  save(entries: Record<string, OriginalNameCacheEntry>): Promise<void>;
}

export interface OriginalNamesTransport {
  fetchYouTubeEnglish(videoId: string, signal?: AbortSignal): Promise<OriginalName | null>;
  searchYouTubeMusic(query: string, signal?: AbortSignal): Promise<YouTubeSearchCandidate[]>;
  searchAppleMusic(query: string, signal?: AbortSignal): Promise<AppleCandidate[]>;
  currentLanguage(): string;
}

export interface CrossCatalogueRequest {
  videoId?: string | null;
  title: string;
  artist: string;
  durationSec?: number | null;
  /**
   * Non-realtime / offline download opt-in for Tier 3 (Phase 4 Claude hook).
   * MUST remain `false` on the realtime playback path so playback never blocks on slow LLM calls.
   */
  allowTier3?: boolean;
  signal?: AbortSignal;
  onCandidate: (name: OriginalName, meta?: OriginalNameCandidateMeta) => Promise<boolean> | boolean;
}

// ── Constants ──────────────────────────────────────────────────────────────────

const STORAGE_KEY = 'griffin:original-names:v1';
const MAX_ENTRIES = 500;
const AI_VERSION = 2;
const TIER3_RETRY_MS = 24 * 60 * 60 * 1000;
/** TTL for cached negative (miss) lookups so transient misses expire cleanly. */
export const NEGATIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** Max concurrent external network lookups issued by OriginalNames. */
export const MAX_EXTERNAL_CONCURRENCY = 4;

/** Duration tolerance for Apple Music US verification with shared artist (±3s). */
export const APPLE_DRIFT_SECONDS = 3;
/** Tighter bar when a romanised artist shares no letters with the original credit (±2s). */
export const APPLE_TOP_ROW_DRIFT_SECONDS = 2;
/** Duration tolerance for YouTube Music cross-script original search (±3s, verified artist or same videoId required). */
export const YOUTUBE_SEARCH_DRIFT_SECONDS = 3;
/** Max duration drift when retrying an external catalogue with a fallback name (±3s). */
export const FALLBACK_LENGTH_SEC = 3;

const TOP_YT_ROWS = 2;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const HANGUL_RE = /\p{Script=Hangul}/u;
const BEYOND_LATIN_RE = /(?!\p{Script=Latin})\p{L}/u;
const CJK_RE = /[぀-ゟ゠-ヿ一-鿿가-힯]/;
const ANY_ASIDE = /[([（【].*?[)\]）】]/g;
const BRACKET_ASIDE = /\s*[([（【]([^)\]）】]*)[)\]）】]/g;
// (?!\w): "FTISLAND" and "Feather" are names, not a feat. credit.
const ARTIST_JOINS = /\s*(?:,|&|\bx\b|\bfeat\.?(?!\w)|\bft\.?(?!\w))\s*/i;
const KOREAN_TAKES: Record<string, string> = { '커버': 'cover', '라이브': 'live', '리믹스': 'remix' };

// ── Pure helpers ───────────────────────────────────────────────────────────────

export function hasHangul(text: string): boolean {
  return HANGUL_RE.test(text);
}

export function hasCjk(text: string): boolean {
  return CJK_RE.test(text);
}

/** Whether a name has a letter outside the Latin script. */
export function beyondLatin(text: string): boolean {
  return BEYOND_LATIN_RE.test(text);
}

/** Whether a track name is localized/CJK and worth looking up in another language. */
export function worthTrying(title: string, artist: string): boolean {
  return hasHangul(title) || hasHangul(artist) || hasCjk(title) || hasCjk(artist);
}

/** Whether Tier 1 (YouTube Music `hl=en`) can tell anything new for this video. */
export function englishWorthTrying(videoId: string | null | undefined, title = '', artist = ''): boolean {
  if (!videoId || !VIDEO_ID_RE.test(videoId)) return false;
  if (worthTrying(title, artist)) return true;
  return !activeTransport.currentLanguage().toLowerCase().startsWith('en');
}

/** Lowercase, letters and digits only, with bracketed asides removed. */
export function compact(text: string): string {
  const cleaned = text
    .replace(ANY_ASIDE, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
  return cleaned || text.toLowerCase().trim();
}

/**
 * The title's take markers, Korean spellings normalized to English. A singer's version is
 * one mark whoever it names: a translation writes the name otherwise.
 */
export function takes(title: string, artist: string): Set<string> {
  const out = new Set<string>();
  const { versions, voices } = parseTitle(title, artist);
  for (const v of versions) {
    out.add(KOREAN_TAKES[v] ?? v);
  }
  if (voices.size) out.add('voice');
  return out;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((v) => b.has(v));
}

function normalizedCachePart(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** The singers of a named version are part of the key, since [compact] drops them with the brackets. */
function cacheKey(title: string, artist: string): string {
  return [compact(title), normalizedCachePart(artist), ...[...voiceKeys(title, artist)].sort()].join('\0');
}

/**
 * Tidies an English/original name for catalogue/lyrics searches: strips Hangul asides
 * in brackets ("Through the Night (밤편지)" -> "Through the Night") and keeps the
 * primary artist. Returns null if identical to what was already tried.
 */
export function englishName(
  foundTitle: string,
  foundArtist: string,
  title: string,
  artist: string,
): OriginalName | null {
  const tidyTitle =
    foundTitle
      .replace(BRACKET_ASIDE, (full, inner: string) => (hasHangul(inner) ? '' : full))
      .trim() || foundTitle.trim();
  if (!tidyTitle) return null;
  // Before the artist is cut short: "A, B" sent back as it was would pass for a new "A".
  if (compact(tidyTitle) === compact(title) && compact(foundArtist) === compact(artist)) return null;
  const tidyArtist =
    foundArtist
      .split(ARTIST_JOINS)
      .find((part) => part.trim().length > 0)
      ?.trim() ?? foundArtist.trim();
  if (compact(tidyTitle) === compact(title) && compact(tidyArtist) === compact(artist)) return null;
  return { title: tidyTitle, artist: tidyArtist || artist };
}

function matchesArtistOrVerifiedAlias(
  artist: string,
  candidateArtist: string,
  verifiedAliases?: readonly string[],
): boolean {
  if (sharesArtist(artist, candidateArtist)) return true;
  if (!verifiedAliases || verifiedAliases.length === 0) return false;
  return verifiedAliases.some((alias) => alias.trim().length > 0 && sharesArtist(alias, candidateArtist));
}

/**
 * Picks the Apple Music US candidate that represents this exact recording:
 * same take markers, ±3s duration verification, and mandatory artist/verified-alias validation (A3).
 * Never bypasses artist matching for unverified non-Latin first candidates.
 */
export function pickAppleMatch(
  candidates: readonly AppleCandidate[],
  title: string,
  artist: string,
  durationSec: number | null | undefined,
  queriedWithArtist: boolean,
  verifiedAliases?: readonly string[],
): OriginalName | null {
  const wanted = takes(title, artist);
  const wantedVoices = voiceKeys(title, artist);
  const wantedHangul = [...title].filter((ch) => hasHangul(ch)).join('');
  const localizedTitle = hasHangul(title) || hasCjk(title);

  const sameSong = candidates.filter((candidate) => {
    const hangul = [...candidate.title].filter((ch) => hasHangul(ch)).join('');
    if (!candidate.title.trim() || !candidate.artist.trim()) return false;
    if (!sameSet(takes(candidate.title, candidate.artist), wanted)) return false;
    if (!sameSet(voiceKeys(candidate.title, candidate.artist), wantedVoices)) return false;
    // A Latin title has nothing to be translated from, so it has to agree.
    if (!localizedTitle && compact(candidate.title) !== compact(title)) return false;
    // A Hangul name the row prints must agree with the requested Hangul.
    if (hangul && wantedHangul && !wantedHangul.includes(hangul) && !hangul.includes(wantedHangul)) return false;
    return true;
  });

  let picked: AppleCandidate | null = null;
  if (durationSec != null && durationSec > 0) {
    let bestDrift = Infinity;
    for (const row of sameSong) {
      if (!matchesArtistOrVerifiedAlias(artist, row.artist, verifiedAliases) || row.durationSec == null) continue;
      const drift = Math.abs(row.durationSec - durationSec);
      if (drift <= APPLE_DRIFT_SECONDS && drift < bestDrift) {
        bestDrift = drift;
        picked = row;
      }
    }
  } else if (queriedWithArtist) {
    const latin = sameSong.filter((row) => {
      const cleaned = englishName(row.title, row.artist, title, artist);
      return cleaned !== null && !hasHangul(cleaned.title);
    });
    picked = latin.find((row) => matchesArtistOrVerifiedAlias(artist, row.artist, verifiedAliases)) ?? null;
  }

  if (!picked) return null;
  const result = englishName(picked.title, picked.artist, title, artist);
  if (!result || (hasHangul(result.title) && hasHangul(result.artist))) return null;
  return result;
}

// ── Persistent Cache & In-Flight Deduplication ─────────────────────────────────

class LocalStorageCacheStore implements OriginalNamesCacheStore {
  async load(): Promise<Record<string, OriginalNameCacheEntry>> {
    try {
      if (typeof localStorage === 'undefined') return {};
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as { entries?: Record<string, OriginalNameCacheEntry> } | null;
      return parsed && typeof parsed.entries === 'object' && parsed.entries ? parsed.entries : {};
    } catch {
      return {};
    }
  }

  async save(entries: Record<string, OriginalNameCacheEntry>): Promise<void> {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ entries }));
    } catch {
      // Quota or private-mode failure falls back silently to in-memory cache.
    }
  }
}

interface InFlightEntry<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

interface ConcurrencyWaiter {
  grant: () => void;
  cancel: () => void;
}

let cacheStore: OriginalNamesCacheStore = new LocalStorageCacheStore();
let loadedMap: Map<string, OriginalNameCacheEntry> | null = null;
const inFlight = new Map<string, InFlightEntry<unknown>>();
const tier3FailedAt = new Map<string, number>();
let tier3Resolver: Tier3Resolver | null = null;
let tier3ContextProvider: Tier3ContextProvider | null = null;
let activeExternal = 0;
const externalQueue: ConcurrencyWaiter[] = [];

function isNegativeCacheFresh(checkedAt: number | undefined): boolean {
  return typeof checkedAt === 'number' && Number.isFinite(checkedAt) && Date.now() - checkedAt < NEGATIVE_CACHE_TTL_MS;
}

async function withExternalSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T | null> {
  if (signal?.aborted) return null;
  if (activeExternal >= MAX_EXTERNAL_CONCURRENCY) {
    const acquired = await new Promise<boolean>((resolve) => {
      const onAbort = () => {
        const idx = externalQueue.indexOf(waiter);
        if (idx >= 0) externalQueue.splice(idx, 1);
        resolve(false);
      };
      const waiter: ConcurrencyWaiter = {
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(true);
        },
        cancel: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(false);
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      externalQueue.push(waiter);
    });
    if (!acquired) return null;
    if (signal?.aborted) {
      // Slot was transferred to us; release or hand off immediately.
      const next = externalQueue.shift();
      if (next) next.grant();
      else activeExternal = Math.max(0, activeExternal - 1);
      return null;
    }
  } else {
    activeExternal++;
  }
  try {
    return await fn();
  } finally {
    const next = externalQueue.shift();
    if (next) {
      next.grant();
    } else {
      activeExternal = Math.max(0, activeExternal - 1);
    }
  }
}

async function getEntries(): Promise<Map<string, OriginalNameCacheEntry>> {
  if (loadedMap) return loadedMap;
  const raw = await cacheStore.load().catch(() => ({}));
  loadedMap = new Map(Object.entries(raw));
  return loadedMap;
}

async function readEntry(key: string): Promise<OriginalNameCacheEntry | undefined> {
  return (await getEntries()).get(key);
}

async function updateEntry(
  key: string,
  change: (prev: OriginalNameCacheEntry) => OriginalNameCacheEntry,
): Promise<void> {
  const map = await getEntries();
  const prev = map.get(key) ?? {};
  map.delete(key);
  map.set(key, change(prev));
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  await cacheStore.save(Object.fromEntries(map)).catch(() => {});
}

/**
 * Deduplicates concurrent lookups by key while isolating per-caller AbortSignals:
 * one caller aborting resolves only that caller with `null`, and the shared
 * underlying request is aborted only if every active waiter aborts.
 */
function once<T>(
  key: string,
  signal: AbortSignal | undefined,
  fn: (sharedSignal: AbortSignal) => Promise<T | null>,
): Promise<T | null> {
  if (signal?.aborted) return Promise.resolve(null);

  let entry = inFlight.get(key) as InFlightEntry<T | null> | undefined;
  if (!entry) {
    const controller = new AbortController();
    const created: InFlightEntry<T | null> = {
      promise: Promise.resolve(null),
      controller,
      waiters: 0,
    };
    created.promise = fn(controller.signal)
      .catch(() => null)
      .finally(() => {
        if (inFlight.get(key) === created) inFlight.delete(key);
      });
    inFlight.set(key, created as InFlightEntry<unknown>);
    entry = created;
  }

  const current = entry;
  current.waiters++;

  return new Promise<T | null>((resolve) => {
    let settled = false;
    const releaseWaiter = (didAbort: boolean) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      current.waiters = Math.max(0, current.waiters - 1);
      if (didAbort && current.waiters === 0) {
        // GRIFFIN: evict in-flight entry immediately so a subsequent retry never joins an aborted promise (B6).
        if (inFlight.get(key) === current) inFlight.delete(key);
        if (!current.controller.signal.aborted) {
          current.controller.abort();
        }
      }
    };

    const onAbort = () => {
      releaseWaiter(true);
      resolve(null);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    void current.promise.then((value) => {
      if (settled) return;
      releaseWaiter(false);
      resolve(signal?.aborted ? null : value);
    });
  });
}

// ── Default Transport (Innertube + iTunes US) ──────────────────────────────────

type RawObj = Record<string, unknown>;

function collectObjects(root: unknown, key: string, out: RawObj[] = []): RawObj[] {
  if (Array.isArray(root)) {
    for (const item of root) collectObjects(item, key, out);
  } else if (root && typeof root === 'object') {
    for (const [k, v] of Object.entries(root as RawObj)) {
      if (k === key && v && typeof v === 'object' && !Array.isArray(v)) out.push(v as RawObj);
      collectObjects(v, key, out);
    }
  }
  return out;
}

function runsText(node: unknown): string {
  const n = node as { runs?: { text?: string }[]; simpleText?: string } | undefined;
  return n?.runs?.map((r) => r.text ?? '').join('') ?? n?.simpleText ?? '';
}

function extractPanelArtist(row: RawObj): string {
  const bylineRuns = ((row.longBylineText as RawObj | undefined)?.runs as RawObj[] | undefined) ?? [];
  const sepIdx = bylineRuns.findIndex((r) => String(r.text ?? '').includes('•'));
  const before = sepIdx >= 0 ? bylineRuns.slice(0, sepIdx) : bylineRuns.slice(0, 1);
  const joined = before.map((r) => String(r.text ?? '')).join('').trim();
  return joined || runsText(row.shortBylineText).trim();
}

export function parseWatchQueueEnglishName(root: unknown, videoId: string): OriginalName | null {
  const renderers = collectObjects(root, 'playlistPanelVideoRenderer');
  const match = renderers.find((r) => r.videoId === videoId);
  if (!match) return null;
  const title = runsText(match.title).trim();
  const artist = extractPanelArtist(match);
  return title ? { title, artist } : null;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timer]) : timer;
}

function abortOrTimeoutError(reason?: unknown): DOMException {
  if (reason instanceof DOMException && (reason.name === 'AbortError' || reason.name === 'TimeoutError')) {
    return reason;
  }
  if (reason instanceof Error && (reason.name === 'AbortError' || reason.name === 'TimeoutError')) {
    return new DOMException(reason.message || 'Aborted', reason.name);
  }
  return new DOMException('Aborted', 'AbortError');
}

const defaultTransport: OriginalNamesTransport = {
  currentLanguage(): string {
    return typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en';
  },

  async fetchYouTubeEnglish(videoId: string, signal?: AbortSignal): Promise<OriginalName | null> {
    if (signal?.aborted) throw abortOrTimeoutError(signal.reason);
    const yt = await getInnertube();
    const { Constants } = await import('youtubei.js/web');
    const combined = combineSignal(signal, 5_000);
    if (combined.aborted) throw abortOrTimeoutError(combined.reason);
    const session = yt.session;
    const context = {
      ...session.context,
      client: {
        ...session.context.client,
        // The session's own version is plain YouTube's (2.x), which YouTube Music answers with 404.
        clientName: Constants.CLIENTS.YTMUSIC.NAME,
        clientVersion: Constants.CLIENTS.YTMUSIC.VERSION,
        hl: 'en',
        gl: 'US',
      },
    };
    const response = await fetch(
      `https://music.youtube.com/youtubei/v1/next?alt=json&prettyPrint=false&key=${encodeURIComponent(session.api_key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ context, videoId, isAudioOnly: true }),
        credentials: 'omit',
        signal: combined,
      },
    );
    if (!response.ok) throw new Error(`YouTube Music hl=en HTTP ${response.status}`);
    return parseWatchQueueEnglishName(await response.json(), videoId);
  },

  async searchYouTubeMusic(query: string, signal?: AbortSignal): Promise<YouTubeSearchCandidate[]> {
    // GRIFFIN (B6): propagate abort & 8s timeout as distinct non-cacheable errors instead of empty arrays.
    if (signal?.aborted) throw abortOrTimeoutError(signal.reason);
    const { searchSongs } = await import('@/data/music/api');
    const combined = combineSignal(signal, 8_000);
    const tracks = await searchSongs(query, combined);
    if (combined.aborted) throw abortOrTimeoutError(combined.reason);
    return tracks.map((t) => ({
      videoId: t.videoId,
      title: t.title,
      artist: t.artists.map((a) => a.name).join(', '),
      durationSec: t.durationSec,
    }));
  },

  async searchAppleMusic(query: string, signal?: AbortSignal): Promise<AppleCandidate[]> {
    if (signal?.aborted) throw abortOrTimeoutError(signal.reason);
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&country=US&entity=song&limit=5`;
    const combined = combineSignal(signal, 6_000);
    const body = await lyricsGet(url, { signal: combined });
    if (combined.aborted) throw abortOrTimeoutError(combined.reason);
    if (!body) throw new Error('Apple Music US lookup unavailable');
    const parsed = JSON.parse(body) as { results?: RawObj[] } | null;
    const results = Array.isArray(parsed?.results) ? parsed.results : [];
    return results.map((row) => ({
      title: typeof row.trackName === 'string' ? row.trackName : '',
      artist: typeof row.artistName === 'string' ? row.artistName : '',
      durationSec:
        typeof row.trackTimeMillis === 'number' && Number.isFinite(row.trackTimeMillis) && row.trackTimeMillis > 0
          ? Math.round(row.trackTimeMillis / 1000)
          : null,
    }));
  },
};

let activeTransport: OriginalNamesTransport = defaultTransport;

// ── Public Lookup API ──────────────────────────────────────────────────────────

/** Tier 1: YouTube Music `hl=en` lookup by videoId. Free and cached per video + source metadata. */
export async function fromYouTubeMusicInEnglish(
  videoId: string,
  title: string,
  artist: string,
  signal?: AbortSignal,
): Promise<OriginalName | null> {
  return (await askInEnglish(videoId, title, artist, signal))?.name ?? null;
}

/** [fromYouTubeMusicInEnglish]'s answer, a null name being one; null when the lookup failed or was cancelled. */
async function askInEnglish(
  videoId: string,
  title: string,
  artist: string,
  signal?: AbortSignal,
): Promise<{ name: OriginalName | null } | null> {
  if (!VIDEO_ID_RE.test(videoId)) return { name: null };
  const key = `v\0${videoId}\0${cacheKey(title, artist)}`;
  return once(key, signal, async (sharedSignal) => {
    const kept = await readEntry(key);
    if (kept?.youtubeTitle) {
      return { name: { title: kept.youtubeTitle, artist: kept.youtubeArtist ?? '' } };
    }
    if (kept?.youtubeChecked && isNegativeCacheFresh(kept.youtubeCheckedAt)) {
      return { name: null };
    }
    let song: OriginalName | null;
    try {
      song = await withExternalSlot(sharedSignal, () => activeTransport.fetchYouTubeEnglish(videoId, sharedSignal));
    } catch {
      return null;
    }
    if (sharedSignal.aborted) return null;
    const found = song ? englishName(song.title, song.artist, title, artist) : null;
    await updateEntry(key, (prev) => ({
      ...prev,
      youtubeChecked: true,
      youtubeCheckedAt: Date.now(),
      youtubeTitle: found?.title ?? null,
      youtubeArtist: found?.artist ?? null,
    }));
    return { name: found };
  });
}

/**
 * The name to look an animated cover up by once [title] and [artist] found none: the same
 * video's own name in English, so never another recording's. Only for names not all in Latin
 * letters, and never another take. This asks no AI, and no search either: for a cover version
 * those can name the original, whose clip would be the wrong one. Throws when the lookup
 * failed or was cancelled, which doesn't settle that there is no name.
 */
export async function nameForArtwork(
  videoId: string,
  title: string,
  artist: string,
  signal?: AbortSignal,
): Promise<OriginalName | null> {
  if (!beyondLatin(title) && !beyondLatin(artist)) return null;
  const answer = await askInEnglish(videoId, title, artist, signal);
  signal?.throwIfAborted();
  if (!answer) throw new Error("YouTube Music did not answer for the song's English name");
  const { name } = answer;
  return name && sameSet(takes(name.title, name.artist), takes(title, artist)) ? name : null;
}

interface ResolvedOriginalCandidate {
  name: OriginalName;
  verifiedByVideoId: boolean;
  verifiedAlias: boolean;
}

async function resolveAppleMusicUsCandidate(
  title: string,
  artist: string,
  durationSec: number | null | undefined,
  signal?: AbortSignal,
  verifiedAliases?: readonly string[],
): Promise<ResolvedOriginalCandidate | null> {
  if (signal?.aborted) return null;
  const takeList = [...takes(title, artist)].sort().join(',');
  const seconds = durationSec != null && durationSec > 0 ? Math.round(durationSec) : null;
  const durationKey = seconds !== null ? String(seconds) : 'none';
  const aliasList = (verifiedAliases ?? [])
    .map((a) => normalizedCachePart(a))
    .filter(Boolean)
    .sort()
    .join(',');
  const key = `apple\0${cacheKey(title, artist)}\0${takeList}\0${durationKey}\0${aliasList}`;

  return once(key, signal, async (sharedSignal) => {
    const kept = await readEntry(key);
    if (kept?.appleTitle) {
      const candidateArtist = kept.appleArtist ?? '';
      const verifiedAlias =
        kept.appleVerifiedAlias === true || matchesArtistOrVerifiedAlias(artist, candidateArtist, verifiedAliases);
      if (!verifiedAlias) return null;
      return {
        name: { title: kept.appleTitle, artist: candidateArtist },
        verifiedByVideoId: false,
        verifiedAlias,
      };
    }
    if (kept?.appleChecked && (kept.appleHadDuration || seconds === null) && isNegativeCacheFresh(kept.appleCheckedAt)) {
      return null;
    }

    let found: OriginalName | null;
    try {
      found = await searchAppleMusicFor(title, artist, seconds, sharedSignal, verifiedAliases);
    } catch {
      return null;
    }
    if (sharedSignal.aborted) return null;
    const verifiedAlias = Boolean(found && matchesArtistOrVerifiedAlias(artist, found.artist, verifiedAliases));
    await updateEntry(key, (prev) => ({
      ...prev,
      appleChecked: true,
      appleCheckedAt: Date.now(),
      appleHadDuration: seconds !== null,
      appleTitle: found && verifiedAlias ? found.title : null,
      appleArtist: found && verifiedAlias ? found.artist : null,
      appleVerifiedAlias: verifiedAlias,
    }));
    if (!found || !verifiedAlias) return null;
    return { name: found, verifiedByVideoId: false, verifiedAlias };
  });
}

/** Tier 2: Apple Music US iTunes lookup with ±3s duration verification & artist validation. */
export async function fromAppleMusicUs(
  title: string,
  artist: string,
  durationSec: number | null | undefined,
  signal?: AbortSignal,
  verifiedAliases?: readonly string[],
): Promise<OriginalName | null> {
  const res = await resolveAppleMusicUsCandidate(title, artist, durationSec, signal, verifiedAliases);
  return res?.name ?? null;
}

async function searchAppleMusicFor(
  title: string,
  artist: string,
  durationSec: number | null,
  signal?: AbortSignal,
  verifiedAliases?: readonly string[],
): Promise<OriginalName | null> {
  const queryTitle = searchableTitle(title, artist);
  if (!queryTitle.trim()) return null;
  const queryArtist = primaryArtist(artist)
    .split(/[()[\]\s]+/)
    .filter(Boolean)
    .join(' ');
  const withArtist = await withExternalSlot(signal, () =>
    activeTransport.searchAppleMusic(`${queryTitle} ${queryArtist}`.trim(), signal),
  );
  if (!withArtist || signal?.aborted) return null;
  const direct = pickAppleMatch(withArtist, title, artist, durationSec, true, verifiedAliases);
  if (direct) return direct;
  // Title-only search needs a runtime and a Latin artist name (or verified alias) to verify against.
  if (durationSec === null || (!hasFilingLatin(normalize(artist)) && !(verifiedAliases && verifiedAliases.length > 0))) {
    return null;
  }
  const byTitle = await withExternalSlot(signal, () => activeTransport.searchAppleMusic(queryTitle, signal));
  if (!byTitle || signal?.aborted) return null;
  return pickAppleMatch(byTitle, title, artist, durationSec, false, verifiedAliases);
}

async function resolveYouTubeMusicCandidate(
  title: string,
  artist: string,
  durationMs: number,
  signal?: AbortSignal,
  videoId?: string | null,
  verifiedAliases?: readonly string[],
): Promise<ResolvedOriginalCandidate | null> {
  if (signal?.aborted) return null;
  const seconds = durationMs > 0 ? Math.trunc(durationMs / 1000) : 0;
  const takeList = [...takes(title, artist)].sort().join(',');
  const validVideoId = videoId && VIDEO_ID_RE.test(videoId) ? videoId : '';
  const aliasList = (verifiedAliases ?? [])
    .map((a) => normalizedCachePart(a))
    .filter(Boolean)
    .sort()
    .join(',');
  const key = `yt\0${cacheKey(title, artist)}\0${takeList}\0${seconds}\0${validVideoId}\0${aliasList}`;
  return once(key, signal, async (sharedSignal) => {
    const kept = await readEntry(key);
    if (kept?.youtubeTitle) {
      const candidateArtist = kept.youtubeArtist ?? '';
      const verifiedByVideoId = kept.youtubeMatchedByVideoId === true;
      const verifiedAlias = verifiedByVideoId || matchesArtistOrVerifiedAlias(artist, candidateArtist, verifiedAliases);
      if (!verifiedByVideoId && !verifiedAlias) return null;
      return {
        name: { title: kept.youtubeTitle, artist: candidateArtist },
        verifiedByVideoId,
        verifiedAlias,
      };
    }
    if (kept?.youtubeChecked && isNegativeCacheFresh(kept.youtubeCheckedAt)) {
      return null;
    }
    let found: ResolvedOriginalCandidate | null = null;
    try {
      const searched = await withExternalSlot(sharedSignal, () =>
        activeTransport.searchYouTubeMusic(`${title} ${artist}`.trim(), sharedSignal),
      );
      if (!searched || sharedSignal.aborted) return null;
      const rows = searched.slice(0, TOP_YT_ROWS);
      const wantedTakes = takes(title, artist);
      for (const song of rows) {
        if (hasHangul(song.title)) {
          if (compact(song.title) === compact(title)) {
            found = null;
            break;
          }
          continue;
        }
        const sameVideo = Boolean(validVideoId && song.videoId && song.videoId === validVideoId);
        const sameArtist = matchesArtistOrVerifiedAlias(artist, song.artist, verifiedAliases);
        if (!sameVideo && !sameArtist) continue;
        if (!sameSet(takes(song.title, song.artist), wantedTakes)) continue;
        if (!sameVideo) {
          if (!sameSet(voiceKeys(song.title, song.artist), voiceKeys(title, artist))) continue;
          if (song.durationSec == null) continue;
          if (seconds > 0 && Math.abs(song.durationSec - seconds) > YOUTUBE_SEARCH_DRIFT_SECONDS) continue;
        } else if (
          seconds > 0 &&
          song.durationSec != null &&
          Math.abs(song.durationSec - seconds) > YOUTUBE_SEARCH_DRIFT_SECONDS
        ) {
          continue;
        }
        const foundArtist =
          song.artist
            .split(ARTIST_JOINS)
            .find((part) => part.trim().length > 0)
            ?.trim() ?? song.artist.trim();
        const foundTitle = song.title.trim();
        if (!foundTitle) continue;
        const adoptedArtist = sameVideo
          ? foundArtist || artist
          : matchesArtistOrVerifiedAlias(artist, foundArtist, verifiedAliases)
            ? foundArtist
            : artist;
        if (compact(foundTitle) === compact(title) && compact(adoptedArtist) === compact(artist)) continue;
        found = {
          name: { title: foundTitle, artist: adoptedArtist },
          verifiedByVideoId: sameVideo,
          verifiedAlias: sameVideo || matchesArtistOrVerifiedAlias(artist, adoptedArtist, verifiedAliases),
        };
        break;
      }
    } catch {
      return null;
    }
    if (sharedSignal.aborted) return null;
    await updateEntry(key, (prev) => ({
      ...prev,
      youtubeChecked: true,
      youtubeCheckedAt: Date.now(),
      youtubeTitle: found?.name.title ?? null,
      youtubeArtist: found?.name.artist ?? null,
      youtubeMatchedByVideoId: found?.verifiedByVideoId ?? false,
    }));
    return found;
  });
}

/**
 * YouTube Music song search for cross-script originals.
 * Requires either an exact matching `videoId` or verified original artist/alias overlap
 * plus matching take markers and ±3s duration verification so a different artist's song is never substituted.
 */
export async function fromYouTubeMusic(
  title: string,
  artist: string,
  durationMs: number,
  signal?: AbortSignal,
  videoId?: string | null,
  verifiedAliases?: readonly string[],
): Promise<OriginalName | null> {
  const res = await resolveYouTubeMusicCandidate(title, artist, durationMs, signal, videoId, verifiedAliases);
  return res?.name ?? null;
}

/**
 * Tier 3 hook (selected AI nativeName lookup). Never called on realtime playback paths.
 * P2-05: Captures `(provider, model, settingsGeneration)` at call start and scopes `once`,
 * success/negative cache, retry-cooldown state, and resolver invocation by provider/model.
 * Existing Claude cache keys remain byte-for-byte unchanged; Gemini keys include model ID.
 */
export async function fromTier3(
  title: string,
  artist: string,
  signal?: AbortSignal,
): Promise<OriginalName | null> {
  if (!tier3Resolver || signal?.aborted) return null;
  const ctx = tier3ContextProvider ? tier3ContextProvider() : null;
  if (tier3ContextProvider && !ctx) return null;
  const takeList = [...takes(title, artist)].sort().join(',');
  // Keep existing Claude cache key unchanged; isolate Gemini per model ID.
  const key =
    ctx && ctx.provider === 'gemini'
      ? `ai\0gemini\0${ctx.model}\0${cacheKey(title, artist)}\0${takeList}`
      : `ai\0${cacheKey(title, artist)}\0${takeList}`;
  return once(key, signal, async (sharedSignal) => {
    const kept = await readEntry(key);
    if (kept?.aiTitle != null) {
      return { title: kept.aiTitle, artist: kept.aiArtist ?? '' };
    }
    if (kept?.aiChecked && (kept.aiVersion ?? 1) >= AI_VERSION && isNegativeCacheFresh(kept.aiCheckedAt)) {
      return null;
    }
    const failedAt = tier3FailedAt.get(key);
    if (failedAt !== undefined && Date.now() - failedAt < TIER3_RETRY_MS) return null;
    const answer = await withExternalSlot(sharedSignal, () =>
      tier3Resolver!(title, artist, sharedSignal, ctx ?? undefined),
    );
    if (!answer || sharedSignal.aborted) return null;
    if (answer.kind === 'found') {
      const name: OriginalName = { title: answer.title, artist: answer.artist };
      await updateEntry(key, (prev) => ({
        ...prev,
        aiChecked: true,
        aiCheckedAt: Date.now(),
        aiTitle: name.title,
        aiArtist: name.artist,
        aiVersion: AI_VERSION,
      }));
      return name;
    }
    if (answer.kind === 'not_foreign') {
      await updateEntry(key, (prev) => ({
        ...prev,
        aiChecked: true,
        aiCheckedAt: Date.now(),
        aiTitle: null,
        aiArtist: null,
        aiVersion: AI_VERSION,
      }));
      return null;
    }
    if (!answer.retryLater) tier3FailedAt.set(key, Date.now());
    return null;
  });
}

/**
 * Offers alternative-language names to [onCandidate], cheapest source first,
 * stopping at the first candidate accepted.
 *
 * `allowTier3` defaults to `false` so realtime playback never waits on slow LLM/offline hooks.
 */
export async function forCrossCatalogue({
  videoId,
  title,
  artist,
  durationSec,
  allowTier3 = false,
  signal,
  onCandidate,
}: CrossCatalogueRequest): Promise<OriginalName | null> {
  const localized = worthTrying(title, artist);
  const verifiedAliases: string[] = [];
  const addVerifiedAlias = (alias: string) => {
    const trimmed = alias.trim();
    if (!trimmed) return;
    if (!verifiedAliases.some((a) => a.toLowerCase() === trimmed.toLowerCase())) {
      verifiedAliases.push(trimmed);
    }
  };

  const stages: Array<() => Promise<ResolvedOriginalCandidate | null>> = [];

  if (videoId && englishWorthTrying(videoId, title, artist)) {
    stages.push(async () => {
      const found = await fromYouTubeMusicInEnglish(videoId, title, artist, signal);
      if (!found) return null;
      return { name: found, verifiedByVideoId: true, verifiedAlias: true };
    });
  }
  if (localized) {
    stages.push(() => resolveAppleMusicUsCandidate(title, artist, durationSec, signal, verifiedAliases));
  }
  if (localized && durationSec != null && durationSec > 0) {
    stages.push(() => resolveYouTubeMusicCandidate(title, artist, durationSec * 1000, signal, videoId, verifiedAliases));
    if (allowTier3 && tier3Resolver) {
      stages.push(async () => {
        const found = await fromTier3(title, artist, signal);
        if (!found) return null;
        return {
          name: found,
          verifiedByVideoId: false,
          verifiedAlias: matchesArtistOrVerifiedAlias(artist, found.artist, verifiedAliases),
        };
      });
    }
  }

  const wantedTakes = takes(title, artist);
  const tried = new Set<string>();
  for (const runStage of stages) {
    if (signal?.aborted) return null;
    let resolved: ResolvedOriginalCandidate | null = null;
    try {
      resolved = await runStage();
    } catch {
      resolved = null;
    }
    if (!resolved || signal?.aborted) continue;
    const { name: candidate, verifiedByVideoId } = resolved;
    const verifiedAlias = resolved.verifiedAlias || matchesArtistOrVerifiedAlias(artist, candidate.artist, verifiedAliases);
    if (!sameSet(takes(candidate.title, candidate.artist), wantedTakes)) continue;
    // GRIFFIN: block cross-artist substitution unless supported by original artist match, verified same-videoId, or verified alias (A3).
    if (!verifiedByVideoId && !verifiedAlias && !sharesArtist(artist, candidate.artist)) continue;
    if (verifiedByVideoId && candidate.artist.trim()) {
      addVerifiedAlias(candidate.artist);
    }
    const dedupe = `${candidate.title.toLowerCase().trim()}\0${candidate.artist.toLowerCase().trim()}`;
    if (tried.has(dedupe)) continue;
    tried.add(dedupe);
    if (await onCandidate(candidate, { verifiedByVideoId, verifiedAlias })) return candidate;
  }
  return null;
}

// ── Configuration & Test Hooks ─────────────────────────────────────────────────

/** Registers (or clears) the optional Tier 3 offline/non-realtime resolver and active AI context provider. */
export function registerTier3Resolver(
  resolver: Tier3Resolver | null,
  contextProvider?: Tier3ContextProvider | null,
): void {
  tier3Resolver = resolver;
  tier3ContextProvider = resolver ? (contextProvider ?? null) : null;
}

/** Replaces the transport or cache store (intended for tests or desktop bridges). */
export function configureOriginalNames(opts: {
  transport?: Partial<OriginalNamesTransport>;
  cacheStore?: OriginalNamesCacheStore;
}): void {
  if (opts.transport) activeTransport = { ...activeTransport, ...opts.transport };
  if (opts.cacheStore) {
    cacheStore = opts.cacheStore;
    loadedMap = null;
  }
}

/** Resets transport, cache, Tier 3 hook, and in-flight state back to defaults (for tests). */
export function resetOriginalNamesForTest(): void {
  activeTransport = defaultTransport;
  cacheStore = new LocalStorageCacheStore();
  loadedMap = null;
  for (const entry of inFlight.values()) entry.controller.abort();
  inFlight.clear();
  while (externalQueue.length > 0) externalQueue.shift()?.cancel();
  activeExternal = 0;
  tier3FailedAt.clear();
  tier3Resolver = null;
  tier3ContextProvider = null;
}
