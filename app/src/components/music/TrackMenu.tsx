import { useQuery } from '@tanstack/react-query';
import { AlertCircle, ChevronLeft, ChevronRight, Minus, MoreHorizontal, Plus } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  AddToPlaylistIcon,
  AlbumIcon,
  ArtistIcon,
  AutomixIcon,
  CopyLogIcon,
  DislikeFilledIcon,
  DislikeIcon,
  DownloadIcon,
  DownloadedIcon,
  DownloadProgressRing,
  HistoryIcon,
  InfoIcon,
  LikeFilledIcon,
  LikeIcon,
  MusicNoteIcon,
  PlayLastIcon,
  PlayNextIcon,
  RadioIcon,
  RemoveFromPlaylistIcon,
  ShareIcon,
  SleepTimerIcon,
  SlidersIcon,
  UpgradeIcon,
  VideoIcon,
} from '@/components/icons/MenuIcons';
import {
  Menu,
  MenuHeader,
  MenuItem,
  MenuQuickAction,
  MenuQuickActions,
  MenuSeparator,
  type MenuPlacement,
} from '@/components/Menu';
import {
  useAddToPlaylist,
  useLikeStatus,
  usePlaylistOptions,
  useRemoveFromHistory,
  useRemoveFromPlaylist,
  useSetDisliked,
  useSetLiked,
  useSignedIn,
} from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import { ensureAddonsLoaded, useAddons } from '@/addons/store';
// GRIFFIN: include built-in Tidal/Qobuz lossless sources in manual quality-switch menu visibility (P2-9)
import { ensureLosslessLoaded, useGriffinLossless } from '@/griffin/lossless/losslessStore';
import { useUpgrades } from '@/addons/upgrade';
import { config } from '@/config';
import { useParty } from '@/party/listenTogether';
import {
  cancelDownload,
  clearDownloadFailure,
  downloadTrack,
  removeDownloadedTrack,
  useDownloads,
  verifyDownloadedTrack,
} from '@/playback/download';
import type { QueueSource } from '@/playback/queue/timeline';
import {
  formatLyricsOffset,
  LYRICS_OFFSET_STEP_MS,
  MAX_LYRICS_OFFSET_MS,
  MIN_LYRICS_OFFSET_MS,
  useLyricsSettings,
} from '@/lyrics/settings';
import {
  cancelSleepTimer,
  CUSTOM_MAX,
  CUSTOM_MIN,
  CUSTOM_STEP,
  formatCountdown,
  setCustomMinutes,
  setSleepFadeOut,
  sleepAfterThisSong,
  sleepDuration,
  SLEEP_PRESETS,
  startSleepTimer,
  useSleepTimer,
} from '@/playback/sleepTimer';
import { useTrackLog } from '@/playback/trackLog';
import { useVersionSwitch, versionsOf } from '@/playback/versionSwitch';
import { PillLoader } from '@/components/PillLoader';
import { describeStream } from '@/shell/NerdStats';
import { albumPageFor, artistPageFor } from '@/shell/nowPlayingLinks';
import { openSongInfo } from '@/shell/SongInfoDialog';
// GRIFFIN: treat built-in lossless: keys identically to addon src: keys
import { isAddonKey } from '@/addons/resolve';
import { convertVersion, isRemote, revertToOriginal, upgradeQuality, usePlayer } from '@/state/player';
import { copyText, toast } from '@/state/toast';
import { useUi } from '@/state/ui';
// GRIFFIN: i18n
import { t as i18nT, useT } from '@/i18n';

export type TrackMenuVariant = 'outside' | 'now-playing';

/** The link YouTube Music's own Share gives. */
const shareUrl = (videoId: string) => `https://music.youtube.com/watch?v=${videoId}`;

