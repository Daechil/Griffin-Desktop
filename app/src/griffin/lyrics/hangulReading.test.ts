import { describe, expect, it } from 'vitest';
import { HangulReading } from './hangulReading';

const ja = (romanized: string, original = '日本語') => HangulReading.convert(romanized, original, 'ja');
const zh = (romanized: string, original = '中文') => HangulReading.convert(romanized, original, 'zh-CN');

describe('HangulReading (port of HangulReadingTest.kt)', () => {
  it('converts Japanese Hepburn basics', () => {
    expect(ja('Aishiteru')).toBe('아이시테루');
    expect(ja('Kimi no na wa')).toBe('키미 노 나 와');
    expect(ja('shinjitsu')).toBe('신지츠');
    expect(ja('suki')).toBe('스키');
    expect(ja('fuyu')).toBe('후유');
    expect(ja('watashi')).toBe('와타시');
  });

  it('handles Japanese moraic n and doubled consonants', () => {
    expect(ja('kitto')).toBe('킷토');
    expect(ja('zutto')).toBe('즛토');
    expect(ja('konnichiwa')).toBe('콘니치와');
    expect(ja("kon'ya")).toBe('콘야');
    expect(ja('matchi')).toBe('맛치');
    expect(ja('shimbun')).toBe('심분');
    expect(ja('hontō')).toBe('혼토');
  });

  it('handles Japanese palatalized syllables and long vowels', () => {
    expect(ja('Tōkyō')).toBe('토쿄');
    expect(ja('shōjo')).toBe('쇼조');
    expect(ja('ryū')).toBe('류');
    expect(ja('cha')).toBe('차');
    expect(ja('tsuki')).toBe('츠키');
  });

  it('keeps Latin words present in the original line', () => {
    expect(HangulReading.convert('Baby kimi ga suki', 'Baby 君が好き', 'ja')).toBe('Baby 키미 가 스키');
    expect(HangulReading.convert('I love you aishiteru', 'I love you 愛してる', 'ja')).toBe(
      'I love you 아이시테루',
    );
  });

  it('keeps tokens that do not parse', () => {
    expect(ja('Ooh')).toBe('Ooh');
    expect(ja('Oh, ie!')).toBe('Oh, 이에!');
  });

  it('converts Mandarin pinyin basics', () => {
    expect(zh('Wǒ ài nǐ')).toBe('워 아이 니');
    expect(zh('Nǐ hǎo')).toBe('니 하오');
    expect(zh('Péngyǒu')).toBe('펑유');
    expect(zh('Zhōngguó')).toBe('중궈');
    expect(zh('Běijīng')).toBe('베이징');
    expect(zh('xièxie')).toBe('셰셰');
    expect(zh('jiā')).toBe('자');
    expect(zh('xiǎng')).toBe('샹');
    expect(zh('yuè')).toBe('웨');
    expect(zh('shì')).toBe('스');
    expect(zh('nǚ')).toBe('뉘');
    expect(zh('juān')).toBe('쥐안');
    expect(zh("Cháng'é")).toBe('창어');
  });

  it('returns null for unsupported source languages', () => {
    expect(HangulReading.convert('annyeong', '안녕', 'ko')).toBeNull();
    expect(HangulReading.convert('privet', 'привет', 'ru')).toBeNull();
    expect(HangulReading.convert('hello', 'hello', null)).toBeNull();
  });
});
