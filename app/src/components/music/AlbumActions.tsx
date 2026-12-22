import { ChevronRight, MoreHorizontal, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Menu, MenuHeader, MenuItem, MenuSeparator } from '@/components/Menu';
import {
  AddToPlaylistIcon,
  DownloadIcon,
  DownloadedIcon,
  DownloadProgressRing,
  PlayLastIcon,
  PlayNextIcon,
  ShareIcon,
  SortIcon,
} from '@/components/icons/MenuIcons';
import { detailButton } from '@/components/music/DetailHeader';
import { PlaylistChoices } from '@/components/music/TrackMenu';
import { prepareTracks, type ListContext } from '@/components/music/play';
import { useSignedIn } from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import {
  cancelAlbumDownload,
  collectionDownloadProgress,
  downloadAlbum,
  removeAlbumDownloads,
  useDownloads,
  verifyDownloadedTrack,
} from '@/playback/download';
import { songsToDownload } from '@/playback/downloadedStore';
import { usePlayer } from '@/state/player';
// GRIFFIN: exclude built-in `lossless:` keys from YouTube playlist addition too (P2-8)
import { isAddonKey } from '@/addons/resolve';
import { copyText, toast } from '@/state/toast';
// GRIFFIN: i18n
import { useT, type I18nKey } from '@/i18n';

export type AlbumSortOrder = 'default' | 'title-asc' | 'title-desc' | 'reverse';

const SORT_OPTIONS: { value: AlbumSortOrder; labelKey: I18nKey }[] = [
  { value: 'default', labelKey: 'albumActions.sortDefault' },
  { value: 'title-asc', labelKey: 'albumActions.sortTitleAsc' },
  { value: 'title-desc', labelKey: 'albumActions.sortTitleDesc' },
  { value: 'reverse', labelKey: 'albumActions.sortReverse' },
];

export function sortAlbumTracks(tracks: Track[], sort: AlbumSortOrder): Track[] {
  if (sort === 'default') return tracks;
  if (sort === 'reverse') return [...tracks].reverse();
  const dir = sort === 'title-asc' ? 1 : -1;
  return tracks
    .map((track, position) => ({ track, position }))
    .sort((a, b) => {
      const cmp = a.track.title.localeCompare(b.track.title, undefined, { sensitivity: 'base' });
      return cmp !== 0 ? cmp * dir : a.position - b.position;
    })
    .map((entry) => entry.track);
}

export const albumShareUrl = (albumId: string) => `https://music.youtube.com/browse/${albumId}`;
// GRIFFIN: upstream BitChord-PC ba3f00b3 (the album page's controls, on playlist pages too)
export const playlistShareUrl = (playlistId: string) => `https://music.youtube.com/playlist?list=${playlistId.replace(/^VL/, '')}`;
export const spotifyPlaylistShareUrl = (playlistId: string) => `https://open.spotify.com/playlist/${playlistId}`;

const KIND_KEYS = {
  album: {
    sort: 'albumActions.sortAlbum',
    search: 'albumActions.searchAlbum',
    find: 'albumActions.findInAlbum',
    filter: 'albumActions.filterSongs',
    close: 'albumActions.closeSearch',
  },
  playlist: {
    sort: 'albumActions.sortPlaylist',
    search: 'albumActions.searchPlaylist',
    find: 'albumActions.findInPlaylist',
    filter: 'albumActions.filterPlaylistSongs',
    close: 'albumActions.closePlaylistSearch',
  },
} satisfies Record<string, Record<string, I18nKey>>;

/** Why a list isn't whole yet, and how to try again if that is because a page failed. */
export interface Incomplete {
  reason: string;
  onRetry?: () => void;
}

/** Sort and in-list search, shared by the album and playlist pages. */
export function useTrackListControls(tracks: Track[]) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortOrder, setSortOrder] = useState<AlbumSortOrder>('default');

  const sortedTracks = useMemo(() => sortAlbumTracks(tracks, sortOrder), [tracks, sortOrder]);
  const normalizedQuery = searchOpen ? searchQuery.trim().toLowerCase() : '';
  const visibleTracks = useMemo(
    () =>
      !normalizedQuery
        ? sortedTracks
        : sortedTracks.filter(
            (t) =>
              t.title.toLowerCase().includes(normalizedQuery) ||
              t.artists.some((a) => a.name.toLowerCase().includes(normalizedQuery)) ||
              (t.album?.name.toLowerCase().includes(normalizedQuery) ?? false),
          ),
    [sortedTracks, normalizedQuery],
  );
  const playableTracks = useMemo(() => sortedTracks.filter((t) => !t.unavailable), [sortedTracks]);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery('');
  }, []);

  return {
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
  };
}

