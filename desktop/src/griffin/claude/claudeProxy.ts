/**
 * Main-process Anthropic Messages API security proxy.
 * Faithful TypeScript port of Griffin-Desktop `LyricsTranslation.kt` (Claude paths)
 * and `SongBackgrounds.kt`.
 */

import type { AiProviderId } from '@bitchord/shared/griffin/aiKey';
import {
  CACHE_VERSION,
  ClaudeLyricsCache,
  sha256Hex,
  translationCacheKey,
  type CachedTranslationEntry,
  type StoredSongBackground,
  type StoredSongMeaning,
} from './claudeCache';
import {
  ClaudeDiagnosticsLog,
  PURPOSE_BACKGROUND,
  PURPOSE_FURIGANA,
  PURPOSE_MEANING,
  PURPOSE_ORIGINAL_NAME,
  PURPOSE_READING,
  PURPOSE_TRANSLATE,
  sanitizeStopReason,
  type ClaudeFailure,
} from './claudeDiagnostics';
import { ClaudeKeyStore } from './claudeStore';
import {
  CACHE_READ_SUFFIX,
  CACHE_WRITE_SUFFIX,
  CLAUDE_HAIKU,
  CLAUDE_SONNET,
  CLAUDE_SONNET_LEGACY,
  ClaudeUsageTracker,
  GEMINI_35_FLASH_LITE,
  GEMINI_FLASH_LITE,
  GEMINI_LEGACY_25_FLASH,
  cacheModel,
  isPaidOnlyGeminiModel,
} from './claudeUsage';
import {
  ALLOWED_GEMINI_MODELS,
  buildGeminiEndpoint,
  buildGeminiRequestBody,
  extractGeminiResponseMeta,
  extractGeminiText,
  extractSafeGeminiErrorCode,
  geminiGroundingAvailable,
  isAllowedGeminiModel,
  isGemini35Model,
  isGeminiModelGoneResponse,
  isGeminiSearchSchemaConflict,
  parseGeminiRetryDelayMs,
  sanitizeVerifiedSourceHosts,
  type GeminiModelId,
  type GeminiResponseMeta,
} from './geminiAdapter';

export type { AiProviderId, GeminiModelId };
export {
  ALLOWED_GEMINI_MODELS,
  GEMINI_35_FLASH_LITE,
  GEMINI_FLASH_LITE,
  GEMINI_LEGACY_25_FLASH,
  isAllowedGeminiModel,
  isGemini35Model,
};

export type ClaudeModelId = typeof CLAUDE_HAIKU | typeof CLAUDE_SONNET;
export type AiModelId = ClaudeModelId | GeminiModelId;
export type TranslationSpeech = 'auto' | 'casual' | 'polite';
export type TranslationMode = 'natural' | 'literal';
export type FuriganaScript = 'hiragana' | 'hangul';
export type AnswerShape = 'KEYED' | 'INDEXED' | 'ARRAY';

export interface LyricSlotInput {
  lineIndex: number;
  background: boolean;
  text: string;
  sectionHeader: boolean;
}

export interface SongMetaInput {
  trackId: string;
  title: string;
  artist: string;
  album?: string | null;
}

export interface AiActiveConfig {
  enabled: boolean;
  provider: AiProviderId;
  model: AiModelId;
  freeTier: boolean;
  settingsGeneration: number;
}

export interface ClaudeTranslateRequest {
  trackId: string;
  song?: SongMetaInput;
  slots: LyricSlotInput[];
  targetLanguage: string;
  provider?: AiProviderId;
  model: AiModelId;
  speech: TranslationSpeech;
  mode: TranslationMode;
  sonnetStandIn: boolean;
  listenerInstructions?: string;
  songBackground?: boolean;
  widenWhenMissing?: boolean;
  fresh?: boolean;
  cacheOnly?: boolean;
  claudeEnabled?: boolean;
  settingsGeneration?: number;
}

export interface ClaudeTranslateResponse {
  ok: boolean;
  texts?: string[];
  sourceLanguage?: string;
  fromCache?: boolean;
  kept?: boolean;
  sonnetStandIn?: boolean;
  provider?: AiProviderId;
  failure?: ClaudeFailure | null;
}

export interface ClaudeReadingRequest {
  trackId: string;
  song?: SongMetaInput;
  slots: LyricSlotInput[];
  targetLanguage: string;
  provider?: AiProviderId;
  model: AiModelId;
  sonnetStandIn: boolean;
  listenerInstructions?: string;
  fresh?: boolean;
  cacheOnly?: boolean;
  claudeEnabled?: boolean;
  settingsGeneration?: number;
}

export interface ClaudeReadingResponse {
  ok: boolean;
  texts?: string[];
  sourceLanguage?: string;
  fromCache?: boolean;
  provider?: AiProviderId;
  failure?: ClaudeFailure | null;
}

export interface ClaudeFuriganaRequest {
  trackId: string;
  song?: SongMetaInput;
  slots: LyricSlotInput[];
  script: FuriganaScript;
  provider?: AiProviderId;
  model: AiModelId;
  sonnetStandIn: boolean;
  fresh?: boolean;
  cacheOnly?: boolean;
  claudeEnabled?: boolean;
  settingsGeneration?: number;
}

export interface ClaudeFuriganaResponse {
  ok: boolean;
  texts?: string[];
  sourceLanguage?: string;
  fromCache?: boolean;
  provider?: AiProviderId;
  failure?: ClaudeFailure | null;
}

export interface ClaudeBackgroundRequest {
  title: string;
  artist: string;
  album?: string | null;
  targetLanguage: string;
  lyrics: string[];
  provider?: AiProviderId;
  model?: AiModelId;
  widenWhenMissing?: boolean;
  fresh?: boolean;
  cacheOnly?: boolean;
  claudeEnabled?: boolean;
  settingsGeneration?: number;
}

export interface ClaudeExplainSongRequest {
  trackId: string;
  title: string;
  artist: string;
  album?: string | null;
  lines: string[];
  targetLanguage: string;
  provider?: AiProviderId;
  model: AiModelId;
  songBackground?: boolean;
  widenWhenMissing?: boolean;
  listenerInstructions?: string;
  fresh?: boolean;
  cacheOnly?: boolean;
  claudeEnabled?: boolean;
  settingsGeneration?: number;
}

export type SongMeaningResult =
  | { kind: 'ready'; meaning: StoredSongMeaning; background?: StoredSongBackground | null; provider?: AiProviderId }
  | { kind: 'no_key' }
  | { kind: 'disabled' }
  | { kind: 'unavailable'; failure?: ClaudeFailure | null };

export interface ClaudeNativeNameRequest {
  title: string;
  artist: string;
  provider?: AiProviderId;
  model?: AiModelId;
  claudeEnabled?: boolean;
  settingsGeneration?: number;
}

export type NativeNameIpcResult =
  | { kind: 'found'; title: string; artist: string }
  | { kind: 'not_foreign' }
  | { kind: 'unavailable'; retryLater: boolean };

export interface BatchAnswer {
  translations: string[];
  sourceLanguage: string;
  sourceWeight: number;
}

export interface ParsedOutcome<T> {
  value: T | null;
  failure: ClaudeFailure | null;
  linesGot?: number | null;
  detail?: string | null;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ClaudeProxyOptions {
  store: ClaudeKeyStore;
  usage: ClaudeUsageTracker;
  diagnostics: ClaudeDiagnosticsLog;
  cache: ClaudeLyricsCache;
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  cooldownMs?: number;
  initialEnabled?: boolean;
}

export const CLAUDE_ENDPOINT = 'https://api.anthropic.com/v1/messages';
export const CLAUDE_API_VERSION = '2026-10-21';
export const CLAUDE_TIMEOUT_MS = 90_000;
export const CLAUDE_COOLDOWN_MS = 60_000;
export const WIKI_DOMAINS = ['namu.wiki', 'wikipedia.org', 'vocadb.net'] as const;

export const ALLOWED_CLAUDE_MODELS = new Set<string>([CLAUDE_HAIKU, CLAUDE_SONNET, CLAUDE_SONNET_LEGACY]);
export const MAX_TRACK_ID_CHARS = 256;
export const MAX_META_TEXT_CHARS = 300;
export const MAX_TARGET_LANG_CHARS = 32;
export const MAX_INSTRUCTIONS_CHARS = 1_000;
export const MAX_LYRIC_LINES = 500;
export const MAX_LYRIC_LINE_CHARS = 1_000;
export const MAX_TOTAL_LYRIC_CHARS = 40_000;
export const MAX_API_KEY_CHARS = 512;

const TARGET_LANG_RE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;
const ALLOWED_API_ERROR_TYPES = new Set([
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'request_too_large',
  'rate_limit_error',
  'api_error',
  'overloaded_error',
  'billing_error',
]);
const ALLOWED_REFUSAL_CATEGORIES = new Set(['cyber', 'bio', 'safety', 'copyright', 'policy', 'cryptanalysis']);

const MAX_MEANING_LYRIC_CHARS = 6_000;
const RETRY_SOON_FAILURES = new Set<ClaudeFailure>([
  'COOLDOWN',
  'BUDGET',
  'DAILY_BUDGET',
  'KEY_REJECTED',
  'RATE_LIMIT',
  'OVERLOADED',
  'SERVER_ERROR',
  'TIMEOUT',
  'NETWORK',
]);

// ---- Strict IPC / Proxy input validators -----------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function normalizeClaudeModel(value: unknown): ClaudeModelId | null {
  if (value === CLAUDE_SONNET || value === CLAUDE_SONNET_LEGACY) return CLAUDE_SONNET;
  if (value === CLAUDE_HAIKU) return CLAUDE_HAIKU;
  return null;
}

export function isAllowedClaudeModel(value: unknown): value is ClaudeModelId | typeof CLAUDE_SONNET_LEGACY {
  return typeof value === 'string' && ALLOWED_CLAUDE_MODELS.has(value);
}

export function isAllowedAiModel(value: unknown): value is AiModelId | typeof CLAUDE_SONNET_LEGACY {
  return isAllowedClaudeModel(value) || isAllowedGeminiModel(value);
}

export function parseRequestProvider(raw: unknown): AiProviderId | null {
  if (raw === undefined) return 'claude';
  if (raw === 'claude' || raw === 'gemini') return raw;
  return null;
}

export function isAllowedModelForProvider(
  provider: AiProviderId,
  value: unknown,
): value is AiModelId | typeof CLAUDE_SONNET_LEGACY {
  return provider === 'gemini' ? isAllowedGeminiModel(value) : isAllowedClaudeModel(value);
}

export function normalizeModelForProvider(provider: AiProviderId, value: unknown): AiModelId | null {
  if (provider === 'gemini') return isAllowedGeminiModel(value) ? value : null;
  return normalizeClaudeModel(value);
}

function candidateCacheModels(model: AiModelId): readonly string[] {
  return model === CLAUDE_SONNET ? [CLAUDE_SONNET, CLAUDE_SONNET_LEGACY] : [model];
}

export function defaultModelForProvider(provider: AiProviderId): AiModelId {
  return provider === 'gemini' ? GEMINI_35_FLASH_LITE : CLAUDE_HAIKU;
}

function isOptionalBoolean(v: unknown): v is boolean | undefined {
  return v === undefined || typeof v === 'boolean';
}

function isOptionalGeneration(v: unknown): v is number | undefined {
  return v === undefined || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
}

export function validateActiveConfig(raw: unknown): AiActiveConfig | null {
  if (!isPlainObject(raw)) return null;
  const provider = parseRequestProvider(raw.provider);
  if (!provider) return null;
  if (typeof raw.enabled !== 'boolean') return null;
  if (typeof raw.freeTier !== 'boolean') return null;
  const allowedModel = normalizeModelForProvider(provider, raw.model);
  if (!allowedModel) return null;
  // A paid-only model cannot be active on the free tier; fall back so `enabled` and `freeTier` still apply.
  const model =
    raw.freeTier && isPaidOnlyGeminiModel(allowedModel) ? defaultModelForProvider(provider) : allowedModel;
  if (typeof raw.settingsGeneration !== 'number' || !Number.isSafeInteger(raw.settingsGeneration) || raw.settingsGeneration < 0) {
    return null;
  }
  return {
    enabled: raw.enabled,
    provider,
    model,
    freeTier: raw.freeTier,
    settingsGeneration: raw.settingsGeneration,
  };
}

function isBoundedString(v: unknown, maxLen: number, requireNonEmpty = false): v is string {
  if (typeof v !== 'string' || v.length > maxLen) return false;
  if (requireNonEmpty && !v.trim()) return false;
  return true;
}

function isValidTargetLanguage(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const trimmed = v.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_TARGET_LANG_CHARS && TARGET_LANG_RE.test(trimmed);
}

function validateSongMeta(raw: unknown): SongMetaInput | undefined | null {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) return null;
  if (
    !isBoundedString(raw.trackId, MAX_TRACK_ID_CHARS) ||
    !isBoundedString(raw.title, MAX_META_TEXT_CHARS) ||
    !isBoundedString(raw.artist, MAX_META_TEXT_CHARS)
  ) {
    return null;
  }
  if (raw.album !== undefined && raw.album !== null && !isBoundedString(raw.album, MAX_META_TEXT_CHARS)) {
    return null;
  }
  return {
    trackId: raw.trackId,
    title: raw.title,
    artist: raw.artist,
    album: raw.album ?? null,
  };
}

function validateSlots(raw: unknown): LyricSlotInput[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LYRIC_LINES) return null;
  let totalChars = 0;
  const out: LyricSlotInput[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    if (
      typeof item.lineIndex !== 'number' ||
      !Number.isInteger(item.lineIndex) ||
      item.lineIndex < 0 ||
      item.lineIndex > MAX_LYRIC_LINES * 4 ||
      typeof item.background !== 'boolean' ||
      typeof item.sectionHeader !== 'boolean' ||
      !isBoundedString(item.text, MAX_LYRIC_LINE_CHARS)
    ) {
      return null;
    }
    totalChars += item.text.length;
    if (totalChars > MAX_TOTAL_LYRIC_CHARS) return null;
    out.push({
      lineIndex: item.lineIndex,
      background: item.background,
      text: item.text,
      sectionHeader: item.sectionHeader,
    });
  }
  return out;
}

function validateLinesArray(raw: unknown, allowEmpty: boolean): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_LYRIC_LINES) return null;
  if (!allowEmpty && raw.length === 0) return null;
  let totalChars = 0;
  const out: string[] = [];
  for (const item of raw) {
    if (!isBoundedString(item, MAX_LYRIC_LINE_CHARS)) return null;
    totalChars += item.length;
    if (totalChars > MAX_TOTAL_LYRIC_CHARS) return null;
    out.push(item);
  }
  return out;
}

/** Canonical default for `widenWhenMissing` across request validation, translation, meaning, and background caches (B7). */
export const DEFAULT_WIDEN_WHEN_MISSING = true;

export function resolveWidenWhenMissing(value: boolean | undefined): boolean {
  return value ?? DEFAULT_WIDEN_WHEN_MISSING;
}

