import { personZone } from "../../accounts/zone.ts";
import type { Queryable, Tx } from "../../db.ts";
import { currentMembership, lockConversation } from "../../conversations/store.ts";
import { canReply } from "../external/authority.ts";
import { overLaneLimit, RUN_COLUMNS, toWireRun, type Announced, type RunLimits, type RunRow } from "../runs.ts";
import { lockAgent } from "../store.ts";
import { lockTimer, nextOf, stopTimer, TIMER_COLUMNS, type Missed, type TimerRow } from "./store.ts";
import type { Timed } from "./words.ts";

/**
 * At the hour (design 2026-12-16, step 2 as built): one due timer, in one transaction under its conversation's row, its Agent's, then
 * its own (the lock order every writer of the Agent's runs there keeps; a tool call or a route locks only the timer's row). Looked at
 * again under those locks — still on, still due — so two processes, or two passes, make its run exactly once.
 *
 * What it comes to:
 * - `queued`: an ordinary reply of the owner's own lane (caller the owner, `triggered_by = 'timed'`), answering no call, covering the
 *   room's latest message, carrying the fact it was made from (`agent_runs.timed`); the timer moves to its next moment, counted from
 *   NOW in the owner's zone — a service that was down fires once, late, never a burst — and a once is done.
 * - `waits`: the Agent has a reply queued or running there, or its owner has started their replies of the minute: nothing changes; the
 *   next pass looks again (it goes after, as anything else waits its turn).
 * - `skipped`: the Agent is paused, or cannot reply (no model): nothing is said; the timer moves on and remembers why (the list says it).
 * - `stopped`: the Agent is deleted, no longer in the group, or the room is gone or closed: the timer stops for good.
 * - `gone`: it is no longer on or no longer due (another pass took it, its owner changed it): nothing.
 *
 * In the owner's own chat, when this timer's last `UNREAD_STOP` answers all lie past the owner's read marker, the run made is told to
 * stop and say so (`Timed.stop`), and the timer pauses (`why` `unread`): one tap goes on.
 */
export type Fired =
  | { queued: Announced; timer: TimerRow }
  | { waits: true }
  | { skipped: Missed; timer: TimerRow }
  | { stopped: TimerRow }
  | { gone: true };

/** How many of a timer's answers in a row its owner left unread before it stops and says so. */
export const UNREAD_STOP = 3;

/** The timers that are due at `now`, oldest moment first (at most `limit`); read without locks — `fireTimer` looks again under them. */
export async function dueTimers(q: Queryable, now: Date, limit: number): Promise<Array<{ id: string; conversationId: string; agentId: string }>> {
  const { rows } = await q.query<{ id: string; conversation_id: string; agent_id: string }>(
    "select id, conversation_id, agent_id from agent_timers where state = 'on' and next_at <= $1 order by next_at, id limit $2",
    [now, limit],
  );
  return rows.map((r) => ({ id: r.id, conversationId: r.conversation_id, agentId: r.agent_id }));
}

/** Whether this timer's last `UNREAD_STOP` answers in the owner's own chat all lie past the owner's read marker there. */
async function unreadInARow(t: Tx, timer: TimerRow): Promise<boolean> {
  const { rows } = await t.query<{ unread: number }>(
    `select count(*) filter (where last.seq > coalesce(ms.read_seq, 0))::int as unread, count(*)::int as n
       from (select m.seq from messages m join agent_runs r on r.id::text = m.client_txn and r.conversation_id = m.conversation_id
              where m.conversation_id = $1 and m.sender_id = $2 and m.kind = 'text' and r.triggered_by = 'timed' and r.timed ->> 'id' = $3
              order by m.seq desc limit $4) last
       left join memberships ms on ms.conversation_id = $1 and ms.principal_id = $5 and ms.left_seq is null
      group by ms.read_seq`,
    [timer.conversation_id, timer.agent_id, timer.id, UNREAD_STOP, timer.owner_id],
  );
  return (rows[0]?.unread ?? 0) >= UNREAD_STOP;
}

