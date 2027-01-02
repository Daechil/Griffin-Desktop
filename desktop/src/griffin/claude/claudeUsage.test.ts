import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BATCH_MODEL_SUFFIX,
  CACHE_READ_SUFFIX,
  CACHE_WRITE_SUFFIX,
  CLAUDE_HAIKU,
  CLAUDE_SONNET,
  CLAUDE_SONNET_LEGACY,
  ClaudeUsageTracker,
  DEFAULT_LIMIT_USD,
  GEMINI_35_FLASH_LITE,
  GEMINI_4_NEON,
  GEMINI_FLASH_LITE,
  GEMINI_HELIUM,
  GEMINI_LEGACY_25_FLASH,
  GEMINI_SEARCH_25_MODEL,
  GEMINI_SEARCH_35_MODEL,
  GEMINI_SEARCH_MODEL,
  baseModel,
  cacheModel,
  computeEstimatedUsd,
  currentPacificYearMonthDay,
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

  it('prices Gemini 3.5 Flash-Lite, 2.5 Flash-Lite, historical 2.5 Flash, 10% cache reads, and model-scoped search rates (P1-02, P1-03)', () => {
    expect(pricePerMillion(GEMINI_35_FLASH_LITE)).toEqual([0.3, 2.5]);
    expect(pricePerMillion(GEMINI_FLASH_LITE)).toEqual([0.1, 0.4]);
    // Historical gemini-2.5-flash rate preserved (never falls back to Haiku)
    expect(pricePerMillion(GEMINI_LEGACY_25_FLASH)).toEqual([0.3, 2.5]);
    // 10% standard cache read rates
    expect(pricePerMillion(GEMINI_35_FLASH_LITE + CACHE_READ_SUFFIX)[0]).toBeCloseTo(0.03, 9);
    expect(pricePerMillion(GEMINI_FLASH_LITE + CACHE_READ_SUFFIX)[0]).toBeCloseTo(0.01, 9);
    expect(pricePerMillion(GEMINI_LEGACY_25_FLASH + CACHE_READ_SUFFIX)[0]).toBeCloseTo(0.03, 9);
    // Search billing units: 3.5 queries ($14 / 1k) vs 2.5 Flash-Lite grounded prompts ($35 / 1k)
    expect(pricePerMillion(GEMINI_SEARCH_MODEL)).toEqual([14_000.0, 0.0]);
    expect(pricePerMillion(GEMINI_SEARCH_35_MODEL)).toEqual([14_000.0, 0.0]);
    expect(pricePerMillion(GEMINI_SEARCH_25_MODEL)).toEqual([35_000.0, 0.0]);
  });

  it('prices Gemini 4 tokens, 5% cache reads, and per-query search', () => {
    expect(pricePerMillion(GEMINI_HELIUM)).toEqual([1.5, 7.5]);
    expect(pricePerMillion(GEMINI_4_NEON)).toEqual([3.0, 15.0]);
    expect(pricePerMillion(GEMINI_HELIUM + CACHE_READ_SUFFIX)).toEqual([0.075, 0.0]);
    expect(pricePerMillion(GEMINI_4_NEON + CACHE_READ_SUFFIX)).toEqual([0.15, 0.0]);

    // 800k input + 200k cached + 100k output + 100k thoughts + 10 queries at $14 / 1,000
    const paidUsd = (model: string) => {
      const tracker = new ClaudeUsageTracker({ filePath: null, monthProvider: () => '2026-12' });
      tracker.setGeminiFreeTier(false);
      tracker.recordGemini({
        model,
        inputTokens: 1_000_000,
        cachedTokens: 200_000,
        outputTokens: 100_000,
        thoughtsTokens: 100_000,
        searches: 10,
      });
      const snap = tracker.snapshot();
      expect(snap.geminiPaidSearchesThisMonth).toBe(10);
      expect(snap.geminiSearches35ThisMonth).toBe(10);
      expect(snap.geminiSearches25ThisMonth).toBe(0);
      expect(snap.geminiPaidInputTokens).toBe(800_000);
      return snap.geminiEstimatedUsd;
    };
    expect(paidUsd(GEMINI_HELIUM)).toBeCloseTo(1.2 + 0.015 + 1.5 + 0.14, 9);
    expect(paidUsd(GEMINI_4_NEON)).toBeCloseTo(2.4 + 0.03 + 3.0 + 0.14, 9);
  });

  it('keeps free Helium at $0 but never books paid-only Neon as free usage', () => {
    const tracker = new ClaudeUsageTracker({ filePath: null, monthProvider: () => '2026-12' });
    tracker.recordGemini({ model: GEMINI_HELIUM, inputTokens: 1_000_000, outputTokens: 1_000_000, freeTier: true });
    expect(tracker.snapshot().geminiPaidUsd).toBe(0);
    tracker.recordGemini({ model: GEMINI_4_NEON, inputTokens: 1_000_000, outputTokens: 0, freeTier: true });
    expect(tracker.snapshot().geminiPaidUsd).toBeCloseTo(3.0, 9);
  });

  it('separates Gemini free-tier and paid-tier ledgers across toggles, in-flight flips, and disk reloads (P1-04)', () => {
    let day = '2026-12-19';
    const dir = mkdtempSync(join(tmpdir(), 'griffin-gemini-usage-'));
    dirs.push(dir);
    const filePath = join(dir, 'usage.json');

    const geminiTracker = new ClaudeUsageTracker({
      filePath,
      monthProvider: () => '2026-12',
      dayProvider: () => day,
    });
    expect(geminiTracker.isGeminiFreeTier()).toBe(true);
    geminiTracker.setMonthlyLimitUsd(1.0);

    // 1) Heavy usage while on FREE tier (must NOT count against paid monthly budget)
    geminiTracker.recordGemini({
      model: GEMINI_35_FLASH_LITE,
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      thoughtsTokens: 500_000,
      cachedTokens: 200_000,
      searches: 10,
      freeTier: true,
    });
    const freeSnap = geminiTracker.snapshot();
    expect(freeSnap.geminiFreeTier).toBe(true);
    expect(freeSnap.geminiEstimatedUsd).toBe(0);
    expect(freeSnap.geminiPaidUsd).toBe(0);
    expect(freeSnap.geminiRequestsToday).toBe(1);
    expect(freeSnap.geminiInputTokens).toBe(800_000); // cached tokens deducted, searches excluded
    expect(freeSnap.geminiOverBudget).toBe(false);
    expect(freeSnap.estimatedUsd).toBe(0);

    // 2) Switching free -> paid must NOT turn historical free usage into paid spend or block first paid request!
    geminiTracker.setGeminiFreeTier(false);
    const afterSwitchToPaid = geminiTracker.snapshot();
    expect(afterSwitchToPaid.geminiEstimatedUsd).toBe(0);
    expect(afterSwitchToPaid.geminiPaidUsd).toBe(0);
    expect(afterSwitchToPaid.geminiOverBudget).toBe(false);
    expect(geminiTracker.isOverBudget('gemini')).toBe(false);
    expect(geminiTracker.tryReserveBudget(0.01, 'gemini')).not.toBeNull();

    // 3) Request snapshotted as free before toggle completes after toggle -> still recorded to FREE ledger only!
    geminiTracker.recordGemini({
      model: GEMINI_35_FLASH_LITE,
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      freeTier: true,
    });
    expect(geminiTracker.snapshot().geminiEstimatedUsd).toBe(0);
    expect(geminiTracker.snapshot().geminiOverBudget).toBe(false);

    // 4) Paid requests accrue accurately into the paid ledger:
    // 3.5 Flash-Lite: 800k non-cached in ($0.24) + 200k cache read ($0.006) + 200k out ($0.50) + 10 queries ($0.14) = $0.886
    geminiTracker.recordGemini({
      model: GEMINI_35_FLASH_LITE,
      inputTokens: 1_000_000,
      cachedTokens: 200_000,
      outputTokens: 100_000,
      thoughtsTokens: 100_000,
      searches: 10,
      freeTier: false,
    });
    expect(geminiTracker.snapshot().geminiEstimatedUsd).toBeCloseTo(0.886, 6);
    expect(geminiTracker.snapshot().geminiOverBudget).toBe(false);

    // 2.5 Flash-Lite paid request with 5 reported queries caps search billing at 1 grounded prompt ($0.035):
    // 1M non-cached in ($0.10) + 500k cache read ($0.005) + 500k out ($0.20) + 1 prompt ($0.035) = $0.34
    geminiTracker.recordGemini({
      model: GEMINI_FLASH_LITE,
      inputTokens: 1_500_000,
      cachedTokens: 500_000,
      outputTokens: 500_000,
      searches: 5,
      freeTier: false,
    });
    // Total paid = $0.886 + $0.34 = $1.226 >= $1.00 cap
    expect(geminiTracker.snapshot().geminiEstimatedUsd).toBeCloseTo(1.226, 6);
    expect(geminiTracker.snapshot().geminiOverBudget).toBe(true);
    expect(geminiTracker.tryReserveBudget(0.01, 'gemini')).toBeNull();

    // 5) Switching paid -> free -> paid preserves existing paid spending ($1.226) intact!
    geminiTracker.setGeminiFreeTier(true);
    expect(geminiTracker.snapshot().geminiEstimatedUsd).toBe(0);
    expect(geminiTracker.snapshot().geminiPaidUsd).toBeCloseTo(1.226, 6);
    expect(geminiTracker.isOverBudget('gemini')).toBe(false);

    geminiTracker.setGeminiFreeTier(false);
    expect(geminiTracker.snapshot().geminiEstimatedUsd).toBeCloseTo(1.226, 6);
    expect(geminiTracker.snapshot().geminiOverBudget).toBe(true);

    // 6) Daily PT rollover resets only requestsToday & searches25Today while preserving monthly paid spend
    day = '2026-12-20';
    const nextDaySnap = geminiTracker.snapshot();
    expect(nextDaySnap.geminiDay).toBe('2026-12-20');
    expect(nextDaySnap.geminiRequestsToday).toBe(0);
    expect(nextDaySnap.geminiSearches25Today).toBe(0);
    expect(nextDaySnap.geminiEstimatedUsd).toBeCloseTo(1.226, 6);

    // 7) Persistence round-trip restores both free & paid ledgers cleanly
    geminiTracker.flush();
    const reloaded = new ClaudeUsageTracker({
      filePath,
      monthProvider: () => '2026-12',
      dayProvider: () => day,
    });
    expect(reloaded.isGeminiFreeTier()).toBe(false);
    expect(reloaded.snapshot().geminiPaidUsd).toBeCloseTo(1.226, 6);
    expect(reloaded.snapshot().geminiEstimatedUsd).toBeCloseTo(1.226, 6);
    expect(reloaded.snapshot().geminiOverBudget).toBe(true);
  });

  it('resets only the selected provider ledger while leaving the other provider untouched (P1-05)', () => {
    const dual = new ClaudeUsageTracker({
      filePath: null,
      monthProvider: () => '2026-12',
      dayProvider: () => '2026-12-19',
      initialGeminiFreeTier: false,
    });
    dual.setMonthlyLimitUsd(1.0);
    dual.record(CLAUDE_SONNET, 0, 200_000); // $2.00 (over budget)
    dual.recordGemini({
      model: GEMINI_35_FLASH_LITE,
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      freeTier: false,
    }); // $1.55 (over budget)

    expect(dual.isOverBudget('claude')).toBe(true);
    expect(dual.isOverBudget('gemini')).toBe(true);

    // Resetting Gemini must NOT touch Claude spend, cap, or budget status
    dual.resetCurrentMonth('gemini');
    const afterGeminiReset = dual.snapshot();
    expect(afterGeminiReset.geminiEstimatedUsd).toBe(0);
    expect(afterGeminiReset.geminiRequestsToday).toBe(0);
    expect(afterGeminiReset.estimatedUsd).toBeCloseTo(2.0, 6);
    expect(afterGeminiReset.overBudget).toBe(true);
    expect(afterGeminiReset.monthlyLimitUsd).toBe(1.0);

    // Record Gemini again, then reset Claude -> Gemini spend & RPD remain untouched
    dual.recordGemini({ model: GEMINI_35_FLASH_LITE, inputTokens: 1_000_000, outputTokens: 0, freeTier: false });
    dual.resetCurrentMonth('claude');
    const afterClaudeReset = dual.snapshot();
    expect(afterClaudeReset.estimatedUsd).toBe(0);
    expect(afterClaudeReset.geminiEstimatedUsd).toBeCloseTo(0.3, 6);
    expect(afterClaudeReset.geminiRequestsToday).toBe(1);
  });

  it('prices and counts historical claude-sonnet-5-5 records identically across update without changing month total', () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-sonnet55-usage-'));
    dirs.push(dir);
    const filePath = join(dir, 'usage.json');

    // Exact pricing parity for 5.5 and 5.6 across plain, :batch, :cache_read, :cache_write
    expect(pricePerMillion(CLAUDE_SONNET_LEGACY)).toEqual([2.0, 10.0]);
    expect(pricePerMillion(CLAUDE_SONNET_LEGACY + BATCH_MODEL_SUFFIX)).toEqual([1.0, 5.0]);
    expect(pricePerMillion(CLAUDE_SONNET_LEGACY + CACHE_READ_SUFFIX)[0]).toBeCloseTo(0.1, 9);
    expect(pricePerMillion(CLAUDE_SONNET_LEGACY + CACHE_WRITE_SUFFIX)[0]).toBeCloseTo(2.5, 9);
    expect(pricePerMillion(CLAUDE_SONNET_LEGACY + CACHE_READ_SUFFIX + BATCH_MODEL_SUFFIX)[0]).toBeCloseTo(0.05, 9);
    expect(pricePerMillion(CLAUDE_SONNET_LEGACY + CACHE_WRITE_SUFFIX + BATCH_MODEL_SUFFIX)[0]).toBeCloseTo(1.25, 9);

    // Pre-update usage file containing 5.5 tallies (plain, batch, cache_read, cache_write)
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 3,
        monthlyLimitUsd: 5.0,
        usage: {
          month: '2026-12',
          inputByModel: {
            'claude-sonnet-5-5': 100_000, // $0.20
            'claude-sonnet-5-5:batch': 200_000, // $0.20
            'claude-sonnet-5-5:cache_read': 1_000_000, // $0.10
            'claude-sonnet-5-5:cache_write': 200_000, // $0.50
          },
          outputByModel: {
            'claude-sonnet-5-5': 50_000, // $0.50
            'claude-sonnet-5-5:batch': 100_000, // $0.50
          },
          previousMonthUsd: null,
        },
      }),
    );

    const loaded = new ClaudeUsageTracker({ filePath, monthProvider: () => '2026-12' });
    const beforeNew = loaded.snapshot();
    expect(beforeNew.estimatedUsd).toBeCloseTo(2.0, 9);
    expect(beforeNew.inputTokens).toBe(300_000);
    expect(beforeNew.outputTokens).toBe(150_000);

    // Adding new 5.6 usage accumulates cleanly alongside historical 5.5 tallies
    loaded.record(CLAUDE_SONNET, 100_000, 50_000); // +$0.70
    const afterNew = loaded.snapshot();
    expect(afterNew.estimatedUsd).toBeCloseTo(2.7, 9);
    expect(afterNew.inputTokens).toBe(400_000);
    expect(afterNew.outputTokens).toBe(200_000);
  });

  it('writes Sonnet down under the name beta.10 and older price, so the month costs the same in one of those', () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-sonnet-back-'));
    dirs.push(dir);
    const filePath = join(dir, 'usage.json');
    const month = '2027-01';
    const written = () => (JSON.parse(readFileSync(filePath, 'utf8')) as { usage: { inputByModel: Record<string, number>; outputByModel: Record<string, number> } }).usage;

    // What beta.11 to beta.18 left, beside older tallies: put right as it is read.
    writeFileSync(filePath, JSON.stringify({
      version: 3,
      monthlyLimitUsd: 5.0,
      usage: {
        month,
        inputByModel: { 'claude-sonnet-5-5': 100_000, 'claude-sonnet-5-6': 200_000, 'claude-sonnet-5-6:cache_read:batch': 1_000_000, 'claude-haiku-5-5': 10 },
        outputByModel: { 'claude-sonnet-5-6': 50_000 },
        previousMonthUsd: 1.5,
      },
    }));
    const tracker = new ClaudeUsageTracker({ filePath, monthProvider: () => month });
    expect(tracker.snapshot().estimatedUsd).toBeCloseTo(1.150001, 9);
    expect(written().inputByModel).toEqual({ 'claude-sonnet-5-5': 300_000, 'claude-sonnet-5-5:cache_read:batch': 1_000_000, 'claude-haiku-5-5': 10 });
    expect(written().outputByModel).toEqual({ 'claude-sonnet-5-5': 50_000 });

    tracker.record(CLAUDE_SONNET, 100_000, 50_000); // +$0.70
    expect(written().inputByModel['claude-sonnet-5-5']).toBe(400_000);
    expect(JSON.stringify(written())).not.toContain('claude-sonnet-5-6');
    const again = new ClaudeUsageTracker({ filePath, monthProvider: () => month }).snapshot();
    expect(again.estimatedUsd).toBeCloseTo(1.850001, 9);
    expect(again.previousMonthUsd).toBe(1.5);
  });

  it('computes daily Gemini RPD date key at America/Los_Angeles PT midnight across PST and PDT (P2-01)', () => {
    // PST (UTC-8): 2026-12-19 16:59 KST = 2026-12-18 23:59 PT; 17:00 KST = 2026-12-19 00:00 PT
    expect(currentPacificYearMonthDay(new Date('2026-12-19T07:59:59Z'))).toBe('2026-12-18');
    expect(currentPacificYearMonthDay(new Date('2026-12-19T08:00:00Z'))).toBe('2026-12-19');

    // PDT (UTC-7): 2026-07-10 15:59 KST = 2026-07-09 23:59 PT; 16:00 KST = 2026-07-10 00:00 PT
    expect(currentPacificYearMonthDay(new Date('2026-07-10T06:59:59Z'))).toBe('2026-07-09');
    expect(currentPacificYearMonthDay(new Date('2026-07-10T07:00:00Z'))).toBe('2026-07-10');
  });
});