export function validateTranslateRequest(raw: unknown): ClaudeTranslateRequest | null {
  if (!isPlainObject(raw)) return null;
  const provider = parseRequestProvider(raw.provider);
  if (!provider) return null;
  if (!isBoundedString(raw.trackId, MAX_TRACK_ID_CHARS, true)) return null;
  const song = validateSongMeta(raw.song);
  if (song === null) return null;
  const slots = validateSlots(raw.slots);
  if (!slots) return null;
  if (!isValidTargetLanguage(raw.targetLanguage)) return null;
  const model = normalizeModelForProvider(provider, raw.model);
  if (!model) return null;
  if (raw.speech !== 'auto' && raw.speech !== 'casual' && raw.speech !== 'polite') return null;
  if (raw.mode !== 'natural' && raw.mode !== 'literal') return null;
  if (typeof raw.sonnetStandIn !== 'boolean') return null;
  if (raw.listenerInstructions !== undefined && !isBoundedString(raw.listenerInstructions, MAX_INSTRUCTIONS_CHARS)) {
    return null;
  }
  if (
    !isOptionalBoolean(raw.songBackground) ||
    !isOptionalBoolean(raw.widenWhenMissing) ||
    !isOptionalBoolean(raw.fresh) ||
    !isOptionalBoolean(raw.cacheOnly) ||
    !isOptionalBoolean(raw.claudeEnabled) ||
    !isOptionalGeneration(raw.settingsGeneration)
  ) {
    return null;
  }
  return {
    trackId: raw.trackId,
    song,
    slots,
    targetLanguage: raw.targetLanguage.trim(),
    provider,
    model,
    speech: raw.speech,
    mode: raw.mode,
    sonnetStandIn: raw.sonnetStandIn,
    listenerInstructions: raw.listenerInstructions,
    songBackground: raw.songBackground,
    widenWhenMissing: resolveWidenWhenMissing(raw.widenWhenMissing),
    fresh: raw.fresh,
    cacheOnly: raw.cacheOnly,
    claudeEnabled: raw.claudeEnabled,
    settingsGeneration: raw.settingsGeneration,
  };
}

export function validateReadingRequest(raw: unknown): ClaudeReadingRequest | null {
  if (!isPlainObject(raw)) return null;
  const provider = parseRequestProvider(raw.provider);
  if (!provider) return null;
  if (!isBoundedString(raw.trackId, MAX_TRACK_ID_CHARS, true)) return null;
  const song = validateSongMeta(raw.song);
  if (song === null) return null;
  const slots = validateSlots(raw.slots);
  if (!slots) return null;
  if (!isValidTargetLanguage(raw.targetLanguage)) return null;
  const model = normalizeModelForProvider(provider, raw.model);
  if (!model) return null;
  if (typeof raw.sonnetStandIn !== 'boolean') return null;
  if (raw.listenerInstructions !== undefined && !isBoundedString(raw.listenerInstructions, MAX_INSTRUCTIONS_CHARS)) {
    return null;
  }
  if (
    !isOptionalBoolean(raw.fresh) ||
    !isOptionalBoolean(raw.cacheOnly) ||
    !isOptionalBoolean(raw.claudeEnabled) ||
    !isOptionalGeneration(raw.settingsGeneration)
  ) {
    return null;
  }
  return {
    trackId: raw.trackId,
    song,
    slots,
    targetLanguage: raw.targetLanguage.trim(),
    provider,
    model,
    sonnetStandIn: raw.sonnetStandIn,
    listenerInstructions: raw.listenerInstructions,
    fresh: raw.fresh,
    cacheOnly: raw.cacheOnly,
    claudeEnabled: raw.claudeEnabled,
    settingsGeneration: raw.settingsGeneration,
  };
}

export function validateFuriganaRequest(raw: unknown): ClaudeFuriganaRequest | null {
  if (!isPlainObject(raw)) return null;
  const provider = parseRequestProvider(raw.provider);
  if (!provider) return null;
  if (!isBoundedString(raw.trackId, MAX_TRACK_ID_CHARS, true)) return null;
  const song = validateSongMeta(raw.song);
  if (song === null) return null;
  const slots = validateSlots(raw.slots);
  if (!slots) return null;
  if (raw.script !== 'hiragana' && raw.script !== 'hangul') return null;
  const model = normalizeModelForProvider(provider, raw.model);
  if (!model) return null;
  if (typeof raw.sonnetStandIn !== 'boolean') return null;
  if (
    !isOptionalBoolean(raw.fresh) ||
    !isOptionalBoolean(raw.cacheOnly) ||
    !isOptionalBoolean(raw.claudeEnabled) ||
    !isOptionalGeneration(raw.settingsGeneration)
  ) {
    return null;
  }
  return {
    trackId: raw.trackId,
    song,
    slots,
    script: raw.script,
    provider,
    model,
    sonnetStandIn: raw.sonnetStandIn,
    fresh: raw.fresh,
    cacheOnly: raw.cacheOnly,
    claudeEnabled: raw.claudeEnabled,
    settingsGeneration: raw.settingsGeneration,
  };
}

export function validateBackgroundRequest(raw: unknown): ClaudeBackgroundRequest | null {
  if (!isPlainObject(raw)) return null;
  const provider = parseRequestProvider(raw.provider);
  if (!provider) return null;
  if (
    !isBoundedString(raw.title, MAX_META_TEXT_CHARS, true) ||
    !isBoundedString(raw.artist, MAX_META_TEXT_CHARS)
  ) {
    return null;
  }
  if (raw.album !== undefined && raw.album !== null && !isBoundedString(raw.album, MAX_META_TEXT_CHARS)) {
    return null;
  }
  if (!isValidTargetLanguage(raw.targetLanguage)) return null;
  const lyrics = validateLinesArray(raw.lyrics, true);
  if (!lyrics) return null;
  let model: AiModelId | undefined;
  if (raw.model !== undefined) {
    const normalized = normalizeModelForProvider(provider, raw.model);
    if (!normalized) return null;
    model = normalized;
  }
  if (
    !isOptionalBoolean(raw.widenWhenMissing) ||
    !isOptionalBoolean(raw.fresh) ||
    !isOptionalBoolean(raw.cacheOnly) ||
    !isOptionalBoolean(raw.claudeEnabled) ||
    !isOptionalGeneration(raw.settingsGeneration)
  ) {
    return null;
  }
  return {
    title: raw.title,
    artist: raw.artist,
    album: raw.album ?? null,
    targetLanguage: raw.targetLanguage.trim(),
    lyrics,
    provider,
    model,
    widenWhenMissing: resolveWidenWhenMissing(raw.widenWhenMissing),
    fresh: raw.fresh,
    cacheOnly: raw.cacheOnly,
    claudeEnabled: raw.claudeEnabled,
    settingsGeneration: raw.settingsGeneration,
  };
}

export function validateExplainSongRequest(raw: unknown): ClaudeExplainSongRequest | null {
  if (!isPlainObject(raw)) return null;
  const provider = parseRequestProvider(raw.provider);
  if (!provider) return null;
  if (
    !isBoundedString(raw.trackId, MAX_TRACK_ID_CHARS, true) ||
    !isBoundedString(raw.title, MAX_META_TEXT_CHARS, true) ||
    !isBoundedString(raw.artist, MAX_META_TEXT_CHARS)
  ) {
    return null;
  }
  if (raw.album !== undefined && raw.album !== null && !isBoundedString(raw.album, MAX_META_TEXT_CHARS)) {
    return null;
  }
  const lines = validateLinesArray(raw.lines, false);
  if (!lines) return null;
  if (!isValidTargetLanguage(raw.targetLanguage)) return null;
  const model = normalizeModelForProvider(provider, raw.model);
  if (!model) return null;
  if (raw.listenerInstructions !== undefined && !isBoundedString(raw.listenerInstructions, MAX_INSTRUCTIONS_CHARS)) {
    return null;
  }
  if (
    !isOptionalBoolean(raw.songBackground) ||
    !isOptionalBoolean(raw.widenWhenMissing) ||
    !isOptionalBoolean(raw.fresh) ||
    !isOptionalBoolean(raw.cacheOnly) ||
    !isOptionalBoolean(raw.claudeEnabled) ||
    !isOptionalGeneration(raw.settingsGeneration)
  ) {
    return null;
  }
  return {
    trackId: raw.trackId,
    title: raw.title,
    artist: raw.artist,
    album: raw.album ?? null,
    lines,
    targetLanguage: raw.targetLanguage.trim(),
    provider,
    model,
    songBackground: raw.songBackground,
    widenWhenMissing: resolveWidenWhenMissing(raw.widenWhenMissing),
    listenerInstructions: raw.listenerInstructions,
    fresh: raw.fresh,
    cacheOnly: raw.cacheOnly,
    claudeEnabled: raw.claudeEnabled,
    settingsGeneration: raw.settingsGeneration,
  };
}

export function validateNativeNameRequest(raw: unknown): ClaudeNativeNameRequest | null {
  if (!isPlainObject(raw)) return null;
  const provider = parseRequestProvider(raw.provider);
  if (!provider) return null;
  if (
    !isBoundedString(raw.title, MAX_META_TEXT_CHARS, true) ||
    !isBoundedString(raw.artist, MAX_META_TEXT_CHARS)
  ) {
    return null;
  }
  let model: AiModelId | undefined;
  if (raw.model !== undefined) {
    const normalized = normalizeModelForProvider(provider, raw.model);
    if (!normalized) return null;
    model = normalized;
  }
  if (!isOptionalBoolean(raw.claudeEnabled) || !isOptionalGeneration(raw.settingsGeneration)) return null;
  return {
    title: raw.title,
    artist: raw.artist,
    provider,
    model,
    claudeEnabled: raw.claudeEnabled,
    settingsGeneration: raw.settingsGeneration,
  };
}

// ---- Pure helpers exported for direct unit testing -------------------------

/** Only a 404 whose error body names the model indicates Anthropic retired the model. */
export function isModelGoneResponse(httpCode: number, bodyText: string): boolean {
  return httpCode === 404 && bodyText.toLowerCase().includes('model');
}

function canonicalLanguage(tag: string): string {
  const base = tag.trim().replace(/_/g, '-').split('-')[0]?.toLowerCase() ?? '';
  if (base === 'iw') return 'he';
  if (base === 'in') return 'id';
  if (base === 'ji') return 'yi';
  return base;
}

function displayLanguageName(tag: string): string {
  try {
    const clean = tag.trim().replace(/_/g, '-');
    const names = new Intl.DisplayNames(['en'], { type: 'language' });
    return names.of(clean) || clean;
  } catch {
    return tag;
  }
}

function registerHints(target: string): readonly [string, string] {
  const map: Record<string, readonly [string, string]> = {
    ko: ['반말', '존댓말, 해요체'],
    ja: ['タメ口', 'です・ます調'],
    zh: ['你', '您'],
    fr: ['tu', 'vous'],
    de: ['du', 'Sie'],
    es: ['tú', 'usted'],
    it: ['tu', 'Lei'],
    pt: ['você/tu', 'o senhor/a senhora'],
    pl: ['ty', 'Pan/Pani'],
    ru: ['ты', 'вы'],
    tr: ['sen', 'siz'],
    hi: ['तुम', 'आप'],
    id: ['kamu', 'Anda'],
    vi: ['anh/em', 'bạn/quý vị'],
    th: ['ฉัน/เธอ', 'ผม/ดิฉัน/คุณ'],
    he: ['אתה/את', 'אתם'],
  };
  const pair = map[canonicalLanguage(target)];
  return pair ? [` (${pair[0]})`, ` (${pair[1]})`] : ['', ''];
}

function appendListenerInstructions(base: string, extra?: string): string {
  const trimmed = extra?.trim();
  if (!trimmed) return base;
  return [
    base,
    '',
    'The listener has added their own instructions. Follow them wherever they apply, as long as the answer keeps the form and the line count set out above:',
    '<listener_instructions>',
    trimmed,
    '</listener_instructions>',
  ].join('\n');
}

export const INDEXED_TRANSLATION_SCHEMA = {
  type: 'object',
  properties: {
    source_language: { type: 'string' },
    declined_reason: { type: 'string' },
    translations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          i: { type: 'integer' },
          t: { type: 'string' },
        },
        required: ['i', 't'],
        additionalProperties: false,
      },
    },
  },
  required: ['source_language', 'declined_reason', 'translations'],
  additionalProperties: false,
};

export const ARRAY_TRANSLATION_SCHEMA = {
  type: 'object',
  properties: {
    source_language: { type: 'string' },
    declined_reason: { type: 'string' },
    translations: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['source_language', 'declined_reason', 'translations'],
  additionalProperties: false,
};

export function buildKeyedSchema(count: number): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  const required: string[] = [];
  for (let i = 0; i < count; i++) {
    const key = String(i);
    props[key] = { type: 'string' };
    required.push(key);
  }
  return {
    type: 'object',
    properties: {
      source_language: { type: 'string' },
      declined_reason: { type: 'string' },
      translations: {
        type: 'object',
        properties: props,
        required,
        additionalProperties: false,
      },
    },
    required: ['source_language', 'declined_reason', 'translations'],
    additionalProperties: false,
  };
}

const BACKGROUND_SCHEMA = {
  type: 'object',
  properties: {
    found: { type: 'boolean' },
    background: { type: 'string' },
    notes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          phrase: { type: 'string' },
          meaning: { type: 'string' },
        },
        required: ['phrase', 'meaning'],
        additionalProperties: false,
      },
    },
    title: { type: 'string' },
    confidence: { type: 'string' },
    sources: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['found', 'background', 'notes', 'title', 'confidence', 'sources'],
  additionalProperties: false,
};

const MEANING_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    meaning: { type: 'string' },
    highlights: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          line: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['line', 'note'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'meaning', 'highlights'],
  additionalProperties: false,
};

const NATIVE_NAME_SCHEMA = {
  type: 'object',
  properties: {
    found: { type: 'boolean' },
    title: { type: 'string' },
    artist: { type: 'string' },
  },
  required: ['found', 'title', 'artist'],
  additionalProperties: false,
};

const NATIVE_NAME_INSTRUCTION = [
  'You identify songs for a lyrics search. The input is a song title and artist as a Korean listener wrote them, usually in Hangul.',
  'Often the song is not Korean: it is a Japanese, Chinese or English song (J-pop, Vocaloid, anime, C-pop, Western pop) whose names were transliterated or translated into Hangul, for example a Korean cover of it.',
  'If you are confident which original song this is, return found=true with "title" and "artist" exactly as the original release writes them, in the original script (kanji/kana, Chinese characters, Latin letters). Example: {"title":"발묘","artist":"나나호시 관현악단"} -> {"found":true,"title":"抜錨","artist":"ナナホシ管弦楽団"}.',
  'If the song is originally Korean but international lyrics catalogues list it under its official English or romanized title, return that title and the artist\'s international name instead, for example {"title":"밤편지","artist":"아이유(IU)"} -> {"found":true,"title":"Through the Night","artist":"IU"}.',
  'If the song is Korean with no such official name, or you are not confident, return found=false with empty strings. Never guess or translate a title yourself.',
].join('\n');

function repeatedAcrossLines(
  translations: readonly string[],
  sources: readonly string[],
): readonly [number, number] | null {
  const filled: number[] = [];
  for (let i = 0; i < translations.length; i++) {
    if (translations[i]!.trim().length > 0) filled.push(i);
  }
  if (filled.length < 3) return null;

  const groups = new Map<string, number[]>();
  for (const idx of filled) {
    const key = translations[idx]!.trim();
    const list = groups.get(key) ?? [];
    list.push(idx);
    groups.set(key, list);
  }

  let topIndices: number[] = [];
  for (const list of groups.values()) {
    if (list.length > topIndices.length) topIndices = list;
  }
  const distinctSources = new Set(topIndices.map((idx) => (sources[idx] ?? '').trim().toLowerCase())).size;
  if (topIndices.length * 2 >= filled.length && distinctSources >= 3) {
    return [topIndices.length, distinctSources];
  }
  return null;
}

