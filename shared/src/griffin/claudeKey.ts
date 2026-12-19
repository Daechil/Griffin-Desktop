/**
 * Shared Claude API key validation rules enforced identically across Main and Renderer.
 * Re-exported from `./aiKey` for full backward compatibility.
 */

export {
  CLAUDE_API_KEY_PREFIX,
  MAX_CLAUDE_API_KEY_CHARS,
  MIN_CLAUDE_API_KEY_CHARS,
  cleanClaudeApiKey,
  looksLikeClaudeKey,
  validateClaudeApiKey,
  type ClaudeApiKeyValidationError,
  type ClaudeApiKeyValidationResult,
} from './aiKey';
