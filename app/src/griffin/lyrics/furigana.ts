/**
 * Exact TypeScript port of Griffin-Desktop `Furigana.kt`.
 *
 * Parses and strictly validates `{kanji|reading}` furigana markup so a reading
 * can never land over mismatched characters.
 */

import type { FuriganaScript } from './types';

export interface FuriganaSegment {
  base: string;
  ruby: string | null;
}

export const FURIGANA_SCRIPT_TAG: Record<FuriganaScript, string> = {
  hiragana: 'furigana-hira',
  hangul: 'furigana-hang',
};

export function furiganaScriptOf(tag: string | null | undefined): FuriganaScript | null {
  if (tag === FURIGANA_SCRIPT_TAG.hiragana) return 'hiragana';
  if (tag === FURIGANA_SCRIPT_TAG.hangul) return 'hangul';
  return null;
}

const OPEN = '{';
const BAR = '|';
const CLOSE = '}';

const HAN_RE = /^\p{Script=Han}$/u;
const HIRAGANA_RE = /^\p{Script=Hiragana}$/u;
const KANA_RE = /^[\p{Script=Hiragana}\p{Script=Katakana}]$/u;
const HANGUL_RE = /^\p{Script=Hangul}$/u;

/** Splits [markup] into base/ruby runs, or returns `null` when braces/bars are malformed. */
export function furiganaSegments(markupText: string): FuriganaSegment[] | null {
  const out: FuriganaSegment[] = [];
  let plainBuf = '';
  let i = 0;

  while (i < markupText.length) {
    const c = markupText[i]!;
    if (c === OPEN) {
      const bar = markupText.indexOf(BAR, i + 1);
      const close = markupText.indexOf(CLOSE, i + 1);
      if (bar < 0 || close < 0 || bar > close) return null;
      const base = markupText.substring(i + 1, bar);
      const ruby = markupText.substring(bar + 1, close);
      if (
        base.length === 0 ||
        base.includes(OPEN) ||
        base.includes(BAR) ||
        ruby.includes(OPEN) ||
        ruby.includes(BAR)
      ) {
        return null;
      }
      if (plainBuf.length > 0) {
        out.push({ base: plainBuf, ruby: null });
        plainBuf = '';
      }
      const trimmedRuby = ruby.trim();
      out.push({ base, ruby: trimmedRuby.length > 0 ? trimmedRuby : null });
      i = close + 1;
    } else if (c === BAR || c === CLOSE) {
      return null;
    } else {
      plainBuf += c;
      i++;
    }
  }

  if (plainBuf.length > 0) out.push({ base: plainBuf, ruby: null });
  return out;
}

/** The plain line spelled by [parts] without readings. */
export function furiganaPlain(parts: readonly FuriganaSegment[]): string {
  return parts.map((seg) => seg.base).join('');
}

/** Serializes [parts] back into `{base|ruby}` markup. */
export function furiganaMarkup(parts: readonly FuriganaSegment[]): string {
  let out = '';
  for (const seg of parts) {
    out += seg.ruby === null ? seg.base : `${OPEN}${seg.base}${BAR}${seg.ruby}${CLOSE}`;
  }
  return out;
}

/** Whether a character is a kanji or one of the marks standing for one (`々`, `〆`, `ヶ`). */
export function isKanji(c: string): boolean {
  return HAN_RE.test(c) || c === '々' || c === '〆' || c === 'ヶ';
}

export function hasKanji(text: string): boolean {
  for (const c of text) {
    if (isKanji(c)) return true;
  }
  return false;
}

function isKana(c: string): boolean {
  return KANA_RE.test(c);
}

function inScript(ruby: string, script: FuriganaScript): boolean {
  for (const c of ruby) {
    if (script === 'hiragana') {
      if (!(HIRAGANA_RE.test(c) || c === 'ー' || c === 'ゝ' || c === 'ゞ')) return false;
    } else {
      if (!(HANGUL_RE.test(c) || c === ' ')) return false;
    }
  }
  return true;
}

/**
 * Validates Claude's [answer] against [original] character-for-character.
 * Returns cleaned markup with valid readings, or `null` on any mismatch or if no reading survives.
 */
export function checkedFurigana(
  original: string,
  answer: string,
  script: FuriganaScript,
): string | null {
  if (original.includes(OPEN) || original.includes(BAR) || original.includes(CLOSE)) return null;
  const parts = furiganaSegments(answer.trim());
  if (!parts) return null;
  if (furiganaPlain(parts) !== original.trim()) return null;

  const kept: FuriganaSegment[] = parts.map((part) => {
    const { ruby, base } = part;
    if (ruby !== null && hasKanji(base) && ruby !== base && inScript(ruby, script)) {
      return part;
    }
    return { base, ruby: null };
  });

  // Merge adjacent bare runs so dropped readings leave canonical markup.
  const merged: FuriganaSegment[] = [];
  for (const part of kept) {
    const last = merged[merged.length - 1];
    if (part.ruby === null && last && last.ruby === null) {
      merged[merged.length - 1] = { base: last.base + part.base, ruby: null };
    } else {
      merged.push(part);
    }
  }

  if (!merged.some((part) => part.ruby !== null)) return null;
  return furiganaMarkup(merged);
}

/**
 * Whether [lines] are Japanese with kanji to read: requires at least one kana
 * (excluding pure Chinese) and at least one kanji.
 */
export function furiganaWanted(lines: readonly string[]): boolean {
  let kana = false;
  let kanji = false;
  for (const line of lines) {
    for (const c of line) {
      if (!kana && isKana(c)) kana = true;
      if (!kanji && isKanji(c)) kanji = true;
      if (kana && kanji) return true;
    }
  }
  return false;
}

export const Furigana = {
  segments: furiganaSegments,
  plain: furiganaPlain,
  markup: furiganaMarkup,
  checked: checkedFurigana,
  isKanji,
  hasKanji,
  wanted: furiganaWanted,
  scriptOf: furiganaScriptOf,
};
