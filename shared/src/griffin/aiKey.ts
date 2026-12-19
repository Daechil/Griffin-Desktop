/**
 * Shared AI API key validation rules enforced identically across Main and Renderer.
 * Supports single-choice Claude (`sk-ant-...`) and Gemini (`AIza...` legacy or `AQ....` AI Studio auth)
 * providers with unified cross-provider misentry detection.
 */

export type AiProviderId = 'claude' | 'gemini';
export const DEFAULT_AI_PROVIDER: AiProviderId = 'claude';

export const CLAUDE_API_KEY_PREFIX = 'sk-ant-';
export const MIN_CLAUDE_API_KEY_CHARS = 16;
export const MAX_CLAUDE_API_KEY_CHARS = 512;

export const GEMINI_API_KEY_PREFIX = 'AIza';
export const GEMINI_AQ_API_KEY_PREFIX = 'AQ.';
export const MIN_GEMINI_API_KEY_CHARS = 30;
export const MAX_GEMINI_AIZA_API_KEY_CHARS = 128;
export const MAX_GEMINI_AQ_API_KEY_CHARS = 512;
export const MAX_GEMINI_API_KEY_CHARS = MAX_GEMINI_AQ_API_KEY_CHARS;

export type ClaudeApiKeyValidationError =
  | 'empty_or_invalid'
  | 'invalid_prefix'
  | 'too_long'
  | 'wrong_provider_gemini';

export type GeminiApiKeyValidationError =
  | 'empty_or_invalid'
  | 'invalid_prefix'
  | 'too_long'
  | 'wrong_provider_claude';

export type AiApiKeyValidationError =
  | 'empty_or_invalid'
  | 'invalid_prefix'
  | 'too_long'
  | 'wrong_provider_gemini'
  | 'wrong_provider_claude';

export type ClaudeApiKeyValidationResult =
  | { ok: true; key: string }
  | { ok: false; error: ClaudeApiKeyValidationError };

export type GeminiApiKeyValidationResult =
  | { ok: true; key: string }
  | { ok: false; error: GeminiApiKeyValidationError };

export type AiApiKeyValidationResult =
  | { ok: true; key: string }
  | { ok: false; error: AiApiKeyValidationError };

export function isAiProviderId(value: unknown): value is AiProviderId {
  return value === 'claude' || value === 'gemini';
}

export function normalizeAiProviderId(value: unknown): AiProviderId {
  return value === 'gemini' ? 'gemini' : 'claude';
}

/** Keeps only printable ASCII characters valid in an HTTP header (`!`..`~`). */
export function cleanApiKeyChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x21 && code <= 0x7e) out += raw[i];
  }
  return out;
}

/** Backward-compatible alias for `cleanApiKeyChars`. */
export function cleanClaudeApiKey(raw: string): string {
  return cleanApiKeyChars(raw);
}

/** Returns true if a cleaned key starts with a recognized Gemini prefix (`AIza` or `AQ.`). */
export function hasGeminiKeyPrefix(cleaned: string): boolean {
  return cleaned.startsWith(GEMINI_API_KEY_PREFIX) || cleaned.startsWith(GEMINI_AQ_API_KEY_PREFIX);
}

/**
 * Single unified validator for Gemini key formats:
 * - Legacy Google API keys: `AIza...` (30..128 printable ASCII chars)
 * - Google AI Studio auth keys: `AQ....` (30..512 printable ASCII chars)
 */
function classifyCleanedGeminiKey(cleaned: string): 'valid' | 'too_long' | 'invalid_prefix' {
  if (!hasGeminiKeyPrefix(cleaned)) return 'invalid_prefix';
  const maxChars = cleaned.startsWith(GEMINI_AQ_API_KEY_PREFIX)
    ? MAX_GEMINI_AQ_API_KEY_CHARS
    : MAX_GEMINI_AIZA_API_KEY_CHARS;
  if (cleaned.length > maxChars) return 'too_long';
  if (cleaned.length < MIN_GEMINI_API_KEY_CHARS) return 'invalid_prefix';
  return 'valid';
}

