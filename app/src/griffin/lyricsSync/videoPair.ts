import { isPortable } from '@bitchord/shared/connect';
import { lookupCredits } from '@/data/music/credits';
import type { Track } from '@/data/music/types';
import { ytAuthSnapshot } from '@/extension/useYtAuth';
import { isRight } from '@/griffin/lyrics/lyricsFit';
import { MIN_GAP_MS } from '@/lyrics/model';
import type { LyricsResult, LyricsTrack } from '@/lyrics/repository';
import type { LyricsSourceId } from '@/lyrics/sources';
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
 * it (i.ytimg.com) and names no album. A Music Only row (matchAs) plays its
 * catalogue song already, whatever picture it kept.
 */
const mayBeVideo = (track: Track) =>
  isPortable(track.videoId) && !track.matchAs && !track.album && /^https:\/\/i\d*\.ytimg\.com\//.test(track.thumbnail ?? '');

/** The same from start to end of both: the video plays the song as it is, with nothing after it. */
function isUnchanged({ segments }: VersionTimeMap, songMs: number, videoMs: number): boolean {
  let reached = 0;
  for (const s of segments) {
    if (s.fromStartMs !== s.toStartMs || s.fromStartMs > reached) return false;
    reached = Math.max(reached, s.fromStartMs + s.durationMs);
  }
  return reached + MIN_GAP_MS > Math.max(songMs, videoMs);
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
  let timer: ReturnType<typeof setTimeout>;
  const tooLong = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), PAIR_TIMEOUT_MS)));
  return Promise.race([pending, tooLong]).finally(() => clearTimeout(timer));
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

  const found = await lookup({ videoId: song.videoId, ...lookupCredits(song), durationMs: songMs, phoneAsked: true });
  if (!found || !isRight(found) || found.source === 'youtube-captions' || found.source === 'youtube-music') return null;
  // The map runs from the playing cut, the video, to the song.
  const moved = songLyricsOnVideoTime(found, map.inverted());
  const lastMs = moved?.lines.findLast((l) => l.text.trim())?.timeMs ?? 0;
  return videoMs > 0 && lastMs > videoMs ? null : moved;
}

/** Asked by the id of the video that plays: their words are on its time already. */
const BY_VIDEO: readonly (LyricsSourceId | undefined)[] = ['youtube-captions', 'youtube-music'];

interface Asked {
  /** The one provider picked by hand. */
  only?: LyricsSourceId;
  /** What is heard is an addon's copy of the song, on the song's own time, though the row is the video's. */
  songAudio?: boolean;
}

/** What a lookup of the playing [videoId] is given besides its names: nothing, unless a music video may be heard. */
export function videoPair(track: Track | null, videoId: string | null, durationSec: number, { only, songAudio }: Asked = {}): Pick<LyricsTrack, 'throughSong'> {
  if (!track || track.videoId !== videoId || !mayBeVideo(track) || songAudio || BY_VIDEO.includes(only)) return {};
  return { throughSong: (lookup) => throughSong(track, Math.round(durationSec * 1000), lookup).catch(() => null) };
}
