import { useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import type { SpotifyTrack } from '@bitchord/shared/bridge';
import type { Track } from '@/data/music/types';
import { useSpotifyAuth, useSpotifySignedIn } from '@/extension/useSpotifyAuth';
import {
  fetchSpotifyPlaylistInfo,
  fetchSpotifyPlaylists,
  fetchSpotifyTracks,
  isSearchRefused,
  knownMatch,
  matchToYouTube,
  pendingTrack,
} from './api';

export function useSpotifyPlaylists() {
  const signedIn = useSpotifySignedIn();
  return useQuery({
    queryKey: ['spotify', 'data', 'playlists'],
    queryFn: fetchSpotifyPlaylists,
    enabled: signedIn,
    staleTime: 5 * 60_000,
  });
}

export function useSpotifyPlaylistInfo(playlistId: string) {
  const signedIn = useSpotifySignedIn();
  return useQuery({
    queryKey: ['spotify', 'data', 'playlist', playlistId],
    queryFn: () => fetchSpotifyPlaylistInfo(playlistId),
    enabled: signedIn && !!playlistId,
    staleTime: 5 * 60_000,
  });
}

/**
 * How many tracks are looked up on YouTube Music at once.
 * GRIFFIN: 2, started half a second apart, where upstream runs 6 with no pause: YouTube refused (403) a
 * burst of about twenty. Its limit isn't published; these are careful guesses.
 */
const MATCH_PARALLELISM = 2;
const MATCH_SPACING_MS = 500;
/** When the last lookup started, in whichever playlist. */
let lastLookupAt = -Infinity;

export interface SpotifyRows {
  status: 'loading' | 'ready' | 'error';
  error: unknown;
  /** Spotify's rows, each replaced by its YouTube Music song as the matches arrive. */
  rows: Track[];
  total: number;
  /** How many rows still wait on a match. */
  matching: number;
  /** GRIFFIN: how many rows couldn't be checked: not known to be missing, and looked up again by retry(). */
  unsettled: number;
}

/**
 * One playlist's rows and their matches (MainViewModel.openSpotifyPage). The
 * rows go up as soon as they are read, marked as still matching, and are
 * swapped in place as their YouTube Music songs are found. Kept per playlist
 * for the session, like the phone's hoisted page state, so going back to a
 * playlist doesn't look everything up again; matching pauses while nobody is
 * looking and resumes where it stopped.
 */
class PlaylistJob {
  state: SpotifyRows = { status: 'loading', error: null, rows: [], total: 0, matching: 0, unsettled: 0 };
  private source: SpotifyTrack[] = [];
  /** GRIFFIN: the rows looked up so far, by Spotify id: an answer finds its song wherever that is by now. */
  private readonly found = new Map<string, Track>();
  private readonly listeners = new Set<() => void>();
  private fetching = false;
  private readonly inFlight = new Map<string, AbortController>();
  /** GRIFFIN: YouTube refused a search: no more of them until retry(). */
  private refused = false;
  private nextLookup: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly playlistId: string) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.pause();
    };
  };

  /** GRIFFIN: nobody is looking: the searches still out are dropped, and their rows wait for the next visit. */
  private pause() {
    clearTimeout(this.nextLookup);
    this.nextLookup = undefined;
    for (const lookup of this.inFlight.values()) lookup.abort();
    this.inFlight.clear();
  }

  private emit(change: Partial<SpotifyRows>) {
    const rows = change.rows ?? this.state.rows;
    const count = (kind: Track['unavailable']) => rows.filter((r) => r.unavailable === kind).length;
    this.state = { ...this.state, ...change, matching: count('matching'), unsettled: count('unsettled') };
    this.listeners.forEach((l) => l());
  }

  /**
   * GRIFFIN: looks the unsettled songs up again, and only those. A list that failed is also read again from
   * its first page (it may have changed since, so old and new pages don't add up), missing songs included.
   */
  retry() {
    const reread = this.state.status === 'error';
    for (const [id, row] of this.found) if (row.unavailable === 'unsettled' || (reread && row.unavailable)) this.found.delete(id);
    this.refused = false;
    const rows = this.state.rows.map((r) => (r.unavailable === 'unsettled' ? { ...r, unavailable: 'matching' as const } : r));
    this.emit(reread ? { status: 'loading', error: null, rows } : { rows });
    this.start();
  }

  /** GRIFFIN: after a refusal, a row nobody is looking up is unsettled. */
  private settle(row: Track, id: string): Track {
    const waiting = row.unavailable === 'matching' && !this.inFlight.has(id);
    return this.refused && waiting ? { ...row, unavailable: 'unsettled' } : row;
  }

  private start() {
    if (this.state.status === 'loading' && !this.fetching) {
      this.fetching = true;
      const onPage = (soFar: SpotifyTrack[], total: number) => {
        this.source = soFar;
        // Rows already matched keep their match; new ones join as pending. A copy each: a song that is
        // in the list twice is found by its own row.
        const rows = soFar.map((t) => this.settle({ ...(this.found.get(t.id) ?? knownMatch(t) ?? pendingTrack(t)) }, t.id));
        this.emit({ rows, total });
        this.pump();
      };
      // GRIFFIN: a later page that fails is an error too, with the rows so far kept: the list isn't whole.
      fetchSpotifyTracks(this.playlistId, onPage)
        .then(
          () => this.emit({ status: 'ready' }),
          (error: unknown) => this.emit({ status: 'error', error }),
        )
        .finally(() => (this.fetching = false));
    }
    this.pump();
  }

  /** Keeps up to MATCH_PARALLELISM lookups going, in order, while someone is looking. */
  private pump() {
    while (!this.refused && this.inFlight.size < MATCH_PARALLELISM && this.listeners.size > 0) {
      const index = this.state.rows.findIndex((r, i) => r.unavailable === 'matching' && !this.inFlight.has(this.source[i]!.id));
      if (index < 0) return;
      const wait = lastLookupAt + MATCH_SPACING_MS - performance.now();
      if (wait > 0) {
        this.nextLookup ??= setTimeout(() => {
          this.nextLookup = undefined;
          this.pump();
        }, wait);
        return;
      }
      lastLookupAt = performance.now();
      void this.lookUp(this.source[index]!);
    }
  }

  /** GRIFFIN: a search that failed leaves its song unsettled: only one that was answered says it is missing. */
  private async lookUp(track: SpotifyTrack) {
    const lookup = new AbortController();
    this.inFlight.set(track.id, lookup);
    let row: Track;
    let refused = false;
    try {
      row = (await matchToYouTube(track, lookup.signal)) ?? pendingTrack(track, 'missing');
    } catch (error) {
      row = pendingTrack(track, 'unsettled');
      refused = isSearchRefused(error);
    }
    if (this.inFlight.get(track.id) !== lookup) return; // pause() dropped it.
    this.inFlight.delete(track.id);
    if (refused) this.refused = true;
    this.found.set(track.id, row);
    this.emit({
      rows: this.state.rows.map((r, i) => {
        const id = this.source[i]!.id;
        return id === track.id ? { ...row } : this.settle(r, id);
      }),
    });
    this.pump();
  }
}

const jobs = new Map<string, PlaylistJob>();

/** Per account and playlist: another account's rows are never shown. */
export function useSpotifyRows(playlistId: string): SpotifyRows & { retry: () => void } {
  const auth = useSpotifyAuth();
  const account = auth.state === 'ready' && auth.auth.signedIn ? (auth.auth.user?.name ?? '?') : null;
  const key = `${account}|${playlistId}`;
  let job = jobs.get(key);
  if (!job) {
    job = new PlaylistJob(playlistId);
    jobs.set(key, job);
  }
  const current = job;
  const state = useSyncExternalStore(account ? current.subscribe : noSubscribe, () => current.state);
  return { ...state, retry: () => current.retry() };
}

const noSubscribe = () => () => undefined;