/**
 * Apple-style batch download row inside Album ⋯ menu: live progress + tap-to-cancel, or Downloaded + Remove.
 * GRIFFIN: a playlist only says Downloaded: its songs may have been saved on their own or for another list.
 */
function AlbumDownloadMenuRow({
  albumId,
  albumTitle,
  playableTracks,
  kind,
  incomplete,
  onDownload,
  onClose,
}: {
  albumId: string;
  albumTitle: string;
  playableTracks: Track[];
  kind: 'album' | 'playlist';
  incomplete: Incomplete | null;
  onDownload: (tracks: Track[]) => void;
  onClose: () => void;
}) {
  const t = useT();
  const batch = useDownloads((s) => s.collections[albumId]);
  const active = useDownloads((s) => s.active);
  const downloaded = useDownloads((s) => s.downloaded);
  const wasDownloading = useRef(false);

  const uniqueTracks = useMemo(() => songsToDownload(playableTracks, { downloaded: {}, active: {} }), [playableTracks]);

  const downloadedCount = uniqueTracks.filter((t) => t.videoId in downloaded).length;
  const allDownloaded = uniqueTracks.length > 0 && downloadedCount === uniqueTracks.length;
  // GRIFFIN: songs being saved by another action aren't this button's to start.
  const remainingCount = songsToDownload(uniqueTracks, { downloaded, active }).length;

  // GRIFFIN: each saved file is looked for once while the menu is open, and not before the list is whole.
  // The download waits for the answers: a file that is gone is one more song to save.
  const asked = useRef(new Set<string>());
  const [checked, setChecked] = useState<ReadonlySet<string>>(asked.current);
  const settled = !incomplete && !batch;
  useEffect(() => {
    if (!settled) return;
    const fresh = uniqueTracks.filter(({ videoId }) => videoId in downloaded && !asked.current.has(downloaded[videoId]!));
    if (!fresh.length) return;
    const paths = fresh.map(({ videoId }) => downloaded[videoId]!);
    for (const path of paths) asked.current.add(path);
    void Promise.all(fresh.map(({ videoId }) => verifyDownloadedTrack(videoId))).then(() =>
      setChecked((before) => new Set([...before, ...paths])),
    );
  }, [uniqueTracks, downloaded, settled]);
  const checking = uniqueTracks.some(({ videoId }) => videoId in downloaded && !checked.has(downloaded[videoId]!));

  useEffect(() => {
    if (batch) {
      wasDownloading.current = true;
      return;
    }
    if (wasDownloading.current && allDownloaded) {
      wasDownloading.current = false;
      const timer = setTimeout(onClose, 850);
      return () => clearTimeout(timer);
    }
    wasDownloading.current = false;
  }, [batch, allDownloaded, onClose]);

  if (batch) {
    const fraction = collectionDownloadProgress(batch, active);
    const pct = Math.round(fraction * 100);
    return (
      <MenuItem
        icon={
          <span className="text-primary">
            <DownloadProgressRing fraction={fraction} size={17} stopSquare />
          </span>
        }
        description={
          batch.total === 1
            ? t('albumActions.downloadingCountOne', { completed: batch.completed, total: batch.total })
            : t('albumActions.downloadingCount', { completed: batch.completed, total: batch.total })
        }
        trailing={
          <span className="type-caption-1 font-semibold text-primary tabular-nums">
            {pct > 0 ? t('albumActions.pctCancel', { pct }) : t('common.cancel')}
          </span>
        }
        onSelect={() => cancelAlbumDownload(albumId)}
      >
        {t('albumActions.downloading')}
      </MenuItem>
    );
  }

  // Not before the whole list is in: "all" would mean the pages loaded so far.
  if (incomplete) {
    return (
      <MenuItem icon={<DownloadIcon size={17} />} description={incomplete.reason} disabled onSelect={() => {}}>
        {t('albumActions.downloadAll')}
      </MenuItem>
    );
  }

  if (allDownloaded) {
    return (
      <MenuItem
        icon={
          <span className="text-primary">
            <DownloadedIcon size={17} />
          </span>
        }
        disabled={kind === 'playlist'}
        trailing={kind === 'album' && <span className="type-caption-1 font-medium text-primary">{t('common.remove')}</span>}
        onSelect={() => {
          onClose();
          void removeAlbumDownloads(albumTitle, uniqueTracks);
        }}
      >
        {t('albumActions.downloaded')}
      </MenuItem>
    );
  }

  return (
    <MenuItem
      icon={<DownloadIcon size={17} />}
      description={
        checking
          ? t('albumActions.checkingFiles')
          : remainingCount > 0 && remainingCount < uniqueTracks.length
            ? t('albumActions.remaining', { remaining: remainingCount, total: uniqueTracks.length })
            : null
      }
      disabled={checking || remainingCount === 0}
      onSelect={() => onDownload(uniqueTracks)}
    >
      {uniqueTracks.length > 0 && remainingCount === 0 ? t('albumActions.downloading') : t('albumActions.downloadAll')}
    </MenuItem>
  );
}

