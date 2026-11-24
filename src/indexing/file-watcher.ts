import * as path from 'node:path';
import type * as vscode from 'vscode';
import { DEFAULT_WATCH_DEBOUNCE_MS, MAX_INDEX_FILES } from '../constants';
import type { FileChangeEvent } from '../types';
import { normalizePath, toWorkspaceRelativePath } from '../utils/paths';
import type { WorkspaceScanner } from './workspace-scanner';

export interface WatchSubscription {
  dispose(): void;
}

export interface FileWatcherSource {
  onDidCreate(listener: (uri: vscode.Uri) => void): WatchSubscription;
  onDidChange(listener: (uri: vscode.Uri) => void): WatchSubscription;
  onDidDelete(listener: (uri: vscode.Uri) => void): WatchSubscription;
  dispose(): void;
}

export interface FileWatcherOptions {
  readonly debounceMs?: number;
  readonly onError?: (error: unknown) => void;
}

interface PendingChange {
  readonly type: 'create' | 'change' | 'delete';
  readonly path: string;
  readonly absolutePath: string;
}
interface QueuedChange { readonly type: PendingChange['type']; readonly uri: vscode.Uri; }

/** Debounces filesystem notifications into deterministic batches and infers rename pairs. */
export class WorkspaceFileWatcher implements vscode.Disposable {
  private readonly subscriptions: WatchSubscription[] = [];
  private readonly pending = new Map<string, PendingChange>();
  private readonly queued = new Map<string, QueuedChange>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private cancellationSubscription: WatchSubscription | undefined;
  private drainingQueue = false;
  private disposed = false;

  public constructor(
    private readonly rootPath: string,
    private readonly source: FileWatcherSource,
    private readonly scanner: WorkspaceScanner,
    private readonly onBatch: (events: readonly FileChangeEvent[]) => void,
    private readonly options: FileWatcherOptions = {}
  ) {}

  /** Starts receiving events; a VS Code cancellation token disposes the watcher. */
  public start(token?: vscode.CancellationToken): this {
    if (this.disposed) throw new Error('Cannot start a disposed workspace file watcher.');
    this.subscriptions.push(
      this.source.onDidCreate((uri) => this.queue('create', uri)),
      this.source.onDidChange((uri) => this.queue('change', uri)),
      this.source.onDidDelete((uri) => this.queue('delete', uri))
    );
    if (token) {
      this.cancellationSubscription = token.onCancellationRequested(() => this.dispose());
      if (token.isCancellationRequested) this.dispose();
    }
    return this;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.queued.clear();
    this.cancellationSubscription?.dispose();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.subscriptions.length = 0;
    this.source.dispose();
  }

