import { PageHeader } from '@/components/PageHeader';
import { Shelves } from '@/components/music/ShelfView';
import { LoadError, NeedsExtension } from '@/components/music/States';
import { useExplore, useYouTubeReady } from '@/data/music/queries';
// GRIFFIN: never leave the body blank when no shelf is usable.
import { EmptyFeed } from '@/griffin/EmptyFeed';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { NewSkeleton } from '@/skeletons/PageSkeletons';
import { ShelfSkeleton } from '@/skeletons/ShelfSkeleton';

/** New: YouTube Music's Explore (new albums and singles, trending, new videos). */
export default function NewPage() {
  const t = useT();
  const { missing } = useYouTubeReady();
  const explore = useExplore();

  if (missing) {
    return (
      <>
        <PageHeader title={t('nav.new')} />
        <NeedsExtension />
      </>
    );
  }
  if (explore.isError) {
    return (
      <>
        <PageHeader title={t('nav.new')} />
        <LoadError error={explore.error} onRetry={() => void explore.refetch()} />
      </>
    );
  }
  if (!explore.data) return <NewSkeleton />;
  return (
    <>
      <PageHeader title={t('nav.new')} />
      <Shelves shelves={explore.data} />
      {explore.data.length === 0 && (
        <EmptyFeed
          pending={explore.isFetching}
          skeleton={<ShelfSkeleton kind="square" />}
          onRetry={() => void explore.refetch()}
        />
      )}
    </>
  );
}
