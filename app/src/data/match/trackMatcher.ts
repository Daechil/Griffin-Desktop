/**
 * Whether one catalogue's track is the same recording as another's: a port of
 * TrackMatcher.kt (shared/…/data/sources), line for line where it can be.
 *
 * Titles are taken apart into the words that carry identity (must agree), the
 * markers of a different take — remix, live, acoustic (must agree in both
 * directions) — and packaging (film names, "Official Video": a tie-break,
 * never a veto). Then the credit and the runtime are checked against that.
 * The reasoning behind every rule is in the Kotlin file's comments; the
 * comments here only mark where JavaScript needed something different.
 */

import {
  ARTIST_NOISE_WORDS,
  compareConfidence,
  EXTRA_UNREQUESTED_ARTIST,
  FEATURED_NAMES,
  GRIFFIN_NOVOCAL_TAKES,
  GRIFFIN_TRAILING_TAKES,
  GRIFFIN_VERSION_WORDS,
  GUEST_ASIDE,
  hasVoiceSynth,
  IDENTITY_TIER_RANK,
  isAllLatinLetters,
  isMrTake,
  isUnnamed,
  nonOriginalArtistMarkers,
  PT_BR_FEATURING,
  REQUIRED_ALBUM_TAKES,
  sameVoices,
  STRICT_CREDIT_OVERRIDE_SEC,
  takeMarkers,
  VERSION_ALIASES,
  voicesIn,
  YOUTUBE_TYPE_LABELS,
  type IdentityTier,
  type ScoredMatch,
} from '@/griffin/trackMatcherRules';
// GRIFFIN: names are spelled out for comparing as in the cover matcher, in every script
import { foldLatin as foldAccents, normalizeMusicText, strip } from '@/griffin/musicText';

// GRIFFIN: re-export strict matching types and helpers for callers and tests
export { compareConfidence, IDENTITY_TIER_RANK, isUnnamed, type IdentityTier, type ScoredMatch };

/** One row from a catalogue: a YouTube Music search result, a Spotify track, an addon's answer. */
export interface MatchCandidate {
  title: string;
  /** Credited artists, as one string ("A, B & C"). */
  artist: string;
  durationSec: number | null;
  album: string | null;
  explicit?: boolean | null;
  // GRIFFIN: the recording's ISRC as a catalogue states it, used only to compare quality
  isrc?: string | null;
}

/** The recording being looked for, as much of it as is known. */
export interface MatchTarget {
  title: string;
  artist?: string;
  durationSec?: number | null;
  album?: string | null;
  isExplicit?: boolean | null;
  /** Music-video timing includes visual intros/outros that catalogue audio omits. */
  isVideo?: boolean;
  // GRIFFIN: YouTube video ID for hl=en OriginalNames lookup
  videoId?: string | null;
  // GRIFFIN: runtime of the upload itself, for when durationSec is left out; see TitleParts.needsRuntime
  uploadSec?: number | null;
}

interface TitleParts {
  words: string[];
  core: string;
  versions: Set<string>;
  context: Set<string>;
  voices: Set<string>; // GRIFFIN: whose version it is, as printed; must agree exactly
  wave: boolean; // GRIFFIN: a wave dash or a hyphen follows kana, where another listing may print ー: "ラ〜メン"
  // GRIFFIN: "Name (Alias) - " was taken off as the artist. "Title (Artist) - Album" looks the same, so such a
  // title only matches a row of the same length.
  needsRuntime: boolean;
}

// ── Weights ─────────────────────────────────────────────────────────────

const BASE = 100;
const ARTIST_EXACT = 25;
const ARTIST_SHARED = 10;
const CREDITS_DISAGREE = -30;
// GRIFFIN: strict 1-second artist credit override ceiling (969924f3)
const CREDIT_OVERRIDE_SEC = STRICT_CREDIT_OVERRIDE_SEC;
const DURATION_TIGHT = 40;
const DURATION_LOOSE = 15;
const ALBUM_EXACT = 35;
const EXPLICIT_EXACT = 20;
const CONTEXT_SHARED = 20;
const DURATION_TIGHT_SEC = 3;
export const DURATION_LIMIT_SEC = 30;
const VIDEO_DURATION_LIMIT_SEC = 90;
// GRIFFIN: how far an upload and its song may differ when the length is what tells them apart
const UPLOAD_DRIFT_SEC = 10;
const BRACKET_PASSES = 3;
const DASH_PASSES = 3;

const BRACKETED = /[([]([^()[\]]*)[)\]]/g;
const BRACKETED_TEST = /[([]([^()[\]]*)[)\]]/;
const DASH = /\s+[-–—|]+\s+/;
// GRIFFIN: keep "with" in titles ("Stay With Me", "With You"); bracketed "(with X)" is stripped by bracket pass
const FEATURING = /(?<![a-z0-9_])(?:feat|ft|featuring)(?![a-z0-9_]).*/g;
const WORD_SPLIT = /[\s.·~〜]+/u;
const LATIN = /[a-z0-9]/;
const LATIN_QUERY_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789 ';
const CJK_OPEN = /[「『【〈《〔［｛]/g;
const CJK_CLOSE = /[」』】〉》〕］｝]/g;
const KANA = /[\u3040-\u30FF]/;
const KANA_WAVE = /[\u3040-\u30FF][~〜-]/;
/** Character.UnicodeBlock: HIRAGANA, KATAKANA, CJK_UNIFIED_IDEOGRAPHS, HANGUL_SYLLABLES. */
const CJK = /[぀-ゟ゠-ヿ一-鿿가-힯]/;
// GRIFFIN: an "x" joins two names when it stands alone between them ("뷔 x 아이유") or sits right between
// two CJK letters ("소유X정기고"). On trimmed text, so that an artist called X is not a separator.
const ARTIST_SEPARATORS_SRC =
  String.raw`\s*(?:[,&/;·|、，×]|(?<![a-z0-9_])(?:and|vs|feat|ft|featuring|with)(?![a-z0-9_])\.?)\s*|\s+x\s+|` +
  String.raw`(?<=[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF])x(?=[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF])`;
