import { useEffect, useMemo } from 'react';
import { useConnect } from '@/connect/session';
import { useT, type I18nKey } from '@/i18n';
import { useLyrics } from '@/lyrics/useLyrics';
import { usePlayer } from '@/state/player';
import { lyricsIdOf } from './lyricsId';
import { startDeltas } from './delta/deltaRunner';
import type { WindowEvidence } from './measure';
import type { AutoSync } from './offsets';
import { startRunner } from './runner';
import { setAutoSync, songRecord, useSyncRecords } from './store';

/**
 * Observing: with the lyrics sync info on, songs are measured and the results
 * written down and shown, and that is all. Whoever has it off pays nothing: no
 * download, no model. It follows the setting that shows the results and no
 * other: Stats for Nerds alone must not measure what it does not show.
 */

/** Never in the place of a result that is in use, or that waits for an answer. */
export function keepObserved(trackKey: string, auto: AutoSync) {
  const state = songRecord(trackKey)?.auto?.state;
  if (state === undefined || state === 'recorded' || state === 'rejected') setAutoSync(trackKey, auto);
}

/** Follows the setting from here on; returns what ends that, and any measurement with it. */
function startObserving(): () => void {
  const enabled = () => usePlayer.getState().showLyricsSyncStats;
  let stop: (() => void) | null = null;
  const follow = () => {
    if (enabled() === !!stop) return;
    stop?.();
    stop = !enabled()
      ? null
      : startRunner({
          enabled,
          observing: true,
          measure: async (job, signal) => (await import('./measure')).measureSong(job, signal),
          keep: (job, auto) => keepObserved(job.trackId, auto),
        });
  };
  follow();
  const unfollow = usePlayer.subscribe(follow);
  return () => {
    unfollow();
    stop?.();
  };
}

/** What ends the observing under way. */
let ending: (() => void)[] | null = null;

/**
 * From the first call on, lossless sounds are compared with YouTube's, and songs
 * are observed while the lyrics sync info is on; the calls after it change nothing.
 */
export function observe() {
  ending ??= [startObserving(), startDeltas()];
}

/** Leaves no timer and no subscription of observe() behind, and lets it be called anew. The app never does; tests have to. */
export function stopObserving() {
  for (const end of ending ?? []) end();
  ending = null;
}

const VERDICTS: Record<AutoSync['kind'], I18nKey> = {
  constant: 'stats.measuredConstant',
  verified: 'stats.measuredVerified',
  inconsistent: 'stats.measuredInconsistent',
  unsure: 'stats.measuredUnsure',
};

const seconds = (ms: number) => `${ms < 0 ? '-' : '+'}${(Math.abs(ms) / 1000).toFixed(2)}`;
const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

/**
 * What was measured of the song that plays, for the lyrics it has now. Songs
 * are observed beside the docked lyrics too, where these stats are not.
 */
export function MeasureStats() {
  const t = useT();
  useEffect(observe, []);
  const videoId = usePlayer((s) => s.nowPlaying?.videoId ?? '');
  const auto = useSyncRecords((s) => s.records.get(videoId)?.auto);
  const here = useConnect((s) => !s.remote);
  const lines = useLyrics().data?.lines;
  const lyricsId = useMemo(() => (lines ? lyricsIdOf(lines) : null), [lines]);
  if (!here || !auto?.evidence || auto.lyricsId !== lyricsId) return null;
  const { evidence } = auto;

  const describe = (w: WindowEvidence) => {
    /** A cross after each number that failed its test. */
    const mark = (value: string | number, ...tests: WindowEvidence['failed']) => `${value}${tests.some((test) => w.failed.includes(test)) ? '✗' : ''}`;
    return t('stats.measuredWindow', {
      at: clock(w.centerSec),
      offset: mark(w.ms === null ? '?' : seconds(w.ms), 'unscored'),
      score: mark(w.score.toFixed(2), 'score'),
      rival: mark(`${w.lead.toFixed(2)} (×${w.ratio.toFixed(1)})`, 'rival'),
      prominence: mark(w.prominence.toFixed(1), 'prominence'),
      edge: mark(w.edgeSec === null ? '?' : w.edgeSec.toFixed(1), 'edge'),
      voice: mark(`${w.voice.high.toFixed(2)}/${w.voice.range.toFixed(2)}/${Math.round(w.voice.sung * 100)}%`, 'voice'),
      phrases: mark(w.phrases, 'phrases'),
      gain: mark(w.gain.toFixed(2), 'gain'),
      verdict: t(w.failed.length ? 'stats.measuredFailed' : 'stats.measuredPassed'),
      source: t(w.source === 'fresh' ? 'stats.measuredFresh' : w.source === 'reused' ? 'stats.measuredReused' : 'stats.measuredUnheard'),
    });
  };
  const hasOne = auto.kind === 'constant' || auto.kind === 'verified';
  const rows = [
    [
      t('stats.measured', {
        offset: hasOne ? seconds(auto.ms) : '?',
        verdict: t(VERDICTS[auto.kind]),
        sure: evidence.windows.filter((w) => !w.failed.length).length,
        asked: evidence.windowsAsked,
      }),
      evidence.action === 'propose' && t('stats.measuredProposal'),
      evidence.wide && t('stats.measuredWide'),
    ]
      .filter(Boolean)
      .join(' · '),
    ...evidence.windows.map(describe),
  ];
  // Wrapped like the line above: every number here is one somebody has come to read.
  return rows.map((text, i) => (
    <span key={i} className="[overflow-wrap:anywhere] text-tertiary" title={text} data-testid="nerd-stats-measured">
      {text}
    </span>
  ));
}
