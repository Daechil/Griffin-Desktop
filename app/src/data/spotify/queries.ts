import { useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import type { SpotifyTrack } from '@bitchord/shared/bridge';
import type { Track } from '@/data/music/types';
import { useSpotifyAuth, useSpotifySignedIn } from '@/extension/useSpotifyAuth';
import { fetchSpotifyPlaylistInfo, fetchSpotifyPlaylists, fetchSpotifyTracks, matchToYouTube, pendingTrack } from './api';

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

/** How many tracks are looked up on YouTube Music at once (MainViewModel.SPOTIFY_MATCH_PARALLELISM). */
const MATCH_PARALLELISM = 6;

export interface SpotifyRows {
  status: 'loading' | 'ready' | 'error';
  error: unknown;
  /** Spotify's rows, each replaced by its YouTube Music song as the matches arrive. */
  rows: Track[];
  total: number;
  /** How many rows still wait on a match. */
  matching: number;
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
  state: SpotifyRows = { status: 'loading', error: null, rows: [], total: 0, matching: 0 };
  private source: SpotifyTrack[] = [];
  /** GRIFFIN: the rows looked up so far, by Spotify id: an answer finds its song wherever that is by now. */
  private readonly found = new Map<string, Track>();
  private readonly listeners = new Set<() => void>();
  private fetching = false;
  private readonly inFlight = new Set<string>();

  constructor(private readonly playlistId: string) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    this.start();
    return () => void this.listeners.delete(listener);
  };

  private emit(change: Partial<SpotifyRows>) {
    const rows = change.rows ?? this.state.rows;
    this.state = { ...this.state, ...change, matching: rows.filter((r) => r.unavailable === 'matching').length };
    this.listeners.forEach((l) => l());
  }

  /** GRIFFIN: reads the list again from its first page: it may have changed since, so old and new pages don't add up. */
  retry() {
    if (this.state.status !== 'error') return;
    // Songs that weren't found may just have failed to load; the ones that were are kept.
    for (const [id, row] of this.found) if (row.unavailable) this.found.delete(id);
    this.emit({ status: 'loading', error: null });
    this.start();
  }

  private start() {
    if (this.state.status === 'loading' && !this.fetching) {
      this.fetching = true;
      const onPage = (soFar: SpotifyTrack[], total: number) => {
        this.source = soFar;
        // Rows already matched keep their match; new ones join as pending. A copy each: a song that is
        // in the list twice is found by its own row.
        const rows = soFar.map((t) => ({ ...(this.found.get(t.id) ?? pendingTrack(t)) }));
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
    while (this.inFlight.size < MATCH_PARALLELISM && this.listeners.size > 0) {
      const index = this.state.rows.findIndex((r, i) => r.unavailable === 'matching' && !this.inFlight.has(this.source[i]!.id));
      if (index < 0) return;
      const track = this.source[index]!;
      this.inFlight.add(track.id);
      void matchToYouTube(track)
        .catch(() => null)
        .then((found) => {
          const row = found ?? pendingTrack(track, 'missing');
          this.found.set(track.id, row);
          this.emit({ rows: this.state.rows.map((r, i) => (this.source[i]!.id === track.id ? { ...row } : r)) });
        })
        .finally(() => {
          this.inFlight.delete(track.id);
          this.pump();
        });
    }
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
