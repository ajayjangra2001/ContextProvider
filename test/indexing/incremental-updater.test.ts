import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IncrementalUpdater } from '../../src/indexing/incremental-updater';
import { JsonIndexStore } from '../../src/indexing/index-store';
import { WorkspaceScanner } from '../../src/indexing/workspace-scanner';
import type { FileAnalysis } from '../../src/types';

let root: string;
let store: JsonIndexStore;
let updater: IncrementalUpdater;
const analyze = vi.fn(async (file): Promise<FileAnalysis> => ({
  file, symbols: [], references: [], imports: [], exports: [], dependencyEdges: [], callEdges: [], relationships: [], diagnostics: []
}));
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'contextprovider-incremental-'));
  await mkdir(path.join(root, '.contextprovider'), { recursive: true });
  await writeFile(path.join(root, '.gitignore'), '.contextprovider/\n');
  store = new JsonIndexStore({ filePath: path.join(root, '.contextprovider', 'index.json') });
  analyze.mockClear();
  updater = new IncrementalUpdater(new WorkspaceScanner({ includePatterns: ['**/*.ts'] }), store, analyze);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('IncrementalUpdater', () => {
  it('indexes initially and skips unchanged files on subsequent scans', async () => {
    await writeFile(path.join(root, 'a.ts'), 'export const a = 1;');
    const initial = await updater.update(root);
    const again = await updater.update(root);
    expect(initial.analyzedFiles).toBe(1);
    expect(again).toMatchObject({ analyzedFiles: 0, unchangedFiles: 1 });
    expect(analyze).toHaveBeenCalledTimes(1);
  });

  it('reanalyzes changed files and removes records for deleted files', async () => {
    const source = path.join(root, 'a.ts');
    await writeFile(source, 'one');
    await updater.update(root);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await writeFile(source, 'two changed');
    expect((await updater.update(root)).analyzedFiles).toBe(1);
    await rm(source);
    expect((await updater.update(root)).removedFiles).toBe(1);
    expect(await store.getFileByPath('a.ts')).toBeUndefined();
  });

  it('treats a rename as removal plus new file indexing', async () => {
    await writeFile(path.join(root, 'old.ts'), 'same');
    await updater.update(root);
    await rm(path.join(root, 'old.ts'));
    await writeFile(path.join(root, 'new.ts'), 'same');
    const result = await updater.update(root);
    expect(result).toMatchObject({ analyzedFiles: 1, removedFiles: 1 });
    expect(await store.getFileByPath('old.ts')).toBeUndefined();
    expect(await store.getFileByPath('new.ts')).toBeDefined();
  });

  it('observes cancellation before scanning or committing', async () => {
    await writeFile(path.join(root, 'a.ts'), 'contents');
    const cancelled = { isCancellationRequested: true };
    await expect(updater.update(root, cancelled)).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
    expect(await store.getFiles()).toHaveLength(0);
  });

  it('prioritizes the active file and continues after analyzer failures', async () => {
    for (const name of ['a.ts', 'b.ts', 'c.ts']) await writeFile(path.join(root, name), name);
    const order: string[] = [];
    const resilient = new IncrementalUpdater(new WorkspaceScanner({ includePatterns: ['**/*.ts'] }), store, async (file) => {
      order.push(file.path);
      if (file.path === 'a.ts') throw new Error('synthetic analyzer failure');
      return { file, symbols: [], references: [], imports: [], exports: [], dependencyEdges: [], callEdges: [], relationships: [], diagnostics: [] };
    });
    const result = await resilient.update(root, undefined, ['c.ts']);
    expect(order[0]).toBe('c.ts');
    expect(result.failedFiles).toBe(1);
    expect((await store.getFiles()).map((file) => file.path).sort()).toEqual(['b.ts', 'c.ts']);
    const retry = await resilient.update(root);
    expect(retry.failedFiles).toBe(1);
    expect(order.filter((file) => file === 'a.ts')).toHaveLength(2);
  });

  it('bounds concurrent analysis and stops a queued batch after cancellation', async () => {
    for (let index = 0; index < 24; index += 1) await writeFile(path.join(root, `${index}.ts`), `${index}`);
    let active = 0;
    let maximumActive = 0;
    let cancelled = false;
    const loaded = new IncrementalUpdater(new WorkspaceScanner({ includePatterns: ['**/*.ts'] }), store, async (file) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      cancelled = true;
      return { file, symbols: [], references: [], imports: [], exports: [], dependencyEdges: [], callEdges: [], relationships: [], diagnostics: [] };
    });
    const token = { get isCancellationRequested() { return cancelled; } };
    await expect(loaded.update(root, token)).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
    expect(maximumActive).toBeLessThanOrEqual(4);
    expect(await store.getFiles()).toHaveLength(0);
  });
});
