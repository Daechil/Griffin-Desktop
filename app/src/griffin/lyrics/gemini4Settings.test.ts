// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeGeminiModelSetting } from './translationSettings';
import { GEMINI_35_FLASH_LITE, GEMINI_4_NEON, GEMINI_FLASH_LITE, GEMINI_HELIUM } from './types';

const STORAGE_KEY = 'griffin:lyrics-ai:v1';

async function loadStore(saved: Record<string, unknown>) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ aiProvider: 'gemini', ...saved }));
  vi.resetModules();
  const { useGriffinTranslationSettings } = await import('./translationSettings');
  return useGriffinTranslationSettings.getState;
}

const persistedModel = () =>
  (JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as { geminiModel?: string }).geminiModel;

describe('Gemini 4 renderer settings', () => {
  beforeEach(() => localStorage.clear());

  it('allowlists the Gemini 4 models while keeping the default and legacy migration', () => {
    expect(sanitizeGeminiModelSetting('gemini-helium')).toBe(GEMINI_HELIUM);
    expect(sanitizeGeminiModelSetting('gemini-4-neon')).toBe(GEMINI_4_NEON);
    expect(sanitizeGeminiModelSetting('gemini-2.5-flash-lite')).toBe(GEMINI_FLASH_LITE);
    for (const other of [undefined, 'gemini-2.5-flash', 'gemini-4-carbon', 'gemini-helium/../x', 4]) {
      expect(sanitizeGeminiModelSetting(other)).toBe(GEMINI_35_FLASH_LITE);
    }
  });

  it('restores saved Helium on the free tier and saved Neon on the paid tier', async () => {
    expect((await loadStore({ geminiModel: GEMINI_HELIUM, geminiFreeTier: true }))().geminiModel).toBe(GEMINI_HELIUM);
    expect((await loadStore({ geminiModel: GEMINI_4_NEON, geminiFreeTier: false }))().geminiModel).toBe(GEMINI_4_NEON);
  });

  it('repairs a saved free-tier Neon combination on load', async () => {
    const state = await loadStore({ geminiModel: GEMINI_4_NEON, geminiFreeTier: true });
    expect(state().geminiModel).toBe(GEMINI_35_FLASH_LITE);
    expect(persistedModel()).toBe(GEMINI_35_FLASH_LITE);
  });

  it('ignores a Neon selection on the free tier and leaves Neon when the free tier is turned on', async () => {
    const state = await loadStore({ geminiModel: GEMINI_HELIUM, geminiFreeTier: true });
    state().setGeminiModel(GEMINI_4_NEON);
    expect(state().geminiModel).toBe(GEMINI_HELIUM);

    state().setGeminiFreeTier(false);
    expect(state().geminiModel).toBe(GEMINI_HELIUM);
    state().setGeminiModel(GEMINI_4_NEON);
    expect(persistedModel()).toBe(GEMINI_4_NEON);

    state().setGeminiFreeTier(true);
    expect(state().geminiModel).toBe(GEMINI_35_FLASH_LITE);
    expect(persistedModel()).toBe(GEMINI_35_FLASH_LITE);
    state().setGeminiFreeTier(false);
    expect(state().geminiModel).toBe(GEMINI_35_FLASH_LITE);
  });
});
