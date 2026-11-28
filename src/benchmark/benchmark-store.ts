/**
 * BenchmarkStore — persists validated benchmark run records and calculates
 * comparisons from matched baseline / contextprovider pairs.
 *
 * Design constraints from the task brief:
 * - Each run has full identity (schemaVersion, benchmarkId, taskId, pairId,
 *   runId, condition, assistant, repository, model, etc.).
 * - Pairs are matched by pairId; mismatched pairs are flagged, not silently
 *   discarded.
 * - Missing denominators return null, never NaN or Infinity.
 * - Negative savings (more tokens with ContextProvider) remain visible.
 * - Manual-entry values are labelled as such; they are never presented as
 *   automatically captured telemetry.
 * - Calculations follow the formulas in Section 9 of the task brief exactly.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// Schema v1 types
// ---------------------------------------------------------------------------

export type BenchmarkCondition = 'baseline' | 'contextprovider';
export type BenchmarkOutcome = 'passed' | 'failed' | 'timedOut' | 'notReviewed';
export type BenchmarkMeasurementKind = 'measured' | 'estimated' | 'manual';
export type BenchmarkUsageCoverage = 'complete' | 'partial' | 'unknown';
export type BenchmarkIndexState = 'warm' | 'cold' | 'notApplicable' | 'unknown';
export type BenchmarkCollectionMethod = 'automatic' | 'imported' | 'manual';

/** One task run, baseline or contextprovider. schemaVersion 1. */
export interface BenchmarkRun {
  readonly schemaVersion: 1;
  // Identity
  readonly benchmarkId: string;
  readonly taskId: string;
  readonly pairId: string;
  readonly runId: string;
  readonly condition: BenchmarkCondition;
  readonly assistant: string;
  readonly repositoryId: string;
  readonly repositoryCommit: string | null;
  readonly model: string;
  readonly configurationId: string | null;
  readonly extensionVersion: string | null;
  readonly integration: string | null;
  readonly timestamp: string;
  // Usage
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly tokenAccountingSemantics: string | null;
  readonly measurementSource: string;
  readonly measurementKind: BenchmarkMeasurementKind;
  readonly usageCoverage: BenchmarkUsageCoverage;
  // Timing
  readonly endToEndDurationMs: number | null;
  readonly approvalWaitMs: number | null;
  readonly contextProviderRetrievalDurationMs: number | null;
  readonly indexState: BenchmarkIndexState;
  // Quality
  readonly outcome: BenchmarkOutcome;
  readonly acceptanceCriteria: string | null;
  readonly reviewerReference: string | null;
  // Evidence
  readonly sourceReference: string | null;
  readonly limitations: string | null;
  readonly collectionMethod: BenchmarkCollectionMethod;
}

/** A validated pair result. */
export interface BenchmarkPairResult {
  readonly pairId: string;
  readonly taskId: string;
  readonly baseline: BenchmarkRun;
  readonly contextprovider: BenchmarkRun;
  // Token comparison
  readonly inputTokensSaved: number | null;
  readonly inputTokenReductionPercent: number | null;
  // Timing comparison
  readonly taskTimeSavedMs: number | null;
  readonly taskTimeReductionPercent: number | null;
  // Flags
  readonly tokenComparisonAvailable: boolean;
  readonly timingComparisonAvailable: boolean;
  readonly mixedMeasurementKinds: boolean;
  readonly partialUsage: boolean;
  readonly bothPassed: boolean;
}