export function PlaylistChoices({
  videoId,
  onDone,
  onBack,
}: {
  videoId: string | string[];
  onDone: () => void;
  onBack: () => void;
}) {
  const t = useT();
  const firstId = Array.isArray(videoId) ? (videoId[0] ?? '') : videoId;
  const options = usePlaylistOptions(firstId, Boolean(firstId));
  const add = useAddToPlaylist();
  const count = Array.isArray(videoId) ? videoId.length : 1;
  return (
    <>
      <MenuItem icon={<ChevronLeft size={14} />} onSelect={onBack}>
        {t('common.back')}
      </MenuItem>
      <MenuSeparator />
      <MenuHeader>{t('trackMenu.addToPlaylistHeader')}</MenuHeader>
      {options.isPending && (
        <MenuItem disabled onSelect={() => {}}>
          {t('common.loading')}
        </MenuItem>
      )}
      {options.isError && (
        <MenuItem disabled onSelect={() => {}}>
          {t('trackMenu.couldntLoadPlaylists')}
        </MenuItem>
      )}
      {options.data?.length === 0 && (
        <MenuItem disabled onSelect={() => {}}>
          {t('trackMenu.noPlaylistsYet')}
        </MenuItem>
      )}
      {options.data?.map((option) => (
        <MenuItem
          key={option.playlistId}
          onSelect={() => {
            add.mutate(
              { playlistId: option.playlistId, videoId },
              {
                onSuccess: () =>
                  toast(
                    count > 1
                      ? t('trackMenu.addedMultipleToPlaylist', { count, title: option.title })
                      : t('trackMenu.addedToPlaylist', { title: option.title }),
                  ),
                onError: () => toast(t('trackMenu.couldntAddToPlaylist', { title: option.title })),
              },
            );
            onDone();
          }}
        >
          {option.title}
        </MenuItem>
      ))}
    </>
  );
}

/** "12:04 left", ticking while the submenu is open. */
function useSleepRemaining(): number | null {
  const endsAt = useSleepTimer((s) => s.endsAt);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (endsAt === null) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [endsAt]);
  return endsAt === null ? null : endsAt - now;
}

