import { describe, expect, it } from 'vitest';
import { extractPlaceholders } from '@bitchord/shared/i18n';
import {
  desktopEn,
  desktopKo,
  desktopT,
  getTrayPopupStrings,
  type DesktopI18nKey,
} from './index';

const FORMAL_HAPSYOCHE_RE = /(?:습니다|습니까|하십시오|합니다|됩니다|입니다|드립니다|바랍니다)/;
const KOREAN_TONE_KT_RE = /[가-힣](?:니다|습니까|십시오)(?=[.?!\s<]|$)/;

describe('desktop main i18n dictionaries', () => {
  it('has exact 1:1 key parity between en and ko with non-empty values', () => {
    const enKeys = Object.keys(desktopEn).sort();
    const koKeys = Object.keys(desktopKo).sort();
    expect(koKeys).toEqual(enKeys);

    const emptyEn = enKeys.filter((k) => desktopEn[k as DesktopI18nKey].trim().length === 0);
    const emptyKo = koKeys.filter((k) => desktopKo[k as DesktopI18nKey].trim().length === 0);
    expect(emptyEn).toEqual([]);
    expect(emptyKo).toEqual([]);
  });

  it('has identical {placeholder} sets across en and ko for every key', () => {
    const mismatches: Array<{ key: string; en: string[]; ko: string[] }> = [];
    for (const key of Object.keys(desktopEn) as DesktopI18nKey[]) {
      const enPlaceholders = extractPlaceholders(desktopEn[key]);
      const koPlaceholders = extractPlaceholders(desktopKo[key]);
      if (enPlaceholders.join(',') !== koPlaceholders.join(',')) {
        mismatches.push({ key, en: enPlaceholders, ko: koPlaceholders });
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('uses polite 해요체 in all Korean strings with zero formal 합쇼체 violations', () => {
    const formalHits: Array<{ key: string; value: string }> = [];
    const toneKtHits: Array<{ key: string; value: string }> = [];

    for (const key of Object.keys(desktopKo) as DesktopI18nKey[]) {
      const value = desktopKo[key];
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

  it('has zero leftover BitChord branding in desktop en and ko strings', () => {
    const offenders: Array<{ locale: string; key: string; value: string }> = [];
    for (const key of Object.keys(desktopEn) as DesktopI18nKey[]) {
      if (/bitchord/i.test(desktopEn[key])) {
        offenders.push({ locale: 'en', key, value: desktopEn[key] });
      }
      if (/bitchord/i.test(desktopKo[key])) {
        offenders.push({ locale: 'ko', key, value: desktopKo[key] });
      }
    }
    expect(offenders).toEqual([]);
  });

  it('translates tray popup strings and placeholders in both ko and en with Griffin branding', () => {
    const koStrings = getTrayPopupStrings('ko');
    expect(koStrings.title).toBe('Griffin 트레이');
    expect(koStrings.openApp).toBe('Griffin 열기');
    expect(koStrings.quitApp).toBe('Griffin 종료');
    expect(koStrings.minimizeToTray).toBe('트레이로 최소화');

    const enStrings = getTrayPopupStrings('en');
    expect(enStrings.title).toBe('Griffin Tray');
    expect(enStrings.openApp).toBe('Open Griffin');
    expect(enStrings.quitApp).toBe('Quit Griffin');
    expect(enStrings.minimizeToTray).toBe('Minimize to Tray');

    expect(desktopT('ko', 'lossless.noticeVerified', { label: 'Tidal' })).toBe('Tidal 인증을 마쳤어요');
    expect(desktopT('en', 'lossless.noticeVerified', { label: 'Tidal' })).toBe('Tidal verified');
  });
});
