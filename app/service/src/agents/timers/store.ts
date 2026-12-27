import { randomUUID } from "node:crypto";
import { ianaZone, UNKNOWN_ZONE } from "../../accounts/zone.ts";
import type { Queryable, Tx } from "../../db.ts";
import { keyed } from "../../words/lock.ts";
import { cut, SAID_MAX, stillStands, type SaidLine } from "../exchange.ts";
import { momentAfter, ruleOf, type Rule } from "./when.ts";
import { timedOf, type Timed } from "./words.ts";

/**
 * Timers' rows (migration 154; design 2026-12-16, step 2 as built). Every write here is one statement on the timer's own row, after
 * whatever its caller locked: a tool call and a route lock nothing else first, the worker the conversation's row and the Agent's
 * (fire.ts) — so nothing here waits on them in the other order.
 */

export type TimerState = "on" | "paused" | "stopped" | "done";
export type StopWhy = "unread" | "owner" | "member" | "deleted" | "left" | "gone";
export type Missed = "paused" | "no_model" | "points" | "failed";

export interface TimerRow {
  id: string;
  agent_id: string;
  owner_id: string;
  conversation_id: string;
  n: number;
  rule: unknown;
  what: string;
  /** The owner's lines it was made from, oldest first. */
  said: string;
  /** Where the newest of them stands: with the rule and `what`, what makes a timer the same one. */
  said_seq: string | null;
  /** Where each of them stands, in their order. Empty: not known. */
  said_seqs: number[];
  state: TimerState;
  why: StopWhy | null;
  next_at: Date | null;
  /** The owner's zone as their account held it when `next_at` was counted (null: none known): the worker counts again when it changes. */
  zone: string | null;
  /** When it was set, changed, went on again or last came: its next moment is after this. */
  from_at: Date;
  /** The local date its last moment came on (`YYYY-MM-DD`; fired or skipped): never again on that date. */
  last_on: string | null;
  last_at: Date | null;
  missed: Missed | null;
  created_at: Date;
  /** Its answers left unread are counted from here (its making, or its owner's latest 改 or 继续). */
  unread_from: Date;
  /** Stopped within the last ten minutes: 撤销 may still take that back (routes.ts). */
  just_stopped: boolean;
}

export const TIMER_COLUMNS =
  "t.id, t.agent_id, t.owner_id, t.conversation_id, t.n, t.rule, t.what, t.said, t.said_seq::text as said_seq, coalesce(t.said_seqs, array_remove(array[t.said_seq], null))::int[] as said_seqs, t.state, t.why, t.next_at, t.zone, t.from_at, t.last_on::text as last_on, t.last_at, t.missed, t.created_at, t.unread_from, (t.state = 'stopped' and t.changed_at > now() - interval '10 minutes') as just_stopped";

/**
 * The owner's clock as a timer counts by it: `zone`, the zone to count in (accounts/zone.ts: UTC when none is known), and `held`, what the
 * account holds (null: nothing) — kept with the count (`agent_timers.zone`), so that the worker knows when the owner's zone changed.
 */
export interface OwnerClock {
  zone: string;
  held: string | null;
}

/** `ownerId`'s clock (read as accounts/zone.ts `personZones` reads it: out of the row's JSON, never an error). */
export async function ownerClock(q: Queryable, ownerId: string): Promise<OwnerClock> {
  const { rows } = await q.query<{ held: string | null }>("select to_jsonb(a) ->> 'time_zone' as held from accounts a where a.principal_id = $1", [ownerId]);
  const held = rows[0]?.held ?? null;
  return { zone: ianaZone(held) ?? UNKNOWN_ZONE, held };
}

/** A timer's next moment as it is kept: the instant, the owner's zone it was counted in, and what it was counted from. */
export interface Count {
  nextAt: Date;
  clock: OwnerClock;
  from: Date;
}

