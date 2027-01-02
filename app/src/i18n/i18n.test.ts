// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { extractPlaceholders } from '@bitchord/shared/i18n';
import { resolveTargetLanguage } from '@/griffin/lyrics/translationSettings';
import { en, getLocale, ko, setLocale, t, tFor, type I18nKey } from './index';

// Formal 합쇼체 endings disallowed by Griffin's 해요체 tone rule.
const FORMAL_HAPSYOCHE_RE = /(?:습니다|습니까|하십시오|합니다|됩니다|입니다|드립니다|바랍니다)/;
// Ported from KoreanToneTest.kt in Griffin-Desktop legacy reference.
const KOREAN_TONE_KT_RE = /[가-힣](?:니다|습니까|십시오)(?=[.?!\s<]|$)/;

// Explicit GPLv3 upstream attribution keys allowed to mention "BitChord-PC".
const BITCHORD_ALLOWLIST = new Set<I18nKey>(['colophon.upstream', 'colophon.notice']);

describe('app i18n dictionaries and runtime locale', () => {
  afterEach(() => {
    setLocale('ko');
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('griffin:locale');
    }
  });

  it('has exact 1:1 key parity between en and ko with non-empty values', () => {
    const enKeys = Object.keys(en).sort();
    const koKeys = Object.keys(ko).sort();
    expect(koKeys).toEqual(enKeys);

    const emptyEn = enKeys.filter((k) => en[k as I18nKey].trim().length === 0);
    const emptyKo = koKeys.filter((k) => ko[k as I18nKey].trim().length === 0);
    expect(emptyEn).toEqual([]);
    expect(emptyKo).toEqual([]);
  });

  it('has identical {placeholder} sets across en and ko for every key', () => {
    const mismatches: Array<{ key: string; en: string[]; ko: string[] }> = [];
    for (const key of Object.keys(en) as I18nKey[]) {
      const enPlaceholders = extractPlaceholders(en[key]);
      const koPlaceholders = extractPlaceholders(ko[key]);
      if (enPlaceholders.join(',') !== koPlaceholders.join(',')) {
        mismatches.push({ key, en: enPlaceholders, ko: koPlaceholders });
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('uses polite 해요체 in all Korean strings with zero formal 합쇼체 violations', () => {
    const formalHits: Array<{ key: string; value: string }> = [];
    const toneKtHits: Array<{ key: string; value: string }> = [];

    for (const key of Object.keys(ko) as I18nKey[]) {
      const value = ko[key];
      if (FORMAL_HAPSYOCHE_RE.test(value)) {
        formalHits.push({ key, value });
      }
      if (KOREAN_TONE_KT_RE.test(value)) {
        toneKtHits.push({ key, value });
      }
    }

    expect(formalHits).toEqual([]);
    expect(toneKtHits).toEqual([]);
  });

  it('has zero leftover BitChord branding outside the explicit GPLv3 attribution allowlist', () => {
    const offenders: Array<{ locale: string; key: string; value: string }> = [];

    for (const key of Object.keys(en) as I18nKey[]) {
      if (BITCHORD_ALLOWLIST.has(key)) continue;
      if (/bitchord/i.test(en[key])) {
        offenders.push({ locale: 'en', key, value: en[key] });
      }
      if (/bitchord/i.test(ko[key])) {
        offenders.push({ locale: 'ko', key, value: ko[key] });
      }
    }

    expect(offenders).toEqual([]);
    // Verify allowlisted keys actually preserve GPLv3 attribution.
    expect(en['colophon.upstream']).toContain('BitChord-PC');
    expect(ko['colophon.upstream']).toContain('BitChord-PC');
    expect(en['colophon.notice']).toContain('GPLv3');
    expect(ko['colophon.notice']).toContain('GPLv3');
  });

  it('defaults to Korean, switches cleanly between ko and en, and syncs Phase 4 target language', () => {
    expect(getLocale()).toBe('ko');
    expect(t('nav.home')).toBe('홈');
    expect(resolveTargetLanguage('')).toBe('ko');

    setLocale('en');
    expect(getLocale()).toBe('en');
    expect(t('nav.home')).toBe('Home');
    expect(localStorage.getItem('griffin:locale')).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(resolveTargetLanguage('')).toBe('en');
    expect(resolveTargetLanguage('ja')).toBe('ja');

    setLocale('ko');
    expect(getLocale()).toBe('ko');
    expect(t('nav.home')).toBe('홈');
    expect(localStorage.getItem('griffin:locale')).toBe('ko');
    expect(document.documentElement.lang).toBe('ko');
    expect(resolveTargetLanguage('')).toBe('ko');
  });

  it('calls a party by its host as the phone does', () => {
    expect(tFor('ko', 'party.hostParty', { name: 'Daechil' })).toBe('Daechil의 방');
    expect(tFor('en', 'party.hostParty', { name: 'Daechil' })).toBe('Daechil’s party');
  });

  it('interpolates placeholders cleanly with tFor', () => {
    expect(tFor('ko', 'player.videoQualityLabel', { value: '1080p' })).toBe('동영상 화질: 1080p');
    expect(tFor('en', 'player.videoQualityLabel', { value: '1080p' })).toBe('Video quality: 1080p');
  });
});
