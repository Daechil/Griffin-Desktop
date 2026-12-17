/**
 * TypeScript port of Griffin-Desktop `LyricsTranslation.kt` Google Translate &
 * Google Romanization paths:
 * - `U+E000` / `U+E001` marker batching (3,500 chars/batch, 2 parallel requests)
 * - `splitMarked()` handling both `U+E000...U+E001` and Chinese `U+E000...U+E000` variants
 * - `inputtools.google.com` native-script restoration retry for Latin-script non-English lyrics
 * - `dt=rm` romanisation + offline `HangulReading` pipeline
 */

import { isSectionHeader, type LyricLine } from '@/lyrics/model';
import { convertHangulReading } from './hangulReading';
import { lineIsIn } from './lyricsScript';
import type { LyricSlotInput } from './types';

const TRANSLATE_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
const INPUT_TOOLS_ENDPOINT = 'https://inputtools.google.com/request';
const MAX_BATCH_CHARS = 3_500;
const MAX_PARALLEL_REQUESTS = 2;
const REQUEST_TIMEOUT_MS = 12_000;

/**
 * Matches private-use markers `\uE0000001\uE001` as well as Chinese Google Translate
 * responses where the closing `\uE001` becomes a second `\uE000`.
 */
const MARKER_REGEX = /\uE000[^\uE000\uE001]*[\uE000\uE001]/g;
const LETTER_RE = /^\p{L}$/u;
const LATIN_RE = /^\p{Script=Latin}$/u;

export interface GoogleBatch {
  slots: LyricSlotInput[];
  payload: string;
}

export interface GoogleBatchAnswer {
  translations: string[];
  sourceLanguage: string;
  sourceWeight: number;
}

export type GoogleTranslateResult =
  | {
      kind: 'translated';
      texts: string[];
      slots: LyricSlotInput[];
      sourceLanguage: string;
      fromCache: boolean;
    }
  | { kind: 'same_language'; language: string }
  | { kind: 'unavailable' };

export type GoogleRomanizeResult =
  | {
      kind: 'romanized';
      texts: string[];
      slots: LyricSlotInput[];
      sourceLanguage: string;
      fromCache: boolean;
      usedHangul: boolean;
    }
  | { kind: 'already_romanized' }
  | { kind: 'unavailable' };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Splits a marked Google Translate response back into one trimmed string per sent slot. */
export function splitMarked(body: string): string[] {
  return body.split(MARKER_REGEX).map((part) => part.trim());
}

/** Builds a marker `\uE000NNNN\uE001` for slot index > 0. */
export function formatMarker(index: number): string {
  return `\uE000${String(index).padStart(4, '0')}\uE001`;
}

/** Flattens main lines and background vocals into translation/reading slots. */
export function flattenLyrics(lines: readonly LyricLine[]): LyricSlotInput[] {
  const slots: LyricSlotInput[] = [];
  lines.forEach((line, index) => {
    if (line.text.trim().length > 0) {
      const sectionHeader = isSectionHeader(line.text);
      const text = sectionHeader ? line.text.trim().slice(1, -1).trim() : line.text;
      slots.push({
        lineIndex: index,
        background: false,
        text,
        sectionHeader,
      });
    }
    if (line.background && line.background.text.trim().length > 0) {
      slots.push({
        lineIndex: index,
        background: true,
        text: line.background.text,
        sectionHeader: false,
      });
    }
  });
  return slots;
}

export function buildPayload(slots: readonly LyricSlotInput[]): string {
  let out = '';
  slots.forEach((slot, index) => {
    if (index > 0) out += `\n${formatMarker(index)}\n`;
    out += slot.text;
  });
  return out;
}

export function buildBatches(slots: readonly LyricSlotInput[]): GoogleBatch[] {
  const result: GoogleBatch[] = [];
  let current: LyricSlotInput[] = [];
  let length = 0;

  const flush = () => {
    if (current.length === 0) return;
    result.push({ slots: [...current], payload: buildPayload(current) });
    current = [];
    length = 0;
  };

  for (const slot of slots) {
    const added = slot.text.length + (current.length === 0 ? 0 : 8);
    if (current.length > 0 && length + added > MAX_BATCH_CHARS) flush();
    current.push(slot);
    length += added;
  }
  flush();
  return result;
}

