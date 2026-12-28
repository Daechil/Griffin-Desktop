import { endMs, hasKnownEnd, isInstrumentalMark, type LyricLine } from '@/lyrics/model';

/**
 * What a song's lyrics say should be heard: for every frame whether somebody
 * sings, how far that can be trusted, and where phrases begin. score.ts slides
 * this along the vocals that were really found.
 *
 * Pure arithmetic without a model, a store or a clock. The Android app keeps
 * the same rules; alignGolden.fixture.json holds both to the same answers.
 */

/** Seconds a frame lasts: one hop of the vocal model, 1024 samples at 44.1 kHz. */
export const HOP_SEC = 1024 / 44100;

/** The frame a moment falls in. Halves go up, also below zero: Kotlin's Math.round, not kotlin.math.round. */
export const frameOf = (sec: number) => Math.round(sec / HOP_SEC);

/** How finely the lyrics are timed: by word, by line with an end, or by line starts alone. */
export type LyricsKind = 'word' | 'lineEnd' | 'lineStart';

export interface Target {
  kind: LyricsKind;
  /** Frames from 0 s to the end of the song or of the last line, whichever is later. */
  frames: number;
  /** 1 where singing is expected. */
  sung: Float64Array;
  /** How far [sung] can be trusted, 0 to 1. */
  weight: Float64Array;
  /** A bell on every phrase start. */
  starts: Float64Array;
  /** The same starts in seconds. */
  phraseStartsSec: number[];
  /** Lines somebody sings: credits, section names and rests are not among them. */
  lineCount: number;
}

/** Pauses inside a line shorter than this are sung through. */
const BRIDGE_SEC = 0.35;
/** A pause between known ends has to last this long before "nobody sings" is believed. */
const REST_SEC = 1.5;
/** A phrase starts after at least this much silence. */
const PHRASE_PAUSE_SEC = 0.6;
const BACKGROUND_WEIGHT = 0.5;

const GUESS_MIN_SEC = 0.8;
const GUESS_MAX_SEC = 6;
const GUESS_BEFORE_NEXT_SEC = 0.15;
/** Singers have stopped by this long before the next line. */
const QUIET_BEFORE_NEXT_SEC = 0.3;

const CREDITS = /^(?:작사|작곡|편곡|lyrics by|composed|produced|作词|作曲|编曲)/i;
const CREDITS_WITHIN_SEC = 20;
const SECTION_NAME = /^\[[^\]]*\]$/;

/** How wide a phrase start is spread, as a standard deviation: line times set by hand waver more. */
export const spreadSecOf = (kind: LyricsKind) => (kind === 'word' ? 0.06 : 0.1);

/** Weights of a bell around its middle frame; the peak is 1. */
export function bell(sigmaSec: number): Float64Array {
  const sigma = sigmaSec / HOP_SEC;
  const reach = Math.ceil(4 * sigma);
  return Float64Array.from({ length: 2 * reach + 1 }, (_, i) => Math.exp(-0.5 * ((i - reach) / sigma) ** 2));
}

/** How long a line takes to sing, from its letters: for lines that only say when they start. */
export function guessedLengthSec(text: string): number {
  let sec = 0;
  for (const c of text.normalize('NFC')) {
    if (/[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}ー]/u.test(c)) sec += 0.28;
    else if (/\p{Script=Han}/u.test(c)) sec += 0.4;
    else if (/[\p{L}\p{N}]/u.test(c)) sec += 0.075;
  }
  return sec;
}

type Span = readonly [from: number, to: number];