/** The next moment of `row`'s rule from `from` on `clock` (when.ts `momentAfter`: never on the date it last came); null when none. */
export function countFrom(row: Pick<TimerRow, "rule" | "last_on">, clock: OwnerClock, from: Date): Count | null {
  const rule = ruleOf(row.rule);
  const nextAt = rule === null ? null : momentAfter(rule, clock.zone, from, row.last_on);
  return nextAt === null ? null : { nextAt, clock, from };
}

/**
 * How many of one Agent's timers may be on or paused at once: far from any use (the design's "far and silent" cap). The worker reads each
 * one; nobody needs more. Met, the tool says `full` to the model and nothing else changes.
 */
export const TIMERS_PER_AGENT = 100;

/** The longest that all of a timer's lines together are kept (the column's own check). */
const SAID_ALL_MAX = 2000;
/** The longest note of what to do (characters). */
export const WHAT_MAX = 40;

/**
 * SQL: timer `t` has the rule `p` (a jsonb parameter). One moment is told, and written back, to the minute: "in three minutes", kept to the
 * second, and the clock time the Agent was told for it are the same.
 */
const sameRule = (p: string): string =>
  `(t.rule = ${p}::jsonb or case when t.rule ->> 'repeat' = 'once' and ${p}::jsonb ->> 'repeat' = 'once'
      then date_trunc('minute', (t.rule ->> 'at')::timestamptz) = date_trunc('minute', (${p}::jsonb ->> 'at')::timestamptz) else false end)`;

/**
 * A timer of `agentId` in `conversationId`, on at `count`, numbered after the Agent's last, made from its owner's lines `from` (oldest
 * first: exchange.ts), every one of which it keeps. ONE running per newest line, rule and thing to do (the index
 * `agent_timers_one_per_ask`): the same again — the model calling twice, the reply that set it made again — is that timer, as it is (`same`).
 * A reply made again may word the thing otherwise, so another `what` is a second timer only when this reply has that one already (`mine`,
 * the timers it has set or found so far): two things asked for at one time are two, and trying again makes no third. (The index has no
 * words, which are locked: it holds a hash of them, made with a key, `what_mac`.) One that ended —
 * stopped, by its owner, a member, its Agent leaving — is never made to run again by it (`ended`): only the owner's new words set a new
 * one. One still running for the same thing at the same rule, set from an earlier line of the exchange this was read from (`read`: every
 * line of it), is that timer too: a 「谢谢」 after it is not a second one. `full` at `TIMERS_PER_AGENT`. `taken_back`: a line of `read` was
 * taken back, or the Agent taken out of the group, while the decision model was asked about it — nothing is set. Made at `count.from`: the
 * clock of whoever counted it (the wall clock, but in a test).
 */
