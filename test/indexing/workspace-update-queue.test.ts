import { describe, expect, it, vi } from 'vitest';
import { WorkspaceUpdateQueue } from '../../src/indexing/workspace-update-queue';
import type { FileChangeEvent } from '../../src/types';

const change = (type: 'create' | 'change' | 'delete', path: string, absolutePath = `C:\\workspace\\${path}`): FileChangeEvent => ({
  type, path, absolutePath
});

describe('WorkspaceUpdateQueue', () => {
  it('coalesces rapid changes while preserving a serialized follow-up reconciliation', async () => {
    let releaseFirst: (() => void) | undefined;
    const processed: FileChangeEvent[][] = [];
    const queue = new WorkspaceUpdateQueue(async (events) => {
      processed.push([...events]);
      if (processed.length === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
    }, vi.fn());

    queue.enqueue([change('change', 'src/first.ts')]);
    await waitFor(() => processed.length === 1);
    for (let index = 0; index < 500; index += 1) queue.enqueue([change('change', 'src/recent.ts')]);
    releaseFirst?.();
    await waitFor(() => processed.length === 2);

    expect(processed[0]).toEqual([change('change', 'src/first.ts')]);
    expect(processed[1]).toEqual([change('change', 'src/recent.ts')]);
    queue.dispose();
  });

  it('queues the old path as a deletion when a rename event arrives', async () => {
    const processed: FileChangeEvent[][] = [];
    const queue = new WorkspaceUpdateQueue(async (events) => { processed.push([...events]); }, vi.fn());
    queue.enqueue([{
      type: 'rename',
      path: 'src/new.ts',
      absolutePath: 'C:\\workspace\\src\\new.ts',
      oldPath: 'src/old.ts',
      oldAbsolutePath: 'C:\\workspace\\src\\old.ts'
    }]);
    await waitFor(() => processed.length === 1);

    expect(processed[0]).toEqual([
      { type: 'delete', path: 'src/old.ts', absolutePath: 'C:\\workspace\\src\\old.ts' },
      {
        type: 'rename', path: 'src/new.ts', absolutePath: 'C:\\workspace\\src\\new.ts',
        oldPath: 'src/old.ts', oldAbsolutePath: 'C:\\workspace\\src\\old.ts'
      }
    ]);
    queue.dispose();
  });

  it('reports a failed reconciliation and continues processing later batches', async () => {
    const failures: unknown[] = [];
    let fail = true;
    const processed: FileChangeEvent[][] = [];
    const queue = new WorkspaceUpdateQueue(async (events) => {
      processed.push([...events]);
      if (fail) { fail = false; throw new Error('test failure'); }
    }, (error) => failures.push(error));

    queue.enqueue([change('change', 'src/one.ts')]);
    await waitFor(() => failures.length === 1);
    queue.enqueue([change('change', 'src/two.ts')]);
    await waitFor(() => processed.length === 2);

    expect(failures[0]).toBeInstanceOf(Error);
    expect(processed).toHaveLength(2);
    queue.dispose();
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let count = 0; count < 100; count += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('Timed out waiting for workspace update queue.');
}
