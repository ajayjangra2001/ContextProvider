import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import type { ContextPack } from '../../src/types';
import type { ValidationReport } from '../../src/types';
import { ContextProviderPanel } from '../../src/ui/context-provider-panel';
import { createContextPreview, indexHealth, type ContextPreviewState } from '../../src/ui/index-status-view';
import { estimateTokens } from '../../src/utils/tokens';
import { handleWebviewMessage } from '../../src/ui/webview-message-handler';
import { createEmptyMetrics, createTokenSavingsReport } from '../../src/telemetry/token-usage-tracker';

vi.mock('vscode', () => ({
  Uri: {
    joinPath: (base: { fsPath: string }, ...segments: string[]) => ({ fsPath: path.join(base.fsPath, ...segments), toString: () => path.join(base.fsPath, ...segments) })
  },
  window: { showErrorMessage: vi.fn() },
  commands: { executeCommand: vi.fn(async () => undefined) }
}), { virtual: true });

const pack: ContextPack = {
  intent: 'understand_project', query: 'architecture', task: 'Explain architecture', architectureSummary: 'Layered service design',
  reusableComponents: [], relevantSymbols: [], constraints: ['Keep domain independent'], relevantTests: ['test/service.test.ts'],
  planOrDiagnosis: ['Trace entry points'], nextBestActions: ['Inspect service'],
  content: '# Task\nExplain architecture', evidence: [
    { path: 'src/domain.ts', evidenceType: 'architecture' },
    { path: 'src/service.ts', evidenceType: 'dependency' },
    { path: 'test/service.test.ts', evidenceType: 'test' }
  ], includedCandidateIds: [], estimatedTokens: 144, budget: { maxTokens: 1000, reservedTokens: 0 }, truncated: false
};

const validationReport: ValidationReport = {
  changedFiles: ['src/service.ts'], compile: 'pass', lint: 'pass', architecture: 'warning', architectureViolationCount: 0, tests: 'unavailable',
  affectedSymbols: 2, affectedCallers: ['run'], affectedImplementations: [], affectedFiles: ['src/service.ts'],
  requiredTests: ['test/service.test.ts'], riskLevel: 'low', checks: [], issues: [], cancelled: false
};

function createView() {
  let onMessage: ((message: unknown) => void | Promise<void>) | undefined;
  const posted: unknown[] = [];
  const webview = {
    options: undefined as unknown,
    html: '',
    cspSource: 'vscode-webview://test',
    asWebviewUri: (uri: { toString(): string }) => ({ toString: () => `webview:${uri.toString()}` }),
    onDidReceiveMessage: (handler: (message: unknown) => void | Promise<void>) => { onMessage = handler; return { dispose: vi.fn() }; },
    postMessage: async (message: unknown) => { posted.push(message); return true; }
  };
  const view = { webview, visible: true, onDidChangeVisibility: vi.fn(), show: vi.fn() };
  return { view, posted, send: async (message: unknown) => { await onMessage?.(message); } };
}

