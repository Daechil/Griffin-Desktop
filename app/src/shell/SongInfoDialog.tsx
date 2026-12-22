import { useQuery } from '@tanstack/react-query';
import { Copy, Loader2 } from 'lucide-react';
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { formatDuration } from '@/components/music/links';
import { compactCount, fetchSongInfo, type SongInfoData } from '@/data/music/songInfo';
import type { Track } from '@/data/music/types';
import { usePlayer } from '@/state/player';
// GRIFFIN: treat built-in `lossless:` keys as addon sources in SongInfoDialog (P2-8)
import { isAddonKey } from '@/addons/resolve';
import { copyText } from '@/state/toast';
// GRIFFIN: i18n
import { useT } from '@/i18n';
import { describeStream } from './NerdStats';

/** The phone's Song Info sheet: header, release/stats/credits metadata, and stream details while playing. */
interface SongInfoState {
  track: Track | null;
}

const useSongInfo = create<SongInfoState>()(() => ({ track: null }));

export function openSongInfo(track: Track): void {
  useSongInfo.setState({ track });
}

const close = () => useSongInfo.setState({ track: null });

const YT_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

function SongInfoCard({ track }: { track: Track }) {
  const t = useT();
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const canFetchRemote = YT_VIDEO_ID.test(track.videoId);

  const query = useQuery<SongInfoData>({
    queryKey: ['music', 'song-info', track.videoId],
    queryFn: () => fetchSongInfo(track.videoId, track),
    enabled: canFetchRemote,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const info: SongInfoData | null = canFetchRemote
    ? (query.data ??
        (query.isError
          ? {
              album: track.album?.name ?? null,
              releaseYear: null,
              releaseDate: null,
              views: null,
              likes: null,
              comments: null,
              credits: [],
              failed: true,
            }
          : null))
    : {
        album: track.album?.name ?? null,
        releaseYear: null,
        releaseDate: null,
        views: null,
        likes: null,
        comments: null,
        credits: [],
        failed: false,
      };

  const playing =
    nowPlaying && (nowPlaying.videoId === track.videoId || nowPlaying.aliasVideoIds?.includes(track.videoId))
      ? nowPlaying
      : null;
  const isAddonSource = isAddonKey(track.videoId);
  const artists = track.artists.map((a) => a.name).join(', ');
  const loading = canFetchRemote && query.isPending;

  const standardRows: [string, string | null][] = [
    [t('songInfo.album'), info?.album ?? track.album?.name ?? null],
    [t('songInfo.releaseDate'), info?.releaseDate ?? info?.releaseYear ?? null],
    [t('songInfo.views'), info?.views ? compactCount(info.views) : null],
    [t('songInfo.likes'), info?.likes ?? null],
    [t('songInfo.comments'), info?.comments ?? null],
  ];

  const extraRows: [string, string | null, boolean?][] = [
    [
      t('songInfo.duration'),
      // GRIFFIN: fall back to playing duration when cached track duration is 0 or null
      formatDuration(track.durationSec || playing?.durationSec || null) || null,
    ],
    // GRIFFIN: render explicit only when explicitly true (A4)
    [t('songInfo.explicit'), track.explicit === true ? t('songInfo.yes') : null],
    [t('songInfo.plays'), track.plays],
    [isAddonSource ? t('songInfo.sourceId') : t('songInfo.videoId'), track.videoId, true],
    [t('songInfo.playingId'), playing && playing.videoId !== track.videoId ? playing.videoId : null, true],
    [t('songInfo.stream'), playing ? describeStream(playing) : null],
    [t('songInfo.format'), playing?.format ?? null],
    [t('songInfo.loudness'), playing?.loudnessDb != null ? `${playing.loudnessDb.toFixed(1)} dB` : null],
  ];

  return (
    <div
      className="relative flex w-[min(390px,calc(100vw-32px))] animate-zoom flex-col overflow-hidden rounded-[26px] border border-white/22 bg-[rgba(24,24,28,0.58)] bg-[linear-gradient(180deg,rgba(255,255,255,0.10)_0%,rgba(255,255,255,0.02)_38%,rgba(0,0,0,0.06)_100%)] text-white shadow-[inset_0_0.5px_0_rgba(255,255,255,0.35),0_24px_64px_rgba(0,0,0,0.52)] [backdrop-filter:blur(28px)_saturate(180%)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="song-info-title"
    >
      <div className="px-5 pt-4 pb-3.5 text-center">
        <h2 id="song-info-title" className="text-[17px] leading-[22px] font-bold tracking-[-0.01em]">
          {t('songInfo.title')}
        </h2>
        <p className="mt-1 line-clamp-2 text-[13px] leading-[17px] font-medium text-white/95">{track.title}</p>
        {artists && <p className="truncate text-[13px] leading-[17px] text-white/60">{artists}</p>}
      </div>

      <dl className="max-h-[min(460px,calc(100vh-200px))] overflow-y-auto border-t border-white/12 px-5 pb-2 [scrollbar-width:none]">
        {standardRows.map(([label, value]) => (
          <div key={label} className="flex items-baseline justify-between gap-4 border-t border-white/10 py-2.5 first:border-t-0">
            <dt className="w-[116px] shrink-0 text-[13px] leading-[18px] text-white/60">{label}</dt>
            <dd className="min-w-0 flex-1 text-right text-[13px] leading-[18px] break-words select-text">
              {value ? (
                <span className="text-white">{value}</span>
              ) : loading ? (
                <Loader2 size={14} className="ml-auto inline-block align-[-2px] animate-spin text-white/50" aria-label={t('songInfo.loadingField', { label })} />
              ) : (
                <span className="text-white/45">{t('songInfo.unavailable')}</span>
              )}
            </dd>
          </div>
        ))}

        {extraRows
          .filter(([, value]) => value)
          .map(([label, value, copyable]) => (
            <div key={label} className="flex items-baseline justify-between gap-4 border-t border-white/10 py-2.5">
              <dt className="w-[116px] shrink-0 text-[13px] leading-[18px] text-white/60">{label}</dt>
              <dd className="min-w-0 flex-1 text-right text-[13px] leading-[18px] break-words text-white select-text">
                {copyable ? (
                  <span className="inline-flex max-w-full items-center justify-end gap-1.5">
                    <button
                      className="shrink-0 rounded-full p-1 text-white/55 transition-colors hover:bg-white/12 hover:text-white"
                      aria-label={t('songInfo.copyField', { label })}
                      onClick={() => void copyText(value!, t('songInfo.copiedField', { label }))}
                    >
                      <Copy size={13} />
                    </button>
                    <span className="min-w-0 break-all">{value}</span>
                  </span>
                ) : (
                  value
                )}
              </dd>
            </div>
          ))}

        {info?.credits.map((credit) => (
          <div key={`${credit.role}-${credit.text}`} className="flex items-baseline justify-between gap-4 border-t border-white/10 py-2.5">
            <dt className="w-[116px] shrink-0 text-[13px] leading-[18px] text-white/60">{credit.role}</dt>
            <dd className="min-w-0 flex-1 text-right text-[13px] leading-[18px] break-words text-white select-text">
              {credit.text}
            </dd>
          </div>
        ))}

        {info?.failed && (
          <p className="pt-1 pb-2 text-[12px] leading-[16px] text-red">{t('songInfo.loadError')}</p>
        )}
      </dl>

      {info?.failed && (
        <div className="border-t border-white/12 p-2 pb-0">
          <button
            className="w-full rounded-[18px] py-2 text-[15px] font-medium text-white/90 hover:bg-white/10"
            onClick={() => void query.refetch()}
          >
            {t('common.retry')}
          </button>
        </div>
      )}
      <div className="border-t border-white/12 p-2">
        <button
          className="w-full rounded-[18px] py-2.5 text-[15px] font-semibold text-white hover:bg-white/10"
          onClick={close}
        >
          {t('common.done')}
        </button>
      </div>
    </div>
  );
}

/** Mounted once in AppShell. */
export function SongInfoDialog() {
  const track = useSongInfo((s) => s.track);

  useEffect(() => {
    if (!track) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [track]);

  if (!track) return null;

  return createPortal(
    <div className="fixed inset-0 z-(--z-modal) grid place-items-center p-4">
      {/* The screen's dim and blur sit beside the card, not around it: an ancestor with a
          backdrop-filter would become the card's backdrop root, leaving the card nothing to blur. */}
      <div
        className="absolute inset-0 animate-fade bg-black/32 backdrop-blur-[10px] backdrop-saturate-[120%]"
        onPointerDown={close}
        aria-hidden="true"
      />
      <SongInfoCard key={track.videoId} track={track} />
    </div>,
    document.body,
  );
}
