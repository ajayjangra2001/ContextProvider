import type { FileChangeEvent } from '../types';

export class WorkspaceUpdateQueue {
  private readonly pending = new Map<string, FileChangeEvent>();
  private running = false;
  private disposed = false;
  private needsReconcile = false;

  public constructor(
    private readonly processBatch: (events: readonly FileChangeEvent[]) => Promise<void>,
    private readonly onError: (error: unknown) => void,
    private readonly maxPending = 2_000
  ) {}

  public enqueue(events: readonly FileChangeEvent[]): void {
    if (this.disposed || events.length === 0) return;
    for (const event of events) {
      if (event.type === 'rename' && event.oldPath) {
        this.pending.set(event.oldPath, {
          type: 'delete',
          path: event.oldPath,
          absolutePath: event.oldAbsolutePath ?? event.absolutePath
        });
      }
      this.pending.set(event.path, event);
      if (this.pending.size > this.maxPending) {
        this.pending.clear();
        this.needsReconcile = true;
      }
    }
    this.startDrain();
  }

  public dispose(): void {
    this.disposed = true;
    this.clear();
  }

  public clear(): void {
    this.pending.clear();
    this.needsReconcile = false;
  }

  private startDrain(): void {
    if (this.running || this.disposed) return;
    this.running = true;
    void this.drain().finally(() => {
      this.running = false;
      if (!this.disposed && (this.pending.size > 0 || this.needsReconcile)) this.startDrain();
    });
  }

  private async drain(): Promise<void> {
    while (!this.disposed && (this.pending.size > 0 || this.needsReconcile)) {
      const events = [...this.pending.values()];
      this.pending.clear();
      this.needsReconcile = false;
      try { await this.processBatch(events); }
      catch (error) { this.onError(error); }
    }
  }
}