/** Android's SleepTimerPicker: presets, After this song, Custom, Fade out, and Turn off while one runs. */
function SleepTimerChoices({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  const t = useT();
  const afterTrack = useSleepTimer((s) => s.afterTrack);
  const fadeOut = useSleepTimer((s) => s.fadeOut);
  const customMinutes = useSleepTimer((s) => s.customMinutes);
  const remaining = useSleepRemaining();
  const running = remaining !== null || afterTrack;
  const choose = (minutes: number) => {
    startSleepTimer(minutes);
    toast(t('trackMenu.sleepSetToast', { duration: sleepDuration(minutes) }));
    onDone();
  };

  return (
    <>
      <MenuItem icon={<ChevronLeft size={14} />} onSelect={onBack}>
        {t('common.back')}
      </MenuItem>
      <MenuSeparator />
      <MenuHeader>
        {remaining !== null
          ? t('trackMenu.sleepHeaderLeft', { time: formatCountdown(remaining) })
          : afterTrack
            ? t('trackMenu.sleepHeaderAfterSong')
            : t('trackMenu.sleepHeader')}
      </MenuHeader>
      <MenuItem
        checked={afterTrack}
        onSelect={() => {
          sleepAfterThisSong();
          toast(t('trackMenu.sleepAfterSongToast'));
          onDone();
        }}
      >
        {t('trackMenu.sleepAfterSong')}
      </MenuItem>
      {SLEEP_PRESETS.map((minutes) => (
        <MenuItem key={minutes} checked={false} onSelect={() => choose(minutes)}>
          {sleepDuration(minutes)}
        </MenuItem>
      ))}
      <div className="flex items-center gap-2 rounded-[9px] px-2 py-1">
        <span className="inline-grid w-3.5 flex-none" />
        <button
          className="min-w-0 flex-1 truncate rounded-[7px] py-0.5 text-start type-body text-primary hover:bg-quinary"
          onClick={() => choose(customMinutes)}
        >
          {t('trackMenu.sleepCustom', { duration: sleepDuration(customMinutes) })}
        </button>
        <button
          className="grid size-6 flex-none place-items-center rounded-full text-secondary hover:bg-quinary hover:text-primary disabled:opacity-40"
          aria-label={t('trackMenu.sleepShorter')}
          disabled={customMinutes <= CUSTOM_MIN}
          onClick={() => setCustomMinutes(customMinutes - CUSTOM_STEP)}
        >
          <Minus size={13} />
        </button>
        <button
          className="grid size-6 flex-none place-items-center rounded-full text-secondary hover:bg-quinary hover:text-primary disabled:opacity-40"
          aria-label={t('trackMenu.sleepLonger')}
          disabled={customMinutes >= CUSTOM_MAX}
          onClick={() => setCustomMinutes(customMinutes + CUSTOM_STEP)}
        >
          <Plus size={13} />
        </button>
      </div>
      <MenuSeparator />
      <MenuItem checked={fadeOut} description={t('trackMenu.sleepFadeOutDesc')} onSelect={() => setSleepFadeOut(!fadeOut)}>
        {t('trackMenu.sleepFadeOut')}
      </MenuItem>
      {running && (
        <MenuItem
          destructive
          onSelect={() => {
            cancelSleepTimer();
            toast(t('trackMenu.sleepOffToast'));
            onDone();
          }}
        >
          {t('trackMenu.sleepTurnOff')}
        </MenuItem>
      )}
    </>
  );
}

/** Android's LyricsOffsetSheet as a subpage of the player's three-dot menu. */
function LyricsOffsetChoices({ onBack }: { onBack: () => void }) {
  const t = useT();
  const offsetMs = useLyricsSettings((s) => s.offsetMs);
  const setOffsetMs = useLyricsSettings((s) => s.setOffsetMs);
  const [dragging, setDragging] = useState(false);

  const fraction =
    (offsetMs - MIN_LYRICS_OFFSET_MS) / (MAX_LYRICS_OFFSET_MS - MIN_LYRICS_OFFSET_MS);

  const updateFromClientX = (clientX: number, rect: DOMRect) => {
    if (rect.width <= 0) return;
    const f = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const raw = MIN_LYRICS_OFFSET_MS + f * (MAX_LYRICS_OFFSET_MS - MIN_LYRICS_OFFSET_MS);
    setOffsetMs(Math.round(raw / LYRICS_OFFSET_STEP_MS) * LYRICS_OFFSET_STEP_MS);
  };

  return (
    <>
      <MenuItem icon={<ChevronLeft size={14} />} onSelect={onBack}>
        {t('common.back')}
      </MenuItem>
      <MenuSeparator />
      <div className="px-2.5 pt-1 pb-2">
        <div className="type-[700_15px/19px] text-primary">{t('trackMenu.lyricsOffset')}</div>
        <p className="mt-0.5 type-caption-1 text-secondary">{t('trackMenu.lyricsOffsetHint')}</p>

        <div className="mt-3 rounded-[14px] bg-quinary px-2.5 py-3 text-center">
          <div className="type-[600_21px/26px] tabular-nums text-primary" data-testid="lyrics-offset-readout">
            {formatLyricsOffset(offsetMs)}
          </div>
          <div className="mt-2.5 flex items-center gap-1.5">
            <button
              type="button"
              className="grid size-7 flex-none place-items-center rounded-full text-primary/85 transition-colors hover:bg-quaternary disabled:opacity-25"
              aria-label={t('trackMenu.lyricsOffsetDecrease')}
              disabled={offsetMs <= MIN_LYRICS_OFFSET_MS}
              onClick={() => setOffsetMs(offsetMs - LYRICS_OFFSET_STEP_MS)}
            >
              <Minus size={14} strokeWidth={2.2} />
            </button>
            <div
              role="slider"
              tabIndex={0}
              aria-label={t('trackMenu.lyricsOffset')}
              aria-valuemin={MIN_LYRICS_OFFSET_MS}
              aria-valuemax={MAX_LYRICS_OFFSET_MS}
              aria-valuenow={offsetMs}
              aria-valuetext={formatLyricsOffset(offsetMs)}
              data-dragging={dragging || undefined}
              className="group/offset flex h-7 flex-1 cursor-pointer touch-none items-center outline-none"
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture?.(e.pointerId);
                setDragging(true);
                updateFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
              }}
              onPointerMove={(e) => {
                if (dragging) updateFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
              }}
              onPointerUp={() => setDragging(false)}
              onPointerCancel={() => setDragging(false)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft') {
                  e.stopPropagation();
                  e.preventDefault();
                  setOffsetMs(offsetMs - LYRICS_OFFSET_STEP_MS);
                } else if (e.key === 'ArrowRight') {
                  e.stopPropagation();
                  e.preventDefault();
                  setOffsetMs(offsetMs + LYRICS_OFFSET_STEP_MS);
                } else if (e.key === 'Home') {
                  e.stopPropagation();
                  e.preventDefault();
                  setOffsetMs(MIN_LYRICS_OFFSET_MS);
                } else if (e.key === 'End') {
                  e.stopPropagation();
                  e.preventDefault();
                  setOffsetMs(MAX_LYRICS_OFFSET_MS);
                }
              }}
            >
              <div className="relative h-1.5 w-full overflow-hidden rounded-pill bg-quaternary transition-[height] duration-120 ease-out group-hover/offset:h-2.5 group-data-dragging/offset:h-2.5">
                <div
                  className="h-full rounded-pill bg-primary/90"
                  style={{ width: `${Math.max(4, fraction * 100)}%` }}
                />
              </div>
            </div>
            <button
              type="button"
              className="grid size-7 flex-none place-items-center rounded-full text-primary/85 transition-colors hover:bg-quaternary disabled:opacity-25"
              aria-label={t('trackMenu.lyricsOffsetIncrease')}
              disabled={offsetMs >= MAX_LYRICS_OFFSET_MS}
              onClick={() => setOffsetMs(offsetMs + LYRICS_OFFSET_STEP_MS)}
            >
              <Plus size={14} strokeWidth={2.2} />
            </button>
          </div>
        </div>

        <div className="mt-2.5 flex justify-center">
          <button
            type="button"
            disabled={offsetMs === 0}
            className={`rounded-pill px-4 py-1.5 type-caption-1 font-medium transition-colors ${
              offsetMs === 0
                ? 'cursor-default text-primary/35'
                : 'cursor-pointer text-primary/85 hover:bg-quinary'
            }`}
            onClick={() => setOffsetMs(0)}
          >
            {t('common.reset')}
          </button>
        </div>
      </div>
    </>
  );
}