export function canonicalLanguage(tag: string): string {
  const base = tag.trim().replace(/_/g, '-').split('-')[0]?.toLowerCase() ?? '';
  if (base === 'iw') return 'he';
  if (base === 'in') return 'id';
  if (base === 'ji') return 'yi';
  return base;
}

export function sameLanguage(first: string, second: string): boolean {
  const a = canonicalLanguage(first);
  const b = canonicalLanguage(second);
  return a.length > 0 && a === b;
}

/** Restores any line already written in [target]'s own script so native lines stay untouched. */
export function keepOwnLines(
  slots: readonly LyricSlotInput[],
  translated: readonly string[],
  target: string,
): string[] {
  if (translated.length !== slots.length) return [...translated];
  return slots.map((slot, index) => {
    if (!slot.sectionHeader && lineIsIn(slot.text, target)) return slot.text;
    return translated[index] ?? slot.text;
  });
}

function comparable(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function unchangedWeight(
  slots: readonly LyricSlotInput[],
  transformed: readonly string[],
): number {
  let total = 0;
  const len = Math.min(slots.length, transformed.length);
  for (let i = 0; i < len; i++) {
    if (comparable(slots[i]!.text) === comparable(transformed[i]!)) {
      total += slots[i]!.text.length;
    }
  }
  return total;
}

export function predominantlyLatin(slots: readonly LyricSlotInput[]): boolean {
  let latin = 0;
  let other = 0;
  for (const slot of slots) {
    for (const c of slot.text) {
      if (!LETTER_RE.test(c)) continue;
      if (LATIN_RE.test(c)) latin++;
      else other++;
    }
  }
  return latin > 0 && latin >= other * 4;
}

export function hasNonLatinLetters(slots: readonly LyricSlotInput[]): boolean {
  for (const slot of slots) {
    for (const c of slot.text) {
      if (LETTER_RE.test(c) && !LATIN_RE.test(c)) return true;
    }
  }
  return false;
}

async function runInGroups<T, R>(
  items: readonly T[],
  parallelism: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += parallelism) {
    const group = items.slice(i, i + parallelism);
    const settled = await Promise.all(group.map(fn));
    results.push(...settled);
  }
  return results;
}

function withSignal(signal?: AbortSignal): AbortSignal {
  const timer = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timer]) : timer;
}

