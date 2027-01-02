import { create } from 'zustand';
import { desktop } from '@/desktop';
import { getLocale } from '@/i18n';
import {
  CLAUDE_HAIKU,
  CLAUDE_SONNET,
  CLAUDE_SONNET_LEGACY,
  GEMINI_35_FLASH_LITE,
  GEMINI_4_NEON,
  GEMINI_FLASH_LITE,
  GEMINI_HELIUM,
  GEMINI_LEGACY_25_FLASH,
  type AiModelId,
  type AiProviderId,
  type ClaudeModelId,
  type GeminiModelId,
  type PronunciationMode,
  type SubLineSize,
  type TranslationMode,
  type TranslationSpeech,
} from './types';

export interface GriffinTranslationSettingsData {
  claudeEnabled: boolean;
  aiProvider: AiProviderId;
  claudeModel: ClaudeModelId;
  geminiModel: GeminiModelId;
  geminiFreeTier: boolean;
  /** Empty string means follow app/OS language. */
  translationLanguage: string;
  translationSpeech: TranslationSpeech;
  translationMode: TranslationMode;
  autoTranslate: boolean;
  pronunciationMode: PronunciationMode;
  furiganaHangul: boolean;
  songBackground: boolean;
  widenWhenMissing: boolean;
  sonnetStandIn: boolean;
  listenerInstructions: string;
  subLineSize: SubLineSize;
}

export interface GriffinTranslationSettingsStore extends GriffinTranslationSettingsData {
  /** Monotonic generation counter incremented whenever active AI routing settings change (P1-07). */
  settingsGeneration: number;
  setClaudeEnabled: (on: boolean) => void;
  setAiProvider: (provider: AiProviderId) => void;
  setClaudeModel: (model: ClaudeModelId) => void;
  setGeminiModel: (model: GeminiModelId) => void;
  setGeminiFreeTier: (on: boolean) => void;
  setTranslationLanguage: (lang: string) => void;
  setTranslationSpeech: (speech: TranslationSpeech) => void;
  setTranslationMode: (mode: TranslationMode) => void;
  setAutoTranslate: (on: boolean) => void;
  setPronunciationMode: (mode: PronunciationMode) => void;
  setFuriganaHangul: (on: boolean) => void;
  setSongBackground: (on: boolean) => void;
  setWidenWhenMissing: (on: boolean) => void;
  setSonnetStandIn: (on: boolean) => void;
  setListenerInstructions: (text: string) => void;
  setSubLineSize: (size: SubLineSize) => void;
  reset: () => void;
}

const STORAGE_KEY = 'griffin:lyrics-ai:v1';

export const DEFAULT_GRIFFIN_LYRICS_SETTINGS: GriffinTranslationSettingsData = {
  claudeEnabled: false,
  aiProvider: 'claude',
  claudeModel: CLAUDE_HAIKU,
  geminiModel: GEMINI_35_FLASH_LITE,
  geminiFreeTier: true,
  translationLanguage: '',
  translationSpeech: 'auto',
  translationMode: 'natural',
  autoTranslate: false,
  pronunciationMode: 'free',
  furiganaHangul: false,
  songBackground: false,
  widenWhenMissing: true,
  sonnetStandIn: true,
  listenerInstructions: '',
  subLineSize: 1,
};

export function activeAiModel(
  settings: Pick<GriffinTranslationSettingsData, 'aiProvider' | 'claudeModel' | 'geminiModel'>,
): AiModelId {
  return settings.aiProvider === 'gemini' ? settings.geminiModel : settings.claudeModel;
}

/**
 * Sanitizes persisted Claude model setting:
 * saved `claude-sonnet-5-5` migrates cleanly to `claude-sonnet-5-6` and never falls back to Haiku.
 */
export function sanitizeClaudeModelSetting(rawModel: unknown): ClaudeModelId {
  if (rawModel === CLAUDE_SONNET || rawModel === CLAUDE_SONNET_LEGACY) return CLAUDE_SONNET;
  return CLAUDE_HAIKU;
}

