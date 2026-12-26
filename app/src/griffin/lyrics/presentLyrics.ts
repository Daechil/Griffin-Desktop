import { writeLrc } from '@/lyrics/lrc';
import { isGap, line } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import { writeTtml } from '@/lyrics/ttml';

/** One untimed copy per result: the views compare what they are given by identity. */
const untimed = new WeakMap<LyricsResult, LyricsResult>();

/**
 * What a lyrics view is given to draw. Doubtful words lose their times in every
 * form at once, because the default view draws the TTML and the translated one
 * the lines. A provider picked by hand keeps its times: that was a choice.
 */
export function presentLyrics(result: LyricsResult, picked: boolean): LyricsResult {
  if (!result.timingSuspect || picked) return result;
  let shown = untimed.get(result);
  if (!shown) {
    // An untimed document has no place for an answering vocal, so it stays in its line.
    const lines = result.lines
      .filter((l) => !isGap(l))
      .map((l) => line(0, l.background ? `${l.text} ${l.background.text}` : l.text, { alignment: l.alignment }));
    shown = { ...result, lines, ttml: writeTtml(lines), lrc: writeLrc(lines), synced: false, wordSynced: false };
    untimed.set(result, shown);
  }
  return shown;
}
