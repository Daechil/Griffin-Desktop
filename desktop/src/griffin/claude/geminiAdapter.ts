/**
 * Google Gemini REST adapter (`generateContent`) for Griffin-Desktop Main proxy.
 *
 * Security invariants:
 * - HTTPS-only fixed origin (`https://generativelanguage.googleapis.com`) and strict
 *   fixed model allowlist (`gemini-3.5-flash-lite`, `gemini-2.5-flash-lite`, `gemini-helium`,
 *   `gemini-4-neon`) prevent URL injection.
 * - API key is sent strictly via the `x-goog-api-key` header (NEVER `?key=` query string).
 * - `redirect: 'manual'` blocks 3xx redirects so the API key is never forwarded elsewhere.
 * - Diagnostics codes use a strict gRPC/stopReason/modelVersion allowlist; raw upstream errors are never stored.
 * - Grounding sources accept ONLY strictly validated public HTTPS hostnames; arbitrary titles and
 *   model-generated freeform `sources` are never trusted.
 */

import {
  PURPOSE_BACKGROUND,
  PURPOSE_FURIGANA,
  PURPOSE_MEANING,
  PURPOSE_ORIGINAL_NAME,
  PURPOSE_READING,
  sanitizeModelVersion,
  sanitizeStopReason,
} from './claudeDiagnostics';
import {
  GEMINI_35_FLASH_LITE,
  GEMINI_4_NEON,
  GEMINI_FLASH_LITE,
  GEMINI_HELIUM,
  GEMINI_LEGACY_25_FLASH,
  billsGeminiSearchPerQuery,
  isGemini35PricingModel,
  isGemini4PricingModel,
} from './claudeUsage';

export { GEMINI_35_FLASH_LITE, GEMINI_4_NEON, GEMINI_FLASH_LITE, GEMINI_HELIUM, GEMINI_LEGACY_25_FLASH };

export type GeminiModelId =
  | typeof GEMINI_35_FLASH_LITE
  | typeof GEMINI_FLASH_LITE
  | typeof GEMINI_HELIUM
  | typeof GEMINI_4_NEON;

export const ALLOWED_GEMINI_MODELS = new Set<GeminiModelId>([
  GEMINI_35_FLASH_LITE,
  GEMINI_FLASH_LITE,
  GEMINI_HELIUM,
  GEMINI_4_NEON,
]);
/** Largest `maxOutputTokens` (thinking included) one Gemini 4 request accepts. */
const GEMINI_4_MAX_OUTPUT_TOKENS = 65_536;
export const GEMINI_API_ORIGIN = 'https://generativelanguage.googleapis.com';

const SAFETY_CATEGORIES = [
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
] as const;

export const GEMINI_REFUSAL_FINISH_REASONS: ReadonlySet<string> = new Set([
  'RECITATION',
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'IMAGE_SAFETY',
]);

const ALLOWED_GRPC_STATUSES: ReadonlySet<string> = new Set([
  'RESOURCE_EXHAUSTED',
  'PERMISSION_DENIED',
  'UNAUTHENTICATED',
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'UNAVAILABLE',
  'INTERNAL',
  'DEADLINE_EXCEEDED',
  'FAILED_PRECONDITION',
]);

export const GEMINI_BACKOFF_MS = [15_000, 30_000, 60_000] as const;
const MIN_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 300_000;
const MAX_RETRY_DELAY_SECS = MAX_RETRY_DELAY_MS / 1_000;
const MAX_SAFE_RETRY_SECS = Math.floor(Number.MAX_SAFE_INTEGER / 1_000);
const RETRY_DURATION_RE = /^(\d+(?:\.\d+)?)s$/;
const MESSAGE_RETRY_RE = /retry\s+in\s+(\d+(?:\.\d+)?)s/i;

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_ALPHA_RE = /^[a-z]{2,63}$/;
const TLD_PUNYCODE_RE = /^xn--[a-z0-9-]{2,59}$/;
const IPV4_RE = /^\d+(?:\.\d+){3}$/;

const MONTHS_INDEX: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

// RFC 9110 §5.6.7 HTTP-date formats: IMF-fixdate, obsolete RFC 850, and ANSI C asctime()
const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

export interface GeminiResponseMeta {
  modelVersion: string | null;
  stopReason: string | null;
  refusalCategory: string | null;
  isRefusal: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  thoughtsTokens: number | null;
  searches: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  groundingDomains: string[];
}

