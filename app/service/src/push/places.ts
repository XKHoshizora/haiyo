/** How a wait between two attempts ended: go on, or the sender was closed, or no place was left. */
export type Waited = "ok" | "closed" | "overloaded";

/**
 * How many pushes a sender has out at once, which of them wait for a place, and the waits between two attempts of one: the same for
 * phones (apns.ts) and browsers (web.ts), each with places of its own.
 */
export interface Places {
  /** `close` was called: nothing new is sent. */
  readonly closed: boolean;
  /**
   * `work` with a place held, given back when it ends; `overloaded` without running it when none is to be had. `waitOutside(ms)` waits
   * between two attempts with the place given back meanwhile, so one slow push never holds up the others. `spare`: only while at least
   * half of the places are free, never queued (apns.ts `ApnsNotification.spare`).
   */
  hold<T>(work: (waitOutside: (ms: number) => Promise<Waited>) => Promise<T>, spare?: boolean): Promise<T | "overloaded">;
  /** Ends every wait between attempts now; each push waiting for a place is handed one, finds the sender closed, and gives it back. */
  close(): void;
}

/** `maxInFlight` pushes out at once, and at most `maxQueued` waiting for a place. */
export function createPlaces(maxInFlight: number, maxQueued: number): Places {
  let closed = false;
  let inFlight = 0;
  const queue: Array<() => void> = [];
  const waits = new Set<{ timer: NodeJS.Timeout; resolve: () => void }>();

  /** Waits `ms` unless the sender is closed meanwhile: false then. */
  function pause(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (closed) return resolve(false);
      const w = {
        timer: setTimeout(() => {
          waits.delete(w);
          resolve(!closed);
        }, ms),
        resolve: () => resolve(false),
      };
      w.timer.unref();
      waits.add(w);
    });
  }

  /**
   * A place: at once while one is free, else in the queue. A `spare` push: only while at least half of the places are free (a place
   * handed over from the queue is in use), never in the queue.
   */
  async function slot(spare: boolean): Promise<boolean> {
    if (spare) {
      if ((maxInFlight - inFlight) * 2 < maxInFlight) return false;
      inFlight++;
      return true;
    }
    if (inFlight < maxInFlight) {
      inFlight++;
      return true;
    }
    if (queue.length >= maxQueued) return false;
    await new Promise<void>((resolve) => queue.push(resolve));
    return true; // the place is handed over by `release`
  }

  function release(): void {
    const next = queue.shift();
    if (next) next();
    else inFlight--;
  }

  return {
    get closed() {
      return closed;
    },
    async hold(work, spare = false) {
      if (!(await slot(spare))) return "overloaded";
      let holding = true;
      try {
        return await work(async (ms) => {
          release();
          holding = false;
          if (!(await pause(ms))) return "closed";
          if (!(await slot(spare))) return "overloaded";
          holding = true;
          return closed ? "closed" : "ok";
        });
      } finally {
        if (holding) release();
      }
    },
    close() {
      closed = true;
      for (const w of waits) {
        clearTimeout(w.timer);
        w.resolve();
      }
      waits.clear();
      const waiting = queue.splice(0);
      inFlight += waiting.length;
      for (const resolve of waiting) resolve();
    },
  };
}
