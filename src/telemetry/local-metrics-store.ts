import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { IntentType, IntentUsageMetrics, LocalMetricsSnapshot, McpExecutionMetric } from '../types';
import { createEmptyMetrics, INTENTS, metricsToCsv, createTokenSavingsReport } from './token-usage-tracker';

const TOOL_NAMES = new Set(['search_code', 'get_symbol_graph', 'get_architecture_rules', 'find_reusable_components', 'find_similar_implementations', 'find_test_evidence', 'understand_project', 'plan_feature', 'diagnose_bug', 'get_change_impact']);
export type MetricEvent =
  | { readonly type: 'intent-request'; readonly intent: IntentType }
  | { readonly type: 'request'; readonly intent: IntentType; readonly baselineTokens: number; readonly optimizedTokens: number }
  | { readonly type: 'execution-start'; readonly execution: McpExecutionMetric; readonly intent?: IntentType }
  | { readonly type: 'execution-complete'; readonly execution: McpExecutionMetric; readonly intent?: IntentType }
  | { readonly type: 'tool'; readonly name: string; readonly resultTokens: number; readonly intent?: IntentType; readonly latencyMs?: number; readonly execution?: McpExecutionMetric }
  | { readonly type: 'cache'; readonly hit: boolean }
  | { readonly type: 'indexing'; readonly durationMs: number; readonly indexSizeBytes: number }
  | { readonly type: 'retrieval'; readonly latencyMs: number }
  | { readonly type: 'suggestion'; readonly outcome: 'accepted' | 'rejected' | 'edited' }
  | { readonly type: 'compile' | 'test'; readonly success: boolean }
  | { readonly type: 'architecture'; readonly violations: number };

/** Persists aggregate counters only. Event inputs intentionally have no fields for text, paths, or content. */
export class LocalMetricsStore {
  private snapshot: LocalMetricsSnapshot | undefined;
  private queue: Promise<void> = Promise.resolve();
  private loadError: string | undefined;

  public constructor(private readonly filePath: string) {}

  public async initialize(): Promise<void> {
    if (this.snapshot) return;
    this.snapshot = await this.readFromDisk();
  }

  public async record(event: MetricEvent): Promise<void> {
    await this.serialize(async () => {
      await this.withFileLock(async () => {
        this.snapshot = await this.readFromDisk();
        this.snapshot = applyEvent(this.snapshot, event);
        await this.persist();
      });
    });
  }

  public async getSnapshot(): Promise<LocalMetricsSnapshot> {
    await this.queue;
    await this.initialize();
    await this.withFileLock(async () => { this.snapshot = await this.readFromDisk(); });
    return structuredClone(this.snapshot!);
  }

  public async getReport(): Promise<ReturnType<typeof createTokenSavingsReport>> {
    try {
      const report = createTokenSavingsReport(await this.getSnapshot());
      return this.loadError ? { ...report, error: this.loadError } : report;
    } catch {
      return {
        ...createTokenSavingsReport(createEmptyMetrics()),
        lastUpdatedAt: '',
        error: 'Local metrics are unavailable; usage values could not be loaded.'
      };
    }
  }

  public async exportJson(): Promise<string> { return `${JSON.stringify(await this.getReport(), null, 2)}\n`; }
  public async exportCsv(): Promise<string> { return `${metricsToCsv(await this.getReport())}\r\n`; }

  public async clear(): Promise<void> {
    await this.serialize(async () => this.withFileLock(async () => { this.snapshot = createEmptyMetrics(); await this.persist(); }));
  }

