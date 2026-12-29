import { loadWholePlaylist, playlistCachedTracks } from '@/data/music/queries';
import type { ArtistRef, MusicItem, Track } from '@/data/music/types';
import { playableId } from './links';
import { musicCacheEpoch } from '@/extension/useYtAuth';
import type { QueueSource } from '@/playback/queue/timeline';
import { trackLog } from '@/playback/trackLog';
import { canExtendQueue, queueGeneration, usePlayer } from '@/state/player';

// GRIFFIN: upstream BitChord-PC ed2a212b + 51ab086b (a long playlist plays past its loaded pages)
let playlistFill: { id: string; run: () => void; end: () => void } | null = null;

/**
 * Feeds the queue the pages the list didn't have yet. Only for the whole loaded
 * list, in its own order unless shuffled: a sorted or filtered one is left as it
 * is. Ends for good once something else plays, a radio is stopped, the account changes, or the
 * list itself does: its next page then no longer follows what is queued. Waits while a
 * radio is on: one that fails puts the playlist's queue back.
 */
function keepPlaylistQueueFilled(context: ListContext, tracks: Track[], ordered: boolean): void {
  playlistFill?.end();
  playlistFill = null;
  const { source } = context;
  const { id } = source;
  if (source.type !== 'playlist' || !id || id.startsWith('spotify:')) return;
  const cached = playlistCachedTracks(id);
  if (!cached.length || tracks.length !== cached.length) return;
  if (ordered && cached.some((t, i) => tracks[i]?.videoId !== t.videoId)) return;

  // The song a failed radio left playing in the place of the list's last loaded one: the list goes on after it.
  let after: string | null = null;
  let held = false;
  const holds = ({ queue, index }: ReturnType<typeof usePlayer.getState>) =>
    index >= 0 && (queue[index]?.entryId === after || queue.slice(index).some((e) => e.tier === 'context' && e.source?.type === source.type && e.source.id === id));
  const holdsSource = () => !usePlayer.getState().radioActive && holds(usePlayer.getState());
  const generation = queueGeneration();
  const epoch = musicCacheEpoch();
  let edited = false;
  const wanted = () => !edited && generation === queueGeneration() && epoch === musicCacheEpoch() && canExtendQueue() && holdsSource();
  let fed = cached;
  const feed = (all: Track[]) => {
    edited ||= fed.some((t, i) => all[i]?.videoId !== t.videoId);
    if (!wanted() || all.length <= fed.length) return;
    if (usePlayer.getState().appendContextTracks(prepareTracks(all.slice(fed.length), context), source, fed.length, after)) fed = all;
  };
  const run = () => void loadWholePlaylist(id, wanted, feed);
  const unsubscribe = usePlayer.subscribe((now, before) => {
    if (!before.radioActive && now.radioActive) held = holds(before);
    if (!before.radioActive || now.radioActive) return;
    if (held && !holds(now) && canExtendQueue()) after = now.queue[now.index]?.entryId ?? null;
    // Pages that came while the radio loaded, then the rest.
    feed(playlistCachedTracks(id));
    run();
  });
  playlistFill = { id, run, end: unsubscribe };
  run();
}

/** A failed page of playlist [id] is asked for again: the queue playing it goes on from the last page it got. */
export function resumePlaylistFill(id: string): void {
  if (playlistFill?.id === id) playlistFill.run();
}

/** A shelf or search item as a queue track. */
export function toTrack(item: Track | MusicItem, fallbackArtwork?: string | null): Track {
  if ('videoId' in item) return item.thumbnail || !fallbackArtwork ? item : { ...item, thumbnail: fallbackArtwork };
  return {
    videoId: playableId(item.id) ?? item.id, // GRIFFIN: an episode's page id
    title: item.title,
    artists: item.artists,
    album: item.album,
    durationSec: item.durationSec,
    explicit: item.explicit,
    thumbnail: item.thumbnail ?? fallbackArtwork ?? null,
    index: null,
    plays: null,
    video: item.wide, // GRIFFIN: upstream BitChord-PC 4efe31d6
  };
}

/** One song on its own (Search, Home, a shelf): the queue is that song, then AutoPlay. */
export function playTrack(item: Track | MusicItem, fallbackArtwork?: string | null, source?: QueueSource) {
  const track = toTrack(item, fallbackArtwork);
  // GRIFFIN: an album, playlist or channel is no song: the player would ask YouTube for a video by that id.
  const videoId = playableId(track.videoId);
  if (!videoId) return trackLog.w('not a song or video; nothing to play', track.videoId);
  usePlayer.getState().playTrack(videoId === track.videoId ? track : { ...track, videoId }, source ?? { title: track.title, type: 'other' });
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
  // GRIFFIN: under Music Only the row playing goes by its original id in the list.
  const playing = [player.nowPlaying?.videoId, ...(player.nowPlaying?.aliasVideoIds ?? [])];
  const others = tracks.flatMap((t, i) => (playing.includes(t.videoId) ? [] : [i]));
  const start = others.length
    ? others[Math.floor(Math.random() * others.length)]!
    : Math.floor(Math.random() * tracks.length);
  player.playTracks(prepareTracks(tracks, context), start, context.source, rowsIn(context.list ?? tracks, tracks));
  keepPlaylistQueueFilled(context, tracks, false);
}
