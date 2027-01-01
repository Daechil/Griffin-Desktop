import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { oldWordsIn } from '@bitchord/shared/griffin/terminology';
import { desktopEn, desktopKo } from './index';

describe('one word for one thing, outside the app window', () => {
  it.each([
    ['ko', desktopKo],
    ['en', desktopEn],
  ] as const)('leaves no replaced word in the %s dictionary', (locale, dictionary) => {
    const left = Object.entries(dictionary).flatMap(([key, text]) =>
      oldWordsIn(text, locale, key).map((hit) => `${key} (${hit}) ${text}`),
    );
    expect(left).toEqual([]);
  });

  it('sends people to the screen by its name', () => {
    for (const key of ['lossless.noticeExpired', 'lossless.noticeExpiring'] as const) {
      expect(desktopKo[key]).toContain('음원 소스에서');
      expect(desktopEn[key]).toContain('in Music sources');
    }
  });

  it('leaves no replaced word in the tray page', () => {
    const html = readFileSync(new URL('../tray.html', import.meta.url), 'utf8');
    const shown = [...html.matchAll(/>([^<>{}]*[가-힣][^<>{}]*)<|aria-label="([^"]+)"/g)].map((m) => m[1] ?? m[2] ?? '');
    expect(shown.length).toBeGreaterThan(5);
    expect(shown.flatMap((text) => oldWordsIn(text, 'ko'))).toEqual([]);
  });
});
