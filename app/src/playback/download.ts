import { create } from 'zustand';
import { proxied } from '@/addons/media';
import { addonStreamFor, isAddonKey, streamForKey, type ResolvedAddonStream } from '@/addons/resolve';
import { isLossless } from '@/addons/format';
import { lookupCredits } from '@/data/music/credits';
import { noteSessionSourceFailed } from '@/griffin/lossless/losslessResolve';
import { fetchTrackLinks } from '@/data/music/api';
import type { Track } from '@/data/music/types';
import { desktop } from '@/desktop';
import { queryClient } from '@/lib/queryClient';
import { writeLrc } from '@/lyrics/lrc';
import { lookupLyrics, type LyricsResult } from '@/lyrics/repository';
import { useLyricsUi } from '@/lyrics/useLyrics';
import { fetchTrackAudio } from '@/playback/automix/fetchAudio';
import { fetchManifestAudio } from '@/playback/manifestFile';
import { downloadAnimatedSongArt, type DownloadedAnimatedArt } from '@/playback/animatedArtDownload';
import { fetchTrackCover, isSavedCover, tagAudioFile, type FetchedCover } from '@/playback/mediaTagger';
import { premiumRouteActive } from '@/playback/youtube/premium';
import { trackLog } from '@/playback/trackLog';
import {
  flushDownloads,
  hasLocalDownload,
  localDownloadUrlForPath,
  resolveLocalDownload,
  saveDownloads,
  setDownloadedEntry,
  songsToDownload,
  useDownloads,
  type CollectionDownload,
  type DownloadedTrackMeta,
  type ResolvedLocalDownload,
} from '@/playback/downloadedStore';
import { usePlayer } from '@/state/player';
import { toast } from '@/state/toast';
// GRIFFIN: i18n for download toasts
import { t } from '@/i18n';

export {
  hasLocalDownload,
  localDownloadUrlForPath,
  resolveLocalDownload,
  useDownloads,
  type CollectionDownload,
  type DownloadedTrackMeta,
  type ResolvedLocalDownload,
};

/**
 * Saving a song for offline (the phone's Download row). On the desktop app,
 * songs land in `Music/BitChord/songs` and matching active-provider lyrics
 * land in `Music/BitChord/lyrics` (`.ttml` or `.lrc`); in a browser, the file
 * goes to its downloads.
 *
 * Quality:
 *  - Auto: an addon's copy when a download-allowed addon answers, else YouTube's best M4A.
 *  - Lossless: strictly a lossless addon copy (FLAC/ALAC/WAV), else YouTube's best M4A.
 *  - High: YouTube's highest-bitrate M4A audio (skips addons).
 *  - Standard: YouTube ~128 kbps M4A audio to save storage (skips addons).
 */
export type DownloadQuality = 'auto' | 'high' | 'lossless' | 'standard';

export interface DownloadSettings {
  quality: DownloadQuality;
  downloadLyrics: boolean;
  downloadAnimatedArt: boolean;
}

const PREFS_KEY = 'bitchord:downloads';

function loadSettings(): DownloadSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<DownloadSettings>;
    const quality =
      saved.quality === 'high' || saved.quality === 'lossless' || saved.quality === 'standard'
        ? saved.quality
        : 'auto';
    return {
      quality,
      downloadLyrics: typeof saved.downloadLyrics === 'boolean' ? saved.downloadLyrics : true,
      downloadAnimatedArt: typeof saved.downloadAnimatedArt === 'boolean' ? saved.downloadAnimatedArt : false,
    };
  } catch {
    return { quality: 'auto', downloadLyrics: true, downloadAnimatedArt: false };
  }
}

export const useDownloadSettings = create<DownloadSettings>()(() => loadSettings());

export function setDownloadSettings(change: Partial<DownloadSettings>): void {
  useDownloadSettings.setState(change);
  localStorage.setItem(PREFS_KEY, JSON.stringify(useDownloadSettings.getState()));
}

const controllers = new Map<string, AbortController>();
const collectionControllers = new Map<string, AbortController>();

/** Overall fraction `[0, 1]` across all tracks queued in an album batch. */
export function collectionDownloadProgress(
  batch: CollectionDownload | undefined,
  active: Record<string, number>,
): number {
  if (!batch || batch.total <= 0) return 0;
  let inFlight = 0;
  for (const id of batch.trackIds) {
    if (id in active) inFlight += active[id]!;
  }
  return Math.max(0, Math.min(1, (batch.completed + inFlight) / batch.total));
}

