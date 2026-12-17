/**
 * Exact 1:1 TypeScript port of Griffin-Desktop `DesktopClaudeUsage.kt`.
 *
 * Tracks monthly token and web-search usage per model, computes USD cost,
 * rolls over automatically on calendar month change (preserving only the
 * immediately preceding month's USD total), and enforces the monthly budget cap.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const CLAUDE_HAIKU = 'claude-haiku-5-5';
export const CLAUDE_SONNET = 'claude-sonnet-5-5';
export const WEB_SEARCH_MODEL = 'web_search';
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

export interface ClaudeUsageSnapshot extends ClaudeUsageData {
  inputTokens: number;
  outputTokens: number;
  estimatedUsd: number;
  monthlyLimitUsd: number;
  overBudget: boolean;
}

interface UsageStoreFile {
  version: 1;
  usage: ClaudeUsageData;
  monthlyLimitUsd: number;
}

export function stripSuffix(value: string, suffix: string): string {
  return value.endsWith(suffix) ? value.slice(0, -suffix.length) : value;
}

/** Keeps `:batch` last, e.g. `claude-sonnet-5-5:cache_read:batch`. */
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

/** Dollars per million input and output tokens, by model; Haiku rates for anything unknown. */
export function pricePerMillion(model: string): readonly [number, number] {
  if (model.endsWith(BATCH_MODEL_SUFFIX)) {
    const [input, output] = pricePerMillion(stripSuffix(model, BATCH_MODEL_SUFFIX));
    return [input / 2, output / 2];
  }
  if (model.endsWith(CACHE_READ_SUFFIX)) {
    const base = stripSuffix(model, CACHE_READ_SUFFIX);
    const factor = base === CLAUDE_SONNET ? 0.05 : 0.1;
    return [pricePerMillion(base)[0] * factor, 0.0];
  }
  if (model.endsWith(CACHE_WRITE_SUFFIX)) {
    const base = stripSuffix(model, CACHE_WRITE_SUFFIX);
    return [pricePerMillion(base)[0] * 1.25, 0.0];
  }
  if (model === CLAUDE_SONNET) return [2.0, 10.0];
  // $10 per 1,000 searches, tallied 1 per search as if a token.
  if (model === WEB_SEARCH_MODEL) return [10_000.0, 0.0];
  return [0.10, 0.50];
}

/** Full-price input tokens only: excludes web_search and prompt cache read/write entries. */
export function computeInputTokens(inputByModel: Record<string, number>): number {
  let sum = 0;
  for (const [model, count] of Object.entries(inputByModel)) {
    const unbatched = stripSuffix(model, BATCH_MODEL_SUFFIX);
    if (unbatched !== WEB_SEARCH_MODEL && baseModel(model) === unbatched) {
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

export function computeEstimatedUsd(usage: ClaudeUsageData): number {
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
}

export class ClaudeUsageTracker {
  private readonly filePath: string | null;
  private readonly monthProvider: () => string;
  private usage: ClaudeUsageData;
  private monthlyLimitUsd: number = DEFAULT_LIMIT_USD;
  private dirty = false;
  private reservationSeq = 0;
  private readonly reservations = new Map<number, number>();

  constructor(options: ClaudeUsageOptions) {
    this.filePath = options.filePath;
    this.monthProvider = options.monthProvider ?? (() => currentYearMonth());
    this.usage = {
      month: this.monthProvider(),
      inputByModel: {},
      outputByModel: {},
      previousMonthUsd: null,
    };
    this.loadFromDisk();
    this.rolloverIfNeeded();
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

  setMonthlyLimitUsd(limitUsd: number): void {
    const clean = Number.isFinite(limitUsd) && limitUsd >= 0 ? limitUsd : 0.0;
    this.monthlyLimitUsd = clean;
    this.persist();
  }

  /** Clears this month's tallies while preserving `previousMonthUsd`. */
  resetCurrentMonth(): void {
    this.rolloverIfNeeded();
    this.usage = {
      month: this.monthProvider(),
      inputByModel: {},
      outputByModel: {},
      previousMonthUsd: this.usage.previousMonthUsd,
    };
    this.persist();
  }

  refreshMonth(): ClaudeUsageSnapshot {
    this.rolloverIfNeeded();
    return this.snapshot();
  }

  private reservedUsdTotal(): number {
    let sum = 0;
    for (const amount of this.reservations.values()) sum += amount;
    return sum;
  }

  /**
   * Atomically reserves estimated in-flight USD against the monthly cap before sending a request.
   * Returns a release handle if budget allows, or `null` if over budget.
   */
  tryReserveBudget(estimatedUsd = 0): (() => void) | null {
    this.rolloverIfNeeded();
    const safeEstimate = Number.isFinite(estimatedUsd) && estimatedUsd > 0 ? estimatedUsd : 0;
    const current = computeEstimatedUsd(this.usage) + this.reservedUsdTotal();
    if (this.monthlyLimitUsd > 0 && current >= this.monthlyLimitUsd) {
      return null;
    }
    const id = ++this.reservationSeq;
    this.reservations.set(id, safeEstimate);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.reservations.delete(id);
    };
  }

  isOverBudget(): boolean {
    this.rolloverIfNeeded();
    return (
      this.monthlyLimitUsd > 0 &&
      computeEstimatedUsd(this.usage) + this.reservedUsdTotal() >= this.monthlyLimitUsd
    );
  }

  snapshot(): ClaudeUsageSnapshot {
    this.rolloverIfNeeded();
    const estimatedUsd = computeEstimatedUsd(this.usage);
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
    };
  }

  flush(): void {
    if (!this.dirty || !this.filePath) return;
    this.writeToDisk();
  }

  private rolloverIfNeeded(): void {
    const month = this.monthProvider();
    if (this.usage.month === month) return;
    const isPrev = isImmediatelyPreviousMonth(this.usage.month, month);
    this.usage = {
      month,
      inputByModel: {},
      outputByModel: {},
      previousMonthUsd: isPrev ? computeEstimatedUsd(this.usage) : null,
    };
    this.persist();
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
        version: 1,
        usage: this.usage,
        monthlyLimitUsd: this.monthlyLimitUsd,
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

function sanitizeMap(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return out;
}