function QuickActionsGroup({ track, signedIn, nowPlaying }: { track: Track; signedIn: boolean; nowPlaying: boolean }) {
  const t = useT();
  const ownSong = !isAddonKey(track.videoId);
  const status = useLikeStatus(signedIn && ownSong ? track.videoId : null);
  const setLiked = useSetLiked();
  const setDisliked = useSetDisliked();
  const liked = status.data === 'LIKE';
  const disliked = status.data === 'DISLIKE';
  const rated = signedIn && ownSong;

  return (
    <MenuQuickActions>
      {rated && (
        <MenuQuickAction
          icon={liked ? <LikeFilledIcon size={20} /> : <LikeIcon size={20} />}
          label={liked ? t('trackMenu.liked') : t('trackMenu.like')}
          active={liked}
          disabled={status.isPending || setLiked.isPending}
          onSelect={() =>
            setLiked.mutate(
              { videoId: track.videoId, liked: !liked },
              { onError: () => toast(t('trackMenu.couldntUpdateLikes')) },
            )
          }
        />
      )}
      {rated && (
        <MenuQuickAction
          icon={disliked ? <DislikeFilledIcon size={20} /> : <DislikeIcon size={20} />}
          label={disliked ? t('trackMenu.disliked') : t('trackMenu.dislike')}
          active={disliked}
          disabled={status.isPending || setDisliked.isPending}
          onSelect={() => {
            setDisliked.mutate(
              { videoId: track.videoId, disliked: !disliked },
              { onError: () => toast(t('trackMenu.couldntUpdateRating')) },
            );
            // The phone's rule: disliking the song that's playing moves on from it.
            if (!disliked && nowPlaying && usePlayer.getState().nowPlaying?.videoId === track.videoId) {
              usePlayer.getState().next();
            }
          }}
        />
      )}
      <MenuQuickAction
        icon={<ShareIcon size={20} />}
        label={t('albumActions.share')}
        disabled={!ownSong}
        onSelect={() => void copyText(shareUrl(track.videoId), t('albumActions.linkCopied'))}
      />
    </MenuQuickActions>
  );
}

/**
 * The playing song's own rows: which copy ("Revert to Original" over an
 * addon's, "Upgrade Quality" over YouTube's) and which cut ("Convert to Audio"
 * / "Convert to Video").
 */
