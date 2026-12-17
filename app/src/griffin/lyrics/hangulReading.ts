/**
 * Exact TypeScript port of Griffin-Desktop `HangulReading.kt`.
 *
 * Offline conversion of Japanese Hepburn romanisation and Mandarin pinyin into
 * Korean Hangul syllables for singing along. Latin words present in the original
 * line and unparsed tokens are preserved as-is.
 */

const WORD_RE = /[\p{L}\p{M}']+/gu;
const COMBINING_MARK_RE = /\p{M}/gu;

// Initial consonants (Unicode Hangul block indices)
const G = 0;
const N = 2;
const D = 3;
const R = 5;
const M = 6;
const B = 7;
const S = 9;
const SS = 10;
const O = 11;
const J = 12;
const JJ = 13;
const CH = 14;
const K = 15;
const T = 16;
const P = 17;
const H = 18;

// Vowels
const A = 0;
const YA = 2;
const EO = 4;
const E = 5;
const YEO = 6;
const YE = 7;
const OO = 8;
const WA = 9;
const YO = 12;
const U = 13;
const WO = 14;
const WE = 15;
const WI = 16;
const YU = 17;
const EU = 18;
const I = 20;

// Final consonants
const NONE = 0;
const F_N = 4;
const F_L = 8;
const F_M = 16;
const F_S = 19;
const F_NG = 21;

function syllable(initial: number, vowel: number, final = NONE): string {
  return String.fromCharCode(0xac00 + (initial * 21 + vowel) * 28 + final);
}

/** Places [final] under the last syllable in [out], if it has no final consonant yet. */
function closeWith(out: string[], final: number): boolean {
  if (out.length === 0) return false;
  const last = out[out.length - 1]!.charCodeAt(0) - 0xac00;
  if (last < 0 || last >= 11172 || last % 28 !== NONE) return false;
  out[out.length - 1] = String.fromCharCode(0xac00 + last + final);
  return true;
}

/** Lower case, tone marks and macrons stripped; ü (u + diaeresis) kept apart as v. */
function plain(word: string): string {
  return word
    .toLowerCase()
    .normalize('NFD')
    .replace(/u\u0308/g, 'v')
    .replace(COMBINING_MARK_RE, '');
}

// ---- Japanese (Hepburn) ----------------------------------------------------

const VOWELS = 'aiueo';

function vowelOf(c: string): number {
  switch (c) {
    case 'a':
      return A;
    case 'i':
      return I;
    case 'u':
      return U;
    case 'e':
      return E;
    case 'o':
      return OO;
    default:
      return -1;
  }
}

const JA_ONSETS: ReadonlyArray<readonly [string, number]> = [
  ['ts', CH], ['sh', S], ['ch', CH],
  ['ky', K], ['gy', G], ['ny', N], ['hy', H], ['my', M], ['ry', R], ['by', B], ['py', P],
  ['dy', D], ['ty', T], ['jy', J],
  ['k', K], ['g', G], ['s', S], ['z', J], ['t', T], ['d', D], ['n', N], ['h', H],
  ['b', B], ['p', P], ['m', M], ['r', R], ['j', J], ['f', P], ['v', B],
  ['y', O], ['w', O],
];

function japanese(word: string): string | null {
  const w = plain(word);
  if (!w) return null;
  const out: string[] = [];
  let i = 0;

  while (i < w.length) {
    const c = w[i]!;
    if (c === "'") {
      i++;
      continue;
    }
    const next = w[i + 1];
    // ん: an n with no vowel (or y) after it closes the syllable before.
    if (c === 'n' && (next === undefined || (!VOWELS.includes(next) && next !== 'y'))) {
      if (!closeWith(out, F_N)) out.push(syllable(O, EU, F_N));
      i++;
      continue;
    }
    // ん written as m before b, m and p.
    if (c === 'm' && next !== undefined && 'bmp'.includes(next)) {
      if (!closeWith(out, F_M)) out.push(syllable(O, EU, F_M));
      i++;
      continue;
    }
    // っ: doubled consonant, or the t of "tch".
    if ((!VOWELS.includes(c) && c === next) || w.startsWith('tch', i)) {
      closeWith(out, F_S);
      i++;
      continue;
    }
    const vowel = vowelOf(c);
    if (vowel >= 0) {
      out.push(syllable(O, vowel));
      i++;
      continue;
    }
    const onset = JA_ONSETS.find(([key]) => w.startsWith(key, i));
    if (!onset) return null;
    const [key, onsetConsonant] = onset;
    const v = w[i + key.length];
    if (v === undefined) return null;
    const base = vowelOf(v);
    if (base < 0) return null;

    let vowelOut: number;
    if ((key.length === 2 && key[1] === 'y') || key === 'sh' || key === 'y') {
      switch (v) {
        case 'a':
          vowelOut = YA;
          break;
        case 'u':
          vowelOut = YU;
          break;
        case 'o':
          vowelOut = YO;
          break;
        case 'e':
          vowelOut = YE;
          break;
        default:
          vowelOut = I;
      }
    } else if (key === 'w') {
      switch (v) {
        case 'a':
          vowelOut = WA;
          break;
        case 'i':
          vowelOut = WI;
          break;
        case 'e':
          vowelOut = WE;
          break;
        case 'o':
          vowelOut = OO;
          break;
        default:
          vowelOut = U;
      }
    } else if (v === 'u' && (key === 's' || key === 'z' || key === 'ts')) {
      vowelOut = EU;
    } else {
      vowelOut = base;
    }

    const initial = key === 'f' && v === 'u' ? H : onsetConsonant;
    out.push(syllable(initial, vowelOut));
    i += key.length + 1;
  }

  return out.join('');
}

// ---- Mandarin (Pinyin) -----------------------------------------------------

const ZH_INITIALS: ReadonlyArray<readonly [string, number]> = [
  ['zh', J], ['ch', CH], ['sh', S],
  ['b', B], ['p', P], ['m', M], ['f', P], ['d', D], ['t', T], ['n', N], ['l', R],
  ['g', G], ['k', K], ['h', H], ['j', J], ['q', CH], ['x', S], ['r', R],
  ['z', JJ], ['c', CH], ['s', SS],
];

interface Piece {
  vowel: number;
  final?: number;
}

const p = (vowel: number, final = NONE): Piece => ({ vowel, final });

const ZH_FINALS: ReadonlyArray<readonly [string, readonly Piece[]]> = [
  ['iang', [p(YA, F_NG)]], ['iong', [p(YU, F_NG)]],
  ['uang', [p(WA, F_NG)]], ['ueng', [p(WO, F_NG)]],
  ['iao', [p(YA), p(OO)]], ['ian', [p(YE, F_N)]], ['ing', [p(I, F_NG)]],
  ['uai', [p(WA), p(I)]], ['uan', [p(WA, F_N)]], ['van', [p(WI), p(A, F_N)]],
  ['ang', [p(A, F_NG)]], ['eng', [p(EO, F_NG)]], ['ong', [p(U, F_NG)]],
  ['ai', [p(A), p(I)]], ['ei', [p(E), p(I)]], ['ao', [p(A), p(OO)]],
  ['ou', [p(EO), p(U)]], ['an', [p(A, F_N)]], ['en', [p(EO, F_N)]],
  ['er', [p(EO, F_L)]], ['ia', [p(YA)]], ['ie', [p(YE)]],
  ['in', [p(I, F_N)]], ['iu', [p(YU)]], ['ua', [p(WA)]],
  ['uo', [p(WO)]], ['ui', [p(U), p(I)]], ['un', [p(U, F_N)]],
  ['ve', [p(WE)]], ['ue', [p(WE)]], ['vn', [p(WI, F_N)]],
  ['a', [p(A)]], ['o', [p(OO)]], ['e', [p(EO)]],
  ['i', [p(I)]], ['u', [p(U)]], ['v', [p(WI)]],
];

const ZH_YW: ReadonlyArray<readonly [string, string]> = [
  ['yuan', '위안'], ['yang', '양'], ['ying', '잉'], ['yong', '융'], ['wang', '왕'], ['weng', '웡'],
  ['yao', '야오'], ['you', '유'], ['yan', '옌'], ['yin', '인'], ['yue', '웨'], ['yun', '윈'],
  ['wai', '와이'], ['wei', '웨이'], ['wan', '완'], ['wen', '원'],
  ['ya', '야'], ['ye', '예'], ['yi', '이'], ['yu', '위'], ['wa', '와'], ['wo', '워'], ['wu', '우'],
];

const ZH_APICAL_INITIALS = new Set(['zh', 'ch', 'sh', 'r', 'z', 'c', 's']);

function takesNextVowel(word: string, end: number, spelling: string): boolean {
  const next = word[end];
  if (next === undefined || !'aeiouv'.includes(next)) return false;
  return spelling.endsWith('n') || spelling.endsWith('ng');
}

function mandarinPart(w: string): string | null {
  const out: string[] = [];
  let i = 0;

  while (i < w.length) {
    const yw = ZH_YW.find(
      ([spelling]) => w.startsWith(spelling, i) && !takesNextVowel(w, i + spelling.length, spelling),
    );
    if (yw) {
      out.push(yw[1]);
      i += yw[0].length;
      continue;
    }

    const initial = ZH_INITIALS.find(([key]) => w.startsWith(key, i));
    const start = i + (initial ? initial[0].length : 0);
    const finalMatch = ZH_FINALS.find(
      ([spelling]) => w.startsWith(spelling, start) && !takesNextVowel(w, start + spelling.length, spelling),
    );
    if (!finalMatch) return null;

    const name = initial ? initial[0] : '';
    const consonant = initial ? initial[1] : O;
    const jqx = name === 'j' || name === 'q' || name === 'x';
    const [finalSpelling, pieces] = finalMatch;

    if (jqx && finalSpelling === 'uan') {
      out.push(syllable(consonant, WI), syllable(O, A, F_N));
    } else {
      pieces.forEach((piece, index) => {
        let vowel = piece.vowel;
        if (index === 0) {
          if (jqx) {
            if (finalSpelling === 'u' || finalSpelling === 'un') vowel = WI;
            else if (finalSpelling === 'ue') vowel = WE;
          }
          if (finalSpelling === 'i' && ZH_APICAL_INITIALS.has(name)) {
            vowel = EU;
          }
          if (consonant === J || consonant === JJ || consonant === CH) {
            switch (vowel) {
              case YA:
                vowel = A;
                break;
              case YEO:
                vowel = EO;
                break;
              case YE:
                vowel = E;
                break;
              case YO:
                vowel = OO;
                break;
              case YU:
                vowel = U;
                break;
            }
          }
          out.push(syllable(consonant, vowel, piece.final ?? NONE));
        } else {
          out.push(syllable(O, vowel, piece.final ?? NONE));
        }
      });
    }

    i = start + finalSpelling.length;
  }

  return out.join('');
}

function mandarin(word: string): string | null {
  const parts = plain(word).split("'").filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  const out: string[] = [];
  for (const part of parts) {
    const converted = mandarinPart(part);
    if (converted === null) return null;
    out.push(converted);
  }
  return out.join('');
}

function isBasicLatinWord(word: string): boolean {
  for (let i = 0; i < word.length; i++) {
    if (word.charCodeAt(i) >= 0x250) return false;
  }
  return true;
}

/**
 * Converts [romanized] (Google's romanisation of [original]) into Hangul syllables.
 * Returns `null` when [sourceLanguage] is not Japanese (`ja`) or Mandarin (`zh`).
 */
export function convertHangulReading(
  romanized: string,
  original: string,
  sourceLanguage: string | null | undefined,
): string | null {
  if (!sourceLanguage) return null;
  const language = sourceLanguage.toLowerCase().split(/[-_]/)[0] ?? '';
  const reader = language === 'ja' ? japanese : language === 'zh' ? mandarin : null;
  if (!reader) return null;

  const asWritten = new Set<string>();
  for (const match of original.matchAll(WORD_RE)) {
    const lower = match[0].toLowerCase();
    if (isBasicLatinWord(lower)) asWritten.add(lower);
  }

  return romanized.replace(WORD_RE, (word) => {
    if (asWritten.has(word.toLowerCase())) return word;
    return reader(word) ?? word;
  });
}

export const HangulReading = {
  convert: convertHangulReading,
};
