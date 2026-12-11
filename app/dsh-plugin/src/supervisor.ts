/**
 * THE WORKER'S KEEPER, on the Host's main thread (docs/design/2026-12-11-dsh-desktop-plugin.md §5): starts the plugin's worker thread,
 * starts it again when it faults or exits by itself — after 1 s, doubling to 60 s (back to 1 s once a worker lived a minute) — and stops
 * it for good on `stop`. Every listener and timer here is caught: an uncaught fault in a plugin's callback ends the owner's whole app.
 */

/** The part of `node:worker_threads` `Worker` used here (the tests stand in for it). */
export interface WorkerLike {
  on(event: "message" | "error" | "exit", listener: (value: unknown) => void): unknown;
  postMessage(value: unknown): void;
  terminate(): unknown;
  unref?(): void;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export const SUPERVISION = { firstMs: 1_000, maxMs: 60_000, stableMs: 60_000 } as const;

export interface SupervisorOptions {
  spawn(): WorkerLike;
  /** A message of the current worker. */
  onMessage(message: unknown): void;
  /** The current worker is gone (a fault, an exit, or `stop`): whatever waits on it is answered now. */
  onDown(): void;
  log(level: "info" | "warn", text: string): void;
  clock?: Clock;
  times?: { firstMs: number; maxMs: number; stableMs: number };
}

export class Supervisor {
  /** Moves on with every worker started: a reply meant for an earlier worker is never given to a later one. */
  generation = 0;
  private readonly o: SupervisorOptions;
  private readonly clock: Clock;
  private readonly times: { firstMs: number; maxMs: number; stableMs: number };
  private worker: WorkerLike | null = null;
  private startedAt = 0;
  private delayMs: number;
  private timer: unknown = null;
  private stopped = true;

  constructor(o: SupervisorOptions) {
    this.o = o;
    this.clock = o.clock ?? realClock;
    this.times = o.times ?? SUPERVISION;
    this.delayMs = this.times.firstMs;
  }

  start(): void {
    this.stopped = false;
    this.spawn();
  }

  /** For good: no restart; the worker terminated. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    const w = this.worker;
    this.worker = null;
    if (w !== null) {
      this.down();
      try {
        Promise.resolve(w.terminate()).catch(() => {});
      } catch {
        // already gone
      }
    }
  }

  /** To the current worker; false when none takes it. */
  post(message: unknown): boolean {
    if (this.worker === null) return false;
    try {
      this.worker.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }

  get running(): boolean {
    return this.worker !== null;
  }

  private spawn(): void {
    this.timer = null;
    if (this.stopped) return;
    let w: WorkerLike;
    try {
      w = this.o.spawn();
    } catch {
      this.o.log("warn", "worker could not start");
      return this.restartLater();
    }
    this.worker = w;
    this.generation += 1;
    this.startedAt = this.clock.now();
    // Every listener at once, before anything else can happen: a worker's `error` with no listener would be thrown in the app.
    w.on("message", (m) => {
      if (this.worker !== w) return;
      try {
        this.o.onMessage(m);
      } catch {
        this.o.log("warn", "worker message not handled");
      }
    });
    w.on("error", () => this.gone(w, "error"));
    w.on("exit", (code) => this.gone(w, `exit ${typeof code === "number" ? code : "?"}`));
    try {
      w.unref?.();
    } catch {
      // kept referenced
    }
  }

  /** Worker `w` faulted or exited: if it was the current one and the keeper runs, it is started again later. */
  private gone(w: WorkerLike, why: string): void {
    try {
      if (this.worker !== w) return;
      this.worker = null;
      this.down();
      if (this.stopped) return;
      this.o.log("warn", `worker ended (${why})`);
      this.restartLater();
    } catch {
      // nothing else to do
    }
  }

  private down(): void {
    try {
      this.o.onDown();
    } catch {
      // nothing else to do
    }
  }

  private restartLater(): void {
    if (this.stopped || this.timer !== null) return;
    // A worker that lived a while had no fault to repeat: the back-off starts over.
    if (this.startedAt !== 0 && this.clock.now() - this.startedAt >= this.times.stableMs) this.delayMs = this.times.firstMs;
    const wait = this.delayMs;
    this.delayMs = Math.min(this.delayMs * 2, this.times.maxMs);
    this.timer = this.clock.setTimeout(() => {
      try {
        this.spawn();
      } catch {
        this.o.log("warn", "worker could not start");
      }
    }, wait);
  }
}
