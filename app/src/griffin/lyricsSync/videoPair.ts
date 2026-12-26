import { isPortable } from '@bitchord/shared/connect';
import { lookupCredits } from '@/data/music/credits';
import type { Track } from '@/data/music/types';
import { ytAuthSnapshot } from '@/extension/useYtAuth';
import { isRight } from '@/griffin/lyrics/lyricsFit';
import { MIN_GAP_MS } from '@/lyrics/model';
import type { LyricsResult, LyricsTrack } from '@/lyrics/repository';
import { versionsOf, type VersionInfo, type VersionTimeMap } from '@/playback/versionSwitch';
import { songLyricsOnVideoTime } from './retime';

/**
 * A music video's words, found through the song YouTube pairs it with. The
 * lyrics databases time the song; YouTube's own map says where each stretch of
 * it falls in the video, so the song's words can be moved there.
 */

type Lookup = (song: LyricsTrack) => Promise<LyricsResult | null>;

declare module '@/lyrics/repository' {
  interface LyricsTrack {
    /** Set where a music video may be playing: its paired song's words on its own time, or null to look it up as before. */
    throughSong?: (lookup: Lookup) => Promise<LyricsResult | null>;
    /** Set on that song: the phone was asked already, about the video, and its answer would be timed to that. */
    phoneAsked?: boolean;
  }
}

/** How long the pairing may hold up the words. */
const PAIR_TIMEOUT_MS = 5000;

/**
 * Whether a row can be a music video, by what it already carries, so that no
 * catalogue song costs a request: YouTube draws a video's row with a frame of
 * it (i.ytimg.com) and names no album. A Music Only row is asked about as well.
 */
const mayBeVideo = (track: Track) =>
  isPortable(track.videoId) && (!!track.matchAs || (!track.album && /^https:\/\/i\d*\.ytimg\.com\//.test(track.thumbnail ?? '')));

/** The same from start to end: the video plays the song as it is. */
function isUnchanged({ segments }: VersionTimeMap, songMs: number, videoMs: number): boolean {
  let reached = 0;
  for (const s of segments) {
    if (s.fromStartMs !== s.toStartMs || s.fromStartMs > reached) return false;
    reached = Math.max(reached, s.fromStartMs + s.durationMs);
  }
  return reached + MIN_GAP_MS > Math.min(songMs, videoMs > 0 ? videoMs : songMs);
}

/** Lookups still under way: the length arriving starts a second one before the first is remembered. */
const asking = new Map<string, Promise<VersionInfo | null>>();

function pairOf(track: Track): Promise<VersionInfo | null> {
  let pending = asking.get(track.videoId);
  if (!pending) {
    pending = versionsOf(track)
      .catch(() => null)
      .finally(() => asking.delete(track.videoId));
    asking.set(track.videoId, pending);
  }
  return Promise.race([pending, new Promise<null>((resolve) => setTimeout(() => resolve(null), PAIR_TIMEOUT_MS))]);
}

async function throughSong(track: Track, videoMs: number, lookup: Lookup): Promise<LyricsResult | null> {
  // YouTube pairs the two only for an account.
  if (!ytAuthSnapshot().signedIn) return null;
  const info = await pairOf(track);
  const map = info?.isVideo ? info.official?.map : null;
  const song = info?.official?.track;
  // Without the song's length nothing can be found to fit it.
  if (!map || !song?.durationSec) return null;
  const songMs = song.durationSec * 1000;
  if (isUnchanged(map, songMs, videoMs)) return null;

  const found = await lookup({ videoId: song.videoId, ...lookupCredits(track.matchAs ? track : song), durationMs: songMs, phoneAsked: true });
  if (!found || !isRight(found) || found.source === 'youtube-captions' || found.source === 'youtube-music') return null;
  // The map runs from the playing cut, the video, to the song.
  const moved = songLyricsOnVideoTime(found, map.inverted());
  const lastMs = moved?.lines.findLast((l) => l.text.trim())?.timeMs ?? 0;
  return videoMs > 0 && lastMs > videoMs ? null : moved;
}

/** What a lookup of the playing [videoId] is given besides its names: nothing, unless it may be a music video. */
export function videoPair(track: Track | null, videoId: string | null, durationSec: number): Pick<LyricsTrack, 'throughSong'> {
  if (!track || track.videoId !== videoId || !mayBeVideo(track)) return {};
  return { throughSong: (lookup) => throughSong(track, Math.round(durationSec * 1000), lookup).catch(() => null) };
}
