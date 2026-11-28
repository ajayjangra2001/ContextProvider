import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalMetricsStore } from '../../src/telemetry/local-metrics-store';
import { TelemetryService } from '../../src/telemetry/telemetry-service';

const roots: string[] = [];
async function fixture(): Promise<{ root: string; file: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-metrics-'));
  roots.push(root);
  return { root, file: path.join(root, 'metrics.json') };
}
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

describe('local metrics store', () => {
  it('aggregates telemetry events, tracks cache hits, persists, and exports JSON/CSV', async () => {
    const { file } = await fixture();
    const store = new LocalMetricsStore(file);
    await store.record({ type: 'request', intent: 'plan_feature', baselineTokens: 1_000, optimizedTokens: 750 });
    await store.record({ type: 'tool', name: 'search_code', resultTokens: 30, intent: 'general_question', latencyMs: 25 });
    await store.record({ type: 'cache', hit: true });
    await store.record({ type: 'cache', hit: false });
    await store.record({ type: 'indexing', durationMs: 500, indexSizeBytes: 2_000 });
    await store.record({ type: 'suggestion', outcome: 'accepted' });
    await store.record({ type: 'suggestion', outcome: 'edited' });
    await store.record({ type: 'compile', success: true });
    await store.record({ type: 'test', success: false });
    await store.record({ type: 'architecture', violations: 2 });
    const report = await new LocalMetricsStore(file).getReport();
    expect(report).toMatchObject({ totalRequests: 2, totalTokensSaved: 250, cacheHits: 1, cacheMisses: 1, cacheHitRate: 0.5, toolCalls: 0, retrievalCount: 1, averageRetrievalLatencyMs: 25, acceptedSuggestions: 1, userEditsAfterSuggestion: 1, compileSuccesses: 1, testFailures: 1, architectureViolations: 2 });
    expect(report.savingsByIntent.general_question.requests).toBe(1);
    expect(await store.exportJson()).toContain('"totalTokensSaved": 250');
    expect(await store.exportCsv()).toContain('totalTokensSaved');
  });

  it('stores only aggregate values and never persists prompt, source, path, or unknown tool content', async () => {
    const { file } = await fixture();
    const store = new LocalMetricsStore(file);
    const telemetry = new TelemetryService(store);
    await telemetry.recordRequest('general_question', 10, 5);
    await telemetry.recordToolCall('search_code', 20);
    await telemetry.recordToolCall('secret prompt src/private.ts', 99);
    const raw = await fs.readFile(file, 'utf8');
    expect(raw).not.toContain('secret prompt');
    expect(raw).not.toContain('src/private.ts');
    expect(raw).not.toContain('source');
    expect(raw).not.toContain('embedding');
    expect(raw).not.toContain('prompt');
    expect((await store.getReport()).toolCalls).toBe(0);
  });

  it('honors opt-out, clears metrics, and safely recovers a corrupt local file', async () => {
    const { file } = await fixture();
    await fs.writeFile(file, 'broken-json');
    const store = new LocalMetricsStore(file);
    const telemetry = new TelemetryService(store, () => false);
    await telemetry.recordRequest('write_tests', 100, 50);
    expect((await telemetry.getReport()).totalRequests).toBe(0);
    await store.record({ type: 'cache', hit: true });
    await store.clear();
    expect((await store.getReport()).cacheHits).toBe(0);
  });

  it('serializes concurrent writers without losing aggregate updates', async () => {
    const { file } = await fixture();
    const stores = Array.from({ length: 8 }, () => new LocalMetricsStore(file));
    await Promise.all(stores.map((store) => store.record({ type: 'cache', hit: true })));
    expect((await new LocalMetricsStore(file).getReport()).cacheHits).toBe(8);
  });

  it('reloads bounded MCP execution metrics written by the separate server process', async () => {
    const { file } = await fixture();
    const serverStore = new LocalMetricsStore(file);
    await serverStore.record({
      type: 'tool',
      name: 'search_code',
      resultTokens: 25,
      latencyMs: 42,
      execution: {
        requestId: 'hashed-request-id',
        toolName: 'search_code',
        durationMs: 42,
        responseBytes: 120,
        estimatedTokens: 25,
        estimator: 'unicode-codepoints-div-4/v1',
        resultCount: 2,
        indexRevision: 'rev-1',
        truncated: false
      }
    });

    const extensionStore = new LocalMetricsStore(file);
    const snapshot = await extensionStore.getSnapshot();
    expect(snapshot.toolCallsByName.search_code).toBe(1);
    expect(snapshot.toolExecutions).toHaveLength(1);
    expect(snapshot.toolExecutions[0]).toMatchObject({
      requestId: 'hashed-request-id',
      responseBytes: 120,
      estimatedTokens: 25,
      resultCount: 2,
      indexRevision: 'rev-1',
      truncated: false
    });
  });

  it('migrates schema v1 metrics without inventing response-count or duration measurements', async () => {
    const { file } = await fixture();
    await fs.writeFile(file, JSON.stringify({
      schemaVersion: 1,
      updatedAt: '2025-01-01T00:00:00.000Z',
      requestsByIntent: {
        understand_project: {
          requests: 3, measuredRequests: 3, baselineTokens: 1_200, optimizedTokens: 900,
          tokensSaved: 300, savingsPercentTotal: 75
        }
      },
      toolCalls: 2,
      toolResultTokens: 85,
      toolCallsByName: { search_code: 2 },
      toolExecutions: [{
        requestId: 'legacy-id',
        toolName: 'search_code',
        durationMs: 40,
        responseBytes: 200,
        estimatedTokens: 20,
        estimator: 'unicode-codepoints-div-4/v1',
        resultCount: 1,
        truncated: false
      }]
    }));

    const snapshot = await new LocalMetricsStore(file).getSnapshot();
    const report = await new LocalMetricsStore(file).getReport();
    expect(snapshot.schemaVersion).toBe(2);
    expect(snapshot.toolExecutions[0]?.status).toBe('unknown');
    expect(snapshot.returnedTokensMeasured).toBe(true);
    expect(snapshot.measuredResponseCount).toBeUndefined();
    expect(snapshot.requestsByIntent.understand_project.baselineTokens).toBe(1_200);
    expect(report.measuredBaselineRequests).toBe(0);
    expect(report.averageBaselineTokens).toBeUndefined();
    expect(report.estimatedReturnedTokens).toBeUndefined();
    expect(report.toolCalls).toBe(0);
    expect(report.measuredResponses).toBeUndefined();
  });

  it('records execution start and completion idempotently and aggregates only completed measurements', async () => {
    const { file } = await fixture();
    const store = new LocalMetricsStore(file);
    const start = {
      requestId: 'opaque-request',
      executionId: 'execution-id',
      serverSessionId: 'server-session-id',
      workspaceId: 'opaque-workspace',
      toolName: 'search_code' as const,
      status: 'running' as const,
      startedAt: '2025-01-01T00:00:00.000Z'
    };
    const complete = {
      ...start,
      status: 'success' as const,
      completedAt: '2025-01-01T00:00:00.042Z',
      durationMs: 42,
      responseBytes: 160,
      estimatedTokens: 40,
      estimator: 'unicode-codepoints-div-4/v1',
      resultCount: 2,
      indexRevision: 'rev-2',
      truncated: false
    };

    await store.record({ type: 'execution-start', execution: start, intent: 'general_question' });
    await store.record({ type: 'execution-start', execution: start, intent: 'general_question' });
    expect((await store.getSnapshot()).toolExecutions).toHaveLength(1);
    await store.record({ type: 'execution-complete', execution: complete });
    await store.record({ type: 'execution-complete', execution: complete });

    const report = await store.getReport();
    expect(report.toolCalls).toBe(1);
    expect(report.toolCallsByName.search_code).toBe(1);
    expect(report.measuredResponses).toBe(1);
    expect(report.estimatedReturnedTokens).toBe(40);
    expect(report.averageResponseDurationMs).toBe(42);
    expect(report.recentExecutions[0]).toMatchObject({ status: 'success', workspaceId: 'opaque-workspace', indexRevision: 'rev-2' });
  });

  it('keeps executions with a reused protocol ID separate across server sessions', async () => {
    const { file } = await fixture();
    const store = new LocalMetricsStore(file);
    for (const [executionId, serverSessionId] of [['execution-a', 'session-a'], ['execution-b', 'session-b']]) {
      const start = {
        requestId: 'same-protocol-hash',
        protocolRequestId: 'same-protocol-hash',
        executionId,
        serverSessionId,
        workspaceId: 'same-workspace',
        toolName: 'search_code' as const,
        status: 'running' as const,
        startedAt: '2025-01-01T00:00:00.000Z'
      };
      await store.record({ type: 'execution-start', execution: start });
      await store.record({
        type: 'execution-complete',
        execution: {
          ...start,
          status: 'success',
          completedAt: '2025-01-01T00:00:00.042Z',
          durationMs: 42,
          responseBytes: 120,
          estimatedTokens: 25,
          estimator: 'unicode-codepoints-div-4/v1',
          resultCount: 1,
          indexRevision: 'same-revision',
          truncated: false
        }
      });
    }

    const snapshot = await store.getSnapshot();
    expect(snapshot.toolCalls).toBe(2);
    expect(snapshot.toolCallsByName.search_code).toBe(2);
    expect(snapshot.toolExecutions.map((item) => item.executionId)).toEqual(['execution-a', 'execution-b']);
    expect(snapshot.toolExecutions.every((item) => item.status === 'success')).toBe(true);
    expect(snapshot.toolResultTokens).toBe(50);
  });

  it('uses only identifiable execution records for displayed counts and excludes missing durations from coverage', async () => {
    const { file } = await fixture();
    const store = new LocalMetricsStore(file);
    await store.record({
      type: 'execution-complete',
      execution: {
        requestId: 'known-request',
        executionId: 'known-execution',
        serverSessionId: 'known-server',
        toolName: 'search_code',
        status: 'failed',
        workspaceId: 'opaque-workspace',
        startedAt: '2025-01-01T00:00:00.000Z',
        completedAt: '2025-01-01T00:00:00.010Z',
        responseBytes: 120,
        estimatedTokens: 30,
        estimator: 'unicode-codepoints-div-4/v1',
        resultCount: 0,
        indexRevision: 'revision',
        truncated: false
      }
    });
    const report = await store.getReport();
    expect(report.toolCalls).toBe(1);
    expect(report.toolCallsByName.search_code).toBe(1);
    expect(report.averageResponseDurationMs).toBeUndefined();
    expect(report.measuredDurationCount).toBe(0);
    expect(report.durationCoverageTotal).toBe(1);
    expect(report.estimatedReturnedTokens).toBe(30);
  });

  it('reports corrupt metrics as unavailable instead of presenting blank data as measured zero', async () => {
    const { file } = await fixture();
    await fs.writeFile(file, 'invalid metrics');
    const report = await new LocalMetricsStore(file).getReport();
    expect(report.error).toContain('could not be read');
    expect(report.lastUpdatedAt).toBe('');
  });
});
