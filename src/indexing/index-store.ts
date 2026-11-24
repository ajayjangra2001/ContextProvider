import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ArchitectureRule, CallEdge, DependencyEdge, DocumentationRecord, ExportRecord, FileAnalysis, FileRecord, GitHistoryRecord, ImportRecord, IndexStatus, ReferenceRecord, SymbolRecord, TestRecord } from '../types';
import { throwIfCancellationRequested, type CancellationTokenLike } from '../utils/cancellation';
import { IndexingError } from '../utils/errors';
import { isSafeWorkspaceRelativePath, isSensitiveWorkspacePath, normalizePath } from '../utils/paths';
import { redactSecrets } from '../utils/redaction';
import { deserializeIndex, emptyIndex, MAX_INDEX_SERIALIZED_BYTES, serializeIndex, type IndexSnapshot } from './index-serializer';

/** Asynchronous workspace-local JSON store. Writes use atomic rename and serialized transactions. */
export interface IndexStore {
  initialize(token?: CancellationTokenLike): Promise<void>;
  upsertFiles(files: FileRecord[], token?: CancellationTokenLike): Promise<void>;
  upsertSymbols(symbols: SymbolRecord[], token?: CancellationTokenLike): Promise<void>;
  upsertReferences(references: ReferenceRecord[], token?: CancellationTokenLike): Promise<void>;
  upsertAnalysis(analysis: FileAnalysis, token?: CancellationTokenLike): Promise<void>;
  upsertAnalyses(analyses: readonly FileAnalysis[], token?: CancellationTokenLike): Promise<void>;
  upsertImports(records: ImportRecord[], token?: CancellationTokenLike): Promise<void>;
  upsertExports(records: ExportRecord[], token?: CancellationTokenLike): Promise<void>;
  upsertDependencyEdges(records: DependencyEdge[], token?: CancellationTokenLike): Promise<void>;
  upsertCallEdges(records: CallEdge[], token?: CancellationTokenLike): Promise<void>;
  upsertArchitectureRules(records: ArchitectureRule[], token?: CancellationTokenLike): Promise<void>;
  upsertTestRecords(records: TestRecord[], token?: CancellationTokenLike): Promise<void>;
  upsertDocumentation(records: DocumentationRecord[], token?: CancellationTokenLike): Promise<void>;
  upsertGitHistory(records: GitHistoryRecord[], token?: CancellationTokenLike): Promise<void>;
  removeFiles(paths: string[], token?: CancellationTokenLike): Promise<void>;
  clear(token?: CancellationTokenLike): Promise<void>;
  getStatus(token?: CancellationTokenLike): Promise<IndexStatus>;
  getSymbolCount(token?: CancellationTokenLike): Promise<number>;
  getFileByPath(filePath: string, token?: CancellationTokenLike): Promise<FileRecord | undefined>;
  getFiles(token?: CancellationTokenLike): Promise<readonly FileRecord[]>;
  getSymbolsByFile(filePath: string, token?: CancellationTokenLike): Promise<readonly SymbolRecord[]>;
  getReferencesBySymbol(symbolId: string, token?: CancellationTokenLike): Promise<readonly ReferenceRecord[]>;
  getDependents(filePath: string, token?: CancellationTokenLike): Promise<readonly DependencyEdge[]>;
  getDependencies(filePath: string, token?: CancellationTokenLike): Promise<readonly DependencyEdge[]>;
  searchSymbolsByName(name: string, limit?: number, token?: CancellationTokenLike): Promise<readonly SymbolRecord[]>;
}

export interface JsonIndexStoreOptions {
  readonly filePath: string;
  readonly onRecovery?: (reason: string) => void;
}

export class JsonIndexStore implements IndexStore {
  private static readonly queues = new Map<string, Promise<unknown>>();
  private snapshot: IndexSnapshot = emptyIndex();
  private initialized = false;

  public constructor(private readonly options: JsonIndexStoreOptions) {}

  public initialize(token?: CancellationTokenLike): Promise<void> {
    return this.exclusive(() => this.initializeUnlocked(token));
  }