/** When a line's words are sung, short pauses filled in. */
function wordSpans(l: LyricLine): Span[] {
  const out: [number, number][] = [];
  for (const w of [...l.words].sort((a, b) => a.startMs - b.startMs)) {
    const from = w.startMs / 1000;
    const to = Math.max(from, w.endMs / 1000);
    const last = out.at(-1);
    if (last && from - last[1] < BRIDGE_SEC) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

const spansOf = (l: LyricLine): Span[] => (l.words.length ? wordSpans(l) : l.sungUntilMs !== null ? [[l.timeMs / 1000, Math.max(l.timeMs, l.sungUntilMs) / 1000]] : []);

/** The lines there are, in order, and which of them somebody sings: not credits, section names or lines that share the time 0. */
export function writtenLines(lines: readonly LyricLine[], durationSec: number) {
  // Rests and lone notes only say that nobody sings, which the lines around them say too; parsers place them differently.
  const written = lines.filter((l) => l.text.trim() !== '' && !isInstrumentalMark(l.text)).sort((a, b) => a.timeMs - b.timeMs);
  const atZero = written.filter((l) => l.timeMs === 0).length;
  const isSung = (l: LyricLine) => {
    const text = l.text.trim();
    const sec = l.timeMs / 1000;
    if (atZero > 1 && l.timeMs === 0) return false;
    if (SECTION_NAME.test(text)) return false;
    return !(CREDITS.test(text) && (sec < CREDITS_WITHIN_SEC || sec > durationSec - CREDITS_WITHIN_SEC));
  };
  return { written, isSung };
}

/** How long a line that does not say when it ends is taken to be sung, if the next one starts at [nextSec]. */
export function guessedEndSec(l: LyricLine, nextSec: number | null): number {
  const start = l.timeMs / 1000;
  const longest = Math.min(nextSec === null ? Infinity : nextSec - GUESS_BEFORE_NEXT_SEC - start, GUESS_MAX_SEC);
  return start + Math.max(0, Math.min(Math.max(guessedLengthSec(l.text), GUESS_MIN_SEC), longest));
}

/** Null when no line is sung at a known time. */
export function buildTarget(lines: readonly LyricLine[], durationSec: number): Target | null {
  const { written, isSung } = writtenLines(lines, durationSec);
  const sungLines = written.filter(isSung);
  if (!sungLines.length) return null;

  const share = (test: (l: LyricLine) => boolean) => sungLines.filter(test).length * 2 >= sungLines.length;
  const kind: LyricsKind = share((l) => l.words.length > 0) ? 'word' : share(hasKnownEnd) ? 'lineEnd' : 'lineStart';

  const lead: Span[] = [];
  const answering: Span[] = [];
  /** Nobody sings here, short as it is. */
  const quiet: Span[] = [];
  /** Nothing can be said about these; an open end runs to the end of the song. */
  const unknown: Span[] = [];
  const phraseStartsSec: number[] = [];
  let reached = 0;
  sungLines.forEach((l, i) => {
    const start = l.timeMs / 1000;
    const next = sungLines[i + 1] ? sungLines[i + 1]!.timeMs / 1000 : null;
    if (start - reached >= PHRASE_PAUSE_SEC) phraseStartsSec.push(start);
    if (i === 0 && kind === 'lineStart') {
      unknown.push([0, start - QUIET_BEFORE_NEXT_SEC]);
      quiet.push([Math.max(0, start - QUIET_BEFORE_NEXT_SEC), start]);
    }
    const spans = spansOf(l);
    if (spans.length) {
      lead.push(...spans);
      reached = Math.max(reached, spans.at(-1)![1]);
    } else {
      const end = guessedEndSec(l, next);
      lead.push([start, end]);
      unknown.push([end, next === null ? Infinity : next - QUIET_BEFORE_NEXT_SEC]);
      if (next !== null) quiet.push([Math.max(end, next - QUIET_BEFORE_NEXT_SEC), next]);
      reached = Math.max(reached, end);
    }
    if (l.background) {
      const answer = spansOf(l.background);
      answering.push(...answer);
      if (answer.length) reached = Math.max(reached, endMs(l.background) / 1000);
    }
  });
  // A line nobody sings hides what is heard until the next one, unless it says when it is over.
  for (const l of written) {
    if (isSung(l)) continue;
    const start = l.timeMs / 1000;
    const next = sungLines.find((s) => s.timeMs >= l.timeMs);
    unknown.push([start, Math.min(next ? next.timeMs / 1000 : Infinity, hasKnownEnd(l) ? endMs(l) / 1000 : Infinity)]);
  }

  const endSec = Math.max(durationSec, reached);
  const frames = Math.ceil(endSec / HOP_SEC);
  const sung = new Float64Array(frames);
  const weight = new Float64Array(frames);
  const paint = ([from, to]: Span, isSungHere: number, trust: number) => {
    const until = Math.min(frames, to === Infinity ? frames : frameOf(to));
    for (let f = Math.max(0, frameOf(from)); f < until; f++) {
      sung[f] = isSungHere;
      weight[f] = trust;
    }
  };

  // What is left between everything known or doubted is a rest, once it lasts.
  let from = 0;
  for (const [a, b] of [...lead, ...answering, ...unknown].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    if (a - from >= REST_SEC) paint([from, a], 0, 1);
    from = Math.max(from, b);
  }
  if (endSec - from >= REST_SEC) paint([from, endSec], 0, 1);
  // The later ones win where they meet: singing that is written down is sung.
  for (const span of unknown) paint(span, 0, 0);
  for (const span of quiet) paint(span, 0, 1);
  for (const span of answering) paint(span, 1, BACKGROUND_WEIGHT);
  for (const span of lead) paint(span, 1, 1);

  const starts = new Float64Array(frames);
  const shape = bell(spreadSecOf(kind));
  const reach = (shape.length - 1) / 2;
  for (const sec of phraseStartsSec) {
    const at = frameOf(sec);
    for (let i = 0; i < shape.length; i++) {
      const f = at + i - reach;
      if (f >= 0 && f < frames) starts[f]! += shape[i]!;
    }
  }
  return { kind, frames, sung, weight, starts, phraseStartsSec, lineCount: sungLines.length };
}
