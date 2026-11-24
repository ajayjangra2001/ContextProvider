import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import type { FileAnalysis, RetrievalCandidate } from '../types';
import { DependencyGraph } from '../analysis/dependency-graph';
import { ContextPacker } from '../retrieval/context-packer';
import { KeywordSearch } from '../retrieval/keyword-search';
import { JsonIndexStore } from '../indexing/index-store';
import { IncrementalUpdater } from '../indexing/incremental-updater';
import { WorkspaceScanner } from '../indexing/workspace-scanner';
import { estimateTokens } from '../utils/tokens';
import { WorkspaceFileWatcher, type FileWatcherSource, type WatchSubscription } from '../indexing/file-watcher';

export interface PerformanceBenchmarkResult {
  readonly scenario: string;
  readonly fileCount: number;
  readonly initialIndexingMs: number;
  readonly incrementalUpdateMs: number;
  readonly retrievalLatencyMs: number;
  readonly contextPackGenerationMs: number;
  readonly memoryDeltaBytes: number;
  readonly indexSizeBytes: number;
  readonly largeFileBytes?: number;
  readonly graphTraversalMs?: number;
  readonly rapidChangeLatencyMs?: number;
  readonly rapidChangeBatchCount?: number;
  readonly incrementalAnalyzedFiles?: number;
  readonly unchangedFiles?: number;
}

/** Runs bounded local synthetic workloads and returns aggregate timings only. */
export async function runPerformanceBenchmarks(token?: vscode.CancellationToken): Promise<readonly PerformanceBenchmarkResult[]> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-benchmark-'));
  const results: PerformanceBenchmarkResult[] = [];
  try {
    results.push(await runFileScenario(root, '100 files', 100, 256, token));
    results.push(await runFileScenario(root, '1,000 files', 1_000, 256, token));
    results.push(await runFileScenario(root, '5,000 files', 5_000, 256, token));
    results.push(await runFileScenario(root, 'large single file', 1, 5 * 1024 * 1024, token));
    results.push(await runFileScenario(root, 'many small files', 2_000, 96, token));
    results.push(await runGraphScenario());
    results.push(await runRapidChangesScenario(root, token));
    return results;
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function runRapidChangesScenario(parent: string, token?: vscode.CancellationToken): Promise<PerformanceBenchmarkResult> {
  checkCancelled(token);
  const root = await fs.mkdtemp(path.join(parent, 'rapid-watch-'));
  const source = new BenchmarkWatcherSource();
  const fileCount = 100;
  for (let index = 0; index < fileCount; index += 1) {
    const target = path.join(root, `rapid-${index}.ts`);
    await fs.writeFile(target, 'export const value = 1;');
  }
  let batchCount = 0;
  let changedPathCount = 0;
  let resolveBatch: (() => void) | undefined;
  const batchReceived = new Promise<void>((resolve) => { resolveBatch = resolve; });
  const watcher = new WorkspaceFileWatcher(root, source, new WorkspaceScanner({ includePatterns: ['**/*.ts'] }), (events) => {
    batchCount += 1;
    changedPathCount += events.length;
    resolveBatch?.();
  }, { debounceMs: 50 }).start();
  try {
    const started = performance.now();
    for (let repeat = 0; repeat < 10; repeat += 1) {
      checkCancelled(token);
      for (let index = 0; index < fileCount; index += 1) source.emitChange(path.join(root, `rapid-${index}.ts`));
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([batchReceived, new Promise<void>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Rapid file watcher benchmark timed out.')), 15_000);
      })]);
    } finally { if (timeout) clearTimeout(timeout); }
    const rapidChangeLatencyMs = performance.now() - started;
    if (changedPathCount !== fileCount) throw new Error('Rapid file watcher benchmark did not coalesce each changed path.');
    return {
      scenario: 'rapid file changes', fileCount, initialIndexingMs: 0, incrementalUpdateMs: 0, retrievalLatencyMs: 0,
      contextPackGenerationMs: 0, memoryDeltaBytes: 0, indexSizeBytes: 0, rapidChangeLatencyMs: round(rapidChangeLatencyMs), rapidChangeBatchCount: batchCount
    };
  } finally { watcher.dispose(); }
}

