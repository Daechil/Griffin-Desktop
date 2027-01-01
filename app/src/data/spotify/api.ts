import type { SpotifyPlaylist, SpotifyTrack } from '@bitchord/shared/bridge';
import { best, type MatchCandidate } from '@/data/match/trackMatcher';
import { searchSongs } from '@/data/music/api';
import type { Track } from '@/data/music/types';
import { getBridge } from '@/extension/bridge';
import { nameForArtwork } from '@/griffin/originalNames'; // GRIFFIN

/**
 * Spotify through the extension (prompt §7.1): the library, a playlist's
 * tracks, and matching each one to its YouTube Music song. Ports
 * SpotifyLibrary.kt's paging and SpotifyImporter.matchTrack.
 */

export const LIKED_ID = 'liked';

function bridge() {
  const b = getBridge();
  if (!b) throw new Error('The BitChord extension is not installed');
  return b;
}

/** Every playlist in the library, Liked Songs first, however many pages it takes. */
export async function fetchSpotifyPlaylists(): Promise<SpotifyPlaylist[]> {
  const out: SpotifyPlaylist[] = [];
  for (let offset = 0; ; ) {
    const page = await bridge().call('spotify.playlists', { offset }, { timeoutMs: 30_000 });
    out.push(...page.items);
    offset += page.raw;
    if (page.raw === 0 || offset >= page.total) break;
  }
  return out;
}

export function fetchSpotifyPlaylistInfo(playlistId: string) {
  return bridge().call('spotify.playlist', { playlistId }, { timeoutMs: 30_000 });
}

/** Every track of a playlist; [onPage] gets the running list after each page, so a long one fills in. */
export async function fetchSpotifyTracks(
  playlistId: string,
  onPage: (soFar: SpotifyTrack[], total: number) => void,
): Promise<SpotifyTrack[]> {
  const out: SpotifyTrack[] = [];
  for (let offset = 0; ; ) {
    const page = await bridge().call('spotify.tracks', { playlistId, offset }, { timeoutMs: 30_000 });
    out.push(...page.items);
    offset += page.raw;
    onPage([...out], page.total);
    if (offset >= page.total) break;
    // GRIFFIN: nothing more, short of the total: the list isn't whole.
    if (page.raw === 0) throw new Error(`Spotify sent ${offset} of ${page.total} songs`);
  }
  return out;
}

/** A Spotify row as a list row, before its YouTube Music version is known. */
export function pendingTrack(track: SpotifyTrack, unavailable: NonNullable<Track['unavailable']> = 'matching'): Track {
  return {
    videoId: `spotify:${track.id}`,
    title: track.title,
    artists: track.artist ? track.artist.split(', ').map((name) => ({ name, id: null })) : [],
    album: track.album ? { name: track.album, id: null } : null,
    durationSec: track.durationMs > 0 ? Math.round(track.durationMs / 1000) : null,
    explicit: false,
    thumbnail: track.imageUrl,
    index: null,
    plays: null,
    unavailable,
  };
}

export function candidateOf(track: Track): MatchCandidate {
  return {
    title: track.title,
    artist: track.artists.map((a) => a.name).join(', '),
    durationSec: track.durationSec,
    album: track.album?.name ?? null,
    explicit: track.explicit,
  };
}

/** GRIFFIN: only the songs that were found: a search that came back empty is asked again on a retry. */
const matched = new Map<string, Track>();

/** GRIFFIN: [track]'s song if a search has found it already, which takes no lookup. */
export function knownMatch(track: SpotifyTrack): Track | null {
  return matched.get(track.id) ?? null;
}

/**
 * GRIFFIN: YouTube turned the search away (403, 429), as it does after a burst of them: the next one would
 * be too. The status is only in the message: YouTube.js's ("… failed with status code 403") or
 * searchMusicSongsWithSignal's ("… search failed: 403").
 */
export function isSearchRefused(error: unknown): boolean {
  return /failed(?: with status code|:) (?:403|429)\b/.test(error instanceof Error ? error.message : String(error));
}

/**
 * The YouTube Music song that is [track], or null if there is none:
 * the best candidate by title, artist, length and album (SpotifyImporter.matchTrack).
 * GRIFFIN: never the search's first hit in its place, which is another song.
 * GRIFFIN: throws when the search failed, which says nothing about the song.
 */
export async function matchToYouTube(track: SpotifyTrack, signal?: AbortSignal): Promise<Track | null> {
  if (matched.has(track.id)) return matched.get(track.id)!;
  const query = [track.title, track.artist].filter((s) => s.trim()).join(' ');
  const candidates = await searchSongs(query, signal);
  const target = {
    title: track.title,
    artist: track.artist,
    durationSec: track.durationMs > 0 ? Math.round(track.durationMs / 1000) : null,
    album: track.album,
  };
  const scored = best(candidates.map((c) => ({ ...candidateOf(c), track: c })), target);
  const found = scored?.track ?? null;
  const result = found && { ...found, thumbnail: found.thumbnail ?? track.imageUrl };
  if (result) matched.set(track.id, result);
  return result;
}

// ---- Canvas (SpotifyCanvas / DesktopSpotifyCanvas) ---------------------------------

const canvases = new Map<string, string | null>();

/** GRIFFIN: [fetchCanvas]'s search, which it makes for a second name too. */
async function findOnSpotify(title: string, artist: string, durationSec: number) {
  const hits = await bridge().call('spotify.searchTracks', { query: `${title} ${artist}` }, { timeoutMs: 20_000 });
  return best(
    hits.map((h) => ({
      title: h.title,
      artist: h.artist,
      durationSec: h.durationMs > 0 ? Math.round(h.durationMs / 1000) : null,
      album: h.album,
      id: h.id,
    })),
    { title, artist, durationSec: durationSec > 0 ? Math.round(durationSec) : null },
  );
}

/**
 * The looping clip Spotify shows behind [track], or null. The Spotify
 * counterpart is found with the same matcher, so a cover or a remix never
 * lends its canvas to the original.
 * GRIFFIN: a name written in another script that finds no song is tried once more in English.
 * Throws, and remembers nothing, when that name couldn't be looked up or [signal] cancelled it.
 */
export async function fetchCanvas(
  track: { videoId: string; title: string; artist: string; durationSec: number },
  signal?: AbortSignal, // GRIFFIN
): Promise<string | null> {
  if (canvases.has(track.videoId)) return canvases.get(track.videoId)!;
  let pick = await findOnSpotify(track.title, track.artist, track.durationSec);
  if (!pick) {
    const name = await nameForArtwork(track.videoId, track.title, track.artist, signal);
    pick = name && (await findOnSpotify(name.title, name.artist, track.durationSec));
  }
  const url = pick ? (await bridge().call('spotify.canvas', { trackId: pick.id }, { timeoutMs: 20_000 })).url : null;
  canvases.set(track.videoId, url);
  if (canvases.size > 200) canvases.delete(canvases.keys().next().value!);
  return url;
}
