import { describe, expect, it } from 'vitest';
import { Furigana } from './furigana';

describe('Furigana (port of FuriganaTest.kt)', () => {
  it('splits markup into runs', () => {
    const parts = Furigana.segments('{抜錨|ばつびょう}を{見|み}て');
    expect(parts).toEqual([
      { base: '抜錨', ruby: 'ばつびょう' },
      { base: 'を', ruby: null },
      { base: '見', ruby: 'み' },
      { base: 'て', ruby: null },
    ]);
    expect(Furigana.plain(parts!)).toBe('抜錨を見て');
    expect(Furigana.markup(parts!)).toBe('{抜錨|ばつびょう}を{見|み}て');
  });

  it('rejects unpaired braces as not markup', () => {
    expect(Furigana.segments('{抜錨|ばつびょう を')).toBeNull();
    expect(Furigana.segments('抜錨|ばつびょう}を')).toBeNull();
    expect(Furigana.segments('{|ばつ}')).toBeNull();
    expect(Furigana.segments('{{抜|ば}|つ}')).toBeNull();
  });

  it('keeps readings on a faithful copy', () => {
    expect(Furigana.checked('抜錨を見て', '{抜錨|ばつびょう}を{見|み}て', 'hiragana')).toBe(
      '{抜錨|ばつびょう}を{見|み}て',
    );
  });

  it('rejects a copy that differs by one letter or space', () => {
    expect(Furigana.checked('抜錨を見て', '{抜錨|ばつびょう}を{見|み}た', 'hiragana')).toBeNull();
    expect(Furigana.checked('君と 僕', '{君|きみ}と{僕|ぼく}', 'hiragana')).toBeNull();
  });

  it('drops readings over kana or in the wrong script', () => {
    expect(Furigana.checked('夜に駆けて', '{夜|よる}{に|に}駆けて', 'hiragana')).toBe('{夜|よる}に駆けて');
    expect(Furigana.checked('運命', '{運命|ウンメイ}', 'hiragana')).toBeNull();
    expect(Furigana.checked('運命', '{運命|운메이}', 'hangul')).toBe('{運命|운메이}');
    expect(Furigana.checked('運命', '{運命|運命}', 'hiragana')).toBeNull();
  });

  it('allows song readings, prolonged mark ー, and iteration mark 々', () => {
    expect(Furigana.checked('本気で', '{本気|まじ}で', 'hiragana')).toBe('{本気|まじ}で');
    expect(Furigana.checked('珈琲', '{珈琲|こーひー}', 'hiragana')).toBe('{珈琲|こーひー}');
    expect(Furigana.checked('人々', '{人々|ひとびと}', 'hiragana')).toBe('{人々|ひとびと}');
  });

  it('never reads a line containing braces of its own', () => {
    expect(Furigana.checked('{歌}', '{歌|うた}', 'hiragana')).toBeNull();
  });

  it('marks only Japanese with kanji as wanted', () => {
    expect(Furigana.wanted(['抜錨を見て'])).toBe(true);
    expect(Furigana.wanted(['ひらがなだけ'])).toBe(false);
    expect(Furigana.wanted(['我爱你'])).toBe(false);
    expect(Furigana.wanted(['I love you'])).toBe(false);
  });
});
