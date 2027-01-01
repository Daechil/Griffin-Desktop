// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DualAiStatus } from '@/griffin/lyrics/types';

const h = vi.hoisted(() => ({
  keys: { claude: false, gemini: false } as Record<'claude' | 'gemini', boolean>,
  order: [] as string[],
  save: null as null | { ok: boolean; error?: string },
  openExternal: vi.fn(),
}));

vi.mock('@/desktop', () => {
  const status = (id: 'claude' | 'gemini') => ({
    hasKey: h.keys[id],
    keyRejected: false,
    modelGone: false,
    persistError: null,
    keyTail: null,
  });
  return {
    desktop: {
      openExternal: h.openExternal,
      griffinClaude: {
        getDualStatus: vi.fn(async (): Promise<DualAiStatus> => ({ claude: status('claude'), gemini: status('gemini') })),
        setActiveConfig: vi.fn(async (c: { provider: string; enabled: boolean; freeTier: boolean }) => {
          h.order.push(`config:${c.provider}:${c.enabled ? 'on' : 'off'}:${c.freeTier ? 'free' : 'paid'}`);
          return null;
        }),
        setApiKey: vi.fn(async (_key: string, provider: 'claude' | 'gemini' = 'claude') => {
          h.order.push(`key:${provider}`);
          if (h.save) return { ...h.save, status: status(provider) };
          h.keys[provider] = true;
          return { ok: true, status: status(provider) };
        }),
        clearApiKey: vi.fn(async (provider: 'claude' | 'gemini' = 'claude') => {
          h.keys[provider] = false;
          return status(provider);
        }),
        setGeminiFreeTier: vi.fn(async (free: boolean) => {
          h.order.push(`tier:${free ? 'free' : 'paid'}`);
          return null;
        }),
      },
    },
    desktopSettingsKey: ['desktop', 'settings'],
  };
});

import { useGriffinTranslationSettings } from '@/griffin/lyrics/translationSettings';
import { ISSUER_URLS, openHttps } from './issuers';
import { removeAiKey, saveAiKey, refreshAiKeys, useAiKeys } from './aiKeys';
import { useGuide } from './guideStore';

// Made up, the right shape only.
const CLAUDE = `sk-ant-${'x'.repeat(40)}`;
const GEMINI = `AQ.${'y'.repeat(40)}`;
const settings = () => useGriffinTranslationSettings.getState();

beforeEach(async () => {
  localStorage.clear();
  h.keys = { claude: false, gemini: false };
  h.save = null;
  settings().reset();
  h.order = [];
  h.openExternal.mockClear();
  useGuide.setState({ aiSkipped: true });
  await refreshAiKeys();
});

describe('saving an AI key', () => {
  it('keeps the key first, then free or paid, then the AI, then turns it on', async () => {
    expect(await saveAiKey('gemini', GEMINI, false)).toBe('saved');
    expect(h.order).toEqual([
      'key:gemini',
      'tier:paid',
      'config:claude:off:paid',
      'config:gemini:off:paid',
      'config:gemini:on:paid',
    ]);
    expect(settings()).toMatchObject({ aiProvider: 'gemini', claudeEnabled: true, geminiFreeTier: false });
    expect(useAiKeys.getState()).toMatchObject({ claude: false, gemini: true });
    expect(useGuide.getState().aiSkipped).toBe(false);
  });

  it('leaves the free tier alone for Claude', async () => {
    expect(await saveAiKey('claude', CLAUDE, false)).toBe('saved');
    expect(h.order.some((step) => step.startsWith('tier'))).toBe(false);
    expect(settings()).toMatchObject({ aiProvider: 'claude', claudeEnabled: true, geminiFreeTier: true });
  });

  it.each([
    ['gemini', CLAUDE, 'other_provider'],
    ['claude', GEMINI, 'other_provider'],
    ['gemini', 'hello', 'format'],
    ['claude', 'sk-ant-', 'format'],
    ['claude', '', 'format'],
  ] as const)('sends nothing anywhere when the %s key is wrong', async (provider, raw, result) => {
    expect(await saveAiKey(provider, raw, true)).toBe(result);
    expect(h.order).toEqual([]);
    expect(settings()).toMatchObject({ aiProvider: 'claude', claudeEnabled: false });
  });

  it('changes no setting when secure storage fails', async () => {
    h.save = { ok: false, error: 'storage_unavailable' };
    expect(await saveAiKey('gemini', GEMINI, false)).toBe('storage');
    expect(settings()).toMatchObject({ aiProvider: 'claude', claudeEnabled: false, geminiFreeTier: true });
    expect(useGuide.getState().aiSkipped).toBe(true);
  });

  it('keeps the key out of storage, state and the console', async () => {
    const said = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    await saveAiKey('gemini', GEMINI, true);
    await saveAiKey('claude', CLAUDE, true);
    await saveAiKey('claude', GEMINI, true);
    const kept = JSON.stringify([{ ...localStorage }, { ...sessionStorage }, settings(), useGuide.getState(), useAiKeys.getState()]);
    expect(kept).not.toContain(CLAUDE.slice(7));
    expect(kept).not.toContain(GEMINI.slice(3));
    for (const spy of said) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});

describe('deleting an AI key', () => {
  it('turns AI off with the key in use, and only then', async () => {
    await saveAiKey('claude', CLAUDE, true);
    await saveAiKey('gemini', GEMINI, true);
    expect(await removeAiKey('claude')).toBe(true);
    expect(settings()).toMatchObject({ aiProvider: 'gemini', claudeEnabled: true });
    expect(await removeAiKey('gemini')).toBe(true);
    expect(settings().claudeEnabled).toBe(false);
  });
});

describe('the pages that issue keys', () => {
  it('are the providers’ own, over https', () => {
    expect(ISSUER_URLS).toEqual({
      gemini: 'https://aistudio.google.com/apikey',
      claudeBilling: 'https://platform.claude.com/settings/billing',
      claudeKeys: 'https://platform.claude.com/settings/keys',
    });
    for (const url of Object.values(ISSUER_URLS)) {
      expect(openHttps(url)).toBe(true);
      expect(h.openExternal).toHaveBeenLastCalledWith(url);
    }
  });

  it.each(['http://aistudio.google.com/apikey', 'javascript:alert(1)', 'file:///C:/x', 'mailto:a@b.c', 'aistudio.google.com', ''])(
    'never opens %s',
    (url) => {
      expect(openHttps(url)).toBe(false);
      expect(h.openExternal).not.toHaveBeenCalled();
    },
  );
});
