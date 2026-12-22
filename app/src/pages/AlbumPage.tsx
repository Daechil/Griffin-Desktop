import { useMemo } from 'react';
import { useParams } from 'react-router';
import { AlbumActions, useTrackListControls } from '@/components/music/AlbumActions';
import { DetailHeader } from '@/components/music/DetailHeader';
import { playList, shuffleList } from '@/components/music/play';
import { Shelves } from '@/components/music/ShelfView';
import { LoadError, NeedsExtension } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { useAlbumMotion } from '@/data/apple/motionArt';
import { useAlbum, useYouTubeReady } from '@/data/music/queries';
import { useArtworkColor } from '@/lib/artworkColor';
import { usePageTint } from '@/lib/usePageTint';
import { AlbumSkeleton } from '@/skeletons/PageSkeletons';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { detailFooter } from './pageStyles';

/** An album (report §3): header, numbered tracks, footer, "more" shelves. */
export default function AlbumPage() {
  const t = useT();
  const id = decodeURIComponent(useParams().id ?? '');
  const { missing } = useYouTubeReady();
  const album = useAlbum(id);
  usePageTint(useArtworkColor(album.data?.thumbnail));
  const motion = useAlbumMotion(album.data?.title, album.data?.artists.map((a) => a.name).join(', '));
  const data = album.data;
  const numberedTracks = useMemo(
    () => (data?.tracks ?? []).map((track, i) => (track.index != null ? track : { ...track, index: i + 1 })),
    [data?.tracks],
  );
  const {
    searchOpen,
    searchQuery,
    normalizedQuery,
    sortOrder,
    sortedTracks,
    visibleTracks,
    playableTracks,
    setSortOrder,
    setSearchQuery,
    openSearch,
    closeSearch,
  } = useTrackListControls(numberedTracks);

  if (missing) return <NeedsExtension />;
  if (album.isError) return <LoadError error={album.error} onRetry={() => void album.refetch()} />;
  if (!data) return <AlbumSkeleton />;

  const artists = data.artists.map((a) => a.name).join(', ');
  // Album tracks carry no artist or artwork of their own; the queue credits the album's.
  const context = {
    source: { title: data.title, type: 'album' as const, id: data.id },
    list: numberedTracks, // GRIFFIN
    fallbackArtwork: data.thumbnail,
    fallbackArtists: data.artists,
  };

  return (
    <>
      <DetailHeader
        info={data}
        source={context.source}
        canPlay={sortedTracks.length > 0}
        motion={motion}
        onPlay={() => playList(sortedTracks, 0, context)}
        onShuffle={() => shuffleList(sortedTracks, context)}
        rightActions={
          <AlbumActions
            albumId={data.id}
            albumTitle={data.title}
            tracks={sortedTracks}
            context={context}
            sort={sortOrder}
            onChangeSort={setSortOrder}
            searchOpen={searchOpen}
            searchQuery={searchQuery}
            matchCount={visibleTracks.length}
            totalCount={sortedTracks.length}
            onOpenSearch={openSearch}
            onSearchChange={setSearchQuery}
            onCloseSearch={closeSearch}
          />
        }
      />
      {visibleTracks.length > 0 ? (
        <TrackList
          tracks={visibleTracks}
          list={numberedTracks}
          variant="album"
          fallbackArtwork={data.thumbnail}
          fallbackArtists={data.artists}
          source={context.source}
          onPlayTrack={
            normalizedQuery
              ? (track) => {
                  const index = playableTracks.findIndex(
                    (candidate) => candidate.videoId === track.videoId && candidate.index === track.index,
                  );
                  playList(playableTracks, Math.max(0, index), context);
                }
              : undefined
          }
        />
      ) : (
        <div className="mx-(--body-gutter) py-10 text-center type-body text-secondary">
          {/* GRIFFIN: render dedicated empty-album message unless an active non-empty filter query matched 0 tracks */}
          {normalizedQuery ? t('page.albumNoMatches', { query: searchQuery.trim() }) : t('page.albumNoTracks')}
        </div>
      )}
      <footer className={detailFooter}>
        <p>{data.subtitle}</p>
        <p>{data.meta}</p>
        {artists && <p>{artists}</p>}
      </footer>
      {data.more.length > 0 && (
        // "More By" and friends sit on the alternate shelf background (report §3, section--alternate).
        <div className="bg-shelf pb-5">
          <Shelves shelves={data.more} />
        </div>
      )}
    </>
  );
}
