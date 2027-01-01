import { describe, expect, it } from 'vitest';
import { oldWordsIn, TERMS } from './terminology';

describe('terminology map', () => {
  it('holds the 34 agreed terms and the 4 setting names that change with them', () => {
    const ids = TERMS.map((term) => term.id);
    expect(ids.slice(0, 34)).toEqual(Array.from({ length: 34 }, (_, i) => String(i + 1)));
    expect(ids.slice(34)).toEqual(['S1', 'S2', 'S3', 'S4']);
  });

  it('finds an old word, and leaves the wordings that only look like one', () => {
    expect(oldWordsIn('대기열에 추가', 'ko')).toEqual(['3: 대기열']);
    expect(oldWordsIn('앨범 아트', 'ko')).toEqual(['16: 앨범 아트']);
    expect(oldWordsIn('앨범 아티스트', 'ko')).toEqual([]);
    expect(oldWordsIn('뮤직비디오와 동영상', 'ko')).toEqual([]);
    expect(oldWordsIn('들은 곡 기록 보내기 (스크로블)', 'ko')).toEqual([]);
    expect(oldWordsIn('Add to Queue', 'en')).toEqual(['3: queue']);
    expect(oldWordsIn('Original soundtrack', 'en')).toEqual([]);
  });

  it('skips only the term a key is allowed to keep', () => {
    expect(oldWordsIn('테스트 트랙', 'ko', 'debug.testTracks')).toEqual([]);
    expect(oldWordsIn('트랙 대기열', 'ko', 'debug.testTracks')).toEqual(['3: 대기열']);
  });
});