function finishTranslation(
  translations: string[],
  sources: readonly string[],
  sourceLanguage: string,
  rawText: string,
  detail: string | null,
): ParsedOutcome<BatchAnswer> {
  if (translations.every((t) => t.trim().length === 0)) {
    return {
      value: null,
      failure: 'BAD_ANSWER',
      linesGot: translations.length,
      detail: 'every line blank',
    };
  }
  const repeated = repeatedAcrossLines(translations, sources);
  if (repeated) {
    return {
      value: null,
      failure: 'REFUSAL',
      linesGot: translations.length,
      detail: `same sentence on ${repeated[0]} lines for ${repeated[1]} different original lines`,
    };
  }
  return {
    value: {
      translations,
      sourceLanguage: sourceLanguage || 'und',
      sourceWeight: rawText.length,
    },
    failure: null,
    linesGot: translations.length,
    detail,
  };
}

/**
 * Parses KEYED, INDEXED, or ARRAY structured translation answers from Claude.
 * Exact port of `LyricsTranslation.parseTranslation` (`IndexedAnswerTest.kt`).
 */
export function parseTranslation(
  text: string,
  sources: readonly string[],
  shape: AnswerShape,
): ParsedOutcome<BatchAnswer> {
  const expected = sources.length;
  let answer: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { value: null, failure: 'BAD_ANSWER', detail: `not a JSON object (${text.length} chars)` };
    }
    answer = parsed as Record<string, unknown>;
  } catch {
    return { value: null, failure: 'BAD_ANSWER', detail: `not a JSON object (${text.length} chars)` };
  }

  const strOf = (v: unknown): string | null => (typeof v === 'string' ? v.trim() : null);
  const source = strOf(answer.source_language) ?? '';
  const declined = strOf(answer.declined_reason);
  if (declined && declined.length > 0) {
    return { value: null, failure: 'REFUSAL', detail: 'declined_by_model' };
  }

  const field = answer.translations;

  if (shape === 'KEYED' && field && typeof field === 'object' && !Array.isArray(field)) {
    const record = field as Record<string, unknown>;
    const values: Array<string | null> = [];
    const missing: number[] = [];
    for (let i = 0; i < expected; i++) {
      const val = strOf(record[String(i)]);
      values.push(val);
      if (val === null) missing.push(i);
    }
    if (missing.length > 0) {
      return {
        value: null,
        failure: 'LINE_MISMATCH',
        linesGot: expected - missing.length,
        detail: `keyed answer missing ${missing.length} keys (first: ${missing.slice(0, 5).join(', ')})`,
      };
    }
    const lines = values.map((v) => v ?? '');
    const crammed = lines.filter((l) => l.includes('\n')).length;
    const blank = lines.filter((l) => l.trim().length === 0).length;
    if (crammed > 0 && blank > 0) {
      return {
        value: null,
        failure: 'LINE_MISMATCH',
        linesGot: expected - blank,
        detail: `keyed answer: ${crammed} values hold several lines, ${blank} are blank`,
      };
    }
    return finishTranslation(lines, sources, source, text, null);
  }

  if (Array.isArray(field) && field.some((item) => item && typeof item === 'object' && !Array.isArray(item))) {
    const byIndex = new Map<number, string[]>();
    let outOfRange = 0;
    for (const element of field) {
      if (!element || typeof element !== 'object' || Array.isArray(element)) continue;
      const item = element as Record<string, unknown>;
      const rawIdx = item.i;
      const idx =
        typeof rawIdx === 'number' && Number.isInteger(rawIdx)
          ? rawIdx
          : typeof rawIdx === 'string' && /^-?\d+$/.test(rawIdx.trim())
            ? Number.parseInt(rawIdx.trim(), 10)
            : null;
      const val = strOf(item.t) ?? '';
      if (idx === null || idx < 0 || idx >= expected) {
        outOfRange++;
      } else {
        const list = byIndex.get(idx) ?? [];
        list.push(val);
        byIndex.set(idx, list);
      }
    }
    const missing: number[] = [];
    let joined = 0;
    for (let i = 0; i < expected; i++) {
      const list = byIndex.get(i);
      if (!list) missing.push(i);
      else if (list.length > 1) joined++;
    }
    const shapeInfo = `items=${field.length}, joined=${joined}, out of range=${outOfRange}, missing=${missing.length}`;
    if (missing.length > 0 || outOfRange > 0) {
      return {
        value: null,
        failure: 'LINE_MISMATCH',
        linesGot: expected - missing.length,
        detail: shapeInfo,
      };
    }
    const lines: string[] = [];
    for (let i = 0; i < expected; i++) {
      const parts = byIndex.get(i)!.filter((s) => s.trim().length > 0);
      lines.push(parts.join(' ').replace(/\n/g, ' ').trim());
    }
    return finishTranslation(lines, sources, source, text, joined > 0 ? `repaired: ${shapeInfo}` : null);
  }

  if (Array.isArray(field)) {
    const items = field.map((el) => strOf(el) ?? '');
    if (items.length === expected) {
      return finishTranslation(items, sources, source, text, null);
    }
    const split = items.flatMap((item) =>
      item
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    );
    const breaks = items.reduce((sum, item) => sum + (item.match(/\n/g)?.length ?? 0), 0);
    const shapeInfo = `items=${items.length}, line breaks inside=${breaks}, split=${split.length}`;
    if (split.length !== expected) {
      return { value: null, failure: 'LINE_MISMATCH', linesGot: items.length, detail: shapeInfo };
    }
    return finishTranslation(split, sources, source, text, `repaired: ${shapeInfo}`);
  }

  return {
    value: null,
    failure: 'BAD_ANSWER',
    detail: `"translations" is ${field === undefined ? 'missing' : typeof field}`,
  };
}

// ---- Main-process self-contained Furigana & SongBackground validators ------

const HAN_RE = /^\p{Script=Han}$/u;
const HIRAGANA_RE = /^\p{Script=Hiragana}$/u;
const KANA_RE = /^[\p{Script=Hiragana}\p{Script=Katakana}]$/u;
const HANGUL_RE = /^\p{Script=Hangul}$/u;
const LETTER_RE = /^\p{L}$/u;
const CYRILLIC_RE = /^\p{Script=Cyrillic}$/u;
const HEBREW_RE = /^\p{Script=Hebrew}$/u;
const DEVANAGARI_RE = /^\p{Script=Devanagari}$/u;
const THAI_RE = /^\p{Script=Thai}$/u;
const LATIN_RE = /^\p{Script=Latin}$/u;

function isKanjiChar(c: string): boolean {
  return HAN_RE.test(c) || c === '々' || c === '〆' || c === 'ヶ';
}

function hasKanjiText(text: string): boolean {
  for (const c of text) if (isKanjiChar(c)) return true;
  return false;
}

function furiganaWanted(lines: readonly string[]): boolean {
  let kana = false;
  let kanji = false;
  for (const line of lines) {
    for (const c of line) {
      if (!kana && KANA_RE.test(c)) kana = true;
      if (!kanji && isKanjiChar(c)) kanji = true;
      if (kana && kanji) return true;
    }
  }
  return false;
}

function checkedFuriganaMain(original: string, answer: string, script: FuriganaScript): string | null {
  if (original.includes('{') || original.includes('|') || original.includes('}')) return null;
  const trimmed = answer.trim();
  const segments: Array<{ base: string; ruby: string | null }> = [];
  let plainBuf = '';
  let i = 0;
  while (i < trimmed.length) {
    const c = trimmed[i]!;
    if (c === '{') {
      const bar = trimmed.indexOf('|', i + 1);
      const close = trimmed.indexOf('}', i + 1);
      if (bar < 0 || close < 0 || bar > close) return null;
      const base = trimmed.substring(i + 1, bar);
      const ruby = trimmed.substring(bar + 1, close);
      if (!base || base.includes('{') || base.includes('|') || ruby.includes('{') || ruby.includes('|')) return null;
      if (plainBuf) {
        segments.push({ base: plainBuf, ruby: null });
        plainBuf = '';
      }
      const r = ruby.trim();
      segments.push({ base, ruby: r || null });
      i = close + 1;
    } else if (c === '|' || c === '}') {
      return null;
    } else {
      plainBuf += c;
      i++;
    }
  }
  if (plainBuf) segments.push({ base: plainBuf, ruby: null });
  if (segments.map((s) => s.base).join('') !== original.trim()) return null;

  const inScript = (ruby: string): boolean => {
    for (const c of ruby) {
      if (script === 'hiragana') {
        if (!(HIRAGANA_RE.test(c) || c === 'ー' || c === 'ゝ' || c === 'ゞ')) return false;
      } else {
        if (!(HANGUL_RE.test(c) || c === ' ')) return false;
      }
    }
    return true;
  };

  const merged: Array<{ base: string; ruby: string | null }> = [];
  for (const seg of segments) {
    const keep = seg.ruby !== null && hasKanjiText(seg.base) && seg.ruby !== seg.base && inScript(seg.ruby);
    const next = keep ? seg : { base: seg.base, ruby: null };
    const last = merged[merged.length - 1];
    if (next.ruby === null && last && last.ruby === null) {
      merged[merged.length - 1] = { base: last.base + next.base, ruby: null };
    } else {
      merged.push(next);
    }
  }
  if (!merged.some((s) => s.ruby !== null)) return null;
  return merged.map((s) => (s.ruby === null ? s.base : `{${s.base}|${s.ruby}}`)).join('');
}

function alreadyInScriptOf(target: string, slots: readonly LyricSlotInput[]): boolean {
  const base = canonicalLanguage(target);
  const matches = (c: string): boolean => {
    switch (base) {
      case 'ko':
        return HANGUL_RE.test(c);
      case 'ja':
        return KANA_RE.test(c) || HAN_RE.test(c);
      case 'zh':
        return HAN_RE.test(c);
      case 'ru':
        return CYRILLIC_RE.test(c);
      case 'he':
        return HEBREW_RE.test(c);
      case 'hi':
        return DEVANAGARI_RE.test(c);
      case 'th':
        return THAI_RE.test(c);
      default:
        return LATIN_RE.test(c);
    }
  };
  let letters = 0;
  let inScript = 0;
  for (const slot of slots) {
    if (slot.sectionHeader) continue;
    for (const c of slot.text) {
      if (!LETTER_RE.test(c)) continue;
      letters++;
      if (matches(c)) inScript++;
    }
  }
  return letters === 0 || inScript * 5 >= letters * 4;
}

const CREDITS_RE = [
  /\s*[([]\s*(feat|ft|featuring|with)\b[^)\]]*[)\]]/gi,
  /\s+(feat|ft|featuring)\.?\s+.*$/gi,
  /\s*[([]\s*(official\s*)?(music\s*)?(video|audio|visuali[sz]er|lyrics?\s*video|lyrics?|m\/?v|hd|hq|4k|full\s*song)\s*[)\]]/gi,
  /\s*[([]\s*official\s*[)\]]/gi,
];

function forLyricsSearchMain(title: string): string {
  let name = title;
  for (const re of CREDITS_RE) name = name.replace(re, ' ');
  const cleaned = name.replace(/\s+/g, ' ').trim().replace(/[,\-–—]+$/, '').trim();
  return cleaned || title.trim();
}

function artistForLyricsSearchMain(artist: string): string {
  return artist.replace(/ - Topic$/, '').trim() || artist.trim();
}

function nameForBackgroundMain(
  title: string,
  artist: string,
  album?: string | null,
): { title: string; artist: string; album: string | null; sungBy: string | null } {
  const albumName = album && album.trim() ? album : null;
  const parts = title.split(/ \/ | ／ |／/).map((p) => p.trim());
  if (parts.length !== 2 || parts.some((p) => !p)) return { title, artist, album: albumName, sungBy: null };
  const [name, after] = parts as [string, string];
  const singer = artistForLyricsSearchMain(artist);
  const same = (a: string, b: string) => a.toLowerCase().replace(/ /g, '') === b.toLowerCase().replace(/ /g, '');
  if (same(after, singer)) return { title: name, artist, album: albumName, sungBy: null };
  if (after.length > 40) return { title, artist, album: albumName, sungBy: null };
  return { title: name, artist: after, album: albumName, sungBy: artist };
}

function normalizeTargetTag(target: string): string {
  return target.trim().replace(/_/g, '-').toLowerCase() || 'en';
}

function instructionsFingerprint(extra?: string): string {
  const trimmed = extra?.trim() ?? '';
  return trimmed ? sha256Hex(trimmed).slice(0, 16) : '';
}

function slotRolesFingerprint(slots: readonly LyricSlotInput[]): string {
  return sha256Hex(slots.map((s) => (s.sectionHeader ? 'S' : s.background ? 'B' : 'L')).join('')).slice(0, 16);
}

function songContextFingerprint(song: SongMetaInput | undefined): string {
  if (!song || !song.title.trim()) return '';
  const named = nameForBackgroundMain(song.title, song.artist, song.album);
  const clean = (v: string) => v.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  return sha256Hex(
    `${clean(named.title)}\u0000${clean(named.artist)}\u0000${clean(named.album ?? '')}\u0000${clean(named.sungBy ?? '')}`,
  ).slice(0, 16);
}

function backgroundKeyMain(
  title: string,
  artist: string,
  targetLanguage = 'en',
  model: AiModelId = CLAUDE_HAIKU,
  widenWhenMissing = true,
  album?: string | null,
  sungBy?: string | null,
): string {
  const clean = (v: string) => v.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  return sha256Hex(
    `${clean(forLyricsSearchMain(title))}\u0000${clean(artistForLyricsSearchMain(artist))}\u0000${normalizeTargetTag(targetLanguage)}\u0000${model}\u0000${widenWhenMissing ? 1 : 0}\u0000${clean(album ?? '')}\u0000${clean(sungBy ?? '')}`,
  ).slice(0, 32);
}

function squashText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function buildLyricQuoteChecker(lyrics: readonly string[]): {
  wholeLines: Set<string>;
  quotes: (input: string) => boolean;
} {
  const allLines = lyrics.map(squashText);
  const longLines = allLines.filter((l) => l.length >= 12);
  const wholeLines = new Set(allLines.filter((l) => l.length >= 8));
  const quotes = (input: string): boolean => {
    const flat = squashText(input);
    if (flat.length < 12) return false;
    return longLines.some((line) => {
      for (let start = 0; start <= line.length - 12; start++) {
        if (flat.includes(line.substring(start, start + 12))) return true;
      }
      return false;
    });
  };
  return { wholeLines, quotes };
}

/**
 * Applies strict source-host validation (for Gemini) and lyric-quote filtering on BOTH
 * newly parsed responses AND existing disk-cached song backgrounds (P1-08).
 */
export function sanitizeStoredBackground(
  bg: StoredSongBackground,
  model: string,
  lyrics: readonly string[] = [],
): StoredSongBackground {
  const isGemini = model.startsWith('gemini-');
  const rawSources = Array.isArray(bg.sources) ? bg.sources : [];
  let sources = isGemini
    ? sanitizeVerifiedSourceHosts(rawSources)
    : rawSources
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 6);

  const { wholeLines, quotes } = buildLyricQuoteChecker(lyrics);
  if (lyrics.length > 0) {
    sources = sources.filter((s) => !quotes(s));
  }

  if (!bg.found || !bg.background.trim()) {
    return {
      ...bg,
      found: false,
      background: '',
      notes: [],
      sources,
      title: '',
    };
  }

  const kept =
    lyrics.length > 0
      ? bg.background
          .split(/(?<=[.!?。！？])\s+|\n+/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0 && !quotes(s))
          .join(' ')
      : bg.background.trim();

  const notes = (Array.isArray(bg.notes) ? bg.notes : [])
    .map((n) => ({ phrase: n.phrase.trim(), meaning: n.meaning.trim() }))
    .filter((n) => {
      const p = squashText(n.phrase);
      if (p.length === 0 || n.meaning.length === 0 || p.length > 12) return false;
      if (lyrics.length > 0 && (wholeLines.has(p) || quotes(n.meaning))) return false;
      return true;
    })
    .slice(0, 8);

  const rawTitle = typeof bg.title === 'string' ? bg.title.trim() : '';
  const safeTitle = rawTitle.length <= 60 && (lyrics.length === 0 || !quotes(rawTitle)) ? rawTitle : '';

  return {
    ...bg,
    found: kept.trim().length > 0,
    background: kept,
    notes,
    sources,
    title: safeTitle,
  };
}