export function isGemini35Model(model: string): boolean {
  return isGemini35PricingModel(model);
}

/** Google Search grounding needs the paid tier on Gemini 3.5 and 4; Gemini 2.5 also offers it on the free tier. */
export function geminiGroundingAvailable(model: string, freeTier: boolean): boolean {
  return !freeTier || !billsGeminiSearchPerQuery(model);
}

export function isAllowedGeminiModel(value: unknown): value is GeminiModelId {
  return typeof value === 'string' && ALLOWED_GEMINI_MODELS.has(value as GeminiModelId);
}

/**
 * Returns `model` if it is in `ALLOWED_GEMINI_MODELS`.
 * Legacy saved `gemini-2.5-flash` (auto-routed by Google since 2026-12-01) and unknown
 * values migrate safely to `gemini-3.5-flash-lite`.
 */
export function sanitizeGeminiModel(model?: string | null): GeminiModelId {
  const trimmed = model?.trim();
  if (!trimmed || trimmed === GEMINI_LEGACY_25_FLASH) return GEMINI_35_FLASH_LITE;
  return isAllowedGeminiModel(trimmed) ? trimmed : GEMINI_35_FLASH_LITE;
}

/**
 * Builds the strict HTTPS `generateContent` URL for an allowlisted model.
 * Never includes `?key=` query parameters.
 */
export function buildGeminiEndpoint(model: string): string {
  if (!isAllowedGeminiModel(model)) {
    throw new Error(`Unsupported Gemini model: ${String(model)}`);
  }
  return `${GEMINI_API_ORIGIN}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

/**
 * Recursively converts a standard JSON Schema into a Gemini `responseSchema`
 * by stripping all `additionalProperties` keys inside nested objects and arrays.
 */
export function toGeminiResponseSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return stripAdditionalProperties(schema) as Record<string, unknown>;
}

function stripAdditionalProperties(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => stripAdditionalProperties(item));
  }
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === 'additionalProperties') continue;
      out[k] = stripAdditionalProperties(v);
    }
    return out;
  }
  return node;
}

/** Thinking level (`MINIMAL` | `LOW`) for Gemini 3.5 and 4 models. Neon rejects `MINIMAL`. */
export function thinkingLevelFor(purpose: string, model?: GeminiModelId): 'MINIMAL' | 'LOW' {
  if (model === GEMINI_4_NEON) return 'LOW';
  switch (purpose) {
    case PURPOSE_ORIGINAL_NAME:
    case PURPOSE_READING:
      return 'MINIMAL';
    default:
      return 'LOW';
  }
}

/** Thinking budget (`thinkingBudget`) for legacy Gemini 2.5 models (`gemini-2.5-flash-lite`). */
export function thinkingBudgetFor(purpose: string, model: GeminiModelId): number {
  switch (purpose) {
    case PURPOSE_ORIGINAL_NAME:
      return 0;
    case PURPOSE_READING:
      return model === GEMINI_FLASH_LITE ? 0 : 512;
    default:
      return model === GEMINI_FLASH_LITE ? 512 : 1_024;
  }
}

export function temperatureFor(purpose: string): number {
  switch (purpose) {
    case PURPOSE_ORIGINAL_NAME:
      return 0.0;
    case PURPOSE_FURIGANA:
    case PURPOSE_READING:
      return 0.1;
    case PURPOSE_BACKGROUND:
      return 0.2;
    case PURPOSE_MEANING:
      return 0.4;
    default:
      return 0.3;
  }
}

export function buildGeminiRequestBody(opts: {
  purpose: string;
  model: GeminiModelId;
  system: string;
  input: string;
  schema?: Record<string, unknown> | null;
  maxOutputTokens: number;
  useGoogleSearch?: boolean;
  includeResponseSchema?: boolean;
}): Record<string, unknown> {
  const is4 = isGemini4PricingModel(opts.model);
  const usesThinkingLevel = is4 || isGemini35Model(opts.model);
  const thinkingLevel = usesThinkingLevel ? thinkingLevelFor(opts.purpose, opts.model) : null;
  const thinkingBudget = usesThinkingLevel ? 0 : thinkingBudgetFor(opts.purpose, opts.model);
  const thinkingHeadroom = usesThinkingLevel
    ? thinkingLevel === 'MINIMAL'
      ? 0
      : is4
        ? 4_096
        : 1_024
    : thinkingBudget;
  // Reserve headroom on top of thinking so JSON answers are not cut off.
  const withHeadroom = Math.max(opts.maxOutputTokens, opts.maxOutputTokens + thinkingHeadroom);
  const effectiveMaxOutputTokens = is4 ? Math.min(GEMINI_4_MAX_OUTPUT_TOKENS, withHeadroom) : withHeadroom;

  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: effectiveMaxOutputTokens,
    // Gemini 4 ignores or rejects sampling parameters.
    ...(is4 ? {} : { temperature: temperatureFor(opts.purpose) }),
    thinkingConfig: usesThinkingLevel ? { thinkingLevel } : { thinkingBudget },
  };

  if (opts.includeResponseSchema !== false && opts.schema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = toGeminiResponseSchema(opts.schema);
  }

  return {
    systemInstruction: {
      parts: [{ text: opts.system }],
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: opts.input }],
      },
    ],
    safetySettings: SAFETY_CATEGORIES.map((category) => ({
      category,
      threshold: 'BLOCK_NONE',
    })),
    ...(opts.useGoogleSearch ? { tools: [{ google_search: {} }] } : {}),
    generationConfig,
  };
}

export function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  return trimmed
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/, '')
    .replace(/\s*```$/, '')
    .trim();
}