/** Returns true if the input has a valid Claude API key format (`sk-ant-...`). */
export function looksLikeClaudeKey(raw: unknown): boolean {
  return validateClaudeApiKey(raw).ok;
}

/** Returns true if the input has a valid Gemini API key format (`AIza...` 30..128 or `AQ....` 30..512 printable ASCII chars). */
export function looksLikeGeminiKey(raw: unknown): boolean {
  return validateGeminiApiKey(raw).ok;
}

/** Detects which provider an API key appears to belong to based on its prefix & shape. */
export function detectApiKeyProvider(raw: unknown): AiProviderId | null {
  if (validateClaudeApiKey(raw).ok) return 'claude';
  if (validateGeminiApiKey(raw).ok) return 'gemini';
  return null;
}

/**
 * Returns a renderer-safe masked tail hint (last 4 chars only, e.g. `••••1234`),
 * or `null` if the key is empty or too short to safely mask.
 */
export function maskApiKeyTail(key: string): string | null {
  const cleaned = cleanApiKeyChars(key.trim());
  if (cleaned.length < 12) return null;
  return `••••${cleaned.slice(-4)}`;
}

/**
 * Validates a user-entered Claude API key:
 * - Outer whitespace is trimmed; internal whitespace, control chars, or non-ASCII chars are rejected.
 * - Detects Gemini (`AIza...` or `AQ....`) keys pasted by mistake (`wrong_provider_gemini`).
 * - Must start with `sk-ant-` and satisfy length bounds (`16..512` chars).
 */
export function validateClaudeApiKey(rawKey: unknown): ClaudeApiKeyValidationResult {
  if (typeof rawKey !== 'string') {
    return { ok: false, error: 'empty_or_invalid' };
  }
  const trimmed = rawKey.trim();
  const cleaned = cleanApiKeyChars(trimmed);
  if (!cleaned || cleaned !== trimmed) {
    if (rawKey.length > MAX_CLAUDE_API_KEY_CHARS) return { ok: false, error: 'too_long' };
    return { ok: false, error: 'empty_or_invalid' };
  }
  if (hasGeminiKeyPrefix(cleaned)) {
    return { ok: false, error: 'wrong_provider_gemini' };
  }
  if (cleaned.length > MAX_CLAUDE_API_KEY_CHARS) {
    return { ok: false, error: 'too_long' };
  }
  if (!cleaned.startsWith(CLAUDE_API_KEY_PREFIX) || cleaned.length < MIN_CLAUDE_API_KEY_CHARS) {
    return { ok: false, error: 'invalid_prefix' };
  }
  return { ok: true, key: cleaned };
}

/**
 * Validates a user-entered Gemini API key:
 * - Outer whitespace is trimmed; internal whitespace, control chars, or non-ASCII chars are rejected.
 * - Detects Claude (`sk-ant-...`) keys pasted by mistake (`wrong_provider_claude`).
 * - Accepts `AIza...` (30..128 chars) and Google AI Studio `AQ....` (30..512 chars).
 */
export function validateGeminiApiKey(rawKey: unknown): GeminiApiKeyValidationResult {
  if (typeof rawKey !== 'string') {
    return { ok: false, error: 'empty_or_invalid' };
  }
  const trimmed = rawKey.trim();
  const cleaned = cleanApiKeyChars(trimmed);
  if (!cleaned || cleaned !== trimmed) {
    if (rawKey.length > MAX_GEMINI_AQ_API_KEY_CHARS) return { ok: false, error: 'too_long' };
    return { ok: false, error: 'empty_or_invalid' };
  }
  if (cleaned.startsWith(CLAUDE_API_KEY_PREFIX)) {
    return { ok: false, error: 'wrong_provider_claude' };
  }
  const shape = classifyCleanedGeminiKey(cleaned);
  if (shape !== 'valid') {
    return { ok: false, error: shape };
  }
  return { ok: true, key: cleaned };
}

/** Validates an API key for the selected AI provider (`claude` or `gemini`). */
export function validateAiApiKey(provider: AiProviderId, rawKey: unknown): AiApiKeyValidationResult {
  return provider === 'gemini' ? validateGeminiApiKey(rawKey) : validateClaudeApiKey(rawKey);
}