export async function createTimer(
  t: Tx,
  input: { agentId: string; ownerId: string; conversationId: string; rule: Rule; what: string; from: readonly SaidLine[]; read: readonly number[]; mine: readonly string[]; count: Count },
): Promise<{ made: TimerRow } | { same: TimerRow } | { ended: TimerRow } | "full" | "taken_back"> {
  if (!(await stillStands(t, input.conversationId, input.read))) return "taken_back";
  const what = cut(input.what, WHAT_MAX);
  const newest = input.from.at(-1)!.seq;
  // One at a time per Agent (two calls of one reply, or two of its replies in two rooms, may set one at once): a lock of the transaction's
  // own, on nothing anyone else locks — never a row a reply or the worker waits on.
  await lockTimersOf(t, input.agentId);
  const asked = await t.query<TimerRow>(
    `select ${TIMER_COLUMNS} from agent_timers t
      where t.agent_id = $1 and t.conversation_id = $2 and ${sameRule("$4")} and (t.said_seq = $3::bigint or t.said_seq = any($5::bigint[]))
      order by (t.state in ('on', 'paused')) desc, t.n`,
    [input.agentId, input.conversationId, newest, JSON.stringify(input.rule), input.read],
  );
  // (What it does is locked where it lies: compared here, of the few at this rule.)
  const runs = (r: TimerRow): boolean => r.state === "on" || r.state === "paused";
  const was = asked.rows.find((r) => r.what === what && (Number(r.said_seq) === newest || runs(r))) ?? asked.rows.find((r) => Number(r.said_seq) === newest && !input.mine.includes(r.id));
  if (was !== undefined) return runs(was) ? { same: was } : { ended: was };
  // The stay the owner asked it in is the one it is in: leaving stops only the timers it finds, and an Agent added again since is in
  // another, which was told only what came after its `joined_seq`. (A leaving holds the conversation: before this, or after it.) One deleted
  // meanwhile sets nothing any more (`stopTimersOf`).
  const stay = await t.query(
    `select 1 from memberships m join agents a on a.principal_id = m.principal_id and a.deleted_at is null
      where m.conversation_id = $1 and m.principal_id = $2 and m.left_seq is null and m.joined_seq < $3`,
    [input.conversationId, input.agentId, newest],
  );
  if (stay.rowCount === 0) return "taken_back";
  const said = cut(input.from.map((l) => cut(l.text, SAID_MAX)).join("\n"), SAID_ALL_MAX);
  const made = await insertTimer(t, { ...input, id: randomUUID(), what, said, lines: input.from.map((l) => l.seq) });
  return made === null ? "full" : { made };
}

/** A new timer's row, numbered after the Agent's last, or null at `TIMERS_PER_AGENT` (under `lockTimersOf`). `lines`: where its owner's lines stand, the newest last; null: made from none. */
async function insertTimer(
  t: Tx,
  row: { id: string; agentId: string; ownerId: string; conversationId: string; rule: Rule; what: string; said: string; lines: number[] | null; count: Count },
): Promise<TimerRow | null> {
  const running = await t.query<{ n: number }>("select count(*)::int as n from agent_timers where agent_id = $1 and state in ('on', 'paused')", [row.agentId]);
  if (running.rows[0]!.n >= TIMERS_PER_AGENT) return null;
  const { rows } = await t.query<TimerRow>(
    `insert into agent_timers as t (id, agent_id, owner_id, conversation_id, n, rule, what, said, said_seq, said_seqs, next_at, zone, from_at, created_at, what_mac)
     values ($13, $1, $2, $3, (select coalesce(max(n), 0) + 1 from agent_timers where agent_id = $1), $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $11, $12)
     returning ${TIMER_COLUMNS}`,
    [
      row.agentId,
      row.ownerId,
      row.conversationId,
      JSON.stringify(row.rule),
      row.what,
      row.said,
      row.lines?.at(-1) ?? null,
      row.lines,
      row.count.nextAt,
      row.count.clock.held,
      row.count.from,
      keyed(row.agentId, row.what),
      row.id,
    ],
  );
  return rows[0]!;
}

/** Why a timer written on the page is none: its moment has passed, the Agent has as many as it may, is deleted, or is one that has no timers. */
export type NotWritten = "past" | "full" | "deleted" | "not_offered";

/**
 * A timer `ownerId` writes on the page 「定时任务」 (routes.ts), of their Agent `agentId` and in their own chat with it. It is made from no
 * message: `what` is their own words, whole, and what they are taken to have said (`said`); no line of the chat carries them
 * (`said_seq` null), so nothing taken back there ends it. `id` is the page's, chosen as the form was sent: the same request again (its answer
 * was lost) is the same timer, as it is by now — whatever was done with it since is not undone by it. Null: no such Agent of theirs, or the
 * id is another timer's.
 */