function NowPlayingItems({ track, onClose }: { track: Track; onClose: () => void }) {
  const t = useT();
  const stream = usePlayer((s) => (s.nowPlaying?.videoId === track.videoId ? s.nowPlaying.stream : null));
  const current = usePlayer((s) => s.nowPlaying?.videoId === track.videoId);
  const playFromAddons = useAddons((s) => s.playFromAddons);
  const anyCustomAddon = useAddons((s) => s.sources.some((source) => source.enabled));
  // GRIFFIN: include verified built-in Tidal/Qobuz lossless sources when showing manual quality switch (P2-9)
  const anyBuiltInLossless = useGriffinLossless((s) =>
    Boolean(
      s.snapshot &&
        ((s.snapshot.providers.tidal.enabled && s.snapshot.providers.tidal.verified) ||
          (s.snapshot.providers.qobuz.enabled && s.snapshot.providers.qobuz.verified)),
    ),
  );
  const addonsOn = playFromAddons && (anyCustomAddon || anyBuiltInLossless);
  const upgrading = useUpgrades((s) => s.upgrading.includes(track.videoId));
  const noBetter = useUpgrades((s) => s.noBetter?.videoId === track.videoId);
  const inParty = useParty((s) => !!s.code);
  const ownSong = !isAddonKey(track.videoId);
  // The addon list loads lazily; the row needs it to know addons are set up.
  useEffect(() => {
    void ensureAddonsLoaded();
    // GRIFFIN: also load built-in lossless snapshot for manual quality-switch visibility (P2-9)
    void ensureLosslessLoaded();
  }, []);
  const versions = useQuery({
    queryKey: ['versions', track.videoId],
    queryFn: () => versionsOf(track),
    enabled: current && ownSong && !inParty,
    staleTime: Infinity,
    retry: false,
  });
  const switching = useVersionSwitch((s) => s.switching === track.videoId);
  const missing = useVersionSwitch((s) => s.missing.includes(track.videoId));
  if (!current || !ownSong) return null;

  const isVideo = versions.data?.isVideo ?? !track.album;
  const onAddon = stream?.mode === 'addon';
  const copyRow = config.desktop && (addonsOn || onAddon);
  const versionRow = !inParty && !isRemote(); // GRIFFIN: a phone plays the cut it has.
  if (!copyRow && !versionRow) return null;

  const upgrade = async () => {
    onClose();
    toast(t('trackMenu.lookingForBetter'));
    const upgraded = await upgradeQuality();
    if (upgraded === true) toast(t('trackMenu.upgradedToast'));
    else if (upgraded === false) toast(t('trackMenu.noBetterToast'));
    // GRIFFIN: found, and swapped in after AutoMix's blend: neither a failure nor done yet.
    else if (upgraded !== 'deferred') toast(t('trackMenu.nothingToUpgrade'));
  };

  return (
    <>
      <MenuSeparator />
      {copyRow &&
        (onAddon ? (
          <MenuItem
            icon={<UpgradeIcon size={17} />}
            description={stream?.client ? t('trackMenu.playingFromClient', { client: stream.client }) : null}
            onSelect={() => {
              onClose();
              toast(revertToOriginal() ? t('trackMenu.revertedToast') : t('trackMenu.couldntRevertToast'));
            }}
          >
            {t('trackMenu.revertToOriginal')}
          </MenuItem>
        ) : (
          <MenuItem
            icon={<UpgradeIcon size={17} />}
            description={isVideo ? t('trackMenu.videoFromYoutube') : stream ? null : t('trackMenu.waitingForStream')}
            disabled={upgrading || noBetter || isVideo || !stream}
            onSelect={() => void upgrade()}
          >
            {upgrading
              ? t('trackMenu.upgradingQuality')
              : noBetter
                ? t('trackMenu.noBetterFound')
                : t('trackMenu.upgradeQuality')}
          </MenuItem>
        ))}
      {versionRow && (
        <MenuItem
          icon={switching ? <PillLoader size={17} /> : isVideo ? <MusicNoteIcon size={17} /> : <VideoIcon size={17} />}
          disabled={versions.isPending || switching || missing}
          onSelect={() => (onClose(), void convertVersion())}
        >
          {switching
            ? t('trackMenu.converting')
            : missing
              ? isVideo
                ? t('trackMenu.noAudioVersion')
                : t('trackMenu.noVideoVersion')
              : isVideo
                ? t('trackMenu.convertToAudio')
                : t('trackMenu.convertToVideo')}
        </MenuItem>
      )}
    </>
  );
}

