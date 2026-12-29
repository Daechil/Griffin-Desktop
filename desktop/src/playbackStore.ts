// GRIFFIN: upstream BitChord-PC 4533ab34 (guard playback config flushes and fall back to userData/config)
import { readConfigJson, writeConfigJson } from './appPaths';

const PLAYBACK_FILE = 'playback.json';

interface SavedCredits {
  title: string;
  artists: { name: string; id: string | null }[];
  album: { name: string; id: string | null } | null;
}

export interface SavedPlaybackTrack extends SavedCredits {
  videoId: string;
  /** GRIFFIN: the catalogue song a Music Only row is matched to sources as (Track.matchAs in the app). */
  matchAs?: SavedCredits;
  durationSec: number | null;
  explicit: boolean;
  thumbnail: string | null;
  index: number | null;
  plays: string | null;
  /** GRIFFIN: a music video, drawn 16:9 (Track.video in the app). */
  video?: boolean;
}

export interface SavedPlaybackSource {
  title: string;
  type: string;
  id?: string;
}

export interface SavedPlayback {
  /** Signed-in channel id (e.g. "0:own"), 'anonymous', or null. */
  accountId: string | null;
  track: SavedPlaybackTrack;
  /** Equivalent video ids for the same song (e.g. original MV id when music-only resolved to audio). */
  aliasVideoIds?: string[];
  /** Video ids played locally earlier in the session in case YouTube history catches up late. */
  recentVideoIds?: string[];
  /** Playback position in seconds before close. */
  positionSec: number;
  /** Track duration in seconds, if known. */
  durationSec: number;
  source: SavedPlaybackSource | null;
  /** Most recent track observed at the top of YouTube history when this snapshot was saved. */
  lastYtVideoId?: string | null;
  savedAt: number;
}

let cache: SavedPlayback | null = null;
let loaded = false;
let dirty = false;
let writing: ReturnType<typeof setTimeout> | undefined;

/** GRIFFIN: a name or id from the file; null when it is missing or blank. */
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim()) || null;
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.flatMap((v) => text(v) ?? []) : []);

function creditsOf(t: Partial<SavedCredits>): SavedCredits {
  const album = text(t.album?.name);
  return {
    title: text(t.title) ?? '',
    artists: Array.isArray(t.artists)
      ? t.artists.flatMap((a) => {
          const name = text(a?.name);
          return name ? { name, id: text(a.id) } : [];
        })
      : [],
    album: album ? { name: album, id: text(t.album?.id) } : null,
  };
}

function normalize(raw: unknown): SavedPlayback | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<SavedPlayback>;
  const t = obj.track as Partial<SavedPlaybackTrack> | undefined;
  if (!t || typeof t !== 'object' || typeof t.videoId !== 'string' || !t.videoId) return null;
  const matchAs = t.matchAs && typeof t.matchAs === 'object' ? creditsOf(t.matchAs) : null;
  const pos = Number(obj.positionSec);
  const dur = Number(obj.durationSec);
  const aliasVideoIds = texts(obj.aliasVideoIds);
  const recentVideoIds = texts(obj.recentVideoIds);
  return {
    accountId: typeof obj.accountId === 'string' ? obj.accountId : null,
    track: {
      videoId: t.videoId,
      ...creditsOf(t),
      ...(matchAs?.title && matchAs.artists.length > 0 && { matchAs }),
      durationSec: typeof t.durationSec === 'number' && Number.isFinite(t.durationSec) && t.durationSec > 0 ? t.durationSec : null,
      explicit: Boolean(t.explicit),
      thumbnail: typeof t.thumbnail === 'string' ? t.thumbnail : null,
      index: typeof t.index === 'number' && Number.isFinite(t.index) ? t.index : null,
      plays: typeof t.plays === 'string' ? t.plays : null,
      ...(t.video === true && { video: true }),
    },
    ...(aliasVideoIds.length > 0 && { aliasVideoIds }),
    ...(recentVideoIds.length > 0 && { recentVideoIds }),
    positionSec: Number.isFinite(pos) && pos >= 0 ? pos : 0,
    durationSec: Number.isFinite(dur) && dur >= 0 ? dur : 0,
    source:
      obj.source && typeof obj.source === 'object' && typeof obj.source.title === 'string' && typeof obj.source.type === 'string'
        ? {
            title: obj.source.title,
            type: obj.source.type,
            ...(typeof obj.source.id === 'string' && { id: obj.source.id }),
          }
        : null,
    lastYtVideoId: typeof obj.lastYtVideoId === 'string' && obj.lastYtVideoId ? obj.lastYtVideoId : null,
    savedAt: Number(obj.savedAt) || Date.now(),
  };
}

function load(): void {
  if (loaded) return;
  loaded = true;
  cache = normalize(readConfigJson(PLAYBACK_FILE));
}

/** Returns the last saved playback state from config/playback.json, or null if none exists. */
export function playbackGet(): SavedPlayback | null {
  load();
  return cache ? structuredClone(cache) : null;
}

/** Updates the saved playback state and schedules a debounced write to config/playback.json. */
export function playbackSet(raw: unknown): SavedPlayback | null {
  load();
  const next = normalize(raw);
  if (!next) return cache ? structuredClone(cache) : null;
  cache = next;
  dirty = true;
  scheduleFlush();
  return structuredClone(cache);
}

/** Updates and immediately writes config/playback.json (for window close / unload). */
export function playbackSaveNow(raw: unknown): void {
  load();
  const next = normalize(raw);
  if (!next) return;
  cache = next;
  dirty = true;
  playbackFlush();
}

/** Writes immediately if there are pending changes, for quitting. */
export function playbackFlush(): void {
  if (writing) {
    clearTimeout(writing);
    writing = undefined;
  }
  if (!dirty || !cache) return;
  if (writeConfigJson(PLAYBACK_FILE, cache)) {
    dirty = false;
  }
}

function scheduleFlush(): void {
  if (writing) clearTimeout(writing);
  writing = setTimeout(() => {
    writing = undefined;
    playbackFlush();
  }, 250);
}