/**
 * Extracts candidate answer text from a Gemini `generateContent` JSON body.
 * Strictly filters out thinking parts (`part.thought === true`) to protect JSON parsing.
 */
export function extractGeminiText(bodyText: string): string | null {
  try {
    const root = JSON.parse(bodyText) as Record<string, unknown>;
    const candidates = Array.isArray(root.candidates) ? root.candidates : null;
    const first = candidates && candidates[0] && typeof candidates[0] === 'object'
      ? (candidates[0] as Record<string, unknown>)
      : null;
    const content = first?.content && typeof first.content === 'object'
      ? (first.content as Record<string, unknown>)
      : null;
    const parts = Array.isArray(content?.parts) ? content.parts : null;
    if (!parts) return null;

    const texts: string[] = [];
    for (const part of parts) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
      const rec = part as Record<string, unknown>;
      if (rec.thought === true) continue;
      if (typeof rec.text === 'string') texts.push(rec.text);
    }

    const joined = stripCodeFences(texts.join(''));
    return joined.length > 0 ? joined : null;
  } catch {
    return null;
  }
}

export function normalizeSourceHost(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, '').replace(/\/+$/, '');
}

/**
 * Strict public DNS hostname validator (P1-08):
 * Accepts ONLY syntactically valid public hostnames (never arbitrary sentences, paths,
 * schemes, non-ASCII lyric text, `localhost`, IP literals, or `vertexaisearch.cloud.google.com`).
 */
export function isValidPublicHostname(raw: string): boolean {
  const host = normalizeSourceHost(raw);
  if (host.length < 4 || host.length > 253) return false;
  for (let i = 0; i < host.length; i++) {
    const code = host.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) return false;
    const ch = host[i]!;
    if (ch === '/' || ch === '?' || ch === '#' || ch === ':' || ch === '@' || ch === '\\') return false;
  }
  if (
    host === 'vertexaisearch.cloud.google.com' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    IPV4_RE.test(host)
  ) {
    return false;
  }
  const labels = host.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return false;
  }
  const tld = labels[labels.length - 1]!;
  return TLD_ALPHA_RE.test(tld) || TLD_PUNYCODE_RE.test(tld);
}

/** Sanitizes a list of stored/extracted source hostnames, keeping only strictly verified public hosts. */
export function sanitizeVerifiedSourceHosts(sources: readonly unknown[], limit = 6): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of sources) {
    if (typeof raw !== 'string') continue;
    const host = normalizeSourceHost(raw);
    if (!isValidPublicHostname(host) || seen.has(host)) continue;
    seen.add(host);
    out.push(host);
    if (out.length >= limit) break;
  }
  return out;
}