  private serialize(operation: () => Promise<void>): Promise<void> {
    const pending = this.queue.then(operation, operation);
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  private async persist(): Promise<void> {
    const snapshot = this.snapshot!;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(snapshot)}\n`, { encoding: 'utf8', flag: 'wx' });
      await fs.rename(temporary, this.filePath);
      this.loadError = undefined;
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async readFromDisk(): Promise<LocalMetricsSnapshot> {
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object' || !('schemaVersion' in raw) || (raw.schemaVersion !== 1 && raw.schemaVersion !== 2)) {
        throw new Error('Unsupported local metrics schema.');
      }
      const snapshot = sanitizeSnapshot(raw);
      this.loadError = undefined;
      return snapshot;
    } catch (error) {
      if (isMissingFile(error)) {
        this.loadError = undefined;
        return createEmptyMetrics('');
      }
      this.loadError = 'Local metrics could not be read; displayed usage may be incomplete.';
      return createEmptyMetrics('');
    }
  }

  private async withFileLock(operation: () => Promise<void>): Promise<void> {
    const lockPath = `${this.filePath}.lock`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const deadline = Date.now() + 10_000;
    let lock: Awaited<ReturnType<typeof fs.open>> | undefined;
    while (!lock) {
      try { lock = await fs.open(lockPath, 'wx'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        try { if (Date.now() - (await fs.stat(lockPath)).mtimeMs > 30_000) await fs.rm(lockPath, { force: true }); } catch { /* another writer released it */ }
        if (Date.now() >= deadline) throw new Error('Timed out waiting for the local metrics store lock.');
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
    try { await operation(); }
    finally { await lock.close(); await fs.rm(lockPath, { force: true }); }
  }
}

function applyEvent(current: LocalMetricsSnapshot, event: MetricEvent): LocalMetricsSnapshot {
  const next = { ...current, updatedAt: new Date().toISOString() };
  switch (event.type) {
    case 'intent-request': {
      const old = current.requestsByIntent[event.intent];
      next.requestsByIntent = { ...current.requestsByIntent, [event.intent]: { ...old, requests: old.requests + 1 } };
      break;
    }
    case 'request': {
      const baseline = number(event.baselineTokens);
      const optimized = number(event.optimizedTokens);
      const saved = baseline - optimized;
      const old = current.requestsByIntent[event.intent];
      next.requestsByIntent = { ...current.requestsByIntent, [event.intent]: baseline > 0 ? {
        ...old,
        requests: old.requests + 1, measuredRequests: old.measuredRequests + 1, baselineTokens: old.baselineTokens + baseline,
        optimizedTokens: old.optimizedTokens + optimized, tokensSaved: old.tokensSaved + saved,
        savingsPercentTotal: old.savingsPercentTotal + saved / baseline * 100,
        comparableRequests: old.comparableRequests + 1,
        comparableBaselineTokens: old.comparableBaselineTokens + baseline,
        comparableOptimizedTokens: old.comparableOptimizedTokens + optimized,
        comparableTokensSaved: old.comparableTokensSaved + saved
      } : { ...old, requests: old.requests + 1 } };
      break;
    }
    case 'execution-start': {
      const execution = sanitizeExecution({ ...event.execution, status: 'running' });
      const currentExecutionIndex = findLatestExecutionIndex(current.toolExecutions, executionKey(execution));
      if (currentExecutionIndex >= 0) return current;
      next.toolExecutions = [...current.toolExecutions, execution].slice(-200);
      next.toolCalls += 1;
      if (TOOL_NAMES.has(execution.toolName)) {
        next.toolCallsByName = { ...current.toolCallsByName, [execution.toolName]: (current.toolCallsByName[execution.toolName] ?? 0) + 1 };
      }
      if (event.intent) {
        const old = current.requestsByIntent[event.intent];
        next.requestsByIntent = { ...current.requestsByIntent, [event.intent]: { ...old, requests: old.requests + 1 } };
      }
      break;
    }
    case 'execution-complete': {
      const execution = sanitizeExecution(event.execution);
      const key = executionKey(execution);
      const runningIndex = findLatestExecutionIndex(current.toolExecutions, key, true);
      const existingIndex = runningIndex >= 0 ? runningIndex : findLatestExecutionIndex(current.toolExecutions, key);
      const existing = existingIndex >= 0 ? current.toolExecutions[existingIndex] : undefined;
      if (runningIndex < 0 && existing) return current;
      const completed = {
        ...existing,
        ...execution,
        status: execution.status === 'running' || execution.status === 'unknown' ? 'success' : execution.status
      } satisfies McpExecutionMetric;
      const executions = [...current.toolExecutions];
      if (existingIndex >= 0) executions[existingIndex] = completed;
      else {
        executions.push(completed);
        next.toolCalls += 1;
        if (TOOL_NAMES.has(completed.toolName)) {
          next.toolCallsByName = { ...current.toolCallsByName, [completed.toolName]: (current.toolCallsByName[completed.toolName] ?? 0) + 1 };
        }
        if (event.intent) {
          const old = current.requestsByIntent[event.intent];
          next.requestsByIntent = { ...current.requestsByIntent, [event.intent]: { ...old, requests: old.requests + 1 } };
        }
      }
      next.toolExecutions = executions.slice(-200);
      if (completed.estimatedTokens !== undefined) {
        next.toolResultTokens += number(completed.estimatedTokens);
        next.returnedTokensMeasured = true;
        if (current.measuredResponseCount !== undefined) next.measuredResponseCount = current.measuredResponseCount + 1;
      }
      if (completed.durationMs !== undefined && completed.durationMs >= 0) {
        next.mcpResponseCount += 1;
        next.mcpResponseDurationMs += completed.durationMs;
      }
      break;
    }
    case 'tool': {
      if (!TOOL_NAMES.has(event.name)) return next;
      next.toolCalls = current.toolCalls + 1;
      next.toolResultTokens = current.toolResultTokens + number(event.resultTokens);
      next.returnedTokensMeasured = true;
      if (current.measuredResponseCount !== undefined) next.measuredResponseCount = current.measuredResponseCount + 1;
      next.toolCallsByName = { ...current.toolCallsByName, [event.name]: (current.toolCallsByName[event.name] ?? 0) + 1 };
      if (event.intent) {
        const old = current.requestsByIntent[event.intent];
        next.requestsByIntent = { ...current.requestsByIntent, [event.intent]: { ...old, requests: old.requests + 1 } };
      }
      if (event.latencyMs !== undefined) { next.retrievalCount += 1; next.retrievalLatencyMs += number(event.latencyMs); }
      if (event.execution) {
        const execution = sanitizeExecution(event.execution);
        const index = current.toolExecutions.findIndex((item) => executionKey(item) === executionKey(execution));
        const executions = [...current.toolExecutions];
        if (index >= 0) executions[index] = execution;
        else executions.push(execution);
        next.toolExecutions = executions.slice(-200);
      }
      break;
    }
    case 'cache': if (event.hit) next.cacheHits += 1; else next.cacheMisses += 1; break;
    case 'indexing': next.indexingRuns += 1; next.indexingDurationMs += number(event.durationMs); next.indexSizeBytes = number(event.indexSizeBytes); break;
    case 'retrieval': next.retrievalCount += 1; next.retrievalLatencyMs += number(event.latencyMs); break;
    case 'suggestion':
      if (event.outcome === 'accepted') next.acceptedSuggestions += 1;
      else if (event.outcome === 'rejected') next.rejectedSuggestions += 1;
      else next.userEditsAfterSuggestion += 1;
      break;
    case 'compile': next[event.success ? 'compileSuccesses' : 'compileFailures'] += 1; break;
    case 'test': next[event.success ? 'testSuccesses' : 'testFailures'] += 1; break;
    case 'architecture': next.architectureViolations += number(event.violations); break;
  }
  return next;
}

function sanitizeSnapshot(raw: unknown): LocalMetricsSnapshot {
  const empty = createEmptyMetrics();
  if (!raw || typeof raw !== 'object') return empty;
  const value = raw as Partial<Omit<LocalMetricsSnapshot, 'schemaVersion'>> & { readonly schemaVersion?: unknown };
  if (value.schemaVersion !== 1 && value.schemaVersion !== 2) return empty;
  const rawByIntent = value.requestsByIntent as Partial<LocalMetricsSnapshot['requestsByIntent']> | undefined;
  const requestsByIntent = Object.fromEntries(INTENTS.map((intent) => {
    const metrics = rawByIntent?.[intent];
    return [intent, metrics ? {
      requests: number(metrics.requests), measuredRequests: number(metrics.measuredRequests), baselineTokens: number(metrics.baselineTokens),
      optimizedTokens: number(metrics.optimizedTokens), tokensSaved: number(metrics.tokensSaved),
      savingsPercentTotal: finite(metrics.savingsPercentTotal),
      comparableRequests: number((metrics as IntentUsageMetrics).comparableRequests),
      comparableBaselineTokens: number((metrics as IntentUsageMetrics).comparableBaselineTokens),
      comparableOptimizedTokens: number((metrics as IntentUsageMetrics).comparableOptimizedTokens),
      comparableTokensSaved: number((metrics as IntentUsageMetrics).comparableTokensSaved)
    } : empty.requestsByIntent[intent]];
  })) as LocalMetricsSnapshot['requestsByIntent'];
  const toolCallsByName = Object.fromEntries(Object.entries(value.toolCallsByName ?? {}).filter(([name]) => TOOL_NAMES.has(name)).map(([name, count]) => [name, number(count)]));
  const toolExecutions = Array.isArray(value.toolExecutions)
    ? value.toolExecutions.filter(isExecution).slice(-200).map(sanitizeExecution)
    : [];
  const hasLegacyReturnedTokens = value.schemaVersion === 1 && typeof value.toolResultTokens === 'number' && Number.isFinite(value.toolResultTokens);
  return {
    ...empty, updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '', requestsByIntent,
    toolCalls: number(value.toolCalls), toolResultTokens: number(value.toolResultTokens),
    returnedTokensMeasured: value.schemaVersion === 2 ? value.returnedTokensMeasured === true : hasLegacyReturnedTokens,
    measuredResponseCount: value.schemaVersion === 2 && Number.isSafeInteger(value.measuredResponseCount)
      ? number(value.measuredResponseCount) : undefined,
    mcpResponseCount: value.schemaVersion === 2 ? number(value.mcpResponseCount) : 0,
    mcpResponseDurationMs: value.schemaVersion === 2 ? number(value.mcpResponseDurationMs) : 0,
    toolCallsByName, toolExecutions,
    cacheHits: number(value.cacheHits), cacheMisses: number(value.cacheMisses), indexingRuns: number(value.indexingRuns),
    indexingDurationMs: number(value.indexingDurationMs), indexSizeBytes: number(value.indexSizeBytes),
    retrievalCount: number(value.retrievalCount), retrievalLatencyMs: number(value.retrievalLatencyMs),
    acceptedSuggestions: number(value.acceptedSuggestions), rejectedSuggestions: number(value.rejectedSuggestions),
    userEditsAfterSuggestion: number(value.userEditsAfterSuggestion), compileSuccesses: number(value.compileSuccesses),
    compileFailures: number(value.compileFailures), testSuccesses: number(value.testSuccesses),
    testFailures: number(value.testFailures), architectureViolations: number(value.architectureViolations)
  };
}
function isExecution(value: unknown): value is McpExecutionMetric {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<McpExecutionMetric>;
  return typeof item.requestId === 'string' && item.requestId.length > 0 && typeof item.toolName === 'string'
    && (item.toolName === 'unknown' || TOOL_NAMES.has(item.toolName));
}
function sanitizeExecution(value: McpExecutionMetric): McpExecutionMetric {
  return {
    requestId: value.requestId.slice(0, 64),
    ...(typeof value.executionId === 'string' && value.executionId.length > 0 ? { executionId: value.executionId.slice(0, 64) } : {}),
    ...(typeof value.protocolRequestId === 'string' && value.protocolRequestId.length > 0 ? { protocolRequestId: value.protocolRequestId.slice(0, 64) } : {}),
    ...(typeof value.serverSessionId === 'string' && value.serverSessionId.length > 0 ? { serverSessionId: value.serverSessionId.slice(0, 64) } : {}),
    toolName: value.toolName,
    status: value.status === 'running' || value.status === 'success' || value.status === 'failed' || value.status === 'cancelled' ? value.status : 'unknown',
    ...(typeof value.workspaceId === 'string' ? { workspaceId: value.workspaceId.slice(0, 64) } : {}),
    ...(validTimestamp(value.startedAt) ? { startedAt: value.startedAt } : {}),
    ...(validTimestamp(value.completedAt) ? { completedAt: value.completedAt } : {}),
    ...(typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs >= 0 ? { durationMs: value.durationMs } : {}),
    ...(Number.isFinite(value.responseBytes) ? { responseBytes: number(value.responseBytes) } : {}),
    ...(Number.isFinite(value.estimatedTokens) ? { estimatedTokens: number(value.estimatedTokens) } : {}),
    ...(typeof value.estimator === 'string' ? { estimator: value.estimator.slice(0, 80) } : {}),
    ...(Number.isFinite(value.resultCount) ? { resultCount: number(value.resultCount) } : {}),
    ...(typeof value.indexRevision === 'string' ? { indexRevision: value.indexRevision.slice(0, 128) } : {}),
    ...(typeof value.truncated === 'boolean' ? { truncated: value.truncated } : {})
  };
}
function executionKey(value: McpExecutionMetric): string {
  const identity = value.executionId ? `${value.serverSessionId ?? ''}\0${value.executionId}` : value.requestId;
  return `${value.workspaceId ?? ''}\0${identity}`;
}
function findLatestExecutionIndex(executions: readonly McpExecutionMetric[], key: string, runningOnly = false): number {
  for (let index = executions.length - 1; index >= 0; index -= 1) {
    const execution = executions[index];
    if (execution && executionKey(execution) === key && (!runningOnly || execution.status === 'running')) return index;
  }
  return -1;
}
function validTimestamp(value: unknown): value is string { return typeof value === 'string' && !Number.isNaN(Date.parse(value)); }
function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
function number(value: unknown): number { return Number.isFinite(value) ? Math.max(0, Math.trunc(value as number)) : 0; }
function finite(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) ? value : 0; }
