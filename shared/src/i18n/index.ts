/**
 * GRIFFIN: Shared i18n primitives (locale type, placeholder interpolation, fallback lookup)
 * reused by both renderer (`app/src/i18n`) and Electron Main (`desktop/src/i18n`).
 */

export type Locale = 'ko' | 'en';

export const DEFAULT_LOCALE: Locale = 'ko';

export const SUPPORTED_LOCALES: readonly Locale[] = ['ko', 'en'] as const;

export type TranslationParams = Record<string, string | number>;

export function isLocale(value: unknown): value is Locale {
  return value === 'ko' || value === 'en';
}

export function normalizeLocale(value: unknown, fallback: Locale = DEFAULT_LOCALE): Locale {
  if (value === 'ko' || value === 'en') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'ko' || lower.startsWith('ko-')) return 'ko';
    if (lower === 'en' || lower.startsWith('en-')) return 'en';
  }
  return fallback;
}

/** Replaces `{name}` placeholders cleanly without touching unknown tokens. */
export function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    const value = params[key];
    return value === undefined ? match : String(value);
  });
}

/** Extracts sorted unique `{placeholder}` names from a template string (for parity tests). */
export function extractPlaceholders(template: string): string[] {
  const names = new Set<string>();
  const re = /\{([a-zA-Z0-9_]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(template)) !== null) {
    names.add(m[1]!);
  }
  return [...names].sort();
}

export function createTranslator<K extends string>(dictionaries: Record<Locale, Record<K, string>>) {
  return function translate(locale: Locale, key: K, params?: TranslationParams): string {
    const active = dictionaries[locale];
    const fallback = dictionaries.en;
    const raw = (active && active[key]) || fallback[key] || String(key);
    return interpolate(raw, params);
  };
}
