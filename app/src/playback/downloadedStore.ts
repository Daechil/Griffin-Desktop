import { create } from 'zustand';
import type { Track } from '@/data/music/types';
import { desktop } from '@/desktop';
import { t } from '@/i18n';
import { toast } from '@/state/toast';

const DOWNLOADED_KEY = 'bitchord:downloaded-tracks';
const DOWNLOADED_META_KEY = 'bitchord:downloaded-meta';

export interface DownloadedTrackMeta {
  track: Track;
  ext: string;
  sizeBytes: number;
  downloadedAt: number;
  lyricsExt?: 'ttml' | 'lrc' | null;
  animatedArtExt?: string | null;
}

export interface CollectionDownload {
  albumId: string;
  title: string;
  total: number;
  completed: number;
  failed: number;
  trackIds: string[];
}

export interface ResolvedLocalDownload {
  videoId: string;
  path: string;
  url: string;
  ext: string;
  meta: DownloadedTrackMeta | null;
}

/** Tracks being saved, completed paths, rich metadata, failure reasons, and active album batches. */
export interface DownloadsState {
  active: Record<string, number>;
  activeMeta: Record<string, Track>;
  downloaded: Record<string, string>;
  meta: Record<string, DownloadedTrackMeta>;
  failed: Record<string, string>;
  collections: Record<string, CollectionDownload>;
}

function loadDownloaded(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(DOWNLOADED_KEY) ?? '{}') as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** GRIFFIN: every save writes the whole list, so changes close together share one. */
const SAVE_DELAY_MS = 500;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let saveFailed = false;

/** Writes the list out shortly; the store itself already has the change. */
export function saveDownloads(): void {
  saveTimer ??= setTimeout(flushDownloads, SAVE_DELAY_MS);
}

/** Writes a waiting change now: at the end of a batch, and as the window closes. A failure is said once. */
export function flushDownloads(): void {
  if (saveTimer === null) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  const { downloaded, meta } = useDownloads.getState();
  try {
    localStorage.setItem(DOWNLOADED_KEY, JSON.stringify(downloaded));
    localStorage.setItem(DOWNLOADED_META_KEY, JSON.stringify(meta));
    saveFailed = false;
  } catch {
    if (!saveFailed) toast(t('downloads.saveFailed'), undefined, 6000);
    saveFailed = true;
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushDownloads);
  window.addEventListener('pagehide', flushDownloads);
  // Closed to the tray, the window is only hidden.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushDownloads();
  });
}

function loadDownloadedMeta(): Record<string, DownloadedTrackMeta> {
  try {
    const parsed = JSON.parse(localStorage.getItem(DOWNLOADED_META_KEY) ?? '{}') as Record<string, unknown>;
    const out: Record<string, DownloadedTrackMeta> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v === 'object' && 'track' in v) {
        out[k] = v as DownloadedTrackMeta;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * GRIFFIN: the songs of a list a batch would really save: each playable one once, without
 * those already saved or being saved. The menus count with it and the batch starts from it.
 */
export function songsToDownload(
  tracks: readonly Track[],
  { downloaded, active }: Pick<DownloadsState, 'downloaded' | 'active'> = useDownloads.getState(),
): Track[] {
  const seen = new Set<string>();
  return tracks.filter(({ videoId, unavailable }) => {
    if (unavailable || !videoId || seen.has(videoId)) return false;
    seen.add(videoId);
    return !(videoId in downloaded) && !(videoId in active);
  });
}

export const useDownloads = create<DownloadsState>()(() => ({
  active: {},
  activeMeta: {},
  downloaded: loadDownloaded(),
  meta: loadDownloadedMeta(),
  failed: {},
  collections: {},
}));

export function setDownloadedEntry(videoId: string, path: string | null, entryMeta?: DownloadedTrackMeta): void {
  useDownloads.setState((s) => {
    const downloaded = { ...s.downloaded };
    const meta = { ...s.meta };
    if (path === null) {
      delete downloaded[videoId];
      delete meta[videoId];
    } else {
      downloaded[videoId] = path;
      if (entryMeta) meta[videoId] = entryMeta;
    }
    return { downloaded, meta };
  });
  saveDownloads();
}

/** GRIFFIN: fills in a local track's duration once playback loads its audio metadata. */
export function updateDownloadedDuration(videoId: string, durationSec: number): void {
  const rounded = Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec) : 0;
  const entry = rounded ? useDownloads.getState().meta[videoId] : undefined;
  if (!entry || (entry.track.durationSec ?? 0) > 0) return;
  useDownloads.setState((s) => ({
    meta: s.meta[videoId] ? { ...s.meta, [videoId]: { ...s.meta[videoId], track: { ...s.meta[videoId].track, durationSec: rounded } } } : s.meta,
  }));
  saveDownloads();
}

/** Custom scheme URL served directly from `Music/BitChord/songs` by the desktop main process. */
export function localDownloadUrlForPath(savedPath: string): string {
  const fileName = savedPath.split(/[/\\]/).pop() ?? savedPath;
  return `bitchord-local://track/${encodeURIComponent(fileName)}`;
}

/** Fast synchronous check for whether [videoId] has a local downloaded copy on desktop. */
export function hasLocalDownload(videoId: string): boolean {
  return Boolean(desktop?.downloads && videoId in useDownloads.getState().downloaded);
}

/**
 * Resolves a verified local downloaded file URL for offline/local-first playback.
 * Clears stale entries if the user removed the file outside the app.
 */
export async function resolveLocalDownload(videoId: string): Promise<ResolvedLocalDownload | null> {
  if (!desktop?.downloads) return null;
  const savedPath = useDownloads.getState().downloaded[videoId];
  if (!savedPath) return null;
  if (desktop.downloads.exists) {
    const stillThere = await desktop.downloads.exists(savedPath).catch(() => true);
    if (!stillThere) {
      setDownloadedEntry(videoId, null);
      return null;
    }
  }
  const meta = useDownloads.getState().meta[videoId] ?? null;
  const extFromPath = savedPath.split('.').pop()?.toLowerCase() ?? 'm4a';
  return {
    videoId,
    path: savedPath,
    url: localDownloadUrlForPath(savedPath),
    ext: meta?.ext || extFromPath,
    meta,
  };
}
