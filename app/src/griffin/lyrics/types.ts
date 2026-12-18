import type { LyricLine } from '@/lyrics/model';

export const CLAUDE_HAIKU = 'claude-haiku-5-5';
export const CLAUDE_SONNET = 'claude-sonnet-5-5';

export type ClaudeModelId = typeof CLAUDE_HAIKU | typeof CLAUDE_SONNET;
export type TranslationSpeech = 'auto' | 'casual' | 'polite';
export type TranslationMode = 'natural' | 'literal';
export type PronunciationMode = 'free' | 'claude' | 'romaji';
export type FuriganaScript = 'hiragana' | 'hangul';
export type SubLineSize = 0 | 1 | 2;

export type ClaudeFailure =
  | 'COOLDOWN'
  | 'BUDGET'
  | 'DAILY_BUDGET'
  | 'KEY_REJECTED'
  | 'NO_CREDIT'
  | 'RATE_LIMIT'
  | 'OVERLOADED'
  | 'SERVER_ERROR'
  | 'BAD_REQUEST'
  | 'MODEL_GONE'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'REFUSAL'
  | 'CUT_OFF'
  | 'LINE_MISMATCH'
  | 'BAD_ANSWER'
  | 'ERROR';

export interface ClaudeStatus {
  hasKey: boolean;
  keyRejected: boolean;
  modelGone: boolean;
  persistError: string | null;
}

export interface ClaudeUsageSnapshot {
  month: string;
  inputByModel: Record<string, number>;
  outputByModel: Record<string, number>;
  previousMonthUsd: number | null;
  inputTokens: number;
  outputTokens: number;
  estimatedUsd: number;
  monthlyLimitUsd: number;
  overBudget: boolean;
}

export interface ClaudeDiagnosticsEntry {
  at: number;
  purpose: string;
  model: string;
  failure: ClaudeFailure | null;
  httpCode: number | null;
  stopReason: string | null;
  elapsedMs: number;
  linesAsked: number | null;
  linesGot: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  searches: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  detail: string | null;
}

export interface ClaudeCacheStats {
  cacheFiles: number;
  cacheBytes: number;
  keptFiles: number;
  keptBytes: number;
  meaningFiles: number;
  meaningBytes: number;
  backgroundFiles: number;
  backgroundBytes: number;
}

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

export interface SongBackgroundNote {
  phrase: string;
  meaning: string;
}

export interface SongBackground {
  found: boolean;
  background: string;
  notes: SongBackgroundNote[];
  confidence: string;
  sources: string[];
  at: number;
  searches: number;
  language: string;
  title: string;
}

export interface MeaningHighlight {
  line: string;
  note: string;
}

export interface SongMeaning {
  summary: string;
  meaning: string;
  highlights: MeaningHighlight[];
  background: string;
  backgroundSources: string[];
}

export type SongMeaningResult =
  | { kind: 'ready'; meaning: SongMeaning; background?: SongBackground | null }
  | { kind: 'no_key' }
  | { kind: 'disabled' }
  | { kind: 'unavailable'; failure?: ClaudeFailure | null };

export type NativeNameIpcResult =
  | { kind: 'found'; title: string; artist: string }
  | { kind: 'not_foreign' }
  | { kind: 'unavailable'; retryLater: boolean };

export interface ClaudeTranslateRequest {
  trackId: string;
  song?: SongMetaInput;
  slots: LyricSlotInput[];
  targetLanguage: string;
  model: ClaudeModelId;
  speech: TranslationSpeech;
  mode: TranslationMode;
  sonnetStandIn: boolean;
  listenerInstructions?: string;
  songBackground?: boolean;
  widenWhenMissing?: boolean;
  fresh?: boolean;
  cacheOnly?: boolean;
  claudeEnabled?: boolean;
}

export interface ClaudeTranslateResponse {
  ok: boolean;
  texts?: string[];
  sourceLanguage?: string;
  fromCache?: boolean;
  kept?: boolean;
  sonnetStandIn?: boolean;
  failure?: ClaudeFailure | null;
}

export interface ClaudeReadingRequest {
  trackId: string;
  song?: SongMetaInput;
  slots: LyricSlotInput[];
  targetLanguage: string;
  model: ClaudeModelId;
  sonnetStandIn: boolean;
  listenerInstructions?: string;
  fresh?: boolean;
  cacheOnly?: boolean;
  claudeEnabled?: boolean;
}

export interface ClaudeReadingResponse {
  ok: boolean;
  texts?: string[];
  sourceLanguage?: string;
  fromCache?: boolean;
  failure?: ClaudeFailure | null;
}

export interface ClaudeFuriganaRequest {
  trackId: string;
  song?: SongMetaInput;
  slots: LyricSlotInput[];
  script: FuriganaScript;
  model: ClaudeModelId;
  sonnetStandIn: boolean;
  fresh?: boolean;
  cacheOnly?: boolean;
  claudeEnabled?: boolean;
}