const ARTIST_SEPARATORS = new RegExp(ARTIST_SEPARATORS_SRC, 'u');
// GRIFFIN: opening brackets are part of artist names like "(G)I-DLE" and "(여자)아이들"
const OPENING_BRACKET = new RegExp(`(^\\s*|[(\\[]|${ARTIST_SEPARATORS_SRC})[(\\[]` + `([^()\\[\\]]*)[)\\]]`, 'gu');

const CLOSING_QUOTES: Record<string, string> = { "'": "'", '"': '"', '‘': '’', '“': '”' };
const OPENING_QUOTE = /(?<=[ )\]])['"‘“]/;
const OFFICIAL_LABEL = /(?<![a-z0-9_])(?:official|m\/?v)(?![a-z0-9_])/;
const TRAILING_UPLOAD_LABELS = /(?:\s+(?:official|audio|m\/?v|(?:music\s+|lyrics?\s+)?video))+\s*$/;

// GRIFFIN: use Griffin strict take vocabularies (969924f3)
const VERSION_WORDS = GRIFFIN_VERSION_WORDS;
const TRAILING_TAKES = GRIFFIN_TRAILING_TAKES;
const NOVOCAL_TAKES = GRIFFIN_NOVOCAL_TAKES;
const NEUTRAL_SEGMENTS = new Set([
  'albumversion', 'originalversion', 'originalmix', 'singleversion',
  'radioversion', 'radioedit', 'stereoversion', 'monoversion',
  'studioversion', 'fullversion', 'standardversion', 'explicitversion',
  'deluxeversion', 'originaltrack',
]);
const NOISE_WORDS = new Set([
  'official', 'video', 'audio', 'lyrics', 'lyric', 'lyrical', 'visualizer',
  'song', 'songs', 'full', 'music', 'the', 'and', 'from', 'feat', 'ft',
  'featuring', 'with', 'new', 'latest', 'free', 'download', 'remaster',
  'remastered', 'explicit', 'clean', 'bonus', 'track', 'deluxe', 'original',
  'album', 'single', 'hd', 'hq', '4k', 'mp3',
]);
/** GRIFFIN: what an official upload prints after a quoted title. A teaser or a live clip is not one. */
const UPLOAD_LABELS = new Set([
  'official', 'audio', 'video', 'music', 'mv', 'lyric', 'lyrics', 'lyrical', 'visualizer', 'hd', 'hq', '4k',
]);
const ALBUM_NOISE_WORDS = new Set([
  'album', 'deluxe', 'edition', 'expanded', 'remaster', 'remastered',
  'version', 'explicit', 'clean', 'bonus', 'anniversary',
]);
const TRAILING_NOISE = new Set([
  'song', 'songs', 'video', 'audio', 'lyrics', 'lyric', 'lyrical',
  'official', 'full', 'hd', 'hq', '4k', 'mp3', 'ost', 'soundtrack',
]);
/** GRIFFIN: the ones a CJK title gives up. The rest can be its own words: "아기상어 Song", "시그널 OST". */
const CJK_TRAILING_NOISE = new Set([...TRAILING_NOISE].filter((w) => !['song', 'songs', 'full', 'ost', 'soundtrack'].includes(w)));
const JOINING_WORDS = new Set(['and']);

// ── Small helpers ──────────────────────────────────────────────────────────

const wordsOf = (text: string) => text.split(WORD_SPLIT).map(strip).filter((w) => w.length > 0);
const sameSet = <T>(a: Set<T>, b: Set<T>) => a.size === b.size && [...a].every((x) => b.has(x));
const union = <T>(...sets: Iterable<T>[]) => new Set(sets.flatMap((s) => [...s]));
const intersect = <T>(a: Set<T>, b: Set<T>) => new Set([...a].filter((x) => b.has(x)));
const diff = <T>(a: Set<T>, b: Set<T>) => new Set([...a].filter((x) => !b.has(x)));

export function normalize(text: string): string {
  return normalizeMusicText(text)
    .replaceAll('&', ' and ')
    .replace(CJK_OPEN, '(')
    .replace(CJK_CLOSE, ')');
}

/**
 * TrackMatcher.foldLatin: Latin and Greek letters without their accents, for
 * comparing only ("Şımarık" / "Simarik"). Other scripts keep their combining
 * marks. The final sigma is a plain one here: the engines disagree on where a
 * word ends.
 */
export function foldLatin(text: string): string {
  return foldAccents(text).replaceAll('ς', 'σ');
}

// ── Asking ─────────────────────────────────────────────────────────────────

/** What to put to a search box, best query first (TrackMatcher.queries). */
export function queries(target: MatchTarget): string[] {
  const parts = parseTitle(target.title, target.artist ?? '');
  const title = [...parts.words, ...[...parts.versions].sort()].join(' '); // a sorted set in Kotlin
  if (!title.trim()) return [];
  const artist = primaryArtist(target.artist ?? '');
  // GRIFFIN: a named version is asked for by its singer first, then without: not every catalogue files the name
  const by = (name: string) => `${name} ${artist}`.trim();
  const out = parts.voices.size ? [by([title, ...parts.voices].join(' ')), by(title)] : [by(title), title];
  const latin = romajiOf(title).trim();
  const otherScript =
    latin && latin !== title && [...latin].every((c) => LATIN_QUERY_CHARS.includes(c))
      ? latin
      : scriptMates(target.title).find((s) => s.trim() && s !== title);
  if (otherScript) out.push(otherScript);
  return [...new Set(out)];
}

export function searchableTitle(title: string, artist = ''): string {
  const parts = parseTitle(title, artist);
  return [...parts.words, ...[...parts.versions].sort(), ...parts.voices].join(' ');
}

// GRIFFIN: the singers named by a title or a release, for comparing: no accents or spaces
export const voiceKeys = (title: string | null | undefined, artist?: string): Set<string> =>
  new Set([...parseTitle(title ?? '', artist).voices].map((v) => foldLatin(v.replaceAll(' ', ''))));

export function primaryArtist(artist: string): string {
  // GRIFFIN: filter YouTube type labels ("Música", "Song", etc.) out of artist queries
  const primary = normalize(artist).trim().split(ARTIST_SEPARATORS)[0]?.trim() ?? '';
  return YOUTUBE_TYPE_LABELS.has(primary) ? '' : primary;
}

// GRIFFIN: check whether an artist name contains filing Latin characters for Western catalogues
export function hasLatinArtistName(artist: string): boolean {
  return hasFilingLatin(normalize(artist));
}

export function sharesArtist(wanted: string, got: string): boolean {
  const want = artistNames(wanted);
  const have = artistNames(got);
  return want.length > 0 && have.length > 0 && want.some((w) => have.some((h) => sameArtist(w, h)));
}

// ── Judging ────────────────────────────────────────────────────────────────

export function best<T extends MatchCandidate>(candidates: T[], target: MatchTarget): T | null {
  return ranked(candidates, target)[0] ?? null;
}

export function ranked<T extends MatchCandidate>(candidates: T[], target: MatchTarget): T[] {
  return rankedScored(candidates, target).map((m) => m.candidate);
}

// GRIFFIN: [raw] as twelve plain characters, or null when it is not an ISRC
export function normalizedIsrc(raw: string | null | undefined): string | null {
  const isrc = raw?.replace(/[ -]/g, '').toUpperCase() ?? '';
  return /^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/.test(isrc) ? isrc : null;
}

// GRIFFIN: ScoredMatch, IdentityTier & same-recording Hi-Res peer guard (969924f3)
export function canCompareQualityWith<T extends MatchCandidate, U extends MatchCandidate>(
  row: ScoredMatch<T>,
  top: ScoredMatch<U>,
): boolean {
  if ((row as unknown) === (top as unknown)) return true;
  const rowIdentity = row.score - row.metadataBonus;
  const topIdentity = top.score - top.metadataBonus;
  // One ISRC is one recording, whoever each catalogue credits. Only the credit is taken on its word:
  // a clean version, another length or another release is still not compared.
  const isrc = normalizedIsrc(row.candidate.isrc);
  const sameRecording = isrc !== null && isrc === normalizedIsrc(top.candidate.isrc);
  if (!sameRecording && (row.identityTier !== top.identityTier || Math.abs(rowIdentity - topIdentity) > 10)) return false;
  if (explicitScore(row.candidate.explicit ?? null, top.candidate.explicit ?? null) === null) return false;
  if (!row.albumEligible || !top.albumEligible || row.closeDuration !== top.closeDuration) return false;
  const release = albumKey(row.candidate.album);
  const other = albumKey(top.candidate.album);
  if (release !== null && other !== null && release !== other) return false;
  return (
    sameRecording ||
    IDENTITY_TIER_RANK[row.identityTier] >= IDENTITY_TIER_RANK.EXACT_CREDIT ||
    (row.identityTier === 'SHARED_CREDIT' &&
      artistNameSetKey(artistNames(row.candidate.artist)) === artistNameSetKey(artistNames(top.candidate.artist)))
  );
}

/** Apply the runtime cut within the best available album, never across releases. */
export function eligibleRows<T extends MatchCandidate>(
  matches: ScoredMatch<T>[],
  target: MatchTarget,
  seconds: number,
): ScoredMatch<T>[] {
  const albumMatches = matches.filter((m) => m.albumEligible);
  const release = albumMatches.length ? albumMatches : matches;
  const close = release.filter((m) => withinSeconds(m.candidate, target, seconds));
  return close.length ? close : release;
}

/** Only the best recording's peers may move ahead of it on a quality hint. */
export function preferredRows<T extends MatchCandidate>(
  matches: ScoredMatch<T>[],
  quality: (candidate: T) => number,
): ScoredMatch<T>[] {
  const top = matches[0];
  if (!top) return [];
  const peers: ScoredMatch<T>[] = [];
  const fallback: ScoredMatch<T>[] = [];
  for (const row of matches) {
    if (canCompareQualityWith(row, top)) peers.push(row);
    else fallback.push(row);
  }
  peers.sort((a, b) => quality(b.candidate) - quality(a.candidate));
  return [...peers, ...fallback];
}

export function rankedScored<T extends MatchCandidate>(candidates: T[], target: MatchTarget): ScoredMatch<T>[] {
  const wanted = parseTitle(target.title, target.artist ?? '');
  const scored = candidates.flatMap((candidate) => {
    const matched = scoreMatch(candidate, target, wanted);
    return matched ? [matched] : [];
  });
  const credited = scored.filter((m) => m.identityTier !== 'WAIVED');
  return (credited.length ? credited : scored).sort(compareConfidence);
}

/** Strict source-substitution ranking: blocks unnamed artists and requires shared credit. */
export function rankedForSource<T extends MatchCandidate>(candidates: T[], target: MatchTarget): ScoredMatch<T>[] {
  if (isUnnamed(target.artist)) return [];
  return rankedScored(candidates, target).filter(
    (m) => !isUnnamed(m.candidate.artist) && sharesArtist(target.artist ?? '', m.candidate.artist),
  );
}

/** How confident this is the same recording, or null when it is not one. */
export function score(candidate: MatchCandidate, target: MatchTarget): number | null {
  return scoreMatch(candidate, target, parseTitle(target.title, target.artist ?? ''))?.score ?? null;
}

function scoreMatch<T extends MatchCandidate>(candidate: T, target: MatchTarget, wanted: TitleParts): ScoredMatch<T> | null {
  const got = parseTitle(candidate.title, candidate.artist);
  if (!wanted.core.trim() || !got.core.trim()) return null;
  // GRIFFIN: ban title substring matching — require exact core, romaji match, or cross-script translation
  const isTitleMatch =
    sameCore(wanted, got) || sameReading(wanted, got) || isTranslationMatch(wanted, got);
  if (!isTitleMatch) return null;
  if ((wanted.needsRuntime || got.needsRuntime) && !isSameUpload(candidate, target)) return null;

  // GRIFFIN: voice synthesizer presence must match bidirectionally across raw fields
  if (
    hasVoiceSynth(normalize, target.title, target.artist ?? '', target.album) !==
    hasVoiceSynth(normalize, candidate.title, candidate.artist, candidate.album)
  ) {
    return null;
  }

  // GRIFFIN: block non-original artist markers (karaoke, MR factory, music box, etc.) unless requested
  const artistMarks = nonOriginalArtistMarkers(normalize, candidate.artist);
  const wantedArtistMarks = nonOriginalArtistMarkers(normalize, target.artist ?? '');
  for (const mark of artistMarks) if (!wantedArtistMarks.has(mark)) return null;

  // GRIFFIN: REQUIRED_ALBUM_TAKES vs NOVOCAL_TAKES bidirectional/exception rules
  const albumMarks = albumVersionMarkers(candidate.album);
  const targetAlbum = albumVersionMarkers(target.album);
  const exceptions = diff(union(takeMarkers(wanted.words.join(' ')), targetAlbum), REQUIRED_ALBUM_TAKES);
  const requested = union(wanted.versions, intersect(targetAlbum, REQUIRED_ALBUM_TAKES));
  const effectiveVersions = union(
    got.versions,
    diff(intersect(albumMarks, NOVOCAL_TAKES), exceptions),
    intersect(albumMarks, requested),
  );
  if (!sameSet(requested, effectiveVersions)) return null;

  // GRIFFIN: the same song sung by another is another recording
  const voicesOf = (song: MatchCandidate | MatchTarget) => [voiceKeys(song.title, song.artist), voiceKeys(song.album)];
  if (!sameVoices(voicesOf(target), voicesOf(candidate))) return null;

  const creditedArtist = artistScore(target.artist ?? '', candidate.artist);
  const duration = durationScore(target.durationSec ?? null, positive(candidate.durationSec), creditedArtist !== null);
  if (duration === null) return null;
  const album = albumScore(target.album ?? null, candidate.album);

  // GRIFFIN: strict artist waiver (<=1s + matching album + >=2 Latin words) & extra-artist penalty (-15)
  let artist: number;
  if (creditedArtist === null) {
    if (
      !target.isVideo &&
      album === ALBUM_EXACT &&
      artistMarks.size === 0 &&
      withinSeconds(candidate, target, CREDIT_OVERRIDE_SEC) &&
      canWaiveArtistCredit(target, candidate, wanted)
    ) {
      artist = CREDITS_DISAGREE;
    } else {
      return null;
    }
  } else if (hasExtraArtist(target, candidate)) {
    artist = EXTRA_UNREQUESTED_ARTIST;
  } else {
    artist = creditedArtist;
  }

  const explicit = explicitScore(target.isExplicit ?? null, candidate.explicit ?? null);
  if (explicit === null) return null;

  let identityTier: IdentityTier;
  if (artist === ARTIST_EXACT) identityTier = album === ALBUM_EXACT ? 'EXACT_ALL' : 'EXACT_CREDIT';
  else if (artist === ARTIST_SHARED) identityTier = 'SHARED_CREDIT';
  else if (artist === EXTRA_UNREQUESTED_ARTIST) identityTier = 'EXTRA_ARTIST';
  else if (artist === CREDITS_DISAGREE) identityTier = 'WAIVED';
  else identityTier = 'UNKNOWN';

  const metadataBonus = explicit + contextScore(wanted, got);
  return {
    candidate,
    score: BASE + artist + duration + album + metadataBonus,
    identityTier,
    albumEligible: !target.album?.trim() || album === ALBUM_EXACT,
    closeDuration: duration === DURATION_TIGHT,
    metadataBonus,
  };
}

/** GRIFFIN: the proof TitleParts.needsRuntime asks for. One title printed twice needs none. */
function isSameUpload(candidate: MatchCandidate, target: MatchTarget): boolean {
  if (normalize(candidate.title) === normalize(target.title)) return true;
  const wanted = positive(target.uploadSec ?? target.durationSec);
  const got = positive(candidate.durationSec);
  return wanted !== null && got !== null && Math.abs(wanted - got) <= UPLOAD_DRIFT_SEC;
}

export function matches(candidate: MatchCandidate, title: string, artist: string, durationSec: number | null = null): boolean {
  return score(candidate, { title, artist, durationSec }) !== null;
}

/** TrackMatcher.hasConflictingAlbums. */
export function hasConflictingAlbums(candidates: MatchCandidate[], target: MatchTarget): boolean {
  if (target.album?.trim()) return false;
  const comparable =
    target.durationSec != null ? candidates.filter((c) => withinSeconds(c, target, DURATION_LIMIT_SEC)) : candidates;
  if (target.durationSec != null && comparable.length === 0) return false;
  return new Set(comparable.map((c) => albumKey(c.album)).filter((k): k is string => !!k)).size > 1;
}

/** TrackMatcher.uniquelyMostCreditedCloseMatch. */
export function uniquelyMostCreditedCloseMatch<T extends MatchCandidate>(candidates: T[], target: MatchTarget): T | null {
  const close = candidates.filter((c) => withinSeconds(c, target, DURATION_LIMIT_SEC));
  if (close.length < 2) return null;
  // GRIFFIN: count credited artists without treating bracketed aliases as extra credits
  const counted = close.map((c) => ({ c, n: creditedArtists(c.artist).length }));
  const top = Math.max(...counted.map((x) => x.n));
  if (top < 2) return null;
  const winners = counted.filter((x) => x.n === top);
  return winners.length === 1 ? winners[0]!.c : null;
}

/** "3:45" or "1:02:03" as whole seconds; null for anything else. */
export function secondsOf(text: string | null | undefined): number | null {
  if (!text) return null;
  const parts = text.trim().split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  let total = 0;
  for (const part of parts) {
    const trimmed = part.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    total = total * 60 + Number(trimmed);
  }
  return total > 0 ? total : null;
}

export function withinSeconds(candidate: MatchCandidate, target: MatchTarget, seconds: number): boolean {
  const wanted = target.durationSec;
  const got = positive(candidate.durationSec);
  if (wanted == null || got === null) return false;
  return Math.abs(wanted - got) <= seconds;
}

export function isSevereMismatch(expectedSec: number | null, actualSec: number | null): boolean {
  if (expectedSec == null || actualSec == null) return false;
  return Math.abs(actualSec - expectedSec) > DURATION_LIMIT_SEC;
}

/** secondsOf's `takeIf { it > 0 }`: an unstated runtime is null, not zero. */
function positive(seconds: number | null | undefined): number | null {
  return seconds != null && seconds > 0 ? Math.round(seconds) : null;
}

// ── Title ──────────────────────────────────────────────────────────────────

export function parseTitle(raw: string, artist = ''): TitleParts {
  const versions = new Set<string>();
  const context = new Set<string>();
  const voices = new Set<string>();
  let text = normalize(raw);

  // GRIFFIN: Portuguese featuring ("part. X", "part esp.")
  text = text.replace(PT_BR_FEATURING, ' ');

  // GRIFFIN: an official upload printed as "Name (Alias) 'Title'" or "Name (Alias) - Title". Before the bracket
  // pass, which would drop the alias that says the name is the artist.
  const quoted = quotedTitle(text, artist);
  const dashed = quoted === null ? dashedTitle(text, artist) : null;
  text = quoted ?? dashed ?? text;

  // GRIFFIN: keep whole-parenthetical titles like "(Nice Dream)" and "(sic)"
  const titleAsides: string[] = [];
  for (let pass = 0; pass < BRACKET_PASSES; pass++) {
    if (!BRACKETED_TEST.test(text)) continue;
    text = text.replace(BRACKETED, (_, inner: string) => {
      const aside = titleAside(inner);
      if (aside !== null) titleAsides.push(aside);
      classify(inner, versions, context, voices);
      return ' ';
    });
  }
  const open = text.search(/[([]/);
  if (open >= 0) {
    classify(text.slice(open), versions, context, voices);
    text = text.slice(0, open);
  }

  for (let pass = 0; pass < DASH_PASSES; pass++) {
    const dash = DASH.exec(text);
    if (!dash) continue;
    const head = text.slice(0, dash.index);
    const tail = text.slice(dash.index + dash[0].length);
    if (isArtistName(head, artist)) {
      classify(head, versions, context, voices);
      text = tail;
    } else if (!hasFilingLatin(head) && hasFilingLatin(tail) && !isArtistName(tail, artist) && !isMrTake(tail) && !named(tail).length) {
      classify(head, versions, context, voices);
      text = tail;
    } else {
      classify(tail, versions, context, voices);
      text = head;
    }
  }

  text = text.replace(FEATURING, ' ');

  // GRIFFIN: rescue whole-parenthetical title when nothing remains outside brackets
  if (titleWords(text).length === 0 && titleAsides.length > 0) {
    const aside = titleAsides[0]!;
    text = aside;
    for (const w of titleWords(aside)) context.delete(w);
  }

  // GRIFFIN: a CJK title is split like any other; only the labels that may come off its end are fewer
  const trailingNoise = CJK.test(text) ? CJK_TRAILING_NOISE : TRAILING_NOISE;

  let words = titleWords(text);
  while (words.length > 1) {
    const last = words.at(-1)!;
    if (trailingNoise.has(last)) words = words.slice(0, -1);
    else if (TRAILING_TAKES.has(last)) {
      versions.add(VERSION_ALIASES[last] ?? last);
      words = words.slice(0, -1);
    } else break;
  }

  return { words, core: foldLatin(words.join('')), versions, context, voices, wave: KANA_WAVE.test(text), needsRuntime: dashed !== null };
}

/**
 * GRIFFIN: the title in "ISEGYE IDOL (이세계아이돌) ‘Smile For You’ (Official Audio)", with the asides after
 * it, or null unless the name ahead is [artist]'s and only asides and UPLOAD_LABELS follow. A quote inside
 * a word ("Don't") does not open a title.
 */
function quotedTitle(text: string, artist: string): string | null {
  const open = text.search(OPENING_QUOTE);
  if (open < 0 || !namesArtist(text.slice(0, open), artist)) return null;
  const close = CLOSING_QUOTES[text[open]!]!;
  for (let end = text.lastIndexOf(close); end > open; end = text.lastIndexOf(close, end - 1)) {
    const title = text.slice(open + 1, end);
    const rest = text.slice(end + 1);
    if (!isLabelOnly(titleWords(title)) && titleWords(rest.replace(BRACKETED, ' ')).every((w) => UPLOAD_LABELS.has(w))) {
      return [title, ...(rest.match(BRACKETED) ?? [])].join(' ');
    }
  }
  return null;
}

/**
 * GRIFFIN: the title in "Crush (크러쉬) - may i be your may (Official Audio)", or null unless the alias ahead
 * is [artist]'s, the rest says it is an official upload and is more than that label. A head that is the
 * artist without its alias is left to the dash pass of parseTitle, and so is "Crush (크러쉬) - Crush", which
 * reads the same either way.
 */
function dashedTitle(text: string, artist: string): string | null {
  const dash = DASH.exec(text);
  if (!dash) return null;
  const head = text.slice(0, dash.index);
  const tail = text.slice(dash.index + dash[0].length);
  const name = head.replace(BRACKETED, ' ');
  if (!OFFICIAL_LABEL.test(tail) || isArtistName(name, artist) || !namesArtist(head, artist, true)) return null;
  if (isLabelOnly(titleWords(tail.replace(BRACKETED, ' ')))) return null;
  const title = tail.replace(TRAILING_UPLOAD_LABELS, '');
  return titleWords(title.replace(BRACKETED, ' ')).join(' ') === titleWords(name).join(' ') ? null : title;
}

/** GRIFFIN: "Official Audio" and the like, which is no title. A song may still be called "Music" or "Video". */
function isLabelOnly(words: string[]): boolean {
  return words.every((w) => UPLOAD_LABELS.has(w)) && (!words.length || words.some((w) => w === 'official' || w === 'mv'));
}

/**
 * GRIFFIN: whether [head] is one name, or a name and its aliases, and one of them is credited in [artist];
 * with [byAlias], only when it is the alias that says so.
 */
function namesArtist(head: string, artist: string, byAlias = false): boolean {
  const credited = new Set(artistNames(artist).map((n) => n.join('')));
  const [name, asides] = splitAsides(head);
  // An open bracket: the quote or the dash was inside an aside.
  if (/[([]/.test(name)) return false;
  const names = namesIn([name]).map((n) => n.join(''));
  if (!names.length) return false;
  if (names.every((n) => credited.has(n))) return !byAlias;
  // "Soulmate (feat. IU)" is a title and its guest, not IU under another name.
  const aliases = asides.filter((aside) => !GUEST_ASIDE.test(aside.trim())).map((aside) => namesIn([aside]));
  return names.length === 1 && aliases.some((n) => n.length === 1 && credited.has(n[0]!.join('')));
}

const withoutLongVowels = (text: string) => text.replaceAll('ー', '');

/** GRIFFIN: one title, letter for letter; `ー` only counts when neither side may have printed it as a dash. */
function sameCore(a: TitleParts, b: TitleParts): boolean {
  return a.core === b.core || ((a.wave || b.wave) && withoutLongVowels(a.core) === withoutLongVowels(b.core));
}

/** GRIFFIN: one title, kana against romaji, which often leaves the long vowels out: "コーヒー" and "Kohi". */
function sameReading(a: TitleParts, b: TitleParts): boolean {
  if (romajiOf(a.core) === romajiOf(b.core)) return true;
  return KANA.test(a.core) !== KANA.test(b.core) && romajiOf(withoutLongVowels(a.core)) === romajiOf(withoutLongVowels(b.core));
}

function titleWords(text: string): string[] {
  return text.split(WORD_SPLIT).map(strip).filter((w) => w.length > 0 && !JOINING_WORDS.has(w));
}

// GRIFFIN: the singers a segment names its version by
const named = (segment: string) => voicesIn(segment.replace(FEATURING, ' '), wordsOf, NOISE_WORDS);

function titleAside(segment: string): string | null {
  const aside = segment.replace(FEATURING, ' ');
  const words = wordsOf(aside);
  if (!words.length || words.every((w) => NOISE_WORDS.has(w))) return null;
  if (NEUTRAL_SEGMENTS.has(words.join('')) || takeMarkers(aside).size > 0 || named(aside).length) return null;
  return aside;
}

function classify(segment: string, versions: Set<string>, context: Set<string>, voices: Set<string>): void {
  const words = wordsOf(segment);
  if (!words.length) return;
  if (NEUTRAL_SEGMENTS.has(words.join(''))) return;
  // GRIFFIN: "Vocal. 이스마엘" and "이스마엘 ver." say the same: the name counts, not the word beside it
  const singers = named(segment);
  if (singers.length) return singers.forEach((v) => voices.add(v));
  // GRIFFIN: use compound/dash/MR-aware takeMarkers with KR/JP/EN aliases
  const marks = takeMarkers(segment);
  if (marks.size) {
    marks.forEach((m) => versions.add(m));
    return;
  }
  // A single CJK syllable is a whole title: the length gate exists
  // for Latin glue words and must not drop it.
  words.filter((w) => ([...w].length > 2 || CJK.test(w)) && !NOISE_WORDS.has(w)).forEach((w) => context.add(w));
}

function containsCJKChar(text: string): boolean {
  return CJK.test(text);
}

/**
 * Whether a bracketed aside is the same title in another script rather
 * than packaging around it. True when one core is CJK-only, the other is
 * Latin, and the other's aside is that core in full (one word of a longer
 * aside is not enough). Same-script asides never qualify.
 */
export function isTranslationMatch(wanted: TitleParts, got: TitleParts): boolean {
  const wantedCJK = containsCJKChar(wanted.core) && !hasFilingLatin(wanted.core);
  const gotCJK = containsCJKChar(got.core) && !hasFilingLatin(got.core);
  const wantedLatin = hasFilingLatin(wanted.core);
  const gotLatin = hasFilingLatin(got.core);
  if ((wantedCJK && gotLatin) || (gotCJK && wantedLatin)) {
    // Folded as the core is: "東京 (Tōkyō)" files the upload "Tōkyō".
    if (foldLatin([...wanted.context].join('')) === got.core) return true;
    if (foldLatin([...got.context].join('')) === wanted.core) return true;
  }
  return false;
}

function isArtistName(text: string, artist: string): boolean {
  if (!artist.trim()) return false;
  const words = wordsOf(text);
  if (!words.length) return false;
  const credited = new Set(wordsOf(normalize(artist)));
  return words.every((w) => credited.has(w));
}

export function hasFilingLatin(text: string): boolean {
  return wordsOf(text).some(
    (w) => LATIN.test(w) && !VERSION_WORDS.has(w) && !NOISE_WORDS.has(w) && !TRAILING_NOISE.has(w) && !JOINING_WORDS.has(w),
  );
}

export function scriptMates(raw: string): string[] {
  const text = normalize(raw);
  const dash = DASH.exec(text);
  if (!dash) return [];
  const head = searchableTitle(text.slice(0, dash.index));
  const tail = searchableTitle(text.slice(dash.index + dash[0].length));
  if (!head.trim() || !tail.trim() || head === tail) return [];
  return romajiOf(head) === tail || romajiOf(tail) === head ? [head, tail] : [];
}

// ── Romaji ─────────────────────────────────────────────────────────────────

const KANA_ROMAJI: Map<string, string> = (() => {
  const map = new Map<string, string>();
  const row = (consonant: string, kana: string, vowels = 'aiueo') =>
    [...kana].forEach((k, i) => map.set(k, consonant + vowels[i]));
  row('', 'あいうえお');
  row('k', 'かきくけこ');
  row('g', 'がぎぐげご');
  row('s', 'さしすせそ');
  map.set('し', 'shi');
  row('z', 'ざじずぜぞ');
  map.set('じ', 'ji');
  row('t', 'たちつてと');
  map.set('ち', 'chi');
  map.set('つ', 'tsu');
  row('d', 'だぢづでど');
  map.set('ぢ', 'ji');
  map.set('づ', 'zu');
  row('n', 'なにぬねの');
  row('h', 'はひふへほ');
  map.set('ふ', 'fu');
  row('b', 'ばびぶべぼ');
  row('p', 'ぱぴぷぺぽ');
  row('m', 'まみむめも');
  map.set('や', 'ya');
  map.set('ゆ', 'yu');
  map.set('よ', 'yo');
  row('r', 'らりるれろ');
  map.set('わ', 'wa');
  map.set('を', 'wo');
  map.set('ん', 'n');
  map.set('ゔ', 'vu');
  for (const [k, v] of Object.entries({ ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o', ゃ: 'ya', ゅ: 'yu', ょ: 'yo', ゎ: 'wa', ゕ: 'ka', ゖ: 'ke' })) {
    map.set(k, v);
  }
  return map;
})();
const SMALL_Y: Record<string, string> = { ゃ: 'ya', ゅ: 'yu', ょ: 'yo' };
const SMALL_V: Record<string, string> = { ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o' };
const CONS_OVERRIDES: [string, string][] = [
  ['shi', 'sh'], ['chi', 'ch'], ['tsu', 'ts'], ['fu', 'f'], ['ji', 'j'], ['zu', 'z'],
];

/** Katakana to hiragana, as the Kotlin `c.code - 0x60` over 'ァ'..'ヶ'. */
const toHiragana = (c: string | undefined): string | undefined => {
  if (c === undefined) return undefined;
  const code = c.charCodeAt(0);
  return code >= 0x30a1 && code <= 0x30f6 ? String.fromCharCode(code - 0x60) : c;
};

export function romajiOf(text: string): string {
  let out = '';
  let geminate = false;
  let lastVowel: string | null = null;
  const emit = (roma: string) => {
    let r = roma;
    if (geminate) {
      geminate = false;
      r = r.startsWith('ch') ? `t${r}` : r.startsWith('sh') ? `s${r}` : r.startsWith('ts') ? `t${r}` : `${r[0]}${r}`;
    }
    out += r;
    lastVowel = [...r].reverse().find((c) => 'aeiou'.includes(c)) ?? null;
  };
  let i = 0;
  while (i < text.length) {
    const c = toHiragana(text[i])!;
    if (c === 'っ') {
      geminate = true;
      i++;
    } else if (c === 'ー') {
      if (lastVowel) out += lastVowel;
      i++;
    } else if (c === 'ん') {
      const peek = KANA_ROMAJI.get(toHiragana(text[i + 1]) ?? '')?.[0];
      emit(peek === 'b' || peek === 'm' || peek === 'p' ? 'm' : 'n');
      i++;
    } else {
      const base = KANA_ROMAJI.get(c);
      if (base === undefined) {
        out += c; // the hiragana of a kana with no reading (ヰ), as in Kotlin
        lastVowel = null;
        geminate = false;
        i++;
      } else {
        const next = toHiragana(text[i + 1]);
        const small = next !== undefined ? (SMALL_Y[next] ?? SMALL_V[next]) : undefined;
        if (small !== undefined) {
          const cons = CONS_OVERRIDES.find(([key]) => base.startsWith(key))?.[1] ?? base.slice(0, -1);
          const glide = cons === 'sh' || cons === 'ch' || cons === 'j' ? small.replace(/^y/, '') : small;
          emit(cons + glide);
          i += 2;
        } else {
          emit(base);
          i++;
        }
      }
    }
  }
  return out;
}

// ── Artist ─────────────────────────────────────────────────────────────────

const artistNameSetKey = (names: string[][]) => names.map((n) => n.join(' ')).sort().join('|');

function artistScore(wanted: string, got: string): number | null {
  const want = artistNames(wanted);
  const have = artistNames(got);
  if (!want.length || !have.length) return 0;
  if (!sharesArtist(wanted, got)) return null;
  return artistNameSetKey(want) === artistNameSetKey(have) ? ARTIST_EXACT : ARTIST_SHARED;
}

/** The credited artists, each as its own list of words; a Set in Kotlin, de-duplicated here. */
export function artistNames(value: string): string[][] {
  // GRIFFIN: preserve bracketed aliases ("아이유(IU)") and opening-bracket names ("(G)I-DLE")
  const [credit, asides] = splitAsides(value);
  return namesIn([credit, ...asides]);
}

function creditedArtists(value: string): string[][] {
  const [credit, asides] = splitAsides(value);
  return namesIn([credit, ...asides.filter((aside) => GUEST_ASIDE.test(aside.trim()))]);
}

function splitAsides(value: string): [string, string[]] {
  let outside = foldLatin(normalize(value)).replace(OPENING_BRACKET, '$1$2');
  const aliases: string[] = [];
  for (let pass = 0; pass < BRACKET_PASSES; pass++) {
    outside = outside.replace(BRACKETED, (_, inside: string) => {
      if (!inside.split(WORD_SPLIT).every((w) => !w || ARTIST_NOISE_WORDS.has(w))) aliases.push(inside);
      return ' ';
    });
  }
  return [outside, aliases];
}

function namesIn(credits: string[]): string[][] {
  const seen = new Map<string, string[]>();
  for (const credit of credits) {
    for (const name of credit.trim().split(ARTIST_SEPARATORS)) {
      const words = name.split(WORD_SPLIT).map(strip).filter((w) => w.length > 0);
      // GRIFFIN: keep 1-char CJK artist names ("비") and 1-char standalone names ("V")
      const kept = words.filter((w) => [...w].length > 1 || containsCJKChar(w));
      const finalWords = kept.length ? kept : words;
      if (finalWords.length) seen.set(finalWords.join(' '), finalWords);
    }
  }
  return [...seen.values()];
}

function sameArtist(a: string[], b: string[]): boolean {
  if (runOf(a, b) || runOf(b, a)) return true;
  // GRIFFIN: space-insensitive Latin/romanised comparison for 4+ char names ("LEE YOUNGJI" vs "Lee Young Ji")
  const joined = a.join('');
  return [...joined].length >= 4 && joined === b.join('');
}

function canWaiveArtistCredit(target: MatchTarget, row: MatchCandidate, wantedTitle: TitleParts): boolean {
  if (wantedTitle.words.length < 2) return false;
  return [target.title, target.artist ?? '', row.title, row.artist, target.album ?? '', row.album ?? ''].every((field) =>
    isAllLatinLetters(normalize(field)),
  );
}

function hasExtraArtist(target: MatchTarget, row: MatchCandidate): boolean {
  const guests = (title: string): string[][] => {
    const seen = new Map<string, string[]>();
    for (const m of normalize(title).matchAll(FEATURED_NAMES)) {
      for (const n of creditedArtists(m[1] ?? '')) seen.set(n.join(' '), n);
    }
    return [...seen.values()];
  };
  const featured = guests(row.title);
  const credits = creditedArtists(row.artist);
  const extraCredit = credits.length > 1;
  if (!extraCredit && !featured.length) return false;
  const asked = [...artistNames(target.artist ?? ''), ...guests(target.title)];
  const requested = (name: string[]) => asked.some((a) => sameArtist(a, name));
  if (featured.some((f) => !requested(f))) return true;
  if (!extraCredit || credits.every(requested)) return false;
  return normalize(row.artist)
    .trim()
    .split(ARTIST_SEPARATORS)
    .some((credit) => {
      const names = artistNames(credit);
      return names.length > 0 && !names.some(requested);
    });
}

/**
 * Whether [outer] contains [inner] as a run of whole words. GRIFFIN: a one-letter name is only part of a longer
 * one whose other words are its romanisation: "비" of "비 RAIN", not "林" of "林 俊杰" nor "X" of "Malcolm X".
 */
function runOf(outer: string[], inner: string[]): boolean {
  if (!inner.length || inner.length > outer.length) return false;
  const oneLetter = inner.length === 1 && [...inner[0]!].length === 1;
  if (outer.length > 1 && oneLetter && outer.filter((w) => !LATIN.test(w)).length !== 1) return false;
  for (let at = 0; at <= outer.length - inner.length; at++) {
    if (inner.every((w, i) => outer[at + i] === w)) return true;
  }
  return false;
}

// ── Duration, album, explicit, context ─────────────────────────────────────

function durationScore(wanted: number | null, got: number | null, allowVideoDrift: boolean): number | null {
  if (wanted === null || got === null) return 0;
  const drift = Math.abs(wanted - got);
  if (drift > DURATION_LIMIT_SEC && allowVideoDrift && drift <= VIDEO_DURATION_LIMIT_SEC) return 0;
  if (drift > DURATION_LIMIT_SEC) return null;
  return drift <= DURATION_TIGHT_SEC ? DURATION_TIGHT : DURATION_LOOSE;
}

function albumScore(wanted: string | null, got: string | null): number {
  const want = albumKey(wanted);
  const have = albumKey(got);
  return want && have && want === have ? ALBUM_EXACT : 0;
}

function explicitScore(wanted: boolean | null, got: boolean | null): number | null {
  if (wanted === null || got === null) return 0;
  return wanted !== got ? null : EXPLICIT_EXACT;
}

export function albumVersionMarkers(album: string | null | undefined): Set<string> {
  if (!album?.trim()) return new Set();
  // GRIFFIN: include NOVOCAL_TAKES and voice-synth markers from album names (969924f3)
  const text = normalize(album);
  const marks = union(parseTitle(album).versions, intersect(takeMarkers(text), NOVOCAL_TAKES));
  if (hasVoiceSynth(normalize, album, '', null)) marks.add('vocaloid');
  return marks;
}

function albumKey(value: string | null | undefined): string | null {
  let text = normalize(value ?? '').trim();
  if (!text) return null;
  for (let pass = 0; pass < BRACKET_PASSES; pass++) text = text.replace(BRACKETED, ' ');
  const key = text.split(WORD_SPLIT).map(strip).filter((w) => w && !ALBUM_NOISE_WORDS.has(w)).join('');
  return key || null;
}

function contextScore(wanted: TitleParts, got: TitleParts): number {
  return [...wanted.context].some((w) => got.context.has(w)) ? CONTEXT_SHARED : 0;
}