/** The phone's Copy log: this track's log lines, then its stats for nerds. */
function copyLog(track: Track) {
  const np = usePlayer.getState().nowPlaying;
  const ids = new Set([track.videoId, ...(np?.videoId === track.videoId ? (np.aliasVideoIds ?? []) : [])]);
  const lines = useTrackLog.getState().lines.filter((line) => line.about && ids.has(line.about));
  const text = [
    `${track.title} — ${track.artists.map((a) => a.name).join(', ')} (${track.videoId})`,
    ...lines.map((line) => `+${(line.t / 1000).toFixed(3)}s ${line.level.toUpperCase()[0]} ${line.message}`),
  ];
  if (np && np.videoId === track.videoId) {
    text.push('', '— Stats for nerds —');
    const stream = describeStream(np);
    if (stream) text.push(`Stream: ${stream}`);
    if (np.streamInfo) text.push(`Info: ${np.streamInfo}`);
    if (np.format) text.push(`Format: ${np.format}`);
    if (np.loudnessDb != null) text.push(`Loudness: ${np.loudnessDb.toFixed(1)} dB`);
  }
  void copyText(
    text.join('\n'),
    lines.length === 1 ? i18nT('trackMenu.copiedLogLineOne') : i18nT('trackMenu.copiedLogLines', { count: lines.length }),
  );
}

/** Android-parity Download row: stays open to show live progress ring + %, flips to Downloaded, then auto-collapses. */
function DownloadMenuRow({ track, onClose }: { track: Track; onClose: () => void }) {
  const t = useT();
  const downloading = useDownloads((s) => s.active[track.videoId]);
  const downloadedPath = useDownloads((s) => s.downloaded[track.videoId]);
  const failure = useDownloads((s) => s.failed[track.videoId]);
  const wasDownloading = useRef(false);

  useEffect(() => {
    void verifyDownloadedTrack(track.videoId);
    return () => clearDownloadFailure(track.videoId);
  }, [track.videoId]);

  useEffect(() => {
    if (downloading !== undefined) {
      wasDownloading.current = true;
      return;
    }
    if (wasDownloading.current && downloadedPath && !failure) {
      wasDownloading.current = false;
      const timer = setTimeout(onClose, 850);
      return () => clearTimeout(timer);
    }
    wasDownloading.current = false;
  }, [downloading, downloadedPath, failure, onClose]);

  if (downloading !== undefined) {
    const pct = downloading > 0 ? `${Math.round(downloading * 100)}%` : undefined;
    return (
      <MenuItem
        icon={
          <span className="text-primary">
            <DownloadProgressRing fraction={downloading} size={17} />
          </span>
        }
        trailing={pct ? <span className="type-caption-1 font-semibold text-primary tabular-nums">{pct}</span> : undefined}
        onSelect={() => cancelDownload(track.videoId)}
      >
        {t('albumActions.downloading')}
      </MenuItem>
    );
  }

  if (failure) {
    return (
      <MenuItem
        icon={<AlertCircle size={17} className="text-red" />}
        trailing={<span className="type-caption-1 font-semibold text-red">{t('common.retry')}</span>}
        description={failure}
        onSelect={() => void downloadTrack(track)}
      >
        {t('trackMenu.downloadFailed')}
      </MenuItem>
    );
  }

  if (downloadedPath) {
    return (
      <MenuItem
        icon={
          <span className="text-primary">
            <DownloadedIcon size={17} />
          </span>
        }
        trailing={<span className="type-caption-1 font-medium text-primary">{t('common.remove')}</span>}
        onSelect={() => {
          onClose();
          void removeDownloadedTrack(track.videoId);
        }}
      >
        {t('albumActions.downloaded')}
      </MenuItem>
    );
  }

  return (
    <MenuItem icon={<DownloadIcon size={17} />} onSelect={() => void downloadTrack(track)}>
      {t('trackMenu.download')}
    </MenuItem>
  );
}

