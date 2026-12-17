/**
 * Exact TypeScript port of Griffin-Desktop `LyricsScript.kt`.
 *
 * Determines whether lyrics (song-level or line-level) are already written in
 * the target language's script so we avoid redundant translations and keep
 * native lines untouched in mixed-language songs.
 */

const MIN_LETTERS = 20;

const LETTER_RE = /^\p{L}$/u;
const HANGUL_RE = /^\p{Script=Hangul}$/u;
const KANA_RE = /^[\p{Script=Hiragana}\p{Script=Katakana}]$/u;
const HAN_RE = /^\p{Script=Han}$/u;
const THAI_RE = /^\p{Script=Thai}$/u;
const CYRILLIC_RE = /^\p{Script=Cyrillic}$/u;
const HEBREW_RE = /^\p{Script=Hebrew}$/u;
const DEVANAGARI_RE = /^\p{Script=Devanagari}$/u;
const LATIN_RE = /^\p{Script=Latin}$/u;

function baseLanguage(tag: string): string {
  const base = tag.trim().split(/[-_]/)[0]?.toLowerCase() ?? '';
  if (base === 'iw') return 'he';
  if (base === 'in') return 'id';
  if (base === 'ji') return 'yi';
  return base;
}

/**
 * Whether a song's lyrics are already, by their letters, in [targetLanguageTag].
 * Songs with fewer than 20 letters always return `false`.
 * Latin-script targets always return `false` (English, Spanish, etc. share letters).
 */
export function looksAlreadyIn(texts: readonly string[], targetLanguageTag: string): boolean {
  const base = baseLanguage(targetLanguageTag);
  let letters = 0;
  let hangul = 0;
  let kana = 0;
  let han = 0;

  for (const text of texts) {
    for (const c of text) {
      if (!LETTER_RE.test(c)) continue;
      letters++;
      if (HANGUL_RE.test(c)) hangul++;
      else if (KANA_RE.test(c)) kana++;
      else if (HAN_RE.test(c)) han++;
    }
  }

  if (letters < MIN_LETTERS) return false;
  switch (base) {
    case 'ko':
      return hangul * 2 >= letters;
    case 'ja':
      return kana * 5 >= letters;
    case 'zh':
      return han * 2 >= letters && kana * 20 < letters && hangul * 20 < letters;
    default:
      return false;
  }
}

/**
 * Whether a single lyric line is already in [targetLanguageTag] by its script
 * (Korean, Japanese, Chinese, Thai). Latin lines always return `false`.
 */
export function lineIsIn(text: string, targetLanguageTag: string): boolean {
  const base = baseLanguage(targetLanguageTag);
  let letters = 0;
  let hangul = 0;
  let kana = 0;
  let han = 0;
  let thai = 0;

  for (const c of text) {
    if (!LETTER_RE.test(c)) continue;
    letters++;
    if (HANGUL_RE.test(c)) hangul++;
    else if (KANA_RE.test(c)) kana++;
    else if (HAN_RE.test(c)) han++;
    else if (THAI_RE.test(c)) thai++;
  }

  if (letters === 0) return false;
  switch (base) {
    case 'ko':
      return hangul * 2 >= letters;
    case 'ja':
      return kana > 0 && (kana + han) * 2 >= letters;
    case 'zh':
      return han * 2 >= letters && kana === 0 && hangul === 0;
    case 'th':
      return thai * 2 >= letters;
    default:
      return false;
  }
}

/**
 * Whether at least 4/5 of the lyrics' letters are already in [targetLanguageTag]'s script
 * (ported from `LyricsTranslation.alreadyInScriptOf`).
 */
export function alreadyInScriptOf(targetLanguageTag: string, texts: readonly string[]): boolean {
  const base = baseLanguage(targetLanguageTag);
  let letters = 0;
  let inScript = 0;

  const matches = (c: string): boolean => {
    switch (base) {
      case 'ko':
        return HANGUL_RE.test(c);
      case 'ja':
        return KANA_RE.test(c) || HAN_RE.test(c);
      case 'zh':
        return HAN_RE.test(c);
      case 'ru':
        return CYRILLIC_RE.test(c);
      case 'he':
        return HEBREW_RE.test(c);
      case 'hi':
        return DEVANAGARI_RE.test(c);
      case 'th':
        return THAI_RE.test(c);
      default:
        return LATIN_RE.test(c);
    }
  };

  for (const text of texts) {
    for (const c of text) {
      if (!LETTER_RE.test(c)) continue;
      letters++;
      if (matches(c)) inScript++;
    }
  }

  return letters === 0 || inScript * 5 >= letters * 4;
}
