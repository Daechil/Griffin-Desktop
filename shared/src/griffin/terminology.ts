/**
 * GRIFFIN: the words both Griffin apps call things by, and the older ones they replaced.
 * `terminologyMap.json` is the copy the Android app is checked against too; only the
 * dictionary tests read it, so nothing here ships in the app.
 */
import map from './terminologyMap.json';

export type TermLocale = 'ko' | 'en';

export interface Term {
  id: string;
  feature: string;
  old: Record<TermLocale, string[]>;
  /** Wordings that hold an old word and stay: "사운드트랙", "뮤직비디오". */
  allow: Record<TermLocale, string[]>;
  /** Dictionary keys whose text is exactly the agreed name. */
  names: { pc: Record<string, Record<TermLocale, string>> };
  settingsSearch: { ko: string[] };
}

export const TERMS = map.terms as unknown as Term[];
export const SETTINGS_SEARCH_EXTRA: string[] = map.settingsSearchExtra;
const ALLOW_KEYS = map.allowKeys.pc as Record<string, { ids: string[]; why: string }>;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function has(text: string, word: string, locale: TermLocale): boolean {
  return locale === 'ko' ? text.includes(word) : new RegExp(`\\b${escape(word)}\\b`, 'i').test(text);
}

/** The old words left in [text], as "term id: word". */
export function oldWordsIn(text: string, locale: TermLocale, key = ''): string[] {
  return TERMS.filter((term) => !ALLOW_KEYS[key]?.ids.includes(term.id)).flatMap((term) => {
    const rest = term.allow[locale].reduce((left, kept) => left.replace(new RegExp(escape(kept), 'gi'), ' '), text);
    return term.old[locale].filter((word) => has(rest, word, locale)).map((word) => `${term.id}: ${word}`);
  });
}
