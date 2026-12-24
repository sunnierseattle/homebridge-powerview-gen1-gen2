import type { HubPosition } from './powerviewHub.js';
import type { PositionMap } from './shadeUtils.js';
import { SHADE_FULL_TRAVEL_MS, SHADE_MIN_TRAVEL_MS, STOP_FINAL_READ_MS } from './settings.js';

type Timer = ReturnType<typeof setTimeout>;
type Done = (error: Error | null) => void;
export type PositionSource = 'restored' | 'commanded' | 'estimated' | 'confirmed' | 'hub';

interface MotionRecord {
  /** Start and end of the move in percent, for estimating where a stop lands. */
  from: number;
  to: number;
  start: number;
  until: number;
}

interface PendingRetarget {
  value: number;
  hubValue: number;
  callbacks: Array<(error: Error | null) => void>;
  /** Set when a user stop arrives during the wait, so the move is not sent. */
  cancelled?: boolean;
}

/** Where a move is now, assuming constant speed over its estimated travel. */
function estimatePosition(record: MotionRecord, now: number): number {
  const span = record.until - record.start;
  const done = span > 0 ? Math.min(1, Math.max(0, (now - record.start) / span)) : 1;
  return Math.round(record.from + (record.to - record.from) * done);
}

/** How long a move from `from` to `to` (percent) is expected to take. */
function estimateTravelMs(from: number, to: number): number {
  return Math.max(
    SHADE_MIN_TRAVEL_MS,
    Math.round(SHADE_FULL_TRAVEL_MS * Math.abs(to - from) / 100),
  );
}

export class ShadeController {
  positions: PositionMap = {};
  readonly sources = new Map<HubPosition, PositionSource>();
  revision = 0;
  private sequence = 0;
  private applied = 0;
  private recentUntil = 0;

  // A PUT echoes the target. Even a repeated target can hide a motor still
  // in flight, so use the same conservative window as the final stop read.
  get recentlyMoving(): boolean {
    return this.writes.size > 0 || this.retargets.size > 0 || Date.now() < this.recentUntil;
  }

  // Membership is learned asynchronously. Reserve the order now, then apply
  // only to members that haven't received a newer scene, stop or direct move.
  reserveScene(): () => boolean {
    const order = ++this.sequence;
    return () => {
      if (this.applied > order) {
        return false;
      }
      this.cancel(order);
      this.recentUntil = Date.now() + STOP_FINAL_READ_MS;
      return true;
    };
  }

  lastRfRead = 0;
  lastBackgroundRefresh = 0;
  pendingRefresh = false;
  private readonly motion = new Map<HubPosition, MotionRecord>();
  private readonly retargets = new Map<HubPosition, PendingRetarget>();
  private readonly travelTimers = new Map<HubPosition, Timer>();
  private readonly debounced = new Map<HubPosition, () => void>();
  private readonly writes = new Map<HubPosition, number>();
  private verification?: Timer;
  private stopTimer?: Timer;

  record(positions: PositionMap, source: PositionSource): PositionMap {
    for (const key of Object.keys(positions)) {
      this.sources.set(Number(key), source);
    }
    this.positions = { ...this.positions, ...positions };
    return this.positions;
  }

  private invalidateStop(order = ++this.sequence): void {
    this.applied = order;
    clearTimeout(this.stopTimer);
    this.revision++;
  }

  cancel(order = ++this.sequence): void {
    this.invalidateStop(order);
    clearTimeout(this.verification);
    this.verification = undefined;
    for (const timer of this.travelTimers.values()) {
      clearTimeout(timer);
    }
    this.travelTimers.clear();
    for (const cancel of this.debounced.values()) {
      cancel();
    }
    this.debounced.clear();
    for (const pending of this.retargets.values()) {
      pending.cancelled = true;
    }
    this.retargets.clear();
    this.motion.clear();
    this.writes.clear();
  }

  verify(delay: number, check: () => void, replace = true): void {
    if (!replace && this.verification) {
      return;
    }
    clearTimeout(this.verification);
    this.verification = setTimeout(() => {
      this.verification = undefined;
      check();
    }, delay);
  }

  scheduleStop(delay: number, check: () => Promise<void>): void {
    clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => void check(), delay);
  }

  debounce(position: HubPosition, delay: number, send: () => Promise<void>, superseded: () => void): void {
    this.invalidateStop();
    this.writes.delete(position);
    this.debounced.get(position)?.();
    const timer = setTimeout(() => {
      this.debounced.delete(position);
      void send();
    }, delay);
    this.debounced.set(position, () => {
      clearTimeout(timer);
      superseded();
    });
  }

  beginWrite(position: HubPosition): () => boolean {
    const token = ++this.revision;
    this.writes.set(position, token);
    clearTimeout(this.travelTimers.get(position));
    this.travelTimers.delete(position);
    return () => {
      if (this.writes.get(position) !== token) {
        return false;
      }
      this.writes.delete(position);
      this.motion.delete(position);
      this.recentUntil = Date.now() + STOP_FINAL_READ_MS;
      return true;
    };
  }

  track(position: HubPosition, from: number, to: number, arrive?: () => void): void {
    const start = Date.now();
    const travel = estimateTravelMs(from, to);
    this.motion.set(position, { from, to, start, until: start + travel });
    if (arrive) {
      this.travelTimers.set(position, setTimeout(() => {
        this.travelTimers.delete(position);
        arrive();
      }, travel));
    }
  }

  async move(
    position: HubPosition, value: number, hubValue: number, callback: Done,
    stopBeforeRetarget: boolean, stop: () => Promise<void>,
    send: (value: number, raw: number, from: number, callback: Done) => Promise<void>,
  ): Promise<void> {
    // A new move overrides a stop: its check would take the move for a missed
    // stop and halt the shade again.
    this.invalidateStop();

    const key = position;
    const waiting = this.retargets.get(key);
    if (waiting) {
      // A stop for this shade is settling. Take over its target, so the move
      // that follows goes straight to the latest one.
      waiting.value = value;
      waiting.hubValue = hubValue;
      waiting.callbacks.push(callback);
      return;
    }

    const moving = this.motion.get(key);
    let from = this.positions[position] ?? 0;
    if (
      stopBeforeRetarget
      && moving && Date.now() < moving.until
      // The same target again is not a re-target: the shade is already going there.
      && value !== moving.to
      // Stop halts the whole shade, so it would also cut short a move another
      // rail or the vanes are making. Re-target without it in that case.
      && !this.otherPositionMoving(position)
    ) {
      const pending: PendingRetarget = { value, hubValue, callbacks: [callback] };
      this.retargets.set(key, pending);
      // The old move will not arrive, so its timer must not report that it did
      // while the stop settles.
      const arrival = this.travelTimers.get(key);
      if (arrival) {
        clearTimeout(arrival);
        this.travelTimers.delete(key);
      }
      await stop();
      if (this.retargets.get(key) === pending) {
        this.retargets.delete(key);
      }
      if (pending.cancelled) {
        // A stop from the user arrived during the wait. It wins: the shade stays
        // where it halted, and HomeKit is not left waiting.
        for (const cb of pending.callbacks) {
          cb(null);
        }
        return;
      }

      ({ value, hubValue } = pending);
      from = estimatePosition(moving, Date.now());
      callback = (error) => {
        for (const cb of pending.callbacks) {
          cb(error);
        }
      };
    }

    await send(value, hubValue, from, callback);
  }

  private otherPositionMoving(position: HubPosition): boolean {
    const now = Date.now();
    for (const [key, record] of this.motion) {
      if (key !== position && now < record.until) {
        return true;
      }
    }
    return false;
  }
}