function extractVerifiedGroundingHost(uri: string, title: string): string | null {
  const trimmedUri = uri.trim();
  if (!trimmedUri) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmedUri);
  } catch {
    return null;
  }
  // Strictly require HTTPS URLs from grounding chunks.
  if (parsed.protocol !== 'https:') return null;

  const uriHost = normalizeSourceHost(parsed.hostname);
  // Real non-redirect HTTPS URL host always takes precedence over `web.title`.
  if (uriHost !== 'vertexaisearch.cloud.google.com') {
    return isValidPublicHostname(uriHost) ? uriHost : null;
  }

  // Unverifiable Vertex redirect URL: reject arbitrary titles/sentences; accept ONLY a bare valid hostname.
  const trimmedTitle = title.trim();
  if (!trimmedTitle) return null;
  const candidateHost = normalizeSourceHost(trimmedTitle);
  return isValidPublicHostname(candidateHost) ? candidateHost : null;
}

/** Extracts strictly verified, deduplicated HTTPS source hostnames from `groundingMetadata.groundingChunks`. */
export function parseGroundingDomains(grounding: unknown): string[] {
  if (!grounding || typeof grounding !== 'object' || Array.isArray(grounding)) return [];
  const chunks = (grounding as Record<string, unknown>).groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const seen = new Set<string>();
  const domains: string[] = [];
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) continue;
    const web = (chunk as Record<string, unknown>).web;
    if (!web || typeof web !== 'object' || Array.isArray(web)) continue;
    const webObj = web as Record<string, unknown>;
    const title = typeof webObj.title === 'string' ? webObj.title : '';
    const uri = typeof webObj.uri === 'string' ? webObj.uri : '';
    const domain = extractVerifiedGroundingHost(uri, title);
    if (domain && !seen.has(domain)) {
      seen.add(domain);
      domains.push(domain);
      if (domains.length >= 6) break;
    }
  }
  return domains;
}

export function extractGeminiResponseMeta(
  bodyText: string,
  requestedModel: string = GEMINI_35_FLASH_LITE,
): GeminiResponseMeta {
  try {
    const root = JSON.parse(bodyText) as Record<string, unknown>;
    const modelVersion = sanitizeModelVersion(root.modelVersion);
    const promptFeedback =
      root.promptFeedback && typeof root.promptFeedback === 'object'
        ? (root.promptFeedback as Record<string, unknown>)
        : null;
    const rawPromptBlock =
      typeof promptFeedback?.blockReason === 'string' && promptFeedback.blockReason.trim().length > 0
        ? promptFeedback.blockReason.trim()
        : null;

    const candidates = Array.isArray(root.candidates) ? root.candidates : null;
    const first =
      candidates && candidates[0] && typeof candidates[0] === 'object'
        ? (candidates[0] as Record<string, unknown>)
        : null;
    const rawFinishReason =
      typeof first?.finishReason === 'string' && first.finishReason.trim().length > 0
        ? first.finishReason.trim()
        : null;

    const usage =
      root.usageMetadata && typeof root.usageMetadata === 'object'
        ? (root.usageMetadata as Record<string, unknown>)
        : null;
    const grounding =
      first?.groundingMetadata && typeof first.groundingMetadata === 'object'
        ? (first.groundingMetadata as Record<string, unknown>)
        : null;

    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const groundingDomains = parseGroundingDomains(grounding);

    // Count distinct non-empty search queries observed in groundingMetadata.
    const distinctQueries = new Set<string>();
    if (Array.isArray(grounding?.webSearchQueries)) {
      for (const q of grounding.webSearchQueries) {
        if (typeof q !== 'string') continue;
        const clean = q.trim();
        if (clean.length > 0) distinctQueries.add(clean.toLowerCase());
      }
    }

    const effectiveModel = modelVersion ?? requestedModel;
    // Gemini 3.5 and 4 bill per distinct search query ($14 / 1,000 queries);
    // Gemini 2.5 Flash-Lite bills at most 1 grounded prompt per request ($35 / 1,000 prompts).
    let searches: number | null = null;
    if (distinctQueries.size > 0 || groundingDomains.length > 0) {
      const perQuery = billsGeminiSearchPerQuery(effectiveModel) || isGemini4PricingModel(requestedModel);
      searches = perQuery ? (distinctQueries.size > 0 ? distinctQueries.size : 1) : 1;
    }

    const isPromptBlocked = rawPromptBlock !== null;
    const isFinishRefusal = rawFinishReason !== null && GEMINI_REFUSAL_FINISH_REASONS.has(rawFinishReason);
    const isRefusal = isPromptBlocked || isFinishRefusal;
    const refusalCategory = isPromptBlocked
      ? GEMINI_REFUSAL_FINISH_REASONS.has(rawPromptBlock)
        ? rawPromptBlock
        : 'prompt_blocked'
      : isFinishRefusal
        ? rawFinishReason
        : null;

    return {
      modelVersion,
      stopReason: sanitizeStopReason(rawPromptBlock ?? rawFinishReason),
      refusalCategory,
      isRefusal,
      inputTokens: num(usage?.promptTokenCount),
      outputTokens: num(usage?.candidatesTokenCount),
      thoughtsTokens: num(usage?.thoughtsTokenCount),
      searches,
      cacheRead: num(usage?.cachedContentTokenCount),
      cacheWrite: null,
      groundingDomains,
    };
  } catch {
    return {
      modelVersion: null,
      stopReason: null,
      refusalCategory: null,
      isRefusal: false,
      inputTokens: null,
      outputTokens: null,
      thoughtsTokens: null,
      searches: null,
      cacheRead: null,
      cacheWrite: null,
      groundingDomains: [],
    };
  }
}

