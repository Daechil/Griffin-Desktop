import { useCallback } from 'react';
import { create } from 'zustand';
import {
  createTranslator,
  DEFAULT_LOCALE,
  isLocale,
  type Locale,
  type TranslationParams,
} from '@bitchord/shared/i18n';
import { desktop, desktopSettingsKey, type DesktopSettings } from '@/desktop';
import { queryClient } from '@/lib/queryClient';
import { en, type I18nKey } from './en';
import { ko } from './ko';

export { en, ko, type I18nKey };
export type { Locale, TranslationParams };

const STORAGE_KEY = 'griffin:locale';

const translate = createTranslator<I18nKey>({ en, ko });

function readStoredLocale(): Locale | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(STORAGE_KEY);
    return isLocale(raw) ? raw : null;
  } catch {
    return null;
  }
}

function writeStoredLocale(locale: Locale): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // Ignore storage restrictions.
  }
}

function applyDocumentLang(locale: Locale): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = locale;
  }
}

function syncLocaleToDesktop(locale: Locale): void {
  if (!desktop?.settings?.set) return;
  const before = queryClient.getQueryData<DesktopSettings>(desktopSettingsKey);
  if (before && before.language !== locale) {
    queryClient.setQueryData(desktopSettingsKey, { ...before, language: locale });
  }
  void desktop.settings
    .set({ language: locale })
    .then((saved) => {
      if (saved) queryClient.setQueryData(desktopSettingsKey, saved);
    })
    .catch(() => {});
}

interface LocaleStore {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  hydrateFromDesktop: (locale: Locale) => void;
}

const initialLocale: Locale = readStoredLocale() ?? DEFAULT_LOCALE;
applyDocumentLang(initialLocale);

export const useLocale = create<LocaleStore>()((set, get) => ({
  locale: initialLocale,
  setLocale: (locale) => {
    if (!isLocale(locale)) return;
    const prev = get().locale;
    writeStoredLocale(locale);
    applyDocumentLang(locale);
    if (prev !== locale) set({ locale });
    syncLocaleToDesktop(locale);
  },
  hydrateFromDesktop: (locale) => {
    if (!isLocale(locale)) return;
    writeStoredLocale(locale);
    applyDocumentLang(locale);
    if (get().locale !== locale) set({ locale });
  },
}));

/** Syncs renderer locale with Electron Main settings once on startup. */
export async function initDesktopLocaleSync(): Promise<void> {
  if (!desktop?.settings?.get) return;
  const storedInBrowser = readStoredLocale();
  try {
    const settings = await desktop.settings.get();
    if (!settings) return;
    if (storedInBrowser) {
      if (settings.language !== storedInBrowser) {
        syncLocaleToDesktop(storedInBrowser);
      }
      return;
    }
    if (isLocale(settings.language)) {
      useLocale.getState().hydrateFromDesktop(settings.language);
    } else {
      syncLocaleToDesktop(useLocale.getState().locale);
    }
  } catch {
    // Keep current locale on IPC error.
  }
}

export function getLocale(): Locale {
  return useLocale.getState().locale;
}

export function setLocale(locale: Locale): void {
  useLocale.getState().setLocale(locale);
}

/** Direct translator for explicit locale (useful for tests or formatting). */
export function tFor(locale: Locale, key: I18nKey, params?: TranslationParams): string {
  return translate(locale, key, params);
}

/** Imperative translator reading the active locale from the store. */
export function t(key: I18nKey, params?: TranslationParams): string {
  return translate(useLocale.getState().locale, key, params);
}

/** React hook that re-renders when the active locale changes. */
export function useT(): (key: I18nKey, params?: TranslationParams) => string {
  const locale = useLocale((s) => s.locale);
  return useCallback((key: I18nKey, params?: TranslationParams) => translate(locale, key, params), [locale]);
}