/** Aggregate result across all compatible pairs. */
export interface BenchmarkComparison {
  readonly schemaVersion: 1;
  readonly benchmarkId: string;
  readonly assistant: string;
  readonly model: string;
  readonly repositoryId: string;
  readonly collectedAt: string;
  readonly lastImportedAt: string;
  // Pairs
  readonly totalRuns: number;
  readonly compatiblePairCount: number;
  readonly missingOrExcludedPairCount: number;
  readonly excludedReasons: readonly string[];
  readonly pairs: readonly BenchmarkPairResult[];
  // Aggregate token metrics (over all compatible pairs that have token data on BOTH sides)
  readonly sumBaselineInputTokens: number | null;
  readonly sumContextProviderInputTokens: number | null;
  readonly aggregateInputTokensSaved: number | null;
  readonly aggregateInputTokenReductionPercent: number | null;
  // Partial token data — available even when only one side has inputTokens
  readonly cpOnlyInputTokens: number | null;        // sum of cp inputTokens across all pairs (for display)
  readonly baselineOnlyInputTokens: number | null;  // sum of baseline inputTokens across all pairs (for display)
  // Aggregate timing (over pairs that have timing data on BOTH sides)
  readonly avgBaselineDurationMs: number | null;
  readonly avgContextProviderDurationMs: number | null;
  // Partial timing — available even when only one side has endToEndDurationMs
  readonly cpOnlyDurationMs: number | null;       // avg cp duration across pairs that have it
  readonly baselineOnlyDurationMs: number | null; // avg baseline duration across pairs that have it
  // Outcome summary
  readonly passedPairsCount: number;
  readonly failedOrTimedOutCount: number;
  readonly notReviewedCount: number;
  // Flags shown in UI
  readonly hasEstimatedUsage: boolean;
  readonly hasPartialUsage: boolean;
  readonly hasUnreviewedQuality: boolean;
  readonly isSinglePair: boolean;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface BenchmarkRunValidationError {
  readonly field: string;
  readonly message: string;
}

function validateRun(run: unknown): { valid: true; run: BenchmarkRun } | { valid: false; errors: BenchmarkRunValidationError[] } {
  const errors: BenchmarkRunValidationError[] = [];
  if (!run || typeof run !== 'object') {
    return { valid: false, errors: [{ field: 'root', message: 'Run must be an object.' }] };
  }
  const r = run as Record<string, unknown>;

  if (r['schemaVersion'] !== 1) errors.push({ field: 'schemaVersion', message: 'Must be 1.' });
  for (const field of ['benchmarkId', 'taskId', 'pairId', 'runId', 'assistant', 'repositoryId', 'model', 'measurementSource', 'timestamp'] as const) {
    if (typeof r[field] !== 'string' || (r[field] as string).trim() === '') {
      errors.push({ field, message: `${field} must be a non-empty string.` });
    }
  }
  if (r['condition'] !== 'baseline' && r['condition'] !== 'contextprovider') {
    errors.push({ field: 'condition', message: 'Must be "baseline" or "contextprovider".' });
  }
  if (r['measurementKind'] !== 'measured' && r['measurementKind'] !== 'estimated' && r['measurementKind'] !== 'manual') {
    errors.push({ field: 'measurementKind', message: 'Must be "measured", "estimated", or "manual".' });
  }
  if (r['usageCoverage'] !== 'complete' && r['usageCoverage'] !== 'partial' && r['usageCoverage'] !== 'unknown') {
    errors.push({ field: 'usageCoverage', message: 'Must be "complete", "partial", or "unknown".' });
  }
  if (!['warm', 'cold', 'notApplicable', 'unknown'].includes(r['indexState'] as string)) {
    errors.push({ field: 'indexState', message: 'Must be "warm", "cold", "notApplicable", or "unknown".' });
  }
  if (!['passed', 'failed', 'timedOut', 'notReviewed'].includes(r['outcome'] as string)) {
    errors.push({ field: 'outcome', message: 'Must be "passed", "failed", "timedOut", or "notReviewed".' });
  }
  if (!['automatic', 'imported', 'manual'].includes(r['collectionMethod'] as string)) {
    errors.push({ field: 'collectionMethod', message: 'Must be "automatic", "imported", or "manual".' });
  }
  // Nullable number fields
  for (const field of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'endToEndDurationMs', 'approvalWaitMs', 'contextProviderRetrievalDurationMs'] as const) {
    const v = r[field];
    if (v !== null && v !== undefined) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        errors.push({ field, message: `${field} must be a non-negative finite number or null.` });
      }
    }
  }
  // inputTokens of 0 is suspicious but not invalid; a truly zero baseline is caught at pair-match time
  if (errors.length) return { valid: false, errors };

  const validated: BenchmarkRun = {
    schemaVersion: 1,
    benchmarkId: String(r['benchmarkId']).slice(0, 128),
    taskId: String(r['taskId']).slice(0, 128),
    pairId: String(r['pairId']).slice(0, 128),
    runId: String(r['runId']).slice(0, 128),
    condition: r['condition'] as BenchmarkCondition,
    assistant: String(r['assistant']).slice(0, 128),
    repositoryId: String(r['repositoryId']).slice(0, 256),
    repositoryCommit: r['repositoryCommit'] != null ? String(r['repositoryCommit']).slice(0, 128) : null,
    model: String(r['model']).slice(0, 128),
    configurationId: r['configurationId'] != null ? String(r['configurationId']).slice(0, 128) : null,
    extensionVersion: r['extensionVersion'] != null ? String(r['extensionVersion']).slice(0, 64) : null,
    integration: r['integration'] != null ? String(r['integration']).slice(0, 128) : null,
    timestamp: String(r['timestamp']).slice(0, 64),
    inputTokens: toFinitePositiveOrNull(r['inputTokens']),
    outputTokens: toFinitePositiveOrNull(r['outputTokens']),
    cachedInputTokens: toFinitePositiveOrNull(r['cachedInputTokens']),
    tokenAccountingSemantics: r['tokenAccountingSemantics'] != null ? String(r['tokenAccountingSemantics']).slice(0, 256) : null,
    measurementSource: String(r['measurementSource']).slice(0, 256),
    measurementKind: r['measurementKind'] as BenchmarkMeasurementKind,
    usageCoverage: r['usageCoverage'] as BenchmarkUsageCoverage,
    endToEndDurationMs: toFinitePositiveOrNull(r['endToEndDurationMs']),
    approvalWaitMs: toFinitePositiveOrNull(r['approvalWaitMs']),
    contextProviderRetrievalDurationMs: toFinitePositiveOrNull(r['contextProviderRetrievalDurationMs']),
    indexState: r['indexState'] as BenchmarkIndexState,
    outcome: r['outcome'] as BenchmarkOutcome,
    acceptanceCriteria: r['acceptanceCriteria'] != null ? String(r['acceptanceCriteria']).slice(0, 512) : null,
    reviewerReference: r['reviewerReference'] != null ? String(r['reviewerReference']).slice(0, 256) : null,
    sourceReference: r['sourceReference'] != null ? String(r['sourceReference']).slice(0, 256) : null,
    limitations: r['limitations'] != null ? String(r['limitations']).slice(0, 512) : null,
    collectionMethod: r['collectionMethod'] as BenchmarkCollectionMethod,
  };
  return { valid: true, run: validated };
}

function toFinitePositiveOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  return null;
}

// ---------------------------------------------------------------------------
// Pair matching and calculation
// ---------------------------------------------------------------------------

export function computePairResult(baseline: BenchmarkRun, cp: BenchmarkRun): BenchmarkPairResult {
  // Token comparison
  let inputTokensSaved: number | null = null;
  let inputTokenReductionPercent: number | null = null;
  const tokenComparisonAvailable =
    baseline.inputTokens !== null &&
    cp.inputTokens !== null &&
    baseline.inputTokens > 0;

  if (tokenComparisonAvailable && baseline.inputTokens !== null && cp.inputTokens !== null) {
    inputTokensSaved = baseline.inputTokens - cp.inputTokens;
    inputTokenReductionPercent = (inputTokensSaved / baseline.inputTokens) * 100;
  }

  // Timing comparison
  let taskTimeSavedMs: number | null = null;
  let taskTimeReductionPercent: number | null = null;
  const timingComparisonAvailable =
    baseline.endToEndDurationMs !== null &&
    cp.endToEndDurationMs !== null &&
    baseline.endToEndDurationMs > 0;

  if (timingComparisonAvailable && baseline.endToEndDurationMs !== null && cp.endToEndDurationMs !== null) {
    taskTimeSavedMs = baseline.endToEndDurationMs - cp.endToEndDurationMs;
    taskTimeReductionPercent = (taskTimeSavedMs / baseline.endToEndDurationMs) * 100;
  }

  const mixedMeasurementKinds = baseline.measurementKind !== cp.measurementKind;
  const partialUsage = baseline.usageCoverage !== 'complete' || cp.usageCoverage !== 'complete';
  const bothPassed = baseline.outcome === 'passed' && cp.outcome === 'passed';

  return {
    pairId: baseline.pairId,
    taskId: baseline.taskId,
    baseline,
    contextprovider: cp,
    inputTokensSaved,
    inputTokenReductionPercent,
    taskTimeSavedMs,
    taskTimeReductionPercent,
    tokenComparisonAvailable,
    timingComparisonAvailable,
    mixedMeasurementKinds,
    partialUsage,
    bothPassed,
  };
}

