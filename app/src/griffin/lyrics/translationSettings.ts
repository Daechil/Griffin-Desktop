import { create } from 'zustand';
import { desktop } from '@/desktop';
import { getLocale } from '@/i18n';
import {
  CLAUDE_HAIKU,
  CLAUDE_SONNET,
  type ClaudeModelId,
  type PronunciationMode,
  type SubLineSize,
  type TranslationMode,
  type TranslationSpeech,
} from './types';

export interface GriffinTranslationSettingsData {
  claudeEnabled: boolean;
  claudeModel: ClaudeModelId;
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
  setClaudeEnabled: (on: boolean) => void;
  setClaudeModel: (model: ClaudeModelId) => void;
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
  claudeModel: CLAUDE_HAIKU,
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

function sanitize(raw: Partial<GriffinTranslationSettingsData>): GriffinTranslationSettingsData {
  const model: ClaudeModelId = raw.claudeModel === CLAUDE_SONNET ? CLAUDE_SONNET : CLAUDE_HAIKU;
  const speech: TranslationSpeech =
    raw.translationSpeech === 'casual' || raw.translationSpeech === 'polite' ? raw.translationSpeech : 'auto';
  const mode: TranslationMode = raw.translationMode === 'literal' ? 'literal' : 'natural';
  const pronunciationMode: PronunciationMode =
    raw.pronunciationMode === 'claude' || raw.pronunciationMode === 'romaji' ? raw.pronunciationMode : 'free';
  const subLineSize: SubLineSize =
    raw.subLineSize === 0 || raw.subLineSize === 2 ? raw.subLineSize : 1;

  return {
    claudeEnabled: typeof raw.claudeEnabled === 'boolean' ? raw.claudeEnabled : DEFAULT_GRIFFIN_LYRICS_SETTINGS.claudeEnabled,
    claudeModel: model,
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
    return sanitize(JSON.parse(raw) as Partial<GriffinTranslationSettingsData>);
  } catch {
    return DEFAULT_GRIFFIN_LYRICS_SETTINGS;
  }
}

function persistSettings(data: GriffinTranslationSettingsData): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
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
  const update = (patch: Partial<GriffinTranslationSettingsData>) => {
    const next = sanitize({ ...get(), ...patch });
    set(next);
    persistSettings(next);
  };

  const syncClaudeEnabled = (enabled: boolean) => {
    void desktop?.griffinClaude?.setEnabled?.(enabled).catch(() => {});
  };

  const initial = loadSettings();
  syncClaudeEnabled(initial.claudeEnabled);

  return {
    ...initial,
    setClaudeEnabled: (claudeEnabled) => {
      update({ claudeEnabled });
      syncClaudeEnabled(claudeEnabled);
    },
    setClaudeModel: (claudeModel) => update({ claudeModel }),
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
      set(DEFAULT_GRIFFIN_LYRICS_SETTINGS);
      persistSettings(DEFAULT_GRIFFIN_LYRICS_SETTINGS);
      syncClaudeEnabled(DEFAULT_GRIFFIN_LYRICS_SETTINGS.claudeEnabled);
    },
  };
});
