import { align, type SongResult, type WindowReading } from './align/decide';
import type { VocalWindow } from './align/score';
import { buildTarget, HOP_SEC } from './align/target';
import { alignWhole, joined, stretches } from './align/whole';
import { youtubeKey } from './audioIdentity';
import type { AutoSync } from './offsets';
import { ALGO, type Job } from './runner';
import { youtubeVocals, type VocalRequest, type VocalSource } from './vocalSource';

/**
 * Measures one song and writes down everything that was gone by, in numbers:
 * other thresholds can then be tried on it without listening again. Nothing
 * here moves any words.
 */

/** One stretch of the song, or all of it: the raw number behind each test, and which of them it failed. */
export interface WindowEvidence {
  centerSec: number;
  /** AutoMix's kept analysis, which does not know how loud its frames were, or the model's own run. Null when it could not be heard. */
  source: VocalSource | null;
  /** How far the sound is behind the lyrics here. */
  ms: number | null;
  score: number;
  /** Over the best other peak: by how much, and how many times. */
  lead: number;
  ratio: number;
  prominence: number;
  /** From the best move to the nearest end of the search. Null without a best one. */
  edgeSec: number | null;
  /** The loud frames' share of voice, how far that is above the quiet ones', and how much of the time is sung. */
  voice: { high: number; range: number; sung: number };
  phrases: number;
  gain: number;
  /** Empty when the window is believed. */
  failed: WindowReading['flaws'];
}

export interface Evidence {
  /** How many windows the song was held to (K), settled before anything was heard. */
  windowsAsked: number;
  /** Looked for up to 45 s away instead of 6. */
  wide: boolean;
  /** What the table allows this result, before the first release's limit; [AutoSync.state] does not follow it here. */
  action: SongResult['action'];
  drift?: SongResult['drift'];
  /** The whole song, its first half and its second; the windows of a wide search are 43 s each. */
  windows: WindowEvidence[];
}

const round = (value: number, digits = 3) => Number(value.toFixed(digits));

const QUIET_DB = -45;
const VOICED = 0.35;

/** What align/score.ts judges a window's voice by before it stretches the curve, which it does not hand on. */
export function voiceNumbers({ vocals, levelDb }: Pick<VocalWindow, 'vocals' | 'levelDb'>): WindowEvidence['voice'] {
  const n = vocals.length;
  if (!n) return { high: 0, range: 0, sung: 0 };
  const heard = Array.from(vocals, (v, f) => (levelDb[f]! >= QUIET_DB && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0));
  const smooth = heard.map((v, f) => [heard[Math.max(0, f - 1)]!, v, heard[Math.min(n - 1, f + 1)]!].sort((a, b) => a - b)[1]!);
  const sorted = [...smooth].sort((a, b) => a - b);
  const at = (q: number) => {
    const place = (n - 1) * q;
    const low = Math.floor(place);
    return sorted[low]! + (sorted[Math.min(low + 1, n - 1)]! - sorted[low]!) * (place - low);
  };
  const high = at(0.9);
  return { high, range: high - at(0.2), sung: smooth.filter((v) => v > VOICED).length / n };
}

const NEAR_SEC = 6;
const AROUND_GUESS_SEC = 2;
const WIDE_SEC = 45;

/** A wide search scores 6 s to each side of its guess and takes the best within 2 s of it. */
function edgeOf({ measuredSec, sums }: WindowReading, wide: boolean): number | null {
  if (measuredSec === null) return null;
  const guess = wide ? (sums.from + (sums.parts.length - 1) / 2) * HOP_SEC : 0;
  const near = (wide ? AROUND_GUESS_SEC : NEAR_SEC) - Math.abs(measuredSec - guess);
  return round(Math.max(0, wide ? Math.min(near, WIDE_SEC - Math.abs(measuredSec)) : near), 2);
}

export interface Heard {
  window: VocalWindow | null;
  source: VocalSource | null;
}

export function evidenceOf(result: SongResult, heard: ReadonlyMap<number, Heard>, wide: boolean): Evidence {
  return {
    windowsAsked: result.windowsAsked,
    wide,
    action: result.action,
    ...(result.drift && { drift: result.drift }),
    windows: result.readings.map((r) => {
      const { window, source } = heard.get(r.centerSec) ?? { window: null, source: null };
      const { high, range, sung } = voiceNumbers(window ?? { vocals: [], levelDb: [] });
      return {
        centerSec: round(r.centerSec, 2),
        source,
        ms: r.measuredSec === null ? null : Math.round(r.measuredSec * 1000),
        score: round(r.score),
        lead: round(r.score - r.rival),
        ratio: round(r.ratio, 2),
        prominence: round(r.prominence, 2),
        edgeSec: edgeOf(r, wide),
        voice: { high: round(high), range: round(range), sung: round(sung) },
        phrases: r.phrases,
        gain: round(r.gain),
        failed: r.flaws,
      };
    }),
  };
}

/** What was heard of the whole song and of each half, under the middles of [result]'s readings. */
function heardInParts({ readings }: SongResult, heard: ReadonlyMap<number, Heard>, durationSec: number): Map<number, Heard> {
  const song = joined([...heard.values()].map((h) => h.window), durationSec);
  const frames = song.heard.length;
  const halves = [[0, frames], [0, frames >> 1], [frames >> 1, frames]] as const;
  return new Map(
    readings.map((r, i) => {
      const inPart = (_: number, f: number) => !!song.heard[f] && f >= halves[i]![0] && f < halves[i]![1];
      const vocals = song.vocals.filter(inPart);
      return [r.centerSec, vocals.length ? { window: { startFrame: halves[i]![0], vocals, levelDb: song.levelDb.filter(inPart), seams: [] }, source: 'fresh' } : { window: null, source: null }];
    }),
  );
}

/** The song's sound against the lyrics' own times: neither the global value nor one set by hand comes in. Always `recorded`. */
export async function measureSong(job: Job, signal: AbortSignal): Promise<AutoSync> {
  signal.throwIfAborted();
  const { trackId, durationSec, playing, lines, lyricsId, wide } = job;
  const target = buildTarget(lines, durationSec);
  if (!target) throw new Error('no line is sung at a known time');

  const heard = new Map<number, Heard>();
  /** One download, however often a wide search goes back for more. */
  const kept = {};
  const hearing = (request: Pick<VocalRequest, 'playing'>, centersOf: (center: number) => number[]) => async (center: number) => {
    if (!heard.has(center)) {
      const centersSec = centersOf(center);
      const { windows, sources } = await youtubeVocals({ videoId: trackId, durationSec, centersSec, mayDownload: true, ...request }, signal, kept);
      centersSec.forEach((c, i) => heard.set(c, { window: windows[i]!, source: sources[i]! }));
    }
    return heard.get(center)!.window;
  };
  const result = wide
    ? await align({ target, durationSec, wide, vocalsAt: hearing({ playing }, (center) => [center]) })
    : // All of it at the first question: decoded once, by one worker. Nothing of AutoMix's analysis, which lacks the loudness this goes by.
      await alignWhole({ lines, durationSec, vocalsAt: hearing({ playing: null }, () => stretches(durationSec)) });
  return {
    ms: result.ms ?? 0,
    audioKey: youtubeKey(trackId),
    lyricsId,
    algo: ALGO,
    kind: result.kind,
    state: 'recorded',
    confidence: round(result.confidence),
    at: Date.now(),
    evidence: evidenceOf(result, wide ? heard : heardInParts(result, heard, durationSec), wide),
  };
}
