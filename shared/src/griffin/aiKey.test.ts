import { describe, expect, it } from 'vitest';
import {
  GEMINI_API_KEY_PREFIX,
  GEMINI_AQ_API_KEY_PREFIX,
  MAX_GEMINI_AIZA_API_KEY_CHARS,
  MAX_GEMINI_AQ_API_KEY_CHARS,
  MIN_GEMINI_API_KEY_CHARS,
  detectApiKeyProvider,
  looksLikeClaudeKey,
  looksLikeGeminiKey,
  maskApiKeyTail,
  validateAiApiKey,
  validateClaudeApiKey,
  validateGeminiApiKey,
} from './aiKey';

const VALID_CLAUDE_KEY = ['sk', 'ant', 'api03', 'test-key-000000000000'].join('-');
const VALID_GEMINI_KEY = `${GEMINI_API_KEY_PREFIX}SyDummyTestKey1234567890abcdef12345`;
const VALID_GEMINI_AQ_KEY = `AQ.Ab8RN6DummyAuthKey1234567890_${'x'.repeat(160)}_9876`;

describe('aiKey validation & cross-provider detection', () => {
  it('accepts valid Gemini AIza... (30..128) and AQ.... (30..512) ASCII keys and trims outer whitespace (P1-01)', () => {
    expect(validateGeminiApiKey(VALID_GEMINI_KEY)).toEqual({
      ok: true,
      key: VALID_GEMINI_KEY,
    });
    expect(validateGeminiApiKey(`  ${VALID_GEMINI_KEY} \n\t `)).toEqual({
      ok: true,
      key: VALID_GEMINI_KEY,
    });
    // New Google AI Studio AQ. auth key exceeding legacy 128-char cap is accepted cleanly
    expect(VALID_GEMINI_AQ_KEY.length).toBeGreaterThan(MAX_GEMINI_AIZA_API_KEY_CHARS);
    expect(validateGeminiApiKey(VALID_GEMINI_AQ_KEY)).toEqual({
      ok: true,
      key: VALID_GEMINI_AQ_KEY,
    });
    expect(validateGeminiApiKey(`  ${VALID_GEMINI_AQ_KEY}  `)).toEqual({
      ok: true,
      key: VALID_GEMINI_AQ_KEY,
    });

    const exactMinAiza = `${GEMINI_API_KEY_PREFIX}${'a'.repeat(MIN_GEMINI_API_KEY_CHARS - GEMINI_API_KEY_PREFIX.length)}`;
    const exactMaxAiza = `${GEMINI_API_KEY_PREFIX}${'b'.repeat(MAX_GEMINI_AIZA_API_KEY_CHARS - GEMINI_API_KEY_PREFIX.length)}`;
    const exactMinAq = `${GEMINI_AQ_API_KEY_PREFIX}${'c'.repeat(MIN_GEMINI_API_KEY_CHARS - GEMINI_AQ_API_KEY_PREFIX.length)}`;
    const exactMaxAq = `${GEMINI_AQ_API_KEY_PREFIX}${'d'.repeat(MAX_GEMINI_AQ_API_KEY_CHARS - GEMINI_AQ_API_KEY_PREFIX.length)}`;
    expect(validateGeminiApiKey(exactMinAiza)).toEqual({ ok: true, key: exactMinAiza });
    expect(validateGeminiApiKey(exactMaxAiza)).toEqual({ ok: true, key: exactMaxAiza });
    expect(validateGeminiApiKey(exactMinAq)).toEqual({ ok: true, key: exactMinAq });
    expect(validateGeminiApiKey(exactMaxAq)).toEqual({ ok: true, key: exactMaxAq });
    expect(looksLikeGeminiKey(VALID_GEMINI_KEY)).toBe(true);
    expect(looksLikeGeminiKey(VALID_GEMINI_AQ_KEY)).toBe(true);
    expect(looksLikeClaudeKey(VALID_CLAUDE_KEY)).toBe(true);
  });

  it('rejects too-short/non-Gemini keys with invalid_prefix and enforces 128-char AIza / 512-char AQ. limits (P1-01)', () => {
    for (const bad of [
      'not-a-gemini-key-12345678901234567890',
      'aizaSyLowercaseKey12345678901234567890',
      'aq.LowercaseKey12345678901234567890123',
      `${GEMINI_API_KEY_PREFIX}Short123456`,
      'AQ.Short123456',
      `${GEMINI_API_KEY_PREFIX}${'x'.repeat(MIN_GEMINI_API_KEY_CHARS - GEMINI_API_KEY_PREFIX.length - 1)}`,
      `${GEMINI_AQ_API_KEY_PREFIX}${'x'.repeat(MIN_GEMINI_API_KEY_CHARS - GEMINI_AQ_API_KEY_PREFIX.length - 1)}`,
    ]) {
      expect(validateGeminiApiKey(bad)).toEqual({ ok: false, error: 'invalid_prefix' });
    }

    const tooLongAiza = `${GEMINI_API_KEY_PREFIX}${'x'.repeat(MAX_GEMINI_AIZA_API_KEY_CHARS - GEMINI_API_KEY_PREFIX.length + 1)}`;
    const tooLongAq = `${GEMINI_AQ_API_KEY_PREFIX}${'x'.repeat(MAX_GEMINI_AQ_API_KEY_CHARS - GEMINI_AQ_API_KEY_PREFIX.length + 1)}`;
    expect(validateGeminiApiKey(tooLongAiza)).toEqual({ ok: false, error: 'too_long' });
    expect(validateGeminiApiKey(tooLongAq)).toEqual({ ok: false, error: 'too_long' });
  });

  it('detects cross-provider misentry (AIza and AQ. in Claude field, sk-ant- in Gemini field) (P1-01)', () => {
    expect(validateClaudeApiKey(VALID_GEMINI_KEY)).toEqual({
      ok: false,
      error: 'wrong_provider_gemini',
    });
    expect(validateClaudeApiKey(VALID_GEMINI_AQ_KEY)).toEqual({
      ok: false,
      error: 'wrong_provider_gemini',
    });
    expect(validateAiApiKey('claude', VALID_GEMINI_KEY)).toEqual({
      ok: false,
      error: 'wrong_provider_gemini',
    });
    expect(validateAiApiKey('claude', VALID_GEMINI_AQ_KEY)).toEqual({
      ok: false,
      error: 'wrong_provider_gemini',
    });

    expect(validateGeminiApiKey(VALID_CLAUDE_KEY)).toEqual({
      ok: false,
      error: 'wrong_provider_claude',
    });
    expect(validateAiApiKey('gemini', VALID_CLAUDE_KEY)).toEqual({
      ok: false,
      error: 'wrong_provider_claude',
    });

    // Even a long Claude key (>128 chars, <=512 chars) pasted into Gemini triggers wrong_provider_claude
    const longClaudeKey = `${['sk', 'ant', 'api03'].join('-')}-${'k'.repeat(160)}`;
    expect(validateGeminiApiKey(longClaudeKey)).toEqual({
      ok: false,
      error: 'wrong_provider_claude',
    });
  });

  it('rejects empty, non-ASCII, control chars, or internal whitespace for Gemini AIza and AQ. keys', () => {
    for (const bad of [
      null,
      undefined,
      42,
      '',
      '   \t\n ',
      `${GEMINI_API_KEY_PREFIX}SyValidPrefixWith한글12345678901234`,
      `${GEMINI_API_KEY_PREFIX}SyPart1 Part212345678901234567890`,
      `${GEMINI_API_KEY_PREFIX}SyTab\tSeparated123456789012345678`,
      `${GEMINI_API_KEY_PREFIX}SyCtrl\x00Char12345678901234567890`,
      'AQ.ValidPrefixWith한글12345678901234567',
      'AQ.Part1 Part2123456789012345678901234',
      'AQ.Ctrl\x00Char1234567890123456789012345',
    ]) {
      expect(validateGeminiApiKey(bad)).toEqual({ ok: false, error: 'empty_or_invalid' });
    }
  });

  it('detects provider for AIza and AQ. keys and masks only the last 4 characters safely', () => {
    expect(detectApiKeyProvider(VALID_CLAUDE_KEY)).toBe('claude');
    expect(detectApiKeyProvider(VALID_GEMINI_KEY)).toBe('gemini');
    expect(detectApiKeyProvider(VALID_GEMINI_AQ_KEY)).toBe('gemini');
    expect(detectApiKeyProvider('random-invalid-string')).toBeNull();

    const tail = maskApiKeyTail(VALID_GEMINI_KEY);
    expect(tail).toBe('••••2345');
    expect(tail).not.toContain('AIza');
    const aqTail = maskApiKeyTail(VALID_GEMINI_AQ_KEY);
    expect(aqTail).toBe('••••9876');
    expect(aqTail).not.toContain('AQ.');
    expect(maskApiKeyTail('short')).toBeNull();
  });
});
