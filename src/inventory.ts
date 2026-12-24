import { SHADE_POLL_INTERVAL_MS, SHADE_REMOVAL_THRESHOLD } from './settings.js';

/** An empty or failed response gives no evidence about an individual ID. */
export class Inventory {
  private readonly misses = new Map<number, number>();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;

  reconcile(
    known: Iterable<number>,
    reported: Set<number>,
    remove: (id: number) => void,
    confirm?: () => Promise<void>,
    excluded = new Set<number>(),
  ): void {
    if (this.closed || !reported.size) {
      return;
    }
    clearTimeout(this.timer);
    for (const id of known) {
      if (reported.has(id) && !excluded.has(id)) {
        this.misses.delete(id);
        continue;
      }
      const count = (this.misses.get(id) ?? 0) + 1;
      if (excluded.has(id) || count >= SHADE_REMOVAL_THRESHOLD) {
        this.misses.delete(id);
        remove(id);
      } else {
        this.misses.set(id, count);
      }
    }
    if (confirm && this.misses.size) {
      this.timer = setTimeout(() => void confirm(), SHADE_POLL_INTERVAL_MS);
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