  private async initializeUnlocked(token?: CancellationTokenLike): Promise<void> {
    throwIfCancellationRequested(token ?? NEVER_CANCELLED);
    if (this.initialized) return;
    await fs.mkdir(path.dirname(this.options.filePath), { recursive: true });
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try { stat = await fs.stat(this.options.filePath); }
    catch (error) {
      if (!isMissing(error)) throw new IndexingError(`Cannot open index at ${this.options.filePath}.`, { cause: error });
      this.snapshot = emptyIndex();
      await this.persist(token);
      this.initialized = true;
      return;
    }

    try {
      if (stat.size > MAX_INDEX_SERIALIZED_BYTES) throw new Error('Index exceeds the supported size limit.');
      this.snapshot = deserializeIndex(await fs.readFile(this.options.filePath, 'utf8'));
    } catch (error) {
      if (error instanceof IndexingError) throw error;
      if (isReadError(error)) throw new IndexingError(`Cannot read index at ${this.options.filePath}.`, { cause: error });
      const reason = error instanceof Error ? error.message : 'Invalid index data';
      await this.quarantineCorruptIndex();
      this.snapshot = emptyIndex();
      this.options.onRecovery?.(reason);
      await this.persist(token);
    }
    this.initialized = true;
  }

  private async persist(token?: CancellationTokenLike): Promise<void> { await this.writeSnapshot(this.snapshot, token); }
  private async refreshSnapshot(): Promise<void> {
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(this.options.filePath);
    } catch (error) {
      if (isMissing(error)) {
        this.snapshot = emptyIndex();
        return;
      }
      throw new IndexingError('Cannot refresh the persisted index before a transaction.', { cause: error, retryable: true });
    }

