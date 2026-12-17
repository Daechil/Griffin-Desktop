import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BATCH_MODEL_SUFFIX,
  CACHE_READ_SUFFIX,
  CACHE_WRITE_SUFFIX,
  CLAUDE_HAIKU,
  CLAUDE_SONNET,
  ClaudeUsageTracker,
  DEFAULT_LIMIT_USD,
  baseModel,
  cacheModel,
  computeEstimatedUsd,
  isUsageEmpty,
  pricePerMillion,
} from './claudeUsage';

describe('ClaudeUsageTracker (port of DesktopClaudeUsageTest.kt)', () => {
  let month = '2026-11';
  let tracker: ClaudeUsageTracker;
  const dirs: string[] = [];

  beforeEach(() => {
    month = '2026-11';
    tracker = new ClaudeUsageTracker({ filePath: null, monthProvider: () => month });
    tracker.setMonthlyLimitUsd(DEFAULT_LIMIT_USD);
  });

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('prices Haiku and Sonnet per million tokens', () => {
    expect(pricePerMillion(CLAUDE_HAIKU)).toEqual([0.1, 0.5]);
    expect(pricePerMillion(CLAUDE_SONNET)).toEqual([2.0, 10.0]);
    const usd = computeEstimatedUsd({
      month,
      inputByModel: { [CLAUDE_SONNET]: 1_000_000 },
      outputByModel: { [CLAUDE_SONNET]: 1_000_000 },
      previousMonthUsd: null,
    });
    expect(usd).toBeCloseTo(12.0, 9);
  });

  it('prices web search at $10 per 1,000 searches and excludes it from inputTokens', () => {
    tracker.recordSearch(1_000);
    const snap = tracker.snapshot();
    expect(snap.estimatedUsd).toBeCloseTo(10.0, 9);
    expect(snap.inputTokens).toBe(0);
  });

  it('prices :batch at half price and preserves batch suffix order', () => {
    expect(pricePerMillion(CLAUDE_SONNET + BATCH_MODEL_SUFFIX)).toEqual([1.0, 5.0]);
    expect(pricePerMillion(CLAUDE_HAIKU + BATCH_MODEL_SUFFIX)).toEqual([0.05, 0.25]);
    expect(cacheModel(CLAUDE_SONNET + BATCH_MODEL_SUFFIX, CACHE_READ_SUFFIX)).toBe(
      `${CLAUDE_SONNET}:cache_read:batch`,
    );
    expect(cacheModel(CLAUDE_HAIKU, CACHE_WRITE_SUFFIX)).toBe(`${CLAUDE_HAIKU}:cache_write`);
    expect(baseModel(`${CLAUDE_SONNET}:cache_read:batch`)).toBe(CLAUDE_SONNET);
  });

  it('prices cache reads and writes relative to input price and excludes them from inputTokens', () => {
    expect(pricePerMillion(CLAUDE_HAIKU + CACHE_READ_SUFFIX)[0]).toBeCloseTo(0.01, 9);
    expect(pricePerMillion(CLAUDE_SONNET + CACHE_READ_SUFFIX)[0]).toBeCloseTo(0.1, 9);
    expect(pricePerMillion(CLAUDE_SONNET + CACHE_WRITE_SUFFIX)[0]).toBeCloseTo(2.5, 9);
    expect(pricePerMillion(CLAUDE_HAIKU + CACHE_WRITE_SUFFIX)[0]).toBeCloseTo(0.125, 9);

    tracker.record(CLAUDE_HAIKU + CACHE_READ_SUFFIX, 500, 0);
    tracker.record(CLAUDE_HAIKU, 100, 20);
    const snap = tracker.snapshot();
    expect(snap.inputTokens).toBe(100);
    expect(snap.outputTokens).toBe(20);
  });

  it('marks over budget only at or above the monthly cap', () => {
    tracker.setMonthlyLimitUsd(1.0);
    tracker.record(CLAUDE_SONNET, 0, 50_000); // $0.50
    expect(tracker.isOverBudget()).toBe(false);
    tracker.record(CLAUDE_SONNET, 0, 50_000); // $1.00
    expect(tracker.isOverBudget()).toBe(true);
    tracker.record(CLAUDE_SONNET, 0, 50_000); // $1.50
    expect(tracker.isOverBudget()).toBe(true);
  });

  it('treats limit 0.0 as unlimited', () => {
    tracker.setMonthlyLimitUsd(0.0);
    tracker.record(CLAUDE_SONNET, 0, 100_000_000);
    expect(tracker.isOverBudget()).toBe(false);
  });

  it('rolls over a new month keeping previousMonthUsd and clearing tallies', () => {
    tracker.setMonthlyLimitUsd(1.0);
    tracker.record(CLAUDE_SONNET, 0, 200_000); // $2.00
    expect(tracker.isOverBudget()).toBe(true);

    month = '2026-12';
    expect(tracker.isOverBudget()).toBe(false);
    const snap = tracker.snapshot();
    expect(snap.month).toBe('2026-12');
    expect(isUsageEmpty(snap)).toBe(true);
    expect(Object.keys(snap.inputByModel)).toHaveLength(0);
    expect(Object.keys(snap.outputByModel)).toHaveLength(0);
    expect(snap.previousMonthUsd).toBeCloseTo(2.0, 9);
  });

  it('drops previousMonthUsd when skipping 2+ months', () => {
    tracker.record(CLAUDE_SONNET, 0, 200_000);
    month = '2027-02';
    tracker.record(CLAUDE_HAIKU, 10, 0);
    expect(tracker.snapshot().previousMonthUsd).toBeNull();
  });

  it('resetCurrentMonth clears this month while preserving previousMonthUsd', () => {
    tracker.record(CLAUDE_SONNET, 0, 100_000); // $1.00
    month = '2026-12';
    tracker.record(CLAUDE_HAIKU, 1_000, 1_000);
    tracker.resetCurrentMonth();
    const snap = tracker.snapshot();
    expect(isUsageEmpty(snap)).toBe(true);
    expect(snap.estimatedUsd).toBeCloseTo(0.0, 9);
    expect(snap.previousMonthUsd).toBeCloseTo(1.0, 9);
  });

  it('survives persistence round-trip on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-claude-usage-'));
    dirs.push(dir);
    const filePath = join(dir, 'usage.json');
    const first = new ClaudeUsageTracker({ filePath, monthProvider: () => month });
    first.setMonthlyLimitUsd(7.5);
    first.record(CLAUDE_HAIKU, 3_000, 4_000);
    first.flush();

    const reloaded = new ClaudeUsageTracker({ filePath, monthProvider: () => month });
    const snap = reloaded.snapshot();
    expect(snap.monthlyLimitUsd).toBe(7.5);
    expect(snap.inputByModel[CLAUDE_HAIKU]).toBe(3_000);
    expect(snap.outputByModel[CLAUDE_HAIKU]).toBe(4_000);
  });
});
