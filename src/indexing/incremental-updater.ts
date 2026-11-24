import type { FileAnalysis, FileChangeEvent } from '../types';
import { throwIfCancellationRequested, type CancellationTokenLike } from '../utils/cancellation';
import { normalizePath } from '../utils/paths';
import { OperationCancelledError } from '../utils/errors';
import type { WorkspaceScanner, ScannedFile } from './workspace-scanner';
import type { IndexStore } from './index-store';
import { MAX_CONCURRENT_ANALYSIS, MAX_INDEX_WRITE_BATCH } from '../constants';

export interface IncrementalUpdateResult {
  readonly scannedFiles: number;
  readonly analyzedFiles: number;
  readonly unchangedFiles: number;
  readonly removedFiles: number;
  readonly failedFiles: number;
}
export type FileAnalysisCallback = (file: ScannedFile, token?: CancellationTokenLike) => Promise<FileAnalysis | undefined>;
export type IncrementalProgressCallback = (completedFiles: number, totalFiles: number) => void;
export interface IncrementalUpdaterOptions {
  readonly concurrency?: number;
  readonly writeBatchSize?: number;
}

/** Reconciles metadata incrementally and commits bounded analysis batches. */
export class IncrementalUpdater {
  private updateQueue: Promise<unknown> = Promise.resolve();
  private readonly concurrency: number;
  private readonly writeBatchSize: number;
  public constructor(private readonly scanner: WorkspaceScanner, private readonly store: IndexStore, private readonly analyze?: FileAnalysisCallback, options: IncrementalUpdaterOptions = {}) {
    this.concurrency = boundedInteger(options.concurrency, MAX_CONCURRENT_ANALYSIS, MAX_CONCURRENT_ANALYSIS);
    this.writeBatchSize = boundedInteger(options.writeBatchSize, MAX_INDEX_WRITE_BATCH, 512);
  }

  public update(rootPath: string, token?: CancellationTokenLike, priorityPaths: readonly string[] = [], onProgress?: IncrementalProgressCallback): Promise<IncrementalUpdateResult> {
    return this.exclusive(async () => {
      throwIfCancellationRequested(token ?? NEVER_CANCELLED);
      await this.store.initialize(token);
      const scan = await this.scanner.scanRoot(rootPath, token);
      onProgress?.(0, scan.files.length);
      const previous = await this.store.getFiles(token);
      const previousByPath = new Map(previous.map((f) => [normalizePath(f.path), f]));
      const currentPaths = new Set(scan.files.map((f) => normalizePath(f.path)));
      const removed = previous.filter((f) => !currentPaths.has(normalizePath(f.path))).map((f) => f.path);
      if (removed.length) await this.store.removeFiles(removed, token);

      const priorities = new Map(priorityPaths.map((value, index) => [normalizePath(value), index]));
      const changed: ScannedFile[] = [];
      let unchangedFiles = 0;
      for (const file of scan.files) {
        const old = previousByPath.get(normalizePath(file.path));
        if (old && old.contentHash === file.contentHash && old.lastModifiedAt === file.lastModifiedAt) unchangedFiles += 1;
        else changed.push(file);
      }
      changed.sort((left, right) => (priorities.get(normalizePath(left.path)) ?? Number.MAX_SAFE_INTEGER) - (priorities.get(normalizePath(right.path)) ?? Number.MAX_SAFE_INTEGER) || left.path.localeCompare(right.path));

      let analyzedFiles = 0;
      let failedFiles = 0;
      for (let start = 0; start < changed.length; start += this.writeBatchSize) {
        throwIfCancellationRequested(token ?? NEVER_CANCELLED);
        const batch = changed.slice(start, start + this.writeBatchSize);
        const analyses: FileAnalysis[] = [];
        const metadataOnly: ScannedFile[] = [];
        const failedPaths: string[] = [];
        let next = 0;
        const worker = async (): Promise<void> => {
          while (next < batch.length) {
            throwIfCancellationRequested(token ?? NEVER_CANCELLED);
            const file = batch[next++];
            if (!file) continue;
            if (!this.analyze) { metadataOnly.push(file); continue; }
            try {
              const result = await this.analyze(file, token);
              throwIfCancellationRequested(token ?? NEVER_CANCELLED);
              if (result) analyses.push(result);
              else metadataOnly.push(file);
            } catch (error) {
              if (error instanceof OperationCancelledError || token?.isCancellationRequested) throw new OperationCancelledError();
              // A broken analyzer should not discard the workspace scan or prevent other files from indexing.
              failedFiles += 1;
              failedPaths.push(file.path);
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(this.concurrency, batch.length) }, () => worker()));
        throwIfCancellationRequested(token ?? NEVER_CANCELLED);
        const removedPaths = [...metadataOnly.map((file) => file.path), ...failedPaths];
        if (removedPaths.length) {
          await this.store.removeFiles(removedPaths, token);
        }
        if (metadataOnly.length) {
          await this.store.upsertFiles(metadataOnly, token);
        }
        if (analyses.length) await this.store.upsertAnalyses(analyses, token);
        analyzedFiles += analyses.length;
        onProgress?.(Math.min(changed.length, start + batch.length), changed.length);
        await yieldToEventLoop();
      }
      return { scannedFiles: scan.files.length, analyzedFiles, unchangedFiles, removedFiles: removed.length, failedFiles };
    });
  }

  /** Applies watcher deletes immediately; create/change/rename are reconciled by the next scan. */
  public applyFileChanges(events: readonly FileChangeEvent[], token?: CancellationTokenLike): Promise<void> {
    return this.exclusive(async () => {
      throwIfCancellationRequested(token ?? NEVER_CANCELLED);
      const deleted = events.flatMap((event) => event.type === 'delete' ? [event.path] : event.type === 'rename' && event.oldPath ? [event.oldPath] : []);
      if (deleted.length) await this.store.removeFiles(deleted, token);
    });
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.updateQueue.then(operation, operation);
    this.updateQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

const NEVER_CANCELLED: CancellationTokenLike = { isCancellationRequested: false };
function yieldToEventLoop(): Promise<void> { return new Promise((resolve) => setImmediate(resolve)); }
function boundedInteger(value: number | undefined, fallback: number, maximum: number): number { return Number.isSafeInteger(value) && value !== undefined && value > 0 ? Math.min(value, maximum) : fallback; }
