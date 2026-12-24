/** Only unattended work waits for the radio gap. Stops and interactive commands bypass it. */
export type RefreshKind = 'verify' | 'background' | 'startup' | 'sweep' | 'battery';
const priority: Record<RefreshKind, number> = { verify: 0, background: 1, startup: 2, sweep: 3, battery: 4 };

interface Job {
  id: number;
  kind: RefreshKind;
  run: () => Promise<boolean>;
  done: Promise<boolean>;
  resolve: (changed: boolean) => void;
  reject: (error: unknown) => void;
}

export class RefreshScheduler {
  private readonly pending: Job[] = [];
  private active?: Job;
  private timer?: ReturnType<typeof setTimeout>;
  private next = 0;
  private closed = false;

  constructor(private readonly gap: number) {}

  schedule(id: number, kind: RefreshKind, run: Job['run']): Promise<boolean> {
    if (this.closed) {
      return Promise.resolve(false);
    }
    // A battery query cannot satisfy a position read. A verification requested
    // after an ordinary read started needs its own fresh result.
    const matches = (job: Job) => job.id === id && (kind === 'battery') === (job.kind === 'battery');
    const waiting = this.pending.find(matches);
    if (waiting) {
      if (priority[kind] < priority[waiting.kind]) {
        waiting.kind = kind;
        waiting.run = run;
      }
      return waiting.done;
    }
    if (this.active && matches(this.active) && priority[this.active.kind] <= priority[kind]) {
      return this.active.done;
    }
    let resolve!: Job['resolve'];
    let reject!: Job['reject'];
    const done = new Promise<boolean>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    this.pending.push({ id, kind, run, done, resolve, reject });
    this.dispatch();
    return done;
  }

  cancel(id: number): void {
    for (const job of this.pending.filter(item => item.id === id)) {
      this.pending.splice(this.pending.indexOf(job), 1);
      job.resolve(false);
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    for (const job of this.pending.splice(0)) {
      job.resolve(false);
    }
  }

  private dispatch(): void {
    if (this.closed || this.active || this.timer || !this.pending.length) {
      return;
    }
    const wait = this.next - Date.now();
    if (wait > 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.dispatch();
      }, wait);
      return;
    }
    this.pending.sort((a, b) => priority[a.kind] - priority[b.kind]);
    const job = this.pending.shift()!;
    this.active = job;
    void this.execute(job);
  }

  private async execute(job: Job): Promise<void> {
    try {
      job.resolve(await job.run());
    } catch (err) {
      job.reject(err);
    } finally {
      this.active = undefined;
      this.next = Date.now() + this.gap;
      this.dispatch();
    }
  }
}
