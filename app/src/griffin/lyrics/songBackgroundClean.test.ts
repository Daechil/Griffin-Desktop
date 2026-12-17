import { describe, expect, it } from 'vitest';
import { SongBackgroundClean } from './songBackgroundClean';

describe('SongBackgroundClean (port of SongBackgroundsTest.kt)', () => {
  const lyrics = ['完璧で究極のアイドル', '金輪際現れない一番星の生まれ変わり'];

  function answer(
    background: string,
    notes: Array<[string, string]> = [],
    options: { found?: boolean; title?: string } = {},
  ): string {
    return JSON.stringify({
      found: options.found ?? true,
      background,
      notes: notes.map(([phrase, meaning]) => ({ phrase, meaning })),
      confidence: 'medium',
      sources: ['namu.wiki', 'namu.wiki', 'Wikipedia'],
      title: options.title ?? '',
    });
  }

  it('keeps a good answer and deduplicates sources', () => {
    const value = SongBackgroundClean.parse(
      answer('「推しの子」 1기 오프닝이에요. 아이돌의 거짓과 사랑을 그려요.', [['アイ', '사랑(愛)과 이름(아이)']]),
      'ko',
      lyrics,
      5,
    );
    expect(value).not.toBeNull();
    expect(value!.found).toBe(true);
    expect(value!.sources).toEqual(['namu.wiki', 'Wikipedia']);
    expect(value!.notes).toHaveLength(1);
    expect(value!.at).toBe(5);
  });

  it('drops sentences repeating >=12 chars of the lyrics', () => {
    const value = SongBackgroundClean.parse(
      answer('오프닝이에요. 가사에 金輪際現れない一番星の生まれ変わり라고 나와요. 사랑을 그려요.'),
      'ko',
      lyrics,
    );
    expect(value).not.toBeNull();
    expect(value!.background).not.toContain('金輪際');
    expect(value!.background).toContain('오프닝');
    expect(value!.background).toContain('사랑을 그려요');
  });

  it('drops long phrases (>12 chars) and whole lyric lines', () => {
    const value = SongBackgroundClean.parse(
      answer('오프닝이에요.', [
        ['完璧で究極のアイドル、金輪際', '긴 인용'],
        ['完璧で究極のアイドル', '전체 줄'],
        ['推し', '최애'],
      ]),
      'ko',
      lyrics,
    );
    expect(value).not.toBeNull();
    expect(value!.notes.map((n) => n.phrase)).toEqual(['推し']);
  });

  it('clears fields on found=false and keeps missing entry usable for 30 days', () => {
    const value = SongBackgroundClean.parse(answer('무언가', [], { found: false }), 'ko', lyrics, 0);
    expect(value).not.toBeNull();
    expect(value!.found).toBe(false);
    expect(value!.background).toBe('');
    expect(SongBackgroundClean.usable(value!, 29 * 24 * 3600 * 1000)).toBe(true);
    expect(SongBackgroundClean.usable(value!, 31 * 24 * 3600 * 1000)).toBe(false);
  });

  it('returns null for unreadable non-JSON answers', () => {
    expect(SongBackgroundClean.parse('not json', 'ko', lyrics)).toBeNull();
  });

  it('computes identical keyOf regardless of feat credits or Topic suffix', () => {
    expect(SongBackgroundClean.keyOf('テトリス - Tetoris', 'Hiiragi Magnetite - Topic')).toBe(
      SongBackgroundClean.keyOf('テトリス - Tetoris (feat. Kasane Teto)', 'Hiiragi Magnetite'),
    );
    expect(SongBackgroundClean.keyOf('Lemon', '米津玄師')).not.toBe(
      SongBackgroundClean.keyOf('Lemon', 'Other'),
    );
  });

  it('splits cover title / original artist and shares keyOf with original', () => {
    const cover = SongBackgroundClean.nameFor('抜錨 / ナナホシ管弦楽団', '월피스 카터');
    expect(cover.title).toBe('抜錨');
    expect(cover.artist).toBe('ナナホシ管弦楽団');
    expect(cover.sungBy).toBe('월피스 카터');

    const own = SongBackgroundClean.nameFor('Lemon / 米津玄師', '米津玄師');
    expect(own.title).toBe('Lemon');
    expect(own.sungBy).toBeNull();

    const plain = SongBackgroundClean.nameFor('アイドル', 'YOASOBI');
    expect(plain).toEqual({ title: 'アイドル', artist: 'YOASOBI', album: null, sungBy: null });

    expect(SongBackgroundClean.keyOf('抜錨', 'ナナホシ管弦楽団')).toBe(
      SongBackgroundClean.keyOf(cover.title, cover.artist),
    );
  });

  it('keeps localized title up to 60 chars and clears titles longer than 60 chars', () => {
    const kept = SongBackgroundClean.parse(answer('오리지널 곡이에요.', [], { title: '발묘' }), 'ko', lyrics);
    expect(kept!.title).toBe('발묘');

    const tooLong = SongBackgroundClean.parse(
      answer('오리지널 곡이에요.', [], { title: 'a'.repeat(61) }),
      'ko',
      lyrics,
    );
    expect(tooLong!.title).toBe('');

    const missing = SongBackgroundClean.parse(
      answer('오리지널 곡이에요.', [], { found: false, title: '발묘' }),
      'ko',
      lyrics,
    );
    expect(missing!.title).toBe('');
  });
});
