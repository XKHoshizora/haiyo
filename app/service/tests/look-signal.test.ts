import { EventEmitter } from "node:events";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { listenLookChanges, LOOK_CHANNEL } from "../src/agents/look-signal.ts";

/**
 * The look's listener (agents/look-signal.ts) on stand-in clients, no database: the waits on the database have a deadline (review
 * LOOK-15), listening again after any time it was not makes up for what was missed (LOOK-10), and an access signal is told apart (LOOK-9).
 */
const AGENT = "0f8fad5b-d9cb-469f-a165-70867728950e";

/** A stand-in for `pg.Client`: its LISTEN answers or never does; its end is acknowledged or never is (a peer that stopped answering). */
class Stand extends EventEmitter {
  destroyed = false;
  ended = false;
  private release: (() => void) | null = null;
  readonly connection = {
    stream: {
      destroy: () => {
        if (this.destroyed) return;
        this.destroyed = true;
        this.release?.();
        this.emit("end");
      },
    },
  };
  constructor(private readonly how: { listen: "answers" | "hangs" | "refused"; end: "answers" | "hangs" }) {
    super();
  }
  connect(): Promise<void> {
    return Promise.resolve();
  }
  query(): Promise<unknown> {
    if (this.how.listen === "answers") return Promise.resolve({});
    if (this.how.listen === "refused") return Promise.reject(Object.assign(new Error("refused"), { code: "57P01" }));
    return new Promise(() => {});
  }
  end(): Promise<void> {
    if (this.how.end === "answers" || this.destroyed) {
      this.ended = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.release = () => {
        this.ended = true;
        resolve();
      };
    });
  }
  /** A notification as pg delivers it. */
  hear(payload: string): void {
    this.emit("notification", { channel: LOOK_CHANNEL, payload });
  }
}

const quiet = { warn: () => {} };
const asClient = (s: Stand) => s as unknown as pg.Client;
/** Whether `p` settles within `ms`. */
const within = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), ms))]);
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe("deadlines (review LOOK-15)", () => {
  it("a LISTEN that is never answered: the start goes on within the deadline, that socket is closed and listening is tried again", async () => {
    const made: Stand[] = [];
    const listener = listenLookChanges({
      connect: () => {
        const s = new Stand({ listen: made.length === 0 ? "hangs" : "answers", end: "hangs" });
        made.push(s);
        return asClient(s);
      },
      onChange: async () => {},
      log: quiet,
      deadlineMs: 50,
      retryMs: 20,
    });
    expect(await within(listener.ready, 2000)).toBe(true);
    expect(made[0]!.destroyed).toBe(true);
    await until(() => made.length === 2);
    expect(made.length).toBe(2);
    await listener.close();
  });

  it("a close whose end is never acknowledged: done within the deadline, the socket closed", async () => {
    const s = new Stand({ listen: "answers", end: "hangs" });
    const listener = listenLookChanges({ connect: () => asClient(s), onChange: async () => {}, log: quiet, deadlineMs: 50 });
    await listener.ready;
    expect(await within(listener.close(), 2000)).toBe(true);
    expect([s.destroyed, s.ended]).toEqual([true, true]);
  });
});

describe("making up for what was missed (review LOOK-10)", () => {
  it("listening again after a lost connection calls onRelisten once; the first LISTEN does not; a first attempt refused does, once it listens", async () => {
    for (const first of ["answers", "refused"] as const) {
      const made: Stand[] = [];
      let relistened = 0;
      const listener = listenLookChanges({
        connect: () => {
          const s = new Stand({ listen: made.length === 0 ? first : "answers", end: "answers" });
          made.push(s);
          return asClient(s);
        },
        onChange: async () => {},
        onRelisten: async () => void relistened++,
        log: quiet,
        retryMs: 10,
      });
      await listener.ready;
      if (first === "answers") {
        expect(relistened).toBe(0);
        made[0]!.emit("error", Object.assign(new Error("terminated"), { code: "57P01" }));
      }
      await until(() => relistened > 0);
      expect([first, made.length, relistened]).toEqual([first, 2, 1]);
      await listener.close();
    }
  });
});

describe("the payloads", () => {
  it("a change says how the look stood; an access signal names the Agent alone (review LOOK-9); anything else is ignored", async () => {
    const s = new Stand({ listen: "answers", end: "answers" });
    const heard: unknown[] = [];
    const listener = listenLookChanges({
      connect: () => asClient(s),
      onChange: async (agentId, before) => void heard.push(["change", agentId, before]),
      onAccess: async (agentId) => void heard.push(["access", agentId]),
      log: quiet,
    });
    await listener.ready;
    s.hear(`${AGENT.toUpperCase()}:shown:3`);
    s.hear(`${AGENT}:access`);
    for (const junk of [`${AGENT}:access:1`, `${AGENT}:shown:0`, `${AGENT}:gone:1`, "x:access", ""]) s.hear(junk);
    await new Promise((r) => setTimeout(r, 10));
    expect(heard).toEqual([
      ["change", AGENT, { state: "shown", revision: 3 }],
      ["access", AGENT],
    ]);
    await listener.close();
  });
});