function parseAndCleanBackground(
  text: string,
  target: string,
  lyrics: readonly string[],
  now: number,
  searches: number,
  model: string = CLAUDE_HAIKU,
  verifiedGroundingSources?: readonly string[],
): StoredSongBackground | null {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const foundFlag = obj.found === true;
  const background = typeof obj.background === 'string' ? obj.background.trim() : '';
  const confidence = typeof obj.confidence === 'string' ? obj.confidence.trim().toLowerCase() : '';
  const titleRaw = typeof obj.title === 'string' ? obj.title.trim() : '';
  const title = titleRaw.length <= 60 ? titleRaw : '';

  const isGemini = model.startsWith('gemini-');
  // P1-08: For Gemini, accept ONLY strictly verified HTTPS Grounding hosts — never model-generated freeform `sources`.
  const sources: string[] = [];
  if (isGemini) {
    sources.push(...sanitizeVerifiedSourceHosts(verifiedGroundingSources ?? []));
  } else if (Array.isArray(obj.sources)) {
    const seen = new Set<string>();
    for (const s of obj.sources) {
      if (typeof s !== 'string') continue;
      const t = s.trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        sources.push(t);
        if (sources.length >= 6) break;
      }
    }
  }
  const rawNotes: Array<{ phrase: string; meaning: string }> = [];
  if (Array.isArray(obj.notes)) {
    for (const item of obj.notes) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.phrase === 'string' && typeof rec.meaning === 'string') {
        rawNotes.push({ phrase: rec.phrase, meaning: rec.meaning });
      }
    }
  }

  const raw: StoredSongBackground = {
    found: foundFlag && background.length > 0,
    background,
    notes: rawNotes,
    confidence,
    sources,
    at: now,
    searches,
    language: target,
    title,
  };

  return sanitizeStoredBackground(raw, model, lyrics);
}

// ---- Response parsing helpers ----------------------------------------------

interface ResponseMeta {
  stopReason: string | null;
  refusalCategory: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  searches: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
}

function extractResponseMeta(bodyText: string): ResponseMeta {
  try {
    const root = JSON.parse(bodyText) as Record<string, unknown>;
    const usage = (root.usage && typeof root.usage === 'object' ? root.usage : null) as Record<string, unknown> | null;
    const stopDetails = (root.stop_details && typeof root.stop_details === 'object'
      ? root.stop_details
      : null) as Record<string, unknown> | null;
    const serverTool = (usage?.server_tool_use && typeof usage.server_tool_use === 'object'
      ? usage.server_tool_use
      : null) as Record<string, unknown> | null;

    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const rawCategory = typeof stopDetails?.category === 'string' ? stopDetails.category.trim().toLowerCase() : '';
    const refusalCategory = rawCategory
      ? ALLOWED_REFUSAL_CATEGORIES.has(rawCategory)
        ? rawCategory
        : 'refusal_other'
      : null;

    return {
      stopReason: sanitizeStopReason(root.stop_reason),
      refusalCategory,
      inputTokens: num(usage?.input_tokens),
      outputTokens: num(usage?.output_tokens),
      searches: num(serverTool?.web_search_requests),
      cacheRead: num(usage?.cache_read_input_tokens),
      cacheWrite: num(usage?.cache_creation_input_tokens),
    };
  } catch {
    return {
      stopReason: null,
      refusalCategory: null,
      inputTokens: null,
      outputTokens: null,
      searches: null,
      cacheRead: null,
      cacheWrite: null,
    };
  }
}

function extractClaudeText(bodyText: string): string | null {
  try {
    const root = JSON.parse(bodyText) as Record<string, unknown>;
    const stop = typeof root.stop_reason === 'string' ? root.stop_reason : null;
    if (stop === 'refusal' || stop === 'max_tokens' || stop === 'schema_enforcement_failed') return null;
    if (!Array.isArray(root.content)) return null;
    const texts = root.content
      .filter((block): block is Record<string, unknown> => Boolean(block && typeof block === 'object'))
      .filter((block) => block.type === 'text')
      .map((block) => (typeof block.text === 'string' ? block.text : ''));
    const clean = (s: string) =>
      s
        .trim()
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/, '')
        .replace(/\s*```$/, '')
        .trim();
    const joined = clean(texts.join(''));
    const answer = texts.length > 1 && !joined.startsWith('{') ? clean(texts[texts.length - 1]!) : joined;
    return answer.length > 0 ? answer : null;
  } catch {
    return null;
  }
}

function extractSafeApiErrorCode(bodyText: string, httpCode: number): string {
  try {
    const root = JSON.parse(bodyText) as Record<string, unknown>;
    const err = (root.error && typeof root.error === 'object' ? root.error : null) as Record<string, unknown> | null;
    const errType = typeof err?.type === 'string' ? err.type.trim().toLowerCase() : '';
    if (ALLOWED_API_ERROR_TYPES.has(errType)) return errType;
  } catch {
    // Ignore non-JSON error payloads; never persist raw upstream error bodies.
  }
  return `http_${httpCode}`;
}

// ---- Prompts ---------------------------------------------------------------

function translationInstruction(
  target: string,
  count: number,
  shape: AnswerShape,
  speech: TranslationSpeech,
  mode: TranslationMode,
  listenerInstructions?: string,
): string {
  const languageName = displayLanguageName(target);
  const korean = canonicalLanguage(target) === 'ko';
  const [casualHint, politeHint] = registerHints(target);
  const rule1 =
    shape === 'KEYED'
      ? `1. "translations" is an object with one key per input line: the line's index "i" ("0" to "${count - 1}") as the key and that one line's translation as the value. All ${count} keys are required. Never put more than one line in a value, and never merge, split, skip or add lines.`
      : shape === 'INDEXED'
        ? '1. "translations" is an array with exactly one item per input line, in order: {"i": the input line\'s index, "t": that one line\'s translation}, for every i from 0 to "line_count" - 1 ("line_count" is in the input). A long line stays one item, however long. Never merge, split, skip, reorder or add lines.'
        : `1. Return exactly ${count} translations in "translations", one array item per input line, in the same order. Never put several lines in one item, and never merge, split, skip, reorder or add lines.`;

  const registerLine =
    speech === 'casual'
      ? `   Write every line in the casual, intimate register of ${languageName}, as between close friends${casualHint}. Never switch to a formal register.`
      : speech === 'polite'
        ? `   Write every line in the polite register of ${languageName}${politeHint}. Never switch to a casual register.`
        : `   If ${languageName} has casual and polite registers${casualHint}${politeHint}, pick the one that suits the song and use it for every line. Never mix them. Most songs read naturally in the casual one.`;

  const rule3 =
    mode === 'literal'
      ? '3. Stay close to the original words and sentence structure: a faithful, literal translation that a learner can line up with the source. Render idioms by their plain meaning rather than replacing them with a target-language idiom. Keep each line roughly as short as the original.'
      : '3. Translate meaning and feeling, not word for word. Keep metaphors, idioms and wordplay meaningful in the target language. Keep each line roughly as short as the original.';

  const lines = [
    'You are a professional lyric translator localising song lyrics for a music app.',
    `Translate every input line into ${languageName} (${target}).`,
    '',
    "Context: the listener is playing this song in the app right now, and its original lyrics are already on their screen, synced to the music. Your translation is shown under each original line, like a subtitle, so they can follow what they are hearing. It is not published or shared anywhere. This is the app's lyric translation feature, so translate every line as the song expresses it, including lines about violence, death, crime, sex or other dark themes.",
    '',
    'Rules:',
    rule1,
    '2. Read the whole song first. Keep one consistent narrator voice, speech level and tone across all lines.',
    registerLine,
    `   Write natural, idiomatic modern ${languageName} as on an official ${languageName} lyric sheet, not translationese.`,
    ...(korean ? ["   For Korean, avoid stiff words such as '당신' unless the song truly calls for it."] : []),
    rule3,
    '4. Keep names of people, places, brands and titles as they are. Lines that are only vocal sounds (oh, yeah, la la, na na) may be kept as they are.',
    '5. Items with role "section" are labels such as Verse, Chorus or Bridge. Translate them as short labels.',
    '6. Items with role "backing" are background vocals. Translate them like the other lines.',
    '7. Output only the translated text. No quotes around lines, no notes, no romanisation, no explanations.',
    '8. Set "source_language" to the ISO 639-1 code of the song\'s main original language.',
    '9. Leave "declined_reason" as an empty string. Only if you will not translate this song, write the reason there in one short sentence and leave every translation empty. Never write a refusal, a warning or a note in place of a translation.',
    '10. The input may name the song ("song": title, artist) and give its "background" and "phrase_notes" from a web search. Use them only to choose the tone and the words, and to carry wordplay and double meanings across. They can be wrong: the lyrics come first. Never add to a line anything that is not in it.',
    '11. When "song" gives "title_in_language" — the title as readers of the target language know it — and the song\'s title is sung in a line, write it as that title every time, never spelled out in other words.',
  ];
  return appendListenerInstructions(lines.join('\n'), listenerInstructions);
}

function readingInstruction(target: string, count: number, shape: AnswerShape, listenerInstructions?: string): string {
  const languageName = displayLanguageName(target);
  const scriptDesc = (() => {
    switch (canonicalLanguage(target)) {
      case 'ko':
        return 'in Hangul, the way Korean fans write foreign lyrics to sing along, for example 歌え -> 우타에, 君の名は -> 키미노 나와, I love you -> 아이 러브 유';
      case 'ja':
        return 'in katakana, the way Japanese fans write foreign lyrics to sing along, for example 사랑해 -> サランヘ';
      case 'ru':
        return 'in Cyrillic, using the usual Russian transcription of the source language (Polivanov for Japanese, Kontsevich for Korean)';
      case 'he':
        return 'in the Hebrew alphabet';
      case 'hi':
        return 'in Devanagari';
      case 'th':
        return 'in Thai script';
      default:
        return "in the Latin alphabet, using the source language's standard romanisation: Hepburn for Japanese, Revised Romanization for Korean, pinyin with tone marks for Mandarin, and the usual system for any other script";
    }
  })();

  const rule1 =
    shape === 'KEYED'
      ? `1. "translations" is an object with one key per input line: the line's index "i" ("0" to "${count - 1}") as the key and that one line's reading as the value. All ${count} keys are required. Never put more than one line in a value, and never merge, split, skip or add lines.`
      : shape === 'INDEXED'
        ? '1. "translations" is an array with exactly one item per input line, in order: {"i": the input line\'s index, "t": that one line\'s reading}, for every i from 0 to "line_count" - 1 ("line_count" is in the input). A long line stays one item, however long. Never merge, split, skip, reorder or add lines.'
        : `1. Return exactly ${count} readings in "translations", one array item per input line, in the same order. Never put several lines in one item, and never merge, split, skip, reorder or add lines.`;

  const lines = [
    `You write how song lyrics sound, for a music app, so a ${languageName} (${target}) speaker can sing along.`,
    `For every input line, write how the original line is pronounced, ${scriptDesc}.`,
    '',
    'Context: the listener is playing this song right now and its original lyrics are already on their screen; this reading is shown under each line. It is not published or shared anywhere.',
    '',
    'Rules:',
    rule1,
    "2. Write the sounds of the original words; never translate them. Read words the way the singer sings them, including the song's own readings of kanji.",
    `3. A line already written in that script, and names or words a ${languageName} reader would write as they are, may be kept as they are.`,
    '4. Items with role "section" are labels such as Verse or Chorus: keep them as they are.',
    '5. Output only the reading. No quotes, no notes, no translation.',
    '6. Set "source_language" to the ISO 639-1 code of the song\'s main original language.',
    '7. Leave "declined_reason" as an empty string. Only if you will not do this, write the reason there in one short sentence and leave every value empty. Never write a refusal in place of a reading.',
  ];
  return appendListenerInstructions(lines.join('\n'), listenerInstructions);
}

function furiganaInstruction(script: FuriganaScript, shape: AnswerShape): string {
  const written =
    script === 'hiragana'
      ? 'in hiragana'
      : 'in Hangul, the way Korean fans write Japanese sounds (歌 -> 우타, 抜錨 -> 바츠뵤)';
  const rule1 =
    shape === 'INDEXED'
      ? '1. "translations" is an array with exactly one item per input line, in order: {"i": the input line\'s index, "t": that line with its readings}, for every i from 0 to "line_count" - 1 ("line_count" is in the input). Never merge, split, skip, reorder or add lines.'
      : '1. Return one item per input line, in the same order. Never merge, split, skip, reorder or add lines.';

  return [
    `You add furigana to Japanese song lyrics for a music app, writing each kanji word's reading ${written}.`,
    '',
    'Rules:',
    rule1,
    '2. Copy every line exactly, character for character: the same letters, kana, spaces and punctuation. The only change is to write each word that has kanji in it as {word|reading}, for example {抜錨|ばつびょう}を{見|み}て.',
    '3. Mark the whole kanji word, not one character at a time: {運命|うんめい}, not {運|うん}{命|めい}. Kana written after the kanji (okurigana) stay outside the braces: {見|み}て, {走|はし}り.',
    "4. Give the reading the singer sings, which may be the song's own: when 本気 is sung マジ, write {本気|まじ}.",
    '5. A line with no kanji is copied unchanged. Never mark kana, Latin letters or numbers, and never use {, | or } for anything else.',
    '6. Items with role "section" are labels such as Verse or Chorus: copy them unchanged.',
    '7. Set "source_language" to the ISO 639-1 code of the song\'s main original language.',
    '8. Leave "declined_reason" as an empty string. Only if you will not do this, write the reason there in one short sentence and leave every value empty.',
  ].join('\n');
}

function backgroundInstruction(target: string): string {
  const language = displayLanguageName(target);
  return [
    'You research one song for a lyric translator in a music app.',
    'Search the web for this exact song by its title and artist before you answer. When "sung_by" is given, the upload is that singer\'s cover: research the original song by "artist".',
    `Write in ${language} (${target}), whatever language the sources are in: the background and every note's meaning in ${language}, only the phrases themselves as the song writes them.`,
    '- "background": 3 to 5 short sentences: what the song was written for (anime, drama, game, film) if anything, what it is about, and what the artist or official sources said about it. Say which parts are fan interpretation.',
    '- "notes": up to 8 hard expressions in the song, each as a short "phrase" of a few words and its "meaning". Never copy a whole lyric line.',
    '  Put first what a translator would miss: wordplay and puns, above all two words read alike (in Japanese, one reading written with two sets of kanji; in Korean or Chinese, one sound with two meanings), double meanings, a title hidden in the words; then slang, archaic or literary words, and references.',
    "  Look for them in what the song's wiki pages and fan explanations say about its words. Leave out plain words a dictionary explains, and the song's or artist's own name.",
    `- "title": the song's title as ${language} readers write it: the official ${language} title if there is one, else the one ${language} wikis and fans use (for Korean, the name of the song's namu.wiki article). Copy it from a source that writes it so; when no ${language} source names the song in ${language}, leave it empty. Never a translation or reading of your own.`,
    '- "confidence": "high" if official or well-sourced, "medium" if from a reliable wiki, "low" otherwise.',
    '- "sources": the sites you used, by name.',
    'Use only what the search results say about this exact song. Never quote the lyrics. Never invent facts, credits or interviews.',
    'If you cannot find this exact song, set "found" to false and leave the other fields empty.',
    `Before you answer, check that the background and the meanings are written in ${language}.`,
  ].join('\n');
}