export async function writeTimer(t: Tx, input: { id: string; agentId: string; ownerId: string; rule: Rule; what: string; clock: OwnerClock; now: Date }): Promise<TimerRow | NotWritten | null> {
  await lockTimersOf(t, input.agentId);
  const was = await lockTimer(t, input.id);
  if (was !== null) return was.owner_id === input.ownerId && was.agent_id === input.agentId ? was : null;
  const { rows } = await t.query<{ deleted: boolean; producer: string; conversation_id: string }>(
    `select a.deleted_at is not null as deleted, a.producer, ac.conversation_id
       from agents a join principals p on p.id = a.principal_id join agent_conversations ac on ac.agent_id = a.principal_id
      where a.principal_id = $1 and p.owner_id = $2`,
    [input.agentId, input.ownerId],
  );
  const agent = rows[0];
  if (agent === undefined) return null;
  if (agent.deleted) return "deleted";
  if (agent.producer !== "site") return "not_offered";
  const count = countFrom({ rule: input.rule, last_on: null }, input.clock, input.now);
  if (count === null) return "past";
  return (await insertTimer(t, { ...input, conversationId: agent.conversation_id, said: input.what, lines: null, count })) ?? "full";
}

/** Timers of one talk asked about at most: the newest. */
const OF_TALK_MAX = 3;

/**
 * The timers of `agentId` in `conversationId` that an earlier reply (none of `mine`) set from one of the lines `read`, still running, at
 * another rule than `rule`, the newest first: those one proposed from the same talk may be meant to replace.
 */
export async function runningOfTalk(q: Queryable, on: { agentId: string; conversationId: string; read: readonly number[]; mine: readonly string[]; rule: Rule }): Promise<TimerRow[]> {
  const { rows } = await q.query<TimerRow>(
    `select ${TIMER_COLUMNS} from agent_timers t
      where t.agent_id = $1 and t.conversation_id = $2 and t.state in ('on', 'paused') and not ${sameRule("$5")}
        and (t.said_seq = any($3::bigint[]) or t.said_seqs && $3::bigint[]) and not t.id = any($4::uuid[])
      order by t.n desc limit ${OF_TALK_MAX}`,
    [on.agentId, on.conversationId, on.read, on.mine, JSON.stringify(on.rule)],
  );
  return rows;
}

