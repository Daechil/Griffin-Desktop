/**
 * Shared Claude API key validation rules enforced identically across Main and Renderer.
 * Mirrors Android's `ClaudeKeyCheck.looksLikeClaudeKey` (`sk-ant-` prefix + printable ASCII bounds).
 */

export const CLAUDE_API_KEY_PREFIX = 'sk-ant-';
export const MIN_CLAUDE_API_KEY_CHARS = 16;
export const MAX_CLAUDE_API_KEY_CHARS = 512;

export type ClaudeApiKeyValidationError = 'empty_or_invalid' | 'invalid_prefix' | 'too_long';

export type ClaudeApiKeyValidationResult =
  | { ok: true; key: string }
  | { ok: false; error: ClaudeApiKeyValidationError };

/** Keeps only printable ASCII characters valid in an HTTP header (`!`..`~`). */
export function cleanClaudeApiKey(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x21 && code <= 0x7e) out += raw[i];
  }
  return out;
}

/**
 * Validates a user-entered Claude API key:
 * - Outer whitespace is trimmed; internal whitespace, control chars, or non-ASCII chars are rejected.
 * - Must start with `sk-ant-` and satisfy reasonable length bounds (`16..512` chars).
 */
export function validateClaudeApiKey(rawKey: unknown): ClaudeApiKeyValidationResult {
  if (typeof rawKey !== 'string') {
    return { ok: false, error: 'empty_or_invalid' };
  }
  if (rawKey.length > MAX_CLAUDE_API_KEY_CHARS) {
    return { ok: false, error: 'too_long' };
  }
  const trimmed = rawKey.trim();
  const cleaned = cleanClaudeApiKey(trimmed);
  if (!cleaned || cleaned !== trimmed) {
    return { ok: false, error: 'empty_or_invalid' };
  }
  if (!cleaned.startsWith(CLAUDE_API_KEY_PREFIX) || cleaned.length < MIN_CLAUDE_API_KEY_CHARS) {
    return { ok: false, error: 'invalid_prefix' };
  }
  return { ok: true, key: cleaned };
}