const setCollectionBatch = (albumId: string, batch: CollectionDownload | null) =>
  useDownloads.setState((s) => {
    const collections = { ...s.collections };
    if (!batch) delete collections[albumId];
    else collections[albumId] = batch;
    return { collections };
  });

const setProgress = (videoId: string, fraction: number | null, track?: Track) =>
  useDownloads.setState((s) => {
    const active = { ...s.active };
    const activeMeta = { ...s.activeMeta };
    if (fraction === null) {
      delete active[videoId];
      delete activeMeta[videoId];
    } else {
      active[videoId] = Math.max(0, Math.min(1, fraction));
      if (track) activeMeta[videoId] = track;
    }
    return { active, activeMeta };
  });

const setFailure = (videoId: string, reason: string | null) =>
  useDownloads.setState((s) => {
    const failed = { ...s.failed };
    if (reason === null) delete failed[videoId];
    else failed[videoId] = reason;
    return { failed };
  });

// GRIFFIN: upstream BitChord-PC b5ccf2a6 (allow immediate re-download right after cancelling)
export function cancelDownload(videoId: string): void {
  const abort = controllers.get(videoId);
  if (!abort) return;
  controllers.delete(videoId);
  setProgress(videoId, null);
  abort.abort();
}

export function cancelAlbumDownload(albumId: string): void {
  const entry = collectionControllers.get(albumId);
  if (!entry) return;
  collectionControllers.delete(albumId);
  setCollectionBatch(albumId, null);
  // GRIFFIN: reaches only the downloads this batch started (their parent signal), not one of the same song started elsewhere.
  entry.abort();
}

export function clearDownloadFailure(videoId: string): void {
  if (videoId in useDownloads.getState().failed) setFailure(videoId, null);
}

export async function verifyDownloadedTrack(videoId: string): Promise<void> {
  const savedPath = useDownloads.getState().downloaded[videoId];
  if (!savedPath || !desktop?.downloads?.exists) return;
  const stillThere = await desktop.downloads.exists(savedPath).catch(() => true);
  // GRIFFIN: saved again meanwhile: that file is another one.
  if (!stillThere && useDownloads.getState().downloaded[videoId] === savedPath) setDownloadedEntry(videoId, null);
}

/** Removes multiple downloaded tracks and their lyrics/animated-art sidecars cleanly. */
export async function removeDownloadsByIds(videoIds: string[], toastMessage?: string): Promise<void> {
  const uniqueIds = Array.from(new Set(videoIds.filter(Boolean)));
  const current = useDownloads.getState().downloaded;
  const targets = uniqueIds.filter((id) => id in current).map((id) => ({ id, path: current[id]! }));
  if (!targets.length) return;

  useDownloads.setState((s) => {
    const downloaded = { ...s.downloaded };
    const meta = { ...s.meta };
    for (const { id } of targets) {
      delete downloaded[id];
      delete meta[id];
    }
    return { downloaded, meta };
  });
  saveDownloads();

  const remove = desktop?.downloads?.remove;
  if (remove) {
    await Promise.all(targets.map(({ path }) => remove(path).catch(() => false)));
  }
  if (toastMessage) toast(toastMessage);
}

export async function removeDownloadedTrack(videoId: string): Promise<void> {
  // GRIFFIN: localized download toasts
  await removeDownloadsByIds([videoId], t('downloads.removedToast'));
}

/** Removes all downloaded files belonging to an album without per-track toast spam. */
export async function removeAlbumDownloads(albumTitle: string, tracks: Track[]): Promise<void> {
  await removeDownloadsByIds(
    tracks.map((t) => t.videoId),
    t('downloads.removedAlbumToast', { title: albumTitle }),
  );
}