/** The timers of `agentId` that will come, `limit` at most (a paused one does not come); of `conversationId` alone, when given. */
export async function comingTimers(q: Queryable, agentId: string, conversationId: string | null, limit: number): Promise<TimerRow[]> {
  const { rows } = await q.query<TimerRow>(
    `select ${TIMER_COLUMNS} from agent_timers t
      where t.agent_id = $1 and t.state = 'on' and ($2::uuid is null or t.conversation_id = $2) order by t.n desc limit $3`,
    [agentId, conversationId, limit],
  );
  return rows;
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

/** A timer's WHEN replaced (`$2`–`$5`): on again, its unread answers counted anew from here, as by 继续: its owner has just seen to it. */
const MOVED = `rule = $2::jsonb, state = 'on', why = null, next_at = $3, zone = $4, from_at = $5, missed = null, changed_at = now(), unread_from = now()`;

/**
 * The timer's WHEN replaced: on again at `count`. What it does — the owner's sentence and the note made of it — stays, but for `what`: the
 * words its owner wrote in its place on the page (routes.ts), which are then what they said, too. (In the chat a new thing to do is a new
 * timer, set from the owner's new words.) The lines it was set from stay its own: who could read them reads the note, and one of them
 * taken back ends it. The same rule as another running timer for the same thing from the same message would be that one twice: nothing
 * changes, and that one is named (`same`).
 */
export async function changeTimer(t: Tx, row: TimerRow, rule: Rule, count: Count, what: string = row.what): Promise<TimerRow | { same: TimerRow }> {
  if (row.said_seq !== null) {
    const twins = await t.query<TimerRow>(
      `select ${TIMER_COLUMNS} from agent_timers t
        where t.agent_id = $1 and t.conversation_id = $2 and t.said_seq = $3::bigint and t.rule = $4::jsonb and t.state in ('on', 'paused') and t.id <> $5`,
      [row.agent_id, row.conversation_id, row.said_seq, JSON.stringify(rule), row.id],
    );
    const twin = twins.rows.find((r) => r.what === what);
    if (twin) return { same: twin };
  }
  const when = [row.id, JSON.stringify(rule), count.nextAt, count.clock.held, count.from];
  const { rows } =
    what === row.what
      ? await t.query<TimerRow>(`update agent_timers t set ${MOVED} where t.id = $1 returning ${TIMER_COLUMNS}`, when)
      : await t.query<TimerRow>(`update agent_timers t set ${MOVED}, what = $6, said = $7, what_mac = $8 where t.id = $1 returning ${TIMER_COLUMNS}`, [...when, what, what, keyed(row.agent_id, what)]);
  return rows[0]!;
}

/**
 * A running timer with what its owner changed of it, the words, the rule or both (routes.ts). At the rule it is on at already its next
 * moment stays the one it has, though that be due by now and its reply yet to begin: new words are no other time.
 */
export async function rewriteTimer(t: Tx, row: TimerRow, to: { rule: Rule; what: string }, clock: OwnerClock, now: Date): Promise<TimerRow | { same: TimerRow } | "past"> {
  const stays = row.state === "on" && JSON.stringify(ruleOf(row.rule)) === JSON.stringify(to.rule);
  if (stays && to.what === row.what) return row;
  const count = stays ? { nextAt: row.next_at!, clock: { ...clock, held: row.zone }, from: row.from_at } : countFrom({ rule: to.rule, last_on: row.last_on }, clock, now);
  return count === null ? "past" : changeTimer(t, row, to.rule, count, to.what);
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

/** One at a time over all of an Agent's timers: a new one set, all of them stopped. */
const lockTimersOf = (t: Tx, agentId: string) => t.query("select pg_advisory_xact_lock(hashtextextended('agent_timers:' || $1::text, 0))", [agentId]);

/**
 * All of `agentId`'s timers stopped for good with the Agent itself (agents/store.ts `setAgentState`), there and then: none is left that looks as if
 * it would come. One stopped a moment before is stopped by this too: its 撤销 would start what no Agent is there to do.
 */
export async function stopTimersOf(t: Tx, agentId: string): Promise<void> {
  await lockTimersOf(t, agentId);
  await t.query("update agent_timers set state = 'stopped', why = 'deleted', next_at = null, changed_at = now() where agent_id = $1 and state <> 'done'", [agentId]);
}

/** What a timer set from a message that is gone says it was about: the Agent's note of it was made from that message's words. */
export const TIMER_OF_RECALLED = "已撤回的事";
export const TIMER_OF_REMOVED = "已被管理员移除的事";

/**
 * The message at `seq` of `conversationId` is gone (messages/removed.ts: recalled by its sender, or removed by an operator), and with it what
 * was set from it, as between two people: 「周五提醒我…」 taken back is no reminder, whichever of its lines goes. Its timers stop (one that
 * ended stays ended), and neither they nor the runs they made keep the lines or the Agent's note of them: `note` stands in its place, so
 * the line under the answer says 已停掉. (A run that has yet to begin finds no fact to answer and ends quietly: port-impl.ts.) True when
 * there was one.
 */
export async function forgetTimersOf(t: Tx, conversationId: string, seq: number, note: string): Promise<boolean> {
  const { rows } = await t.query<{ id: string }>(
    `update agent_timers t set said = '', what = $3, what_mac = null, next_at = null, changed_at = now(),
            state = case when t.state in ('on', 'paused') then 'stopped' else t.state end, why = case when t.state in ('on', 'paused') then 'owner' else t.why end
      where t.conversation_id = $1 and (t.said_seq = $2 or $2 = any(t.said_seqs)) returning t.id::text as id`,
    [conversationId, seq, note],
  );
  if (rows.length === 0) return false;
  await t.query("update agent_runs set timed = timed - 'said' - 'what' where conversation_id = $1 and triggered_by = 'timed' and timed ->> 'id' = any($2::text[])", [
    conversationId,
    rows.map((r) => r.id),
  ]);
  return true;
}

/** A paused timer on again (继续), at `count`: its unread answers are counted again from this moment. */
export async function resumeTimer(t: Tx, id: string, count: Count): Promise<TimerRow> {
  const { rows } = await t.query<TimerRow>(
    `update agent_timers t set state = 'on', why = null, next_at = $2, zone = $3, from_at = $4, missed = null, unread_from = now(), changed_at = now()
      where t.id = $1 returning ${TIMER_COLUMNS}`,
    [id, count.nextAt, count.clock.held, count.from],
  );
  return rows[0]!;
}

/** The people who may see a conversation's timers now: its current human members (an Agent's own conversation: its owner). */
export async function timerReaders(q: Queryable, conversationId: string): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `select ms.principal_id as id from memberships ms join principals p on p.id = ms.principal_id and p.kind = 'human'
      where ms.conversation_id = $1 and ms.left_seq is null`,
    [conversationId],
  );
  return rows.map((r) => r.id);
}

