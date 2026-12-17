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
}

export type Tier3ResolverResult =
  | { kind: 'found'; title: string; artist: string }
  | { kind: 'not_foreign' }
  | { kind: 'unavailable'; retryLater: boolean };

export type Tier3Resolver = (
  title: string,
  artist: string,
  signal?: AbortSignal,
) => Promise<Tier3ResolverResult>;

export interface OriginalNameCacheEntry {
  youtubeChecked?: boolean;
  youtubeTitle?: string | null;
  youtubeArtist?: string | null;
  appleChecked?: boolean;
  appleTitle?: string | null;
  appleArtist?: string | null;
  appleHadDuration?: boolean;
  aiChecked?: boolean;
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
  onCandidate: (name: OriginalName) => Promise<boolean> | boolean;
}

// ── Constants ──────────────────────────────────────────────────────────────────

const STORAGE_KEY = 'griffin:original-names:v1';
const MAX_ENTRIES = 500;
const AI_VERSION = 2;
const TIER3_RETRY_MS = 24 * 60 * 60 * 1000;

/** Duration tolerance for Apple Music US verification with shared artist (±3s). */
export const APPLE_DRIFT_SECONDS = 3;
/** Tighter bar when a romanised artist shares no letters with the original credit (±2s). */
export const APPLE_TOP_ROW_DRIFT_SECONDS = 2;
/** Duration tolerance for YouTube Music cross-script original search (±15s). */
export const YOUTUBE_SEARCH_DRIFT_SECONDS = 15;
/** Max duration drift when retrying an external catalogue with a fallback name (±3s). */
export const FALLBACK_LENGTH_SEC = 3;

const TOP_YT_ROWS = 2;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const HANGUL_RE = /\p{Script=Hangul}/u;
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

/** The title's take markers, Korean spellings normalized to English. */
export function takes(title: string, artist: string): Set<string> {
  const out = new Set<string>();
  for (const v of parseTitle(title, artist).versions) {
    out.add(KOREAN_TAKES[v] ?? v);
  }
  return out;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((v) => b.has(v));
}

function cacheKey(title: string, artist: string): string {
  return `${compact(title)}\0${compact(artist)}`;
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
  const tidyArtist =
    foundArtist
      .split(ARTIST_JOINS)
      .find((part) => part.trim().length > 0)
      ?.trim() ?? foundArtist.trim();
  if (!tidyTitle) return null;
  if (compact(tidyTitle) === compact(title) && compact(tidyArtist) === compact(artist)) return null;
  return { title: tidyTitle, artist: tidyArtist || artist };
}

/**
 * Picks the Apple Music US candidate that represents this exact recording:
 * same take markers, ±3s duration verification (or ±2s for romanised top row),
 * and artist validation.
 */