export interface ClaudeFuriganaResponse {
  ok: boolean;
  /** Validated markup strings aligned to `slots` (or raw text when no kanji reading). */
  texts?: string[];
  sourceLanguage?: string;
  fromCache?: boolean;
  failure?: ClaudeFailure | null;
}

export interface ClaudeBackgroundRequest {
  title: string;
  artist: string;
  album?: string | null;
  targetLanguage: string;
  lyrics: string[];
  model?: ClaudeModelId;
  widenWhenMissing?: boolean;
  fresh?: boolean;
  cacheOnly?: boolean;
  claudeEnabled?: boolean;
}

export interface ClaudeExplainSongRequest {
  trackId: string;
  title: string;
  artist: string;
  album?: string | null;
  lines: string[];
  targetLanguage: string;
  model: ClaudeModelId;
  songBackground?: boolean;
  widenWhenMissing?: boolean;
  listenerInstructions?: string;
  fresh?: boolean;
  cacheOnly?: boolean;
  claudeEnabled?: boolean;
}

export interface ClaudeNativeNameRequest {
  title: string;
  artist: string;
  model?: ClaudeModelId;
  claudeEnabled?: boolean;
}

export type ClaudeKeySaveError =
  | 'empty_or_invalid'
  | 'invalid_prefix'
  | 'too_long'
  | 'storage_unavailable'
  | 'encrypt_failed'
  | 'write_failed'
  | 'unauthorized';

/** Renderer-safe IPC surface exposed on `window.bitchordDesktop.griffinClaude`. Raw API keys are NEVER exposed. */
export interface GriffinClaudeApi {
  getStatus(): Promise<ClaudeStatus>;
  setEnabled?(enabled: boolean): Promise<boolean>;
  setApiKey(apiKey: string): Promise<{ ok: boolean; error?: ClaudeKeySaveError; status: ClaudeStatus }>;
  clearApiKey(): Promise<ClaudeStatus>;
  clearKeyRejection(): Promise<ClaudeStatus>;
  getUsage(): Promise<ClaudeUsageSnapshot>;
  setMonthlyLimit(limitUsd: number): Promise<ClaudeUsageSnapshot>;
  resetUsage(): Promise<ClaudeUsageSnapshot>;
  getDiagnostics(): Promise<ClaudeDiagnosticsEntry[]>;
  clearDiagnostics(): Promise<void>;
  getCacheStats(): Promise<ClaudeCacheStats>;
  clearCache(scope: 'all' | 'cache' | 'kept' | 'meanings' | 'backgrounds'): Promise<{ files: number; bytes: number }>;
  translate(req: ClaudeTranslateRequest): Promise<ClaudeTranslateResponse>;
  reading(req: ClaudeReadingRequest): Promise<ClaudeReadingResponse>;
  furigana(req: ClaudeFuriganaRequest): Promise<ClaudeFuriganaResponse>;
  ensureBackground(req: ClaudeBackgroundRequest): Promise<SongBackground | null>;
  getStoredBackground(
    title: string,
    artist: string,
    targetLanguage?: string,
    model?: ClaudeModelId,
    widenWhenMissing?: boolean,
    album?: string | null,
  ): Promise<SongBackground | null>;
  explainSong(req: ClaudeExplainSongRequest): Promise<SongMeaningResult>;
  nativeName(req: ClaudeNativeNameRequest): Promise<NativeNameIpcResult>;
}

/** Per-line Griffin AI overlay aligned 1:1 with `LyricsResult.lines`. */
export interface GriffinLineOverlay {
  translation?: string | null;
  backgroundTranslation?: string | null;
  reading?: string | null;
  backgroundReading?: string | null;
  furigana?: string | null;
  backgroundFurigana?: string | null;
}

export type TranslationEngine = 'claude' | 'google';

export interface GriffinLyricsState {
  translationOn: boolean;
  readingOn: boolean;
  furiganaOn: boolean;
  translating: boolean;
  readingLoading: boolean;
  furiganaLoading: boolean;
  translationEngine: TranslationEngine | null;
  readingEngine: 'claude' | 'hangul' | 'romaji' | null;
  sourceLanguage: string | null;
  sameLanguage: boolean;
  claudeFellBack: boolean;
  claudeFailure: ClaudeFailure | null;
  sonnetStandIn: boolean;
  furiganaAvailable: boolean;
  overlays: GriffinLineOverlay[];
  statusMessage: string | null;
  toggleTranslation: () => void;
  retranslateFresh: () => void;
  toggleReading: () => void;
  requestClaudeReadingOnce: () => void;
  toggleFurigana: () => void;
  lines: LyricLine[];
}
