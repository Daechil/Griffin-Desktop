import { writeLrc } from '@/lyrics/lrc';
import { endMs, hasKnownEnd, isGap, line, MIN_GAP_MS, withoutDoubledGaps, type LyricLine, type LyricWord } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import { writeTtml } from '@/lyrics/ttml';
import type { Segment, VersionTimeMap } from '@/playback/versionSwitch';

/**
 * Words timed to a song, put on the clock of its music video.
 *
 * Every map here runs SONG TIME → VIDEO TIME. What YouTube says about a playing
 * video runs the other way, so it goes in as `map.inverted()`.
 */

declare module '@/lyrics/repository' {
  interface LyricsResult {
    /** The times were a song's and are its music video's now. */
    retimed?: boolean;
  }
}

/** A moment of the song within [s]'s stretch, held to its edges, as video time. */
const within = (s: Segment, songMs: number) => s.toStartMs + Math.min(Math.max(songMs - s.fromStartMs, 0), s.durationMs);

const holding = (segments: readonly Segment[], songMs: number) =>
  segments.find((s) => songMs >= s.fromStartMs && songMs < s.fromStartMs + s.durationMs);

/**
 * The shared stretch a line belongs to: the one it starts in, or, starting just
 * before one, the one most of it is sung in. None when the video leaves it out.
 */
function homeOf(segments: readonly Segment[], l: LyricLine): Segment | undefined {
  const started = holding(segments, l.timeMs);
  if (started || !hasKnownEnd(l)) return started;
  const end = endMs(l);
  const inside = (s: Segment) => Math.min(end, s.fromStartMs + s.durationMs) - Math.max(l.timeMs, s.fromStartMs);
  return segments.find((s) => inside(s) > 0 && inside(s) * 2 >= end - l.timeMs);
}

function lineOnVideoTime(segments: readonly Segment[], home: Segment, l: LyricLine): LyricLine {
  // A word is sung in one go: it stays in the stretch it starts in, and ends with it at the latest.
  const wordAt = (w: LyricWord): LyricWord => {
    const s = holding(segments, w.startMs) ?? home;
    const at = <T extends { startMs: number; endMs: number }>(part: T): T => ({ ...part, startMs: within(s, part.startMs), endMs: within(s, part.endMs) });
    return { ...at(w), syllables: w.syllables.map(at) };
  };
  return {
    ...l,
    timeMs: within(home, l.timeMs),
    words: l.words.map(wordAt),
    sungUntilMs: l.sungUntilMs === null ? null : within(home, l.sungUntilMs),
    background: l.background && lineOnVideoTime(segments, holding(segments, l.background.timeMs) ?? home, l.background),
  };
}

/** The stretches of the video before and between what it shares with the song, long enough to rest in. */
function videoOnly(segments: readonly Segment[]): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  let reached = 0;
  for (const s of [...segments].sort((a, b) => a.toStartMs - b.toStartMs)) {
    if (s.toStartMs - reached >= MIN_GAP_MS) out.push({ from: reached, to: s.toStartMs });
    reached = Math.max(reached, s.toStartMs + s.durationMs);
  }
  return out;
}

/**
 * Song lines on video time. Lines the video leaves out are gone, and a stretch
 * only the video has (talk, a scene) is a rest when it lasts 4 s or more, as
 * the instrumental breaks are.
 */
export function songLinesOnVideoTime(lines: readonly LyricLine[], songToVideo: VersionTimeMap): LyricLine[] {
  const { segments } = songToVideo;
  const moved = lines
    .flatMap((l) => {
      const home = homeOf(segments, l);
      return home ? [lineOnVideoTime(segments, home, l)] : [];
    })
    .sort((a, b) => a.timeMs - b.timeMs);
  for (const { from, to } of videoOnly(segments)) {
    const next = moved.findIndex((l) => l.timeMs >= from);
    const at = next < 0 ? moved.length : next;
    const before = moved[at - 1];
    // A line sung on both sides of the scene stays the current one through it.
    if (before && !isGap(before) && endMs(before) > to) continue;
    // Without an end of its own the line would be drawn as sung until the next one, scene and all.
    if (before && !isGap(before) && !hasKnownEnd(before)) moved[at - 1] = { ...before, sungUntilMs: from };
    moved.splice(at, 0, line(from, ''));
  }
  const kept = moved.filter((l, i) => {
    const next = moved.slice(i + 1).find((n) => !isGap(n));
    return !isGap(l) || !next || next.timeMs - l.timeMs >= MIN_GAP_MS;
  });
  return withoutDoubledGaps(kept);
}

/** A song's lyrics on video time in every form they are drawn, saved or measured in. Null when none are left. */
export function songLyricsOnVideoTime(result: LyricsResult, songToVideo: VersionTimeMap): LyricsResult | null {
  if (!result.synced) return null;
  const lines = songLinesOnVideoTime(result.lines, songToVideo);
  if (!lines.some((l) => l.text.trim())) return null;
  return {
    ...result,
    lines,
    retimed: true,
    // It was the song's, and these are on the video's time now.
    matchedDurationSec: undefined,
    ttml: writeTtml(lines),
    lrc: writeLrc(lines),
    // The document is ours now, in the format the provider's was.
    rawFormat: result.rawFormat ?? 'lrc',
    wordSynced: lines.some((l) => l.words.length),
    synced: lines.some((l) => l.timeMs > 0 || l.words.length),
  };
}
