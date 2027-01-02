/**
 * Monthly AI token, search, and cost tracker for Claude and Gemini.
 *
 * - Claude: tracks monthly token and web-search usage per model, computes USD cost,
 *   rolls over automatically on calendar month change (preserving only the immediately
 *   preceding month's USD total), and enforces the monthly budget cap.
 * - Gemini: supports "Gemini 무료 티어 사용 중" (default ON -> $0 estimated USD + daily
 *   observed 2xx request counter reset at Pacific Time midnight `America/Los_Angeles`;
 *   OFF -> paid-tier-only per-model token & grounding search USD estimation).
 * - Free-tier and paid-tier Gemini usage are tracked in separate ledgers so switching
 *   free -> paid -> free never converts historical free usage into paid cap spending
 *   and never erases previously accrued paid spending.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AiProviderId } from '@bitchord/shared/griffin/aiKey';

export const CLAUDE_HAIKU = 'claude-haiku-5-5';
export const CLAUDE_SONNET = 'claude-sonnet-5-6';
/** Previous Sonnet model ID preserved for historical pricing, usage, diagnostics and cache compatibility. */
export const CLAUDE_SONNET_LEGACY = 'claude-sonnet-5-5';

export function isClaudeSonnetModel(model: string): boolean {
  return model === CLAUDE_SONNET || model === CLAUDE_SONNET_LEGACY;
}
/** Default Gemini model (Google auto-routed `gemini-2.5-flash` here from 2026-12-01). */
export const GEMINI_35_FLASH_LITE = 'gemini-3.5-flash-lite';
/** Secondary lightweight Gemini 2.5 model. */
export const GEMINI_FLASH_LITE = 'gemini-2.5-flash-lite';
/** Gemini 4 Helium: available on the free and paid tiers. */
export const GEMINI_HELIUM = 'gemini-helium';
/** Gemini 4 Neon: paid tier ONLY. */
export const GEMINI_4_NEON = 'gemini-4-neon';
/** Legacy 2.5 Flash model ID preserved solely for historical usage & diagnostic records. */
export const GEMINI_LEGACY_25_FLASH = 'gemini-2.5-flash';
export const WEB_SEARCH_MODEL = 'web_search';
/** Legacy / default Gemini search billing key ($14 / 1,000 queries). */
export const GEMINI_SEARCH_MODEL = 'gemini_search';
export const GEMINI_SEARCH_MODEL_PREFIX = 'gemini_search:';
export const GEMINI_SEARCH_35_MODEL = `${GEMINI_SEARCH_MODEL_PREFIX}${GEMINI_35_FLASH_LITE}`;
export const GEMINI_SEARCH_25_MODEL = `${GEMINI_SEARCH_MODEL_PREFIX}${GEMINI_FLASH_LITE}`;
export const DEFAULT_LIMIT_USD = 5.0;

export const BATCH_MODEL_SUFFIX = ':batch';
export const CACHE_READ_SUFFIX = ':cache_read';
export const CACHE_WRITE_SUFFIX = ':cache_write';

export interface ClaudeUsageData {
  month: string;
  inputByModel: Record<string, number>;
  outputByModel: Record<string, number>;
  previousMonthUsd: number | null;
}

export interface GeminiUsageData {
  month: string;
  /** Pacific Time (`America/Los_Angeles`) date key `YYYY-MM-DD` for RPD tracking. */
  day: string;
  /** Observed 2xx Gemini responses in this app for `day` (PT). */
  requestsToday: number;
  /** Total observed Gemini grounding search units this month (free + paid). */
  searchesThisMonth: number;
  /** Observed distinct search queries this month for Gemini 3.5 and 4 models (one shared free quota). */
  searches35ThisMonth: number;
  /** Observed grounded prompts today (PT) for Gemini 2.5 models. */
  searches25Today: number;
  /** Observed grounded prompts this month for Gemini 2.5 models. */
  searches25ThisMonth: number;
  /** Total Gemini tokens & search units across both free and paid tiers (for stats). */
  inputByModel: Record<string, number>;
  outputByModel: Record<string, number>;
  /** Paid-tier-only Gemini tokens & search units (exclusively used for paid USD & cap enforcement). */
  paidInputByModel: Record<string, number>;
  paidOutputByModel: Record<string, number>;
  /** Paid-tier-only Gemini grounding search units this month. */
  paidSearchesThisMonth: number;
}

