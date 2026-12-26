/**
 * Whether a catalogue's answer is the song that is playing, by its name: the
 * Android app's SongMatch.kt, rule for rule, so both apps take and refuse the
 * same answers.
 *
 * Used where an answer would otherwise be taken on trust: a search returns its
 * best guess, and a wrong guess by the same artist became the wrong lyrics
 * scrolling in time with the right song. One name may be in Japanese and the
 * other in English, so a title passes when any part of one is a part of the
 * other. What does not pass is a different title.
 */

/** The song asked about; a length of 0 is one not known yet. */
export interface WantedSong {
  title: string;
  artist: string;
  durationMs: number;
}

/** What a provider says its answer is. */
export interface FoundSong {
  title: string | null | undefined;
  artist: string | null | undefined;
  durationSec: number | null | undefined;
}

/** Lengths further apart than this are different recordings, whatever they are called. */
const FAR_SECONDS = 10;
/** Close enough that the length alone stands in for an artist written another way. */
const NEAR_SECONDS = 3;
/** Two lengths further apart than this are two recordings, for sameEntry. */
const ENTRY_GAP_SECONDS = 3;

/** Words in brackets that make it a different recording. */
const VERSION_WORDS = new Set([
  'live', 'remix', 'remixed', 'mix', 'acoustic', 'unplugged', 'instrumental',
  'karaoke', 'cappella', 'acapella', 'demo', 'cover', 'sped', 'slowed', 'nightcore',
  'lofi', 'orchestral', 'extended', 'jam', 'inst',
  // Another language's recording, or a shorter one: other words, other timings.
  'ver', 'japanese', 'korean', 'english', 'chinese', 'tv',
]);

/** Bracket words that say how it was released, not what it is called. */
const NOT_A_TITLE = new Set([
  'remastered', 'remaster', 'live', 'remix', 'acoustic', 'version', 'edit', 'radioedit',
  'single', 'albumversion', 'explicit', 'clean', 'mono', 'stereo', 'instrumental', 'tvsize',
]);

const BRACKETED = /[([（【「『][^)\]）】」』]*[)\]）】」』]/g;
const SPLITTERS = /\s+[-–—/|]\s+|\s*\/\s*/;
const ARTIST_SEPARATORS = /\s*(?:,|&|;|\/|、|\s+and\s+|\s+x\s+|\s+with\s+|\s+feat\.?\s+|\s+ft\.?\s+)\s*/i;

/** Lower case, accents off, only letters and digits, no spaces: "Kenshi Yonezu" is "kenshiyonezu". */
const normalized = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/\p{Mn}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{Nd}]/gu, '');

const artistsOf = (artist: string) => new Set(artist.split(ARTIST_SEPARATORS).map(normalized).filter(Boolean));
const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));
const anyPair = (a: Set<string>, b: Set<string>, test: (x: string, y: string) => boolean) => [...a].some((x) => [...b].some((y) => test(x, y)));
const oneInTheOther = (x: string, y: string) => x.includes(y) || y.includes(x);

/** Letters, every one of them Latin. */
function plainLatin(value: string): boolean {
  const letters = value.match(/\p{L}/gu);
  return !!letters && letters.every((c) => c.codePointAt(0)! < 0x250);
}

function partsOf(title: string): Set<string> {
  const bracketed = (title.match(BRACKETED) ?? []).map((b) => b.slice(1, -1));
  const outside = title.replace(BRACKETED, ' ');
  return new Set([...outside.split(SPLITTERS), ...bracketed, outside].map(normalized).filter((p) => p && !NOT_A_TITLE.has(p)));
}

/** A title outside its brackets and before any " - ", letters and digits only. */
const coreTitle = (title: string) => normalized(title.replace(BRACKETED, ' ').split(' - ')[0]!) || normalized(title);

/** The version words of a title, from its brackets and after a " - ". */
export function versionOf(title: string): Set<string> {
  const dash = title.indexOf(' - ');
  const extras = `${(title.match(BRACKETED) ?? []).join(' ')} ${dash < 0 ? '' : title.slice(dash + 3)}`;
  const words = extras.normalize('NFKD').toLowerCase().split(/[^\p{L}\p{Nd}]+/u);
  return new Set(words.filter((w) => VERSION_WORDS.has(w)));
}

/** Any part of one title (outside or inside its brackets, either side of " - " or "/") is a part of the other. */
export function sameTitle(a: string, b: string): boolean {
  return anyPair(partsOf(a), partsOf(b), (x, y) => x === y || (Math.min(x.length, y.length) >= 4 && oneInTheOther(x, y)));
}

/** The same credited artists on both sides, no more and no fewer. */
export const sameArtists = (a: string, b: string) => sameSet(artistsOf(a), artistsOf(b));

/** The names agree letter for letter, whatever their case, accents and punctuation. */
export function sameNames(wanted: Pick<WantedSong, 'title' | 'artist'>, found: Pick<FoundSong, 'title' | 'artist'>): boolean {
  const title = normalized(wanted.title);
  return !!title && !!wanted.artist.trim() && title === normalized(found.title ?? '') && sameArtists(wanted.artist, found.artist ?? '');
}

/**
 * True when the title is the wanted one, the lengths are at most 10 s apart,
 * and the artist is the wanted one or, written in another script, the length
 * agrees to within 3 s.
 */
export function sameSong(wanted: WantedSong, found: FoundSong): boolean {
  if (!found.title?.trim() || !sameTitle(wanted.title, found.title)) return false;
  // "Dynamite" is not "Dynamite (Slow Jam Remix)": the same words, sung to other timings.
  if (!sameSet(versionOf(wanted.title), versionOf(found.title))) return false;
  const gap = wanted.durationMs > 0 && found.durationSec && found.durationSec > 0 ? Math.abs(wanted.durationMs / 1000 - found.durationSec) : null;
  if (gap !== null && gap > FAR_SECONDS) return false;
  const foundArtist = found.artist ?? '';
  const left = artistsOf(wanted.artist);
  const right = artistsOf(foundArtist);
  if (!left.size || !right.size || anyPair(left, right, oneInTheOther)) return true;
  // An artist written in another script can't be compared by its letters, so the length stands in
  // for it. Two names both in plain Latin letters that differ are two artists: a cover.
  if (plainLatin(wanted.artist) && plainLatin(foundArtist)) return false;
  return gap !== null && gap <= NEAR_SECONDS;
}

/**
 * Whether two catalogue entries are one song filed twice, as a single and its
 * album cut are. Stricter than sameSong: the titles have to be the same
 * outside their brackets, and the lengths within 3 s where both are known.
 */
export function sameEntry(a: WantedSong, b: WantedSong): boolean {
  const core = coreTitle(a.title);
  if (!core || core !== coreTitle(b.title) || !sameSet(versionOf(a.title), versionOf(b.title))) return false;
  const gap = a.durationMs > 0 && b.durationMs > 0 ? Math.abs(a.durationMs - b.durationMs) / 1000 : null;
  if (gap !== null && gap > ENTRY_GAP_SECONDS) return false;
  const left = artistsOf(a.artist);
  const right = artistsOf(b.artist);
  if (!left.size || !right.size) return gap !== null;
  if (anyPair(left, right, oneInTheOther)) return true;
  if (plainLatin(a.artist) && plainLatin(b.artist)) return false;
  return gap !== null && gap <= 1.5;
}
