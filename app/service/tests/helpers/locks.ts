import { expect, vi } from "vitest";
import type { Db, Tx } from "../../src/db.ts";

/**
 * Two-connection lock-order tests: another connection holds a row as a send (or any other path) would, while the path under test
 * runs into it; then, released, it asks for what that path holds. With the path taking its locks in the service's order nothing
 * waits in a circle and both commit; out of order, Postgres finds the cycle and aborts one of them (40P01).
 */

type Statement = readonly [sql: string, params: readonly unknown[]];

/**
 * In a transaction of its own: runs `first` (it takes a lock), says so (`locked`), waits for `release`, then runs `then` (it asks for
 * another) and commits (`done`; rejected when it was the one a deadlock aborted).
 */
export function holdThen(db: Db, first: Statement, then: Statement): { locked: Promise<void>; release: () => void; done: Promise<void> } {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => (locked = r));
  const done = db.tx(async (t) => {
    await t.query(first[0], [...first[1]]);
    locked();
    await held;
    await t.query(then[0], [...then[1]]);
  });
  return { locked: isLocked, release, done };
}

/** A send in group `g` holds the group's row (`for update`) and then, as a mention does, asks for the Agent's row. */
export const holdGroupThenAgent = (db: Db, g: string, agentId: string) =>
  holdThen(db, ["select 1 from conversations where id = $1 for update", [g]], ["select 1 from agents where principal_id = $1 for update", [agentId]]);

/**
 * A person's mention in a group (runs.ts `triggerInGroup`) holds the called Agent's row (`lockAgent`) and then, as `reachAgents` does,
 * asks for its owner's account (`lockAccounts`): the order agents → accounts. `pid` resolves to its backend (`waitersBehind`) once it
 * holds the row. Any path holding that account first must never ask for that Agent's row before it commits (external Agents' 留言 notices,
 * S4R fix round 2 T4: stored after commit).
 */
export function holdAgentThenAccount(db: Db, agentId: string, ownerId: string): { pid: Promise<number>; release: () => void; done: Promise<void> } {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let locked!: (pid: number) => void;
  const pid = new Promise<number>((r) => (locked = r));
  const done = db.tx(async (t) => {
    const mine = await backendPid(t);
    await t.query("select 1 from agents where principal_id = $1 for update", [agentId]);
    locked(mine);
    await held;
    await t.query("select 1 from accounts where principal_id = $1 for update", [ownerId]);
  });
  return { pid, release, done };
}

/**
 * `holdThen` through the service's own lock functions: a transaction that runs `first`, holds what it took until `release`, then runs `then`
 * and commits. `pid` resolves to its backend (`waitersBehind`) once `first` is through, and rejects when `first` fails.
 */
export function holdLocks(db: Db, first: (t: Tx) => Promise<unknown>, then: (t: Tx) => Promise<unknown> = async () => {}): { pid: Promise<number>; release: () => void; done: Promise<void> } {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let locked!: (pid: number) => void;
  let failed!: (err: unknown) => void;
  const pid = new Promise<number>((ok, no) => {
    locked = ok;
    failed = no;
  });
  const done = db.tx(async (t) => {
    const mine = await backendPid(t);
    await first(t);
    locked(mine);
    await held;
    await then(t);
  });
  done.catch(failed);
  return { pid, release, done };
}

/**
 * At least `n` statements of this database are waiting for a lock, each one whose text matches one of `like` (`ilike` patterns): the
 * statement under test, not some other waiter (a reviewer's or a sweep's).
 */
export const someoneWaits = (db: Db, like: readonly string[], n = 1) =>
  vi.waitFor(
    async () => {
      const { rows } = await db.query<{ n: number }>(
        "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike any($1::text[])",
        [like],
      );
      expect(rows[0]!.n).toBeGreaterThanOrEqual(n);
    },
    { timeout: 5000 },
  );

/** The backend (`pg_backend_pid`) of connection `c`: the holder a barrier waits behind. */
export const backendPid = async (c: { query: (sql: string) => Promise<{ rows: Array<{ pid: number }> }> }): Promise<number> =>
  (await c.query("select pg_backend_pid() as pid")).rows[0]!.pid;

/**
 * Waits (10 s at most) until `n` backends of this database wait behind the holder `holderPid`: blocked by it, or by a backend that is
 * (Postgres queues a row's second waiter behind its first): whether they did. Only what waits for THAT transaction counts — never a
 * waiter of some other lock in the database (a sweep's, another test's). `over`, asked before each look, ends the wait early: what might have
 * waited is through without it.
 */
export async function waitersBehind(db: Db, holderPid: number, n = 1, over: () => boolean = () => false): Promise<boolean> {
  for (let i = 0; i < 400 && !over(); i++) {
    const { rows } = await db.query<{ n: number }>(
      `with recursive behind (pid) as (
         select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))
         union
         select a.pid from pg_stat_activity a join behind b on b.pid = any(pg_blocking_pids(a.pid))
       )
       select count(*)::int as n from behind`,
      [holderPid],
    );
    if (rows[0]!.n >= n) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}
