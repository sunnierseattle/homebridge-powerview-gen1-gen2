/** Lower runs first. HomeKit writes must not wait behind background reads. */
export enum RequestPriority {
  Write = 0,
  Read = 1,
}

// Keep one ordering decision per logical command, including any retries.
export class CommandScheduler {
  private readonly pending: Array<{
    priority: RequestPriority;
    seq: number;
    run: () => Promise<unknown>;
    settle: (value: unknown) => void;
    fail: (err: unknown) => void;
  }> = [];

  private draining = false;
  private seq = 0;
  private closed?: Error;
  private wake?: () => void;

  constructor(private readonly requestIntervalMs: number) {}

  close(error: Error): void {
    this.closed = error;
    this.wake?.();
    for (const task of this.pending.splice(0)) {
      task.fail(error);
    }
  }

  get waiting(): number {
    return this.pending.length;
  }

  /** The serial worker can be in only one spacing, merge or retry delay. */
  async delay(ms: number): Promise<void> {
    if (this.closed) {
      return;
    }
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.wake = undefined;
  }

  /**
   * Runs `fn` once nothing else is in flight, highest priority first and FIFO
   * within a priority. The hub answers one request at a time, so this is the
   * single gate every call passes through.
   */
  schedule<T>(fn: () => Promise<T>, priority = RequestPriority.Read): Promise<T> {
    if (this.closed) {
      return Promise.reject(this.closed);
    }
    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        priority,
        seq: this.seq++,
        run: fn as () => Promise<unknown>,
        settle: resolve as (value: unknown) => void,
        fail: reject,
      });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return;
    }
    this.draining = true;
    try {
      while (this.pending.length > 0) {
        // Re-sorted each pass: a write queued while the previous request was in
        // flight has to be able to overtake reads already waiting.
        this.pending.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
        const task = this.pending.shift();
        if (!task) {
          break;
        }
        try {
          task.settle(await task.run());
        } catch (err) {
          task.fail(err);
        }
        // Only between requests, never after the last one.
        if (this.pending.length > 0) {
          await this.delay(this.requestIntervalMs);
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