export interface ClaudeUsageSnapshot extends ClaudeUsageData {
  inputTokens: number;
  outputTokens: number;
  estimatedUsd: number;
  monthlyLimitUsd: number;
  overBudget: boolean;
  geminiFreeTier: boolean;
  geminiDay: string;
  geminiRequestsToday: number;
  geminiSearchesThisMonth: number;
  geminiSearches35ThisMonth: number;
  geminiSearches25Today: number;
  geminiSearches25ThisMonth: number;
  geminiInputTokens: number;
  geminiOutputTokens: number;
  geminiPaidInputTokens: number;
  geminiPaidOutputTokens: number;
  geminiPaidSearchesThisMonth: number;
  /** Paid-tier-only estimated USD preserved regardless of the current free-tier toggle. */
  geminiPaidUsd: number;
  /** Displayed Gemini spend: $0 when free tier is ON, otherwise `geminiPaidUsd`. */
  geminiEstimatedUsd: number;
  geminiOverBudget: boolean;
}

interface UsageStoreFile {
  version: 1 | 2 | 3;
  usage: ClaudeUsageData;
  monthlyLimitUsd: number;
  geminiFreeTier?: boolean;
  gemini?: Partial<GeminiUsageData>;
}

export function stripSuffix(value: string, suffix: string): string {
  return value.endsWith(suffix) ? value.slice(0, -suffix.length) : value;
}

/** Keeps `:batch` last, e.g. `claude-sonnet-5-6:cache_read:batch`. */
export function cacheModel(model: string, suffix: string): string {
  if (model.endsWith(BATCH_MODEL_SUFFIX)) {
    return stripSuffix(model, BATCH_MODEL_SUFFIX) + suffix + BATCH_MODEL_SUFFIX;
  }
  return model + suffix;
}

/** Strips `:batch`, `:cache_read`, `:cache_write` suffixes to yield the base model id. */
export function baseModel(model: string): string {
  return stripSuffix(
    stripSuffix(stripSuffix(model, BATCH_MODEL_SUFFIX), CACHE_READ_SUFFIX),
    CACHE_WRITE_SUFFIX,
  );
}

export function isGemini35PricingModel(model: string): boolean {
  return model === GEMINI_35_FLASH_LITE || model.startsWith('gemini-3.5-');
}

export function isGemini4PricingModel(model: string): boolean {
  return model === GEMINI_HELIUM || model.startsWith('gemini-helium-') || model.startsWith('gemini-4-');
}

/** Gemini 3.5 and 4 bill each search query; Gemini 2.5 bills at most one grounded prompt per request. */
export function billsGeminiSearchPerQuery(model: string): boolean {
  return isGemini35PricingModel(model) || isGemini4PricingModel(model);
}

/** Models Google serves on the paid tier only; they must never run or be booked as free-tier usage. */
export function isPaidOnlyGeminiModel(model: string): boolean {
  return model === GEMINI_4_NEON;
}

export function isGeminiSearchKey(model: string): boolean {
  return model === GEMINI_SEARCH_MODEL || model.startsWith(GEMINI_SEARCH_MODEL_PREFIX);
}

/** Returns the model-scoped Gemini search billing key for usage ledgers. */
export function geminiSearchUsageKey(model: string): string {
  if (isGemini35PricingModel(model)) return GEMINI_SEARCH_35_MODEL;
  if (isGemini4PricingModel(model)) return `${GEMINI_SEARCH_MODEL_PREFIX}${model}`;
  if (model === GEMINI_FLASH_LITE) return GEMINI_SEARCH_25_MODEL;
  if (model === GEMINI_LEGACY_25_FLASH) return GEMINI_SEARCH_MODEL;
  return GEMINI_SEARCH_35_MODEL;
}

