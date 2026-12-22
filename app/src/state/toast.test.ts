// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { setLocale } from '@/i18n';
import { copyText, useToast } from './toast';

afterEach(() => {
  setLocale('ko');
  vi.unstubAllGlobals();
});

it.each([
  ['ko', '클립보드에 복사하지 못했어요'],
  ['en', 'Couldn’t copy to the clipboard'],
] as const)('says in the app’s language that nothing was copied (%s)', async (locale, message) => {
  setLocale(locale);
  vi.stubGlobal('navigator', { clipboard: { writeText: () => Promise.reject(new Error('refused')) } });
  expect(await copyText('text', 'Copied')).toBe(false);
  expect(useToast.getState().current?.message).toBe(message);
});
