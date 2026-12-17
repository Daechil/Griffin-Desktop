/**
 * Exact TypeScript port of Griffin-Desktop `SongBackgrounds.kt` pure logic:
 * - `nameFor`: cover `title / original` credit splitting
 * - `keyOf`: SHA-256 normalized cache key (32 hex chars)
 * - `parseSongBackground` & `cleanSongBackground`: filters >=12-char quoted lyrics, whole-line phrases, >12-char phrases, and >60-char titles
 * - `usableSongBackground`: 30-day TTL for `found: false` entries
 */

import { artistForLyricsSearch, forLyricsSearch } from '@/lyrics/sources';
import type { SongBackground, SongBackgroundNote } from './types';

export interface SongName {
  title: string;
  artist: string;
  album?: string | null;
  sungBy?: string | null;
}

export const MISSING_BACKGROUND_KEPT_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_NOTES = 8;
const MAX_MAKER_CHARS = 40;
const MAX_TITLE_CHARS = 60;
const MAX_PHRASE_CHARS = 12;
const WHOLE_LINE_CHARS = 8;
const QUOTE_RUN_CHARS = 12;

const SLASH_SPLIT_RE = / \/ | ／ |／/;
const SENTENCE_SPLIT_RE = /(?<=[.!?。！？])\s+|\n+/;
const NON_ALNUM_RE = /[^\p{L}\p{N}]/gu;

/**
 * Synchronous pure-TS SHA-256 returning lowercase hex.
 * Produces identical digests to Node `crypto.createHash('sha256')` and JVM `MessageDigest("SHA-256")`.
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const totalLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

/**
 * Splits a cover's `title / originalArtist` format so covers share the original
 * song's background entry while keeping `sungBy` for the uploader.
 */
export function nameForSongBackground(
  title: string,
  artist: string,
  album?: string | null,
): SongName {
  const albumName = album && album.trim().length > 0 ? album : null;
  const parts = title.split(SLASH_SPLIT_RE).map((part) => part.trim());
  if (parts.length !== 2 || parts.some((part) => part.length === 0)) {
    return { title, artist, album: albumName, sungBy: null };
  }
  const [name, after] = parts as [string, string];
  const singer = artistForLyricsSearch(artist);
  const same = (a: string, b: string) =>
    a.toLowerCase().replace(/ /g, '') === b.toLowerCase().replace(/ /g, '');
  if (same(after, singer)) {
    return { title: name, artist, album: albumName, sungBy: null };
  }
  if (after.length > MAX_MAKER_CHARS) {
    return { title, artist, album: albumName, sungBy: null };
  }
  return { title: name, artist: after, album: albumName, sungBy: artist };
}

/** Normalized 32-hex SHA-256 key per song regardless of packaging credits or " - Topic". */
export function keyOfSongBackground(title: string, artist: string): string {
  const clean = (value: string) =>
    value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  const raw = `${clean(forLyricsSearch(title))}\u0000${clean(artistForLyricsSearch(artist))}`;
  return sha256HexSync(raw).slice(0, 32);
}

/** Letters and digits only, lower-cased NFKC: spacing and punctuation cannot hide a quote. */
function squash(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(NON_ALNUM_RE, '');
}

/**
 * Strips any sentence repeating >=12 characters of a lyric line and any note
 * whose phrase is >12 characters, matches a whole lyric line (>=8 chars), or
 * quotes lyrics in its meaning.
 */
export function cleanSongBackground(value: SongBackground, lyrics: readonly string[]): SongBackground {
  if (!value.found) {
    return { ...value, background: '', notes: [], title: '' };
  }

  const allLines = lyrics.map(squash);
  const longLines = allLines.filter((line) => line.length >= QUOTE_RUN_CHARS);
  const wholeLines = new Set(allLines.filter((line) => line.length >= WHOLE_LINE_CHARS));

  const quotes = (text: string): boolean => {
    const flat = squash(text);
    if (flat.length < QUOTE_RUN_CHARS) return false;
    return longLines.some((line) => {
      for (let start = 0; start <= line.length - QUOTE_RUN_CHARS; start++) {
        if (flat.includes(line.substring(start, start + QUOTE_RUN_CHARS))) return true;
      }
      return false;
    });
  };

  const sentences = value.background
    .split(SENTENCE_SPLIT_RE)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const kept = sentences.filter((s) => !quotes(s)).join(' ');

  const notes: SongBackgroundNote[] = value.notes
    .map((n) => ({ phrase: n.phrase.trim(), meaning: n.meaning.trim() }))
    .filter((note) => {
      const phrase = squash(note.phrase);
      return (
        phrase.length > 0 &&
        note.meaning.length > 0 &&
        phrase.length <= MAX_PHRASE_CHARS &&
        !wholeLines.has(phrase) &&
        !quotes(note.meaning)
      );
    })
    .slice(0, MAX_NOTES);

  return {
    ...value,
    found: kept.trim().length > 0,
    background: kept,
    notes,
  };
}

/** Parses raw Claude JSON text into a cleaned `SongBackground`, or `null` if invalid JSON. */
export function parseSongBackground(
  text: string,
  target: string,
  lyrics: readonly string[],
  now = Date.now(),
): SongBackground | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const foundFlag = obj.found === true;
  const background = typeof obj.background === 'string' ? obj.background.trim() : '';
  const confidence = typeof obj.confidence === 'string' ? obj.confidence.trim().toLowerCase() : '';
  const titleRaw = typeof obj.title === 'string' ? obj.title.trim() : '';
  const title = titleRaw.length <= MAX_TITLE_CHARS ? titleRaw : '';

  const rawSources = Array.isArray(obj.sources) ? obj.sources : [];
  const sources: string[] = [];
  const seenSources = new Set<string>();
  for (const s of rawSources) {
    if (typeof s !== 'string') continue;
    const trimmed = s.trim();
    if (trimmed && !seenSources.has(trimmed)) {
      seenSources.add(trimmed);
      sources.push(trimmed);
      if (sources.length >= 6) break;
    }
  }

  const rawNotes = Array.isArray(obj.notes) ? obj.notes : [];
  const notes: SongBackgroundNote[] = [];
  for (const item of rawNotes) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.phrase === 'string' && typeof rec.meaning === 'string') {
      notes.push({ phrase: rec.phrase, meaning: rec.meaning });
    }
  }

  const raw: SongBackground = {
    found: foundFlag && background.length > 0,
    background,
    notes,
    confidence,
    sources,
    at: now,
    searches: 0,
    language: target,
    title,
  };

  return cleanSongBackground(raw, lyrics);
}

/** True when a stored background is still current (`found: true` always, `found: false` for 30 days). */
export function usableSongBackground(value: SongBackground, now = Date.now()): boolean {
  return value.found || now - value.at < MISSING_BACKGROUND_KEPT_MS;
}

export const SongBackgroundClean = {
  nameFor: nameForSongBackground,
  keyOf: keyOfSongBackground,
  parse: parseSongBackground,
  clean: cleanSongBackground,
  usable: usableSongBackground,
};