/** `Timed.version` of `timer`'s words at the moment `at`: that of its last run when they are the same words still, else this moment. */
async function versionAt(t: Tx, timer: TimerRow, at: Date): Promise<string | undefined> {
  const { rows } = await t.query<{ timed: unknown }>(
    `select r.timed from agent_runs r where r.agent_id = $1 and r.conversation_id = $2 and r.triggered_by = 'timed' and r.timed ->> 'id' = $3
      order by r.created_at desc limit 1`,
    [timer.agent_id, timer.conversation_id, timer.id],
  );
  const last = timedOf(rows[0]?.timed);
  return last === null || last.what === timer.what ? last?.version : at.toISOString();
}

/** What a run made from `timer`'s moment `at` carries (`agent_runs.timed`), queued at `now`. `stop`: it is to say that the timer stops. */
export async function timedAt(t: Tx, timer: TimerRow, at: Date, now: Date, stop = false): Promise<Timed> {
  const version = await versionAt(t, timer, at);
  return {
    id: timer.id,
    n: timer.n,
    said: timer.said,
    saidSeqs: timer.said_seqs,
    what: timer.what,
    setAt: timer.created_at.toISOString(),
    at: at.toISOString(),
    firedAt: now.toISOString(),
    ...(stop ? { stop: true as const } : {}),
    rule: timer.rule,
    ...(version !== undefined ? { version } : {}),
  };
}

/**
 * Whether the moment `timed` came of has its answer in `conversationId`: some attempt at it posted its reply. A moment is answered once: its
 * owner's 重试 finds nothing to retry (runs.ts `retryRun`), and an attempt that waited ends quietly (`timedToAnswer`).
 */
export async function momentPosted(q: Queryable, agentId: string, conversationId: string, timed: { id?: unknown; at?: unknown }): Promise<boolean> {
  const { rowCount } = await q.query(
    `select 1 from agent_runs x join messages m on m.conversation_id = x.conversation_id and m.sender_id = x.agent_id and m.client_txn = x.id::text
      where x.agent_id = $1 and x.conversation_id = $2 and x.triggered_by = 'timed' and x.timed ->> 'id' = $3 and x.timed ->> 'at' = $4 limit 1`,
    [agentId, conversationId, String(timed.id), String(timed.at)],
  );
  return rowCount !== 0;
}

/** Whether `timed` was made from what `timer` says now: the same thing to do, at the same times. */
export const saysStill = (timer: Pick<TimerRow, "what" | "rule">, timed: Timed): boolean =>
  timer.what === timed.what && (timed.rule === undefined || JSON.stringify(ruleOf(timer.rule)) === JSON.stringify(ruleOf(timed.rule)));