    let contents: string;
    try {
      if (stat.size > MAX_INDEX_SERIALIZED_BYTES) throw new Error('Index exceeds the supported size limit.');
      contents = await fs.readFile(this.options.filePath, 'utf8');
    } catch (error) {
      if (isReadError(error)) throw new IndexingError('Cannot refresh the persisted index before a transaction.', { cause: error, retryable: true });
      const reason = error instanceof Error ? error.message : 'Invalid index data';
      await this.quarantineCorruptIndex();
      this.snapshot = emptyIndex();
      this.options.onRecovery?.(reason);
      await this.persist();
      return;
    }
    try {
      this.snapshot = deserializeIndex(contents);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Invalid index data';
      await this.quarantineCorruptIndex();
      this.snapshot = emptyIndex();
      this.options.onRecovery?.(reason);
      await this.persist();
    }
  }
  public upsertFiles(files: FileRecord[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => { for (const record of files) setRecord(data.files, safePathKey(record.path), record); }, token);
  }
  public upsertSymbols(records: SymbolRecord[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => { for (const record of records) setRecord(data.symbols, safeKey(record.id), redactSymbol({ ...record, filePath: safePathKey(record.filePath) })); }, token);
  }
  public upsertReferences(records: ReferenceRecord[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => { for (const record of records) setRecord(data.references, safeKey(record.id), { ...record, sourcePath: safePathKey(record.sourcePath), targetName: redactSecrets(record.targetName) }); }, token);
  }
  public upsertImports(records: ImportRecord[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => replaceByKey(data.imports, records.map((record) => ({ ...record, specifier: redactSecrets(record.specifier) })), (r) => `${r.sourcePath}\0${r.specifier}\0${r.location.startLine}\0${r.location.startColumn}`), token);
  }
  public upsertExports(records: ExportRecord[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => replaceByKey(data.exports, records, (r) => `${r.sourcePath}\0${r.exportedName}\0${r.location.startLine}`), token);
  }
  public upsertDependencyEdges(records: DependencyEdge[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => replaceByKey(data.dependencyEdges, records, edgeKey), token);
  }
  public upsertCallEdges(records: CallEdge[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => replaceByKey(data.callEdges, records, (r) => `${r.callerSymbolId}\0${r.calleeName}\0${r.location.path}\0${r.location.startLine}\0${r.location.startColumn}`), token);
  }
  public upsertArchitectureRules(records: ArchitectureRule[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => { for (const r of records) setRecord(data.architectureRules, safeKey(r.id), r); }, token);
  }
  public upsertTestRecords(records: TestRecord[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => replaceByKey(data.testRecords, records.map((record) => ({ ...record, path: safePathKey(record.path), testName: redactSecrets(record.testName) })), (r) => `${r.path}\0${r.testName}\0${r.location.startLine}`), token);
  }
  public upsertDocumentation(records: DocumentationRecord[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => replaceByKey(data.documentation, records.map((record) => ({ ...record, path: safePathKey(record.path), ...(record.title ? { title: redactSecrets(record.title) } : {}), ...(record.summary ? { summary: redactSecrets(record.summary) } : {}) })), (r) => `${r.path}\0${r.location.startLine}\0${r.title ?? ''}`), token);
  }
  public upsertGitHistory(records: GitHistoryRecord[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => { for (const r of records) setRecord(data.gitHistory, safeKey(r.commitHash), r); }, token);
  }

  /** Replaces all file-owned analysis records in one durable transaction. */
  public upsertAnalysis(analysis: FileAnalysis, token?: CancellationTokenLike): Promise<void> {
    return this.upsertAnalyses([analysis], token);
  }

  /** Commits a bounded batch in one atomic snapshot write. */
  public upsertAnalyses(analyses: readonly FileAnalysis[], token?: CancellationTokenLike): Promise<void> {
    if (analyses.length > 512) return Promise.reject(new IndexingError('Analysis batch exceeds the maximum of 512 files.'));
    return this.mutate((data) => {
      const currentSymbolIds = new Set(analyses.flatMap((analysis) => analysis.symbols.map((symbol) => symbol.id)));
      removeOwnedRecords(data, analyses.map((analysis) => normalizePath(analysis.file.path)), currentSymbolIds);
      for (const analysis of analyses) {
      const filePath = normalizePath(analysis.file.path);
      safePathKey(filePath);
      setRecord(data.files, filePath, analysis.file);
      for (const r of analysis.symbols) setRecord(data.symbols, safeKey(r.id), redactSymbol({ ...r, filePath: safePathKey(r.filePath) }));
      for (const r of analysis.references) setRecord(data.references, safeKey(r.id), { ...r, sourcePath: safePathKey(r.sourcePath), targetName: redactSecrets(r.targetName) });
      replaceByKey(data.imports, analysis.imports.map((record) => ({ ...record, specifier: redactSecrets(record.specifier) })), (r) => `${r.sourcePath}\0${r.specifier}\0${r.location.startLine}\0${r.location.startColumn}`);
      replaceByKey(data.exports, [...analysis.exports], (r) => `${r.sourcePath}\0${r.exportedName}\0${r.location.startLine}`);
      replaceByKey(data.dependencyEdges, [...analysis.dependencyEdges], edgeKey);
      replaceByKey(data.callEdges, [...analysis.callEdges], (r) => `${r.callerSymbolId}\0${r.calleeName}\0${r.location.path}\0${r.location.startLine}\0${r.location.startColumn}`);
      }
    }, token);
  }

  public removeFiles(paths: string[], token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => removeOwnedRecords(data, paths.map(normalizePath)), token);
  }
  public clear(token?: CancellationTokenLike): Promise<void> {
    return this.mutate((data) => Object.assign(data, emptyIndex()), token);
  }
  public getStatus(token?: CancellationTokenLike): Promise<IndexStatus> {
    return this.read((data) => Object.keys(data.files).length ? { state: 'ready', indexedFiles: Object.keys(data.files).length, lastUpdatedAt: data.metadata.updatedAt } : { state: 'not-initialized', indexedFiles: 0 }, token);
  }
  public getSymbolCount(token?: CancellationTokenLike): Promise<number> { return this.read((data) => Object.keys(data.symbols).length, token); }
  public getFileByPath(filePath: string, token?: CancellationTokenLike): Promise<FileRecord | undefined> { return this.read((data) => data.files[normalizePath(filePath)], token); }
  public getFiles(token?: CancellationTokenLike): Promise<readonly FileRecord[]> { return this.read((data) => Object.values(data.files), token); }
  public getSymbolsByFile(filePath: string, token?: CancellationTokenLike): Promise<readonly SymbolRecord[]> {
    const normalized = normalizePath(filePath);
    return this.read((data) => Object.values(data.symbols).filter((r) => normalizePath(r.filePath) === normalized), token);
  }
  public getReferencesBySymbol(symbolId: string, token?: CancellationTokenLike): Promise<readonly ReferenceRecord[]> {
    return this.read((data) => Object.values(data.references).filter((r) => r.resolvedSymbolId === symbolId), token);
  }
  public getDependents(filePath: string, token?: CancellationTokenLike): Promise<readonly DependencyEdge[]> {
    const normalized = normalizePath(filePath);
    return this.read((data) => Object.values(data.dependencyEdges).filter((r) => normalizePath(r.toPath) === normalized), token);
  }
  public getDependencies(filePath: string, token?: CancellationTokenLike): Promise<readonly DependencyEdge[]> {
    const normalized = normalizePath(filePath);
    return this.read((data) => Object.values(data.dependencyEdges).filter((r) => normalizePath(r.fromPath) === normalized), token);
  }
  public searchSymbolsByName(name: string, limit = 100, token?: CancellationTokenLike): Promise<readonly SymbolRecord[]> {
    if (typeof name !== 'string' || name.length > 500) return Promise.resolve([]);
    const needle = name.toLocaleLowerCase();
    const safeLimit = Number.isSafeInteger(limit) ? Math.max(0, Math.min(limit, 500)) : 100;
    return this.read((data) => Object.values(data.symbols).filter((r) => typeof r.name === 'string' && r.name.toLocaleLowerCase().includes(needle)).sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName)).slice(0, safeLimit), token);
  }

  private mutate(change: (data: IndexSnapshot) => void, token?: CancellationTokenLike): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureInitialized(token);
      await this.refreshSnapshot();
      throwIfCancellationRequested(token ?? NEVER_CANCELLED);
      const next = cloneSnapshot(this.snapshot);
      change(next);
      next.metadata.updatedAt = new Date().toISOString();
      await this.writeSnapshot(next, token);
      this.snapshot = next;
    });
  }
  private read<T>(reader: (data: IndexSnapshot) => T, token?: CancellationTokenLike): Promise<T> {
    return this.exclusive(async () => { await this.ensureInitialized(token); throwIfCancellationRequested(token ?? NEVER_CANCELLED); return reader(this.snapshot); });
  }
  private async ensureInitialized(token?: CancellationTokenLike): Promise<void> { if (!this.initialized) await this.initializeUnlocked(token); }
  private async writeSnapshot(snapshot: IndexSnapshot, token?: CancellationTokenLike): Promise<void> {
    throwIfCancellationRequested(token ?? NEVER_CANCELLED);
    const serialized = serializeIndex(snapshot);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_INDEX_SERIALIZED_BYTES) {
      throw new IndexingError('Index transaction exceeds the supported size limit.');
    }
    const tempPath = `${this.options.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.writeFile(tempPath, serialized, { encoding: 'utf8', flag: 'wx' });
      throwIfCancellationRequested(token ?? NEVER_CANCELLED);
      await fs.rename(tempPath, this.options.filePath);
    } catch (cause) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      throw new IndexingError('Failed to commit index transaction.', { cause, retryable: true });
    }
  }
  private async quarantineCorruptIndex(): Promise<void> {
    const target = `${this.options.filePath}.corrupt-${Date.now()}`;
    await fs.rename(this.options.filePath, target).catch((error: unknown) => { if (!isMissing(error)) throw error; });
  }
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const key = path.resolve(this.options.filePath);
    const prior = JsonIndexStore.queues.get(key) ?? Promise.resolve();
    const result = prior.then(operation, operation);
    const settled = result.then(() => undefined, () => undefined);
    JsonIndexStore.queues.set(key, settled);
    return result;
  }
}

const NEVER_CANCELLED: CancellationTokenLike = { isCancellationRequested: false };
function cloneSnapshot(snapshot: IndexSnapshot): IndexSnapshot {
  return {
    metadata: { ...snapshot.metadata },
    files: { ...snapshot.files }, symbols: { ...snapshot.symbols }, references: { ...snapshot.references },
    imports: { ...snapshot.imports }, exports: { ...snapshot.exports }, dependencyEdges: { ...snapshot.dependencyEdges },
    callEdges: { ...snapshot.callEdges }, architectureRules: { ...snapshot.architectureRules },
    testRecords: { ...snapshot.testRecords }, documentation: { ...snapshot.documentation }, gitHistory: { ...snapshot.gitHistory }
  };
}
function replaceByKey<T>(target: Record<string, T>, records: readonly T[], keyOf: (record: T) => string): void { for (const record of records) setRecord(target, safeKey(keyOf(record)), record); }
function setRecord<T>(target: Record<string, T>, key: string, value: T): void { Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true }); }
function safeKey(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2_048 || value === '__proto__' || value === 'prototype' || value === 'constructor') throw new IndexingError('Index record contains an unsafe key.');
  return value;
}
function safePathKey(value: string): string {
  if (typeof value !== 'string' || !isSafeWorkspaceRelativePath(value) || isSensitiveWorkspacePath(value)) throw new IndexingError('Index record contains an unsafe workspace path.');
  return normalizePath(value);
}
function redactSymbol(record: SymbolRecord): SymbolRecord {
  return { ...record, ...(record.signature ? { signature: redactSecrets(record.signature) } : {}), ...(record.documentationSummary ? { documentationSummary: redactSecrets(record.documentationSummary) } : {}), decorators: record.decorators.map(redactSecrets) };
}
function edgeKey(record: DependencyEdge): string { return `${normalizePath(record.fromPath)}\0${normalizePath(record.toPath)}\0${record.kind}`; }
function removeOwnedRecords(data: IndexSnapshot, paths: readonly string[], preservedSymbolIds: ReadonlySet<string> = new Set()): void {
  const removed = new Set(paths.map(normalizePath));
  const removedSymbolIds = new Set(Object.values(data.symbols).filter((r) => removed.has(normalizePath(r.filePath))).map((r) => r.id));
  for (const filePath of removed) delete data.files[filePath];
  for (const [id, r] of Object.entries(data.symbols)) if (removed.has(normalizePath(r.filePath))) delete data.symbols[id];
  for (const [id, r] of Object.entries(data.references)) if (removed.has(normalizePath(r.sourcePath)) || (r.resolvedSymbolId !== undefined && removedSymbolIds.has(r.resolvedSymbolId) && !preservedSymbolIds.has(r.resolvedSymbolId))) delete data.references[id];
  for (const [key, r] of Object.entries(data.imports)) if (removed.has(normalizePath(r.sourcePath))) delete data.imports[key];
  for (const [key, r] of Object.entries(data.exports)) if (removed.has(normalizePath(r.sourcePath))) delete data.exports[key];
  for (const [key, r] of Object.entries(data.dependencyEdges)) if (removed.has(normalizePath(r.fromPath)) || removed.has(normalizePath(r.toPath))) delete data.dependencyEdges[key];
  for (const [key, r] of Object.entries(data.callEdges)) if (removedSymbolIds.has(r.callerSymbolId) || (r.calleeSymbolId && removedSymbolIds.has(r.calleeSymbolId) && !preservedSymbolIds.has(r.calleeSymbolId))) delete data.callEdges[key];
  for (const [key, r] of Object.entries(data.testRecords)) if (removed.has(normalizePath(r.path))) delete data.testRecords[key];
  for (const [key, r] of Object.entries(data.documentation)) if (removed.has(normalizePath(r.path))) delete data.documentation[key];
  for (const [key, r] of Object.entries(data.architectureRules)) if (r.evidence.some((e) => removed.has(normalizePath(e.path)))) delete data.architectureRules[key];
  for (const [key, r] of Object.entries(data.gitHistory)) if (r.changedPaths.some((p) => removed.has(normalizePath(p)))) delete data.gitHistory[key];
}
function isMissing(error: unknown): boolean { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'; }
function isReadError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && error.code !== 'ENOENT' && error.code !== 'ERR_INVALID_ARG_TYPE';
}
