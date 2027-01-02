// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { en } from '@/i18n/en';
import { ko } from '@/i18n/ko';
import { sanitizeClaudeModelSetting } from './translationSettings';
import { CLAUDE_HAIKU, CLAUDE_SONNET, CLAUDE_SONNET_LEGACY } from './types';

describe('Claude Sonnet 5.6 renderer settings & copy', () => {
  it('migrates stored claude-sonnet-5-5 to claude-sonnet-5-6 and never falls back to Haiku', async () => {
    expect(CLAUDE_SONNET).toBe('claude-sonnet-5-6');
    expect(CLAUDE_SONNET_LEGACY).toBe('claude-sonnet-5-5');
    expect(sanitizeClaudeModelSetting('claude-sonnet-5-5')).toBe('claude-sonnet-5-6');
    expect(sanitizeClaudeModelSetting('claude-sonnet-5-6')).toBe('claude-sonnet-5-6');
    expect(sanitizeClaudeModelSetting('claude-haiku-5-5')).toBe(CLAUDE_HAIKU);
    expect(sanitizeClaudeModelSetting('unknown-model')).toBe(CLAUDE_HAIKU);

    localStorage.setItem(
      'griffin:lyrics-ai:v1',
      JSON.stringify({ claudeEnabled: true, aiProvider: 'claude', claudeModel: 'claude-sonnet-5-5' }),
    );
    vi.resetModules();
    const { useGriffinTranslationSettings } = await import('./translationSettings');
    expect(useGriffinTranslationSettings.getState().claudeModel).toBe('claude-sonnet-5-6');
  });

  /** beta.10 and older know Sonnet by 'claude-sonnet-5-5' alone and take any other name for Haiku. */
  it('keeps Sonnet under the name an older app knows, so going back to one does not turn it into Haiku', async () => {
    const kept = () => (JSON.parse(localStorage.getItem('griffin:lyrics-ai:v1') ?? '{}') as { claudeModel?: string }).claudeModel;
    // What beta.11 to beta.18 wrote, put right as the app starts.
    localStorage.setItem('griffin:lyrics-ai:v1', JSON.stringify({ claudeEnabled: true, claudeModel: 'claude-sonnet-5-6' }));
    vi.resetModules();
    const { useGriffinTranslationSettings } = await import('./translationSettings');
    const settings = () => useGriffinTranslationSettings.getState();
    expect(settings().claudeModel).toBe('claude-sonnet-5-6');
    expect(kept()).toBe('claude-sonnet-5-5');

    settings().setClaudeModel(CLAUDE_HAIKU);
    expect(kept()).toBe(CLAUDE_HAIKU);
    settings().setClaudeModel(CLAUDE_SONNET);
    expect(settings().claudeModel).toBe('claude-sonnet-5-6');
    expect(kept()).toBe('claude-sonnet-5-5');
  });

  it('displays Sonnet 5.6 in both Korean and English strings', () => {
    expect(ko['aiLyrics.modelSonnet']).toContain('Sonnet 5.6');
    expect(en['aiLyrics.modelSonnet']).toContain('Sonnet 5.6');
  });
});
