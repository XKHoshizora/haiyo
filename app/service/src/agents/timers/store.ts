import type { Queryable, Tx } from "../../db.ts";
import { nextAfter, ruleOf, ruleWords, type Rule } from "./when.ts";
import { timedOf, type Timed } from "./words.ts";

/**
 * Timers' rows (migration 152; design 2026-12-16, step 2 as built). Every write here is one statement on the timer's own row, after
 * whatever its caller locked: a tool call and a route lock nothing else first, the worker the conversation's row and the Agent's
 * (fire.ts) — so nothing here waits on them in the other order.
 */

export type TimerState = "on" | "paused" | "stopped" | "done";
export type StopWhy = "unread" | "owner" | "member" | "deleted" | "left" | "gone";
export type Missed = "paused" | "no_model" | "points";

export interface TimerRow {
  id: string;
  agent_id: string;
  owner_id: string;
  conversation_id: string;
  n: number;
  rule: unknown;
  what: string;
  said: string;
  said_seq: string | null;
  state: TimerState;
  why: StopWhy | null;
  next_at: Date | null;
  last_at: Date | null;
  missed: Missed | null;
  created_at: Date;
}

export const TIMER_COLUMNS = "t.id, t.agent_id, t.owner_id, t.conversation_id, t.n, t.rule, t.what, t.said, t.said_seq::text as said_seq, t.state, t.why, t.next_at, t.last_at, t.missed, t.created_at";

/**
 * How many of one Agent's timers may be on or paused at once: far from any use (the design's "far and silent" cap). The worker reads each
 * one; nobody needs more. Met, the tool says `full` to the model and nothing else changes.
 */
export const TIMERS_PER_AGENT = 100;

/** The longest owner's sentence kept (characters): what is put to the Agent again at the hour. */
export const SAID_MAX = 500;
/** The longest note of what to do (characters). */
export const WHAT_MAX = 40;

/** `s` cut to `max` characters (whole characters, never half of one). */
export const cut = (s: string, max: number): string => Array.from(s).slice(0, max).join("");

/**
 * A new timer of `agentId` in `conversationId`, on, at `nextAt`, numbered after the Agent's last. The same sentence asking for the same rule in the same place again (a retry of the reply
 * that set it, the model calling twice) is the timer already there: it is returned as it is. `full` at `TIMERS_PER_AGENT`.
 */
export async function createTimer(
  t: Tx,
  input: { agentId: string; ownerId: string; conversationId: string; rule: Rule; what: string; said: string; saidSeq: number | null; nextAt: Date },
): Promise<TimerRow | "full"> {
  // One at a time per Agent (two calls of one reply, or two of its replies in two rooms, may set one at once): a lock of the transaction's
  // own, on nothing anyone else locks — never a row a reply or the worker waits on.
  await t.query("select pg_advisory_xact_lock(hashtextextended('agent_timers:' || $1::text, 0))", [input.agentId]);
  const same = await t.query<TimerRow>(
    `select ${TIMER_COLUMNS} from agent_timers t
      where t.agent_id = $1 and t.conversation_id = $2 and t.said_seq is not distinct from $3::bigint and t.rule = $4::jsonb and t.state = 'on'`,
    [input.agentId, input.conversationId, input.saidSeq, JSON.stringify(input.rule)],
  );
  if (same.rows[0]) return same.rows[0];
  const count = await t.query<{ n: number }>("select count(*)::int as n from agent_timers where agent_id = $1 and state in ('on', 'paused')", [input.agentId]);
  if (count.rows[0]!.n >= TIMERS_PER_AGENT) return "full";
  const { rows } = await t.query<TimerRow>(
    `insert into agent_timers as t (agent_id, owner_id, conversation_id, n, rule, what, said, said_seq, next_at)
     values ($1, $2, $3, (select coalesce(max(n), 0) + 1 from agent_timers where agent_id = $1), $4::jsonb, $5, $6, $7, $8)
     returning ${TIMER_COLUMNS}`,
    [input.agentId, input.ownerId, input.conversationId, JSON.stringify(input.rule), cut(input.what, WHAT_MAX), cut(input.said, SAID_MAX), input.saidSeq, input.nextAt],
  );
  return rows[0]!;
}