function computeComparison(
  runs: readonly BenchmarkRun[],
  collectedAt: string,
  lastImportedAt: string,
): BenchmarkComparison {
  if (runs.length === 0) {
    return emptyComparison(lastImportedAt);
  }

  // Check all runs share the same benchmarkId, assistant, model, repositoryId.
  // If runs span multiple benchmarks, group by benchmarkId — but for the initial
  // implementation we support a single benchmark group per store file.
  const benchmarkId = runs[0]!.benchmarkId;
  const assistant = runs[0]!.assistant;
  const model = runs[0]!.model;
  const repositoryId = runs[0]!.repositoryId;

  const excludedReasons: string[] = [];

  // Check for incompatible runs
  for (const run of runs) {
    if (run.assistant !== assistant) {
      excludedReasons.push(`Run ${run.runId}: different assistant ("${run.assistant}" vs "${assistant}"). Runs from different assistants cannot be paired.`);
    }
    if (run.model !== model) {
      excludedReasons.push(`Run ${run.runId}: different model ("${run.model}" vs "${model}"). Runs with different models cannot be paired.`);
    }
    if (run.repositoryId !== repositoryId) {
      excludedReasons.push(`Run ${run.runId}: different repositoryId ("${run.repositoryId}" vs "${repositoryId}"). Runs must be from the same repository.`);
    }
  }

  // Find duplicate run IDs
  const runIdsSeen = new Set<string>();
  for (const run of runs) {
    if (runIdsSeen.has(run.runId)) {
      excludedReasons.push(`Duplicate runId "${run.runId}" detected. Keeping first occurrence only.`);
    }
    runIdsSeen.add(run.runId);
  }

  // Deduplicate keeping first
  const deduplicated = deduplicateByRunId(runs);

  // Filter to compatible (same assistant, model, repositoryId)
  const compatible = deduplicated.filter(
    (r) => r.assistant === assistant && r.model === model && r.repositoryId === repositoryId,
  );

  // Group by pairId
  const byPair = new Map<string, { baseline?: BenchmarkRun; cp?: BenchmarkRun }>();
  for (const run of compatible) {
    const entry = byPair.get(run.pairId) ?? {};
    if (run.condition === 'baseline') {
      if (entry.baseline) {
        excludedReasons.push(`Pair ${run.pairId}: multiple baseline runs. Only the first is used.`);
      } else {
        entry.baseline = run;
      }
    } else {
      if (entry.cp) {
        excludedReasons.push(`Pair ${run.pairId}: multiple contextprovider runs. Only the first is used.`);
      } else {
        entry.cp = run;
      }
    }
    byPair.set(run.pairId, entry);
  }

  const pairs: BenchmarkPairResult[] = [];
  let missingConditions = 0;

  for (const [pairId, { baseline, cp }] of byPair) {
    if (!baseline) {
      excludedReasons.push(`Pair ${pairId}: missing baseline run. Comparison unavailable.`);
      missingConditions++;
      continue;
    }
    if (!cp) {
      excludedReasons.push(`Pair ${pairId}: missing contextprovider run. Comparison unavailable.`);
      missingConditions++;
      continue;
    }
    // Check compatible commits
    if (
      baseline.repositoryCommit !== null &&
      cp.repositoryCommit !== null &&
      baseline.repositoryCommit !== cp.repositoryCommit
    ) {
      excludedReasons.push(
        `Pair ${pairId}: different repository commits ("${baseline.repositoryCommit}" vs "${cp.repositoryCommit}"). Flagged but included; verify this is intentional.`,
      );
    }
    // Check compatible tasks
    if (baseline.taskId !== cp.taskId) {
      excludedReasons.push(`Pair ${pairId}: taskId mismatch ("${baseline.taskId}" vs "${cp.taskId}"). Excluded.`);
      missingConditions++;
      continue;
    }
    pairs.push(computePairResult(baseline, cp));
  }

  // Aggregate token metrics
  const pairsWithTokens = pairs.filter((p) => p.tokenComparisonAvailable);
  let sumBaselineInputTokens: number | null = null;
  let sumContextProviderInputTokens: number | null = null;
  let aggregateInputTokensSaved: number | null = null;
  let aggregateInputTokenReductionPercent: number | null = null;

  if (pairsWithTokens.length > 0) {
    sumBaselineInputTokens = pairsWithTokens.reduce((acc, p) => acc + (p.baseline.inputTokens ?? 0), 0);
    sumContextProviderInputTokens = pairsWithTokens.reduce((acc, p) => acc + (p.contextprovider.inputTokens ?? 0), 0);
    aggregateInputTokensSaved = sumBaselineInputTokens - sumContextProviderInputTokens;
    aggregateInputTokenReductionPercent =
      sumBaselineInputTokens > 0
        ? (aggregateInputTokensSaved / sumBaselineInputTokens) * 100
        : null;
  }

  // Partial token data — either side that has inputTokens even when comparison can't be computed
  const pairsWithCpTokens = pairs.filter((p) => p.contextprovider.inputTokens !== null);
  const pairsWithBaselineTokens = pairs.filter((p) => p.baseline.inputTokens !== null && p.baseline.inputTokens > 0);
  const cpOnlyInputTokens = pairsWithCpTokens.length > 0
    ? pairsWithCpTokens.reduce((acc, p) => acc + (p.contextprovider.inputTokens ?? 0), 0)
    : null;
  const baselineOnlyInputTokens = pairsWithBaselineTokens.length > 0
    ? pairsWithBaselineTokens.reduce((acc, p) => acc + (p.baseline.inputTokens ?? 0), 0)
    : null;

  // Aggregate timing
  const pairsWithTiming = pairs.filter((p) => p.timingComparisonAvailable);
  let avgBaselineDurationMs: number | null = null;
  let avgContextProviderDurationMs: number | null = null;

  if (pairsWithTiming.length > 0) {
    avgBaselineDurationMs =
      pairsWithTiming.reduce((acc, p) => acc + (p.baseline.endToEndDurationMs ?? 0), 0) / pairsWithTiming.length;
    avgContextProviderDurationMs =
      pairsWithTiming.reduce((acc, p) => acc + (p.contextprovider.endToEndDurationMs ?? 0), 0) / pairsWithTiming.length;
  }

  // Partial timing — either side that has endToEndDurationMs even when comparison can't be computed
  const pairsWithCpDuration = pairs.filter((p) => p.contextprovider.endToEndDurationMs !== null);
  const pairsWithBaselineDuration = pairs.filter((p) => p.baseline.endToEndDurationMs !== null && p.baseline.endToEndDurationMs > 0);
  const cpOnlyDurationMs = pairsWithCpDuration.length > 0
    ? pairsWithCpDuration.reduce((acc, p) => acc + (p.contextprovider.endToEndDurationMs ?? 0), 0) / pairsWithCpDuration.length
    : null;
  const baselineOnlyDurationMs = pairsWithBaselineDuration.length > 0
    ? pairsWithBaselineDuration.reduce((acc, p) => acc + (p.baseline.endToEndDurationMs ?? 0), 0) / pairsWithBaselineDuration.length
    : null;

  // Outcome summary
  const passedPairsCount = pairs.filter((p) => p.bothPassed).length;
  const failedOrTimedOutCount = runs.filter(
    (r) => r.outcome === 'failed' || r.outcome === 'timedOut',
  ).length;
  const notReviewedCount = runs.filter((r) => r.outcome === 'notReviewed').length;

  // Flags
  const hasEstimatedUsage = runs.some((r) => r.measurementKind === 'estimated' || r.measurementKind === 'manual');
  const hasPartialUsage = runs.some((r) => r.usageCoverage !== 'complete');
  const hasUnreviewedQuality = runs.some((r) => r.outcome === 'notReviewed');

  return {
    schemaVersion: 1,
    benchmarkId,
    assistant,
    model,
    repositoryId,
    collectedAt,
    lastImportedAt,
    totalRuns: runs.length,
    compatiblePairCount: pairs.length,
    missingOrExcludedPairCount: missingConditions + (runs.length - compatible.length) / 2,
    excludedReasons: [...new Set(excludedReasons)],
    pairs,
    sumBaselineInputTokens,
    sumContextProviderInputTokens,
    aggregateInputTokensSaved,
    aggregateInputTokenReductionPercent,
    cpOnlyInputTokens,
    baselineOnlyInputTokens,
    avgBaselineDurationMs,
    avgContextProviderDurationMs,
    cpOnlyDurationMs,
    baselineOnlyDurationMs,
    passedPairsCount,
    failedOrTimedOutCount,
    notReviewedCount,
    hasEstimatedUsage,
    hasPartialUsage,
    hasUnreviewedQuality,
    isSinglePair: pairs.length === 1,
  };
}

