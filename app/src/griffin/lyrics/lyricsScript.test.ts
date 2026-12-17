import { describe, expect, it } from 'vitest';
import { lineIsIn, looksAlreadyIn } from './lyricsScript';

describe('LyricsScript (port of LyricsScriptTest.kt)', () => {
  const korean = Array.from({ length: 4 }, () => '오늘은 날씨가 맑고 바람이 시원해요');
  const koreanWithEnglish = [...Array.from({ length: 3 }, () => '우리는 함께 걸어가요 천천히'), 'oh yeah'];
  const japanese = Array.from({ length: 4 }, () => 'きょうはてんきがいいですね そらがあおい');
  const english = Array.from({ length: 4 }, () => 'the weather is clear and the wind is cool today');
  const chinese = Array.from({ length: 4 }, () => '今天天气很好风也很凉快我们一起走吧');

  it('detects a Korean song as already Korean, English lines and all', () => {
    expect(looksAlreadyIn(korean, 'ko')).toBe(true);
    expect(looksAlreadyIn(koreanWithEnglish, 'ko-KR')).toBe(true);
  });

  it('translates other languages into Korean', () => {
    expect(looksAlreadyIn(japanese, 'ko')).toBe(false);
    expect(looksAlreadyIn(english, 'ko')).toBe(false);
    expect(looksAlreadyIn(chinese, 'ko')).toBe(false);
  });

  it('tells Japanese and Chinese targets apart by kana', () => {
    expect(looksAlreadyIn(japanese, 'ja')).toBe(true);
    expect(looksAlreadyIn(chinese, 'zh-CN')).toBe(true);
    expect(looksAlreadyIn(japanese, 'zh-CN')).toBe(false);
  });

  it('always translates Latin targets and short lyrics (< 20 letters)', () => {
    expect(looksAlreadyIn(english, 'en')).toBe(false);
    expect(looksAlreadyIn(['안녕'], 'ko')).toBe(false);
  });

  it('keeps a Korean line in a mixed song as written', () => {
    expect(lineIsIn('우린 둘이서 하나야', 'ko')).toBe(true);
    expect(lineIsIn('너는 나의 baby', 'ko')).toBe(true);
    expect(lineIsIn('I love you 사랑해', 'ko')).toBe(false);
    expect(lineIsIn('ふたりで ひとつ', 'ko')).toBe(false);
    expect(lineIsIn('You and me', 'ko')).toBe(false);
    expect(lineIsIn('…!', 'ko')).toBe(false);
  });

  it('identifies a line language by script for ja, zh, th, and ignores Latin', () => {
    expect(lineIsIn('二人で一つになる', 'ja')).toBe(true);
    expect(lineIsIn('我们在一起', 'ja')).toBe(false);
    expect(lineIsIn('我们在一起', 'zh-CN')).toBe(true);
    expect(lineIsIn('二人で一つになる', 'zh-TW')).toBe(false);
    expect(lineIsIn('สวัสดีครับ', 'th')).toBe(true);
    expect(lineIsIn('You and me', 'en')).toBe(false);
  });
});