async function requestBatch(
  batch: GoogleBatch,
  target: string,
  sourceLanguage: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<GoogleBatchAnswer | null> {
  const form = new URLSearchParams({
    client: 'dict-chrome-ex',
    sl: sourceLanguage,
    tl: target,
    dt: 't',
    q: batch.payload,
  });
  let response: Response;
  try {
    response = await fetchImpl(TRANSLATE_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Accept: 'application/json',
      },
      body: form.toString(),
      signal: withSignal(signal),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  try {
    const root = (await response.json()) as unknown[];
    if (!Array.isArray(root) || !Array.isArray(root[0])) return null;
    const translatedBody = (root[0] as unknown[])
      .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
      .join('');
    const source = typeof root[2] === 'string' ? root[2] : '';
    const parts = splitMarked(translatedBody);
    if (parts.length !== batch.slots.length || parts.some((part) => part.length === 0)) return null;
    return { translations: parts, sourceLanguage: source, sourceWeight: batch.payload.length };
  } catch {
    return null;
  }
}

async function requestRomanizationBatch(
  batch: GoogleBatch,
  target: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<GoogleBatchAnswer | null> {
  const form = new URLSearchParams({
    client: 'dict-chrome-ex',
    sl: 'auto',
    tl: target,
    dt: 'rm',
    q: batch.payload,
  });
  let response: Response;
  try {
    response = await fetchImpl(TRANSLATE_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Accept: 'application/json',
      },
      body: form.toString(),
      signal: withSignal(signal),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  try {
    const root = (await response.json()) as unknown[];
    if (!Array.isArray(root) || !Array.isArray(root[0])) return null;
    const romanizedBody = (root[0] as unknown[])
      .map((seg) => (Array.isArray(seg) && typeof seg[3] === 'string' ? seg[3] : ''))
      .join('');
    const source = typeof root[2] === 'string' ? root[2] : '';
    const parts = splitMarked(romanizedBody);
    if (!source.trim() || parts.length !== batch.slots.length || parts.some((part) => part.length === 0)) {
      return null;
    }
    return { translations: parts, sourceLanguage: source, sourceWeight: batch.payload.length };
  } catch {
    return null;
  }
}

async function requestNativeScript(
  text: string,
  sourceLanguage: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<string | null> {
  const form = new URLSearchParams({
    text,
    itc: `${sourceLanguage}-t-i0-und`,
    num: '1',
    cp: '0',
    cs: '1',
    ie: 'utf-8',
    oe: 'utf-8',
  });
  let response: Response;
  try {
    response = await fetchImpl(INPUT_TOOLS_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Accept: 'application/json',
      },
      body: form.toString(),
      signal: withSignal(signal),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  try {
    const root = (await response.json()) as unknown[];
    if (!Array.isArray(root) || root[0] !== 'SUCCESS') return null;
    const candidate = (root[1] as unknown[][] | undefined)?.[0]?.[1];
    const first = Array.isArray(candidate) && typeof candidate[0] === 'string' ? candidate[0] : '';
    return first.trim().length > 0 ? first : null;
  } catch {
    return null;
  }
}

async function retryRomanizedTranslation(
  batches: readonly GoogleBatch[],
  sourceLanguage: string,
  target: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<string[] | null> {
  const source = canonicalLanguage(sourceLanguage);
  if (!source || source === 'en') return null;
  const answers = await runInGroups(batches, MAX_PARALLEL_REQUESTS, async (batch) => {
    const nativePayload = await requestNativeScript(batch.payload, source, fetchImpl, signal);
    if (!nativePayload) return null;
    return requestBatch({ ...batch, payload: nativePayload }, target, source, fetchImpl, signal);
  });
  if (answers.some((a) => a === null)) return null;
  return answers.flatMap((a) => a!.translations);
}

// Small bounded in-memory LRU cache (16 songs) for instant toggles in the renderer.
interface MemoryEntry {
  sourceLanguage: string;
  texts: string[];
}

const memoryCache = new Map<string, MemoryEntry>();
const MAX_MEMORY_ENTRIES = 16;

function memKey(kind: string, trackId: string, target: string, slots: readonly LyricSlotInput[]): string {
  return `${kind}\u0000${trackId}\u0000${target}\u0000${slots.map((s) => s.text).join('\u0001')}`;
}

function readMem(key: string): MemoryEntry | null {
  const hit = memoryCache.get(key);
  if (!hit) return null;
  memoryCache.delete(key);
  memoryCache.set(key, hit);
  return hit;
}

function writeMem(key: string, entry: MemoryEntry): void {
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  while (memoryCache.size > MAX_MEMORY_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
}

export function clearGoogleLyricsMemoryCache(): void {
  memoryCache.clear();
}

function dominantSourceLanguage(answers: readonly GoogleBatchAnswer[]): string {
  const weights = new Map<string, number>();
  for (const ans of answers) {
    const lang = canonicalLanguage(ans.sourceLanguage);
    if (!lang) continue;
    weights.set(lang, (weights.get(lang) ?? 0) + ans.sourceWeight);
  }
  let best = '';
  let bestWeight = -1;
  for (const [lang, weight] of weights) {
    if (weight > bestWeight) {
      best = lang;
      bestWeight = weight;
    }
  }
  return best;
}

/** Translates lyrics via Google Translate with 3,500-char batches, 2-parallel requests, and Latin-script retry. */
export async function googleTranslateLyrics(
  trackId: string,
  lines: readonly LyricLine[],
  targetLanguageTag: string,
  options: { fresh?: boolean; fetchImpl?: FetchLike; signal?: AbortSignal } = {},
): Promise<GoogleTranslateResult> {
  const target = targetLanguageTag.trim();
  if (!target || lines.length === 0) return { kind: 'unavailable' };
  const slots = flattenLyrics(lines);
  if (slots.length === 0) return { kind: 'unavailable' };

  const key = memKey('t', trackId, target, slots);
  if (!options.fresh) {
    const cached = readMem(key);
    if (cached && cached.texts.length === slots.length) {
      if (sameLanguage(cached.sourceLanguage, target)) {
        return { kind: 'same_language', language: cached.sourceLanguage };
      }
      return {
        kind: 'translated',
        texts: keepOwnLines(slots, cached.texts, target),
        slots,
        sourceLanguage: cached.sourceLanguage,
        fromCache: true,
      };
    }
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const batches = buildBatches(slots);
  const answers = await runInGroups(batches, MAX_PARALLEL_REQUESTS, (batch) =>
    requestBatch(batch, target, 'auto', fetchImpl, options.signal),
  );
  if (answers.some((a) => a === null)) return { kind: 'unavailable' };
  const complete = answers as GoogleBatchAnswer[];
  const source = dominantSourceLanguage(complete);
  if (!source) return { kind: 'unavailable' };

  let translated = complete.flatMap((a) => a.translations);
  if (translated.length !== slots.length) return { kind: 'unavailable' };

  const totalChars = slots.reduce((sum, s) => sum + s.text.length, 0);
  if (
    !sameLanguage(source, target) &&
    predominantlyLatin(slots) &&
    unchangedWeight(slots, translated) * 3 >= totalChars
  ) {
    const retried = await retryRomanizedTranslation(batches, source, target, fetchImpl, options.signal);
    if (
      retried &&
      retried.length === slots.length &&
      unchangedWeight(slots, retried) < unchangedWeight(slots, translated)
    ) {
      translated = retried;
    }
  }

  writeMem(key, { sourceLanguage: source, texts: translated });
  if (sameLanguage(source, target)) {
    return { kind: 'same_language', language: source };
  }

  return {
    kind: 'translated',
    texts: keepOwnLines(slots, translated, target),
    slots,
    sourceLanguage: source,
    fromCache: false,
  };
}

/**
 * Fetches Google `dt=rm` romanization and, when `toHangul` is true, runs the
 * offline `HangulReading` pipeline for Japanese/Mandarin lyrics.
 */
export async function googleRomanizeLyrics(
  trackId: string,
  lines: readonly LyricLine[],
  targetLanguageTag: string,
  options: { toHangul?: boolean; fresh?: boolean; fetchImpl?: FetchLike; signal?: AbortSignal } = {},
): Promise<GoogleRomanizeResult> {
  if (lines.length === 0) return { kind: 'unavailable' };
  const slots = flattenLyrics(lines);
  if (slots.length === 0) return { kind: 'unavailable' };
  if (!hasNonLatinLetters(slots)) return { kind: 'already_romanized' };

  const key = memKey('rm', trackId, 'romanize', slots);
  let source = '';
  let romanized: string[] | null = null;
  let fromCache = false;

  if (!options.fresh) {
    const cached = readMem(key);
    if (cached && cached.texts.length === slots.length) {
      source = cached.sourceLanguage;
      romanized = cached.texts;
      fromCache = true;
    }
  }

  if (!romanized) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const target = targetLanguageTag.trim() || 'en';
    const batches = buildBatches(slots);
    const answers = await runInGroups(batches, MAX_PARALLEL_REQUESTS, (batch) =>
      requestRomanizationBatch(batch, target, fetchImpl, options.signal),
    );
    if (answers.some((a) => a === null)) return { kind: 'unavailable' };
    const complete = answers as GoogleBatchAnswer[];
    source = dominantSourceLanguage(complete);
    romanized = complete.flatMap((a) => a.translations);
    const totalChars = slots.reduce((sum, s) => sum + s.text.length, 0);
    if (!source || romanized.length !== slots.length || unchangedWeight(slots, romanized) === totalChars) {
      return { kind: 'unavailable' };
    }
    writeMem(key, { sourceLanguage: source, texts: romanized });
  }

  if (options.toHangul) {
    let anyConverted = false;
    const hangulTexts = romanized.map((rom, idx) => {
      const converted = convertHangulReading(rom, slots[idx]!.text, source);
      if (converted !== null) {
        anyConverted = true;
        return converted;
      }
      return rom;
    });
    return {
      kind: 'romanized',
      texts: hangulTexts,
      slots,
      sourceLanguage: source,
      fromCache,
      usedHangul: anyConverted,
    };
  }

  return {
    kind: 'romanized',
    texts: romanized,
    slots,
    sourceLanguage: source,
    fromCache,
    usedHangul: false,
  };
}
