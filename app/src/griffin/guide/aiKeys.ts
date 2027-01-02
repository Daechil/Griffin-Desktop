import { create } from 'zustand';
import { validateAiApiKey, type AiProviderId } from '@bitchord/shared/griffin/aiKey';
import { desktop } from '@/desktop';
import { useGriffinTranslationSettings } from '@/griffin/lyrics/translationSettings';
import { useGuide } from './guideStore';

/** Whether each AI has a key saved. Only that: a key itself never comes back from secure storage. */
export const useAiKeys = create<Record<AiProviderId, boolean>>()(() => ({ claude: false, gemini: false }));

/** False when it could not be told which keys there are; the last answer stands then. */
export async function refreshAiKeys(): Promise<boolean> {
  const api = desktop?.griffinClaude;
  if (!api) return true;
  try {
    const status = api.getDualStatus
      ? await api.getDualStatus()
      : { claude: await api.getStatus('claude'), gemini: await api.getStatus('gemini') };
    useAiKeys.setState({ claude: status.claude.hasKey, gemini: status.gemini.hasKey });
    return true;
  } catch {
    return false;
  }
}

/** `format`: not this AI's key. `other_provider`: the other AI's. `storage`: it could not be kept. */
export type SaveResult = 'saved' | 'format' | 'other_provider' | 'storage';

/**
 * Keeps [raw] through the same secure storage as Settings, then points the
 * lyrics at it: the key, free or paid, which AI, AI on. Anything short of a
 * saved key leaves every setting as it was.
 */
export async function saveAiKey(provider: AiProviderId, raw: string, freeTier: boolean): Promise<SaveResult> {
  const checked = validateAiApiKey(provider, raw);
  if (!checked.ok) return checked.error.startsWith('wrong_provider') ? 'other_provider' : 'format';
  const api = desktop?.griffinClaude;
  if (!api) return 'storage';
  try {
    const result = provider === 'claude' ? await api.setApiKey(checked.key) : await api.setApiKey(checked.key, 'gemini');
    if (!result?.ok) return 'storage';
  } catch {
    return 'storage';
  }
  const settings = useGriffinTranslationSettings.getState();
  if (provider === 'gemini') {
    await api.setGeminiFreeTier?.(freeTier).catch(() => null);
    settings.setGeminiFreeTier(freeTier);
  }
  settings.setAiProvider(provider);
  settings.setClaudeEnabled(true);
  useGuide.getState().keySaved();
  await refreshAiKeys();
  return 'saved';
}

/** Deletes one AI's key, turning AI off if that was the one in use. */
export async function removeAiKey(provider: AiProviderId): Promise<boolean> {
  const api = desktop?.griffinClaude;
  if (!api) return false;
  try {
    const status = provider === 'claude' ? await api.clearApiKey() : await api.clearApiKey('gemini');
    if (!status || status.hasKey || status.persistError) return false;
  } catch {
    return false;
  }
  const settings = useGriffinTranslationSettings.getState();
  if (settings.aiProvider === provider) settings.setClaudeEnabled(false);
  await refreshAiKeys();
  return true;
}