  private async accept(type: PendingChange['type'], uri: vscode.Uri): Promise<void> {
    if (this.disposed) return;
    const absolutePath = path.resolve(uri.fsPath);
    const relativePath = toWorkspaceRelativePath(absolutePath, this.rootPath);
    if (!relativePath) return;
    const isIgnoreFile = path.basename(relativePath) === '.gitignore' || path.basename(relativePath) === '.contextproviderignore';
    if (!isIgnoreFile && this.scanner.isPathExcluded(relativePath)) return;
    try {
      if (!isIgnoreFile && !(await this.scanner.shouldIncludePath(this.rootPath, relativePath))) return;
      if (this.disposed) return;
      const key = normalizePath(absolutePath);
      const existing = this.pending.get(key);
      const change: PendingChange = {
        type: mergeChangeType(existing?.type, type),
        path: normalizePath(relativePath),
        absolutePath
      };
      if (existing?.type === 'create' && type === 'delete') this.pending.delete(key);
      else this.pending.set(key, change);
      this.scheduleFlush();
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  private queue(type: PendingChange['type'], uri: vscode.Uri): void {
    const key = normalizePath(path.resolve(uri.fsPath));
    const previous = this.queued.get(key);
    if (!previous && this.queued.size >= MAX_INDEX_FILES) {
      this.options.onError?.(new Error('File watcher change queue reached its safety limit; rebuild the workspace index.'));
      return;
    }
    this.queued.set(key, { type: mergeChangeType(previous?.type, type), uri });
    if (!this.drainingQueue) void this.drainQueue();
  }

  private async drainQueue(): Promise<void> {
    this.drainingQueue = true;
    try {
      while (!this.disposed && this.queued.size > 0) {
        const [key, change] = this.queued.entries().next().value as [string, QueuedChange];
        this.queued.delete(key);
        await this.accept(change.type, change.uri);
      }
    } catch (error) {
      this.options.onError?.(error);
    } finally {
      this.drainingQueue = false;
      if (!this.disposed && this.queued.size > 0) void this.drainQueue();
    }
  }

  private scheduleFlush(): void {
    if (this.timer) clearTimeout(this.timer);
    const delay = Number.isFinite(this.options.debounceMs) ? Math.max(0, this.options.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS) : DEFAULT_WATCH_DEBOUNCE_MS;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, delay);
  }

  private flush(): void {
    if (this.disposed || this.pending.size === 0) return;
    const changes = [...this.pending.values()];
    this.pending.clear();
    const createsByName = new Map<string, PendingChange[]>();
    const deletesByName = new Map<string, PendingChange[]>();
    for (const change of changes) {
      if (change.type === 'create') addByBaseName(createsByName, change);
      if (change.type === 'delete') addByBaseName(deletesByName, change);
    }

    const paired = new Set<PendingChange>();
    const events: FileChangeEvent[] = [];
    for (const [name, creates] of createsByName) {
      const deletes = deletesByName.get(name);
      if (creates.length !== 1 || deletes?.length !== 1) continue;
      const [created] = creates;
      const [deleted] = deletes;
      if (!created || !deleted || created.path === deleted.path) continue;
      paired.add(created);
      paired.add(deleted);
      events.push({ type: 'rename', path: created.path, absolutePath: created.absolutePath, oldPath: deleted.path, oldAbsolutePath: deleted.absolutePath });
    }
    const remainingCreates = changes.filter((change) => change.type === 'create' && !paired.has(change));
    const remainingDeletes = changes.filter((change) => change.type === 'delete' && !paired.has(change));
    if (remainingCreates.length === 1 && remainingDeletes.length === 1) {
      const [created] = remainingCreates;
      const [deleted] = remainingDeletes;
      if (created && deleted) {
        paired.add(created);
        paired.add(deleted);
        events.push({ type: 'rename', path: created.path, absolutePath: created.absolutePath, oldPath: deleted.path, oldAbsolutePath: deleted.absolutePath });
      }
    }
    for (const change of changes) {
      if (paired.has(change)) continue;
      events.push({ type: change.type, path: change.path, absolutePath: change.absolutePath });
    }
    events.sort((left, right) => left.path.localeCompare(right.path));
    if (events.length > 0) this.onBatch(events);
  }
}

/** Creates and starts a watcher for a VS Code workspace folder. */
export async function watchWorkspaceFiles(
  folder: vscode.WorkspaceFolder,
  scanner: WorkspaceScanner,
  onBatch: (events: readonly FileChangeEvent[]) => void,
  token?: vscode.CancellationToken,
  options: FileWatcherOptions = {}
): Promise<WorkspaceFileWatcher> {
  const vscodeApi = await import('vscode');
  await scanner.configureFromWorkspace();
  const source = vscodeApi.workspace.createFileSystemWatcher(new vscodeApi.RelativePattern(folder, '**/*'));
  return new WorkspaceFileWatcher(folder.uri.fsPath, source, scanner, onBatch, options).start(token);
}

function mergeChangeType(previous: PendingChange['type'] | undefined, current: PendingChange['type']): PendingChange['type'] {
  if (!previous || previous === current) return current;
  if (previous === 'create' && current === 'change') return 'create';
  if (previous === 'delete' && current === 'create') return 'change';
  if (current === 'delete') return 'delete';
  return current;
}

function addByBaseName(map: Map<string, PendingChange[]>, change: PendingChange): void {
  const name = path.basename(change.path).toLowerCase();
  const entries = map.get(name) ?? [];
  entries.push(change);
  map.set(name, entries);
}
