import type { Queryable, Tx } from "../../db.ts";
import { currentMembership, lockConversation } from "../../conversations/store.ts";
import { canReply } from "../external/authority.ts";
import { overLaneLimit, RUN_COLUMNS, toWireRun, type Announced, type RunLimits, type RunRow } from "../runs.ts";
import { lockAgent } from "../store.ts";
import { countFrom, lockTimer, ownerClock, stopTimer, TIMER_COLUMNS, type Missed, type OwnerClock, type TimerRow } from "./store.ts";
import { localDate, momentAfter, ruleOf } from "./when.ts";
import { timedOf, type Timed } from "./words.ts";

/**
 * At the hour (design 2026-12-16, step 2 as built): one due timer, in one transaction under its conversation's row, its Agent's, then
 * its own (the lock order every writer of the Agent's runs there keeps; a tool call or a route locks only the timer's row). Looked at
 * again under those locks — still on, still due — so two processes, or two passes, make its run exactly once.
 *
 * What it comes to:
 * - `queued`: an ordinary reply of the owner's own lane (caller the owner, `triggered_by = 'timed'`), answering no call, covering the
 *   room's latest message, carrying the fact it was made from (`agent_runs.timed`); the timer moves to its next moment, counted from
 *   NOW and on a later local date, in the owner's zone — a service that was down fires once, late, never a burst — and a once is done.
 * - `recounted`: not due — the owner's zone is no longer the one its next moment was counted in, and counted again it is still ahead.
 * - `waits`: the Agent has a reply queued or running there, or its owner has started their replies of the minute: nothing changes; the
 *   next pass looks again (it goes after, as anything else waits its turn).
 * - `skipped`: the Agent is paused, or cannot reply (no model): nothing is said; the timer moves on and remembers why (the list says it).
 * - `stopped`: the Agent is deleted, no longer in the group, or the room is gone or closed: the timer stops for good.
 * - `gone`: it is no longer on or no longer due (another pass took it, its owner changed it): nothing.
 *
 * In the owner's own chat, when a repeating timer's last `UNREAD_STOP` answers all lie past the owner's read marker, the run made is told
 * to stop and say so (`Timed.stop`), and the timer pauses (`why` `unread`): one tap goes on. (A once does its one thing: it has no later
 * moment to go on at.)
 */
export type Fired =
  | { queued: Announced; timer: TimerRow }
  | { waits: true }
  | { recounted: TimerRow }
  | { skipped: Missed; timer: TimerRow }
  | { stopped: TimerRow }
  | { gone: true };

/** How many of a timer's answers in a row its owner left unread before it stops and says so. */
export const UNREAD_STOP = 3;

/**
 * The timers to look at `now`, oldest moment first (at most `limit`): those due, and those whose owner's zone is no longer the one their
 * next moment was counted in (a traveller's 8:00 is 8:00 where they are). Read without locks — `fireTimer` looks again under them.
 */
export async function dueTimers(q: Queryable, now: Date, limit: number): Promise<Array<{ id: string; conversationId: string; agentId: string }>> {
  const { rows } = await q.query<{ id: string; conversation_id: string; agent_id: string }>(
    `select t.id, t.conversation_id, t.agent_id from agent_timers t
      where t.state = 'on'
        and (t.next_at <= $1 or t.zone is distinct from (select to_jsonb(a) ->> 'time_zone' from accounts a where a.principal_id = t.owner_id))
      order by t.next_at, t.id limit $2`,
    [now, limit],
  );
  return rows.map((r) => ({ id: r.id, conversationId: r.conversation_id, agentId: r.agent_id }));
}

/**
 * Whether this timer's last `UNREAD_STOP` answers in the owner's own chat all lie past the owner's read marker there — counted from its
 * making, or its owner's latest 改 or 继续 (`unread_from`): each starts the count again.
 */
