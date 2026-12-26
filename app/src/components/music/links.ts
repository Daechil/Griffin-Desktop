import type { BrowseLink, MusicItem } from '@/data/music/types';

/** GRIFFIN: YouTube's ids for pages: albums, podcasts and episodes, playlists, channels and their discographies, and its own browse pages. */
const PAGE_ID = /^(MPREb_|MPED|MPAD|MPSP|MPLA|OLAK5uy_|VL|PL|RD|UC|FE)/;

/**
 * GRIFFIN: the id that plays [id], or null when it is a page's. A podcast episode's page is its video's
 * id after MPED. Video ids are 11 characters and may start with anything; other keys (addons, files) stay.
 */
export function playableId(id: string): string | null {
  if (id.length === 11) return id;
  const episode = /^MPED([\w-]{11})$/.exec(id);
  if (episode) return episode[1]!;
  return !id || PAGE_ID.test(id) ? null : id;
}

/** Where tapping an item goes; null for songs and videos, which play instead. */
export function hrefFor(item: Pick<MusicItem, 'kind' | 'id'>): string | null {
  switch (item.kind) {
    case 'album':
      return `/album/${encodeURIComponent(item.id)}`;
    case 'playlist':
      return `/playlist/${encodeURIComponent(item.id)}`;
    case 'spotify-playlist':
      return `/spotify/playlist/${encodeURIComponent(item.id)}`;
    case 'artist':
      return `/artist/${encodeURIComponent(item.id)}`;
    case 'podcast':
      return `/browse/${encodeURIComponent(item.id)}`;
    default:
      // GRIFFIN: an item of no known kind (or labelled a song) whose id is a page's opens it.
      return item.id && !playableId(item.id) ? browseHref({ browseId: item.id, params: null }) : null;
  }
}

export function artistHref(id: string | null): string | null {
  return id ? `/artist/${encodeURIComponent(id)}` : null;
}

export function albumHref(id: string | null): string | null {
  return id ? `/album/${encodeURIComponent(id)}` : null;
}

/** See All and mood/genre pages. Playlists open as playlists. */
export function browseHref(link: BrowseLink): string {
  if (/^(VL|PL|RD|OLAK5uy_)/.test(link.browseId)) return `/playlist/${encodeURIComponent(link.browseId)}`;
  if (link.browseId.startsWith('MPREb_')) return `/album/${encodeURIComponent(link.browseId)}`;
  if (link.browseId.startsWith('UC')) return `/artist/${encodeURIComponent(link.browseId)}`;
  const query = link.params ? `?params=${encodeURIComponent(link.params)}` : '';
  return `/browse/${encodeURIComponent(link.browseId)}${query}`;
}

export function formatDuration(seconds: number | null): string {
  // GRIFFIN: treat non-positive durations as unknown so cached/local 0 never renders "0:00"
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
