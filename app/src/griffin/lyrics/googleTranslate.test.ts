import { afterEach, describe, expect, it, vi } from 'vitest';
import { line } from '@/lyrics/model';
import {
  buildBatches,
  clearGoogleLyricsMemoryCache,
  flattenLyrics,
  googleRomanizeLyrics,
  googleTranslateLyrics,
  splitMarked,
} from './googleTranslate';

describe('GoogleTranslate (port of TranslationMarkerTest.kt + batch/fallback tests)', () => {
  afterEach(() => {
    clearGoogleLyricsMemoryCache();
    vi.restoreAllMocks();
  });

  it('splits a Chinese answer whose markers close on U+E000', () => {
    const body = '我会永远爱你\n\uE0000001\uE000\n今晚你别哭\n\uE0000002\uE000\n[合唱]';
    expect(splitMarked(body)).toEqual(['我会永远爱你', '今晚你别哭', '[合唱]']);
  });

  it('splits standard U+E000...U+E001 marked answers', () => {
    const body = "Je t'aimerai toujours\n\uE0000001\uE001\nNe pleure pas ce soir";
    expect(splitMarked(body)).toEqual(["Je t'aimerai toujours", 'Ne pleure pas ce soir']);
  });

  it('batches long lyrics into <=3500 char chunks and preserves background vocals', () => {
    const longLines = Array.from({ length: 60 }, (_, idx) =>
      line(idx * 1000, `Line ${idx}: ${'a'.repeat(80)}`, {
        background: idx === 0 ? line(500, 'backing vocal') : null,
      }),
    );
    const slots = flattenLyrics(longLines);
    expect(slots).toHaveLength(61);
    expect(slots[1]?.background).toBe(true);

    const batches = buildBatches(slots);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      expect(batch.payload.length).toBeLessThanOrEqual(3500);
    }
  });

  it('translates via mocked fetch, preserves own-language lines, and caches in memory', async () => {
    const lines = [
      line(0, 'Hello world', { background: line(500, 'echo world') }),
      line(1000, '너는 나의 baby'),
    ];

    const fetchMock = vi.fn(async () => {
      const joined = '안녕 세상\n\uE0000001\uE001\n메아리 세상\n\uE0000002\uE001\n당신은 나의 아기';
      return new Response(JSON.stringify([[[joined, '']], null, 'en']), { status: 200 });
    });

    const first = await googleTranslateLyrics('vid-g1', lines, 'ko', { fetchImpl: fetchMock });
    expect(first.kind).toBe('translated');
    if (first.kind === 'translated') {
      expect(first.fromCache).toBe(false);
      expect(first.sourceLanguage).toBe('en');
      // Own-language Korean line ("너는 나의 baby") stays untouched!
      expect(first.texts).toEqual(['안녕 세상', '메아리 세상', '너는 나의 baby']);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const second = await googleTranslateLyrics('vid-g1', lines, 'ko', { fetchImpl: fetchMock });
    expect(second.kind).toBe('translated');
    if (second.kind === 'translated') {
      expect(second.fromCache).toBe(true);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries Latin-script non-English lyrics via Input Tools when Google returns text unchanged', async () => {
    const lines = [line(0, 'tera hone laga hoon'), line(1000, 'khone laga hoon')];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (url.includes('inputtools.google.com')) {
        return new Response(
          JSON.stringify(['SUCCESS', [['q', ['तेरा होने लगा हूँ\n\uE0000001\uE001\nखोने लगा हूँ']]]]),
          { status: 200 },
        );
      }
      if (body.includes('sl=hi')) {
        return new Response(
          JSON.stringify([[['네 사람이 되어가고 있어\n\uE0000001\uE001\n길을 잃어가고 있어', '']], null, 'hi']),
          { status: 200 },
        );
      }
      // First pass: Google returns unchanged Latin Hindi
      return new Response(
        JSON.stringify([[['tera hone laga hoon\n\uE0000001\uE001\nkhone laga hoon', '']], null, 'hi']),
        { status: 200 },
      );
    });

    const result = await googleTranslateLyrics('vid-hi', lines, 'ko', { fetchImpl: fetchMock });
    expect(result.kind).toBe('translated');
    if (result.kind === 'translated') {
      expect(result.texts).toEqual(['네 사람이 되어가고 있어', '길을 잃어가고 있어']);
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('converts dt=rm romanisation through offline HangulReading when toHangul is true', async () => {
    const lines = [line(0, '愛してる'), line(1000, 'Baby 君が好き')];
    const fetchMock = vi.fn(async () => {
      const rm = 'Aishiteru\n\uE0000001\uE001\nBaby kimi ga suki';
      return new Response(JSON.stringify([[[null, null, null, rm]], null, 'ja']), { status: 200 });
    });

    const result = await googleRomanizeLyrics('vid-ja', lines, 'ko', {
      toHangul: true,
      fetchImpl: fetchMock,
    });
    expect(result.kind).toBe('romanized');
    if (result.kind === 'romanized') {
      expect(result.usedHangul).toBe(true);
      expect(result.texts).toEqual(['아이시테루', 'Baby 키미 가 스키']);
    }
  });
});