/** Dollars per million input and output tokens, by model; Haiku rates for anything unknown. */
export function pricePerMillion(model: string): readonly [number, number] {
  if (model.endsWith(BATCH_MODEL_SUFFIX)) {
    const [input, output] = pricePerMillion(stripSuffix(model, BATCH_MODEL_SUFFIX));
    return [input / 2, output / 2];
  }
  if (model.endsWith(CACHE_READ_SUFFIX)) {
    const base = stripSuffix(model, CACHE_READ_SUFFIX);
    if (base === GEMINI_35_FLASH_LITE) return [0.03, 0.0];
    if (base === GEMINI_FLASH_LITE) return [0.01, 0.0];
    if (base === GEMINI_LEGACY_25_FLASH) return [0.03, 0.0];
    // Gemini 4 implicit caching discounts cached input by 95%.
    if (base === GEMINI_HELIUM) return [0.075, 0.0];
    if (base === GEMINI_4_NEON) return [0.15, 0.0];
    const factor = isClaudeSonnetModel(base) ? 0.05 : 0.1;
    return [pricePerMillion(base)[0] * factor, 0.0];
  }
  if (model.endsWith(CACHE_WRITE_SUFFIX)) {
    const base = stripSuffix(model, CACHE_WRITE_SUFFIX);
    return [pricePerMillion(base)[0] * 1.25, 0.0];
  }
  if (isClaudeSonnetModel(model)) return [2.0, 10.0];
  if (model === GEMINI_35_FLASH_LITE) return [0.30, 2.50];
  if (model === GEMINI_FLASH_LITE) return [0.10, 0.40];
  if (model === GEMINI_HELIUM) return [1.5, 7.5];
  if (model === GEMINI_4_NEON) return [3.0, 15.0];
  // Historical Gemini 2.5 Flash pricing preserved for past ledger records.
  if (model === GEMINI_LEGACY_25_FLASH) return [0.30, 2.50];
  // $10 per 1,000 Anthropic searches, tallied 1 per search as if a token.
  if (model === WEB_SEARCH_MODEL) return [10_000.0, 0.0];
  // Legacy / Gemini 3.5 grounding search billing: $14 per 1,000 distinct search queries.
  if (model === GEMINI_SEARCH_MODEL || model === GEMINI_SEARCH_35_MODEL) return [14_000.0, 0.0];
  // Gemini 2.5 Flash-Lite grounding search billing: $35 per 1,000 grounded prompts.
  if (model === GEMINI_SEARCH_25_MODEL) return [35_000.0, 0.0];
  if (model.startsWith(GEMINI_SEARCH_MODEL_PREFIX)) {
    const suffix = model.slice(GEMINI_SEARCH_MODEL_PREFIX.length);
    return billsGeminiSearchPerQuery(suffix) ? [14_000.0, 0.0] : [35_000.0, 0.0];
  }
  return [0.10, 0.50];
}

/** Full-price input tokens only: excludes search entries and prompt cache read/write entries. */
export function computeInputTokens(inputByModel: Record<string, number>): number {
  let sum = 0;
  for (const [model, count] of Object.entries(inputByModel)) {
    const unbatched = stripSuffix(model, BATCH_MODEL_SUFFIX);
    if (
      unbatched !== WEB_SEARCH_MODEL &&
      !isGeminiSearchKey(unbatched) &&
      baseModel(model) === unbatched
    ) {
      sum += count;
    }
  }
  return sum;
}

export function computeOutputTokens(outputByModel: Record<string, number>): number {
  let sum = 0;
  for (const count of Object.values(outputByModel)) sum += count;
  return sum;
}

export function isUsageEmpty(usage: ClaudeUsageData): boolean {
  const noIn = Object.values(usage.inputByModel).every((v) => v <= 0);
  const noOut = Object.values(usage.outputByModel).every((v) => v <= 0);
  return noIn && noOut;
}