describe('ContextProvider sidebar panel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('places retrieval metrics before activity and separates benchmark results', () => {
    const html = readFileSync(path.join(process.cwd(), 'resources', 'webview', 'index.html'), 'utf8');
    const script = readFileSync(path.join(process.cwd(), 'resources', 'webview', 'main.js'), 'utf8');
    expect(html.indexOf('id="metrics-heading"')).toBeLessThan(html.indexOf('id="activity-heading"'));
    expect(html).toContain('Retrieval activity');
    expect(html).toContain('Benchmark results');
    expect(html).toContain('Retrieval estimates are not total Copilot usage.');
    expect(script).toContain('lastGoodMetrics');
    expect(script).toContain('Metrics status: Stale');
  });

  it('creates a secure webview and posts index state', async () => {
    const fake = createView();
    const panel = new ContextProviderPanel({ fsPath: process.cwd() } as never, {
      getIndexState: async () => ({ consent: 'workspace', enabled: true, paused: false, index: { state: 'ready', indexedFiles: 9 }, fileCount: 9, symbolCount: 4, lastIndexedAt: '2026-11-15T00:00:00.000Z' }),
      getLatestPreview: async () => undefined, performAction: vi.fn(async () => undefined), copyText: vi.fn(async () => undefined), validate: vi.fn(async () => validationReport)
    });
    panel.resolveWebviewView(fake.view as never);
    await fake.send({ type: 'ready' });
    expect(fake.view.webview.options).toMatchObject({ enableScripts: true });
    expect(fake.view.webview.html).toContain('Content-Security-Policy');
    expect(fake.view.webview.html).toContain('nonce-');
    expect(fake.posted.some((item) => (item as { state?: { fileCount?: number } }).state?.fileCount === 9)).toBe(true);
    panel.dispose();
  });

  it('renders preview evidence and filters selected categories', () => {
    const preview = createContextPreview(pack, { architecture: false, dependencies: true, tests: false, documentation: true, gitHistory: true });
    expect(preview.estimatedTokens).toBe(pack.estimatedTokens);
    expect(preview.previewExcerptTokens).toBe(estimateTokens(preview.content));
    expect(preview.evidence.map((item) => item.path)).toEqual(['src/service.ts']);
    expect(preview.content).toContain('Intent: understand_project');
    expect(preview.content).not.toContain('Keep domain independent');
    expect(indexHealth({ state: 'not-initialized', indexedFiles: 0 }, 'unknown', false)).toBe('consent-required');
  });

  it('handles actions and filter state updates with a strict message protocol', async () => {
    const performAction = vi.fn(async () => undefined);
    const updateFilters = vi.fn(async () => undefined);
    const postState = vi.fn();
    const getState = vi.fn(async () => ({ consent: 'workspace', enabled: true, paused: false, index: { state: 'ready' as const, indexedFiles: 1 }, fileCount: 1, symbolCount: 0, health: 'healthy' as const }));
    await handleWebviewMessage({ type: 'action', action: 'pause' }, { getState, performAction, updateFilters, postState });
    await handleWebviewMessage({ type: 'filters', filters: { architecture: false, dependencies: true, tests: true, documentation: true, gitHistory: true } }, { getState, performAction, updateFilters, postState });
    await handleWebviewMessage({ type: 'action', action: 'unknown' }, { getState, performAction, updateFilters, postState });
    await handleWebviewMessage({ type: 'action', action: 'pause', payload: 'x'.repeat(20_000) }, { getState, performAction, updateFilters, postState });
    expect(performAction).toHaveBeenCalledWith('pause');
    expect(updateFilters).toHaveBeenCalledOnce();
    expect(postState).toHaveBeenCalledTimes(3);
  });

  it('updates state and executes latest-pack copy commands', async () => {
    const fake = createView();
    const copyText = vi.fn(async () => undefined);
    const panel = new ContextProviderPanel({ fsPath: process.cwd() } as never, {
      getIndexState: async () => ({ consent: 'workspace', enabled: true, paused: false, index: { state: 'ready', indexedFiles: 1 }, fileCount: 1, symbolCount: 0 }),
      getLatestPreview: async () => undefined, performAction: vi.fn(async () => undefined), copyText, validate: vi.fn(async () => validationReport)
    });
    panel.setLatestContextPack(pack);
    panel.resolveWebviewView(fake.view as never);
    await fake.send({ type: 'action', action: 'copyLatest' });
    expect(copyText).toHaveBeenCalledWith(expect.stringContaining('Explain architecture'));
    expect(await panel.showLatest()).toBe(true);
    expect(fake.view.show).toHaveBeenCalledWith(true);
    panel.dispose();
  });

  it('prefers a newer persisted MCP preview over an older in-memory context pack', async () => {
    const fake = createView();
    const persistedAt = new Date(Date.now() + 10_000).toISOString();
    const panel = new ContextProviderPanel({ fsPath: process.cwd() } as never, {
      getIndexState: async () => ({ consent: 'workspace', enabled: true, paused: false, index: { state: 'ready', indexedFiles: 1 }, fileCount: 1, symbolCount: 0 }),
      getLatestPreview: async () => ({
        generatedAt: persistedAt,
        summary: 'Latest MCP response',
        content: 'Persisted preview from the separate MCP process.',
        intent: 'understand_project',
        estimatedTokens: 10,
        evidence: []
      }),
      performAction: vi.fn(async () => undefined), copyText: vi.fn(async () => undefined), validate: vi.fn(async () => validationReport)
    });
    panel.setLatestContextPack(pack);
    panel.resolveWebviewView(fake.view as never);
    await fake.send({ type: 'ready' });
    const state = fake.posted.map((item) => (item as { state?: { preview?: { content?: string } } }).state)
      .find((item) => item?.preview?.content?.includes('Persisted preview'));
    expect(state?.preview?.content).toContain('Persisted preview');
    panel.dispose();
  });

  it('correlates the full-response measurement with activity and keeps excerpt tokens separate', async () => {
    const fake = createView();
    const requestId = 'opaque-request-id';
    const executionId = 'execution-one';
    const report = createTokenSavingsReport(createEmptyMetrics());
    let recentExecutions = [{
      requestId,
      executionId,
      toolName: 'understand_project' as const,
      status: 'success' as const,
      estimatedTokens: 2_842,
      responseBytes: 11_367,
      estimator: 'unicode-codepoints-div-4/v1',
      indexRevision: 'revision-a',
      truncated: false
    }];
    const panel = new ContextProviderPanel({ fsPath: process.cwd() } as never, {
      getIndexState: async () => ({ consent: 'workspace', enabled: true, paused: false, index: { state: 'ready', indexedFiles: 1 }, fileCount: 1, symbolCount: 0 }),
      getLatestPreview: async () => ({
        kind: 'tool-response',
        generatedAt: new Date().toISOString(),
        summary: 'Architecture summary',
        content: 'x'.repeat(1_772),
        intent: 'understand_project',
        estimatedTokens: 2_842,
        evidence: [],
        toolName: 'understand_project',
        requestId,
        executionId,
        responseBytes: 11_367,
        estimator: 'unicode-codepoints-div-4/v1',
        indexRevision: 'revision-a'
      }),
      getTelemetryReport: async () => ({ ...report, recentExecutions }),
      performAction: vi.fn(async () => undefined), copyText: vi.fn(async () => undefined), validate: vi.fn(async () => validationReport)
    });
    panel.resolveWebviewView(fake.view as never);
    await fake.send({ type: 'ready' });
    let state = fake.posted.map((item) => (item as { state?: { preview?: ContextPreviewState } }).state)
      .find((item) => item?.preview?.kind === 'tool-response');
    expect(state?.preview).toMatchObject({
      requestId,
      executionId,
      estimatedTokens: 2_842,
      previewExcerptTokens: 443,
      responseBytes: 11_367,
      activityCorrelation: 'same-execution',
      indexRevisionCorrelation: 'same-revision'
    });

    recentExecutions = [{ ...recentExecutions[0]!, executionId: 'execution-two', indexRevision: 'revision-b' }];
    await fake.send({ type: 'ready' });
    state = fake.posted.map((item) => (item as { state?: { preview?: ContextPreviewState } }).state)
      .filter((item) => item?.preview?.kind === 'tool-response').at(-1);
    expect(state?.preview).toMatchObject({
      activityCorrelation: 'different-execution',
      indexRevisionCorrelation: 'different-revision'
    });
    panel.dispose();
  });

  it('does not correlate legacy protocol IDs when execution identity is missing', async () => {
    const fake = createView();
    const report = createTokenSavingsReport(createEmptyMetrics());
    const panel = new ContextProviderPanel({ fsPath: process.cwd() } as never, {
      getIndexState: async () => ({ consent: 'workspace', enabled: true, paused: false, index: { state: 'ready', indexedFiles: 1 }, fileCount: 1, symbolCount: 0 }),
      getLatestPreview: async () => ({
        kind: 'tool-response', generatedAt: new Date().toISOString(), summary: 'Legacy', content: 'Legacy preview',
        intent: 'general_question', estimatedTokens: 10, evidence: [], toolName: 'search_code', requestId: 'reused-protocol-id'
      }),
      getTelemetryReport: async () => ({
        ...report,
        recentExecutions: [{ requestId: 'reused-protocol-id', toolName: 'search_code', status: 'success' }]
      }),
      performAction: vi.fn(async () => undefined), copyText: vi.fn(async () => undefined), validate: vi.fn(async () => validationReport)
    });
    panel.resolveWebviewView(fake.view as never);
    await fake.send({ type: 'ready' });
    const state = fake.posted.map((item) => (item as { state?: { preview?: ContextPreviewState } }).state)
      .find((item) => item?.preview?.kind === 'tool-response');
    expect(state?.preview?.activityCorrelation).toBe('unknown');
    panel.dispose();
  });

  it('keeps context-pack commands scoped to packs when a newer tool-response preview exists', async () => {
    const fake = createView();
    const copyText = vi.fn(async () => undefined);
    const panel = new ContextProviderPanel({ fsPath: process.cwd() } as never, {
      getIndexState: async () => ({ consent: 'workspace', enabled: true, paused: false, index: { state: 'ready', indexedFiles: 1 }, fileCount: 1, symbolCount: 0 }),
      getLatestPreview: async () => ({
        kind: 'tool-response',
        generatedAt: new Date(Date.now() + 10_000).toISOString(),
        summary: 'A newer search result.',
        content: 'Search summary and evidence.',
        intent: 'general_question',
        estimatedTokens: 10,
        evidence: [],
        toolName: 'search_code',
        responseBytes: 40,
        resultCount: 1,
        freshness: 'fresh'
      }),
      getLatestContextPackPreview: async () => ({
        kind: 'context-pack',
        generatedAt: new Date(Date.now() - 10_000).toISOString(),
        summary: 'Older generated pack.',
        content: 'Context pack content.',
        intent: 'understand_project',
        estimatedTokens: 5,
        evidence: []
      }),
      performAction: vi.fn(async () => undefined), copyText, validate: vi.fn(async () => validationReport)
    });
    panel.resolveWebviewView(fake.view as never);
    expect(await panel.copyLatest()).toBe(true);
    expect(copyText).toHaveBeenCalledWith('Context pack content.');
    panel.dispose();
  });

  it('runs validation from the panel and publishes the report in webview state', async () => {
    const fake = createView();
    const validate = vi.fn(async () => validationReport);
    const panel = new ContextProviderPanel({ fsPath: process.cwd() } as never, {
      getIndexState: async () => ({ consent: 'workspace', enabled: true, paused: false, index: { state: 'ready', indexedFiles: 1 }, fileCount: 1, symbolCount: 0 }),
      getLatestPreview: async () => undefined, performAction: vi.fn(async () => undefined), copyText: vi.fn(async () => undefined), validate
    });
    panel.resolveWebviewView(fake.view as never);
    await fake.send({ type: 'action', action: 'validate' });
    expect(validate).toHaveBeenCalledOnce();
    expect(fake.posted.some((item) => (item as { state?: { validationReport?: ValidationReport } }).state?.validationReport?.changedFiles[0] === 'src/service.ts')).toBe(true);
    panel.dispose();
  });

  it('refreshes cross-process activity when the shared-state change event fires', async () => {
    const fake = createView();
    let notify: (() => void) | undefined;
    let executions: Array<{
      requestId: string; executionId: string; serverSessionId: string; toolName: 'search_code';
      status: 'success'; indexRevision: string;
    }> = [];
    const dispose = vi.fn();
    const panel = new ContextProviderPanel({ fsPath: process.cwd() } as never, {
      getIndexState: async () => ({ consent: 'workspace', enabled: true, paused: false, index: { state: 'ready', indexedFiles: 1 }, fileCount: 1, symbolCount: 0 }),
      getLatestPreview: async () => undefined,
      getTelemetryReport: async () => createTokenSavingsReport({ ...createEmptyMetrics(), toolExecutions: executions }),
      onDidChange: (listener) => { notify = listener; return { dispose } as never; },
      performAction: vi.fn(async () => undefined), copyText: vi.fn(async () => undefined), validate: vi.fn(async () => validationReport)
    });
    panel.resolveWebviewView(fake.view as never);
    executions = [{
      requestId: 'opaque-request', executionId: 'execution-1', serverSessionId: 'server-1',
      toolName: 'search_code', status: 'success', indexRevision: 'revision-1'
    }];
    notify?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.posted.some((item) => (item as { state?: { telemetryReport?: { toolCalls?: number; recentExecutions?: Array<{ executionId?: string }> } } }).state?.telemetryReport?.toolCalls === 1
      && (item as { state?: { telemetryReport?: { recentExecutions?: Array<{ executionId?: string }> } } }).state?.telemetryReport?.recentExecutions?.[0]?.executionId === 'execution-1')).toBe(true);
    panel.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('loads persisted usage on open, reloads it on a new view, and refreshes on demand', async () => {
    const first = createView();
    const second = createView();
    let calls = 0;
    const getTelemetryReport = vi.fn(async () => {
      calls += 1;
      return createTokenSavingsReport(createEmptyMetrics());
    });
    const services = {
      getIndexState: async () => ({ consent: 'workspace' as const, enabled: true, paused: false, index: { state: 'ready' as const, indexedFiles: 1 }, fileCount: 1, symbolCount: 0 }),
      getLatestPreview: async () => undefined,
      getTelemetryReport,
      performAction: vi.fn(async () => undefined), copyText: vi.fn(async () => undefined), validate: vi.fn(async () => validationReport)
    };
    const panel = new ContextProviderPanel({ fsPath: process.cwd() } as never, services);
    panel.resolveWebviewView(first.view as never);
    await first.send({ type: 'ready' });
    expect(calls).toBeGreaterThan(0);

    panel.resolveWebviewView(second.view as never);
    await second.send({ type: 'action', action: 'refreshMetrics' });
    expect(calls).toBeGreaterThan(2);
    expect(second.posted.some((item) => (item as { state?: { telemetryReport?: { lastUpdatedAt?: string } } }).state?.telemetryReport?.lastUpdatedAt !== undefined)).toBe(true);
    panel.dispose();
  });

  it('resolves an evidence index from current panel state rather than accepting a webview path', async () => {
    const evidence = { path: 'src/service.ts', startLine: 3, evidenceType: 'source' as const };
    const openEvidence = vi.fn(async () => undefined);
    await handleWebviewMessage({ type: 'openEvidence', evidenceIndex: 0 }, {
      getState: async () => ({
        consent: 'workspace', enabled: true, paused: false, index: { state: 'ready', indexedFiles: 1 }, fileCount: 1,
        symbolCount: 1, health: 'healthy',
        preview: { summary: 'Evidence', content: '', intent: 'general_question', estimatedTokens: 1, evidence: [evidence] }
      }),
      performAction: vi.fn(async () => undefined), updateFilters: vi.fn(async () => undefined), openEvidence, postState: vi.fn()
    });
    expect(openEvidence).toHaveBeenCalledWith(evidence);
  });
});