async function unreadInARow(t: Tx, timer: TimerRow): Promise<boolean> {
  const { rows } = await t.query<{ unread: number }>(
    `select count(*) filter (where last.seq > coalesce(ms.read_seq, 0))::int as unread, count(*)::int as n
       from (select m.seq from messages m join agent_runs r on r.id::text = m.client_txn and r.conversation_id = m.conversation_id
              where m.conversation_id = $1 and m.sender_id = $2 and m.kind = 'text' and r.triggered_by = 'timed' and r.timed ->> 'id' = $3
                and m.created_at > $6
              order by m.seq desc limit $4) last
       left join memberships ms on ms.conversation_id = $1 and ms.principal_id = $5 and ms.left_seq is null
      group by ms.read_seq`,
    [timer.conversation_id, timer.agent_id, timer.id, UNREAD_STOP, timer.owner_id, timer.unread_from],
  );
  return (rows[0]?.unread ?? 0) >= UNREAD_STOP;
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

/**
 * The timer moved on from moment `at` (on `clock`), which did not run, remembering why (a once is over: `done`, with why — its line says
 * 没做 and why, never 已做完). It fired nothing: its last firing stays what it was; that date is passed all the same.
 */
async function skip(t: Tx, timer: TimerRow, at: Date, clock: OwnerClock, why: Missed, now: Date): Promise<TimerRow> {
  const lastOn = localDate(at, clock.zone);
  const next = countFrom({ rule: timer.rule, last_on: lastOn }, clock, now);
  const { rows } = await t.query<TimerRow>(
    `update agent_timers t set missed = $2, next_at = $3, zone = $4, from_at = $5, last_on = $6::date,
            state = case when $3::timestamptz is null then 'done' else 'on' end, changed_at = now()
      where t.id = $1 returning ${TIMER_COLUMNS}`,
    [timer.id, why, next?.nextAt ?? null, clock.held, now, lastOn],
  );
  return rows[0]!;
}

/** One due timer (`id`, of `conversationId` and `agentId` as `dueTimers` read them), at `now`. */
export async function fireTimer(t: Tx, config: RunLimits, due: { id: string; conversationId: string; agentId: string }, now: Date): Promise<Fired> {
  const room = await lockConversation(t, due.conversationId);
  if (room === null) return { gone: true };
  const agent = await lockAgent(t, due.agentId, due.conversationId, config.external?.standingSql);
  const timer = await lockTimer(t, due.id);
  if (timer === null || timer.state !== "on" || timer.conversation_id !== due.conversationId || timer.agent_id !== due.agentId) return { gone: true };
  const clock = await ownerClock(t, timer.owner_id);
  // Counted in this zone already and not due: another pass took it, or its owner changed it.
  if (timer.zone === clock.held && timer.next_at !== null && timer.next_at.getTime() > now.getTime()) return { gone: true };
  const rule = ruleOf(timer.rule);
  if (rule === null) return { stopped: await stopTimer(t, timer.id, "gone") };
  // Its moment, counted again where the owner is now — from the rule, when it was set or last came, and the date it last came — never
  // from the instant kept: not due yet, that is kept instead (and whoever sees it is told).
  const at = momentAfter(rule, clock.zone, timer.from_at, timer.last_on);
  if (at === null) return { stopped: await stopTimer(t, timer.id, "gone") };
  if (at.getTime() > now.getTime()) {
    const { rows } = await t.query<TimerRow>(`update agent_timers t set next_at = $2, zone = $3, changed_at = now() where t.id = $1 returning ${TIMER_COLUMNS}`, [timer.id, at, clock.held]);
    return { recounted: rows[0]! };
  }
  // For good: the Agent deleted; the room closed; in a group, the Agent no longer a member there.
  if (agent.deleted) return { stopped: await stopTimer(t, timer.id, "deleted") };
  if (room.closedAt !== null) return { stopped: await stopTimer(t, timer.id, "gone") };
  const own = due.conversationId === agent.conversationId;
  if (!own && !(await currentMembership(t, due.conversationId, agent.id))) return { stopped: await stopTimer(t, timer.id, "left") };
  // This moment does not run, quietly: the Agent paused (a resume does not bring back what a pause missed, as for messages), or unable
  // to reply at all.
  if (agent.paused) return { skipped: "paused", timer: await skip(t, timer, at, clock, "paused", now) };
  if (!canReply(agent) || (agent.external !== undefined && agent.external !== null)) return { skipped: "no_model", timer: await skip(t, timer, at, clock, "no_model", now) };
  // Its turn: after a reply under way there, and within its owner's replies of the minute.
  const busy = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [agent.id, due.conversationId]);
  if (busy.rowCount !== 0) return { waits: true };
  if (await overLaneLimit(t, timer.owner_id, "own", config)) return { waits: true };
  const stop = own && rule.repeat !== "once" && (await unreadInARow(t, timer));
  const version = await versionAt(t, timer, at);
  const timed: Timed = {
    id: timer.id,
    n: timer.n,
    said: timer.said,
    saidSeqs: timer.said_seqs,
    what: timer.what,
    setAt: timer.created_at.toISOString(),
    at: at.toISOString(),
    firedAt: now.toISOString(),
    ...(stop ? { stop: true as const } : {}),
    ...(version !== undefined ? { version } : {}),
  };
  const { rows } = await t.query<RunRow>(
    `insert into agent_runs as r (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs, timed)
     values ('reply', $1, $2, $3, 'queued', $4, 'timed', $3, 'own', array[$3::uuid], '{}'::bigint[], $5::jsonb) returning ${RUN_COLUMNS}`,
    [due.conversationId, agent.id, timer.owner_id, room.seq, JSON.stringify(timed)],
  );
  const queued: Announced = { ownerId: timer.owner_id, conversationId: due.conversationId, run: toWireRun(rows[0]!) };
  // Next: after now, on a later local date than this moment's (a repeating timer never comes twice on one date); a once is over. (Its
  // answers unread, it pauses there: going on later that day does not bring that date back.)
  const lastOn = localDate(at, clock.zone);
  const next = countFrom({ rule: timer.rule, last_on: lastOn }, clock, now);
  const moved = await t.query<TimerRow>(
    `update agent_timers t set last_at = $2, last_on = $3::date, from_at = $2, missed = null, next_at = $4, zone = $5,
            state = case when $4::timestamptz is null then 'done' else 'on' end, changed_at = now()
      where t.id = $1 returning ${TIMER_COLUMNS}`,
    [timer.id, now, lastOn, next?.nextAt ?? null, clock.held],
  );
  return { queued, timer: stop ? await stopTimer(t, timer.id, "unread") : moved.rows[0]! };
}
