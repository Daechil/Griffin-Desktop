import type { AiProviderId } from '@bitchord/shared/griffin/aiKey';
import type { LyricLine } from '@/lyrics/model';

export type { AiProviderId };

export const CLAUDE_HAIKU = 'claude-haiku-5-5';
export const CLAUDE_SONNET = 'claude-sonnet-5-6';
export const CLAUDE_SONNET_LEGACY = 'claude-sonnet-5-5';
export const GEMINI_35_FLASH_LITE = 'gemini-3.5-flash-lite';
export const GEMINI_FLASH_LITE = 'gemini-2.5-flash-lite';
export const GEMINI_HELIUM = 'gemini-helium';
/** Paid tier only. */
export const GEMINI_4_NEON = 'gemini-4-neon';
export const GEMINI_LEGACY_25_FLASH = 'gemini-2.5-flash';

export type ClaudeModelId = typeof CLAUDE_HAIKU | typeof CLAUDE_SONNET;
export type GeminiModelId =
  | typeof GEMINI_35_FLASH_LITE
  | typeof GEMINI_FLASH_LITE
  | typeof GEMINI_HELIUM
  | typeof GEMINI_4_NEON;
export type AiModelId = ClaudeModelId | GeminiModelId;

export interface AiActiveConfig {
  enabled: boolean;
  provider: AiProviderId;
  model: AiModelId;
  freeTier: boolean;
  settingsGeneration: number;
}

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

export interface ProviderKeyStatus extends ClaudeStatus {
  keyTail: string | null;
  modelGoneModels?: string[];
}

export interface DualAiStatus {
  claude: ProviderKeyStatus;
  gemini: ProviderKeyStatus;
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
  geminiFreeTier?: boolean;
  geminiDay?: string;
  geminiRequestsToday?: number;
  geminiSearchesThisMonth?: number;
  geminiSearches35ThisMonth?: number;
  geminiSearches25Today?: number;
  geminiSearches25ThisMonth?: number;
  geminiInputTokens?: number;
  geminiOutputTokens?: number;
  geminiPaidInputTokens?: number;
  geminiPaidOutputTokens?: number;
  geminiPaidSearchesThisMonth?: number;
  geminiPaidUsd?: number;
  geminiEstimatedUsd?: number;
  geminiOverBudget?: boolean;
}

export interface ClaudeDiagnosticsEntry {
  at: number;
  purpose: string;
  model: string;
  modelVersion?: string | null;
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
  | { kind: 'ready'; meaning: SongMeaning; background?: SongBackground | null; provider?: AiProviderId }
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
  /** Validated markup strings aligned to `slots` (or raw text when no kanji reading). */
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

export interface ClaudeNativeNameRequest {
  title: string;
  artist: string;
  provider?: AiProviderId;
  model?: AiModelId;
  claudeEnabled?: boolean;
  settingsGeneration?: number;
}

export type ClaudeKeySaveError =
  | 'empty_or_invalid'
  | 'invalid_prefix'
  | 'too_long'
  | 'wrong_provider_gemini'
  | 'wrong_provider_claude'
  | 'storage_unavailable'
  | 'encrypt_failed'
  | 'write_failed'
  | 'store_read_failed'
  | 'unauthorized';

/** Renderer-safe IPC surface exposed on `window.bitchordDesktop.griffinClaude`. Raw API keys are NEVER exposed. */
export interface GriffinClaudeApi {
  getStatus(provider?: AiProviderId, model?: AiModelId): Promise<ClaudeStatus>;
  getDualStatus?(): Promise<DualAiStatus>;
  setEnabled?(enabled: boolean): Promise<boolean>;
  setActiveConfig?(config: AiActiveConfig): Promise<AiActiveConfig | null>;
  setApiKey(apiKey: string, provider?: AiProviderId): Promise<{ ok: boolean; error?: ClaudeKeySaveError; status: ClaudeStatus }>;
  clearApiKey(provider?: AiProviderId): Promise<ClaudeStatus>;
  clearKeyRejection(provider?: AiProviderId): Promise<ClaudeStatus>;
  getUsage(): Promise<ClaudeUsageSnapshot>;
  setMonthlyLimit(limitUsd: number): Promise<ClaudeUsageSnapshot>;
  setGeminiFreeTier?(freeTier: boolean): Promise<ClaudeUsageSnapshot>;
  resetUsage(provider: AiProviderId): Promise<ClaudeUsageSnapshot>;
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
    model?: AiModelId,
    widenWhenMissing?: boolean,
    album?: string | null,
    provider?: AiProviderId,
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

export type TranslationEngine = 'claude' | 'gemini' | 'google';
export type ReadingEngine = 'claude' | 'gemini' | 'hangul' | 'romaji';

export interface GriffinLyricsState {
  aiProvider: AiProviderId;
  translationOn: boolean;
  readingOn: boolean;
  furiganaOn: boolean;
  translating: boolean;
  readingLoading: boolean;
  furiganaLoading: boolean;
  translationEngine: TranslationEngine | null;
  readingEngine: ReadingEngine | null;
  sourceLanguage: string | null;
  sameLanguage: boolean;
  claudeFellBack: boolean;
  claudeFailure: ClaudeFailure | null;
  sonnetStandIn: boolean;
  furiganaAvailable: boolean;
  overlays: GriffinLineOverlay[];
  statusMessage: string | null;
  engineBadge: string | null;
  toggleTranslation: () => void;
  retranslateFresh: () => void;
  toggleReading: () => void;
  requestClaudeReadingOnce: () => void;
  toggleFurigana: () => void;
  lines: LyricLine[];
}
