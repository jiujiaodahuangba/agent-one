export interface DispatchQueueItem {
  taskId: string;
  run: () => Promise<void>;
}

export interface DispatchQueueOptions {
  getMaxConcurrent: () => number;
  onJobError?: (taskId: string, err: unknown) => void;
  onStateChange?: () => void;
}

/**
 * Concurrency-bounded FIFO scheduler for both in-process CLI agent jobs
 * and externally tracked async threads (e.g. T3 Code).
 *
 * Guarantees:
 * - Strictly respects dynamic `maxConcurrent` (increasing it immediately drains queued tasks;
 *   lowering it preserves FIFO order without pushing shifted items to the back).
 * - Deduplicates repeated enqueues for the same queued `taskId`.
 * - Avoids running two turns for the same `taskId` simultaneously.
 * - Releases concurrency slots on completion, failure, cancellation, or waiting_approval.
 */
export class DispatchQueue {
  private readonly runningTaskIds = new Set<string>();
  private readonly externalActiveTaskIds = new Set<string>();
  private queue: DispatchQueueItem[] = [];

  constructor(private readonly options: DispatchQueueOptions) {}

  getActiveCount(): number {
    if (this.externalActiveTaskIds.size === 0) return this.runningTaskIds.size;
    const all = new Set<string>(this.runningTaskIds);
    for (const id of this.externalActiveTaskIds) all.add(id);
    return all.size;
  }

  getQueuedCount(): number {
    return this.queue.length;
  }

  isQueued(taskId: string): boolean {
    return this.queue.some((q) => q.taskId === taskId);
  }

  isActive(taskId: string): boolean {
    return this.runningTaskIds.has(taskId) || this.externalActiveTaskIds.has(taskId);
  }

  enqueue(taskId: string, run: () => Promise<void>): boolean {
    const existingIdx = this.queue.findIndex((item) => item.taskId === taskId);
    if (existingIdx >= 0) {
      this.queue[existingIdx] = { taskId, run };
    } else {
      this.queue.push({ taskId, run });
    }
    const started = this.drain();
    this.options.onStateChange?.();
    return started;
  }

  cancel(taskId: string): void {
    this.queue = this.queue.filter((item) => item.taskId !== taskId);
    this.externalActiveTaskIds.delete(taskId);
    this.drain();
  }

  markExternalActive(taskId: string): void {
    this.externalActiveTaskIds.add(taskId);
  }

  releaseExternal(taskId: string): void {
    const removed = this.externalActiveTaskIds.delete(taskId);
    if (removed) {
      this.drain();
    }
  }

  clearQueued(): void {
    this.queue = [];
    this.externalActiveTaskIds.clear();
  }

  /**
   * Starts as many eligible queued jobs as allowed by the current `maxConcurrent`.
   * Returns true if at least one job was started.
   */
  drain(): boolean {
    const maxConcurrent = Math.max(1, Number(this.options.getMaxConcurrent()) || 2);
    let startedAny = false;
    const skipped: DispatchQueueItem[] = [];

    while (this.getActiveCount() < maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (this.runningTaskIds.has(next.taskId)) {
        // Defer without dropping or violating FIFO relative to other deferred tasks
        skipped.push(next);
        continue;
      }

      this.runningTaskIds.add(next.taskId);
      startedAny = true;

      void Promise.resolve()
        .then(() => next.run())
        .catch((err) => {
          this.options.onJobError?.(next.taskId, err);
        })
        .finally(() => {
          this.runningTaskIds.delete(next.taskId);
          this.drain();
          this.options.onStateChange?.();
        });
    }

    if (skipped.length > 0) {
      this.queue.unshift(...skipped);
    }

    return startedAny;
  }
}
