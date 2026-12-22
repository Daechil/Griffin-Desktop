import { loadWholePlaylist, playlistCachedTracks } from '@/data/music/queries';
import type { ArtistRef, MusicItem, Track } from '@/data/music/types';
import type { QueueSource } from '@/playback/queue/timeline';
import { canExtendQueue, usePlayer } from '@/state/player';

// GRIFFIN: upstream BitChord-PC ed2a212b + 51ab086b (a long playlist plays past its loaded pages)
let playlistFill = 0;

/**
 * Feeds the queue the pages the list didn't have yet. Only for the whole loaded
 * list, in its own order unless shuffled: a sorted or filtered one is left as it
 * is. Stops once the listener plays something else.
 */
function keepPlaylistQueueFilled(context: ListContext, tracks: Track[], ordered: boolean): void {
  const token = ++playlistFill;
  const { source } = context;
  if (source.type !== 'playlist' || !source.id || source.id.startsWith('spotify:')) return;
  const cached = playlistCachedTracks(source.id);
  if (!cached.length || tracks.length !== cached.length) return;
  if (ordered && cached.some((t, i) => tracks[i]?.videoId !== t.videoId)) return;

  const holdsSource = () => {
    const { queue, index } = usePlayer.getState();
    return index >= 0 && queue.slice(index).some((e) => e.tier === 'context' && e.source?.type === source.type && e.source.id === source.id);
  };
  const wanted = () => token === playlistFill && canExtendQueue() && holdsSource();
  let fed = cached.length;
  void loadWholePlaylist(source.id, wanted, (all) => {
    if (!wanted() || all.length <= fed) return;
    const fresh = all.slice(fed);
    const firstRow = fed;
    fed = all.length;
    usePlayer.getState().appendContextTracks(prepareTracks(fresh, context), source, firstRow);
  });
}

/** A shelf or search item as a queue track. */
export function toTrack(item: Track | MusicItem, fallbackArtwork?: string | null): Track {
  if ('videoId' in item) return item.thumbnail || !fallbackArtwork ? item : { ...item, thumbnail: fallbackArtwork };
  return {
    videoId: item.id,
    title: item.title,
    artists: item.artists,
    album: item.album,
    durationSec: item.durationSec,
    explicit: item.explicit,
    thumbnail: item.thumbnail ?? fallbackArtwork ?? null,
    index: null,
    plays: null,
  };
}

/** One song on its own (Search, Home, a shelf): the queue is that song, then AutoPlay. */
export function playTrack(item: Track | MusicItem, fallbackArtwork?: string | null, source?: QueueSource) {
  const track = toTrack(item, fallbackArtwork);
  usePlayer.getState().playTrack(track, source ?? { title: track.title, type: 'other' });
}

export interface ListContext {
  source: QueueSource;
  /** GRIFFIN: the source's own list, when what is played or shown is that list sorted or filtered: the same track objects. */
  list?: Track[] | undefined;
  /** Album artwork, for tracks that have none of their own. */
  fallbackArtwork?: string | null | undefined;
  /** The album's artists, for tracks credited to nobody. */
  fallbackArtists?: ArtistRef[] | undefined;
}

export function prepareTrack(
  t: Track,
  { fallbackArtwork, fallbackArtists, source }: Partial<Pick<ListContext, 'fallbackArtwork' | 'fallbackArtists' | 'source'>>,
): Track {
  let track = toTrack(t, fallbackArtwork);
  if (!track.artists.length && fallbackArtists?.length) {
    track = { ...track, artists: fallbackArtists };
  }
  if (!track.album && source?.type === 'album' && source.id) {
    track = { ...track, album: { id: source.id, name: source.title } };
  }
  return track;
}

export function prepareTracks(
  tracks: Track[],
  context: Partial<Pick<ListContext, 'fallbackArtwork' | 'fallbackArtists' | 'source'>>,
): Track[] {
  return tracks.map((t) => prepareTrack(t, context));
}

/** GRIFFIN: where each of [tracks] is in [list]. */
export function rowsIn(list: Track[], tracks: Track[]): number[] {
  const at = new Map(list.map((track, i) => [track, i]));
  return tracks.map((track) => at.get(track) ?? -1);
}

/** An album, playlist or list of songs, from [startIndex]: the list becomes the queue's context. */
export function playList(tracks: Track[], startIndex: number, context: ListContext) {
  usePlayer.getState().playTracks(prepareTracks(tracks, context), startIndex, context.source, rowsIn(context.list ?? tracks, tracks));
  keepPlaylistQueueFilled(context, tracks, true);
}

/** The header's Shuffle: shuffle on, and the list from a random track (not the one already playing). */
export function shuffleList(tracks: Track[], context: ListContext) {
  if (!tracks.length) return;
  const player = usePlayer.getState();
  if (!player.shuffle) player.toggleShuffle();
  const playing = player.nowPlaying?.videoId;
  const others = tracks.flatMap((t, i) => (t.videoId !== playing ? [i] : []));
  const start = others.length
    ? others[Math.floor(Math.random() * others.length)]!
    : Math.floor(Math.random() * tracks.length);
  player.playTracks(prepareTracks(tracks, context), start, context.source, rowsIn(context.list ?? tracks, tracks));
  keepPlaylistQueueFilled(context, tracks, false);
}