function deduplicateByRunId(runs: readonly BenchmarkRun[]): BenchmarkRun[] {
  const seen = new Set<string>();
  const result: BenchmarkRun[] = [];
  for (const run of runs) {
    if (!seen.has(run.runId)) {
      seen.add(run.runId);
      result.push(run);
    }
  }
  return result;
}

function emptyComparison(lastImportedAt: string): BenchmarkComparison {
  return {
    schemaVersion: 1,
    benchmarkId: '',
    assistant: '',
    model: '',
    repositoryId: '',
    collectedAt: lastImportedAt,
    lastImportedAt,
    totalRuns: 0,
    compatiblePairCount: 0,
    missingOrExcludedPairCount: 0,
    excludedReasons: [],
    pairs: [],
    sumBaselineInputTokens: null,
    sumContextProviderInputTokens: null,
    aggregateInputTokensSaved: null,
    aggregateInputTokenReductionPercent: null,
    cpOnlyInputTokens: null,
    baselineOnlyInputTokens: null,
    avgBaselineDurationMs: null,
    avgContextProviderDurationMs: null,
    cpOnlyDurationMs: null,
    baselineOnlyDurationMs: null,
    passedPairsCount: 0,
    failedOrTimedOutCount: 0,
    notReviewedCount: 0,
    hasEstimatedUsage: false,
    hasPartialUsage: false,
    hasUnreviewedQuality: false,
    isSinglePair: false,
  };
}

