import { useConnect } from '@/connect/session';
import { useT } from '@/i18n';
import type { LyricLine } from '@/lyrics/model';
import { ttmlTime } from '@/lyrics/parse';
import type { LyricsResult } from '@/lyrics/repository';
import { formatLyricsOffset } from '@/lyrics/settings';
import { useLyrics } from '@/lyrics/useLyrics';
import { usePlayer } from '@/state/player';
import { useAudioIdentity } from './audioIdentity';
import { useAppliedOffset } from './useEffectiveOffset';

/**
 * How far the last sung line starts from the end of the song: a large gap, or
 * one past the end, means the words were timed to another cut. Null while the
 * length is unknown or the lyrics carry no times.
 */
export function lastLineGapMs(lines: readonly LyricLine[], durationSec: number): number | null {
  const last = lines.findLast((l) => l.text.trim() !== '');
  if (!last || last.timeMs <= 0 || !(durationSec > 0)) return null;
  return last.timeMs - Math.round(durationSec * 1000);
}

/** The length the provider's own TTML states for its cut. A document we wrote ourselves says nothing about it. */
export function bodyDurationMs(result: Pick<LyricsResult, 'ttml' | 'rawFormat'>): number | null {
  if (result.rawFormat !== 'ttml') return null;
  const ms = ttmlTime(/<body\b[^>]*\sdur\s*=\s*["']([^"']+)["']/.exec(result.ttml)?.[1]);
  return ms !== null && ms > 0 ? ms : null;
}

/** The lyrics sync info's line on why the lyrics may be off. Numbers and the provider's name only, never the words. */
export function LyricsSyncStats() {
  const t = useT();
  const result = useLyrics().data;
  const durationSec = usePlayer((s) => s.nowPlaying?.durationSec ?? 0);
  const { globalMs, song } = useAppliedOffset(usePlayer((s) => s.nowPlaying?.videoId ?? ''));
  const loaded = usePlayer((s) => (s.nowPlaying?.stream ? s.nowPlaying.videoId : null));
  const here = useConnect((s) => !s.remote); // a phone's sound is not this computer's
  const audioKey = useAudioIdentity((s) => (here && s.trackId === loaded ? s.audioKey : null));
  if (!result) return null;
  const gap = lastLineGapMs(result.lines, durationSec);
  const body = bodyDurationMs(result);
  const text = [
    t('stats.lyricsSync', {
      provider: result.source === 'local' ? t('stats.localStorage') : result.label,
      gap: gap === null ? '?' : formatLyricsOffset(gap),
      offset: formatLyricsOffset(globalMs),
    }),
    song.source !== 'none' && `${t('lyricsSync.tabSong')} ${formatLyricsOffset(song.songMs)}`,
    body !== null && `body dur ${formatClock(body)}`,
    audioKey && t('stats.audioKey', { key: audioKey }),
  ]
    .filter(Boolean)
    .join(' · ');
  // Wrapped, unlike the lines above it: the sound's name comes last, and the column is narrower than all this.
  return (
    <span className="[overflow-wrap:anywhere] text-tertiary" title={text} data-testid="nerd-stats-lyrics">
      {text}
    </span>
  );
}

/** "3:46.5" */
function formatClock(ms: number): string {
  const tenths = Math.round(ms / 100);
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`;
}