/**
 * Sanitizes persisted settings.
 * P1-02 migration: saved `gemini-2.5-flash` migrates safely to `gemini-3.5-flash-lite`;
 * `gemini-2.5-flash-lite` and the Gemini 4 models are preserved.
 */
export function sanitizeGeminiModelSetting(rawModel: unknown): GeminiModelId {
  if (rawModel === GEMINI_FLASH_LITE || rawModel === GEMINI_HELIUM || rawModel === GEMINI_4_NEON) return rawModel;
  if (rawModel === GEMINI_LEGACY_25_FLASH || rawModel === GEMINI_35_FLASH_LITE) return GEMINI_35_FLASH_LITE;
  return GEMINI_35_FLASH_LITE;
}

function sanitize(raw: Partial<Record<keyof GriffinTranslationSettingsData, unknown>>): GriffinTranslationSettingsData {
  const aiProvider: AiProviderId = raw.aiProvider === 'gemini' ? 'gemini' : 'claude';
  const claudeModel: ClaudeModelId = sanitizeClaudeModelSetting(raw.claudeModel);
  const geminiFreeTier = typeof raw.geminiFreeTier === 'boolean' ? raw.geminiFreeTier : true;
  const savedGeminiModel = sanitizeGeminiModelSetting(raw.geminiModel);
  // Neon is paid-only, so the free tier always falls back to the default model.
  const geminiModel: GeminiModelId =
    geminiFreeTier && savedGeminiModel === GEMINI_4_NEON ? GEMINI_35_FLASH_LITE : savedGeminiModel;
  const speech: TranslationSpeech =
    raw.translationSpeech === 'casual' || raw.translationSpeech === 'polite' ? raw.translationSpeech : 'auto';
  const mode: TranslationMode = raw.translationMode === 'literal' ? 'literal' : 'natural';
  const pronunciationMode: PronunciationMode =
    raw.pronunciationMode === 'claude' || raw.pronunciationMode === 'romaji' ? raw.pronunciationMode : 'free';
  const subLineSize: SubLineSize =
    raw.subLineSize === 0 || raw.subLineSize === 2 ? raw.subLineSize : 1;

  return {
    claudeEnabled: typeof raw.claudeEnabled === 'boolean' ? raw.claudeEnabled : DEFAULT_GRIFFIN_LYRICS_SETTINGS.claudeEnabled,
    aiProvider,
    claudeModel,
    geminiModel,
    geminiFreeTier,
    translationLanguage: typeof raw.translationLanguage === 'string' ? raw.translationLanguage.trim() : '',
    translationSpeech: speech,
    translationMode: mode,
    autoTranslate: typeof raw.autoTranslate === 'boolean' ? raw.autoTranslate : false,
    pronunciationMode,
    furiganaHangul: typeof raw.furiganaHangul === 'boolean' ? raw.furiganaHangul : false,
    songBackground: typeof raw.songBackground === 'boolean' ? raw.songBackground : false,
    widenWhenMissing: typeof raw.widenWhenMissing === 'boolean' ? raw.widenWhenMissing : true,
    sonnetStandIn: typeof raw.sonnetStandIn === 'boolean' ? raw.sonnetStandIn : true,
    listenerInstructions: typeof raw.listenerInstructions === 'string' ? raw.listenerInstructions.slice(0, 1000) : '',
    subLineSize,
  };
}

function loadSettings(): GriffinTranslationSettingsData {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_GRIFFIN_LYRICS_SETTINGS;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_GRIFFIN_LYRICS_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<Record<keyof GriffinTranslationSettingsData, unknown>>;
    const sanitized = sanitize(parsed);
    // Persist migrated legacy Gemini IDs, repaired free-tier Neon settings and Sonnet's kept name on load.
    if (
      parsed.geminiModel === GEMINI_LEGACY_25_FLASH ||
      parsed.claudeModel === CLAUDE_SONNET ||
      (parsed.geminiModel === GEMINI_4_NEON && sanitized.geminiModel !== GEMINI_4_NEON)
    ) {
      persistSettings(sanitized);
    }
    return sanitized;
  } catch {
    return DEFAULT_GRIFFIN_LYRICS_SETTINGS;
  }
}