// ---------------------------------------------------------------------------
// File format: { schemaVersion: 1, runs: BenchmarkRun[], importedAt: string }
// ---------------------------------------------------------------------------

interface StoredData {
  readonly schemaVersion: 1;
  readonly importedAt: string;
  readonly collectedAt: string;
  readonly runs: readonly BenchmarkRun[];
}

// ---------------------------------------------------------------------------
// BenchmarkStore
// ---------------------------------------------------------------------------

export interface BenchmarkImportResult {
  readonly accepted: number;
  readonly rejected: number;
  readonly validationErrors: ReadonlyArray<{ runIndex: number; errors: BenchmarkRunValidationError[] }>;
  readonly comparison: BenchmarkComparison;
}

export class BenchmarkStore {
  private queue: Promise<void> = Promise.resolve();

  public constructor(private readonly filePath: string) {}

  /**
   * Import an array of raw run objects. Validates each one; rejects invalid runs
   * without discarding previously valid data. Replaces the entire stored set when
   * all required fields are present and valid, so callers can re-import corrected data.
   *
   * @param rawRuns - Untrusted array from user JSON input or manual entry.
   * @param collectedAt - ISO timestamp the user recorded the data, or now.
   */
  public async import(rawRuns: unknown[], collectedAt: string): Promise<BenchmarkImportResult> {
    return this.serialize(async () => {
      const accepted: BenchmarkRun[] = [];
      const rejected: Array<{ runIndex: number; errors: BenchmarkRunValidationError[] }> = [];

      for (let i = 0; i < rawRuns.length; i++) {
        const result = validateRun(rawRuns[i]);
        if (result.valid) {
          accepted.push(result.run);
        } else {
          rejected.push({ runIndex: i, errors: result.errors });
        }
      }

      const importedAt = new Date().toISOString();
      const comparison = computeComparison(accepted, collectedAt, importedAt);

      if (accepted.length > 0) {
        await this.persist({ schemaVersion: 1, importedAt, collectedAt, runs: accepted });
      }

      return { accepted: accepted.length, rejected: rejected.length, validationErrors: rejected, comparison };
    });
  }