/** One of `agentId`'s timers by its number, locked; in `conversationId` only, when given (a group sees its own alone). */
export async function timerByNumber(t: Tx, agentId: string, n: number, conversationId: string | null): Promise<TimerRow | null> {
  const { rows } = await t.query<TimerRow>(
    `select ${TIMER_COLUMNS} from agent_timers t
      where t.agent_id = $1 and t.n = $2 and ($3::uuid is null or t.conversation_id = $3) and t.state in ('on', 'paused')
      for update of t`,
    [agentId, n, conversationId],
  );
  return rows[0] ?? null;
}

/** A timer by its id, locked. */
export async function lockTimer(t: Tx, id: string): Promise<TimerRow | null> {
  const { rows } = await t.query<TimerRow>(`select ${TIMER_COLUMNS} from agent_timers t where t.id = $1 for update of t`, [id]);
  return rows[0] ?? null;
}

/** The timer's rule replaced (and its note, when given): on again at `nextAt`. */
export async function changeTimer(t: Tx, id: string, rule: Rule, nextAt: Date, what?: string): Promise<TimerRow> {
  const { rows } = await t.query<TimerRow>(
    `update agent_timers t set rule = $2::jsonb, what = coalesce($3, what), state = 'on', why = null, next_at = $4, missed = null, changed_at = now()
      where t.id = $1 returning ${TIMER_COLUMNS}`,
    [id, JSON.stringify(rule), what === undefined ? null : cut(what, WHAT_MAX), nextAt],
  );
  return rows[0]!;
}

/** The timer stopped for good (`why`), or paused while its answers go unread. */
export async function stopTimer(t: Tx, id: string, why: StopWhy): Promise<TimerRow> {
  const { rows } = await t.query<TimerRow>(
    `update agent_timers t set state = case when $2 = 'unread' then 'paused' else 'stopped' end, why = $2, next_at = null, changed_at = now()
      where t.id = $1 returning ${TIMER_COLUMNS}`,
    [id, why],
  );
  return rows[0]!;
}

/** A paused timer on again (继续), at `nextAt`. */
export async function resumeTimer(t: Tx, id: string, nextAt: Date): Promise<TimerRow> {
  const { rows } = await t.query<TimerRow>(
    `update agent_timers t set state = 'on', why = null, next_at = $2, missed = null, changed_at = now() where t.id = $1 returning ${TIMER_COLUMNS}`,
    [id, nextAt],
  );
  return rows[0]!;
}

/** Of a once that has passed nothing comes again; of a repeating rule the next moment after `now` in `zone`. */
export function nextOf(row: Pick<TimerRow, "rule">, zone: string, now: Date): Date | null {
  const rule = ruleOf(row.rule);
  return rule === null ? null : nextAfter(rule, zone, now);
}

/** The words of a stored rule (`ruleWords`); a rule this code cannot read says nothing. */
export const wordsOf = (row: Pick<TimerRow, "rule">, zone: string): string => {
  const rule = ruleOf(row.rule);
  return rule === null ? "" : ruleWords(rule, zone);
};

/** The people who may see a conversation's timers now: its current human members (an Agent's own conversation: its owner). */
export async function timerReaders(q: Queryable, conversationId: string): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `select ms.principal_id as id from memberships ms join principals p on p.id = ms.principal_id and p.kind = 'human'
      where ms.conversation_id = $1 and ms.left_seq is null`,
    [conversationId],
  );
  return rows.map((r) => r.id);
}

/** The fact a run a timer made carries (`agent_runs.timed`); null for any other run. */
export async function timedOfRun(q: Queryable, runId: string): Promise<Timed | null> {
  const { rows } = await q.query<{ timed: unknown }>("select timed from agent_runs where id = $1", [runId]);
  return timedOf(rows[0]?.timed ?? null);
}

/** A timer's reply ended for want of its owner's points (port-impl.ts `quietTimed`): its timer remembers why that moment did not run. */
export async function missedForPoints(t: Tx, runId: string): Promise<void> {
  await t.query("update agent_timers t set missed = 'points', changed_at = now() from agent_runs r where r.id = $1 and t.id = (r.timed ->> 'id')::uuid", [runId]);
}
