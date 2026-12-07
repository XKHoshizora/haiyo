import pg from "pg";
import type { Queryable } from "../db.ts";
import type { LookState } from "./look-store.ts";

/**
 * How the server hears of a change to an Agent's look made by ANOTHER process (task L6: the operator's `look:hide` and `look:release`
 * run from cli.ts, not in the service, so they cannot reach the realtime hub): the change's transaction says so on a Postgres channel
 * (`signalLookChanged`, delivered at its commit and never if it rolls back), and the service listens on one connection of its own
 * (`listenLookChanges`) and pushes as it does for the owner's own changes (`Hub.pushLookChanged`). The payload is the Agent's id and
 * the look's state and revision before the change (`<id>:<state>:<revision>`; review finding 2: a push tells each person only a change
 * of what they may see, so what they could see before is needed) — nothing else. A notification sent while the service was not
 * listening (stopped, or its connection lost) is not delivered again: a client learns the revision at its next sync, as for any push
 * it missed.
 */
export const LOOK_CHANNEL = "agent_look_changed";

const PAYLOAD = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(none|private|shown):([1-9][0-9]{0,9})$/i;

/** The look as it stood before a change: its state and revision. */
export interface LookBefore {
  state: LookState;
  revision: number;
}

/** In the transaction of the change: the service is told of Agent `agentId`'s look once it commits, and how it stood `before`. */
export async function signalLookChanged(q: Queryable, agentId: string, before: LookBefore): Promise<void> {
  await q.query("select pg_notify($1, $2)", [LOOK_CHANNEL, `${agentId}:${before.state}:${before.revision}`]);
}

/** After a lost connection, the next attempt to listen again waits this long (a database that is down is not hammered). */
const RETRY_MS = 5_000;

export interface LookListener {
  /** Settles once the first attempt to listen has finished, whether it succeeded or not (a failure is retried). */
  ready: Promise<void>;
  close(): Promise<void>;
}

/**
 * Listens on `LOOK_CHANNEL` on a connection of its own (`connect` makes an unconnected client) and calls `onChange` with each Agent
 * id heard and how its look stood before. A lost or refused connection is tried again after `RETRY_MS`. Logs carry error codes only.
 * Never throws.
 */
export function listenLookChanges(o: {
  connect: () => pg.Client;
  onChange: (agentId: string, before: LookBefore) => Promise<void>;
  log: { warn: (what: Record<string, unknown>, msg: string) => void };
  retryMs?: number;
}): LookListener {
  let current: pg.Client | null = null;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  const code = (err: unknown) => (err as { code?: string } | null)?.code ?? "unknown";

  const again = (c: pg.Client, err: unknown): void => {
    if (current !== c) return;
    current = null;
    void c.end().catch(() => {});
    if (closed) return;
    o.log.warn({ code: code(err) }, "look changes: the listening connection was lost; listening again shortly");
    timer = setTimeout(() => void listen(), o.retryMs ?? RETRY_MS);
    timer.unref();
  };

  const listen = async (): Promise<void> => {
    timer = null;
    if (closed) return;
    const c = o.connect();
    current = c;
    c.on("notification", (m) => {
      const heard = m.channel === LOOK_CHANNEL ? PAYLOAD.exec(m.payload ?? "") : null;
      if (!heard) return;
      const before: LookBefore = { state: heard[2]!.toLowerCase() as LookState, revision: Number(heard[3]) };
      void o.onChange(heard[1]!.toLowerCase(), before).catch((err: unknown) => o.log.warn({ code: code(err) }, "look changes: a push failed"));
    });
    c.on("error", (err) => again(c, err));
    c.on("end", () => again(c, null));
    try {
      await c.connect();
      await c.query(`listen ${LOOK_CHANNEL}`);
    } catch (err) {
      again(c, err);
    }
  };

  return {
    ready: listen(),
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      const c = current;
      current = null;
      await c?.end().catch(() => {});
    },
  };
}
