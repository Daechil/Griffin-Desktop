// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { oldWordsIn, TERMS, type TermLocale } from '@bitchord/shared/griffin/terminology';
import { en, ko } from './index';

const DICTIONARIES: Record<TermLocale, Record<string, string>> = { ko, en };

/** Words these files match in other people's data: titles, feeds, prompts. None of it is shown as ours. */
const DATA_FILES = /\.test\.tsx?$|\/i18n\/|\/testing\/|griffin\/(originalNames|trackMatcherRules)\.ts$|griffin\/guide\//;
const SOURCES = import.meta.glob<string>('/src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });

describe('one word for one thing', () => {
  it.each(['ko', 'en'] as const)('leaves no replaced word in the %s dictionary', (locale) => {
    const left = Object.entries(DICTIONARIES[locale]).flatMap(([key, text]) =>
      oldWordsIn(text, locale, key).map((hit) => `${key} (${hit}) ${text}`),
    );
    expect(left).toEqual([]);
  });

  it('calls each thing by the agreed name, in both languages', () => {
    const wrong = TERMS.flatMap((term) =>
      Object.entries(term.names.pc).flatMap(([key, name]) =>
        (['ko', 'en'] as const)
          .filter((locale) => DICTIONARIES[locale][key] !== name[locale])
          .map((locale) => `${term.id} ${key}: ${DICTIONARIES[locale][key]} ≠ ${name[locale]}`),
      ),
    );
    expect(wrong).toEqual([]);
  });

  it('writes no replaced Korean word straight into the code', () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(100);
    const left = Object.entries(SOURCES)
      .filter(([path]) => !DATA_FILES.test(path))
      .flatMap(([path, code]) =>
        code
          .split('\n')
          // The old words a search still answers to, and what YouTube calls its own shelf.
          .filter((line) => !/^\s*(\*|\/\/)/.test(line) && !/GRIFFIN: old words/.test(line))
          .flatMap((line) => [...line.matchAll(/(['"`])((?:(?!\1).)*[가-힣](?:(?!\1).)*)\1|>([^<>{}]*[가-힣][^<>{}]*)</g)])
          .flatMap((match) => oldWordsIn(match[2] ?? match[3] ?? '', 'ko').map((hit) => `${path} (${hit})`)),
      );
    expect(left).toEqual([]);
  });
});
