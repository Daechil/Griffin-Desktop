import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { create } from 'zustand';
import { sha256HexSync } from '@/griffin/lyrics/songBackgroundClean';
import type { TrackAnalysis } from '@/playback/automix/analysis/types';
import type { TrackAudio } from '@/playback/automix/fetchAudio';
import { useDownloads } from '@/playback/downloadedStore';
import type { LoadedTrack } from '@/playback/youtube/engine';
import { addonDurationKey } from './offsets';

/**
 * Which sound is playing. One song can come from YouTube, from an addon or from
 * a file, and each may start its music at another moment, so a sync value says
 * which it was set on. Compare two of these keys with sameAudioKey only.
 *
 *   yt:<video>                     what YouTube itself served, and nothing else
 *   addon:<source>:<its track>     an addon's stream
 *   addon:<source>:d<seconds>      one whose track number is unknown
 *   local:<hash>                   a file on this computer
 */

export const youtubeKey = (videoId: string) => `yt:${videoId}`;

/** A number as addons give them. One like "d213" would read as a length. */
const PLAIN_ID = /^(?!(?:.*:)?d\d+$)[\w.:-]{1,64}$/;

/** [playedSec] is the length the player found; the queue's is YouTube's. Null when neither names the sound. */
export function addonKey(configId: string, trackId: string, playedSec: number | undefined): string | null {
  // Whatever else an addon calls a track may be an address, with a token in it.
  if (trackId) return `addon:${configId}:${PLAIN_ID.test(trackId) ? trackId : `h${sha256HexSync(trackId).slice(0, 16)}`}`;
  return playedSec && Number.isFinite(playedSec) && playedSec > 0 ? addonDurationKey(configId, playedSec) : null;
}

const SALT_KEY = 'griffin:audio-key-salt';

/** Made once per installation, so a hash says nothing about a path elsewhere. */
function salt(): string {
  const kept = localStorage.getItem(SALT_KEY);
  if (kept) return kept;
  const made = crypto.randomUUID();
  localStorage.setItem(SALT_KEY, made);
  return made;
}

/** The path only ever goes into the hash. */
export const localKey = (path: string, sizeBytes: number, savedAt: number) =>
  `local:${sha256HexSync(JSON.stringify([salt(), path, sizeBytes, savedAt])).slice(0, 16)}`;

/** The sound of a loaded track, or null when it cannot be told: never a guess, and never YouTube's by default. */
export function audioKeyOf(track: LoadedTrack, playedSec: number | undefined): string | null {
  if (track.addon) return addonKey(track.addon.configId, track.addon.trackId, playedSec);
  const { mode } = track.stream;
  if (mode === 'direct' || mode === 'SABR') return youtubeKey(track.videoId);
  if (mode !== 'local') return null;
  const { downloaded, meta } = useDownloads.getState();
  const path = downloaded[track.videoId];
  const file = meta[track.videoId];
  // When it was saved stands for when it was changed, which the page cannot ask.
  return path && file ? localKey(path, file.sizeBytes, file.downloadedAt) : null;
}

/** The sound in front, and the queue's id of the song it plays. */
export const useAudioIdentity = create<{ trackId: string | null; audioKey: string | null }>()(() => ({ trackId: null, audioKey: null }));

/** Called as a track goes in front. Naming it must never be what stops it. */
export function noteAudioSource(track: LoadedTrack, playedSec: number | undefined): void {
  let audioKey: string | null = null;
  try {
    audioKey = audioKeyOf(track, playedSec);
  } catch {
    // Unknown.
  }
  useAudioIdentity.setState({ trackId: track.videoId, audioKey });
}

// ---- What AutoMix's analyses were made of ----

type Origin = TrackAudio['origin'];

interface OriginDB extends DBSchema {
  /** Keyed by TrackAnalysis.fileKey. */
  origins: { key: string; value: { origin: Origin; analysisVersion: number; durationSec: number } };
}

let dbPromise: Promise<IDBPDatabase<OriginDB>> | null = null;

function getDb(): Promise<IDBPDatabase<OriginDB>> {
  dbPromise ??= openDB<OriginDB>('griffin-analysis-origins', 1, {
    upgrade(db) {
      db.createObjectStore('origins');
    },
  }).catch((error: unknown) => {
    dbPromise = null; // the next one tries again
    throw error;
  });
  return dbPromise;
}

/**
 * Passes [analysis] on as it is and keeps beside it where its [audio] came
 * from. The analysis says "youtube" of itself even when it read a downloaded
 * file. Not waited for, and a failure only means it is not used again.
 */
export async function withOrigin(audio: Promise<TrackAudio>, analysis: Promise<TrackAnalysis>): Promise<TrackAnalysis> {
  audio.catch(() => {}); // the analysis fails with it, and says so
  const made = await analysis;
  const { fileKey, analysisVersion, durationSec } = made;
  void (async () => {
    const { origin } = await audio;
    await (await getDb()).put('origins', { origin, analysisVersion, durationSec }, fileKey);
  })().catch(() => {});
  return made;
}

/** Where the sound of this very analysis came from; null when that was not kept. */
export async function analysisOrigin(analysis: TrackAnalysis): Promise<Origin | null> {
  const kept = await getDb()
    .then((db) => db.get('origins', analysis.fileKey))
    .catch(() => undefined);
  // The exact length ties the two together: either may have been written without the other.
  return kept && kept.analysisVersion === analysis.analysisVersion && kept.durationSec === analysis.durationSec ? kept.origin : null;
}
