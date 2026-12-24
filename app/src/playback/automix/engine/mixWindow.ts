// GRIFFIN: shared outgoing mix-window helper porting BitChord-PC 131a06fc
// ("no automatic mix starts before 75% of the outgoing song") to the older
// AutoMix engine so AutoDJ, transition-scheduler, mixOverview and loopMix agree.
import { BEATS_PER_BAR, downbeatAtOrAfter, phraseAtOrAfter, phraseAtOrBefore, type Grid } from './grid';

/**
 * No automatic mix starts before this share of the outgoing song: a mix belongs
 * in its last quarter. An analyzer outro before this mark is a mid-song dip.
 */
export const LAST_PART_SHARE = 0.75;
/** A blend finishes at least this far before the outgoing track's end. */
export const END_GUARD_SEC = 0.3;
/** Plain equal-power crossfade length when no usable outgoing beat grid exists. */
export const FALLBACK_CROSSFADE_SEC = 12;

/** Musical blend lengths, in bars, that a grid blend steps down through on short songs. */
const GRID_BAR_TIERS = [16, 8, 4, 2, 1] as const;

export interface OutgoingMixWindow {
  /** Outgoing track time where the blend starts (>= 75% of duration). */
  startSec: number;
  /** Blend length in outgoing track seconds (startSec + blendInputSec <= durationSec). */
  blendInputSec: number;
  /** Chosen musical bar count (0 for crossfade or ultra-short sub-bar clamp). */
  bars: number;
}

/** Earliest outgoing track time allowed for an automatic mix start (75% of duration). */
export function lastQuarterStart(durationSec: number): number {
  return Math.max(0, durationSec) * LAST_PART_SHARE;
}

/**
 * Resolves the outgoing outro anchor: an outro before 75% of the duration is a
 * mid-song energy dip and is ignored in favor of the track's end.
 */
export function effectiveOutroStart(outroStartSec: number | null | undefined, durationSec: number): number {
  const dur = Math.max(0, durationSec);
  const lastPart = lastQuarterStart(dur);
  if (outroStartSec != null && Number.isFinite(outroStartSec) && outroStartSec >= lastPart) {
    return Math.min(outroStartSec, dur);
  }
  return dur;
}

/** Latest outgoing track time a blend may end at without running past the track. */
export function outgoingEndLimit(durationSec: number): number {
  const dur = Math.max(0, durationSec);
  const lastPart = lastQuarterStart(dur);
  return Math.min(dur, Math.max(lastPart, dur - END_GUARD_SEC));
}

function downbeatAtOrBefore(g: Grid, t: number): number {
  return g.downbeatSec + Math.floor((t - g.downbeatSec) / g.barSec) * g.barSec;
}

/**
 * Outgoing window for a plain crossfade (no usable outgoing grid).
 * Starts at >= 75% of duration and shortens the blend on short tracks so it
 * never runs past the end.
 */
export function planOutgoingCrossfadeWindow(
  outroStartSec: number | null | undefined,
  durationSec: number,
  maxBlendSec = FALLBACK_CROSSFADE_SEC,
): OutgoingMixWindow {
  const dur = Math.max(0, durationSec);
  const lastPart = lastQuarterStart(dur);
  const endLimit = outgoingEndLimit(dur);
  const outro = Math.min(effectiveOutroStart(outroStartSec, dur), endLimit);
  const maxSpan = Math.max(0, endLimit - lastPart);
  const blendInputSec = Math.min(Math.max(0, maxBlendSec), maxSpan);
  const startSec = Math.min(endLimit - blendInputSec, Math.max(lastPart, outro - blendInputSec));
  return { startSec, blendInputSec, bars: 0 };
}

/**
 * Outgoing window for a grid-aligned blend or filter mix.
 * Guarantees startSec >= 75% of duration and startSec + blendInputSec <= endLimit,
 * stepping down musical bar counts on short tracks consistently across all callers.
 */
export function planOutgoingGridWindow(
  grid: Grid,
  outroStartSec: number | null | undefined,
  durationSec: number,
  requestedBars: number,
): OutgoingMixWindow {
  const dur = Math.max(0, durationSec);
  const lastPart = lastQuarterStart(dur);
  const endLimit = outgoingEndLimit(dur);
  const outro = effectiveOutroStart(outroStartSec, dur);
  const barSec = (BEATS_PER_BAR * 60) / grid.bpm;
  const maxBars = Math.max(1, Math.floor(requestedBars));
  const candidates = [maxBars, ...GRID_BAR_TIERS.filter((b) => b < maxBars)];

  // Pass 1: phrase-aligned, longest bar tier that starts in the last quarter and fits.
  for (const bars of candidates) {
    const blend = bars * barSec;
    const natural = Math.min(
      phraseAtOrBefore(grid, outro - blend),
      phraseAtOrBefore(grid, dur - blend - barSec),
    );
    if (natural >= lastPart && natural + blend <= endLimit) {
      return { startSec: natural, blendInputSec: blend, bars };
    }
    if (natural < lastPart) {
      const nextPhrase = phraseAtOrAfter(grid, lastPart);
      if (nextPhrase >= lastPart && nextPhrase + blend <= endLimit) {
        return { startSec: nextPhrase, blendInputSec: blend, bars };
      }
    }
  }

  // Pass 2: downbeat-aligned when no phrase boundary fits inside the last quarter (e.g. short tracks).
  for (const bars of candidates) {
    const blend = bars * barSec;
    const naturalBar = downbeatAtOrBefore(grid, Math.min(outro, endLimit) - blend);
    if (naturalBar >= lastPart && naturalBar + blend <= endLimit) {
      return { startSec: naturalBar, blendInputSec: blend, bars };
    }
    const nextBar = downbeatAtOrAfter(grid, lastPart);
    if (nextBar >= lastPart && nextBar + blend <= endLimit) {
      return { startSec: nextBar, blendInputSec: blend, bars };
    }
  }

  // Pass 3: ultra-short track where even 1 full bar does not fit after 75%.
  return { startSec: lastPart, blendInputSec: Math.max(0, endLimit - lastPart), bars: 0 };
}
