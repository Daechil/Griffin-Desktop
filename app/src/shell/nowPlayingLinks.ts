import { albumHref, artistHref } from '@/components/music/links';
// GRIFFIN: skip YouTube watch-queue link lookups for built-in `lossless:` keys too (P2-8)
import { isAddonKey } from '@/addons/resolve';
import { fetchTrackLinks, findArtistPageId } from '@/data/music/api';
import type { AlbumRef, ArtistRef } from '@/data/music/types';
import { isExactArtistMatch, normalizedArtistName } from '@/lib/artistCredits';
import { queryClient } from '@/lib/queryClient';

/** The track's own watch-queue entry, asked for once per track. */
function trackLinks(videoId: string) {
  return queryClient
    .fetchQuery({ queryKey: ['music', 'track-links', videoId], queryFn: () => fetchTrackLinks(videoId), staleTime: Infinity })
    .catch(() => null);
}

function searchHref(query: string): string {
  return `/search?q=${encodeURIComponent(query)}`;
}

/** Resolves the track's album route, or null if the track does not belong to an album. */
export async function resolveAlbumHref(videoId: string, album: AlbumRef | null): Promise<string | null> {
  if (album?.id) return albumHref(album.id)!;
  if (isAddonKey(videoId)) return null;
  const linked = await trackLinks(videoId);
  return albumHref(linked?.album?.id ?? null);
}

/**
 * Where the title goes: the track's album. Queue rows from home cards often
 * don't carry it, so the track's watch-queue entry is asked; a track with no
 * album at all (a video) opens a search for it instead.
 */
export async function albumPageFor(videoId: string, album: AlbumRef | null, fallbackQuery: string): Promise<string> {
  return (await resolveAlbumHref(videoId, album)) ?? searchHref(fallbackQuery);
}

/**
 * Where a credited name goes, as the phone resolves it: its own channel when
 * the track linked one; else the channel the track's watch-queue entry links
 * under that exact name; else the artist search answers to exactly that name.
 * Nothing near enough is ever opened. Where the phone says it couldn't find
 * them, the search page opens on the name.
 */
export async function artistPageFor(videoId: string, credit: ArtistRef): Promise<string> {
  if (credit.id) return artistHref(credit.id)!;
  const linked = isAddonKey(videoId) ? null : await trackLinks(videoId);
  const stated = linked?.artists.find((a) => a.id && isExactArtistMatch(a.name, credit.name));
  if (stated) return artistHref(stated.id)!;
  const found = await queryClient
    .fetchQuery({
      queryKey: ['music', 'artist-by-name', normalizedArtistName(credit.name)],
      queryFn: () => findArtistPageId(credit.name),
      staleTime: Infinity,
    })
    .catch(() => null);
  return artistHref(found) ?? searchHref(credit.name);
}
