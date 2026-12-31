/**
 * How a title or a credit is spelled out for comparing, in any script. The
 * same rules as Android's MusicText.kt, step for step.
 *
 * Android runs them on ICU and tests them on the JVM, so only what all three
 * engines read alike is used: `\p{L}`, `\p{N}`, `\p{Mn}`, `\p{Mc}` and
 * characters written out as ranges. No `\b`, `\p{Punct}` or script names.
 */

const DROPPED_SIGNS = /[™℠]/g;

/**
 * Marks a spelling may carry or leave out: Hebrew points, Arabic vowel signs,
 * the nukta of Devanagari and Gurmukhi, and the emoji variation selectors.
 */
const OPTIONAL_MARKS =
  /[\u0591-\u05BD\u05BF\u05C1\u05C2\u05C4\u05C5\u05C7\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E4\u06E7\u06E8\u06EA-\u06ED\u093C\u0A3C\uFE0E\uFE0F]/g;

/** Spaces that `\s` does not cover on every engine. */
const ODD_SPACES = /[\u0085\u1680\u2028\u2029\uFEFF]/g;

/** The one spelling of [text] for case, width and optional marks. The order of the steps matters. */
export function normalizeMusicText(text: string): string {
  return text
    .replaceAll('\u00B4', "'") // before NFKC, which turns ´ into a space and a loose accent
    .replace(DROPPED_SIGNS, '') // before NFKC, which turns ™ into "TM"
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('i\u0307', 'i') // what lowercasing leaves of İ
    .replace(OPTIONAL_MARKS, '')
    .replaceAll('\u0901', '\u0902') // Devanagari candrabindu, also written as anusvara
    .replace(ODD_SPACES, ' ');
}

/** Accents after a Latin or Greek letter only: が must not become か, nor й become и. */
const ACCENTS = /([A-Za-z\u00C0-\u024F\u0391-\u03C9])[\u0300-\u036F]+/g;

/** Latin letters whose stroke is part of the letter, so NFD leaves them whole. */
const STROKED: Record<string, string> = { đ: 'd', ħ: 'h', ı: 'i', ł: 'l', ø: 'o', ŧ: 't' };

/** [text], already normalized, without its Latin and Greek accents. */
export function foldLatin(text: string): string {
  return text
    .normalize('NFD')
    .replace(ACCENTS, '$1')
    .replace(/[đħıłøŧ]/g, (letter) => STROKED[letter]!)
    .normalize('NFKC');
}

/** The letters and digits of [word] with the marks written on them, and no mark left without a letter. */
export function strip(word: string): string {
  return word.replace(/[^\p{L}\p{N}\p{Mn}\p{Mc}]/gu, '').replace(/^[\p{Mn}\p{Mc}]+/u, '');
}