function validateUtcDateParts(
  year: number,
  monthIdx: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | null {
  if (hour > 23 || minute > 59 || second > 59 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, monthIdx, day, hour, minute, second);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== monthIdx ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== minute ||
    d.getUTCSeconds() !== second
  ) {
    return null;
  }
  return ms;
}

/**
 * Strict RFC 9110 §5.6.7 HTTP-date parser.
 * Rejects signed numbers (`-1`, `+5`), ISO-8601 strings, and invalid calendar dates.
 */
export function parseStrictHttpDateMs(raw: string): number | null {
  const trimmed = raw.trim();
  const imf = IMF_FIXDATE_RE.exec(trimmed);
  if (imf) {
    const day = Number(imf[1]);
    const monthIdx = MONTHS_INDEX[imf[2]!];
    const year = Number(imf[3]);
    const hour = Number(imf[4]);
    const minute = Number(imf[5]);
    const second = Number(imf[6]);
    if (monthIdx === undefined) return null;
    return validateUtcDateParts(year, monthIdx, day, hour, minute, second);
  }

  const rfc850 = RFC850_DATE_RE.exec(trimmed);
  if (rfc850) {
    const day = Number(rfc850[1]);
    const monthIdx = MONTHS_INDEX[rfc850[2]!];
    const yy = Number(rfc850[3]);
    const year = yy >= 70 ? 1900 + yy : 2000 + yy;
    const hour = Number(rfc850[4]);
    const minute = Number(rfc850[5]);
    const second = Number(rfc850[6]);
    if (monthIdx === undefined) return null;
    return validateUtcDateParts(year, monthIdx, day, hour, minute, second);
  }

  const asctime = ASCTIME_DATE_RE.exec(trimmed);
  if (asctime) {
    const monthIdx = MONTHS_INDEX[asctime[1]!];
    const day = Number(asctime[2]!.trim());
    const hour = Number(asctime[3]);
    const minute = Number(asctime[4]);
    const second = Number(asctime[5]);
    const year = Number(asctime[6]);
    if (monthIdx === undefined) return null;
    return validateUtcDateParts(year, monthIdx, day, hour, minute, second);
  }

  return null;
}

/**
 * Computes cooldown duration (ms) after HTTP 429 (RFC 9110 §10.2.3 strict):
 * 1. `Retry-After` header: strictly unsigned integer within safe-integer/finite ms range
 *    OR valid RFC 9110 HTTP-date in the future. Signed values (`-1`, `+5`), overflows, or
 *    invalid dates fall through cleanly to the next hint.
 * 2. JSON `error.details[].retryDelay` (e.g. `"12s"`) or `error.message` retry hint
 * 3. Exponential backoff (`15s -> 30s -> 60s`)
 */