/** Reconciles the Downloads store against actual audio files stored in `Music/BitChord/songs`. */
export async function syncDownloadsWithDisk(): Promise<void> {
  const list = desktop?.downloads?.list;
  if (!list) return;
  const files = await list().catch(() => null);
  if (!files) return;

  const { downloaded, meta } = useDownloads.getState();
  const byPath = new Map<string, string>();
  for (const [id, path] of Object.entries(downloaded)) byPath.set(path, id);

  const nextDownloaded: Record<string, string> = {};
  const nextMeta: Record<string, DownloadedTrackMeta> = {};

  for (const file of files) {
    const knownId = byPath.get(file.path) ?? `disk:${file.fileName}`;
    const existing = meta[knownId];
    const splitAt = file.stem.indexOf(' - ');
    const nameArtist = splitAt > 0 ? file.stem.slice(0, splitAt).trim() : '';
    const nameTitle = splitAt > 0 ? file.stem.slice(splitAt + 3).trim() : file.stem;
    const title = file.title?.trim() || existing?.track?.title || nameTitle || file.stem;
    const artistText = file.artist?.trim() || nameArtist;
    const artists = existing?.track?.artists?.length
      ? existing.track.artists
      : artistText
        ? artistText
            .split(/,\s*/)
            .filter(Boolean)
            .map((name) => ({ id: null, name }))
        : [];
    const albumName = file.album?.trim() || existing?.track?.album?.name || null;
    const album = albumName ? { id: existing?.track?.album?.id ?? null, name: albumName } : null;
    // GRIFFIN: keep unknown local duration null (not 0) so UI never renders "0:00" before load
    const durationSec =
      (file.durationSec && file.durationSec > 0 ? file.durationSec : null) ??
      (existing?.track?.durationSec && existing.track.durationSec > 0 ? existing.track.durationSec : null);
    const thumbnail = file.coverUrl ?? existing?.track?.thumbnail ?? null;

    const track: Track = {
      videoId: knownId,
      title,
      artists,
      album,
      durationSec,
      explicit: existing?.track?.explicit ?? false,
      thumbnail,
      index: existing?.track?.index ?? null,
      plays: existing?.track?.plays ?? null,
    };
    nextDownloaded[knownId] = file.path;
    nextMeta[knownId] = {
      track,
      ext: file.ext,
      sizeBytes: file.sizeBytes,
      downloadedAt: existing?.downloadedAt ?? file.mtimeMs,
      lyricsExt: file.lyricsExt,
      animatedArtExt: file.animatedArtExt,
    };
  }

  useDownloads.setState({ downloaded: nextDownloaded, meta: nextMeta });
  saveDownloads();
}

const ADDON_FILE_LIMIT = 1024 * 1024 * 1024;

function extensionFor(mime: string | null, codec: string | null): string {
  switch (codec) {
    case 'flac':
      return 'flac';
    case 'alac':
    case 'aac':
    case 'he-aac':
    case 'm4a':
    case 'mp4':
      return 'm4a';
    case 'mp3':
      return 'mp3';
    case 'opus':
      return mime?.includes('ogg') ? 'opus' : 'webm';
    case 'wav':
      return 'wav';
  }
  if (!mime) return 'm4a';
  if (mime.includes('flac')) return 'flac';
  if (mime.includes('mpeg')) return 'mp3';
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('ogg')) return 'opus';
  if (mime.includes('wav')) return 'wav';
  return 'm4a';
}

