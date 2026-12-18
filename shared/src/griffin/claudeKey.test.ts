import { describe, expect, it } from 'vitest';
import {
  CLAUDE_API_KEY_PREFIX,
  MAX_CLAUDE_API_KEY_CHARS,
  MIN_CLAUDE_API_KEY_CHARS,
  validateClaudeApiKey,
} from './claudeKey';

describe('validateClaudeApiKey', () => {
  it('accepts valid sk-ant- ASCII keys and trims outer whitespace', () => {
    expect(validateClaudeApiKey('sk-ant-api03-test-key-0000')).toEqual({
      ok: true,
      key: 'sk-ant-api03-test-key-0000',
    });
    expect(validateClaudeApiKey('  sk-ant-api03-test-key-0000 \n\t ')).toEqual({
      ok: true,
      key: 'sk-ant-api03-test-key-0000',
    });
    const exactMin = `${CLAUDE_API_KEY_PREFIX}${'a'.repeat(MIN_CLAUDE_API_KEY_CHARS - CLAUDE_API_KEY_PREFIX.length)}`;
    expect(validateClaudeApiKey(exactMin)).toEqual({ ok: true, key: exactMin });
  });

  it('rejects non-sk-ant- ASCII keys and too-short sk-ant- strings with invalid_prefix', () => {
    for (const bad of [
      'not-a-valid-anthropic-key-123',
      'sk-proj-openai-test-key-0000',
      'SK-ANT-UPPERCASE-KEY-0000',
      'sk-ant-',
      'sk-ant-12345',
      `${CLAUDE_API_KEY_PREFIX}${'a'.repeat(MIN_CLAUDE_API_KEY_CHARS - CLAUDE_API_KEY_PREFIX.length - 1)}`,
    ]) {
      expect(validateClaudeApiKey(bad)).toEqual({ ok: false, error: 'invalid_prefix' });
    }
  });

  it('rejects empty, non-ASCII, control chars, or internal whitespace with empty_or_invalid', () => {
    for (const bad of [
      null,
      undefined,
      123,
      '',
      '   \n\t ',
      '한글만붙여넣기😀',
      'sk-ant-valid-한글-123456',
      'sk-ant-part1 part2-0000',
      'sk-ant-tab\tseparated-0000',
      'sk-ant-line1\nline2-0000',
      'sk-ant-ctrl\x00key-0000',
    ]) {
      expect(validateClaudeApiKey(bad)).toEqual({ ok: false, error: 'empty_or_invalid' });
    }
  });

  it('rejects keys longer than MAX_CLAUDE_API_KEY_CHARS with too_long', () => {
    const oversized = `sk-ant-${'x'.repeat(MAX_CLAUDE_API_KEY_CHARS)}`;
    expect(validateClaudeApiKey(oversized)).toEqual({ ok: false, error: 'too_long' });
  });
});