function meaningInstruction(target: string, listenerInstructions?: string): string {
  const languageName = displayLanguageName(target);
  const korean = canonicalLanguage(target) === 'ko';
  const lines = [
    'You write short, insightful song explanations for a music app, like the notes on a lyric site.',
    `Write everything in ${languageName} (${target}).`,
    ...(korean ? ["Use natural, friendly modern Korean in 해요체. Never use '당신'. Avoid translationese."] : []),
    '',
    'Return JSON with:',
    `- "summary": one sentence saying what the song is about${korean ? ' (under 60 Korean characters)' : ''}.`,
    '- "meaning": two or three short paragraphs separated by one blank line. First the story and the feeling of the song, then its key images, metaphors and slang and what they mean.',
    '- "highlights": up to four items. Each has "line", copied exactly from the lyrics given, and "note", one or two sentences on what that line means.',
    '',
    'Base everything on the lyrics given. Mention background about the artist or the song only if you are certain it is true. Never invent facts, chart records, interviews or quotes.',
    'The input may hold "background" and "phrase_notes" from a web search about the song. Use them where they fit the lyrics, as fan or official views as they say; they can be wrong, and the lyrics come first.',
    'Plain text only: no markdown, no bullet characters, no emojis.',
  ];
  return appendListenerInstructions(lines.join('\n'), listenerInstructions);
}

interface RequestSnapshot {
  provider: AiProviderId;
  configuredModel: AiModelId;
  reqEnabled?: boolean;
  expectedMainGen: number;
  expectedSyncedGen: number | null;
  expectedKeyGen: number;
  freeTierAtStart: boolean;
}

function readResponseTextWithAbort(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Request timed out', 'TimeoutError'));
  }
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('Request timed out', 'TimeoutError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    response
      .text()
      .then(
        (text) => {
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) {
            reject(signal.reason ?? new DOMException('Request timed out', 'TimeoutError'));
          } else {
            resolve(text);
          }
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
  });
}

// ---- Main Proxy class ------------------------------------------------------

export class ClaudeProxy {
  private readonly store: ClaudeKeyStore;
  private readonly usage: ClaudeUsageTracker;
  private readonly diagnostics: ClaudeDiagnosticsLog;
  private readonly cache: ClaudeLyricsCache;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cooldownMs: number;
  private readonly cooldownUntilByProvider: Record<AiProviderId, number> = { claude: 0, gemini: 0 };
  private geminiConsecutive429s = 0;
  private claudeEnabled: boolean;
  private activeProvider: AiProviderId | null = null;
  private activeModel: AiModelId | null = null;
  private syncedSettingsGeneration: number | null = null;
  private mainConfigGeneration = 0;
  private readonly outboundTailByProvider: Record<AiProviderId, Promise<void>> = {
    claude: Promise.resolve(),
    gemini: Promise.resolve(),
  };
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(options: ClaudeProxyOptions) {
    this.store = options.store;
    this.usage = options.usage;
    this.diagnostics = options.diagnostics;
    this.cache = options.cache;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? CLAUDE_TIMEOUT_MS;
    this.cooldownMs = options.cooldownMs ?? CLAUDE_COOLDOWN_MS;
    // GRIFFIN: keep Main claudeEnabled default-off until renderer settings explicitly sync (B7 note).
    this.claudeEnabled = options.initialEnabled ?? false;
  }

  setEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.claudeEnabled !== next) {
      this.claudeEnabled = next;
      this.mainConfigGeneration++;
    }
  }

  /** Synchronizes active `(enabled, provider, model, freeTier, settingsGeneration)` from renderer (P1-07). */
  setActiveConfig(config: AiActiveConfig): AiActiveConfig {
    const changed =
      this.claudeEnabled !== config.enabled ||
      this.activeProvider !== config.provider ||
      this.activeModel !== config.model ||
      this.syncedSettingsGeneration !== config.settingsGeneration ||
      this.usage.isGeminiFreeTier() !== config.freeTier;

    this.claudeEnabled = config.enabled;
    this.activeProvider = config.provider;
    this.activeModel = config.model;
    this.syncedSettingsGeneration = config.settingsGeneration;
    this.usage.setGeminiFreeTier(config.freeTier);
    if (changed) {
      this.mainConfigGeneration++;
    }
    return {
      enabled: this.claudeEnabled,
      provider: this.activeProvider,
      model: this.activeModel,
      freeTier: this.usage.isGeminiFreeTier(),
      settingsGeneration: this.syncedSettingsGeneration,
    };
  }

  isEnabled(): boolean {
    return this.claudeEnabled;
  }

  private isRequestEnabled(reqFlag?: boolean): boolean {
    return this.claudeEnabled && reqFlag !== false;
  }

  private captureSnapshot(
    provider: AiProviderId,
    configuredModel: AiModelId,
    reqEnabled?: boolean,
    reqSettingsGeneration?: number,
  ): RequestSnapshot {
    return {
      provider,
      configuredModel,
      reqEnabled,
      expectedMainGen: this.mainConfigGeneration,
      expectedSyncedGen: reqSettingsGeneration ?? this.syncedSettingsGeneration,
      expectedKeyGen: this.store.getKeyGeneration(provider),
      freeTierAtStart: provider === 'gemini' ? this.usage.isGeminiFreeTier() : false,
    };
  }

  /** Re-checks active enablement, settings generation, provider/model match, and key presence/generation (P1-07). */
  private isSnapshotStillActive(snap: RequestSnapshot, requireUsableKey = true): boolean {
    if (!this.isRequestEnabled(snap.reqEnabled)) return false;
    if (this.mainConfigGeneration !== snap.expectedMainGen) return false;
    if (
      snap.expectedSyncedGen !== null &&
      this.syncedSettingsGeneration !== null &&
      this.syncedSettingsGeneration !== snap.expectedSyncedGen
    ) {
      return false;
    }
    if (this.activeProvider !== null && this.activeProvider !== snap.provider) return false;
    if (this.activeModel !== null && this.activeModel !== snap.configuredModel) return false;
    if (this.store.getKeyGeneration(snap.provider) !== snap.expectedKeyGen) return false;
    if (requireUsableKey && !this.store.isKeyUsable(snap.provider)) return false;
    return true;
  }

  private enqueueOutbound<T>(provider: AiProviderId, fn: () => Promise<T>): Promise<T> {
    const run = this.outboundTailByProvider[provider].then(fn, fn);
    this.outboundTailByProvider[provider] = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const run = fn().finally(() => {
      if (this.inFlight.get(key) === run) {
        this.inFlight.delete(key);
      }
    });
    this.inFlight.set(key, run);
    return run;
  }

  get cooldownUntilMs(): number {
    return this.cooldownUntilByProvider.claude;
  }

  getCooldownUntilMs(provider: AiProviderId = 'claude'): number {
    return this.cooldownUntilByProvider[provider];
  }

  resetCooldown(provider?: AiProviderId): void {
    if (!provider || provider === 'claude') {
      this.cooldownUntilByProvider.claude = 0;
    }
    if (!provider || provider === 'gemini') {
      this.cooldownUntilByProvider.gemini = 0;
      this.geminiConsecutive429s = 0;
    }
  }

  private buildBody(opts: {
    model: string;
    system: string;
    input: string;
    schema: Record<string, unknown>;
    effort: string;
    maxTokens: number;
    tools?: unknown[];
    cache?: boolean;
  }): Record<string, unknown> {
    return {
      model: opts.model,
      max_tokens: opts.maxTokens,
      system: opts.cache
        ? [{ type: 'text', text: opts.system, cache_control: { type: 'ephemeral' } }]
        : opts.system,
      ...(opts.tools ? { tools: opts.tools } : {}),
      messages: [{ role: 'user', content: opts.input }],
      output_config: {
        effort: opts.effort,
        format: {
          type: 'json_schema',
          schema: opts.schema,
        },
      },
    };
  }

  private buildSearchTools(domains: readonly string[] | null): unknown[] {
    return [
      {
        type: 'web_search_20260209',
        name: 'web_search',
        max_uses: 2,
        allowed_callers: ['direct'],
        ...(domains ? { allowed_domains: [...domains] } : {}),
      },
    ];
  }

  private recordUsageFromMeta(model: string, meta: ResponseMeta): void {
    const input = meta.inputTokens ?? 0;
    const output = meta.outputTokens ?? 0;
    if (input > 0 || output > 0) this.usage.record(model, input, output);
    if (meta.cacheRead && meta.cacheRead > 0) {
      this.usage.record(cacheModel(model, CACHE_READ_SUFFIX), meta.cacheRead, 0);
    }
    if (meta.cacheWrite && meta.cacheWrite > 0) {
      this.usage.record(cacheModel(model, CACHE_WRITE_SUFFIX), meta.cacheWrite, 0);
    }
    if (meta.searches && meta.searches > 0) {
      this.usage.recordSearch(meta.searches);
    }
  }

  async askClaude<T>(opts: {
    purpose: string;
    model: string;
    system: string;
    input: string;
    schema: Record<string, unknown>;
    effort: string;
    maxTokens?: number;
    linesAsked?: number | null;
    tools?: unknown[];
    cache?: boolean;
    claudeEnabled?: boolean;
    snapshot?: RequestSnapshot;
    parse: (text: string, meta: ResponseMeta) => ParsedOutcome<T>;
  }): Promise<{ value: T | null; failure: ClaudeFailure | null; meta: ResponseMeta | null }> {
    const effectiveModel = normalizeClaudeModel(opts.model);
    const snap =
      opts.snapshot ??
      this.captureSnapshot('claude', effectiveModel ?? CLAUDE_HAIKU, opts.claudeEnabled);

    return this.enqueueOutbound('claude', async () => {
      if (!this.isRequestEnabled(opts.claudeEnabled)) {
        return { value: null, failure: null, meta: null };
      }
      if (!effectiveModel) {
        return { value: null, failure: 'BAD_REQUEST', meta: null };
      }
      // P1-07: Abort queued call if provider/model/settingsGeneration/enabled changed while waiting.
      if (!this.isSnapshotStillActive(snap, false)) {
        return { value: null, failure: null, meta: null };
      }

      const key = this.store.readApiKey('claude');
      const reqKeyGen = this.store.getKeyGeneration('claude');
      const startedAt = this.now();
      let answeredMeta: ResponseMeta | null = null;

      const finish = (
        failure: ClaudeFailure | null,
        value: T | null = null,
        extra: {
          httpCode?: number | null;
          stopReason?: string | null;
          linesGot?: number | null;
          detail?: string | null;
          sent?: boolean;
        } = {},
      ) => {
        const sent = extra.sent ?? true;
        this.diagnostics.record({
          at: this.now(),
          purpose: opts.purpose,
          model: effectiveModel,
          failure,
          httpCode: extra.httpCode ?? null,
          stopReason: extra.stopReason ?? answeredMeta?.stopReason ?? null,
          elapsedMs: sent ? Math.max(0, this.now() - startedAt) : 0,
          linesAsked: opts.linesAsked ?? null,
          linesGot: extra.linesGot ?? null,
          inputTokens: answeredMeta?.inputTokens ?? null,
          outputTokens: answeredMeta?.outputTokens ?? null,
          searches: answeredMeta?.searches ?? null,
          cacheRead: answeredMeta?.cacheRead ?? null,
          cacheWrite: answeredMeta?.cacheWrite ?? null,
          detail: extra.detail ?? null,
        });
        return { value, failure, meta: answeredMeta };
      };

      if (!key) {
        return { value: null, failure: 'KEY_REJECTED', meta: null };
      }
      if (this.store.isKeyRejected('claude')) {
        return finish('KEY_REJECTED', null, { detail: 'not sent: key_rejected', sent: false });
      }
      const nowMs = this.now();
      if (nowMs < this.cooldownUntilByProvider.claude) {
        const secs = Math.ceil((this.cooldownUntilByProvider.claude - nowMs) / 1000);
        return finish('COOLDOWN', null, {
          detail: `not sent: cooldown_${secs}s`,
          sent: false,
        });
      }
      const releaseReservation = this.usage.tryReserveBudget(0.0001, 'claude');
      if (!releaseReservation) {
        return finish('BUDGET', null, { detail: 'not sent: monthly_budget_reached', sent: false });
      }

      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new DOMException('Request timed out', 'TimeoutError'));
      }, Math.max(0, this.timeoutMs));

      try {
        const body = JSON.stringify(
          this.buildBody({
            model: effectiveModel,
            system: opts.system,
            input: opts.input,
            schema: opts.schema,
            effort: opts.effort,
            maxTokens: opts.maxTokens ?? 16_000,
            tools: opts.tools,
            cache: opts.cache,
          }),
        );

        let response: Response;
        let bodyText: string;
        try {
          response = await this.fetchImpl(CLAUDE_ENDPOINT, {
            method: 'POST',
            headers: {
              'x-api-key': key,
              'anthropic-version': CLAUDE_API_VERSION,
              Accept: 'application/json',
              'Content-Type': 'application/json; charset=utf-8',
            },
            body,
            redirect: 'manual',
            signal: controller.signal,
          });
          bodyText = await readResponseTextWithAbort(response, controller.signal);
        } catch (err) {
          const name = err instanceof Error ? err.name : '';
          const isTimeout = controller.signal.aborted || name === 'TimeoutError' || name === 'AbortError';
          const safeCode = isTimeout ? 'timeout' : err instanceof TypeError ? 'network_type_error' : 'network_error';
          return finish(isTimeout ? 'TIMEOUT' : 'NETWORK', null, { detail: safeCode });
        }

        const code = response.status;
        if (code >= 200 && code < 300) {
          this.store.setModelGone(false, 'claude', effectiveModel);
          const meta = extractResponseMeta(bodyText);
          answeredMeta = meta;
          this.recordUsageFromMeta(effectiveModel, meta);

          if (meta.stopReason === 'refusal') {
            return finish('REFUSAL', null, {
              httpCode: code,
              stopReason: meta.stopReason,
              detail: meta.refusalCategory,
            });
          }
          if (meta.stopReason === 'max_tokens') {
            return finish('CUT_OFF', null, { httpCode: code, stopReason: meta.stopReason });
          }
          if (meta.stopReason === 'schema_enforcement_failed') {
            return finish('BAD_ANSWER', null, {
              httpCode: code,
              stopReason: meta.stopReason,
              detail: 'schema_enforcement_failed',
            });
          }
          const answerText = extractClaudeText(bodyText);
          if (!answerText) {
            return finish('BAD_ANSWER', null, {
              httpCode: code,
              stopReason: meta.stopReason,
              detail: 'no_text_block',
            });
          }
          let parsed: ParsedOutcome<T>;
          try {
            parsed = opts.parse(answerText, meta);
          } catch {
            parsed = { value: null, failure: 'BAD_ANSWER', detail: 'parse_exception' };
          }
          const failure = parsed.failure ?? (parsed.value === null ? 'BAD_ANSWER' : null);
          return finish(failure, failure === null ? parsed.value : null, {
            httpCode: code,
            stopReason: meta.stopReason,
            linesGot: parsed.linesGot ?? null,
            detail: parsed.detail ?? null,
          });
        }

        let failure: ClaudeFailure;
        if (code === 401 || code === 403) {
          this.store.rejectKey(key, 'claude', reqKeyGen);
          failure = 'KEY_REJECTED';
        } else if (code === 400 && bodyText.toLowerCase().includes('credit balance')) {
          this.store.rejectKey(key, 'claude', reqKeyGen);
          failure = 'NO_CREDIT';
        } else if (code === 429) {
          this.cooldownUntilByProvider.claude = this.now() + this.cooldownMs;
          failure = 'RATE_LIMIT';
        } else if (code === 529) {
          this.cooldownUntilByProvider.claude = this.now() + this.cooldownMs;
          failure = 'OVERLOADED';
        } else if (code >= 500) {
          failure = 'SERVER_ERROR';
        } else if (isModelGoneResponse(code, bodyText)) {
          this.store.setModelGone(true, 'claude', effectiveModel);
          failure = 'MODEL_GONE';
        } else if (code >= 400 && code < 500) {
          failure = 'BAD_REQUEST';
        } else {
          failure = 'ERROR';
        }

        return finish(failure, null, { httpCode: code, detail: extractSafeApiErrorCode(bodyText, code) });
      } finally {
        clearTimeout(timer);
        releaseReservation();
      }
    });
  }

  async askGemini<T>(opts: {
    purpose: string;
    model: string;
    system: string;
    input: string;
    schema: Record<string, unknown>;
    maxTokens?: number;
    linesAsked?: number | null;
    useGoogleSearch?: boolean;
    claudeEnabled?: boolean;
    snapshot?: RequestSnapshot;
    parse: (text: string, meta: GeminiResponseMeta) => ParsedOutcome<T>;
  }): Promise<{ value: T | null; failure: ClaudeFailure | null; meta: GeminiResponseMeta | null }> {
    const snap =
      opts.snapshot ??
      this.captureSnapshot(
        'gemini',
        (isAllowedGeminiModel(opts.model) ? opts.model : GEMINI_35_FLASH_LITE),
        opts.claudeEnabled,
      );

    return this.enqueueOutbound('gemini', async () => {
      if (!this.isRequestEnabled(opts.claudeEnabled)) {
        return { value: null, failure: null, meta: null };
      }
      if (!isAllowedGeminiModel(opts.model)) {
        return { value: null, failure: 'BAD_REQUEST', meta: null };
      }
      // P1-07: Abort queued call if provider/model/settingsGeneration/enabled changed while waiting.
      if (!this.isSnapshotStillActive(snap, false)) {
        return { value: null, failure: null, meta: null };
      }

      const key = this.store.readApiKey('gemini');
      const reqKeyGen = this.store.getKeyGeneration('gemini');
      const startedAt = this.now();
      let answeredMeta: GeminiResponseMeta | null = null;

      const finish = (
        failure: ClaudeFailure | null,
        value: T | null = null,
        extra: {
          httpCode?: number | null;
          stopReason?: string | null;
          linesGot?: number | null;
          detail?: string | null;
          sent?: boolean;
        } = {},
      ) => {
        const sent = extra.sent ?? true;
        this.diagnostics.record({
          at: this.now(),
          purpose: opts.purpose,
          model: opts.model,
          ...(answeredMeta?.modelVersion ? { modelVersion: answeredMeta.modelVersion } : {}),
          failure,
          httpCode: extra.httpCode ?? null,
          stopReason: extra.stopReason ?? answeredMeta?.stopReason ?? null,
          elapsedMs: sent ? Math.max(0, this.now() - startedAt) : 0,
          linesAsked: opts.linesAsked ?? null,
          linesGot: extra.linesGot ?? null,
          inputTokens: answeredMeta?.inputTokens ?? null,
          outputTokens: answeredMeta?.outputTokens ?? null,
          searches: answeredMeta?.searches ?? null,
          cacheRead: answeredMeta?.cacheRead ?? null,
          cacheWrite: null,
          detail: extra.detail ?? null,
        });
        return { value, failure, meta: answeredMeta };
      };

      if (!key) {
        return { value: null, failure: 'KEY_REJECTED', meta: null };
      }
      if (this.store.isKeyRejected('gemini')) {
        return finish('KEY_REJECTED', null, { detail: 'not sent: key_rejected', sent: false });
      }
      // Never send a paid-only model while the free tier was on at request start or is on now.
      if (isPaidOnlyGeminiModel(opts.model) && (snap.freeTierAtStart || this.usage.isGeminiFreeTier())) {
        return finish('BAD_REQUEST', null, { detail: 'not sent: paid_tier_required', sent: false });
      }
      const nowMs = this.now();
      if (nowMs < this.cooldownUntilByProvider.gemini) {
        const secs = Math.ceil((this.cooldownUntilByProvider.gemini - nowMs) / 1000);
        return finish('COOLDOWN', null, {
          detail: `not sent: cooldown_${secs}s`,
          sent: false,
        });
      }
      const releaseReservation = this.usage.tryReserveBudget(0.0001, 'gemini', snap.freeTierAtStart);
      if (!releaseReservation) {
        return finish('BUDGET', null, { detail: 'not sent: monthly_budget_reached', sent: false });
      }

      // P2-03: Single AbortController/AbortSignal and absolute deadline shared across attempts & body reads.
      const deadlineMs = this.now() + this.timeoutMs;
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new DOMException('Request timed out', 'TimeoutError'));
      }, Math.max(0, this.timeoutMs));

      try {
        const endpoint = buildGeminiEndpoint(opts.model);
        const execute = async (
          includeResponseSchema: boolean,
          systemText: string,
        ): Promise<{ response: Response; bodyText: string } | { error: ClaudeFailure; detail: string }> => {
          if (timedOut || controller.signal.aborted || this.now() >= deadlineMs) {
            return { error: 'TIMEOUT', detail: 'timeout' };
          }
          const payload = JSON.stringify(
            buildGeminiRequestBody({
              purpose: opts.purpose,
              model: opts.model as GeminiModelId,
              system: systemText,
              input: opts.input,
              schema: opts.schema,
              maxOutputTokens: opts.maxTokens ?? 16_000,
              useGoogleSearch: Boolean(opts.useGoogleSearch),
              includeResponseSchema,
            }),
          );
          try {
            const response = await this.fetchImpl(endpoint, {
              method: 'POST',
              headers: {
                'x-goog-api-key': key,
                Accept: 'application/json',
                'Content-Type': 'application/json; charset=utf-8',
              },
              body: payload,
              redirect: 'manual',
              signal: controller.signal,
            });
            const bodyText = await readResponseTextWithAbort(response, controller.signal);
            return { response, bodyText };
          } catch (err) {
            const name = err instanceof Error ? err.name : '';
            const isTimeout = timedOut || controller.signal.aborted || name === 'TimeoutError' || name === 'AbortError';
            const detail = isTimeout ? 'timeout' : err instanceof TypeError ? 'network_type_error' : 'network_error';
            return { error: isTimeout ? 'TIMEOUT' : 'NETWORK', detail };
          }
        };

        let attempt = await execute(true, opts.system);
        if ('error' in attempt) {
          return finish(attempt.error, null, { detail: attempt.detail });
        }

        // P2-03 & P1-07: Retry ONCE without responseSchema ONLY when 400 explicitly reports
        // a google_search + structured-output conflict, the shared deadline has not expired,
        // and the active settings/provider/model/key generation is still valid.
        if (opts.useGoogleSearch && isGeminiSearchSchemaConflict(attempt.response.status, attempt.bodyText)) {
          if (timedOut || controller.signal.aborted || this.now() >= deadlineMs) {
            return finish('TIMEOUT', null, { detail: 'timeout' });
          }
          if (!this.isSnapshotStillActive(snap)) {
            return { value: null, failure: null, meta: null };
          }
          const retrySystem = `${opts.system}\n\nRespond ONLY with a valid JSON object matching the required fields. Do not include any commentary outside the JSON.`;
          attempt = await execute(false, retrySystem);
          if ('error' in attempt) {
            return finish(attempt.error, null, { detail: attempt.detail });
          }
        }

        const { response, bodyText } = attempt;
        const code = response.status;

        if (code >= 200 && code < 300) {
          this.geminiConsecutive429s = 0;
          this.store.setModelGone(false, 'gemini', opts.model);
          const meta = extractGeminiResponseMeta(bodyText, opts.model);
          answeredMeta = meta;
          // P1-04 & P1-07: Always record usage of an already-sent request under its original tier snapshot.
          this.usage.recordGemini({
            model: opts.model,
            inputTokens: meta.inputTokens,
            outputTokens: meta.outputTokens,
            thoughtsTokens: meta.thoughtsTokens,
            cachedTokens: meta.cacheRead,
            searches: meta.searches,
            freeTier: snap.freeTierAtStart,
          });

          if (meta.isRefusal) {
            return finish('REFUSAL', null, {
              httpCode: code,
              stopReason: meta.stopReason,
              detail: meta.refusalCategory,
            });
          }
          if (meta.stopReason === 'MAX_TOKENS') {
            return finish('CUT_OFF', null, { httpCode: code, stopReason: meta.stopReason });
          }
          const answerText = extractGeminiText(bodyText);
          if (!answerText) {
            return finish('BAD_ANSWER', null, {
              httpCode: code,
              stopReason: meta.stopReason,
              detail: 'no_text_block',
            });
          }
          let parsed: ParsedOutcome<T>;
          try {
            parsed = opts.parse(answerText, meta);
          } catch {
            parsed = { value: null, failure: 'BAD_ANSWER', detail: 'parse_exception' };
          }
          const failure = parsed.failure ?? (parsed.value === null ? 'BAD_ANSWER' : null);
          return finish(failure, failure === null ? parsed.value : null, {
            httpCode: code,
            stopReason: meta.stopReason,
            linesGot: parsed.linesGot ?? null,
            detail: parsed.detail ?? null,
          });
        }

        if (code >= 300 && code < 400) {
          return finish('NETWORK', null, { httpCode: code, detail: 'redirect_blocked' });
        }

        let failure: ClaudeFailure;
        if (code === 401 || code === 403) {
          this.store.rejectKey(key, 'gemini', reqKeyGen);
          failure = 'KEY_REJECTED';
        } else if (code === 429) {
          this.geminiConsecutive429s = Math.min(10, this.geminiConsecutive429s + 1);
          const delayMs = parseGeminiRetryDelayMs(
            response.headers.get('retry-after'),
            bodyText,
            this.geminiConsecutive429s,
            this.now(),
          );
          this.cooldownUntilByProvider.gemini = this.now() + delayMs;
          failure = 'RATE_LIMIT';
        } else if (code === 503) {
          this.cooldownUntilByProvider.gemini = this.now() + 15_000;
          failure = 'OVERLOADED';
        } else if (code >= 500) {
          failure = 'SERVER_ERROR';
        } else if (isGeminiModelGoneResponse(code, bodyText)) {
          this.store.setModelGone(true, 'gemini', opts.model);
          failure = 'MODEL_GONE';
        } else if (code >= 400 && code < 500) {
          failure = 'BAD_REQUEST';
        } else {
          failure = 'ERROR';
        }

        return finish(failure, null, { httpCode: code, detail: extractSafeGeminiErrorCode(bodyText, code) });
      } finally {
        clearTimeout(timer);
        releaseReservation();
      }
    });
  }

  private readBackgroundEntry(
    title: string,
    artist: string,
    targetLanguage: string,
    model: AiModelId,
    widenWhenMissing: boolean,
    album?: string | null,
    sungBy?: string | null,
  ): StoredSongBackground | null {
    for (const candidateModel of candidateCacheModels(model)) {
      const key = backgroundKeyMain(
        title,
        artist,
        targetLanguage,
        candidateModel as AiModelId,
        widenWhenMissing,
        album,
        sungBy,
      );
      const stored = this.cache.readBackground(key, this.now());
      if (stored) return stored;
    }
    return null;
  }

  private songContextJson(
    song: SongMetaInput | undefined,
    targetLanguage: string,
    model: AiModelId,
    includeBackground = true,
    widenWhenMissing = true,
    lyrics: readonly string[] = [],
  ): Record<string, unknown> | undefined {
    if (!song || !song.title.trim()) return undefined;
    const named = nameForBackgroundMain(song.title, song.artist, song.album);
    const out: Record<string, unknown> = {
      title: named.title,
      artist: named.artist,
    };
    if (includeBackground) {
      const rawBg = this.readBackgroundEntry(
        named.title,
        named.artist,
        targetLanguage,
        model,
        widenWhenMissing,
        named.album,
        named.sungBy,
      );
      const bg = rawBg ? sanitizeStoredBackground(rawBg, model, lyrics) : null;
      if (bg && bg.found) {
        if (bg.title) out.title_in_language = bg.title;
        out.background = bg.background;
        if (bg.notes.length > 0) {
          out.phrase_notes = bg.notes.map((n) => ({ phrase: n.phrase, meaning: n.meaning }));
        }
      }
    }
    return out;
  }

  private buildSlotsInput(
    slots: readonly LyricSlotInput[],
    target: string,
    song: SongMetaInput | undefined,
    model: AiModelId,
    includeBackground = true,
    widenWhenMissing = true,
  ): string {
    const songCtx = this.songContextJson(
      song,
      target,
      model,
      includeBackground,
      widenWhenMissing,
      slots.map((s) => s.text),
    );
    return JSON.stringify({
      target_language: target,
      line_count: slots.length,
      ...(songCtx ? { song: songCtx } : {}),
      lines: slots.map((slot, index) => ({
        i: index,
        role: slot.sectionHeader ? 'section' : slot.background ? 'backing' : 'lyric',
        text: slot.text,
      })),
    });
  }

  async translate(rawReq: ClaudeTranslateRequest): Promise<ClaudeTranslateResponse> {
    const req = validateTranslateRequest(rawReq);
    if (!req) return { ok: false, failure: 'BAD_REQUEST' };

    const provider: AiProviderId = req.provider ?? 'claude';
    const target = req.targetLanguage;
    const texts = req.slots.map((s) => s.text);
    const instrHash = instructionsFingerprint(req.listenerInstructions);
    const roleHash = slotRolesFingerprint(req.slots);
    const songHash = songContextFingerprint(req.song);
    const bgFlag = req.songBackground ? 1 : 0;
    const widenWhenMissing = resolveWidenWhenMissing(req.widenWhenMissing);
    const widenFlag = widenWhenMissing ? 1 : 0;
    // GRIFFIN: keep Claude cache key byte-for-byte unchanged; isolate Gemini under `gemini\0...`.
    const cachePrefix = provider === 'gemini' ? 'gemini' : 'claude';
    const keyFor = (modelId: string) =>
      translationCacheKey(
        `${cachePrefix}\u0000${modelId}\u0000${req.speech}\u0000${req.mode}\u0000${instrHash}\u0000${roleHash}\u0000bg=${bgFlag}\u0000widen=${widenFlag}\u0000song=${songHash}\u0000${req.trackId}`,
        normalizeTargetTag(target),
        texts,
      );
    const cacheKey = keyFor(req.model);
    const readCached = () => {
      for (const candidateModel of candidateCacheModels(req.model)) {
        const hit = this.cache.readTranslation(keyFor(candidateModel));
        if (hit && hit.entry.texts.length === req.slots.length && repeatedAcrossLines(hit.entry.texts, texts) === null) {
          return hit;
        }
      }
      return null;
    };
    const enabled = this.isRequestEnabled(req.claudeEnabled);
    const allowFresh = enabled && !req.cacheOnly && Boolean(req.fresh);

    if (!allowFresh) {
      const hit = readCached();
      if (hit) {
        return {
          ok: true,
          texts: hit.entry.texts,
          sourceLanguage: hit.entry.sourceLanguage,
          fromCache: true,
          kept: hit.kept,
          sonnetStandIn: Boolean(hit.entry.sonnetStandIn),
          provider,
        };
      }
    }
    if (req.cacheOnly || !enabled) return { ok: false, failure: null };

    const snap = this.captureSnapshot(provider, req.model, req.claudeEnabled, req.settingsGeneration);
    if (!this.isSnapshotStillActive(snap, false)) return { ok: false, provider, failure: null };

    const dedupeKey = `translate:${provider}:${cacheKey}:${req.sonnetStandIn ? 1 : 0}:${allowFresh ? 1 : 0}:${snap.expectedMainGen}`;
    return this.dedupe(dedupeKey, async () => {
      if (!allowFresh) {
        const hit = readCached();
        if (hit) {
          return {
            ok: true,
            texts: hit.entry.texts,
            sourceLanguage: hit.entry.sourceLanguage,
            fromCache: true,
            kept: hit.kept,
            sonnetStandIn: Boolean(hit.entry.sonnetStandIn),
            provider,
          };
        }
      }

      if (!this.isSnapshotStillActive(snap, false)) {
        return { ok: false, provider, failure: null };
      }

      if (req.songBackground && req.song?.title) {
        await this.ensureBackground({
          title: req.song.title,
          artist: req.song.artist,
          album: req.song.album,
          targetLanguage: target,
          lyrics: texts,
          provider,
          model: req.model,
          widenWhenMissing,
          claudeEnabled: enabled,
          settingsGeneration: req.settingsGeneration,
        }).catch(() => null);
      }

      // P1-07: Re-verify active provider/model/generation/key after background research before sending lyrics.
      if (!this.isSnapshotStillActive(snap, false)) {
        return { ok: false, provider, failure: null };
      }

      const input = this.buildSlotsInput(
        req.slots,
        target,
        req.song,
        req.model,
        Boolean(req.songBackground),
        widenWhenMissing,
      );
      const system = translationInstruction(
        target,
        req.slots.length,
        'INDEXED',
        req.speech,
        req.mode,
        req.listenerInstructions,
      );

      let replyValue: BatchAnswer | null = null;
      let replyFailure: ClaudeFailure | null = null;
      let standIn = false;

      if (provider === 'gemini') {
        const reply = await this.askGemini<BatchAnswer>({
          purpose: PURPOSE_TRANSLATE,
          model: req.model,
          system,
          input,
          schema: INDEXED_TRANSLATION_SCHEMA,
          linesAsked: req.slots.length,
          claudeEnabled: enabled,
          snapshot: snap,
          parse: (answer) => parseTranslation(answer, texts, 'INDEXED'),
        });
        replyValue = reply.value;
        replyFailure = reply.failure;
      } else {
        const ask = (model: ClaudeModelId) =>
          this.askClaude<BatchAnswer>({
            purpose: PURPOSE_TRANSLATE,
            model,
            system,
            input,
            schema: INDEXED_TRANSLATION_SCHEMA,
            effort: 'medium',
            linesAsked: req.slots.length,
            cache: true,
            claudeEnabled: enabled,
            snapshot: snap,
            parse: (answer) => parseTranslation(answer, texts, 'INDEXED'),
          });

        let reply = await ask(req.model as ClaudeModelId);
        standIn =
          reply.failure === 'REFUSAL' &&
          req.model === CLAUDE_HAIKU &&
          req.sonnetStandIn &&
          this.isSnapshotStillActive(snap);
        if (standIn) {
          reply = await ask(CLAUDE_SONNET);
        }
        replyValue = reply.value;
        replyFailure = reply.failure;
      }

      if (!replyValue) {
        return { ok: false, provider, failure: replyFailure };
      }

      const filled = replyValue.translations.map((lineText, idx) => (lineText.trim() ? lineText : req.slots[idx]!.text));
      const entry: CachedTranslationEntry = {
        version: CACHE_VERSION,
        sourceLanguage: replyValue.sourceLanguage,
        targetLanguage: target,
        texts: filled,
        engine: provider,
        sonnetStandIn: standIn,
      };
      this.cache.writeTranslation(cacheKey, entry, true);

      return {
        ok: true,
        texts: filled,
        sourceLanguage: entry.sourceLanguage,
        fromCache: false,
        kept: true,
        sonnetStandIn: standIn,
        provider,
      };
    });
  }

  async reading(rawReq: ClaudeReadingRequest): Promise<ClaudeReadingResponse> {
    const req = validateReadingRequest(rawReq);
    if (!req) return { ok: false, failure: 'BAD_REQUEST' };
    const provider: AiProviderId = req.provider ?? 'claude';
    const target = req.targetLanguage;
    if (alreadyInScriptOf(target, req.slots)) return { ok: false, failure: null };

    const texts = req.slots.map((s) => s.text);
    const instrHash = instructionsFingerprint(req.listenerInstructions);
    const roleHash = slotRolesFingerprint(req.slots);
    const songHash = songContextFingerprint(req.song);
    const readingPrefix = provider === 'gemini' ? 'gemini_reading' : 'reading';
    const keyFor = (modelId: string) =>
      translationCacheKey(
        `${readingPrefix}\u0000${modelId}\u0000${instrHash}\u0000${roleHash}\u0000song=${songHash}\u0000${req.trackId}`,
        normalizeTargetTag(target),
        texts,
      );
    const cacheKey = keyFor(req.model);
    const readCached = () => {
      for (const candidateModel of candidateCacheModels(req.model)) {
        const hit = this.cache.readTranslation(keyFor(candidateModel));
        if (hit && hit.entry.texts.length === req.slots.length && repeatedAcrossLines(hit.entry.texts, texts) === null) {
          return hit;
        }
      }
      return null;
    };
    const enabled = this.isRequestEnabled(req.claudeEnabled);
    const allowFresh = enabled && !req.cacheOnly && Boolean(req.fresh);

    if (!allowFresh) {
      const hit = readCached();
      if (hit) {
        return {
          ok: true,
          texts: hit.entry.texts,
          sourceLanguage: hit.entry.sourceLanguage,
          fromCache: true,
          provider,
        };
      }
    }
    if (req.cacheOnly || !enabled) return { ok: false, failure: null };

    const snap = this.captureSnapshot(provider, req.model, req.claudeEnabled, req.settingsGeneration);
    if (!this.isSnapshotStillActive(snap, false)) return { ok: false, provider, failure: null };

    const dedupeKey = `reading:${provider}:${cacheKey}:${req.sonnetStandIn ? 1 : 0}:${allowFresh ? 1 : 0}:${snap.expectedMainGen}`;
    return this.dedupe(dedupeKey, async () => {
      if (!allowFresh) {
        const hit = readCached();
        if (hit) {
          return {
            ok: true,
            texts: hit.entry.texts,
            sourceLanguage: hit.entry.sourceLanguage,
            fromCache: true,
            provider,
          };
        }
      }

      if (!this.isSnapshotStillActive(snap, false)) return { ok: false, provider, failure: null };

      const input = this.buildSlotsInput(req.slots, target, req.song, req.model);
      const system = readingInstruction(target, req.slots.length, 'INDEXED', req.listenerInstructions);

      let replyValue: BatchAnswer | null = null;
      let replyFailure: ClaudeFailure | null = null;

      if (provider === 'gemini') {
        const reply = await this.askGemini<BatchAnswer>({
          purpose: PURPOSE_READING,
          model: req.model,
          system,
          input,
          schema: INDEXED_TRANSLATION_SCHEMA,
          linesAsked: req.slots.length,
          claudeEnabled: enabled,
          snapshot: snap,
          parse: (answer) => parseTranslation(answer, texts, 'INDEXED'),
        });
        replyValue = reply.value;
        replyFailure = reply.failure;
      } else {
        const ask = (model: ClaudeModelId) =>
          this.askClaude<BatchAnswer>({
            purpose: PURPOSE_READING,
            model,
            system,
            input,
            schema: INDEXED_TRANSLATION_SCHEMA,
            effort: 'medium',
            linesAsked: req.slots.length,
            cache: true,
            claudeEnabled: enabled,
            snapshot: snap,
            parse: (answer) => parseTranslation(answer, texts, 'INDEXED'),
          });

        let reply = await ask(req.model as ClaudeModelId);
        if (
          reply.failure === 'REFUSAL' &&
          req.model === CLAUDE_HAIKU &&
          req.sonnetStandIn &&
          this.isSnapshotStillActive(snap)
        ) {
          reply = await ask(CLAUDE_SONNET);
        }
        replyValue = reply.value;
        replyFailure = reply.failure;
      }

      if (!replyValue) return { ok: false, provider, failure: replyFailure };

      const filled = replyValue.translations.map((lineText, idx) => (lineText.trim() ? lineText : req.slots[idx]!.text));
      const entry: CachedTranslationEntry = {
        version: CACHE_VERSION,
        sourceLanguage: replyValue.sourceLanguage,
        targetLanguage: target,
        texts: filled,
        engine: provider,
      };
      this.cache.writeTranslation(cacheKey, entry, true);

      return {
        ok: true,
        texts: filled,
        sourceLanguage: entry.sourceLanguage,
        fromCache: false,
        provider,
      };
    });
  }

  async furigana(rawReq: ClaudeFuriganaRequest): Promise<ClaudeFuriganaResponse> {
    const req = validateFuriganaRequest(rawReq);
    if (!req) return { ok: false, failure: 'BAD_REQUEST' };
    const provider: AiProviderId = req.provider ?? 'claude';
    const texts = req.slots.map((s) => s.text);
    if (!furiganaWanted(texts)) return { ok: false, failure: null };

    const tag = req.script === 'hiragana' ? 'furigana-hira' : 'furigana-hang';
    const roleHash = slotRolesFingerprint(req.slots);
    const songHash = songContextFingerprint(req.song);
    const furiganaPrefix = provider === 'gemini' ? 'gemini_furigana' : 'furigana';
    const keyFor = (modelId: string) =>
      translationCacheKey(
        `${furiganaPrefix}\u0000${modelId}\u0000${roleHash}\u0000song=${songHash}\u0000${req.trackId}`,
        tag,
        texts,
      );
    const cacheKey = keyFor(req.model);
    const readCached = () => {
      for (const candidateModel of candidateCacheModels(req.model)) {
        const hit = this.cache.readTranslation(keyFor(candidateModel));
        if (hit && hit.entry.texts.length === req.slots.length) return hit;
      }
      return null;
    };
    const enabled = this.isRequestEnabled(req.claudeEnabled);
    const allowFresh = enabled && !req.cacheOnly && Boolean(req.fresh);

    if (!allowFresh) {
      const hit = readCached();
      if (hit) {
        const rechecked = hit.entry.texts.map((t, idx) => checkedFuriganaMain(texts[idx]!, t, req.script) ?? texts[idx]!);
        return {
          ok: true,
          texts: rechecked,
          sourceLanguage: hit.entry.sourceLanguage,
          fromCache: true,
          provider,
        };
      }
    }
    if (req.cacheOnly || !enabled) return { ok: false, failure: null };

    const snap = this.captureSnapshot(provider, req.model, req.claudeEnabled, req.settingsGeneration);
    if (!this.isSnapshotStillActive(snap, false)) return { ok: false, provider, failure: null };

    const dedupeKey = `furigana:${provider}:${cacheKey}:${req.sonnetStandIn ? 1 : 0}:${allowFresh ? 1 : 0}:${snap.expectedMainGen}`;
    return this.dedupe(dedupeKey, async () => {
      if (!allowFresh) {
        const hit = readCached();
        if (hit) {
          const rechecked = hit.entry.texts.map((t, idx) => checkedFuriganaMain(texts[idx]!, t, req.script) ?? texts[idx]!);
          return {
            ok: true,
            texts: rechecked,
            sourceLanguage: hit.entry.sourceLanguage,
            fromCache: true,
            provider,
          };
        }
      }

      if (!this.isSnapshotStillActive(snap, false)) return { ok: false, provider, failure: null };

      const input = this.buildSlotsInput(req.slots, tag, req.song, req.model);
      const system = furiganaInstruction(req.script, 'INDEXED');

      let replyValue: BatchAnswer | null = null;
      let replyFailure: ClaudeFailure | null = null;

      if (provider === 'gemini') {
        const reply = await this.askGemini<BatchAnswer>({
          purpose: PURPOSE_FURIGANA,
          model: req.model,
          system,
          input,
          schema: INDEXED_TRANSLATION_SCHEMA,
          linesAsked: req.slots.length,
          claudeEnabled: enabled,
          snapshot: snap,
          parse: (answer) => parseTranslation(answer, texts, 'INDEXED'),
        });
        replyValue = reply.value;
        replyFailure = reply.failure;
      } else {
        const ask = (model: ClaudeModelId) =>
          this.askClaude<BatchAnswer>({
            purpose: PURPOSE_FURIGANA,
            model,
            system,
            input,
            schema: INDEXED_TRANSLATION_SCHEMA,
            effort: 'medium',
            linesAsked: req.slots.length,
            cache: true,
            claudeEnabled: enabled,
            snapshot: snap,
            parse: (answer) => parseTranslation(answer, texts, 'INDEXED'),
          });

        let reply = await ask(req.model as ClaudeModelId);
        if (
          reply.failure === 'REFUSAL' &&
          req.model === CLAUDE_HAIKU &&
          req.sonnetStandIn &&
          this.isSnapshotStillActive(snap)
        ) {
          reply = await ask(CLAUDE_SONNET);
        }
        replyValue = reply.value;
        replyFailure = reply.failure;
      }

      if (!replyValue) return { ok: false, provider, failure: replyFailure };

      const checked = texts.map((orig, idx) => {
        const ans = replyValue!.translations[idx];
        return (ans ? checkedFuriganaMain(orig, ans, req.script) : null) ?? orig;
      });

      const entry: CachedTranslationEntry = {
        version: CACHE_VERSION,
        sourceLanguage: replyValue.sourceLanguage,
        targetLanguage: tag,
        texts: checked,
        engine: provider,
      };
      this.cache.writeTranslation(cacheKey, entry, true);

      return {
        ok: true,
        texts: checked,
        sourceLanguage: entry.sourceLanguage,
        fromCache: false,
        provider,
      };
    });
  }

  getStoredBackground(
    title: string,
    artist: string,
    targetLanguage = 'en',
    model?: AiModelId,
    widenWhenMissing = DEFAULT_WIDEN_WHEN_MISSING,
    album?: string | null,
    provider?: AiProviderId,
    lyrics: readonly string[] = [],
  ): StoredSongBackground | null {
    if (!isBoundedString(title, MAX_META_TEXT_CHARS, true) || !isBoundedString(artist, MAX_META_TEXT_CHARS)) {
      return null;
    }
    // P2-07: Resolve default model for explicit provider and reject mismatched provider/model before lookup.
    let resolvedModel: AiModelId;
    if (provider !== undefined) {
      if (provider !== 'claude' && provider !== 'gemini') return null;
      if (model === undefined) {
        resolvedModel = defaultModelForProvider(provider);
      } else {
        const normalized = normalizeModelForProvider(provider, model);
        if (!normalized) return null;
        resolvedModel = normalized;
      }
    } else {
      if (model === undefined) {
        resolvedModel = CLAUDE_HAIKU;
      } else {
        const normalized = normalizeClaudeModel(model) ?? (isAllowedGeminiModel(model) ? model : null);
        if (!normalized) return null;
        resolvedModel = normalized;
      }
    }

    const named = nameForBackgroundMain(title, artist, album);
    const rawStored = this.readBackgroundEntry(
      named.title,
      named.artist,
      targetLanguage,
      resolvedModel,
      widenWhenMissing,
      named.album,
      named.sungBy,
    );
    if (!rawStored) return null;
    const sanitized = sanitizeStoredBackground(rawStored, resolvedModel, lyrics);
    return sanitized.found ? sanitized : null;
  }

  async ensureBackground(rawReq: ClaudeBackgroundRequest): Promise<StoredSongBackground | null> {
    const req = validateBackgroundRequest(rawReq);
    if (!req) return null;

    const provider: AiProviderId = req.provider ?? 'claude';
    const target = req.targetLanguage;
    const model: AiModelId = req.model ?? defaultModelForProvider(provider);
    const widen = resolveWidenWhenMissing(req.widenWhenMissing);
    const named = nameForBackgroundMain(req.title, req.artist, req.album);
    const key = backgroundKeyMain(
      named.title,
      named.artist,
      target,
      model,
      widen,
      named.album,
      named.sungBy,
    );
    const enabled = this.isRequestEnabled(req.claudeEnabled);
    const allowFresh = enabled && !req.cacheOnly && Boolean(req.fresh);

    if (!allowFresh) {
      const rawStored = this.readBackgroundEntry(
        named.title,
        named.artist,
        target,
        model,
        widen,
        named.album,
        named.sungBy,
      );
      if (rawStored) {
        const sanitized = sanitizeStoredBackground(rawStored, model, req.lyrics);
        return sanitized.found ? sanitized : null;
      }
    }
    if (req.cacheOnly || !enabled || !this.store.isKeyUsable(provider)) return null;

    const snap = this.captureSnapshot(provider, model, req.claudeEnabled, req.settingsGeneration);
    if (!this.isSnapshotStillActive(snap)) return null;

    // P1-02: The Gemini 3.5 and 4 free tier does NOT provide Google Search grounding.
    // Skip new google_search requests cleanly while still serving cached backgrounds above.
    if (provider === 'gemini' && !geminiGroundingAvailable(model, snap.freeTierAtStart)) {
      return null;
    }

    const lyricsHash = sha256Hex(req.lyrics.join('\u0000')).slice(0, 16);
    const dedupeKey = `bg:${provider}:${key}:${widen ? 1 : 0}:${lyricsHash}:${allowFresh ? 1 : 0}:${snap.expectedMainGen}`;
    return this.dedupe(dedupeKey, async () => {
      if (!allowFresh) {
        const rawStored = this.readBackgroundEntry(
          named.title,
          named.artist,
          target,
          model,
          widen,
          named.album,
          named.sungBy,
        );
        if (rawStored) {
          const sanitized = sanitizeStoredBackground(rawStored, model, req.lyrics);
          return sanitized.found ? sanitized : null;
        }
      }

      if (!this.isSnapshotStillActive(snap)) return null;
      if (provider === 'gemini' && !geminiGroundingAvailable(model, snap.freeTierAtStart)) {
        return null;
      }

      const input = JSON.stringify({
        title: named.title,
        artist: named.artist,
        ...(named.sungBy ? { sung_by: named.sungBy } : {}),
        ...(named.album ? { album: named.album } : {}),
      });

      let found: StoredSongBackground | null = null;

      if (provider === 'gemini') {
        const geminiSystem = `${backgroundInstruction(target)}\nPrefer reliable music wikis such as namu.wiki, wikipedia.org, and vocadb.net when available.`;
        const result = await this.askGemini<StoredSongBackground>({
          purpose: PURPOSE_BACKGROUND,
          model,
          system: geminiSystem,
          input,
          schema: BACKGROUND_SCHEMA,
          maxTokens: 4_000,
          useGoogleSearch: true,
          claudeEnabled: enabled,
          snapshot: snap,
          parse: (text, meta) => {
            // P1-08: Accept ONLY strictly verified HTTPS Grounding hosts; exclude model-generated sources.
            const parsed = parseAndCleanBackground(
              text,
              target,
              req.lyrics,
              this.now(),
              meta.searches ?? 0,
              model,
              meta.groundingDomains,
            );
            if (!parsed) {
              return { value: null, failure: 'BAD_ANSWER', detail: 'background_unreadable' };
            }
            return { value: parsed, failure: null };
          },
        });
        found = result.value;
      } else {
        const research = async (domains: readonly string[] | null): Promise<StoredSongBackground | null> => {
          if (!this.isSnapshotStillActive(snap)) return null;
          const result = await this.askClaude<StoredSongBackground>({
            purpose: PURPOSE_BACKGROUND,
            model,
            system: backgroundInstruction(target),
            input,
            schema: BACKGROUND_SCHEMA,
            effort: 'medium',
            maxTokens: 8_000,
            tools: this.buildSearchTools(domains),
            claudeEnabled: enabled,
            snapshot: snap,
            parse: (text, meta) => {
              const parsed = parseAndCleanBackground(text, target, req.lyrics, this.now(), meta.searches ?? 0, model);
              return parsed
                ? { value: parsed, failure: null }
                : { value: null, failure: 'BAD_ANSWER', detail: 'background_unreadable' };
            },
          });
          return result.value;
        };

        found = await research(WIKI_DOMAINS);
        if (found && !found.found && widen && this.isSnapshotStillActive(snap)) {
          const wide = await research(null);
          if (wide) {
            found = { ...wide, searches: wide.searches + found.searches };
          }
        }
      }

      if (found) {
        this.cache.writeBackground(key, found);
      }
      return found && found.found ? found : null;
    });
  }

  async explainSong(rawReq: ClaudeExplainSongRequest): Promise<SongMeaningResult> {
    const req = validateExplainSongRequest(rawReq);
    if (!req) return { kind: 'unavailable', failure: 'BAD_REQUEST' };

    const provider: AiProviderId = req.provider ?? 'claude';
    const target = req.targetLanguage;
    const normalizedLines = req.lines.map((l) => l.trim()).filter(Boolean);
    const lyricText = normalizedLines.join('\n').slice(0, MAX_MEANING_LYRIC_CHARS);
    if (!lyricText) return { kind: 'unavailable', failure: 'BAD_REQUEST' };

    const instrHash = instructionsFingerprint(req.listenerInstructions);
    const songHash = songContextFingerprint({
      trackId: req.trackId,
      title: req.title,
      artist: req.artist,
      album: req.album,
    });
    const bgFlag = req.songBackground ? 1 : 0;
    const widenWhenMissing = resolveWidenWhenMissing(req.widenWhenMissing);
    const widenFlag = widenWhenMissing ? 1 : 0;
    const meaningPrefix = provider === 'gemini' ? 'gemini_meaning' : 'meaning';
    const keyFor = (modelId: string) =>
      translationCacheKey(
        `${meaningPrefix}\u0000${modelId}\u0000${instrHash}\u0000bg=${bgFlag}\u0000widen=${widenFlag}\u0000song=${songHash}\u0000${req.trackId}`,
        normalizeTargetTag(target),
        normalizedLines,
      );
    const key = keyFor(req.model);
    const readCachedMeaning = () => {
      for (const candidateModel of candidateCacheModels(req.model)) {
        const hit = this.cache.readMeaning(keyFor(candidateModel));
        if (hit) return hit;
      }
      return null;
    };
    const enabled = this.isRequestEnabled(req.claudeEnabled);
    const allowFresh = enabled && !req.cacheOnly && Boolean(req.fresh);

    const attachBackground = (m: StoredSongMeaning): { meaning: StoredSongMeaning; bg: StoredSongBackground | null } => {
      if (!req.songBackground) {
        return { meaning: m, bg: null };
      }
      const bg = this.getStoredBackground(
        req.title,
        req.artist,
        target,
        req.model,
        widenWhenMissing,
        req.album,
        provider,
        normalizedLines,
      );
      const safeMeaningSources =
        provider === 'gemini' ? sanitizeVerifiedSourceHosts(m.backgroundSources ?? []) : m.backgroundSources ?? [];
      if (!m.background && bg && bg.found) {
        return { meaning: { ...m, background: bg.background, backgroundSources: bg.sources }, bg };
      }
      return { meaning: { ...m, backgroundSources: safeMeaningSources }, bg };
    };

    if (!allowFresh) {
      const cached = readCachedMeaning();
      if (cached) {
        const { meaning, bg } = attachBackground(cached);
        return { kind: 'ready', meaning, background: bg, provider };
      }
    }

    if (!enabled || req.cacheOnly) return { kind: 'disabled' };
    if (!this.store.isKeyUsable(provider)) return { kind: 'no_key' };

    const snap = this.captureSnapshot(provider, req.model, req.claudeEnabled, req.settingsGeneration);
    if (!this.isSnapshotStillActive(snap)) return { kind: 'disabled' };

    const dedupeKey = `meaning:${provider}:${key}:${allowFresh ? 1 : 0}:${snap.expectedMainGen}`;
    return this.dedupe(dedupeKey, async () => {
      if (!allowFresh) {
        const cached = readCachedMeaning();
        if (cached) {
          const { meaning, bg } = attachBackground(cached);
          return { kind: 'ready', meaning, background: bg, provider };
        }
      }

      if (!this.isSnapshotStillActive(snap)) return { kind: 'disabled' };

      let bg: StoredSongBackground | null = req.songBackground
        ? this.getStoredBackground(
            req.title,
            req.artist,
            target,
            req.model,
            widenWhenMissing,
            req.album,
            provider,
            normalizedLines,
          )
        : null;
      if (req.songBackground && (!bg || allowFresh)) {
        bg = await this.ensureBackground({
          title: req.title,
          artist: req.artist,
          album: req.album,
          targetLanguage: target,
          lyrics: normalizedLines,
          provider,
          model: req.model,
          widenWhenMissing,
          fresh: allowFresh,
          claudeEnabled: enabled,
          settingsGeneration: req.settingsGeneration,
        }).catch(() => bg);
      }

      // P1-07: Re-verify active provider/model/generation/key after background research before sending lyrics.
      if (!this.isSnapshotStillActive(snap)) {
        return { kind: 'disabled' };
      }

      const input = JSON.stringify({
        title: req.title,
        artist: req.artist,
        lyrics: lyricText,
        ...(bg && bg.found
          ? {
              background: bg.background,
              ...(bg.notes.length > 0
                ? { phrase_notes: bg.notes.map((n) => ({ phrase: n.phrase, meaning: n.meaning })) }
                : {}),
            }
          : {}),
      });

      const parseMeaningAnswer = (text: string): ParsedOutcome<StoredSongMeaning> => {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
          const meaning = typeof parsed.meaning === 'string' ? parsed.meaning.trim() : '';
          const rawHighlights = Array.isArray(parsed.highlights) ? parsed.highlights : [];
          const highlights = rawHighlights
            .filter((h): h is Record<string, unknown> => Boolean(h && typeof h === 'object'))
            .map((h) => ({
              line: typeof h.line === 'string' ? h.line.trim() : '',
              note: typeof h.note === 'string' ? h.note.trim() : '',
            }))
            .filter((h) => h.line.length > 0 && h.note.length > 0)
            .slice(0, 4);
          if (!summary || !meaning) {
            return { value: null, failure: 'BAD_ANSWER', detail: 'meaning_fields_missing' };
          }
          return {
            value: { summary, meaning, highlights, background: '', backgroundSources: [] },
            failure: null,
          };
        } catch {
          return { value: null, failure: 'BAD_ANSWER', detail: 'meaning_json_invalid' };
        }
      };

      const system = meaningInstruction(target, req.listenerInstructions);
      const reply =
        provider === 'gemini'
          ? await this.askGemini<StoredSongMeaning>({
              purpose: PURPOSE_MEANING,
              model: req.model,
              system,
              input,
              schema: MEANING_SCHEMA,
              claudeEnabled: enabled,
              snapshot: snap,
              parse: parseMeaningAnswer,
            })
          : await this.askClaude<StoredSongMeaning>({
              purpose: PURPOSE_MEANING,
              model: req.model,
              system,
              input,
              schema: MEANING_SCHEMA,
              effort: 'medium',
              claudeEnabled: enabled,
              snapshot: snap,
              parse: parseMeaningAnswer,
            });

      if (!reply.value) {
        if (!this.store.isKeyUsable(provider)) return { kind: 'no_key' };
        return { kind: 'unavailable', failure: reply.failure };
      }

      this.cache.writeMeaning(key, reply.value);
      const attached = attachBackground(reply.value);
      return { kind: 'ready', meaning: attached.meaning, background: attached.bg, provider };
    });
  }

  async nativeName(rawReq: ClaudeNativeNameRequest): Promise<NativeNameIpcResult> {
    const req = validateNativeNameRequest(rawReq);
    if (!req) return { kind: 'unavailable', retryLater: false };
    const provider: AiProviderId = req.provider ?? 'claude';
    const enabled = this.isRequestEnabled(req.claudeEnabled);
    if (!enabled || !this.store.isKeyUsable(provider)) {
      return { kind: 'unavailable', retryLater: true };
    }
    const model: AiModelId = req.model ?? defaultModelForProvider(provider);
    const snap = this.captureSnapshot(provider, model, req.claudeEnabled, req.settingsGeneration);
    if (!this.isSnapshotStillActive(snap)) {
      return { kind: 'unavailable', retryLater: true };
    }
    const dedupeKey = `native:${provider}:${model}:${sha256Hex(`${req.title}\u0000${req.artist}`).slice(0, 32)}:${snap.expectedMainGen}`;
    return this.dedupe(dedupeKey, async () => {
      if (!this.isSnapshotStillActive(snap)) {
        return { kind: 'unavailable', retryLater: true };
      }
      const input = JSON.stringify({ title: req.title, artist: req.artist });
      const parseNative = (text: string): ParsedOutcome<{ found: boolean; title: string; artist: string }> => {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          return {
            value: {
              found: parsed.found === true,
              title: typeof parsed.title === 'string' ? parsed.title : '',
              artist: typeof parsed.artist === 'string' ? parsed.artist : '',
            },
            failure: null,
          };
        } catch {
          return { value: null, failure: 'BAD_ANSWER', detail: 'invalid_json' };
        }
      };

      const reply =
        provider === 'gemini'
          ? await this.askGemini<{ found: boolean; title: string; artist: string }>({
              purpose: PURPOSE_ORIGINAL_NAME,
              model,
              system: NATIVE_NAME_INSTRUCTION,
              input,
              schema: NATIVE_NAME_SCHEMA,
              maxTokens: 8_000,
              claudeEnabled: enabled,
              snapshot: snap,
              parse: parseNative,
            })
          : await this.askClaude<{ found: boolean; title: string; artist: string }>({
              purpose: PURPOSE_ORIGINAL_NAME,
              model,
              system: NATIVE_NAME_INSTRUCTION,
              input,
              schema: NATIVE_NAME_SCHEMA,
              effort: 'low',
              maxTokens: 8_000,
              claudeEnabled: enabled,
              snapshot: snap,
              parse: parseNative,
            });

      if (!reply.value) {
        const retryLater = reply.failure === null || RETRY_SOON_FAILURES.has(reply.failure);
        return { kind: 'unavailable', retryLater };
      }

      const foundTitle = reply.value.title.trim();
      const foundArtist = reply.value.artist.trim();
      if (!reply.value.found || !foundTitle) return { kind: 'not_foreign' };
      if (foundTitle === req.title.trim() && (!foundArtist || foundArtist === req.artist.trim())) {
        return { kind: 'not_foreign' };
      }
      return { kind: 'found', title: foundTitle, artist: foundArtist || req.artist };
    });
  }
}