export function computeEstimatedUsd(
  usage: ClaudeUsageData | GeminiUsageData | Pick<ClaudeUsageData, 'inputByModel' | 'outputByModel'>,
): number {
  const models = new Set([...Object.keys(usage.inputByModel), ...Object.keys(usage.outputByModel)]);
  let total = 0;
  for (const model of models) {
    const [inPrice, outPrice] = pricePerMillion(model);
    const inTok = usage.inputByModel[model] ?? 0;
    const outTok = usage.outputByModel[model] ?? 0;
    total += (inTok * inPrice) / 1_000_000.0 + (outTok * outPrice) / 1_000_000.0;
  }
  return total;
}

export function currentYearMonth(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function currentYearMonthDay(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const PACIFIC_DATE_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Returns `YYYY-MM-DD` in Pacific Time (`America/Los_Angeles`), where Google Gemini
 * daily RPD quotas reset at midnight (16:00 KST during PDT, 17:00 KST during PST).
 */
export function currentPacificYearMonthDay(date = new Date()): string {
  const parts = PACIFIC_DATE_FORMATTER.formatToParts(date);
  let y = '';
  let m = '';
  let d = '';
  for (const part of parts) {
    if (part.type === 'year') y = part.value;
    else if (part.type === 'month') m = part.value;
    else if (part.type === 'day') d = part.value;
  }
  if (y && m && d) return `${y}-${m}-${d}`;
  return currentYearMonthDay(date);
}

function isImmediatelyPreviousMonth(older: string, newer: string): boolean {
  const parse = (ym: string): { y: number; m: number } | null => {
    const match = /^(\d{4})-(\d{2})$/.exec(ym);
    if (!match) return null;
    const y = Number(match[1]);
    const m = Number(match[2]);
    if (m < 1 || m > 12) return null;
    return { y, m };
  };
  const a = parse(older);
  const b = parse(newer);
  if (!a || !b) return false;
  const prevYear = b.m === 1 ? b.y - 1 : b.y;
  const prevMonth = b.m === 1 ? 12 : b.m - 1;
  return a.y === prevYear && a.m === prevMonth;
}

export interface ClaudeUsageOptions {
  /** Pass `null` for pure in-memory mode (tests). */
  filePath: string | null;
  monthProvider?: () => string;
  dayProvider?: () => string;
  initialGeminiFreeTier?: boolean;
}

function emptyGeminiUsage(month: string, day: string): GeminiUsageData {
  return {
    month,
    day,
    requestsToday: 0,
    searchesThisMonth: 0,
    searches35ThisMonth: 0,
    searches25Today: 0,
    searches25ThisMonth: 0,
    inputByModel: {},
    outputByModel: {},
    paidInputByModel: {},
    paidOutputByModel: {},
    paidSearchesThisMonth: 0,
  };
}

export class ClaudeUsageTracker {
  private readonly filePath: string | null;
  private readonly monthProvider: () => string;
  private readonly dayProvider: () => string;
  private usage: ClaudeUsageData;
  private gemini: GeminiUsageData;
  private geminiFreeTier: boolean;
  private monthlyLimitUsd: number = DEFAULT_LIMIT_USD;
  private dirty = false;
  private reservationSeq = 0;
  private readonly reservationsByProvider: Record<AiProviderId, Map<number, number>> = {
    claude: new Map(),
    gemini: new Map(),
  };

  constructor(options: ClaudeUsageOptions) {
    this.filePath = options.filePath;
    this.monthProvider = options.monthProvider ?? (() => currentYearMonth());
    this.dayProvider = options.dayProvider ?? (() => currentPacificYearMonthDay());
    this.geminiFreeTier = options.initialGeminiFreeTier ?? true;
    this.usage = {
      month: this.monthProvider(),
      inputByModel: {},
      outputByModel: {},
      previousMonthUsd: null,
    };
    this.gemini = emptyGeminiUsage(this.monthProvider(), this.dayProvider());
    this.loadFromDisk();
    this.rolloverIfNeeded();
    // What beta.11 to beta.18 wrote, put right without waiting for the next request.
    if ([this.usage.inputByModel, this.usage.outputByModel].some((tally) => Object.keys(tally).some((m) => baseModel(m) === CLAUDE_SONNET))) {
      this.persist();
    }
  }

  record(model: string, inputTokens: number, outputTokens: number): void {
    const cleanIn = Math.max(0, Math.trunc(inputTokens));
    const cleanOut = Math.max(0, Math.trunc(outputTokens));
    if (cleanIn <= 0 && cleanOut <= 0) return;

    this.rolloverIfNeeded();
    this.usage = {
      ...this.usage,
      inputByModel: {
        ...this.usage.inputByModel,
        [model]: (this.usage.inputByModel[model] ?? 0) + cleanIn,
      },
      outputByModel: {
        ...this.usage.outputByModel,
        [model]: (this.usage.outputByModel[model] ?? 0) + cleanOut,
      },
    };
    this.persist();
  }

  recordSearch(searches: number): void {
    if (searches > 0) this.record(WEB_SEARCH_MODEL, searches, 0);
  }

  /**
   * Records one completed Gemini 2xx request:
   * - Always increments today's observed PT RPD counter (`requestsToday`) and total stats.
   * - Records into the paid-tier ledger ONLY when `freeTier` (snapshotted at request start) is `false`
   *   or the model is paid-only.
   */
  recordGemini(opts: {
    model: string;
    inputTokens?: number | null;
    outputTokens?: number | null;
    thoughtsTokens?: number | null;
    cachedTokens?: number | null;
    searches?: number | null;
    freeTier?: boolean;
  }): void {
    this.rolloverIfNeeded();
    const isFree = !isPaidOnlyGeminiModel(opts.model) && (opts.freeTier ?? this.geminiFreeTier);
    const rawIn = Math.max(0, Math.trunc(opts.inputTokens ?? 0));
    const rawCached = Math.min(rawIn, Math.max(0, Math.trunc(opts.cachedTokens ?? 0)));
    const billableIn = Math.max(0, rawIn - rawCached);
    const rawOut = Math.max(0, Math.trunc(opts.outputTokens ?? 0));
    const rawThoughts = Math.max(0, Math.trunc(opts.thoughtsTokens ?? 0));
    // Gemini bills thinking tokens at the output token rate.
    const billableOut = rawOut + rawThoughts;
    const rawSearches = Math.max(0, Math.trunc(opts.searches ?? 0));
    const perQuery = billsGeminiSearchPerQuery(opts.model);
    // Gemini 2.5 Flash-Lite bills at most 1 grounded prompt per request.
    const searches = perQuery ? rawSearches : rawSearches > 0 ? 1 : 0;
    const searchKey = geminiSearchUsageKey(opts.model);

    const applyToLedger = (
      baseIn: Record<string, number>,
      baseOut: Record<string, number>,
    ): { nextIn: Record<string, number>; nextOut: Record<string, number> } => {
      const nextIn = { ...baseIn };
      const nextOut = { ...baseOut };
      if (billableIn > 0) {
        nextIn[opts.model] = (nextIn[opts.model] ?? 0) + billableIn;
      }
      if (rawCached > 0) {
        const cacheKey = cacheModel(opts.model, CACHE_READ_SUFFIX);
        nextIn[cacheKey] = (nextIn[cacheKey] ?? 0) + rawCached;
      }
      if (billableOut > 0) {
        nextOut[opts.model] = (nextOut[opts.model] ?? 0) + billableOut;
      }
      if (searches > 0) {
        nextIn[searchKey] = (nextIn[searchKey] ?? 0) + searches;
      }
      return { nextIn, nextOut };
    };

    const totalLedger = applyToLedger(this.gemini.inputByModel, this.gemini.outputByModel);
    const paidLedger = isFree
      ? { nextIn: this.gemini.paidInputByModel, nextOut: this.gemini.paidOutputByModel }
      : applyToLedger(this.gemini.paidInputByModel, this.gemini.paidOutputByModel);

    this.gemini = {
      ...this.gemini,
      requestsToday: this.gemini.requestsToday + 1,
      searchesThisMonth: this.gemini.searchesThisMonth + searches,
      searches35ThisMonth: this.gemini.searches35ThisMonth + (perQuery ? searches : 0),
      searches25Today: this.gemini.searches25Today + (!perQuery && opts.model === GEMINI_FLASH_LITE ? searches : 0),
      searches25ThisMonth: this.gemini.searches25ThisMonth + (!perQuery && opts.model === GEMINI_FLASH_LITE ? searches : 0),
      inputByModel: totalLedger.nextIn,
      outputByModel: totalLedger.nextOut,
      paidInputByModel: paidLedger.nextIn,
      paidOutputByModel: paidLedger.nextOut,
      paidSearchesThisMonth: this.gemini.paidSearchesThisMonth + (isFree ? 0 : searches),
    };
    this.persist();
  }

  setGeminiFreeTier(freeTier: boolean): void {
    this.geminiFreeTier = Boolean(freeTier);
    this.persist();
  }

  isGeminiFreeTier(): boolean {
    return this.geminiFreeTier;
  }

  setMonthlyLimitUsd(limitUsd: number): void {
    const clean = Number.isFinite(limitUsd) && limitUsd >= 0 ? limitUsd : 0.0;
    this.monthlyLimitUsd = clean;
    this.persist();
  }

  /**
   * Clears this month's tallies for the specified provider only (`'claude'` or `'gemini'`),
   * or both when explicitly passed `'all'`. Preserves `previousMonthUsd` and `monthlyLimitUsd`.
   */
  resetCurrentMonth(provider: AiProviderId | 'all' = 'all'): void {
    this.rolloverIfNeeded();
    if (provider === 'claude' || provider === 'all') {
      this.usage = {
        month: this.monthProvider(),
        inputByModel: {},
        outputByModel: {},
        previousMonthUsd: this.usage.previousMonthUsd,
      };
    }
    if (provider === 'gemini' || provider === 'all') {
      this.gemini = emptyGeminiUsage(this.monthProvider(), this.dayProvider());
    }
    this.persist();
  }

  refreshMonth(): ClaudeUsageSnapshot {
    this.rolloverIfNeeded();
    return this.snapshot();
  }

  private reservedUsdTotal(provider: AiProviderId): number {
    let sum = 0;
    for (const amount of this.reservationsByProvider[provider].values()) sum += amount;
    return sum;
  }

  /** Computes paid-tier-only Gemini spending (never includes free-tier requests). */
  geminiPaidUsd(): number {
    this.rolloverIfNeeded();
    return computeEstimatedUsd({
      inputByModel: this.gemini.paidInputByModel,
      outputByModel: this.gemini.paidOutputByModel,
    });
  }

  /**
   * Atomically reserves estimated in-flight USD against the monthly cap before sending a request.
   * Returns a release handle if budget allows, or `null` if over budget.
   * Gemini free-tier requests always succeed with zero USD reservation.
   */
  tryReserveBudget(
    estimatedUsd = 0,
    provider: AiProviderId = 'claude',
    freeTierOverride?: boolean,
  ): (() => void) | null {
    this.rolloverIfNeeded();
    const isGeminiFree = provider === 'gemini' && (freeTierOverride ?? this.geminiFreeTier);
    if (isGeminiFree) {
      return () => {};
    }
    const safeEstimate = Number.isFinite(estimatedUsd) && estimatedUsd > 0 ? estimatedUsd : 0;
    const baseUsd = provider === 'gemini' ? this.geminiPaidUsd() : computeEstimatedUsd(this.usage);
    const current = baseUsd + this.reservedUsdTotal(provider);
    if (this.monthlyLimitUsd > 0 && current >= this.monthlyLimitUsd) {
      return null;
    }
    const id = ++this.reservationSeq;
    const map = this.reservationsByProvider[provider];
    map.set(id, safeEstimate);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      map.delete(id);
    };
  }

  isOverBudget(provider: AiProviderId = 'claude'): boolean {
    this.rolloverIfNeeded();
    if (provider === 'gemini') {
      if (this.geminiFreeTier) return false;
      return (
        this.monthlyLimitUsd > 0 &&
        this.geminiPaidUsd() + this.reservedUsdTotal('gemini') >= this.monthlyLimitUsd
      );
    }
    return (
      this.monthlyLimitUsd > 0 &&
      computeEstimatedUsd(this.usage) + this.reservedUsdTotal('claude') >= this.monthlyLimitUsd
    );
  }

  snapshot(): ClaudeUsageSnapshot {
    this.rolloverIfNeeded();
    const estimatedUsd = computeEstimatedUsd(this.usage);
    const geminiPaidUsd = this.geminiPaidUsd();
    const geminiEstimatedUsd = this.geminiFreeTier ? 0 : geminiPaidUsd;
    return {
      month: this.usage.month,
      inputByModel: { ...this.usage.inputByModel },
      outputByModel: { ...this.usage.outputByModel },
      previousMonthUsd: this.usage.previousMonthUsd,
      inputTokens: computeInputTokens(this.usage.inputByModel),
      outputTokens: computeOutputTokens(this.usage.outputByModel),
      estimatedUsd,
      monthlyLimitUsd: this.monthlyLimitUsd,
      overBudget: this.monthlyLimitUsd > 0 && estimatedUsd >= this.monthlyLimitUsd,
      geminiFreeTier: this.geminiFreeTier,
      geminiDay: this.gemini.day,
      geminiRequestsToday: this.gemini.requestsToday,
      geminiSearchesThisMonth: this.gemini.searchesThisMonth,
      geminiSearches35ThisMonth: this.gemini.searches35ThisMonth,
      geminiSearches25Today: this.gemini.searches25Today,
      geminiSearches25ThisMonth: this.gemini.searches25ThisMonth,
      geminiInputTokens: computeInputTokens(this.gemini.inputByModel),
      geminiOutputTokens: computeOutputTokens(this.gemini.outputByModel),
      geminiPaidInputTokens: computeInputTokens(this.gemini.paidInputByModel),
      geminiPaidOutputTokens: computeOutputTokens(this.gemini.paidOutputByModel),
      geminiPaidSearchesThisMonth: this.gemini.paidSearchesThisMonth,
      geminiPaidUsd,
      geminiEstimatedUsd,
      geminiOverBudget: !this.geminiFreeTier && this.monthlyLimitUsd > 0 && geminiPaidUsd >= this.monthlyLimitUsd,
    };
  }

  flush(): void {
    if (!this.dirty || !this.filePath) return;
    this.writeToDisk();
  }

  private rolloverIfNeeded(): void {
    const month = this.monthProvider();
    const day = this.dayProvider();
    let changed = false;

    if (this.usage.month !== month) {
      const isPrev = isImmediatelyPreviousMonth(this.usage.month, month);
      this.usage = {
        month,
        inputByModel: {},
        outputByModel: {},
        previousMonthUsd: isPrev ? computeEstimatedUsd(this.usage) : null,
      };
      changed = true;
    }

    if (this.gemini.month !== month) {
      this.gemini = {
        ...this.gemini,
        month,
        searchesThisMonth: 0,
        searches35ThisMonth: 0,
        searches25ThisMonth: 0,
        inputByModel: {},
        outputByModel: {},
        paidInputByModel: {},
        paidOutputByModel: {},
        paidSearchesThisMonth: 0,
      };
      changed = true;
    }

    if (this.gemini.day !== day) {
      this.gemini = {
        ...this.gemini,
        day,
        requestsToday: 0,
        searches25Today: 0,
      };
      changed = true;
    }

    if (changed) this.persist();
  }

  private loadFromDisk(): void {
    if (!this.filePath) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<UsageStoreFile>;
      if (parsed.usage && typeof parsed.usage.month === 'string') {
        this.usage = {
          month: parsed.usage.month,
          inputByModel: sanitizeMap(parsed.usage.inputByModel),
          outputByModel: sanitizeMap(parsed.usage.outputByModel),
          previousMonthUsd:
            typeof parsed.usage.previousMonthUsd === 'number' && Number.isFinite(parsed.usage.previousMonthUsd)
              ? parsed.usage.previousMonthUsd
              : null,
        };
      }
      if (typeof parsed.monthlyLimitUsd === 'number' && Number.isFinite(parsed.monthlyLimitUsd) && parsed.monthlyLimitUsd >= 0) {
        this.monthlyLimitUsd = parsed.monthlyLimitUsd;
      }
      if (typeof parsed.geminiFreeTier === 'boolean') {
        this.geminiFreeTier = parsed.geminiFreeTier;
      }
      if (parsed.gemini && typeof parsed.gemini === 'object') {
        const g = parsed.gemini;
        const totalIn = sanitizeMap(g.inputByModel);
        const totalOut = sanitizeMap(g.outputByModel);
        const hasPaidLedger = g.paidInputByModel !== undefined || g.paidOutputByModel !== undefined;
        // Upgrading v2 -> v3: only treat historical v2 totals as paid if free tier was already OFF.
        const paidIn = hasPaidLedger ? sanitizeMap(g.paidInputByModel) : this.geminiFreeTier ? {} : { ...totalIn };
        const paidOut = hasPaidLedger ? sanitizeMap(g.paidOutputByModel) : this.geminiFreeTier ? {} : { ...totalOut };
        const searchesThisMonth = safeNonNegInt(g.searchesThisMonth);
        const paidSearchesThisMonth =
          g.paidSearchesThisMonth !== undefined
            ? safeNonNegInt(g.paidSearchesThisMonth)
            : this.geminiFreeTier
              ? 0
              : searchesThisMonth;
        this.gemini = {
          month: typeof g.month === 'string' ? g.month : this.monthProvider(),
          day: typeof g.day === 'string' ? g.day : this.dayProvider(),
          requestsToday: safeNonNegInt(g.requestsToday),
          searchesThisMonth,
          searches35ThisMonth: safeNonNegInt(g.searches35ThisMonth),
          searches25Today: safeNonNegInt(g.searches25Today),
          searches25ThisMonth: safeNonNegInt(g.searches25ThisMonth),
          inputByModel: totalIn,
          outputByModel: totalOut,
          paidInputByModel: paidIn,
          paidOutputByModel: paidOut,
          paidSearchesThisMonth,
        };
      }
    } catch {
      // Missing or corrupt file starts fresh.
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    this.dirty = true;
    this.writeToDisk();
  }

  private writeToDisk(): void {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const payload: UsageStoreFile = {
        version: 3,
        usage: {
          ...this.usage,
          inputByModel: underOlderSonnet(this.usage.inputByModel),
          outputByModel: underOlderSonnet(this.usage.outputByModel),
        },
        monthlyLimitUsd: this.monthlyLimitUsd,
        geminiFreeTier: this.geminiFreeTier,
        gemini: this.gemini,
      };
      const tmpPath = `${this.filePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
      renameSync(tmpPath, this.filePath);
      this.dirty = false;
    } catch {
      // Ignore disk errors so runtime usage tracking never throws.
    }
  }
}

/**
 * Sonnet 5.6 is written down as 5.5, which costs exactly the same: beta.10 and older price a name
 * they don't know as Haiku, and would show less than was spent after going back to one of them.
 */
function underOlderSonnet(tally: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [model, count] of Object.entries(tally)) {
    const kept = baseModel(model) === CLAUDE_SONNET ? model.replace(CLAUDE_SONNET, CLAUDE_SONNET_LEGACY) : model;
    out[kept] = (out[kept] ?? 0) + count;
  }
  return out;
}

function safeNonNegInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
}

function sanitizeMap(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return out;
}
