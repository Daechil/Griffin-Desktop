import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router';
import { AlbumActions, playlistShareUrl, useTrackListControls } from '@/components/music/AlbumActions';
import { DetailHeader } from '@/components/music/DetailHeader';
import { playList, resumePlaylistFill, shuffleList } from '@/components/music/play';
import { LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { loadWholePlaylist, PLAYLIST_PAGE_LIMIT, usePlaylist, useYouTubeReady } from '@/data/music/queries';
import { useArtworkColor } from '@/lib/artworkColor';
import { usePageTint } from '@/lib/usePageTint';
import { PlaylistSkeleton } from '@/skeletons/PageSkeletons';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { detailFooter } from './pageStyles';

/** A playlist (report §14): header, then the artwork track list, loading on as you scroll. */
export default function PlaylistPage() {
  const id = decodeURIComponent(useParams().id ?? '');
  // GRIFFIN: keyed, so one playlist's sort and search don't carry over to the next.
  return <Playlist key={id} id={id} />;
}

function Playlist({ id }: { id: string }) {
  const t = useT();
  const { missing } = useYouTubeReady();
  const playlist = usePlaylist(id);
  const header = playlist.data?.pages[0]?.header ?? null;
  usePageTint(useArtworkColor(header?.thumbnail));

  // GRIFFIN: upstream BitChord-PC ba3f00b3 + ed2a212b (sort, search, menu; the whole list when they need it)
  const loaded = useMemo(() => playlist.data?.pages.flatMap((page) => page.tracks) ?? [], [playlist.data?.pages]);
  const controls = useTrackListControls(loaded);
  const [menuOpen, setMenuOpen] = useState(false);

  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = playlist;
  const onNearEnd = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  const sorted = controls.sortOrder !== 'default';
  const needsAll = sorted || controls.searchOpen || menuOpen;
  // Past the limit the list is only ever read by scrolling: what's there is then all there is to sort or search.
  const capped = hasNextPage && (playlist.data?.pages.length ?? 0) >= PLAYLIST_PAGE_LIMIT;
  const loadingAll = needsAll && hasNextPage && !isFetchNextPageError && !capped;
  useEffect(() => {
    if (!loadingAll) return;
    let active = true;
    void loadWholePlaylist(id, () => active);
    return () => {
      active = false;
    };
  }, [id, loadingAll]);

  if (missing) return <NeedsExtension />;
  if (playlist.isError && !playlist.data) return <LoadError error={playlist.error} onRetry={() => void playlist.refetch()} />;
  if (!playlist.data || !header) return <PlaylistSkeleton />;

  const context = { source: { title: header.title, type: 'playlist' as const, id }, list: loaded };
  const retry = () => {
    void fetchNextPage();
    resumePlaylistFill(id);
  };
  const incomplete = !hasNextPage
    ? null
    : isFetchNextPageError
      ? { reason: t('states.loadMoreError'), onRetry: retry }
      : { reason: t(capped ? 'page.playlistPartial' : 'page.playlistLoadingMore') };
  // A sorted list is only right once it is whole: hold it rather than play or show part of it.
  const sorting = sorted && hasNextPage && !capped;
  return (
    <>
      <DetailHeader
        info={header}
        source={context.source}
        canPlay={!sorting && controls.playableTracks.length > 0}
        onPlay={() => playList(controls.sortedTracks, 0, context)}
        onShuffle={() => shuffleList(controls.sortedTracks, context)}
        rightActions={
          <AlbumActions
            albumId={id}
            albumTitle={header.title}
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
            shareUrl={playlistShareUrl(id)}
            incomplete={incomplete}
            onMenuOpenChange={setMenuOpen}
          />
        }
      />
      {sorting ? (
        !isFetchNextPageError && (
          <div className="flex justify-center py-5 type-callout text-secondary" role="status">
            {t('page.playlistLoadingMore')}
          </div>
        )
      ) : controls.visibleTracks.length > 0 || !controls.normalizedQuery ? (
        <TrackList
          tracks={controls.visibleTracks}
          list={loaded}
          variant="playlist"
          onNearEnd={needsAll ? undefined : onNearEnd}
          source={context.source}
          onPlayTrack={
            controls.normalizedQuery
              ? (track) => playList(controls.playableTracks, Math.max(0, controls.playableTracks.indexOf(track)), context)
              : undefined
          }
        />
      ) : (
        (!hasNextPage || capped) && (
          <div className="mx-(--body-gutter) py-10 text-center type-body text-secondary">
            {t('page.albumNoMatches', { query: controls.searchQuery.trim() })}
          </div>
        )
      )}
      {isFetchingNextPage && !sorting && <div className="flex justify-center py-5 type-callout text-secondary">{t('page.playlistLoadingMore')}</div>}
      {needsAll && capped && !isFetchNextPageError && (
        <div className="flex justify-center py-5 type-callout text-secondary" role="status">
          {t('page.playlistPartial')}
        </div>
      )}
      {isFetchNextPageError && <LoadMoreError onRetry={retry} />}
      <footer className={detailFooter}>
        <p>{header.meta}</p>
      </footer>
    </>
  );
}