export function parseGeminiRetryDelayMs(
  retryAfterHeader: string | null | undefined,
  errorBody: string,
  consecutive429s: number,
  nowMs = Date.now(),
): number {
  const clamp = (ms: number) => Math.min(MAX_RETRY_DELAY_MS, Math.max(MIN_RETRY_DELAY_MS, Math.trunc(ms)));

  if (retryAfterHeader && retryAfterHeader.trim().length > 0) {
    const trimmed = retryAfterHeader.trim();
    if (/^\d+$/.test(trimmed)) {
      const normalized = trimmed.replace(/^0+(?=\d)/, '');
      const seconds = Number(normalized);
      if (
        normalized.length <= 15 &&
        Number.isSafeInteger(seconds) &&
        seconds >= 0 &&
        seconds <= MAX_SAFE_RETRY_SECS &&
        Number.isFinite(seconds * 1_000)
      ) {
        return clamp(seconds * 1_000);
      }
      // Overflowing integer falls through to JSON retryDelay / message / backoff.
    } else {
      const parsedDate = parseStrictHttpDateMs(trimmed);
      if (parsedDate !== null && parsedDate > nowMs) {
        return clamp(parsedDate - nowMs);
      }
    }
  }

  try {
    const root = JSON.parse(errorBody) as Record<string, unknown>;
    const err = root.error && typeof root.error === 'object' ? (root.error as Record<string, unknown>) : null;
    const details = Array.isArray(err?.details) ? err.details : [];
    for (const item of details) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rawDelay = (item as Record<string, unknown>).retryDelay;
      if (typeof rawDelay !== 'string') continue;
      const match = RETRY_DURATION_RE.exec(rawDelay.trim());
      if (match) {
        const secs = Number.parseFloat(match[1]!);
        if (Number.isFinite(secs) && secs > 0) {
          return clamp(Math.min(MAX_RETRY_DELAY_SECS, secs) * 1_000);
        }
      }
    }
    if (typeof err?.message === 'string') {
      const msgMatch = MESSAGE_RETRY_RE.exec(err.message);
      if (msgMatch) {
        const secs = Number.parseFloat(msgMatch[1]!);
        if (Number.isFinite(secs) && secs > 0) {
          return clamp(Math.min(MAX_RETRY_DELAY_SECS, secs) * 1_000);
        }
      }
    }
  } catch {
    // Fall through to backoff schedule
  }

  const idx = Math.min(GEMINI_BACKOFF_MS.length - 1, Math.max(0, consecutive429s - 1));
  return GEMINI_BACKOFF_MS[idx]!;
}

/**
 * True ONLY when HTTP 400 indicates a `google_search` + `responseSchema`/`responseMimeType`
 * incompatibility, so unrelated 400 errors (bad payload, unsupported feature, etc.) are never retried (P2-03).
 */
export function isGeminiSearchSchemaConflict(httpCode: number, bodyText: string): boolean {
  if (httpCode !== 400) return false;
  try {
    const root = JSON.parse(bodyText) as Record<string, unknown>;
    const err = root.error && typeof root.error === 'object' ? (root.error as Record<string, unknown>) : null;
    const status = typeof err?.status === 'string' ? err.status.trim() : '';
    if (status && status.toUpperCase() !== 'INVALID_ARGUMENT') return false;
    const message = typeof err?.message === 'string' ? err.message.trim().toLowerCase() : '';
    if (!message) return false;
    const mentionsSchema = [
      'responseschema',
      'response_schema',
      'responsemimetype',
      'response_mime_type',
      'controlled generation',
      'structured output',
      'json mode',
      'schema',
    ].some((token) => message.includes(token));
    const mentionsConflict = [
      'tool',
      'search',
      'grounding',
      'not supported',
      'unsupported',
      'incompatible',
      'cannot be used',
      'not allowed',
    ].some((token) => message.includes(token));
    return mentionsSchema && mentionsConflict;
  } catch {
    return false;
  }
}

/** Extracts ONLY allowlisted Gemini gRPC status literals; never persists raw error text. */
export function extractSafeGeminiErrorCode(bodyText: string, httpCode: number): string {
  try {
    const root = JSON.parse(bodyText) as Record<string, unknown>;
    const err = root.error && typeof root.error === 'object' ? (root.error as Record<string, unknown>) : null;
    const status = typeof err?.status === 'string' ? err.status.trim().toUpperCase() : '';
    if (ALLOWED_GRPC_STATUSES.has(status)) return status;
  } catch {
    // Ignore non-JSON error payloads
  }
  return `http_${httpCode}`;
}

export function isGeminiModelGoneResponse(httpCode: number, bodyText: string): boolean {
  return httpCode === 404 && bodyText.toLowerCase().includes('model');
}