function AlbumMenuItems({
  albumId,
  albumTitle,
  playableTracks,
  context,
  shareUrl,
  kind,
  incomplete,
  onDownload,
  onClose,
}: {
  albumId: string;
  albumTitle: string;
  playableTracks: Track[];
  context: ListContext;
  shareUrl: string;
  kind: 'album' | 'playlist';
  incomplete: Incomplete | null;
  onDownload: (tracks: Track[]) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [view, setView] = useState<'main' | 'playlists'>('main');
  const signedIn = useSignedIn();

  const addableIds = useMemo(
    () => playableTracks.map((t) => t.videoId).filter((id) => id && !isAddonKey(id)),
    [playableTracks],
  );

  if (view === 'playlists' && !incomplete) {
    return <PlaylistChoices videoId={addableIds} onDone={onClose} onBack={() => setView('main')} />;
  }

  const { playNext, addToQueue } = usePlayer.getState();

  return (
    <>
      {incomplete?.onRetry && (
        <>
          <MenuItem description={incomplete.reason} onSelect={incomplete.onRetry}>
            {t('common.retry')}
          </MenuItem>
          <MenuSeparator />
        </>
      )}
      {signedIn && !incomplete && addableIds.length > 0 && (
        <>
          <MenuItem
            icon={<AddToPlaylistIcon size={17} />}
            trailing={<ChevronRight size={14} />}
            onSelect={() => setView('playlists')}
          >
            {t('albumActions.addToPlaylist')}
          </MenuItem>
          <MenuSeparator />
        </>
      )}
      <MenuItem
        icon={<PlayNextIcon size={17} />}
        disabled={!!incomplete || playableTracks.length === 0}
        onSelect={() => {
          onClose();
          if (playNext(playableTracks, context.source)) toast(t('albumActions.playingNextToast'));
        }}
      >
        {t('albumActions.playNext')}
      </MenuItem>
      <MenuItem
        icon={<PlayLastIcon size={17} />}
        disabled={!!incomplete || playableTracks.length === 0}
        onSelect={() => {
          onClose();
          if (addToQueue(playableTracks, context.source)) toast(t('albumActions.addedToQueueToast'));
        }}
      >
        {t('albumActions.addToQueue')}
      </MenuItem>
      <MenuSeparator />
      <AlbumDownloadMenuRow
        albumId={albumId}
        albumTitle={albumTitle}
        playableTracks={playableTracks}
        kind={kind}
        incomplete={incomplete}
        onDownload={onDownload}
        onClose={onClose}
      />
      <MenuSeparator />
      <MenuItem
        icon={<ShareIcon size={17} />}
        onSelect={() => {
          onClose();
          void copyText(shareUrl, t('albumActions.linkCopied'));
        }}
      >
        {t('albumActions.share')}
      </MenuItem>
    </>
  );
}

/**
 * Order (Sort), Search, and three-dot overflow actions on the right side of the album header.
 * Clicking Search smoothly merges Order + Search leftward into an expanded Apple-style search pill.
 */
export function AlbumActions({
  albumId,
  albumTitle,
  tracks,
  context,
  sort,
  onChangeSort,
  searchOpen,
  searchQuery,
  matchCount,
  totalCount,
  onOpenSearch,
  onSearchChange,
  onCloseSearch,
  kind = 'album',
  shareUrl = albumShareUrl(albumId),
  incomplete = null,
  onMenuOpenChange,
}: {
  albumId: string;
  albumTitle: string;
  tracks: Track[];
  context: ListContext;
  sort: AlbumSortOrder;
  onChangeSort: (sort: AlbumSortOrder) => void;
  searchOpen: boolean;
  searchQuery: string;
  matchCount: number;
  totalCount: number;
  onOpenSearch: () => void;
  onSearchChange: (value: string) => void;
  onCloseSearch: () => void;
  kind?: 'album' | 'playlist';
  shareUrl?: string;
  /** Part of the list is missing: whole-list actions wait for it. */
  incomplete?: Incomplete | null;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const t = useT();
  const keys = KIND_KEYS[kind];
  const [sortAnchor, setSortAnchor] = useState<HTMLElement | null>(null);
  const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const closeSort = useCallback(() => setSortAnchor(null), []);
  const closeMore = useCallback(() => setMoreAnchor(null), []);
  const batch = useDownloads((s) => s.collections[albumId]);
  const activeDownloads = useDownloads((s) => s.active);
  const playableTracks = useMemo(
    () => prepareTracks(tracks.filter((t) => !t.unavailable), context),
    [tracks, context],
  );
  const batchFraction = collectionDownloadProgress(batch, activeDownloads);
  const batchPct = Math.round(batchFraction * 100);

  // GRIFFIN: a playlist can be thousands of songs, so its download says how many it would be and asks first.
  const [toDownload, setToDownload] = useState<Track[] | null>(null);
  const downloadCount = useDownloads((s) => (toDownload ? songsToDownload(toDownload, s).length : 0));
  const onDownload = (tracks: Track[]) => {
    if (kind === 'album') return void downloadAlbum(albumId, albumTitle, tracks);
    closeMore();
    setToDownload(tracks);
  };

  const menuOpen = moreAnchor !== null;
  useEffect(() => onMenuOpenChange?.(menuOpen), [menuOpen, onMenuOpenChange]);

  useEffect(() => {
    if (searchOpen) {
      setSortAnchor(null);
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [searchOpen]);

  useEffect(() => {
    if (!searchOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (pillRef.current?.contains(event.target as Node)) return;
      if (!searchQuery.trim()) onCloseSearch();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [searchOpen, searchQuery, onCloseSearch]);

  return (
    <>
      <div
        ref={pillRef}
        className={`relative flex h-9 items-center justify-end overflow-hidden rounded-pill [transition:width_320ms_var(--spring-soft,cubic-bezier(0.22,1,0.36,1)),background-color_220ms_ease,box-shadow_220ms_ease] ${
          searchOpen
            ? 'w-[min(240px,calc(100vw-110px))] bg-quinary shadow-[inset_0_0_0_0.75px_var(--systemQuaternary)] [backdrop-filter:blur(16px)] sm:w-[270px]'
            : 'w-[82px] bg-transparent shadow-none'
        }`}
      >
        <button
          type="button"
          tabIndex={searchOpen ? -1 : 0}
          aria-hidden={searchOpen}
          className={`${detailButton.circle} shrink-0 transition-[opacity,transform] duration-200 ${
            searchOpen ? 'pointer-events-none scale-75 opacity-0' : 'scale-100 opacity-100'
          }`}
          aria-label={t(keys.sort)}
          aria-haspopup="menu"
          aria-expanded={sortAnchor !== null}
          data-open={sortAnchor !== null || undefined}
          title={t('albumActions.order')}
          onClick={(event) => {
            event.stopPropagation();
            setMoreAnchor(null);
            setSortAnchor(sortAnchor ? null : event.currentTarget);
          }}
        >
          <SortIcon size={17} />
        </button>
        <button
          type="button"
          tabIndex={searchOpen ? -1 : 0}
          aria-hidden={searchOpen}
          className={`${detailButton.circle} ml-2.5 shrink-0 transition-[opacity,transform] duration-200 ${
            searchOpen ? 'pointer-events-none scale-75 opacity-0' : 'scale-100 opacity-100'
          }`}
          aria-label={t(keys.search)}
          aria-expanded={searchOpen}
          title={t('common.search')}
          onClick={onOpenSearch}
        >
          <Search size={17} strokeWidth={2.1} />
        </button>
        {searchOpen && (
          <div className="animate-fade absolute inset-0 flex items-center gap-1.5 rounded-pill pr-1.5 pl-3">
            <Search size={15} strokeWidth={2.3} className="shrink-0 text-secondary" aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              inputMode="search"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  onCloseSearch();
                }
              }}
              placeholder={t(keys.find)}
              aria-label={t(keys.filter)}
              autoComplete="off"
              spellCheck={false}
              className="m-0 min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 type-body text-primary shadow-none outline-none placeholder:text-tertiary focus:outline-none"
            />
            {searchQuery && (
              <span className="shrink-0 type-caption-1 text-secondary tabular-nums">
                {matchCount}/{totalCount}
              </span>
            )}
            <button
              type="button"
              onClick={onCloseSearch}
              aria-label={t(keys.close)}
              title={t('common.close')}
              className="grid size-6 shrink-0 place-items-center rounded-full text-secondary transition-colors hover:bg-quaternary hover:text-primary"
            >
              <X size={14} strokeWidth={2.2} />
            </button>
          </div>
        )}
      </div>
      {batch && (
        <button
          type="button"
          className={`${detailButton.circle} animate-fade`}
          aria-label={t('albumActions.cancelDownloadFor', { title: albumTitle })}
          title={batchPct > 0 ? t('albumActions.cancelDownloadPct', { pct: batchPct }) : t('albumActions.cancelDownload')}
          onClick={(event) => {
            event.stopPropagation();
            cancelAlbumDownload(albumId);
          }}
        >
          <DownloadProgressRing fraction={batchFraction} size={20} stopSquare />
        </button>
      )}
      <button
        type="button"
        className={detailButton.circle}
        aria-label={t('upNext.moreOptionsFor', { title: albumTitle })}
        aria-haspopup="menu"
        aria-expanded={moreAnchor !== null}
        data-open={moreAnchor !== null || undefined}
        title={t('common.more')}
        onClick={(event) => {
          event.stopPropagation();
          setSortAnchor(null);
          setMoreAnchor(moreAnchor ? null : event.currentTarget);
        }}
      >
        <MoreHorizontal size={18} strokeWidth={2} />
      </button>
      {sortAnchor && (
        <Menu
          anchor={sortAnchor}
          placement="below-end"
          onClose={closeSort}
          label={t('albumActions.orderTitle', { title: albumTitle })}
          panelClassName="w-[228px]"
        >
          <MenuHeader>{t('albumActions.order')}</MenuHeader>
          {SORT_OPTIONS.map((option) => (
            <MenuItem
              key={option.value}
              checked={sort === option.value}
              onSelect={() => {
                onChangeSort(option.value);
                closeSort();
              }}
            >
              {t(option.labelKey)}
            </MenuItem>
          ))}
        </Menu>
      )}
      {moreAnchor && (
        <Menu
          anchor={moreAnchor}
          placement="below-end"
          onClose={closeMore}
          label={albumTitle}
          panelClassName="w-[240px]"
        >
          <AlbumMenuItems
            albumId={albumId}
            albumTitle={albumTitle}
            playableTracks={playableTracks}
            context={context}
            shareUrl={shareUrl}
            kind={kind}
            incomplete={incomplete}
            onDownload={onDownload}
            onClose={closeMore}
          />
        </Menu>
      )}
      {toDownload && (
        <ConfirmDialog
          title={t('albumActions.downloadConfirmTitle')}
          confirmLabel={t('trackMenu.download')}
          onCancel={() => setToDownload(null)}
          onConfirm={() => {
            setToDownload(null);
            void downloadAlbum(albumId, albumTitle, toDownload);
          }}
        >
          {downloadCount === 1
            ? t('albumActions.downloadConfirmBodyOne', { title: albumTitle })
            : t('albumActions.downloadConfirmBody', { title: albumTitle, count: downloadCount })}
        </ConfirmDialog>
      )}
    </>
  );
}
