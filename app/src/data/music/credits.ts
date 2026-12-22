import type { Track } from './types';

/**
 * GRIFFIN: the credits a track is looked up by (sources, lyrics), never shown: a Music Only
 * row shows the video's and is matched as its catalogue song (Track.matchAs).
 */
export function lookupCredits(track: Track): { title: string; artist: string; album: string | null } {
  const credits = track.matchAs ?? track;
  return { title: credits.title, artist: credits.artists.map((a) => a.name).join(', '), album: credits.album?.name ?? null };
}
