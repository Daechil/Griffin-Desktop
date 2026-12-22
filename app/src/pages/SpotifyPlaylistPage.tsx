import { useMutation } from '@tanstack/react-query';
import { ListPlus } from 'lucide-react';
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { AlbumActions, spotifyPlaylistShareUrl, useTrackListControls } from '@/components/music/AlbumActions';
import { DetailHeader, detailButton } from '@/components/music/DetailHeader';
import { playList, shuffleList } from '@/components/music/play';
import { EmptyState, LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { createPlaylist } from '@/data/music/api';
import { useSignedIn } from '@/data/music/queries';
import type { HeaderInfo } from '@/data/music/types';
import { useSpotifyPlaylistInfo, useSpotifyRows } from '@/data/spotify/queries';
import { useExtension } from '@/extension/useExtension';
import { useSpotifySignedIn } from '@/extension/useSpotifyAuth';
import { useArtworkColor } from '@/lib/artworkColor';
import { usePageTint } from '@/lib/usePageTint';
import { PlaylistSkeleton } from '@/skeletons/PageSkeletons';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { detailFooter } from './pageStyles';

/**
 * A Spotify playlist as an ordinary playlist page (MainViewModel.openSpotifyPage):
 * Spotify's rows go up at once, each swapped for its YouTube Music song as the
 * match arrives. Import keeps the result as a YouTube Music playlist
 * (SpotifyImportAlert), with the songs that found nothing left out and named.
 */
export default function SpotifyPlaylistPage() {
  const id = decodeURIComponent(useParams().id ?? '');
  return <SpotifyPlaylist key={id} id={id} />;
}

function SpotifyPlaylist({ id }: { id: string }) {
  const t = useT();
  const extension = useExtension();
  const signedIn = useSpotifySignedIn();
  const info = useSpotifyPlaylistInfo(id);
  const rows = useSpotifyRows(id);
  usePageTint(useArtworkColor(info.data?.imageUrl));
  const controls = useTrackListControls(rows.rows);

  if (extension.state === 'missing') return <NeedsExtension what={t('spotify.needsExtensionWhat')} />;
  if (!signedIn) return <EmptyState title={t('spotify.signInTitle')} detail={t('spotify.signInSidebarDetail')} />;
  if (rows.status === 'error' && !rows.rows.length) return <LoadError error={rows.error} onRetry={rows.retry} />;
  if (!info.data || (rows.status === 'loading' && !rows.rows.length)) return <PlaylistSkeleton />;

  const playable = controls.playableTracks;
  const missing = rows.rows.filter((t) => t.unavailable === 'missing');
  const total = Math.max(rows.total, info.data.total);
  const meta = [
    total === 1 ? t('count.songOne', { count: total }) : t('count.songs', { count: total }),
    rows.matching > 0 ? t('spotify.matchingProgress', { done: rows.rows.length - rows.matching, total: rows.rows.length }) : null,
    rows.matching === 0 && missing.length > 0 ? t('spotify.notOnYt', { count: missing.length }) : null,
  ]
    .filter(Boolean)
    .join(' • ');
  const headerInfo: HeaderInfo = {
    title: info.data.name,
    subtitle: t('kind.spotify-playlist'),
    meta,
    description: null,
    thumbnail: info.data.imageUrl,
    artists: info.data.owner ? [{ name: info.data.owner, id: null }] : [],
    explicit: false,
    library: null,
  };
  // GRIFFIN: whole-list actions wait for every page and every match.
  const failed = rows.status === 'error';
  const incomplete = failed
    ? { reason: t('states.loadMoreError'), onRetry: rows.retry }
    : rows.status === 'loading' || rows.matching > 0
      ? { reason: t('page.playlistLoadingMore') }
      : null;
  const context = { source: { title: info.data.name, type: 'playlist' as const, id: `spotify:${id}` }, list: rows.rows };

  return (
    <>
      <DetailHeader
        info={headerInfo}
        source={context.source}
        canPlay={playable.length > 0 && (controls.sortOrder === 'default' || !incomplete)}
        onPlay={() => playList(playable, 0, context)}
        onShuffle={() => shuffleList(playable, context)}
        extra={<ImportButton title={info.data.name} videoIds={playable.map((t) => t.videoId)} waiting={incomplete && (failed ? incomplete.reason : t('spotify.importMatching'))} />}
        rightActions={
          <AlbumActions
            albumId={`spotify:${id}`}
            albumTitle={info.data.name}
            tracks={controls.sortedTracks}
            context={context}
            sort={controls.sortOrder}
            onChangeSort={controls.setSortOrder}
            searchOpen={controls.searchOpen}
            searchQuery={controls.searchQuery}
            matchCount={controls.visibleTracks.length}
            totalCount={controls.sortedTracks.length}
            onOpenSearch={controls.openSearch}
            onSearchChange={controls.setSearchQuery}
            onCloseSearch={controls.closeSearch}
            kind="playlist"
            shareUrl={spotifyPlaylistShareUrl(id)}
            incomplete={incomplete}
          />
        }
      />
      {controls.visibleTracks.length > 0 || !controls.normalizedQuery ? (
        <TrackList
          tracks={controls.visibleTracks}
          list={rows.rows}
          variant="playlist"
          source={context.source}
          onPlayTrack={
            controls.normalizedQuery
              ? (track) => playList(playable, Math.max(0, playable.indexOf(track)), context)
              : undefined
          }
        />
      ) : (
        <div className="mx-(--body-gutter) py-10 text-center type-body text-secondary">
          {t('page.albumNoMatches', { query: controls.searchQuery.trim() })}
        </div>
      )}
      {failed && <LoadMoreError onRetry={rows.retry} />}
      <footer className={detailFooter}>
        <p>{t('spotify.footer')}</p>
      </footer>
    </>
  );
}

/** Keeps the matched songs as a private YouTube Music playlist; asks once before writing to the account. */
function ImportButton({ title, videoIds, waiting }: { title: string; videoIds: string[]; waiting: string | null }) {
  const t = useT();
  const ytSignedIn = useSignedIn();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const create = useMutation({
    mutationFn: () => createPlaylist(title, videoIds, t('spotify.importDesc')),
    onSuccess: (playlistId) => navigate(`/playlist/${encodeURIComponent(`VL${playlistId}`)}`),
  });
  if (!ytSignedIn) return null;
  const label = waiting
    ? waiting
    : create.isPending
      ? t('spotify.importing')
      : create.isError
        ? t('spotify.importFailed')
        : confirming
          ? t('spotify.importConfirm', { count: videoIds.length })
          : t('spotify.import');
  return (
    <button
      className={confirming ? detailButton.pill : detailButton.circle}
      aria-label={label}
      title={label}
      disabled={!!waiting || !videoIds.length || create.isPending}
      onClick={() => (confirming ? (setConfirming(false), create.mutate()) : setConfirming(true))}
      onBlur={() => setConfirming(false)}
    >
      <ListPlus size={18} strokeWidth={2.2} />
      {confirming && <span>{t('spotify.makePlaylist')}</span>}
    </button>
  );
}