/** Inspects container magic bytes so addon FLAC / M4A files never trust missing headers alone. */
export function probeAudioExtension(bytes: Uint8Array, fallback: string): string {
  if (bytes.byteLength >= 4) {
    if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return 'flac';
    if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return 'opus';
    if (
      (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
      (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
    ) {
      return 'mp3';
    }
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'webm';
  }
  if (bytes.byteLength >= 8) {
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return 'm4a';
  }
  if (bytes.byteLength >= 12) {
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x41 &&
      bytes[10] === 0x56 &&
      bytes[11] === 0x45
    ) {
      return 'wav';
    }
  }
  return fallback;
}

/** Fetches an addon stream — assembling DASH/HLS manifests into `.flac`/`.m4a` or reading plain files with progress. */
async function fetchAddonAudio(
  stream: ResolvedAddonStream,
  signal: AbortSignal,
  onProgress: (f: number) => void,
): Promise<{ bytes: Uint8Array; ext: string }> {
  if (stream.transport === 'dash' || stream.transport === 'hls') {
    const assembled = await fetchManifestAudio(stream.url, stream.transport, stream.format.codec, onProgress);
    const ext = probeAudioExtension(assembled.bytes, assembled.ext);
    return { bytes: assembled.bytes, ext };
  }
  const urls = [stream.url, ...(stream.mirrors ?? [])];
  let lastError: unknown = null;
  for (const candidateUrl of urls) {
    try {
      const response = await fetch(proxied(candidateUrl), { signal, credentials: 'omit' });
      if (!response.ok || !response.body) throw new Error(`addon file HTTP ${response.status}`);
      const total = Number(response.headers.get('content-length')) || 0;
      const reader = response.body.getReader();
      const parts: Uint8Array[] = [];
      let read = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        read += value.byteLength;
        if (read > ADDON_FILE_LIMIT) throw new Error('the addon file is too large');
        if (total) onProgress(read / total);
      }
      const bytes = new Uint8Array(read);
      let at = 0;
      for (const part of parts) {
        bytes.set(part, at);
        at += part.byteLength;
      }
      const ext = probeAudioExtension(bytes, extensionFor(response.headers.get('content-type'), stream.format.codec));
      return { bytes, ext };
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('addon download failed');
}

const DOWNLOADABLE_SEGMENTED_CODECS = new Set(['flac', 'alac', 'aac', 'he-aac', 'm4a', 'mp4']);

/** GRIFFIN: what sources are searched for and what a failed one is remembered under: the same credits for both. */
const lookupTarget = (track: Track) => ({
  ...lookupCredits(track),
  durationSec: track.durationSec,
  // GRIFFIN: pass explicit flag and videoId for TrackMatcher / Tier 1 OriginalNames lookup (P1-8)
  isExplicit: typeof track.explicit === 'boolean' ? track.explicit : null,
  videoId: track.videoId,
});

async function addonCopy(
  track: Track,
  quality: DownloadQuality,
  signal: AbortSignal,
): Promise<ResolvedAddonStream | null> {
  if (isAddonKey(track.videoId)) return streamForKey(track.videoId, { fresh: true, forDownload: true });
  if (quality === 'high' || quality === 'standard') return null;
  const stream = await addonStreamFor(lookupTarget(track), signal, { forDownload: true, requireLossless: quality === 'lossless' });
  if (!stream) return null;
  // A segmented (DASH/HLS) copy is only assembled into a file for these codecs: anything else is left to YouTube's copy.
  if (stream.transport && !DOWNLOADABLE_SEGMENTED_CODECS.has(stream.format.codec ?? '')) return null;
  return quality === 'lossless' && isLossless(stream.format) !== true ? null : stream;
}

function baseNameOfPath(path: string, fallback: string): string {
  const file = path.split(/[/\\]/).pop() ?? '';
  const dot = file.lastIndexOf('.');
  return dot > 0 ? file.slice(0, dot) : fallback;
}

const METADATA_TIMEOUT_MS = 4_000;

function mergeTrackMeta(base: Track, patch: Partial<Track> | null | undefined): Track {
  if (!patch) return base;
  return {
    ...base,
    artists: base.artists.length ? base.artists : (patch.artists?.length ? patch.artists : base.artists),
    album: base.album?.name ? base.album : (patch.album ?? base.album),
    thumbnail: base.thumbnail ?? patch.thumbnail ?? null,
    durationSec: base.durationSec || patch.durationSec || null,
    index: base.index ?? patch.index ?? null,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

async function enrichTrackMetadata(track: Track): Promise<Track> {
  const np = usePlayer.getState().nowPlaying;
  let resolved =
    np && (np.videoId === track.videoId || np.aliasVideoIds?.includes(track.videoId))
      ? mergeTrackMeta(track, np)
      : track;

  if ((!resolved.album?.name || !resolved.thumbnail || !resolved.artists.length) && !isAddonKey(track.videoId)) {
    const linked = await withTimeout(fetchTrackLinks(track.videoId).catch(() => null), METADATA_TIMEOUT_MS, null);
    resolved = mergeTrackMeta(resolved, linked);
  }
  return resolved;
}

/**
 * GRIFFIN: [track]'s cover. One downloaded before points at the cover inside its own file; when that is gone
 * or damaged, YouTube's is asked for.
 */
async function resolveCover(track: Track): Promise<FetchedCover | null> {
  const cover = await fetchTrackCover(track.thumbnail);
  if (cover || !isSavedCover(track.thumbnail) || isAddonKey(track.videoId)) return cover;
  const linked = await withTimeout(fetchTrackLinks(track.videoId).catch(() => null), METADATA_TIMEOUT_MS, null);
  return fetchTrackCover(linked?.thumbnail);
}

async function resolveActiveLyrics(track: Track): Promise<LyricsResult | null> {
  const np = usePlayer.getState().nowPlaying;
  const pickedMap = useLyricsUi.getState().picked;
  const only =
    pickedMap[track.videoId] ??
    (np && (np.videoId === track.videoId || np.aliasVideoIds?.includes(track.videoId)) ? pickedMap[np.videoId] : undefined);
  const durationSec = track.durationSec || (np?.videoId === track.videoId ? np.durationSec : 0);
  return withTimeout(
    lookupLyrics(
      {
        videoId: track.videoId,
        ...lookupCredits(track),
        durationMs: Math.round((durationSec || 0) * 1000),
      },
      { ...(only && { only }), ignoreLocal: true },
    ),
    METADATA_TIMEOUT_MS,
    null,
  );
}

async function saveResolvedLyrics(
  track: Track,
  lyrics: LyricsResult | null,
  savedPath: string,
  fallbackName: string,
): Promise<'ttml' | 'lrc' | null> {
  const saveLyrics = desktop?.downloads?.saveLyrics;
  if (!saveLyrics || !lyrics || !lyrics.lines.length || lyrics.timingSuspect) return null; // GRIFFIN: a saved file is read first ever after
  try {
    const useTtml = lyrics.rawFormat === 'ttml' || (!lyrics.lrc && Boolean(lyrics.ttml));
    const ext: 'ttml' | 'lrc' = useTtml ? 'ttml' : 'lrc';
    const content = useTtml ? lyrics.ttml : (lyrics.lrc ?? writeLrc(lyrics.lines));
    if (!content.trim()) return null;
    const baseName = baseNameOfPath(savedPath, fallbackName);
    const lyricsPath = await saveLyrics(baseName, ext, content);
    if (lyricsPath) {
      trackLog.i(`download: saved lyrics (${lyrics.label}, .${ext})`, track.videoId);
      return ext;
    }
  } catch (error) {
    trackLog.w(`download: lyrics sidecar skipped: ${String(error)}`, track.videoId);
  }
  return null;
}

type ResolvedAnimatedArtSidecar =
  | { kind: 'downloaded'; art: DownloadedAnimatedArt; albumName: string | null }
  | { kind: 'existing'; ext: string };

const inFlightAlbumArt = new Map<string, Promise<DownloadedAnimatedArt | null>>();

function albumArtKey(track: Track): string | null {
  const album = track.album?.name?.trim().toLowerCase().replace(/\s+/g, ' ');
  return album || null;
}

async function resolveAnimatedArtSidecar(
  track: Track,
  signal: AbortSignal,
): Promise<ResolvedAnimatedArtSidecar | null> {
  const albumName = track.album?.name?.trim() || null;
  const artist = track.artists.map((a) => a.name).join(', ');

  // Reuse an already-saved album (or single) animated cover on disk before downloading again.
  const existing = await desktop?.downloads
    ?.findAnimatedArt?.({ songPath: null, title: track.title, artist, album: albumName })
    .catch(() => null);
  if (existing) return { kind: 'existing', ext: existing.ext };
  if (signal.aborted) return null;

  const key = albumArtKey(track);
  if (key) {
    let pending = inFlightAlbumArt.get(key);
    if (!pending) {
      pending = downloadAnimatedSongArt(track, signal).finally(() => {
        if (inFlightAlbumArt.get(key) === pending) inFlightAlbumArt.delete(key);
      });
      inFlightAlbumArt.set(key, pending);
    }
    const art = await pending;
    return art ? { kind: 'downloaded', art, albumName } : null;
  }

  const art = await downloadAnimatedSongArt(track, signal);
  return art ? { kind: 'downloaded', art, albumName: null } : null;
}

async function saveAnimatedArtSidecar(
  track: Track,
  resolved: ResolvedAnimatedArtSidecar | null,
  savedPath: string,
  fallbackName: string,
): Promise<string | null> {
  if (!resolved) return null;
  if (resolved.kind === 'existing') return resolved.ext;

  const saveArt = desktop?.downloads?.saveAnimatedArt;
  const { art, albumName } = resolved;
  if (!saveArt || !art.bytes.byteLength) return null;
  try {
    const artist = track.artists.map((a) => a.name).join(', ');
    if (albumName) {
      // Another concurrent download for the same album may have finished writing first.
      const existing = await desktop?.downloads
        ?.findAnimatedArt?.({ songPath: null, title: track.title, artist, album: albumName })
        .catch(() => null);
      if (existing) return existing.ext;
    }

    const baseName = albumName
      ? (artist ? `${artist} - ${albumName}` : albumName)
      : baseNameOfPath(savedPath, fallbackName);
    const bytes = tagAudioFile(art.bytes, art.ext, {
      title: albumName || track.title,
      artist,
      album: albumName,
      albumArtist: artist || null,
    });
    const savedArtPath = await saveArt(baseName, art.ext, bytes);
    if (savedArtPath) {
      trackLog.i(`download: saved animated art (.${art.ext})`, track.videoId);
      void queryClient.invalidateQueries({ queryKey: ['apple', 'motion'] });
      return art.ext;
    }
  } catch (error) {
    trackLog.w(`download: animated art skipped: ${String(error)}`, track.videoId);
  }
  return null;
}

const activeSaves = new Map<string, Promise<void>>();

async function save(
  name: string,
  ext: string,
  bytes: Uint8Array,
  track: Track,
  lyrics: LyricsResult | null,
  animatedArt: ResolvedAnimatedArtSidecar | null,
  silent = false,
  isCurrent?: () => boolean,
): Promise<boolean> {
  const id = track.videoId;
  const run = async (): Promise<boolean> => {
    const now = Date.now();
    if (desktop?.downloads) {
      const path = await desktop.downloads.save(name, ext, bytes);
      if (!path) throw new Error('the app refused the file');
      // GRIFFIN (P2-6): if cancelled while writing to disk, delete the partial/cancelled file and never mark downloaded.
      if (isCurrent && !isCurrent()) {
        await desktop.downloads.remove?.(path).catch(() => {});
        return false;
      }
      const [lyricsExt, animatedArtExt] = await Promise.all([
        saveResolvedLyrics(track, lyrics, path, name),
        saveAnimatedArtSidecar(track, animatedArt, path, name),
      ]);
      if (isCurrent && !isCurrent()) {
        await desktop.downloads.remove?.(path).catch(() => {});
        return false;
      }
      setDownloadedEntry(id, path, {
        track,
        ext,
        sizeBytes: bytes.byteLength,
        downloadedAt: now,
        lyricsExt,
        animatedArtExt,
      });
      if (!silent) {
        toast(
          t('downloads.downloadedToast', { title: name }),
          { label: t('downloads.showAction'), run: () => void desktop!.downloads!.reveal(path) },
          5000,
        );
      }
      return true;
    }
    if (isCurrent && !isCurrent()) return false;
    const url = URL.createObjectURL(new Blob([bytes as BlobPart]));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${name}.${ext}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    setDownloadedEntry(id, link.download, {
      track,
      ext,
      sizeBytes: bytes.byteLength,
      downloadedAt: now,
    });
    if (!silent) toast(t('downloads.downloadedToast', { title: name }));
    return true;
  };

  const pending = run();
  const settled = pending.then(
    () => undefined,
    () => undefined,
  );
  activeSaves.set(id, settled);
  try {
    return await pending;
  } finally {
    if (activeSaves.get(id) === settled) activeSaves.delete(id);
  }
}

export interface DownloadTrackOptions {
  signal?: AbortSignal;
  silent?: boolean;
}

const STANDARD_MAX_BITRATE = 160_000;
const ANIMATED_ART_TIMEOUT_MS = 35_000;

export async function downloadTrack(track: Track, options?: DownloadTrackOptions): Promise<boolean> {
  const id = track.videoId;
  const silent = Boolean(options?.silent);
  if (options?.signal?.aborted) return false;
  if (id in useDownloads.getState().active) {
    if (!silent) toast(t('downloads.alreadyDownloading'));
    return false;
  }
  const abort = new AbortController();
  const onParentAbort = () => {
    if (controllers.get(id) === abort) cancelDownload(id);
    else abort.abort();
  };
  options?.signal?.addEventListener('abort', onParentAbort, { once: true });
  controllers.set(id, abort);
  const { quality, downloadLyrics, downloadAnimatedArt } = useDownloadSettings.getState();
  const initialArtists = track.artists.map((a) => a.name).join(', ');
  const fallbackName = initialArtists ? `${initialArtists} - ${track.title}` : track.title;
  setFailure(id, null);
  setProgress(id, 0, track);
  if (!silent) toast(t('downloads.downloadingToast', { title: track.title }));

  // Fetch metadata, cover art, optional lyrics, and optional animated art alongside audio transfer.
  const enrichedPromise = enrichTrackMetadata(track).catch(() => track);
  const coverPromise = enrichedPromise.then((t) => resolveCover(t).catch(() => null));
  const lyricsPromise = downloadLyrics
    ? enrichedPromise.then((t) => resolveActiveLyrics(t).catch(() => null))
    : Promise.resolve(null);
  const animatedArtPromise =
    downloadAnimatedArt && desktop?.downloads?.saveAnimatedArt
      ? enrichedPromise.then((t) =>
          withTimeout(
            resolveAnimatedArtSidecar(t, abort.signal).catch((error) => {
              trackLog.w(`download: animated art failed: ${String(error)}`, id);
              return null;
            }),
            ANIMATED_ART_TIMEOUT_MS,
            null,
          ),
        )
      : Promise.resolve(null);

  // GRIFFIN: upstream BitChord-PC b5ccf2a6 + P2-6 (guard state updates, wait for prior save, and clean up cancelled saves)
  const isCurrent = () => controllers.get(id) === abort && !abort.signal.aborted;
  const updateProgress = (fraction: number) => {
    if (isCurrent()) setProgress(id, fraction);
  };

  try {
    const priorSave = activeSaves.get(id);
    if (priorSave) {
      await priorSave;
      if (!isCurrent()) return false;
    }
    let file: { bytes: Uint8Array; ext: string } | null = null;
    const maxAddonDownloadAttempts = isAddonKey(id) ? 1 : 4;
    for (let attempt = 0; attempt < maxAddonDownloadAttempts && !file; attempt++) {
      const stream = await addonCopy(track, quality, abort.signal).catch((error: unknown) => {
        if (abort.signal.aborted || isAddonKey(id)) throw error;
        trackLog.w(`download: addon lookup failed: ${String(error)}`, id);
        return null;
      });
      if (!isCurrent()) return false;
      if (!stream) break;
      trackLog.i(`download: from ${stream.sourceName}`, id);
      file = await fetchAddonAudio(stream, abort.signal, updateProgress).catch((error: unknown) => {
        if (abort.signal.aborted || isAddonKey(id)) throw error;
        noteSessionSourceFailed(lookupTarget(track), stream.configId);
        trackLog.w(`download: ${stream.sourceName} transfer failed, trying next lossless source: ${String(error)}`, id);
        return null;
      });
      if (!isCurrent()) return false;
    }
    if (!file) {
      if (isAddonKey(id)) throw new Error('this addon couldn’t download this track');
      if (quality === 'lossless') trackLog.i('download: no lossless copy; saving YouTube M4A', id);
      const audio = await fetchTrackAudio(id, abort.signal, {
        maxBytes: Number.POSITIVE_INFINITY,
        premium: premiumRouteActive(),
        preferM4a: true,
        allowLocal: false,
        maxBitrate: quality === 'standard' ? STANDARD_MAX_BITRATE : undefined,
        onProgress: (read, total) => total && updateProgress(read / total),
      });
      const bytes = new Uint8Array(audio.bytes);
      file = { bytes, ext: probeAudioExtension(bytes, extensionFor(audio.mime, null)) };
    }
    if (!isCurrent()) return false;
    updateProgress(1);

    const abortedPromise = new Promise<never>((_, reject) => {
      if (abort.signal.aborted) reject(new DOMException('Aborted', 'AbortError'));
      else abort.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });

    const [enriched, cover, resolvedLyrics, animatedArt] = await Promise.race([
      Promise.all([enrichedPromise, coverPromise, lyricsPromise, animatedArtPromise]),
      abortedPromise,
    ]);
    if (!isCurrent()) return false;

    const artist = enriched.artists.map((a) => a.name).join(', ') || initialArtists;
    const fileName = artist ? `${artist} - ${enriched.title}` : fallbackName;
    const plainLyrics = resolvedLyrics?.lines.length
      ? (resolvedLyrics.lrc ?? writeLrc(resolvedLyrics.lines))
      : null;

    const taggedBytes = tagAudioFile(file.bytes, file.ext, {
      title: enriched.title,
      artist,
      album: enriched.album?.name ?? null,
      albumArtist: artist || null,
      trackNumber: enriched.index,
      lyrics: plainLyrics,
      cover: cover?.bytes ?? null,
      coverIsPng: cover?.isPng ?? false,
    });
    if (!isCurrent()) return false;

    const saved = await save(fileName, file.ext, taggedBytes, enriched, resolvedLyrics, animatedArt, silent, isCurrent);
    if (!saved) {
      trackLog.i('download cancelled during save', id);
      return false;
    }
    trackLog.i(`download: saved ${(taggedBytes.byteLength / 1048576).toFixed(1)} MB .${file.ext}`, id);
    return true;
  } catch (error) {
    if (abort.signal.aborted) {
      trackLog.i('download cancelled', id);
      return false;
    }
    const reason = error instanceof Error ? error.message : String(error);
    trackLog.e(`download failed: ${reason}`, id);
    if (controllers.get(id) === abort) {
      // GRIFFIN: localized download failure toast & status
      const disallowMatch = /^(.+?)\s+does not allow downloads$/i.exec(reason);
      const disallowed = disallowMatch ? t('downloads.addonDisallows', { name: disallowMatch[1]! }) : null;
      setFailure(id, disallowed ?? (reason.includes('does not allow downloads') ? reason : t('trackMenu.downloadFailed')));
      if (!silent) {
        toast(disallowed ?? (reason.includes('does not allow downloads') ? reason : t('downloads.couldntDownloadSong')));
      }
    }
    return false;
  } finally {
    options?.signal?.removeEventListener('abort', onParentAbort);
    if (controllers.get(id) === abort) {
      controllers.delete(id);
      setProgress(id, null);
    }
  }
}

const ALBUM_DOWNLOAD_CONCURRENCY = 2;

/**
 * Downloads all missing playable tracks of an album concurrently with batch
 * cancellation and live collection progress tracking.
 */
export async function downloadAlbum(albumId: string, albumTitle: string, tracks: Track[]): Promise<void> {
  if (collectionControllers.has(albumId) || albumId in useDownloads.getState().collections) return;

  // GRIFFIN: exactly the songs the menu counted; it has already looked for the files saved before.
  const pending = songsToDownload(tracks);
  if (!pending.length) {
    const { active } = useDownloads.getState();
    toast(
      tracks.some((tr) => tr.videoId in active)
        ? t('downloads.albumAlreadyDownloading', { title: albumTitle })
        : t('downloads.albumAlreadyDownloaded', { title: albumTitle }),
    );
    return;
  }
  const batchAbort = new AbortController();
  collectionControllers.set(albumId, batchAbort);

  let trackIds = pending.map((t) => t.videoId);
  let nextIndex = 0;
  let completed = 0;
  let failed = 0;
  const report = () =>
    setCollectionBatch(albumId, { albumId, title: albumTitle, total: trackIds.length, completed, failed, trackIds });
  report();
  toast(
    pending.length === 1
      ? t('downloads.downloadingAlbumOne', { title: albumTitle })
      : t('downloads.downloadingAlbum', { title: albumTitle, count: pending.length }),
  );

  const isBatchCurrent = () => !batchAbort.signal.aborted && collectionControllers.get(albumId) === batchAbort;

  const worker = async () => {
    while (isBatchCurrent()) {
      const idx = nextIndex++;
      if (idx >= pending.length) return;
      const track = pending[idx]!;
      if (track.videoId in useDownloads.getState().active) {
        // GRIFFIN: started elsewhere since: that download's to finish, so no longer one of this batch's.
        trackIds = trackIds.filter((id) => id !== track.videoId);
        report();
        continue;
      }
      const alreadyDone = track.videoId in useDownloads.getState().downloaded;
      const ok = alreadyDone ? true : await downloadTrack(track, { signal: batchAbort.signal, silent: true });
      if (!isBatchCurrent()) return;
      if (ok) completed++;
      else failed++;
      report();
    }
  };

  try {
    const workerCount = Math.min(ALBUM_DOWNLOAD_CONCURRENCY, pending.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } finally {
    if (collectionControllers.get(albumId) === batchAbort) {
      collectionControllers.delete(albumId);
      setCollectionBatch(albumId, null);
    }
  }

  if (batchAbort.signal.aborted) toast(t('downloads.cancelledAlbumToast', { title: albumTitle }));
  else if (failed === 0 && trackIds.length === pending.length) toast(t('downloads.downloadedToast', { title: albumTitle }));
  else if (trackIds.length) {
    toast(t('downloads.downloadedPartialToast', { completed, total: trackIds.length, title: albumTitle }));
  }
  flushDownloads(); // last, so a failed save is what stays on screen
}
