import type { BiniHit, LyricsQuery } from '@/lyrics/providers';
import { bodySeconds, type Parsed } from '@/lyrics/parse';
import { lengthFit, runsPast, type StatedCut } from './lyricsFit';
import { sameArtists, sameNames, sameSong, type FoundSong } from './songMatch';

/**
 * The checks lyrics/providers.ts holds its search hits to, kept out of that
 * file so it stays close to upstream's. Every provider names the same three
 * things its own way; [foundSong] reads them all.
 */

type Named = Partial<Record<'track_name' | 'trackName' | 'songname' | 'song' | 'artist_name' | 'artistName' | 'singername' | 'singer', string>> & {
  duration?: number;
};

/** A length as seconds: some answers state it in ms, and no song lasts 10,000 s. */
const inSeconds = (length: number | null | undefined) => (length && length > 0 ? (length > 10_000 ? length / 1000 : length) : null);

/** KuGou marks the matched words in its names: `<em>Lemon</em>`. */
const unmarked = (name: string | undefined) => name?.replace(/<[^>]+>/g, '');

function foundSong(hit: object): FoundSong {
  const h = hit as Named;
  return {
    title: unmarked(h.track_name ?? h.trackName ?? h.songname ?? h.song),
    artist: unmarked(h.artist_name ?? h.artistName ?? h.singername ?? h.singer),
    durationSec: inSeconds(h.duration),
  };
}

/** Whether a hit is the song asked about. */
export const isSong = (hit: object, q: LyricsQuery) => sameSong(q, foundSong(hit));

/** What the hit says about its cut, to be judged with the words it leads to. */
export function statedCut(hit: object, q: LyricsQuery): StatedCut {
  const found = foundSong(hit);
  return { ...(found.durationSec && { matchedDurationSec: found.durationSec }), matchedExactly: sameNames(q, found) };
}

/** KuGou's test: an answer that names no song is let through, as on the phone. */
export const isSongOrUnnamed = (hit: object, q: LyricsQuery) => !foundSong(hit).title?.trim() || isSong(hit, q);

// Handed on so providers.ts, which already imports this file, needs no second changed import.
export { bodySeconds };

/** The words with what their hit says about its cut. */
export const withCut = <T extends object>(words: T | null, hit: object, q: LyricsQuery) => words && { ...words, ...statedCut(hit, q) };

const gapTo = (hit: object, q: LyricsQuery) => Math.abs((foundSong(hit).durationSec ?? 0) - q.durationMs / 1000);

/**
 * The nearest in length among this song's own entries: a search answers with
 * anything that shares a word, and the nearest of those can be another song.
 */
export const nearestSong = <T extends object>(hits: T[], q: LyricsQuery): T | undefined =>
  hits.filter((hit) => isSong(hit, q)).sort((a, b) => gapTo(a, q) - gapTo(b, q))[0];

/**
 * BiniLyrics' answer that is this recording (BiniLyrics.kt's identify). Asked
 * by recording, that is its first. Asked by name, it has to be this song, and
 * these very artists come before the nearest length: "bad guy" alone before
 * "bad guy" with Justin Bieber. The phone ranks lengths before turning ms into
 * seconds; here they are seconds first.
 *
 * Its ISRC is handed to every source that asks by recording, so an answer whose
 * length is doubtful, not stated or not to be checked comes back without one.
 */
export function pickBiniHit(results: BiniHit[] | null | undefined, q: LyricsQuery): BiniHit | null {
  const distance = (hit: BiniHit) => (q.durationMs > 0 && foundSong(hit).durationSec ? gapTo(hit, q) : 0);
  const others = (hit: BiniHit) => (sameArtists(q.artist, hit.artist_name ?? '') ? 0 : 1);
  const best = q.isrc
    ? results?.[0]
    : results?.filter((hit) => isSong(hit, q)).sort((a, b) => others(a) - others(b) || distance(a) - distance(b))[0];
  if (!best) return null;
  const cut = statedCut(best, q);
  const checked = q.durationMs > 0 && !!cut.matchedDurationSec && lengthFit(q.durationMs, cut.matchedDurationSec, { exactly: cut.matchedExactly }) === 'right';
  return checked ? best : { ...best, isrc: undefined };
}

/**
 * The recording BiniLyrics' [words] are of, once they fit the song themselves:
 * the length its answer states can be right where the document's own, or its
 * last line, is not. Null where they are doubtful.
 */
export function vouchedIsrc(words: Parsed & { isrc: string | null }, q: LyricsQuery): string | null {
  const fits = [words.matchedDurationSec, bodySeconds(words.ttml)].every((sec) => lengthFit(q.durationMs, sec, { exactly: words.matchedExactly }) === 'right');
  return q.durationMs > 0 && fits && !runsPast(words.lines, q.durationMs) ? words.isrc : null;
}
