/**
 * TypeScript port of Griffin-Desktop `ClaudeDiagnostics.kt`.
 *
 * Keeps the last 50 Claude API request outcomes in a ring buffer on disk
 * (`claude_diagnostics_v1.json`) for troubleshooting. Strictly excludes API keys
 * and raw copyrighted lyric text.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type ClaudeFailure =
  | 'COOLDOWN'
  | 'BUDGET'
  | 'DAILY_BUDGET'
  | 'KEY_REJECTED'
  | 'NO_CREDIT'
  | 'RATE_LIMIT'
  | 'OVERLOADED'
  | 'SERVER_ERROR'
  | 'BAD_REQUEST'
  | 'MODEL_GONE'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'REFUSAL'
  | 'CUT_OFF'
  | 'LINE_MISMATCH'
  | 'BAD_ANSWER'
  | 'ERROR';

export const PURPOSE_TRANSLATE = 'translate';
export const PURPOSE_MEANING = 'meaning';
export const PURPOSE_ORIGINAL_NAME = 'original_name';
export const PURPOSE_READING = 'reading';
export const PURPOSE_BACKGROUND = 'background';
export const PURPOSE_FURIGANA = 'furigana';

export interface ClaudeDiagnosticsEntry {
  at: number;
  purpose: string;
  model: string;
  modelVersion?: string | null;
  failure: ClaudeFailure | null;
  httpCode: number | null;
  stopReason: string | null;
  elapsedMs: number;
  linesAsked: number | null;
  linesGot: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  searches: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  detail: string | null;
}

const MAX_ENTRIES = 50;

const ALLOWED_PURPOSES: ReadonlySet<string> = new Set([
  PURPOSE_TRANSLATE,
  PURPOSE_MEANING,
  PURPOSE_ORIGINAL_NAME,
  PURPOSE_READING,
  PURPOSE_BACKGROUND,
  PURPOSE_FURIGANA,
]);

const ALLOWED_FAILURES: ReadonlySet<ClaudeFailure> = new Set([
  'COOLDOWN',
  'BUDGET',
  'DAILY_BUDGET',
  'KEY_REJECTED',
  'NO_CREDIT',
  'RATE_LIMIT',
  'OVERLOADED',
  'SERVER_ERROR',
  'BAD_REQUEST',
  'MODEL_GONE',
  'TIMEOUT',
  'NETWORK',
  'REFUSAL',
  'CUT_OFF',
  'LINE_MISMATCH',
  'BAD_ANSWER',
  'ERROR',
]);

const ALLOWED_STOP_REASONS: ReadonlySet<string> = new Set([
  // Anthropic stop_reason values
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
  'schema_enforcement_failed',
  'model_context_window_exceeded',
  // Gemini finishReason & promptFeedback.blockReason values
  'STOP',
  'MAX_TOKENS',
  'SAFETY',
  'RECITATION',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'IMAGE_SAFETY',
  'OTHER',
  'MALFORMED_FUNCTION_CALL',
  'FINISH_REASON_UNSPECIFIED',
  'unknown_stop_reason',
]);

const ALLOWED_MODELS: ReadonlySet<string> = new Set([
  'claude-haiku-5-5',
  'claude-sonnet-5-6',
  // Historical Sonnet 5.5 entries preserved verbatim on disk load (never overwritten).
  'claude-sonnet-5-5',
  'gemini-3.5-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-helium',
  'gemini-4-neon',
  // Historical 2.5 Flash entries preserved verbatim on disk load (never overwritten).
  'gemini-2.5-flash',
]);

const SAFE_MODEL_VERSION_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;

export function sanitizeModelVersion(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_MODEL_VERSION_RE.test(trimmed)) return null;
  return trimmed;
}

const ALLOWED_DETAIL_LITERALS: ReadonlySet<string> = new Set([
  'every line blank',
  'declined_by_model',
  'no_text_block',
  'parse_exception',
  'background_unreadable',
  'meaning_fields_missing',
  'meaning_json_invalid',
  'invalid_json',
  'timeout',
  'network_type_error',
  'network_error',
  'redirect_blocked',
  'not sent: key_rejected',
  'not sent: monthly_budget_reached',
  'not sent: paid_tier_required',
  'refusal_other',
  'prompt_blocked',
  // Anthropic fixed error & refusal codes
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'request_too_large',
  'rate_limit_error',
  'api_error',
  'overloaded_error',
  'billing_error',
  'cyber',
  'bio',
  'safety',
  'copyright',
  'policy',
  'cryptanalysis',
  'schema_enforcement_failed',
  // Gemini gRPC error status & refusal literals
  'RESOURCE_EXHAUSTED',
  'PERMISSION_DENIED',
  'UNAUTHENTICATED',
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'UNAVAILABLE',
  'INTERNAL',
  'DEADLINE_EXCEEDED',
  'FAILED_PRECONDITION',
  'RECITATION',
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'IMAGE_SAFETY',
]);

const ALLOWED_DETAIL_PATTERNS: readonly RegExp[] = [
  /^not sent: cooldown_\d{1,6}s$/,
  /^http_\d{3}$/,
  /^same sentence on \d{1,6} lines for \d{1,6} different original lines$/,
  /^not a JSON object \(\d{1,7} chars\)$/,
  /^keyed answer missing \d{1,6} keys \(first: \d{1,6}(?:, \d{1,6}){0,4}\)$/,
  /^keyed answer: \d{1,6} values hold several lines, \d{1,6} are blank$/,
  /^(?:repaired: )?items=\d{1,6}, joined=\d{1,6}, out of range=\d{1,6}, missing=\d{1,6}$/,
  /^(?:repaired: )?items=\d{1,6}, line breaks inside=\d{1,6}, split=\d{1,6}$/,
  /^"translations" is (?:missing|string|number|boolean|object|undefined|bigint|symbol|function)$/,
];

/** Normalizes upstream `stop_reason` to a fixed safe enum/code, stripping arbitrary text (A2). */
export function sanitizeStopReason(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return ALLOWED_STOP_REASONS.has(trimmed) ? trimmed : 'unknown_stop_reason';
}