export function pickAppleMatch(
  candidates: readonly AppleCandidate[],
  title: string,
  artist: string,
  durationSec: number | null | undefined,
  queriedWithArtist: boolean,
): OriginalName | null {
  const wanted = takes(title, artist);
  const wantedHangul = [...title].filter((ch) => hasHangul(ch)).join('');
  const localizedTitle = hasHangul(title) || hasCjk(title);

  const sameSong = candidates.filter((candidate) => {
    const hangul = [...candidate.title].filter((ch) => hasHangul(ch)).join('');
    if (!candidate.title.trim() || !candidate.artist.trim()) return false;
    if (!sameSet(takes(candidate.title, candidate.artist), wanted)) return false;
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
      if (!sharesArtist(artist, row.artist) || row.durationSec == null) continue;
      const drift = Math.abs(row.durationSec - durationSec);
      if (drift <= APPLE_DRIFT_SECONDS && drift < bestDrift) {
        bestDrift = drift;
        picked = row;
      }
    }
    if (!picked && queriedWithArtist && worthTrying(title, artist)) {
      // A romanised artist shares no letters: only the top row of this take within ±2s.
      const top = candidates.find((c) => sameSet(takes(c.title, c.artist), wanted));
      if (
        top &&
        sameSong.includes(top) &&
        top.durationSec != null &&
        Math.abs(top.durationSec - durationSec) <= APPLE_TOP_ROW_DRIFT_SECONDS
      ) {
        picked = top;
      }
    }
  } else if (queriedWithArtist) {
    const latin = sameSong.filter((row) => {
      const cleaned = englishName(row.title, row.artist, title, artist);
      return cleaned !== null && !hasHangul(cleaned.title);
    });
    picked =
      latin.find((row) => sharesArtist(artist, row.artist)) ??
      (localizedTitle && candidates[0] && latin.includes(candidates[0]) ? candidates[0] : null);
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

let cacheStore: OriginalNamesCacheStore = new LocalStorageCacheStore();
let loadedMap: Map<string, OriginalNameCacheEntry> | null = null;
const inFlight = new Map<string, Promise<unknown>>();
const tier3FailedAt = new Map<string, number>();
let tier3Resolver: Tier3Resolver | null = null;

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

function once<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = fn().finally(() => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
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

const defaultTransport: OriginalNamesTransport = {
  currentLanguage(): string {
    return typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en';
  },

  async fetchYouTubeEnglish(videoId: string, signal?: AbortSignal): Promise<OriginalName | null> {
    const yt = await getInnertube();
    const session = yt.session;
    const context = {
      ...session.context,
      client: {
        ...session.context.client,
        clientName: 'WEB_REMIX',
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
        signal: combineSignal(signal, 5_000),
      },
    );
    if (!response.ok) throw new Error(`YouTube Music hl=en HTTP ${response.status}`);
    return parseWatchQueueEnglishName(await response.json(), videoId);
  },

  async searchYouTubeMusic(query: string, signal?: AbortSignal): Promise<YouTubeSearchCandidate[]> {
    if (signal?.aborted) return [];
    const { searchSongs } = await import('@/data/music/api');
    const tracks = await searchSongs(query);
    return tracks.map((t) => ({
      title: t.title,
      artist: t.artists.map((a) => a.name).join(', '),
      durationSec: t.durationSec,
    }));
  },

  async searchAppleMusic(query: string, signal?: AbortSignal): Promise<AppleCandidate[]> {
    if (signal?.aborted) return [];
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&country=US&entity=song&limit=5`;
    const body = await lyricsGet(url);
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

/** Tier 1: YouTube Music `hl=en` lookup by videoId. Free and cached per video. */
export async function fromYouTubeMusicInEnglish(
  videoId: string,
  title: string,
  artist: string,
  signal?: AbortSignal,
): Promise<OriginalName | null> {
  if (!VIDEO_ID_RE.test(videoId) || signal?.aborted) return null;
  const key = `v\0${videoId}`;
  return once(key, async () => {
    const kept = await readEntry(key);
    if (kept?.youtubeChecked) {
      return kept.youtubeTitle ? { title: kept.youtubeTitle, artist: kept.youtubeArtist ?? '' } : null;
    }
    let song: OriginalName | null;
    try {
      song = await activeTransport.fetchYouTubeEnglish(videoId, signal);
    } catch {
      return null;
    }
    if (signal?.aborted) return null;
    const found = song ? englishName(song.title, song.artist, title, artist) : null;
    await updateEntry(key, (prev) => ({
      ...prev,
      youtubeChecked: true,
      youtubeTitle: found?.title ?? null,
      youtubeArtist: found?.artist ?? null,
    }));
    return found;
  });
}

/** Tier 2: Apple Music US iTunes lookup with ±3s duration verification & artist validation. */
export async function fromAppleMusicUs(
  title: string,
  artist: string,
  durationSec: number | null | undefined,
  signal?: AbortSignal,
): Promise<OriginalName | null> {
  if (signal?.aborted) return null;
  const takeList = [...takes(title, artist)].sort().join(',');
  const key = `apple\0${cacheKey(title, artist)}\0${takeList}`;
  const seconds = durationSec != null && durationSec > 0 ? Math.round(durationSec) : null;

  return once(key, async () => {
    const kept = await readEntry(key);
    if (kept?.appleTitle) return { title: kept.appleTitle, artist: kept.appleArtist ?? '' };
    if (kept?.appleChecked && (kept.appleHadDuration || seconds === null)) return null;

    let found: OriginalName | null;
    try {
      found = await searchAppleMusicFor(title, artist, seconds, signal);
    } catch {
      return null;
    }
    if (signal?.aborted) return null;
    await updateEntry(key, (prev) => ({
      ...prev,
      appleChecked: true,
      appleHadDuration: seconds !== null,
      appleTitle: found?.title ?? null,
      appleArtist: found?.artist ?? null,
    }));
    return found;
  });
}

async function searchAppleMusicFor(
  title: string,
  artist: string,
  durationSec: number | null,
  signal?: AbortSignal,
): Promise<OriginalName | null> {
  const queryTitle = searchableTitle(title, artist);
  if (!queryTitle.trim()) return null;
  const queryArtist = primaryArtist(artist)
    .split(/[()[\]\s]+/)
    .filter(Boolean)
    .join(' ');
  const withArtist = await activeTransport.searchAppleMusic(`${queryTitle} ${queryArtist}`.trim(), signal);
  const direct = pickAppleMatch(withArtist, title, artist, durationSec, true);
  if (direct) return direct;
  // Title-only search needs a runtime and a Latin artist name to verify against.
  if (durationSec === null || !hasFilingLatin(normalize(artist))) return null;
  const byTitle = await activeTransport.searchAppleMusic(queryTitle, signal);
  return pickAppleMatch(byTitle, title, artist, durationSec, false);
}

/** YouTube Music song search for cross-script covers (e.g., Hangul cover -> JP original). */
export async function fromYouTubeMusic(
  title: string,
  artist: string,
  durationMs: number,
  signal?: AbortSignal,
): Promise<OriginalName | null> {
  if (signal?.aborted) return null;
  const key = cacheKey(title, artist);
  return once(`yt\0${key}`, async () => {
    const kept = await readEntry(key);
    if (kept?.youtubeChecked) {
      return kept.youtubeTitle ? { title: kept.youtubeTitle, artist: kept.youtubeArtist ?? '' } : null;
    }
    let found: OriginalName | null;
    try {
      const rows = (await activeTransport.searchYouTubeMusic(`${title} ${artist}`.trim(), signal)).slice(0, TOP_YT_ROWS);
      const seconds = Math.trunc(durationMs / 1000);
      found = null;
      for (const song of rows) {
        if (hasHangul(song.title)) {
          if (compact(song.title) === compact(title)) {
            found = null;
            break;
          }
          continue;
        }
        if (song.durationSec == null) continue;
        if (seconds > 0 && Math.abs(song.durationSec - seconds) > YOUTUBE_SEARCH_DRIFT_SECONDS) continue;
        const foundArtist = primaryArtist(song.artist) || song.artist.trim();
        const foundTitle = song.title.trim();
        if (!foundTitle) continue;
        found = { title: foundTitle, artist: foundArtist || artist };
        break;
      }
    } catch {
      return null;
    }
    if (signal?.aborted) return null;
    await updateEntry(key, (prev) => ({
      ...prev,
      youtubeChecked: true,
      youtubeTitle: found?.title ?? null,
      youtubeArtist: found?.artist ?? null,
    }));
    return found;
  });
}

/** Tier 3 hook (ready for Phase 4 Claude lookup). Never called on realtime playback paths. */
export async function fromTier3(
  title: string,
  artist: string,
  signal?: AbortSignal,
): Promise<OriginalName | null> {
  if (!tier3Resolver || signal?.aborted) return null;
  const key = cacheKey(title, artist);
  return once(`ai\0${key}`, async () => {
    const kept = await readEntry(key);
    if (kept?.aiChecked && (kept.aiTitle != null || (kept.aiVersion ?? 1) >= AI_VERSION)) {
      return kept.aiTitle ? { title: kept.aiTitle, artist: kept.aiArtist ?? '' } : null;
    }
    const failedAt = tier3FailedAt.get(key);
    if (failedAt !== undefined && Date.now() - failedAt < TIER3_RETRY_MS) return null;
    const answer = await tier3Resolver!(title, artist, signal);
    if (signal?.aborted) return null;
    if (answer.kind === 'found') {
      const name: OriginalName = { title: answer.title, artist: answer.artist };
      await updateEntry(key, (prev) => ({
        ...prev,
        aiChecked: true,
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
  const stages: (() => Promise<OriginalName | null>)[] = [];

  if (videoId && englishWorthTrying(videoId, title, artist)) {
    stages.push(() => fromYouTubeMusicInEnglish(videoId, title, artist, signal));
  }
  if (localized) {
    stages.push(() => fromAppleMusicUs(title, artist, durationSec, signal));
  }
  if (localized && durationSec != null && durationSec > 0) {
    stages.push(() => fromYouTubeMusic(title, artist, durationSec * 1000, signal));
    if (allowTier3 && tier3Resolver) {
      stages.push(() => fromTier3(title, artist, signal));
    }
  }

  const wantedTakes = takes(title, artist);
  const tried = new Set<string>();
  for (const stage of stages) {
    if (signal?.aborted) return null;
    let candidate: OriginalName | null = null;
    try {
      candidate = await stage();
    } catch {
      candidate = null;
    }
    if (!candidate || signal?.aborted) continue;
    if (!sameSet(takes(candidate.title, candidate.artist), wantedTakes)) continue;
    const dedupe = `${candidate.title.toLowerCase().trim()}\0${candidate.artist.toLowerCase().trim()}`;
    if (tried.has(dedupe)) continue;
    tried.add(dedupe);
    if (await onCandidate(candidate)) return candidate;
  }
  return null;
}

// ── Configuration & Test Hooks ─────────────────────────────────────────────────

/** Registers (or clears) the optional Tier 3 offline/non-realtime resolver (Phase 4 Claude hook). */
export function registerTier3Resolver(resolver: Tier3Resolver | null): void {
  tier3Resolver = resolver;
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
  inFlight.clear();
  tier3FailedAt.clear();
  tier3Resolver = null;
}