function TrackMenuItems({
  track,
  variant,
  source,
  onClose,
}: {
  track: Track;
  variant: TrackMenuVariant;
  source?: QueueSource | null;
  onClose: () => void;
}) {
  const t = useT();
  const [view, setView] = useState<'main' | 'playlists' | 'sleep-timer' | 'lyrics-offset'>('main');
  const signedIn = useSignedIn();
  const automix = usePlayer((s) => s.automix);
  const lyricsOffsetMs = useLyricsSettings((s) => s.offsetMs);
  const sleepEndsAt = useSleepTimer((s) => s.endsAt);
  const sleepAfterTrack = useSleepTimer((s) => s.afterTrack);
  const navigate = useNavigate();
  const removeFromPlaylist = useRemoveFromPlaylist();
  const removeFromHistory = useRemoveFromHistory();

  if (view === 'playlists') {
    return <PlaylistChoices videoId={track.videoId} onDone={onClose} onBack={() => setView('main')} />;
  }
  if (view === 'sleep-timer') {
    return <SleepTimerChoices onBack={() => setView('main')} onDone={onClose} />;
  }
  if (view === 'lyrics-offset') {
    return <LyricsOffsetChoices onBack={() => setView('main')} />;
  }

  const { playNext, addToQueue, startRadio } = usePlayer.getState();
  const nowPlaying = variant === 'now-playing';
  const isAddonTrack = isAddonKey(track.videoId);
  const removal = !nowPlaying && signedIn && !isAddonTrack ? (track.removal ?? null) : null;
  const historyToken =
    !nowPlaying && signedIn && !isAddonTrack && (track.historyToken ?? null) && (!source || source.type === 'library')
      ? track.historyToken!
      : null;
  const showPlaylistGroup = (signedIn && !isAddonTrack) || !!removal;
  const artistNames = track.artists.map((a) => a.name).filter(Boolean).join(', ');
  const showAlbum = !isAddonTrack && Boolean(track.album?.id || track.album?.name || nowPlaying);
  const showArtist = !isAddonTrack && track.artists.length > 0;
  const fallbackQuery = [track.title, artistNames].filter(Boolean).join(' ');

  /** Opens a page whose address may need a lookup first; the full player closes as the route changes. */
  const go = (resolve: () => Promise<string>) => {
    onClose();
    resolve()
      .then((href) => {
        useUi.getState().setFullScreen(false);
        navigate(href);
      })
      .catch(() => toast(t('trackMenu.couldntOpenPage')));
  };

  return (
    <>
      <QuickActionsGroup track={track} signedIn={signedIn} nowPlaying={nowPlaying} />

      {nowPlaying && <NowPlayingItems track={track} onClose={onClose} />}

      {showPlaylistGroup && (
        <>
          <MenuSeparator />
          {signedIn && !isAddonTrack && (
            <MenuItem
              icon={<AddToPlaylistIcon size={17} />}
              trailing={<ChevronRight size={14} />}
              onSelect={() => setView('playlists')}
            >
              {t('albumActions.addToPlaylist')}
            </MenuItem>
          )}
          {removal && (
            <MenuItem
              icon={<RemoveFromPlaylistIcon size={17} />}
              onSelect={() => {
                onClose();
                removeFromPlaylist.mutate(
                  { playlistId: removal.playlistId, videoId: track.videoId, setVideoId: removal.setVideoId },
                  {
                    onSuccess: () => toast(t('trackMenu.removedFromPlaylist')),
                    onError: () => toast(t('trackMenu.couldntRemovePlaylist')),
                  },
                );
              }}
            >
              {t('trackMenu.removeFromPlaylist')}
            </MenuItem>
          )}
        </>
      )}

      <MenuSeparator />
      {!isAddonTrack && (
        <MenuItem
          icon={<RadioIcon size={17} />}
          onSelect={() => {
            onClose();
            startRadio(track).catch(() => toast(t('trackMenu.couldntStartRadio')));
          }}
        >
          {t('trackMenu.startRadio')}
        </MenuItem>
      )}
      <MenuItem icon={<PlayNextIcon size={17} />} onSelect={() => (onClose(), playNext([track]) && toast(t('albumActions.playingNextToast')))}>
        {t('albumActions.playNext')}
      </MenuItem>
      <MenuItem icon={<PlayLastIcon size={17} />} onSelect={() => (onClose(), addToQueue([track]) && toast(t('albumActions.addedToQueueToast')))}>
        {t('albumActions.addToQueue')}
      </MenuItem>
      <DownloadMenuRow track={track} onClose={onClose} />
      {historyToken && (
        <MenuItem
          icon={<HistoryIcon size={17} />}
          onSelect={() => {
            onClose();
            removeFromHistory.mutate({ token: historyToken }, {
              onSuccess: () => toast(t('trackMenu.removedFromHistory')),
              onError: () => toast(t('trackMenu.couldntRemoveHistory')),
            });
          }}
        >
          {t('trackMenu.removeFromHistory')}
        </MenuItem>
      )}

      <MenuSeparator />
      {showAlbum && (
        <MenuItem
          icon={<AlbumIcon size={17} />}
          description={track.album?.name ?? null}
          onSelect={() => go(() => albumPageFor(track.videoId, track.album, fallbackQuery))}
        >
          {t('trackMenu.openAlbum')}
        </MenuItem>
      )}
      {showArtist && (
        <MenuItem
          icon={<ArtistIcon size={17} />}
          description={artistNames || null}
          onSelect={() => go(() => artistPageFor(track.videoId, track.artists[0]!))}
        >
          {t('trackMenu.openArtist')}
        </MenuItem>
      )}
      <MenuItem icon={<InfoIcon size={17} />} onSelect={() => (onClose(), openSongInfo(track))}>
        {t('songInfo.title')}
      </MenuItem>

      {nowPlaying && (
        <>
          <MenuSeparator />
          <MenuItem
            icon={<SlidersIcon size={17} />}
            description={lyricsOffsetMs !== 0 ? formatLyricsOffset(lyricsOffsetMs) : null}
            trailing={<ChevronRight size={14} />}
            onSelect={() => setView('lyrics-offset')}
          >
            {t('trackMenu.lyricsOffset')}
          </MenuItem>
          <MenuItem
            icon={<SleepTimerIcon size={17} />}
            description={sleepEndsAt !== null ? t('common.on') : sleepAfterTrack ? t('trackMenu.sleepAfterSong') : null}
            trailing={<ChevronRight size={14} />}
            onSelect={() => setView('sleep-timer')}
          >
            {t('trackMenu.sleepHeader')}
          </MenuItem>
          {automix && (
            <MenuItem icon={<AutomixIcon size={17} />} onSelect={() => (onClose(), useUi.getState().setAutomixOverviewOpen(true))}>
              {t('trackMenu.automixOverview')}
            </MenuItem>
          )}
          <MenuItem icon={<CopyLogIcon size={17} />} onSelect={() => (onClose(), copyLog(track))}>
            {t('trackMenu.copyLog')}
          </MenuItem>
        </>
      )}
    </>
  );
}

