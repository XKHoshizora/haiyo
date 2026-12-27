import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../../config.ts";
import type { Db } from "../../db.ts";
import type { Announced, RunLimits } from "../runs.ts";
import { dueTimers, fireTimer } from "./fire.ts";

/**
 * Timers' worker (design 2026-12-16, step 2 as built), shaped like the friends' one (agents/friends/worker.ts): one per process; every
 * timer it takes is looked at again under its locks (fire.ts), so a second instance's worker can only do the same thing once. It looks
 * every `pollMs`, and once soon after the app is ready (what a restart left due fires then, once, late); and soon after a timer's reply
 * ended (`wake`), when in a group of Agents the timer moves on from its moment. With no timer (tests) nothing happens by itself:
 * `tick(now)` does one pass by hand, at a given clock.
 */
export interface TimersWorker {
  /** One pass at `now` (default: now): how many replies it queued. */
  tick(now?: Date): Promise<number>;
  /** A timer's reply ended (after its commit): look soon (never throws, never waits; nothing when built without a timer). */
  wake(): void;
  /** Starts the timer (the app's `onReady`); nothing when built without one. */
  start(): void;
  /** Resolves once nothing is under way. */
  idle(): Promise<void>;
  /** Stops the timer and waits for the pass under way. */
  stop(): Promise<void>;
}

export interface TimersWorkerDeps {
  db: Db;
  config: RunLimits & Pick<Config, "agents">;
  log: Pick<FastifyBaseLogger, "error" | "info">;
  /** After a reply was queued and its transaction committed: told to its owner, and the reply worker woken (`DbAgentPort.announce`). */
  announce(run: Announced): void;
  /** After a commit that changed a timer of `conversationId` (agents/timers/announce.ts). */
  changed(conversationId: string): void;
  /** After a moment took its place in a group of Agents: the friends' worker, which makes the reply there, looks soon. */
  placed(): void;
  /** How often it looks, in ms. */
  pollMs: number;
  /** False: no timer (tests drive it by hand). */
  background: boolean;
}

/** At most this many due timers are looked at in one pass (the rest at the next: a pass is one short transaction a timer). */
const TIMERS_PER_PASS = 50;

export function createTimersWorker(deps: TimersWorkerDeps): TimersWorker {
  const { db, config, log } = deps;
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  let passing: Promise<number> | null = null;

  const pass = async (now: Date): Promise<number> => {
    let queued = 0;
    for (const due of await dueTimers(db, now, TIMERS_PER_PASS)) {
      try {
        const fired = await db.tx((t) => fireTimer(t, config, due, now));
        if ("queued" in fired) {
          queued++;
          deps.announce(fired.queued);
          deps.changed(due.conversationId);
          log.info({ metric: "timer_fired", stop: fired.timer.state === "paused" }, "a timer's moment came: its reply was queued");
        } else if ("skipped" in fired) {
          deps.changed(due.conversationId);
          log.info({ metric: "timer_skipped", why: fired.skipped }, "a timer's moment came and did not run");
        } else if ("placed" in fired) {
          deps.changed(due.conversationId);
          deps.placed();
          log.info({ metric: "timer_placed" }, "a timer's moment came in a group of Agents: it waits for its turn there");
        } else if ("over" in fired) {
          deps.changed(due.conversationId);
          log.info({ metric: "timer_over", why: fired.over.missed }, "a timer's moment in a group of Agents is over");
        } else if ("recounted" in fired) {
          // (Its owner's zone changed: its next moment is counted again where they are — the page's 下次 moves.)
          deps.changed(due.conversationId);
        } else if ("stopped" in fired) {
          deps.changed(due.conversationId);
          log.info({ metric: "timer_stopped", why: fired.stopped.why }, "a timer stopped for good at its moment");
        }
      } catch (err) {
        log.error({ metric: "timer_failed", code: (err as { code?: string } | null)?.code ?? null }, "a timer could not be fired now; the next pass tries again");
      }
    }
    return queued;
  };

  function tick(now: Date = new Date()): Promise<number> {
    // One pass at a time: a second waits for the first and then makes its own.
    const run = (passing ?? Promise.resolve(0)).catch(() => 0).then(() => pass(now));
    const mine = run.finally(() => {
      if (passing === mine) passing = null;
    });
    passing = mine;
    return mine;
  }

  const look = () => {
    if (closed) return;
    void tick().catch((err: unknown) => log.error({ metric: "timers_pass_failed", code: (err as { code?: string } | null)?.code ?? null }, "the timers' pass failed; the next one tries again"));
  };

  let soon: ReturnType<typeof setTimeout> | null = null;
  function wake(): void {
    if (!deps.background || closed || soon !== null) return;
    soon = setTimeout(() => {
      soon = null;
      look();
    }, 0);
    soon.unref();
  }

  return {
    tick,
    wake,
    start() {
      if (!deps.background || closed || timer !== null) return;
      timer = setInterval(look, deps.pollMs);
      timer.unref();
      wake();
    },
    async idle() {
      while (passing !== null) await passing.catch(() => 0);
    },
    async stop() {
      closed = true;
      if (timer !== null) clearInterval(timer);
      timer = null;
      while (passing !== null) await passing.catch(() => 0);
    },
  };
}