/**
 * What a run a timer made has to answer: the fact it was made from (`agent_runs.timed`) — or null when nothing of it is left to do, and it
 * ends quietly. Asked as it begins and again as its reply is about to be posted (conversation.ts `postAsAgent`), under the locks of each:
 * it may have waited (behind a reply, or as the retry of a failed one), a reply takes a while to write, and meanwhile: its message was
 * recalled or removed, and the fact with it; another attempt posted its moment's reply; its timer was stopped; it was to say that the timer
 * stops, unread, and its owner has pressed 继续: that would no longer be so; or its owner changed what it does, or when: then this moment is
 * taken back (`takeBack`) and comes by what stands now. Its owner's own 重试 of a timer stopped or changed since is asked for now, and answered.
 */
export async function timedToAnswer(t: Tx, run: { id: string; agentId: string; conversationId: string }): Promise<Timed | null> {
  const { rows } = await t.query<{ timed: unknown; owner_retry: boolean }>("select r.timed, r.owner_retry from agent_runs r where r.id = $1", [run.id]);
  const row = rows[0];
  const timed = timedOf(row?.timed ?? null);
  if (row === undefined || timed === null) return null;
  // (Held to the commit: what a person does with it comes wholly before this, or after it.)
  const timer = await lockTimer(t, timed.id);
  if (((timer === null || timer.state === "stopped") && !row.owner_retry) || (timed.stop === true && timer?.state === "on")) return null;
  if (await momentPosted(t, run.agentId, run.conversationId, timed)) return null;
  if (timer === null || row.owner_retry || saysStill(timer, timed)) return timed;
  await takeBack(t, timer, timed);
  return null;
}

/**
 * The moment of `timer` that `timed` came of, as if it had not come: nothing was said of it, and the timer was changed since. Its next one is
 * counted by what stands now, from just before that moment: other words come at once, another time when it is that time. Only the last moment
 * that came, and only where the timer has moved on from it (fire.ts `moveOn`: in a group of Agents it does so when its moment is over).
 */
async function takeBack(t: Tx, timer: TimerRow, timed: Timed): Promise<void> {
  if (timer.state !== "on" || timer.last_at?.getTime() !== Date.parse(timed.firedAt)) return;
  const next = countFrom({ rule: timer.rule, last_on: null }, await ownerClock(t, timer.owner_id), new Date(Date.parse(timed.at) - 1));
  if (next === null) return;
  await t.query("update agent_timers set next_at = $2, zone = $3, from_at = $4, last_on = null, last_at = null, changed_at = now() where id = $1", [timer.id, next.nextAt, next.clock.held, next.from]);
}

/**
 * A timer's reply ended (port/settlement.ts `recordIn`; lost with its process, port/recovery.ts `recoverRun`). Without its answer — for want of its owner's points (`points`, ended quietly) or failed
 * (`failed`) — its timer remembers why that moment did not come to anything; its owner's page says so — but not while it is being
 * tried again (routes.ts `toView`). It is written at each failure, not at the last alone: a retry may end with nothing written here (its
 * Agent paused meanwhile), and the moment did not come all the same. With its answer posted (`posted`) that is forgotten again — unless a later moment of the timer has made a reply since, whose outcome it is.
 */
export async function timedRunEnded(t: Tx, runId: string, outcome: "posted" | "points" | "failed"): Promise<void> {
  if (outcome !== "posted") {
    await t.query("update agent_timers t set missed = $2, changed_at = now() from agent_runs r where r.id = $1 and t.id = (r.timed ->> 'id')::uuid", [runId, outcome]);
    return;
  }
  await t.query(
    `update agent_timers t set missed = null, changed_at = now() from agent_runs r
      where r.id = $1 and t.id = (r.timed ->> 'id')::uuid and t.missed in ('points', 'failed')
        and not exists (select 1 from agent_runs x where x.agent_id = r.agent_id and x.conversation_id = r.conversation_id and x.triggered_by = 'timed'
                          and x.timed ->> 'id' = r.timed ->> 'id' and (x.timed ->> 'at')::timestamptz > (r.timed ->> 'at')::timestamptz)`,
    [runId],
  );
}