/**
 * The ⋯ button for a track: `'now-playing'` (miniplayer & full-screen player)
 * or `'outside'` (track rows, cards, and search results), matching Android's
 * SongActionsMenu without "Remove from cache".
 */
export function TrackMenu({
  track,
  className,
  placement,
  variant = 'outside',
  source,
  onOpenChange,
}: {
  track: Track;
  className?: string;
  /** Where the menu opens from the button; the player's sit at the bottom of the window. */
  placement?: MenuPlacement;
  /** Now Playing (PlayerBar + FullScreenPlayer) vs Outside Playing Now (rows/cards/search). */
  variant?: TrackMenuVariant;
  /** Optional container context for playlist/history-specific actions. */
  source?: QueueSource | null;
  /** Told when the menu opens and closes; most mounts don't need to know. */
  onOpenChange?: (open: boolean) => void;
}) {
  const t = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const close = useCallback(() => setAnchor(null), []);
  useEffect(() => {
    onOpenChange?.(anchor !== null);
  }, [anchor, onOpenChange]);

  return (
    <>
      <button
        className={className}
        aria-label={t('upNext.moreOptionsFor', { title: track.title })}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        data-open={anchor !== null || undefined}
        onClick={(event) => {
          event.stopPropagation();
          setAnchor(anchor ? null : event.currentTarget);
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <MoreHorizontal size={18} strokeWidth={2} />
      </button>
      {anchor && (
        <Menu
          anchor={anchor}
          placement={placement}
          onClose={close}
          label={track.title}
          panelClassName="w-[252px]"
        >
          <TrackMenuItems track={track} variant={variant} source={source} onClose={close} />
        </Menu>
      )}
    </>
  );
}
