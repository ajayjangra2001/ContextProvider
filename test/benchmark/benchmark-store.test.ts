/**
 * Tests for BenchmarkStore, computePairResult, and createBlankBenchmarkRun.
 *
 * All fixtures are synthetic. No live benchmark data is loaded.
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BenchmarkStore,
  computePairResult,
  createBlankBenchmarkRun,
  type BenchmarkRun,
} from '../../src/benchmark/benchmark-store';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const roots: string[] = [];
async function fixture(): Promise<{ root: string; file: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cp-benchmark-test-'));
  roots.push(root);
  return { root, file: path.join(root, 'benchmark-runs.json') };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })));
});

function makeRun(overrides: Partial<BenchmarkRun> = {}): BenchmarkRun {
  return {
    schemaVersion: 1,
    benchmarkId: 'bench-1',
    taskId: 'explain-architecture',
    pairId: 'pair-1',
    runId: 'baseline-pair-1',
    condition: 'baseline',
    assistant: 'github-copilot',
    repositoryId: 'owner/repo',
    repositoryCommit: 'abc123',
    model: 'gpt-4o',
    configurationId: null,
    extensionVersion: null,
    integration: 'mcp-stdio',
    timestamp: '2026-01-01T00:00:00.000Z',
    inputTokens: 24_500,
    outputTokens: 1_200,
    cachedInputTokens: null,
    tokenAccountingSemantics: null,
    measurementSource: 'User-entered measured usage',
    measurementKind: 'manual',
    usageCoverage: 'unknown',
    endToEndDurationMs: 95_000,
    approvalWaitMs: null,
    contextProviderRetrievalDurationMs: null,
    indexState: 'unknown',
    outcome: 'passed',
    acceptanceCriteria: null,
    reviewerReference: null,
    sourceReference: null,
    limitations: null,
    collectionMethod: 'manual',
    ...overrides,
  };
}

function cpRun(overrides: Partial<BenchmarkRun> = {}): BenchmarkRun {
  return makeRun({
    runId: 'cp-pair-1',
    condition: 'contextprovider',
    inputTokens: 18_000,
    endToEndDurationMs: 72_000,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// computePairResult — pure calculation
// ---------------------------------------------------------------------------

describe('computePairResult', () => {
  it('calculates positive token reduction', () => {
    const result = computePairResult(makeRun(), cpRun());
    expect(result.inputTokensSaved).toBe(6_500);
    expect(result.inputTokenReductionPercent).toBeCloseTo(26.53, 1);
    expect(result.tokenComparisonAvailable).toBe(true);
  });

  it('calculates negative savings (ContextProvider used more tokens)', () => {
    const result = computePairResult(makeRun(), cpRun({ inputTokens: 30_000 }));
    expect(result.inputTokensSaved).toBe(-5_500);
    expect(result.inputTokenReductionPercent).toBeCloseTo(-22.45, 1);
    expect(result.tokenComparisonAvailable).toBe(true);
  });

  it('returns null for token comparison when baseline is zero', () => {
    const result = computePairResult(makeRun({ inputTokens: 0 }), cpRun());
    expect(result.tokenComparisonAvailable).toBe(false);
    expect(result.inputTokensSaved).toBeNull();
    expect(result.inputTokenReductionPercent).toBeNull();
  });

  it('returns null for token comparison when baseline inputTokens is null', () => {
    const result = computePairResult(makeRun({ inputTokens: null }), cpRun());
    expect(result.tokenComparisonAvailable).toBe(false);
    expect(result.inputTokensSaved).toBeNull();
  });

  it('calculates timing comparison', () => {
    const result = computePairResult(makeRun(), cpRun());
    expect(result.taskTimeSavedMs).toBe(23_000);
    expect(result.taskTimeReductionPercent).toBeCloseTo(24.21, 1);
    expect(result.timingComparisonAvailable).toBe(true);
  });

  it('returns null for timing when baseline duration is null', () => {
    const result = computePairResult(makeRun({ endToEndDurationMs: null }), cpRun());
    expect(result.timingComparisonAvailable).toBe(false);
    expect(result.taskTimeSavedMs).toBeNull();
    expect(result.taskTimeReductionPercent).toBeNull();
  });

  it('reports missing timing but valid token comparison', () => {
    const result = computePairResult(
      makeRun({ endToEndDurationMs: null }),
      cpRun({ endToEndDurationMs: null }),
    );
    expect(result.tokenComparisonAvailable).toBe(true);
    expect(result.timingComparisonAvailable).toBe(false);
  });

  it('flags mixed measurement kinds', () => {
    const result = computePairResult(
      makeRun({ measurementKind: 'measured' }),
      cpRun({ measurementKind: 'manual' }),
    );
    expect(result.mixedMeasurementKinds).toBe(true);
  });

  it('flags partial usage coverage', () => {
    const result = computePairResult(
      makeRun({ usageCoverage: 'partial' }),
      cpRun(),
    );
    expect(result.partialUsage).toBe(true);
  });

  it('flags bothPassed correctly', () => {
    expect(computePairResult(makeRun(), cpRun()).bothPassed).toBe(true);
    expect(computePairResult(makeRun({ outcome: 'failed' }), cpRun()).bothPassed).toBe(false);
    expect(computePairResult(makeRun(), cpRun({ outcome: 'timedOut' })).bothPassed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// BenchmarkStore — import, persist, reload
// ---------------------------------------------------------------------------

describe('BenchmarkStore', () => {
  it('imports a valid pair, calculates comparison, persists, and reloads', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const rawRuns = [makeRun(), cpRun()];
    const result = await store.import(rawRuns, '2026-01-01T00:00:00.000Z');

    expect(result.accepted).toBe(2);
    expect(result.rejected).toBe(0);
    expect(result.validationErrors).toHaveLength(0);

    const c = result.comparison;
    expect(c.compatiblePairCount).toBe(1);
    expect(c.sumBaselineInputTokens).toBe(24_500);
    expect(c.sumContextProviderInputTokens).toBe(18_000);
    expect(c.aggregateInputTokensSaved).toBe(6_500);
    expect(c.aggregateInputTokenReductionPercent).toBeCloseTo(26.53, 1);

    // Reloads correctly
    const reloaded = await new BenchmarkStore(file).getComparison();
    expect(reloaded).not.toBeNull();
    expect(reloaded!.aggregateInputTokensSaved).toBe(6_500);
  });

  it('reports negative savings without hiding them', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import([makeRun(), cpRun({ inputTokens: 30_000 })], new Date().toISOString());
    const c = await store.getComparison();
    expect(c).not.toBeNull();
    expect(c!.aggregateInputTokensSaved).toBe(-5_500);
    expect(c!.aggregateInputTokenReductionPercent).toBeCloseTo(-22.45, 1);
  });

  it('returns null when no benchmark has been imported', async () => {
    const { file } = await fixture();
    const c = await new BenchmarkStore(file).getComparison();
    expect(c).toBeNull();
  });

  it('returns unavailable for zero denominator without returning NaN or Infinity', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import(
      [makeRun({ inputTokens: 0 }), cpRun({ inputTokens: 500 })],
      new Date().toISOString(),
    );
    const c = await store.getComparison();
    expect(c).not.toBeNull();
    // tokenComparisonAvailable is false when baseline inputTokens is 0,
    // so aggregates over token-comparable pairs are null (not NaN or Infinity).
    expect(c!.aggregateInputTokensSaved).toBeNull();
    expect(c!.aggregateInputTokenReductionPercent).toBeNull();
    // sumBaselineInputTokens is null because there are no comparable pairs.
    expect(c!.sumBaselineInputTokens).toBeNull();
    // The pair was still formed
    expect(c!.compatiblePairCount).toBe(1);
  });

  it('reports timing comparison unavailable when both runs lack timing, but token comparison proceeds', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import(
      [
        makeRun({ endToEndDurationMs: null }),
        cpRun({ endToEndDurationMs: null }),
      ],
      new Date().toISOString(),
    );
    const c = await store.getComparison();
    expect(c).not.toBeNull();
    expect(c!.aggregateInputTokensSaved).toBe(6_500);
    expect(c!.avgBaselineDurationMs).toBeNull();
    expect(c!.avgContextProviderDurationMs).toBeNull();
  });

  it('excludes a run when the baseline is missing for a pair', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    // Only the ContextProvider run, no baseline for pair-1
    const result = await store.import([cpRun()], new Date().toISOString());
    expect(result.accepted).toBe(1);
    const c = result.comparison;
    expect(c.compatiblePairCount).toBe(0);
    expect(c.missingOrExcludedPairCount).toBeGreaterThan(0);
    expect(c.excludedReasons.some((r) => r.includes('missing baseline'))).toBe(true);
    expect(c.aggregateInputTokensSaved).toBeNull();
  });

  it('excludes a run when the ContextProvider run is missing for a pair', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const result = await store.import([makeRun()], new Date().toISOString());
    const c = result.comparison;
    expect(c.compatiblePairCount).toBe(0);
    expect(c.excludedReasons.some((r) => r.includes('missing contextprovider'))).toBe(true);
  });

  it('rejects a run with invalid schema version and reports it', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const bad = { ...makeRun(), schemaVersion: 99 };
    const result = await store.import([bad, cpRun()], new Date().toISOString());
    expect(result.rejected).toBe(1);
    expect(result.validationErrors[0]?.errors.some((e) => e.field === 'schemaVersion')).toBe(true);
    // The one accepted run still forms an incomplete pair
    expect(result.comparison.compatiblePairCount).toBe(0);
  });

  it('rejects a run with a missing required string field', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const bad = { ...makeRun(), assistant: '' };
    const result = await store.import([bad], new Date().toISOString());
    expect(result.rejected).toBe(1);
    expect(result.validationErrors[0]?.errors.some((e) => e.field === 'assistant')).toBe(true);
  });

  it('rejects a run with invalid condition value', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const bad = { ...makeRun(), condition: 'unknown-condition' };
    const result = await store.import([bad], new Date().toISOString());
    expect(result.rejected).toBe(1);
    expect(result.validationErrors[0]?.errors.some((e) => e.field === 'condition')).toBe(true);
  });

  it('rejects a run with a negative inputTokens value', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const bad = { ...makeRun(), inputTokens: -100 };
    const result = await store.import([bad], new Date().toISOString());
    expect(result.rejected).toBe(1);
    expect(result.validationErrors[0]?.errors.some((e) => e.field === 'inputTokens')).toBe(true);
  });

  it('rejects a run with a non-finite token value', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const bad = { ...makeRun(), inputTokens: Infinity };
    const result = await store.import([bad], new Date().toISOString());
    expect(result.rejected).toBe(1);
  });

  it('detects and excludes duplicate run IDs', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    // Two runs with the same runId
    const dup = makeRun({ runId: 'baseline-pair-1' });
    const result = await store.import([dup, dup, cpRun()], new Date().toISOString());
    // Deduplication keeps first; pair-1 is complete
    expect(result.accepted).toBeGreaterThanOrEqual(2);
    const c = result.comparison;
    expect(c.excludedReasons.some((r) => r.includes('Duplicate runId'))).toBe(true);
  });

  it('excludes pairs with incompatible assistant', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const result = await store.import(
      [
        makeRun({ assistant: 'github-copilot' }),
        cpRun({ assistant: 'other-assistant' }),
      ],
      new Date().toISOString(),
    );
    // Different assistants: comparison is flagged
    const c = result.comparison;
    expect(c.excludedReasons.some((r) => r.includes('different assistant'))).toBe(true);
    // Pair cannot be formed since only the first assistant is used
    expect(c.compatiblePairCount).toBe(0);
  });

  it('excludes pairs with incompatible model', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const result = await store.import(
      [makeRun({ model: 'gpt-4o' }), cpRun({ model: 'claude-3-5-sonnet' })],
      new Date().toISOString(),
    );
    const c = result.comparison;
    expect(c.excludedReasons.some((r) => r.includes('different model'))).toBe(true);
    expect(c.compatiblePairCount).toBe(0);
  });

  it('flags but does not exclude different repository commits', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const result = await store.import(
      [
        makeRun({ repositoryCommit: 'abc' }),
        cpRun({ repositoryCommit: 'def' }),
      ],
      new Date().toISOString(),
    );
    const c = result.comparison;
    expect(c.excludedReasons.some((r) => r.includes('different repository commits'))).toBe(true);
    // Pair is included but flagged
    expect(c.compatiblePairCount).toBe(1);
  });

  it('excludes pairs where taskId is mismatched', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const result = await store.import(
      [makeRun({ taskId: 'task-a' }), cpRun({ taskId: 'task-b' })],
      new Date().toISOString(),
    );
    const c = result.comparison;
    expect(c.excludedReasons.some((r) => r.includes('taskId mismatch'))).toBe(true);
    expect(c.compatiblePairCount).toBe(0);
  });

  it('calculates aggregate over multiple compatible pairs correctly', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    const rawRuns = [
      makeRun({ pairId: 'p1', runId: 'b-p1', inputTokens: 10_000 }),
      cpRun({ pairId: 'p1', runId: 'c-p1', inputTokens: 7_000 }),
      makeRun({ pairId: 'p2', runId: 'b-p2', inputTokens: 20_000, taskId: 'task-2' }),
      cpRun({ pairId: 'p2', runId: 'c-p2', inputTokens: 15_000, taskId: 'task-2' }),
    ];
    const result = await store.import(rawRuns, new Date().toISOString());
    const c = result.comparison;
    expect(c.compatiblePairCount).toBe(2);
    // sumBaselineInputTokens = 10_000 + 20_000 = 30_000
    expect(c.sumBaselineInputTokens).toBe(30_000);
    // sumContextProviderInputTokens = 7_000 + 15_000 = 22_000
    expect(c.sumContextProviderInputTokens).toBe(22_000);
    // aggregateInputTokensSaved = 8_000
    expect(c.aggregateInputTokensSaved).toBe(8_000);
    // aggregateInputTokenReductionPercent = 8_000 / 30_000 * 100 ≈ 26.67
    expect(c.aggregateInputTokenReductionPercent).toBeCloseTo(26.67, 1);
    expect(c.isSinglePair).toBe(false);
  });

  it('marks isSinglePair for a single-pair result', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import([makeRun(), cpRun()], new Date().toISOString());
    const c = await store.getComparison();
    expect(c!.isSinglePair).toBe(true);
  });

  it('reports estimated/manual usage flag', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import(
      [makeRun({ measurementKind: 'manual' }), cpRun({ measurementKind: 'manual' })],
      new Date().toISOString(),
    );
    const c = await store.getComparison();
    expect(c!.hasEstimatedUsage).toBe(true);
  });

  it('reports partial usage flag', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import(
      [makeRun({ usageCoverage: 'partial' }), cpRun()],
      new Date().toISOString(),
    );
    const c = await store.getComparison();
    expect(c!.hasPartialUsage).toBe(true);
  });

  it('reports unreviewed quality flag', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import(
      [makeRun({ outcome: 'notReviewed' }), cpRun()],
      new Date().toISOString(),
    );
    const c = await store.getComparison();
    expect(c!.hasUnreviewedQuality).toBe(true);
  });

  it('reports failed and timed-out outcomes', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import(
      [makeRun({ outcome: 'failed' }), cpRun({ outcome: 'timedOut' })],
      new Date().toISOString(),
    );
    const c = await store.getComparison();
    expect(c!.failedOrTimedOutCount).toBe(2);
    expect(c!.passedPairsCount).toBe(0);
  });

  it('clears stored data and returns null afterwards', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import([makeRun(), cpRun()], new Date().toISOString());
    expect(await store.getComparison()).not.toBeNull();
    await store.clear();
    expect(await new BenchmarkStore(file).getComparison()).toBeNull();
  });

  it('preserves last valid import when a failed import is called with all-invalid runs', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    // First import succeeds
    await store.import([makeRun(), cpRun()], new Date().toISOString());
    const before = await store.getComparison();
    expect(before).not.toBeNull();
    // Second import — all runs invalid, so file is not overwritten
    const result = await store.import([{ invalid: true }], new Date().toISOString());
    expect(result.accepted).toBe(0);
    expect(result.rejected).toBe(1);
    // File still has previous valid data
    const after = await new BenchmarkStore(file).getComparison();
    expect(after).not.toBeNull();
    expect(after!.aggregateInputTokensSaved).toBe(6_500);
  });

  it('workspace isolation: separate files produce independent comparisons', async () => {
    const a = await fixture();
    const b = await fixture();
    const storeA = new BenchmarkStore(a.file);
    const storeB = new BenchmarkStore(b.file);
    await storeA.import([makeRun(), cpRun()], new Date().toISOString());
    expect(await storeA.getComparison()).not.toBeNull();
    expect(await storeB.getComparison()).toBeNull();
  });

  it('round-trips null token values correctly', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import(
      [
        makeRun({ inputTokens: null, outputTokens: null }),
        cpRun({ inputTokens: null, outputTokens: null }),
      ],
      new Date().toISOString(),
    );
    const c = await store.getComparison();
    expect(c).not.toBeNull();
    expect(c!.sumBaselineInputTokens).toBeNull();
    expect(c!.aggregateInputTokensSaved).toBeNull();
    expect(c!.aggregateInputTokenReductionPercent).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// createBlankBenchmarkRun template
// ---------------------------------------------------------------------------

describe('createBlankBenchmarkRun', () => {
  it('produces an importable template with correct condition and pairId', () => {
    const baseline = createBlankBenchmarkRun('baseline', 'pair-x');
    const cp = createBlankBenchmarkRun('contextprovider', 'pair-x');
    expect(baseline['condition']).toBe('baseline');
    expect(cp['condition']).toBe('contextprovider');
    expect(baseline['pairId']).toBe('pair-x');
    expect(cp['pairId']).toBe('pair-x');
    expect(baseline['schemaVersion']).toBe(1);
    expect(baseline['measurementKind']).toBe('manual');
    expect(baseline['collectionMethod']).toBe('manual');
  });
});

// ---------------------------------------------------------------------------
// Partial-data rendering — cpOnly and baselineOnly fields
// ---------------------------------------------------------------------------

describe('partial-data fields (cpOnly / baselineOnly)', () => {
  it('populates cpOnlyInputTokens when only the contextprovider run has inputTokens', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    // baseline: inputTokens null; cp: inputTokens 2473
    await store.import([
      makeRun({ inputTokens: null }),
      cpRun({ inputTokens: 2473 }),
    ], new Date().toISOString());
    const c = await store.getComparison();
    expect(c).not.toBeNull();
    expect(c!.aggregateInputTokensSaved).toBeNull();   // no full comparison
    expect(c!.cpOnlyInputTokens).toBe(2473);           // partial — CP side known
    expect(c!.baselineOnlyInputTokens).toBeNull();     // baseline side null
  });

  it('populates baselineOnlyInputTokens when only the baseline run has inputTokens', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import([
      makeRun({ inputTokens: 24500 }),
      cpRun({ inputTokens: null }),
    ], new Date().toISOString());
    const c = await store.getComparison();
    expect(c).not.toBeNull();
    expect(c!.aggregateInputTokensSaved).toBeNull();
    expect(c!.cpOnlyInputTokens).toBeNull();
    expect(c!.baselineOnlyInputTokens).toBe(24500);
  });

  it('populates cpOnlyDurationMs when only the contextprovider run has endToEndDurationMs', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import([
      makeRun({ endToEndDurationMs: null }),
      cpRun({ endToEndDurationMs: 66000 }),
    ], new Date().toISOString());
    const c = await store.getComparison();
    expect(c).not.toBeNull();
    expect(c!.avgBaselineDurationMs).toBeNull();    // no full comparison
    expect(c!.cpOnlyDurationMs).toBe(66000);        // CP side known
    expect(c!.baselineOnlyDurationMs).toBeNull();   // baseline null
  });

  it('populates baselineOnlyDurationMs when only the baseline run has endToEndDurationMs', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import([
      makeRun({ endToEndDurationMs: 180000 }),
      cpRun({ endToEndDurationMs: null }),
    ], new Date().toISOString());
    const c = await store.getComparison();
    expect(c).not.toBeNull();
    expect(c!.avgBaselineDurationMs).toBeNull();
    expect(c!.baselineOnlyDurationMs).toBe(180000);
    expect(c!.cpOnlyDurationMs).toBeNull();
  });

  it('provides full comparison when both sides have both inputTokens and duration', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import([
      makeRun({ inputTokens: 24500, endToEndDurationMs: 180000 }),
      cpRun({ inputTokens: 2473,  endToEndDurationMs: 66000 }),
    ], new Date().toISOString());
    const c = await store.getComparison();
    expect(c).not.toBeNull();
    // Full token comparison
    expect(c!.aggregateInputTokensSaved).toBe(22027);
    expect(c!.aggregateInputTokenReductionPercent).toBeCloseTo(89.9, 0);
    expect(c!.sumBaselineInputTokens).toBe(24500);
    expect(c!.sumContextProviderInputTokens).toBe(2473);
    // Full timing comparison
    expect(c!.avgBaselineDurationMs).toBe(180000);
    expect(c!.avgContextProviderDurationMs).toBe(66000);
  });

  it('cpOnly fields return 0 when cp inputTokens is 0, since 0 is a valid stored value', async () => {
    const { file } = await fixture();
    const store = new BenchmarkStore(file);
    await store.import([
      makeRun({ inputTokens: null }),
      cpRun({ inputTokens: 0 }),
    ], new Date().toISOString());
    const c = await store.getComparison();
    // 0 is stored and surfaced as cpOnlyInputTokens: 0
    // tokenComparisonAvailable is false (baseline null), so aggregateInputTokensSaved is null
    expect(c!.aggregateInputTokensSaved).toBeNull();
    expect(c!.cpOnlyInputTokens).toBe(0);
  });
});