  /** Returns the stored comparison, or null if no benchmark has been imported. */
  public async getComparison(): Promise<BenchmarkComparison | null> {
    return this.serialize(async () => {
      const data = await this.readFromDisk();
      if (!data) return null;
      return computeComparison(data.runs, data.collectedAt, data.importedAt);
    });
  }

  /** Removes all stored benchmark data after confirmation (the caller must confirm). */
  public async clear(): Promise<void> {
    return this.serialize(async () => {
      try {
        await fs.rm(this.filePath, { force: true });
        const lock = `${this.filePath}.lock`;
        await fs.rm(lock, { force: true });
      } catch {
        // Already absent
      }
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(operation, operation) as Promise<T>;
    this.queue = (pending as Promise<unknown>).catch(() => undefined) as Promise<void>;
    return pending;
  }

  private async persist(data: StoredData): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      await fs.rename(tmp, this.filePath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  private async readFromDisk(): Promise<StoredData | null> {
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object') return null;
      const r = raw as Record<string, unknown>;
      if (r['schemaVersion'] !== 1) return null;
      if (!Array.isArray(r['runs'])) return null;
      const runs = (r['runs'] as unknown[])
        .map((item) => validateRun(item))
        .filter((result): result is { valid: true; run: BenchmarkRun } => result.valid)
        .map((result) => result.run);
      return {
        schemaVersion: 1,
        importedAt: typeof r['importedAt'] === 'string' ? r['importedAt'] : new Date().toISOString(),
        collectedAt: typeof r['collectedAt'] === 'string' ? r['collectedAt'] : new Date().toISOString(),
        runs,
      };
    } catch {
      return null;
    }
  }
}

/** Returns a blank template run for manual entry guidance. */
export function createBlankBenchmarkRun(
  condition: BenchmarkCondition,
  pairId = 'pair-1',
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    benchmarkId: 'benchmark-1',
    taskId: 'task-1',
    pairId,
    runId: `${condition}-${pairId}-1`,
    condition,
    assistant: 'github-copilot',
    repositoryId: 'owner/repo',
    repositoryCommit: null,
    model: 'gpt-4o',
    configurationId: null,
    extensionVersion: null,
    integration: 'mcp-stdio',
    timestamp: new Date().toISOString(),
    inputTokens: null,
    outputTokens: null,
    cachedInputTokens: null,
    tokenAccountingSemantics: null,
    measurementSource: 'User-entered measured usage',
    measurementKind: 'manual',
    usageCoverage: 'unknown',
    endToEndDurationMs: null,
    approvalWaitMs: null,
    contextProviderRetrievalDurationMs: null,
    indexState: 'unknown',
    outcome: 'notReviewed',
    acceptanceCriteria: null,
    reviewerReference: null,
    sourceReference: null,
    limitations: null,
    collectionMethod: 'manual',
  };
}