/** Keeps ONLY fixed internal diagnostic codes/templates, stripping all arbitrary upstream strings (A2). */
export function sanitizeDiagnosticDetail(detail: unknown): string | null {
  if (typeof detail !== 'string') return null;
  const trimmed = detail.trim();
  if (!trimmed) return null;
  if (ALLOWED_DETAIL_LITERALS.has(trimmed)) return trimmed;
  for (const pattern of ALLOWED_DETAIL_PATTERNS) {
    if (pattern.test(trimmed)) return trimmed;
  }
  return null;
}

function safeNonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const n = Math.trunc(value);
  return n >= 0 ? n : null;
}

function safeHttpCode(value: unknown): number | null {
  const n = safeNonNegInt(value);
  return n !== null && n >= 100 && n <= 599 ? n : null;
}

/** Reconstructs strictly allowlisted diagnostic fields on BOTH write and disk load (A2). */
export function reconstructDiagnosticsEntry(raw: unknown): ClaudeDiagnosticsEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  if (typeof src.at !== 'number' || !Number.isFinite(src.at) || src.at < 0) return null;

  const purpose = typeof src.purpose === 'string' && ALLOWED_PURPOSES.has(src.purpose) ? src.purpose : 'unknown';
  const model = typeof src.model === 'string' && ALLOWED_MODELS.has(src.model) ? src.model : 'unknown';
  const failure =
    typeof src.failure === 'string' && ALLOWED_FAILURES.has(src.failure as ClaudeFailure)
      ? (src.failure as ClaudeFailure)
      : null;

  const modelVersion = sanitizeModelVersion(src.modelVersion);

  return {
    at: Math.trunc(src.at),
    purpose,
    model,
    ...(modelVersion ? { modelVersion } : {}),
    failure,
    httpCode: safeHttpCode(src.httpCode),
    stopReason: sanitizeStopReason(src.stopReason),
    elapsedMs: safeNonNegInt(src.elapsedMs) ?? 0,
    linesAsked: safeNonNegInt(src.linesAsked),
    linesGot: safeNonNegInt(src.linesGot),
    inputTokens: safeNonNegInt(src.inputTokens),
    outputTokens: safeNonNegInt(src.outputTokens),
    searches: safeNonNegInt(src.searches),
    cacheRead: safeNonNegInt(src.cacheRead),
    cacheWrite: safeNonNegInt(src.cacheWrite),
    detail: sanitizeDiagnosticDetail(src.detail),
  };
}

export class ClaudeDiagnosticsLog {
  private readonly filePath: string | null;
  private entries: ClaudeDiagnosticsEntry[] = [];
  private loaded = false;

  constructor(filePath: string | null) {
    this.filePath = filePath;
  }

  list(): ClaudeDiagnosticsEntry[] {
    this.ensureLoaded();
    return this.entries.map((entry) => ({ ...entry }));
  }

  record(entry: ClaudeDiagnosticsEntry): void {
    this.ensureLoaded();
    const cleaned = reconstructDiagnosticsEntry(entry);
    if (!cleaned) return;
    this.entries = [cleaned, ...this.entries].slice(0, MAX_ENTRIES);
    this.save();
  }

  clear(): void {
    this.loaded = true;
    this.entries = [];
    this.save();
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
      if (Array.isArray(parsed)) {
        const disk: ClaudeDiagnosticsEntry[] = [];
        for (const item of parsed) {
          const clean = reconstructDiagnosticsEntry(item);
          if (clean) disk.push(clean);
        }
        this.entries = [...this.entries, ...disk].slice(0, MAX_ENTRIES);
      }
    } catch {
      // Ignore missing/unreadable log file.
    }
  }

  private save(): void {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(this.entries, null, 2), { mode: 0o600 });
      renameSync(tmpPath, this.filePath);
    } catch {
      // Never throw on diagnostics persistence failure.
    }
  }
}
