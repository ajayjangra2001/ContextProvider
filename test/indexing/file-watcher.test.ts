import * as os from 'node:os';
import * as path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import type * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceFileWatcher, type FileWatcherSource, type WatchSubscription } from '../../src/indexing/file-watcher';
import { IncrementalUpdater } from '../../src/indexing/incremental-updater';
import { JsonIndexStore } from '../../src/indexing/index-store';
import { WorkspaceScanner } from '../../src/indexing/workspace-scanner';
import { WorkspaceUpdateQueue } from '../../src/indexing/workspace-update-queue';

class FakeSource implements FileWatcherSource {
  public readonly creates: Array<(uri: vscode.Uri) => void> = [];
  public readonly changes: Array<(uri: vscode.Uri) => void> = [];
  public readonly deletes: Array<(uri: vscode.Uri) => void> = [];
  public disposed = false;

  public onDidCreate(listener: (uri: vscode.Uri) => void): WatchSubscription { this.creates.push(listener); return { dispose: () => remove(this.creates, listener) }; }
  public onDidChange(listener: (uri: vscode.Uri) => void): WatchSubscription { this.changes.push(listener); return { dispose: () => remove(this.changes, listener) }; }
  public onDidDelete(listener: (uri: vscode.Uri) => void): WatchSubscription { this.deletes.push(listener); return { dispose: () => remove(this.deletes, listener) }; }
  public dispose(): void { this.disposed = true; }
  public emitCreate(fsPath: string): void { for (const listener of this.creates) listener(uri(fsPath)); }
  public emitChange(fsPath: string): void { for (const listener of this.changes) listener(uri(fsPath)); }
  public emitDelete(fsPath: string): void { for (const listener of this.deletes) listener(uri(fsPath)); }
}

let root: string;
let source: FakeSource;
let batches: unknown[][];
let watcher: WorkspaceFileWatcher;
let additionalWatcher: WorkspaceFileWatcher | undefined;
let updateQueue: WorkspaceUpdateQueue | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'contextprovider-watch-'));
  source = new FakeSource();
  batches = [];
  watcher = new WorkspaceFileWatcher(root, source, new WorkspaceScanner(), (events) => batches.push([...events]), { debounceMs: 50 }).start();
});

afterEach(async () => {
  additionalWatcher?.dispose();
  additionalWatcher = undefined;
  updateQueue?.dispose();
  updateQueue = undefined;
  watcher.dispose();
  await rm(root, { recursive: true, force: true });
});

describe('WorkspaceFileWatcher', () => {
  it('debounces repeated changes into one event batch', async () => {
    const filePath = path.join(root, 'new.ts');
    await writeFile(filePath, 'const value = 1;');
    source.emitCreate(filePath);
    source.emitChange(filePath);
    source.emitChange(filePath);
    await wait(100);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual([{ type: 'create', path: 'new.ts', absolutePath: filePath }]);
  });
  it('coalesces rapid notifications for the same path before ignore checks', async () => {
    const filePath = path.join(root, 'rapid.ts');
    await writeFile(filePath, 'export const value = 1;');
    for (let index = 0; index < 500; index += 1) source.emitChange(filePath);
    await wait(250);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual([{ type: 'change', path: 'rapid.ts', absolutePath: filePath }]);
  });

  it('reconciles changed and deleted files into a new persisted index revision', async () => {
    const filePath = path.join(root, 'src', 'service.ts');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, 'export const value = 1;');
    const scanner = new WorkspaceScanner({ includePatterns: ['**/*.ts'] });
    const store = new JsonIndexStore({ filePath: path.join(root, '.storage', 'index.json') });
    const updater = new IncrementalUpdater(scanner, store);
    await updater.update(root);
    const initialStatus = await store.getStatus();
    const initialRecord = await store.getFileByPath('src/service.ts');
    let updateFailure: unknown;

    updateQueue = new WorkspaceUpdateQueue(async (events) => {
      await updater.applyFileChanges(events);
      await updater.update(root);
    }, (error) => { updateFailure = error; });
    additionalWatcher = new WorkspaceFileWatcher(root, source, scanner, (events) => updateQueue?.enqueue(events), { debounceMs: 10 }).start();

    await wait(5);
    await writeFile(filePath, 'export const value = 2;');
    source.emitChange(filePath);
    await waitFor(async () => {
      if (updateFailure) throw updateFailure;
      return (await store.getFileByPath('src/service.ts'))?.contentHash !== initialRecord?.contentHash;
    });
    const changedStatus = await store.getStatus();
    expect(changedStatus.state).toBe('ready');
    expect(changedStatus.lastUpdatedAt).not.toBe(initialStatus.lastUpdatedAt);

    await wait(5);
    await rm(filePath);
    source.emitDelete(filePath);
    await waitFor(async () => {
      if (updateFailure) throw updateFailure;
      return (await store.getFileByPath('src/service.ts')) === undefined;
    });
    expect((await store.getStatus()).lastUpdatedAt).not.toBe(changedStatus.lastUpdatedAt);
  });

  it('coalesces matching create and delete events into a rename event', async () => {
    await mkdir(path.join(root, 'old'), { recursive: true });
    await mkdir(path.join(root, 'new'), { recursive: true });
    const oldPath = path.join(root, 'old', 'module.ts');
    const newPath = path.join(root, 'new', 'module.ts');
    await writeFile(newPath, 'export {};');
    source.emitDelete(oldPath);
    source.emitCreate(newPath);
    await wait(100);
    expect(batches[0]).toEqual([{
      type: 'rename', path: 'new/module.ts', absolutePath: newPath,
      oldPath: 'old/module.ts', oldAbsolutePath: oldPath
    }]);
  });

  it('filters default exclusions and disposes on cancellation', async () => {
    const disposeHandlers: Array<() => void> = [];
    const token = {
      isCancellationRequested: false,
      onCancellationRequested(listener: () => void) {
        disposeHandlers.push(listener);
        return { dispose: () => { const index = disposeHandlers.indexOf(listener); if (index >= 0) disposeHandlers.splice(index, 1); } };
      }
    } as unknown as vscode.CancellationToken;
    watcher.dispose();
    source = new FakeSource();
    watcher = new WorkspaceFileWatcher(root, source, new WorkspaceScanner(), (events) => batches.push([...events]), { debounceMs: 10 }).start(token);
    const excludedPath = path.join(root, 'node_modules', 'library.js');
    source.emitCreate(excludedPath);
    disposeHandlers[0]?.();
    await wait(30);
    expect(source.disposed).toBe(true);
    expect(batches).toHaveLength(0);
  });
});

function uri(fsPath: string): vscode.Uri {
  return { fsPath } as vscode.Uri;
}

function remove<T>(items: T[], item: T): void {
  const index = items.indexOf(item);
  if (index >= 0) items.splice(index, 1);
}

async function wait(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
  for (let count = 0; count < 100; count += 1) {
    if (await predicate()) return;
    await wait(5);
  }
  throw new Error('Timed out waiting for incremental watcher reconciliation.');
}
