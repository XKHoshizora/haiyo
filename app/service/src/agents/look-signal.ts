import type pg from "pg";
import { DEFAULT_ACQUIRE_TIMEOUT_MS, type Queryable } from "../db.ts";
import type { LookState } from "./look-store.ts";

/**
 * How the server hears of a change to an Agent's look made by ANOTHER process (task L6: the operator's `look:hide` and `look:release`
 * run from cli.ts, not in the service, so they cannot reach the realtime hub): the change's transaction says so on a Postgres channel
 * (`signalLookChanged`, delivered at its commit and never if it rolls back), and the service listens on one connection of its own
 * (`listenLookChanges`) and pushes as it does for the owner's own changes (`Hub.pushLookChanged`). The payload is the Agent's id and
 * the look's state and revision before the change (`<id>:<state>:<revision>`; review finding 2: a push tells each person only a change
 * of what they may see, so what they could see before is needed) — nothing else. A change of who may see the look that leaves the look
 * itself as it was (the Agent disabled or enabled: `signalLookAccess`, review LOOK-9) is `<id>:access`. A notification sent while the
 * service was not listening (its connection lost) is not delivered again: once it listens again, whoever was served a look while
 * connected is told the revision they may see now (`onRelisten`, review LOOK-10); everyone else learns it at their next sync.
 */
export const LOOK_CHANNEL = "agent_look_changed";

const PAYLOAD = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(?:(none|private|shown):([1-9][0-9]{0,9})|(access))$/i;

/** The look as it stood before a change: its state and revision. */
export interface LookBefore {
  state: LookState;
  revision: number;
}

/** In the transaction of the change: the service is told of Agent `agentId`'s look once it commits, and how it stood `before`. */
export async function signalLookChanged(q: Queryable, agentId: string, before: LookBefore): Promise<void> {
  await q.query("select pg_notify($1, $2)", [LOOK_CHANNEL, `${agentId}:${before.state}:${before.revision}`]);
}

/**
 * In the transaction of a change of who may see Agent `agentId`'s look that leaves the look itself as it was — the Agent disabled or
 * enabled by the operator, from the command line (review LOOK-9): once it commits, the service tells whoever was served the look the
 * revision they may see now (0: an open viewer closes).
 */
export async function signalLookAccess(q: Queryable, agentId: string): Promise<void> {
  await q.query("select pg_notify($1, $2)", [LOOK_CHANNEL, `${agentId}:access`]);
}

/** After a lost connection, the next attempt to listen again waits this long (a database that is down is not hammered). */
const RETRY_MS = 5_000;

export interface LookListener {
  /** Settles once the first attempt to listen has finished, whether it succeeded or not (a failure is retried). */
  ready: Promise<void>;
  close(): Promise<void>;
}

/** `p`, or a rejection once `ms` have passed without it. */
function inTime<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error("the database did not answer in time"), { code: "timeout" })), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Closes `c`'s socket at once (a peer that stopped answering never acknowledges a polite end). */
function destroy(c: pg.Client): void {
  (c as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
}

/**
 * Listens on `LOOK_CHANNEL` on a connection of its own (`connect` makes an unconnected client) and calls `onChange` with each Agent
 * id heard and how its look stood before, or `onAccess` with the id of each access signal. A lost or refused connection is tried again
 * after `retryMs`; once listening again after any time it was not (`onRelisten`), what was signalled meanwhile is made up for.
 * Each wait on the database — the connection and its LISTEN, and its end at `close` — lasts at most `deadlineMs` (the time any
 * connection to the database is given to answer, `DB_ACQUIRE_TIMEOUT_MS`; review LOOK-15): one that stops answering is closed at once
 * and, but at `close`, tried again. Logs carry error codes only. Never throws.
 */
export function listenLookChanges(o: {
  connect: () => pg.Client;
  onChange: (agentId: string, before: LookBefore) => Promise<void>;
  onAccess?: (agentId: string) => Promise<void>;
  onRelisten?: () => Promise<void>;
  log: { warn: (what: Record<string, unknown>, msg: string) => void };
  retryMs?: number;
  deadlineMs?: number;
}): LookListener {
  let current: pg.Client | null = null;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  /** A time it was not listening (a lost connection, a failed attempt) since the last LISTEN: signals may have been missed. */
  let missed = false;
  const deadline = o.deadlineMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
  const code = (err: unknown) => (err as { code?: string } | null)?.code ?? "unknown";
  const failed = (what: string) => (err: unknown) => o.log.warn({ code: code(err) }, `look changes: ${what} failed`);

  const again = (c: pg.Client, err: unknown): void => {
    if (current !== c) return;
    current = null;
    void c.end().catch(() => {});
    destroy(c);
    missed = true;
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
      const agentId = heard[1]!.toLowerCase();
      if (heard[4] !== undefined) {
        void o.onAccess?.(agentId).catch(failed("a push"));
        return;
      }
      const before: LookBefore = { state: heard[2]!.toLowerCase() as LookState, revision: Number(heard[3]) };
      void o.onChange(agentId, before).catch(failed("a push"));
    });
    c.on("error", (err) => again(c, err));
    c.on("end", () => again(c, null));
    try {
      await inTime(
        c.connect().then(() => c.query(`listen ${LOOK_CHANNEL}`)),
        deadline,
      );
    } catch (err) {
      again(c, err);
      return;
    }
    if (current !== c || !missed) return;
    missed = false;
    await o.onRelisten?.().catch(failed("making up for what was missed"));
  };

  return {
    ready: listen(),
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      const c = current;
      current = null;
      if (c) await inTime(c.end(), deadline).catch(() => destroy(c));
    },
  };
}