/**
 * Sonnet is kept under its older id, which [sanitizeClaudeModelSetting] reads as today's: beta.10
 * and older know no other and would take it for Haiku when someone goes back to one of them.
 */
function persistSettings(data: GriffinTranslationSettingsData): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const claudeModel = data.claudeModel === CLAUDE_SONNET ? CLAUDE_SONNET_LEGACY : data.claudeModel;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...data, claudeModel }));
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

/** Resolves effective translation target language tag (following active app i18n locale when blank). */
export function resolveTargetLanguage(saved: string): string {
  const trimmed = saved.trim();
  if (trimmed) return trimmed;
  return getLocale();
}

export const useGriffinTranslationSettings = create<GriffinTranslationSettingsStore>()((set, get) => {
  const syncActiveToMain = (data: GriffinTranslationSettingsData, settingsGeneration: number) => {
    const api = desktop?.griffinClaude;
    if (!api) return;
    if (api.setActiveConfig) {
      void Promise.resolve(
        api.setActiveConfig({
          enabled: data.claudeEnabled,
          provider: data.aiProvider,
          model: activeAiModel(data),
          freeTier: data.geminiFreeTier,
          settingsGeneration,
        }),
      ).catch(() => {});
      return;
    }
    void Promise.resolve(api.setEnabled?.(data.claudeEnabled)).catch(() => {});
    void Promise.resolve(api.setGeminiFreeTier?.(data.geminiFreeTier)).catch(() => {});
  };

  const update = (patch: Partial<GriffinTranslationSettingsData>, bumpGeneration = false) => {
    const current = get();
    const nextData = sanitize({ ...current, ...patch });
    const nextGen = bumpGeneration ? current.settingsGeneration + 1 : current.settingsGeneration;
    set({ ...nextData, settingsGeneration: nextGen });
    persistSettings(nextData);
    if (bumpGeneration) {
      syncActiveToMain(nextData, nextGen);
    }
  };

  const initial = loadSettings();
  const initialGeneration = 1;
  syncActiveToMain(initial, initialGeneration);

  return {
    ...initial,
    settingsGeneration: initialGeneration,
    setClaudeEnabled: (claudeEnabled) => update({ claudeEnabled }, true),
    setAiProvider: (aiProvider) => update({ aiProvider }, true),
    setClaudeModel: (claudeModel) => update({ claudeModel }, true),
    setGeminiModel: (geminiModel) => {
      // Keep the current model when paid-only Neon is picked on the free tier.
      if (geminiModel === GEMINI_4_NEON && get().geminiFreeTier) return;
      update({ geminiModel }, true);
    },
    setGeminiFreeTier: (geminiFreeTier) => update({ geminiFreeTier }, true),
    setTranslationLanguage: (translationLanguage) => update({ translationLanguage }),
    setTranslationSpeech: (translationSpeech) => update({ translationSpeech }),
    setTranslationMode: (translationMode) => update({ translationMode }),
    setAutoTranslate: (autoTranslate) => update({ autoTranslate }),
    setPronunciationMode: (pronunciationMode) => update({ pronunciationMode }),
    setFuriganaHangul: (furiganaHangul) => update({ furiganaHangul }),
    setSongBackground: (songBackground) => update({ songBackground }),
    setWidenWhenMissing: (widenWhenMissing) => update({ widenWhenMissing }),
    setSonnetStandIn: (sonnetStandIn) => update({ sonnetStandIn }),
    setListenerInstructions: (listenerInstructions) => update({ listenerInstructions }),
    setSubLineSize: (subLineSize) => update({ subLineSize }),
    reset: () => {
      const nextGen = get().settingsGeneration + 1;
      set({ ...DEFAULT_GRIFFIN_LYRICS_SETTINGS, settingsGeneration: nextGen });
      persistSettings(DEFAULT_GRIFFIN_LYRICS_SETTINGS);
      syncActiveToMain(DEFAULT_GRIFFIN_LYRICS_SETTINGS, nextGen);
    },
  };
});