/** The timer moved on from a moment that did not run, remembering why. */
async function skip(t: Tx, timer: TimerRow, why: Missed, now: Date): Promise<TimerRow> {
  const next = nextOf(timer, await personZone(t, timer.owner_id), now);
  const { rows } = await t.query<TimerRow>(
    `update agent_timers t set missed = $2, last_at = $3, next_at = $4, state = case when $4::timestamptz is null then 'done' else 'on' end, changed_at = now()
      where t.id = $1 returning ${TIMER_COLUMNS}`,
    [timer.id, why, now, next],
  );
  return rows[0]!;
}

/** One due timer (`id`, of `conversationId` and `agentId` as `dueTimers` read them), at `now`. */
export async function fireTimer(t: Tx, config: RunLimits, due: { id: string; conversationId: string; agentId: string }, now: Date): Promise<Fired> {
  const room = await lockConversation(t, due.conversationId);
  if (room === null) return { gone: true };
  const agent = await lockAgent(t, due.agentId, due.conversationId, config.external?.standingSql);
  const timer = await lockTimer(t, due.id);
  if (timer === null || timer.state !== "on" || timer.next_at === null || timer.next_at.getTime() > now.getTime()) return { gone: true };
  if (timer.conversation_id !== due.conversationId || timer.agent_id !== due.agentId) return { gone: true };
  // For good: the Agent deleted; the room closed; in a group, the Agent no longer a member there.
  if (agent.deleted) return { stopped: await stopTimer(t, timer.id, "deleted") };
  if (room.closedAt !== null) return { stopped: await stopTimer(t, timer.id, "gone") };
  const own = due.conversationId === agent.conversationId;
  if (!own && !(await currentMembership(t, due.conversationId, agent.id))) return { stopped: await stopTimer(t, timer.id, "left") };
  // This moment does not run, quietly: the Agent paused (a resume does not bring back what a pause missed, as for messages), or unable
  // to reply at all.
  if (agent.paused) return { skipped: "paused", timer: await skip(t, timer, "paused", now) };
  if (!canReply(agent) || (agent.external !== undefined && agent.external !== null)) return { skipped: "no_model", timer: await skip(t, timer, "no_model", now) };
  // Its turn: after a reply under way there, and within its owner's replies of the minute.
  const busy = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [agent.id, due.conversationId]);
  if (busy.rowCount !== 0) return { waits: true };
  if (await overLaneLimit(t, timer.owner_id, "own", config)) return { waits: true };
  const stop = own && (await unreadInARow(t, timer));
  const timed: Timed = {
    id: timer.id,
    n: timer.n,
    said: timer.said,
    what: timer.what,
    setAt: timer.created_at.toISOString(),
    at: timer.next_at.toISOString(),
    firedAt: now.toISOString(),
    ...(stop ? { stop: true as const } : {}),
  };
  const { rows } = await t.query<RunRow>(
    `insert into agent_runs as r (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs, timed)
     values ('reply', $1, $2, $3, 'queued', $4, 'timed', $3, 'own', array[$3::uuid], '{}'::bigint[], $5::jsonb) returning ${RUN_COLUMNS}`,
    [due.conversationId, agent.id, timer.owner_id, room.seq, JSON.stringify(timed)],
  );
  const queued: Announced = { ownerId: timer.owner_id, conversationId: due.conversationId, run: toWireRun(rows[0]!) };
  if (stop) return { queued, timer: await stopTimer(t, timer.id, "unread") };
  const next = nextOf(timer, await personZone(t, timer.owner_id), now);
  const moved = await t.query<TimerRow>(
    `update agent_timers t set last_at = $2, missed = null, next_at = $3, state = case when $3::timestamptz is null then 'done' else 'on' end, changed_at = now()
      where t.id = $1 returning ${TIMER_COLUMNS}`,
    [timer.id, now, next],
  );
  return { queued, timer: moved.rows[0]! };
}
