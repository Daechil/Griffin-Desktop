/**
 * Apple Music's motion artwork, read and matched (no network here, so it can
 * be tested on its own). A port of the phone's AppleMusicCanvas.kt: the
 * animated sleeves Apple shows on album pages, `editorialVideo` on the
 * catalogue API. A free-text search returns a plausible wrong album for almost
 * any query, so hits are scored rather than trusted: the artist is a gate,
 * compilations and playlists are dropped, and anything under the bar is
 * skipped even when it's the only hit. A wrong clip is worse than none.
 */

import { parseTitle } from '@/data/match/trackMatcher';
import { foldLatin, normalizeMusicText, strip } from '@/griffin/musicText';
import { obj, str, type Json } from './artistPage';

/** An HLS playlist: the square rendition first, the next one as the retry. */
export interface AppleMotion {
  url: string;
  fallbackUrl: string | null;
}

export type MotionQuality = 'auto' | 'high' | 'low';
export type ConnectionTier = 'high' | 'medium' | 'low';

export interface NetworkConnectionLike {
  saveData?: boolean;
  effectiveType?: string;
  downlink?: number;
  type?: string;
}

export interface MotionLevelLike {
  width?: number;
  height?: number;
  bitrate?: number;
}

/** Classifies connection speed into high / medium / low for Auto artwork quality. */
export function connectionSpeedTier(conn: NetworkConnectionLike | null | undefined): ConnectionTier {
  if (!conn) return 'high';
  if (conn.saveData) return 'low';
  if (conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g') return 'low';
  if (typeof conn.downlink === 'number' && Number.isFinite(conn.downlink) && conn.downlink > 0) {
    if (conn.downlink < 1.5) return 'low';
    if (conn.downlink < 5) return 'medium';
    return 'high';
  }
  if (conn.effectiveType === '3g') return 'medium';
  return 'high';
}

/** Returns HLS level indices sorted from lowest quality (index 0) to highest quality (last). */
export function rankedLevelIndices(levels: readonly MotionLevelLike[]): number[] {
  return levels
    .map((level, index) => ({
      index,
      pixels: (level.width ?? 0) * (level.height ?? 0),
      bitrate: level.bitrate ?? 0,
    }))
    .sort((a, b) => a.pixels - b.pixels || a.bitrate - b.bitrate)
    .map((entry) => entry.index);
}

/**
 * Resolves HLS rendition selection for a requested animated artwork quality:
 * - `high`: locks to the highest rendition and falls back downward if unavailable.
 * - `low`: locks to the lowest rendition.
 * - `auto`: starts at highest when connection speed is high; adapts down for slower connections.
 */
export function resolveMotionLevelPlan(
  levels: readonly MotionLevelLike[],
  quality: MotionQuality,
  tier: ConnectionTier,
): { startLevel: number; lockedLevel: number; autoLevelCapping: number; ordered: number[] } {
  const ordered = rankedLevelIndices(levels);
  if (ordered.length === 0) {
    return { startLevel: -1, lockedLevel: -1, autoLevelCapping: -1, ordered };
  }
  const low = ordered[0]!;
  const mid = ordered[Math.floor((ordered.length - 1) / 2)]!;
  const high = ordered[ordered.length - 1]!;

  if (quality === 'high') {
    return { startLevel: high, lockedLevel: high, autoLevelCapping: -1, ordered };
  }
  if (quality === 'low') {
    return { startLevel: low, lockedLevel: low, autoLevelCapping: low, ordered };
  }
  if (tier === 'high') {
    return { startLevel: high, lockedLevel: -1, autoLevelCapping: -1, ordered };
  }
  if (tier === 'medium') {
    return { startLevel: mid, lockedLevel: -1, autoLevelCapping: mid, ordered };
  }
  return { startLevel: low, lockedLevel: low, autoLevelCapping: low, ordered };
}

export type MotionLayout = 'cover' | 'apple-hero';

export interface MotionPlacement {
  naturalAspect: number;
  objectFit: 'contain' | 'cover';
  objectPosition: string;
  preserveCenteredBox: boolean;
}

/**
 * Computes aspect-preserving sizing and focal positioning for animated artwork.
 * - Uses `contain` when natural and container aspect ratios match closely.
 * - Uses artwork-specific focal positioning when cropping is needed.
 * - Preserves an un-stretched centered box when square/portrait motion renders inside a wide artist hero.
 */
export function resolveMotionPlacement({
  videoWidth,
  videoHeight,
  containerWidth,
  containerHeight,
  layout = 'cover',
  focalPoint,
}: {
  videoWidth: number;
  videoHeight: number;
  containerWidth: number;
  containerHeight: number;
  layout?: MotionLayout;
  focalPoint?: string;
}): MotionPlacement | null {
  if (videoWidth <= 0 || videoHeight <= 0) return null;
  const naturalAspect = videoWidth / videoHeight;
  const containerAspect = containerWidth > 0 && containerHeight > 0 ? containerWidth / containerHeight : naturalAspect;

  if (layout === 'apple-hero') {
    if (naturalAspect < 1.35) {
      return {
        naturalAspect,
        objectFit: 'contain',
        objectPosition: focalPoint ?? '50% 20%',
        preserveCenteredBox: true,
      };
    }
    const aspectDelta = Math.abs(naturalAspect - containerAspect);
    return {
      naturalAspect,
      objectFit: aspectDelta <= 0.04 ? 'contain' : 'cover',
      objectPosition: focalPoint ?? (containerAspect > naturalAspect ? '50% 22%' : '50% 50%'),
      preserveCenteredBox: false,
    };
  }

  const aspectDelta = Math.abs(naturalAspect - containerAspect);
  if (aspectDelta <= 0.06) {
    return {
      naturalAspect,
      objectFit: 'contain',
      objectPosition: focalPoint ?? '50% 50%',
      preserveCenteredBox: false,
    };
  }
  return {
    naturalAspect,
    objectFit: 'cover',
    objectPosition: focalPoint ?? (naturalAspect < containerAspect ? '50% 24%' : '50% 50%'),
    preserveCenteredBox: false,
  };
}

/**
 * The floor a hit has to clear. An exact artist and an exact title alone reach
 * 25, so this only admits a result that matched on both, or one that matched
 * the artist plus a fuzzy title and the right album.
 */
export const MIN_SCORE = 12;

const EDITION_WORDS = ['deluxe', 'expanded', 'remastered', 'remix', 'version', 'edit', 'mix', 'bonus'];

/**
 * Editorial playlists and radio mixes have motion artwork of their own, and
 * Apple returns them alongside albums. Theirs belongs to the playlist, not the
 * track.
 */
const COMPILATION_MARKERS = ['playlist', 'set list', 'essentials', 'dj mix', 'mixed', 'apple music', "today's hits", 'session'];

export function isCompilation(name: string): boolean {
  const lower = name.toLowerCase();
  return COMPILATION_MARKERS.some((m) => lower.includes(m));
}

// GRIFFIN: from here to `matches`, names are compared in every script, as on Android (coverGolden.json)
const NOT_IN_NAMES = /[^\p{L}\p{N}\p{Mn}\p{Mc}]+/gu;

/**
 * Case, accents and punctuation all differ between YouTube Music and Apple for
 * the same release; fold all three away before comparing (normalizeForMatch).
 */
export function normalizeForMatch(text: string): string {
  return foldLatin(normalizeMusicText(text)).replace(NOT_IN_NAMES, ' ').split(' ').map(strip).filter(Boolean).join(' ');
}

const CJK = '[\\u3040-\\u30FF\\u4E00-\\u9FFF\\uAC00-\\uD7AF]';
/**
 * On normalized text. An "x" with no spaces around it only joins two CJK names
 * ("소유X정기고"), and one ahead of another separator ends a name ("Lil Nas X & …").
 */
const ARTIST_SEPARATORS = new RegExp(
  `[,、&]|\\s+[×x]\\s+(?!\\s|[,、&]|(?:feat|ft|featuring|with)(?![a-z0-9_]))|(?<=${CJK})[×x](?=${CJK})` +
    '|(?<![a-z0-9_])(?:feat|ft|featuring|with)(?![a-z0-9_])\\.?',
);

const creditsOf = (raw: string): string[] =>
  normalizeMusicText(raw).trim().split(ARTIST_SEPARATORS).filter((credit) => normalizeForMatch(credit));

/** One credit line into its artists: every service picks its own separator (splitArtists). */
export function splitArtists(raw: string): string[] {
  return creditsOf(raw).map(normalizeForMatch);
}

const BRACKETED = /[([][^()[\]]*[)\]]/g;
const withoutAsides = (raw: string): string => normalizeForMatch(normalizeMusicText(raw).replace(BRACKETED, ' '));

/**
 * The Latin and the other half of a normalized name printed in two scripts
 * ("아이유 iu"). None when a single word mixes them: "mc몽" is one name.
 */
function scriptHalves(name: string): string[] {
  const words = name.split(' ');
  if (words.some((word) => /[a-z]/.test(word) && /[^a-z0-9]/.test(word))) return [];
  const latin = words.filter((word) => /^[a-z0-9]+$/.test(word)).join(' ');
  const native = words.filter((word) => !/^[a-z0-9]+$/.test(word)).join(' ');
  return /[a-z]/.test(latin) && native ? [latin, native] : [];
}

/** Every way one artist is written: in full, without the aside, and in either script. */
function creditForms(raw: string): string[] {
  const full = normalizeForMatch(raw);
  return [full, withoutAsides(raw), ...scriptHalves(full)].filter(Boolean);
}

/** Whether every artist of [want] is credited in [found], or both lines are the same name: "Earth, Wind & Fire". */
function artistsMatch(want: string, found: string): boolean {
  const credited = new Set([found, ...creditsOf(found)].flatMap(creditForms));
  const wanted = creditsOf(want);
  if (wanted.length && wanted.every((artist) => creditForms(artist).some((form) => credited.has(form)))) return true;
  const whole = normalizeForMatch(want);
  return !!whole && whole === normalizeForMatch(found);
}

const EDITION_ASIDES = new Set(['deluxe', 'expanded', 'remastered', 'remaster', 'edition', 'repackage', 'bonus', 'single', 'ep', 'ost']);

/**
 * Both titles of "밤편지 (Through the Night)": an aside in another script than
 * the title is its translation, unless it names a take, a singer or an edition.
 */
function translatedTitles(raw: string): string[] {
  const outside = withoutAsides(raw);
  const full = normalizeForMatch(raw);
  if (outside === full) return [];
  const { versions, voices } = parseTitle(raw);
  if (versions.size || voices.size || full.split(' ').some((word) => EDITION_ASIDES.has(word))) return [];
  const halves = scriptHalves(full);
  return halves.includes(outside) ? halves : [];
}

/** Whether two titles, or two albums, are the same. One made of symbols only has to be printed the same: "?" is not "=". */
function sameName(a: string, b: string): boolean {
  const x = normalizeForMatch(a);
  const y = normalizeForMatch(b);
  if (!x && !y) {
    const printed = normalizeMusicText(a).trim();
    return !!printed && printed === normalizeMusicText(b).trim();
  }
  if (!x || !y) return false;
  const ta = translatedTitles(a);
  const tb = translatedTitles(b);
  // Both halves have to agree: "Queencard (퀸카)" is "퀸카 (Queencard)", "사랑 (Love)" is not "이별 (Love)".
  return x === y || ta.includes(y) || tb.includes(x) || (ta.length > 0 && ta.length === tb.length && ta.every((v, i) => v === tb[i]));
}

const DASHES = '-\u2010\u2012\u2013\u2014\u2015\u2212';
const RELEASE_KINDS = ['single', 'ep'];

/**
 * An album's name and the kind of release Apple prints after it ("lulu. - Single"), null when
 * it prints none. Only the word after a spaced dash is one, and never when no name is left.
 */
function releaseOf(album: string): { name: string; kind: string | null } {
  const text = normalizeMusicText(album).trim();
  const kind = RELEASE_KINDS.find((word) => text.endsWith(word));
  if (!kind) return { name: text, kind: null };
  const dashed = text.slice(0, -kind.length).trimEnd();
  const spaced = dashed.slice(0, -1);
  const name = spaced.trimEnd();
  return dashed && DASHES.includes(dashed.at(-1)!) && name && name !== spaced ? { name, kind } : { name: text, kind: null };
}

/**
 * Whether two albums are the same, when one of them may not say that it is a single or an EP.
 * A single is not the EP of its name, and "? - Single" is not "! - Single" (sameCanvasAlbum).
 */
function sameAlbum(a: string, b: string): boolean {
  const x = releaseOf(a);
  const y = releaseOf(b);
  if (sameName(a, b) && normalizeForMatch(x.name) && normalizeForMatch(y.name)) return true;
  return (!x.kind || !y.kind || x.kind === y.kind) && sameName(x.name, y.name);
}

/** Whether one name is part of the other. A name with no letters is part of nothing. */
function overlaps(a: string, b: string): boolean {
  const x = normalizeForMatch(a);
  const y = normalizeForMatch(b);
  return !!x && !!y && (x.includes(y) || y.includes(x));
}

/**
 * Whether a found clip belongs to what was asked (CanvasArtwork.matches): title
 * and artists the same once folded; the album only when both sides know it.
 */
export function matches(
  found: { title: string | null; artist: string | null; album: string | null },
  wantTitle: string,
  wantArtist: string,
  wantAlbum: string | null,
): boolean {
  const titleOk = found.title === null || !wantTitle.trim() || sameName(found.title, wantTitle);
  const artistOk = found.artist === null || !wantArtist.trim() || artistsMatch(wantArtist, found.artist);
  const albumOk = !found.album?.trim() || !wantAlbum?.trim() || sameAlbum(found.album, wantAlbum);
  return titleOk && artistOk && albumOk;
}

/**
 * How well a search hit lines up with what's wanted, or null to reject it.
 * Artist is a gate rather than a score: a clip credited to someone else is
 * never the right one, however well the title reads.
 */
export function score(hit: Json, title: string, artist: string, album: string | null, albumIsSelf = false): number | null {
  const attributes = obj(hit.attributes);
  if (!attributes) return null;
  const hitName = str(attributes.name);
  const hitArtist = str(attributes.artistName);
  // An album result has no `albumName` of its own: it is the album.
  const hitAlbum = albumIsSelf ? hitName : str(attributes.albumName);

  if (isCompilation(hitName) || isCompilation(hitAlbum)) return null;

  // GRIFFIN: the same rules as `matches`, or a translated title would be dropped before it gets there
  if (!artistsMatch(artist, hitArtist)) return null;

  let total = 10;
  if (sameName(hitName, title)) total += 15;
  else if (overlaps(hitName, title)) total += 7;
  // Same artist, different song: exactly the mismatch that has to be kept out.
  else total -= 10;

  if (album && hitAlbum) {
    if (sameName(hitAlbum, album)) total += 20;
    // GRIFFIN: "Lemon - Single" for "Lemon", behind the album printed the same
    else if (sameAlbum(hitAlbum, album)) total += 15;
    else if (overlaps(hitAlbum, album)) total += 10;
  }

  // A "(Deluxe)" or "(Remastered)" on one side only is a different master, and often a different clip.
  for (const word of EDITION_WORDS) {
    const inWanted = title.toLowerCase().includes(word);
    const inHit = hitName.toLowerCase().includes(word);
    if (inWanted && inHit) total += 5;
    else if (inHit) total -= 3;
  }
  return total;
}

/** [hits] that clear the bar, best first. */
export function ranked(hits: Json[], title: string, artist: string, album: string | null, albumIsSelf = false): Json[] {
  return hits
    .map((hit) => ({ hit, score: score(hit, title, artist, album, albumIsSelf) }))
    .filter((r): r is { hit: Json; score: number } => r.score !== null && r.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .map((r) => r.hit);
}

/**
 * The square rendition first: it fills a square sleeve without cropping. The
 * tall one is the same clip framed for a phone and only worth having as the
 * retry.
 */
export function motionUrls(video: unknown): AppleMotion | null {
  const v = obj(video);
  if (!v) return null;
  const link = (key: string): string | null => {
    const asset = obj(v[key]);
    return (asset && (str(asset.video) || str(asset.videoUrl) || str(asset.hlsUrl) || str(asset.url))) || null;
  };
  const square = link('motionDetailSquare') ?? link('motionSquareVideo1x1');
  const raw = link('motionDetailRaw');
  const tall = link('motionDetailTall') ?? link('motionTallVideo3x4');
  const url = square ?? raw ?? tall;
  if (!url) return null;
  return { url, fallbackUrl: [square, raw, tall].find((u) => u && u !== url) ?? null };
}

/** The album a song hit sits on: its relationship, else the id at the end of its web URL. */
export function albumIdOf(song: Json): string | null {
  const related = obj((obj(obj(song.relationships)?.albums)?.data as Json[] | undefined)?.[0]);
  const id = str(related?.id);
  if (id) return id.startsWith('pl.') ? null : id;
  const url = str(obj(song.attributes)?.url);
  const tail = url.split('/album/')[1]?.split('?')[0]?.split('/').pop() ?? '';
  return /^\d+$/.test(tail) ? tail : null;
}

/** The search term: everything known, so an artist alone doesn't pull in their whole discography. */
export function songTerm(title: string, artist: string, album: string | null): string {
  let term = title.toLowerCase().includes(artist.toLowerCase()) ? '' : `${artist} `;
  term += title;
  if (album && !title.toLowerCase().includes(album.toLowerCase())) term += ` ${album}`;
  return term;
}
