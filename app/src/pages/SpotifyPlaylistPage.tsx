import { useMutation } from '@tanstack/react-query';
import { ListPlus } from 'lucide-react';
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { Dialog, DialogButton } from '@/components/Dialog';
import { AlbumActions, spotifyPlaylistShareUrl, useTrackListControls } from '@/components/music/AlbumActions';
import { DetailHeader, detailButton } from '@/components/music/DetailHeader';
import { playList, shuffleList } from '@/components/music/play';
import { EmptyState, LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { createPlaylist } from '@/data/music/api';
import { showSavedPlaylist, useSignedIn } from '@/data/music/queries';
import type { HeaderInfo, Track } from '@/data/music/types';
import { useSpotifyPlaylistInfo, useSpotifyRows } from '@/data/spotify/queries';
import { useExtension } from '@/extension/useExtension';
import { useSpotifySignedIn } from '@/extension/useSpotifyAuth';
import { useArtworkColor } from '@/lib/artworkColor';
import { usePageTint } from '@/lib/usePageTint';
import { PlaylistSkeleton } from '@/skeletons/PageSkeletons';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { Tip } from '@/griffin/guide/tips';
import { detailFooter } from './pageStyles';

/**
 * A Spotify playlist as an ordinary playlist page (MainViewModel.openSpotifyPage):
 * Spotify's rows go up at once, each swapped for its YouTube Music song as the
 * match arrives. Import keeps the result as a YouTube Music playlist
 * (SpotifyImportAlert), with the songs that found nothing left out and counted.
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
  const missing = rows.rows.filter((t) => t.unavailable === 'missing').length;
  const total = Math.max(rows.total, info.data.total);
  const meta = [
    total === 1 ? t('count.songOne', { count: total }) : t('count.songs', { count: total }),
    rows.matching > 0 ? t('spotify.matchingProgress', { done: rows.rows.length - rows.matching, total: rows.rows.length }) : null,
    rows.matching === 0 && missing > 0 ? t('spotify.notOnYt', { count: missing }) : null,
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
        extra={
          <ImportButton
            title={info.data.name}
            tracks={playable}
            thumbnail={info.data.imageUrl}
            missing={missing}
            unsettled={rows.unsettled}
            onResume={rows.retry}
            waiting={incomplete && (failed ? incomplete.reason : t('spotify.importMatching'))}
          />
        }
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
      {/* GRIFFIN: one-time tip */}
      <div className="mx-(--body-gutter)">
        <Tip id="spotify_playlist" when={missing > 0} title={t('tip.spotify.title')} text={t('tip.spotify.text')} />
      </div>
      {/* GRIFFIN: songs whose search failed aren't "not on YouTube Music": they can be looked up again. */}
      {rows.matching === 0 && rows.unsettled > 0 && (
        <p className="mx-(--body-gutter) mb-4 type-callout text-secondary" role="status">
          {t('spotify.unsettled', { count: rows.unsettled })} ·{' '}
          <button className="type-callout-emphasized text-key" onClick={rows.retry}>
            {t('spotify.resume')}
          </button>
        </p>
      )}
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
function ImportButton({
  title,
  tracks,
  thumbnail,
  missing,
  unsettled,
  onResume,
  waiting,
}: {
  title: string;
  tracks: Track[];
  thumbnail: string | null;
  missing: number;
  unsettled: number;
  onResume: () => void;
  waiting: string | null;
}) {
  const t = useT();
  const ytSignedIn = useSignedIn();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const create = useMutation({
    // GRIFFIN: the songs saved go with it: the page opens on them, not on YouTube's first, empty answer.
    mutationFn: async (saved: Track[]) => ({
      saved,
      id: `VL${await createPlaylist(title, saved.map((track) => track.videoId), t('spotify.importDesc'))}`,
    }),
    onSuccess: ({ saved, id }) => {
      void showSavedPlaylist({
        id,
        title,
        subtitle: t('kind.playlist'),
        meta: saved.length === 1 ? t('count.songOne', { count: 1 }) : t('count.songs', { count: saved.length }),
        description: t('spotify.importDesc'),
        thumbnail,
        artists: [],
        explicit: false,
        library: null,
        tracks: saved,
      });
      navigate(`/playlist/${encodeURIComponent(id)}`);
    },
  });
  if (!ytSignedIn) return null;
  const label = waiting
    ? waiting
    : create.isPending
      ? t('spotify.importing')
      : create.isError
        ? t('spotify.importFailed')
        : t('spotify.import');
  const close = () => setConfirming(false);
  const save = () => {
    close();
    create.mutate(tracks);
  };
  // GRIFFIN: a dialog in place of upstream's second click, whose question was only a tooltip: it says what
  // is left out, and offers to keep looking first while songs are unchecked.
  return (
    <>
      <button
        className={detailButton.circle}
        aria-label={label}
        title={label}
        disabled={!!waiting || !tracks.length || create.isPending}
        onClick={() => setConfirming(true)}
      >
        <ListPlus size={18} strokeWidth={2.2} />
      </button>
      {confirming && (
        <Dialog
          role="alertdialog"
          title={t('spotify.importConfirm', { count: tracks.length })}
          description={
            <>
              {missing === 0 && unsettled === 0 && <p>{t('spotify.importAll')}</p>}
              {missing > 0 && <p>{t('spotify.importMissing', { count: missing })}</p>}
              {unsettled > 0 && <p>{t('spotify.importUnsettled', { count: unsettled })}</p>}
            </>
          }
          onClose={close}
          actions={
            <>
              <DialogButton onClick={close}>{t('common.cancel')}</DialogButton>
              {unsettled > 0 ? (
                <>
                  <DialogButton onClick={save}>{t('spotify.saveFound')}</DialogButton>
                  <DialogButton
                    tone="primary"
                    autoFocus
                    onClick={() => {
                      close();
                      onResume();
                    }}
                  >
                    {t('spotify.resume')}
                  </DialogButton>
                </>
              ) : (
                <DialogButton tone="primary" autoFocus onClick={save}>
                  {t('spotify.makePlaylist')}
                </DialogButton>
              )}
            </>
          }
        />
      )}
    </>
  );
}
