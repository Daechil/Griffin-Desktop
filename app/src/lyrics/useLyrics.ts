import { useQuery } from '@tanstack/react-query';
import { create } from 'zustand';
import { lookupCredits } from '@/data/music/credits';
import { usePlayer } from '@/state/player';
import { queryClient } from '@/lib/queryClient';
import { onGranted } from './http';
import { forgetLyrics, lookupLyrics, type LyricsResult, type SourceState } from './repository';
import { useLyricsSettings } from './settings';
import type { LyricsSourceId } from './sources';
import { useDownloads } from '@/playback/downloadedStore';
import { videoPair } from '@/griffin/lyricsSync/videoPair'; // GRIFFIN: a music video's words

/** Per track: the provider the user picked in the panel, and how each provider's search went. */
interface LyricsUi {
  picked: Record<string, LyricsSourceId>;
  states: Record<string, Partial<Record<LyricsSourceId, SourceState>>>;
  pick: (videoId: string, source: LyricsSourceId | null) => void;
}

export const useLyricsUi = create<LyricsUi>()((set) => ({
  picked: {},
  states: {},
  pick: (videoId, source) =>
    set((s) => {
      const picked = { ...s.picked };
      if (source) picked[videoId] = source;
      else delete picked[videoId];
      return { picked };
    }),
}));

// A host the extension was refused for has been allowed: ask again.
onGranted(() => {
  forgetLyrics();
  void queryClient.invalidateQueries({ queryKey: ['lyrics'] });
});

function reportState(videoId: string, source: LyricsSourceId, state: SourceState) {
  useLyricsUi.setState((s) => ({ states: { ...s.states, [videoId]: { ...s.states[videoId], [source]: state } } }));
}

/** The playing track's lyrics, from the provider chain or the provider picked for it. */
export function useLyrics() {
  const videoId = usePlayer((s) => s.nowPlaying?.videoId ?? null);
  // GRIFFIN: a Music Only row is looked up as its catalogue song; the video's credits are only shown.
  const track = usePlayer((s) => s.queue[s.index]?.track ?? null);
  const credits = track?.matchAs && track.videoId === videoId ? lookupCredits(track) : null;
  const shownTitle = usePlayer((s) => s.nowPlaying?.title ?? '');
  const shownArtist = usePlayer((s) => s.nowPlaying?.artist ?? '');
  const title = credits?.title || shownTitle;
  const artist = credits?.artist || shownArtist;
  const album = credits ? credits.album : (track?.album?.name ?? null);
  // GRIFFIN: part of the key: a length that is only known once the song loads picks between two versions.
  const durationSec = usePlayer((s) => s.queue[s.index]?.track.durationSec || s.nowPlaying?.durationSec || 0);
  const only = useLyricsUi((s) => (videoId ? s.picked[videoId] : undefined));
  const songAudio = usePlayer((s) => s.nowPlaying?.videoId === videoId && s.nowPlaying?.stream?.mode === 'addon'); // GRIFFIN: not the video's own sound
  const pair = videoPair(track, videoId, durationSec, { only, songAudio }); // GRIFFIN: a video is found through its paired song
  const downloadedPath = useDownloads((s) => (videoId ? (s.downloaded[videoId] ?? null) : null));
  const order = useLyricsSettings((s) => s.order.filter((id) => !s.disabled.includes(id)).join(','));
  const preferSyllables = useLyricsSettings((s) => s.preferSyllables);

  return useQuery<LyricsResult | null>({
    queryKey: ['lyrics', videoId, title, artist, album, durationSec, only ?? null, downloadedPath, order, preferSyllables, ...(pair.throughSong ? ['through-song'] : [])], // GRIFFIN: the last
    enabled: !!videoId && !!title,
    staleTime: Infinity,
    gcTime: 30 * 60_000,
    retry: false,
    queryFn: () =>
      lookupLyrics(
        {
          videoId: videoId!,
          title,
          artist,
          durationMs: Math.round(durationSec * 1000),
          album,
          ...pair, // GRIFFIN
        },
        { ...(only && { only }), onSource: (source, state) => reportState(videoId!, source, state) },
      ),
  });
}
