import { useEffect, useRef } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { Shelves, TrackShelf } from '@/components/music/ShelfView';
import { isInnertubeParserError, LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { useHome, useLibrary, useYouTubeReady } from '@/data/music/queries';
import type { Track } from '@/data/music/types';
// GRIFFIN: never leave the body blank when no shelf is usable.
import { EmptyFeed } from '@/griffin/EmptyFeed';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { HomeSkeleton } from '@/skeletons/PageSkeletons';
import { ShelfSkeleton } from '@/skeletons/ShelfSkeleton';

const RECENT_LIMIT = 20;

/**
 * The account's listening history, newest first, one row per song
 * (YtMusicRepository.recentlyPlayed): the first 20, signed in only. The same
 * query as Library's Recently Played, so either page warms the other.
 */
function useRecentlyPlayed(): Track[] {
  const history = useLibrary('recent');
  const first = history.data?.pages[0]?.data.tracks ?? [];
  const seen = new Set<string>();
  return first.filter((t) => !seen.has(t.videoId) && seen.add(t.videoId)).slice(0, RECENT_LIMIT);
}

/** YouTube Music's home feed, as Apple's Home: shelf after shelf, more as you scroll. */
export default function HomePage() {
  const t = useT();
  const { missing } = useYouTubeReady();
  const home = useHome();
  const recent = useRecentlyPlayed();
  const sentinel = useRef<HTMLDivElement>(null);

  // Loads the next shelves before the bottom comes into view; after a failed
  // page it waits for Try Again rather than retrying on every scroll.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !home.hasNextPage || home.isFetchNextPageError) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting && !home.isFetchingNextPage) void home.fetchNextPage();
      },
      { root: document.getElementById('scrollable-page'), rootMargin: '600px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [home.hasNextPage, home.isFetchingNextPage, home.isFetchNextPageError, home.fetchNextPage]);

  if (missing) {
    return (
      <>
        <PageHeader title={t('nav.home')} />
        <NeedsExtension />
      </>
    );
  }
  // Only a failed first page replaces the feed; a later one is shown under it.
  if (home.isError && !home.data) {
    // GRIFFIN: wrap raw InnerTube/youtubei.js parser exceptions on /home with a localized user-friendly message.
    const detail = isInnertubeParserError(home.error) ? t('states.homeFeedLoadError') : undefined;
    return (
      <>
        <PageHeader title={t('nav.home')} />
        <LoadError error={home.error} detail={detail} onRetry={() => void home.refetch()} />
      </>
    );
  }
  if (!home.data) return <HomeSkeleton />;

  const recentTitle = t('nav.recent');
  const recentSource = { title: recentTitle, type: 'home' as const };

  // YouTube's feed can carry its own, older Recently Played; the history wins, as on the phone.
  // GRIFFIN: matched by what YouTube calls its shelf, not by our name for ours.
  const youtubeRecent = ['recently played', '최근 재생', recentTitle.toLowerCase()]; // GRIFFIN: old words
  const shelves = home.data.pages
    .flatMap((page) => page.data)
    .filter((shelf) => {
      const normalized = shelf.title.trim().toLowerCase();
      return !(recent.length > 0 && youtubeRecent.includes(normalized));
    });
  // GRIFFIN: an empty page with a continuation isn't final; the sentinel below asks for the next one.
  const empty = shelves.length === 0;
  const awaitingMore = empty && (home.isFetchingNextPage || (home.hasNextPage && !home.isFetchNextPageError));
  return (
    <>
      <PageHeader title={t('nav.home')} />
      {recent.length > 0 && <TrackShelf title={recentTitle} to="/library/recent" tracks={recent} source={recentSource} />}
      <Shelves shelves={shelves} />
      {empty && !awaitingMore && (
        <EmptyFeed
          pending={home.isFetching}
          skeleton={<ShelfSkeleton kind="square" />}
          failed={home.isFetchNextPageError}
          onRetry={() => void (home.isFetchNextPageError ? home.fetchNextPage() : home.refetch())}
        />
      )}
      <div ref={sentinel} />
      {(home.isFetchingNextPage || awaitingMore) && <ShelfSkeleton kind="square" />}
      {!empty && home.isFetchNextPageError && <LoadMoreError onRetry={() => void home.fetchNextPage()} />}
    </>
  );
}