async function runFileScenario(parent: string, scenario: string, count: number, contentBytes: number, token?: vscode.CancellationToken): Promise<PerformanceBenchmarkResult> {
  checkCancelled(token);
  const root = await fs.mkdtemp(path.join(parent, 'repo-'));
  const indexDirectory = path.join(root, '.contextprovider');
  await fs.mkdir(indexDirectory, { recursive: true });
  await fs.writeFile(path.join(root, '.gitignore'), '.contextprovider/\n');
  const content = `${'// synthetic local benchmark source\n'.repeat(Math.ceil(contentBytes / 34))}`.slice(0, contentBytes);
  for (let i = 0; i < count; i += 1) {
    checkCancelled(token);
    const target = path.join(root, 'src', `module-${String(i).padStart(5, '0')}.ts`);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
    if (i > 0 && i % 100 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  const beforeHeap = process.memoryUsage().heapUsed;
  let peakHeap = beforeHeap;
  const observeHeap = (): void => { peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed); };
  const scanner = new WorkspaceScanner({ maxFiles: Math.max(1, count), maxFileSizeKb: 10_240, includePatterns: ['**/*.ts'], batchSize: 64 });
  const storePath = path.join(indexDirectory, 'index.json');
  const store = new JsonIndexStore({ filePath: storePath });
  const updater = new IncrementalUpdater(scanner, store, async (file) => emptyAnalysis(file));
  const startInitial = performance.now();
  await updater.update(root, token);
  observeHeap();
  const initialIndexingMs = performance.now() - startInitial;
  const startIncremental = performance.now();
  const incrementalResult = await updater.update(root, token);
  observeHeap();
  const incrementalUpdateMs = performance.now() - startIncremental;
  const docs = (await store.getFiles(token)).map((file) => ({ id: file.path, path: file.path, name: file.fileName, content: file.fileName, kind: 'source' as const }));
  observeHeap();
  const search = new KeywordSearch();
  const startRetrieval = performance.now();
  const candidates = search.search('module source', docs, { limit: 20 });
  observeHeap();
  const retrievalLatencyMs = performance.now() - startRetrieval;
  const packCandidates = candidates.map((candidate) => ({ ...candidate, evidence: candidate.evidence, content: candidate.content })) as RetrievalCandidate[];
  const startPack = performance.now();
  const pack = new ContextPacker().pack('general_question', { text: 'Explain synthetic module structure', limit: 20 }, packCandidates, { maxTokens: 3_000, reservedTokens: 0 });
  observeHeap();
  const contextPackGenerationMs = performance.now() - startPack;
  const indexSizeBytes = await fs.stat(storePath).then((stat) => stat.size).catch(() => 0);
  const memoryDeltaBytes = peakHeap - beforeHeap;
  await fs.rm(root, { recursive: true, force: true });
  return {
    scenario, fileCount: count, initialIndexingMs: round(initialIndexingMs), incrementalUpdateMs: round(incrementalUpdateMs),
    retrievalLatencyMs: round(retrievalLatencyMs), contextPackGenerationMs: round(contextPackGenerationMs),
    memoryDeltaBytes, indexSizeBytes, incrementalAnalyzedFiles: incrementalResult.analyzedFiles, unchangedFiles: incrementalResult.unchangedFiles,
    ...(count === 1 && contentBytes > 1_000_000 ? { largeFileBytes: contentBytes } : {}),
    ...(pack.estimatedTokens < 0 ? { contextPackGenerationMs: 0 } : {})
  };
}

async function runGraphScenario(): Promise<PerformanceBenchmarkResult> {
  const count = 10_000;
  const edges = Array.from({ length: count - 1 }, (_, index) => ({ fromPath: `src/${index}.ts`, toPath: `src/${index + 1}.ts`, kind: 'import' as const, symbolNames: [] }));
  const graph = new DependencyGraph(edges);
  const start = performance.now();
  graph.traverse('src/0.ts', 'dependencies', 64);
  const graphTraversalMs = performance.now() - start;
  return { scenario: 'deep dependency graph', fileCount: count, initialIndexingMs: 0, incrementalUpdateMs: 0, retrievalLatencyMs: 0, contextPackGenerationMs: 0, memoryDeltaBytes: 0, indexSizeBytes: 0, graphTraversalMs: round(graphTraversalMs) };
}

function emptyAnalysis(file: import('../indexing/workspace-scanner').ScannedFile): FileAnalysis {
  return { file, symbols: [], references: [], imports: [], exports: [], dependencyEdges: [], callEdges: [], relationships: [], diagnostics: [] };
}
function checkCancelled(token?: vscode.CancellationToken): void { if (token?.isCancellationRequested) throw new Error('Performance benchmark cancelled.'); }
function round(value: number): number { return Math.round(value * 100) / 100; }

export function formatPerformanceBenchmark(results: readonly PerformanceBenchmarkResult[]): string {
  const lines = ['ContextProvider performance benchmark (synthetic local fixtures)', 'Scenario | Files | Initial ms | Incremental ms | Unchanged files | Reanalyzed files | Retrieval ms | Pack ms | Observed heap increase bytes | Index bytes | Graph ms | Rapid-change ms | Event batches'];
  for (const result of results) lines.push(`${result.scenario} | ${result.fileCount} | ${result.initialIndexingMs} | ${result.incrementalUpdateMs} | ${result.unchangedFiles ?? '-'} | ${result.incrementalAnalyzedFiles ?? '-'} | ${result.retrievalLatencyMs} | ${result.contextPackGenerationMs} | ${result.memoryDeltaBytes} | ${result.indexSizeBytes} | ${result.graphTraversalMs ?? '-'} | ${result.rapidChangeLatencyMs ?? '-'} | ${result.rapidChangeBatchCount ?? '-'}`);
  lines.push(`Token estimate method: ${estimateTokens('approximation')} is a deterministic heuristic, not an exact tokenizer.`);
  return lines.join('\n');
}

class BenchmarkWatcherSource implements FileWatcherSource {
  private readonly creates = new Set<(uri: import('vscode').Uri) => void>();
  private readonly changes = new Set<(uri: import('vscode').Uri) => void>();
  private readonly deletes = new Set<(uri: import('vscode').Uri) => void>();
  public onDidCreate(listener: (uri: import('vscode').Uri) => void): WatchSubscription { return this.subscribe(this.creates, listener); }
  public onDidChange(listener: (uri: import('vscode').Uri) => void): WatchSubscription { return this.subscribe(this.changes, listener); }
  public onDidDelete(listener: (uri: import('vscode').Uri) => void): WatchSubscription { return this.subscribe(this.deletes, listener); }
  public dispose(): void { this.creates.clear(); this.changes.clear(); this.deletes.clear(); }
  public emitChange(fsPath: string): void { for (const listener of this.changes) listener({ fsPath } as import('vscode').Uri); }
  private subscribe(listeners: Set<(uri: import('vscode').Uri) => void>, listener: (uri: import('vscode').Uri) => void): WatchSubscription {
    listeners.add(listener);
    return { dispose: () => { listeners.delete(listener); } };
  }
}
