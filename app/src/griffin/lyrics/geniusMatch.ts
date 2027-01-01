import { foldLatin, normalize, sharesArtist } from '@/data/match/trackMatcher';

/**
 * Whether a Genius page is of the song asked about (upstream BitChord #2727,
 * Genius.kt's bestMatch on the phone). Genius states no length, so its names
 * have to settle it: the title and the artist both, where either used to do.
 *
 * Upstream's rule alone would lose the songs Genius files under a name in
 * another script ("아이유" and "IU"), so those pass on exactly the same title.
 */

const BRACKETED = /[([（【「『]([^)\]）】」』]*)[)\]）】」』]/g;
const ARTIST_DASH = /^(.+?)\s+[-–—]\s+(.+)$/;
/** Shorter titles are often the start of another one: "봄" of "봄날". */
const MIN_PART = 4;

/** Letters and digits only, without accents: "Don’t" is "Don't". A name that is all symbols is kept as it is. */
function keyOf(text: string): string {
  const folded = foldLatin(normalize(text));
  return folded.replace(/[^\p{L}\p{M}\p{N}]/gu, '') || folded.trim();
}

const SCRIPTS = [/\p{Script=Latin}/u, /\p{Script=Hangul}/u, /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u, /\p{Script=Cyrillic}/u];
/** The scripts a name is written in, by index; any other one counts as the same. */
const scriptsOf = (name: string) => new Set((name.match(/\p{L}/gu) ?? []).map((c) => SCRIPTS.findIndex((script) => script.test(c))));

/** No letter of one could be a letter of the other: "아이유" and "IU", but not "아이유 (IU)" and "Adele". */
function cannotCompare(a: string, b: string): boolean {
  const [left, right] = [scriptsOf(a), scriptsOf(b)];
  return left.size > 0 && right.size > 0 && ![...left].some((script) => right.has(script));
}

function titleFit(asked: string, found: string): 'same' | 'part' | null {
  const whole = keyOf(found);
  const wanted = [asked, asked.replace(BRACKETED, ' ')].filter((t) => t.trim()).map(keyOf);
  if (!whole || !wanted.length) return null;
  if (wanted.includes(whole)) return 'same';
  // "밤편지 (Through the Night)" is either of its names.
  const names = [found.replace(BRACKETED, ' '), ...[...found.matchAll(BRACKETED)].map((m) => m[1]!)].filter((t) => t.trim()).map(keyOf);
  const isPart = (t: string) => names.includes(t) || (Math.min(t.length, whole.length) >= MIN_PART && (whole.includes(t) || t.includes(whole)));
  return wanted.some(isPart) ? 'part' : null;
}

/** How well a page's names fit the song's, or null when it is another song. */
export function geniusScore(asked: { title: string; artist: string }, found: { title: string; artist: string }): number | null {
  const channel = asked.artist.replace(/VEVO$/i, '').trim();
  // "Doja Cat - Woman" names its artist itself, whoever uploaded it.
  const [, head, tail] = ARTIST_DASH.exec(asked.title) ?? [];
  const isNamed = !!head && sharesArtist(head, found.artist);
  const title = titleFit(isNamed ? tail! : asked.title, found.title);
  if (!title) return null;
  const score = title === 'same' ? 50 : 25;
  if (!channel && !isNamed) return score;
  // Worth more than the exact title: a page by this artist comes before one whose artist can't be told.
  if (isNamed || sharesArtist(channel, found.artist)) return score + (keyOf(channel) === keyOf(found.artist) ? 40 : 30);
  return title === 'same' && cannotCompare(channel, found.artist) ? score : null;
}
