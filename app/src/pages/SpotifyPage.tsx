import { PageHeader } from '@/components/PageHeader';
import { SquareLockup } from '@/components/music/Lockups';
import { EmptyState, LoadError, NeedsExtension, stateStyles } from '@/components/music/States';
import type { MusicItem } from '@/data/music/types';
import { useSpotifyPlaylists } from '@/data/spotify/queries';
import { useExtension } from '@/extension/useExtension';
import { useSpotifyAction, useSpotifyAuth } from '@/extension/useSpotifyAuth';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { PlainSkeleton } from '@/skeletons/PageSkeletons';
import { seeAllGrid } from './pageStyles';

/**
 * The signed-in Spotify account's playlists (SpotifyLibraryScreen): this page
 * is only the way in; a playlist opens as an ordinary playlist page whose
 * songs are matched to YouTube Music.
 */
export default function SpotifyPage() {
  const t = useT();
  const extension = useExtension();
  const auth = useSpotifyAuth();
  const playlists = useSpotifyPlaylists();
  // GRIFFIN: upstream BitChord-PC a555124f (Retry falls back to Sign In Again)
  const action = useSpotifyAction(auth.state === 'ready' ? auth.auth : null);

  if (extension.state === 'missing') return <NeedsExtension what={t('spotify.needsExtensionWhat')} />;
  if (auth.state === 'checking') return <PlainSkeleton />;
  if (auth.state === 'unavailable') {
    return (
      <>
        <PageHeader title="Spotify" />
        <EmptyState title={t('spotify.updateExtTitle')} detail={t('spotify.updateExtDetail')} />
      </>
    );
  }
  const state = auth.auth;
  if (!state.signedIn) {
    const [title, detail] = !state.browserSignedIn
      ? [t('spotify.signInTitle'), t('spotify.signInDetail')]
      : !state.connected
        ? [t('spotify.disconnectedTitle'), t('spotify.disconnectedDetail')]
        : [t('spotify.readErrorTitle'), state.problem ?? t('spotify.didntAnswer')];
    return (
      <>
        <PageHeader title="Spotify" />
        <div className={stateStyles.state}>
          <p className={stateStyles.title}>{title}</p>
          <p className={stateStyles.detail}>{detail}</p>
          <button className={stateStyles.button} disabled={action?.pending} onClick={action?.run}>
            {action?.label}
          </button>
        </div>
      </>
    );
  }
  if (playlists.isError && !playlists.data) return <LoadError error={playlists.error} onRetry={() => void playlists.refetch()} />;
  if (!playlists.data) return <PlainSkeleton />;

  const items: MusicItem[] = playlists.data.map((p) => ({
    kind: 'spotify-playlist',
    id: p.id,
    title: p.name,
    subtitle: p.owner ?? 'Spotify',
    artists: [],
    album: null,
    thumbnail: p.imageUrl,
    wide: false,
    durationSec: null,
    explicit: false,
  }));
  return (
    <>
      <PageHeader title="Spotify" />
      {!items.length && <EmptyState title={t('trackMenu.noPlaylistsYet')} />}
      <ul className={seeAllGrid}>
        {items.map((item) => (
          <li key={item.id}>
            <SquareLockup item={item} />
          </li>
        ))}
      </ul>
    </>
  );
}
