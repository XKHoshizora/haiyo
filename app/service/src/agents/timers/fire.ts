import type { Config } from "../../config.ts";
import type { Queryable, Tx } from "../../db.ts";
import { currentMembership, lockConversation } from "../../conversations/store.ts";
import { canReply } from "../external/authority.ts";
import { groupRoster, placeMoment } from "../friends/groups.ts";
import { overLaneLimit, RUN_COLUMNS, toWireRun, type Announced, type RunLimits, type RunRow } from "../runs.ts";
import { lockAgent } from "../store.ts";
import { countFrom, lockTimer, momentPosted, ownerClock, saysStill, stopTimer, timedAt, TIMER_COLUMNS, type Missed, type OwnerClock, type TimerRow } from "./store.ts";
import { localDate, momentAfter, ruleOf } from "./when.ts";
import { timedOf } from "./words.ts";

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
 * - `placed`, `over`: in a group of Agents alone (`toKeeper`).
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
  | { placed: true }
  | { over: TimerRow }
  | { gone: true };

type FireConfig = RunLimits & Pick<Config, "agents">;

/** How many of a timer's answers in a row its owner left unread before it stops and says so. */
export const UNREAD_STOP = 3;

/**
 * The timers to look at `now`, oldest moment first (at most `limit`): those due, and those whose owner's zone is no longer the one their
 * next moment was counted in (a traveller's 8:00 is 8:00 where they are) — but none whose moment has its place in a group of Agents, where
 * it waits for its turn or is being answered. Read without locks — `fireTimer` looks again under them.
 */
export async function dueTimers(q: Queryable, now: Date, limit: number): Promise<Array<{ id: string; conversationId: string; agentId: string }>> {
  const { rows } = await q.query<{ id: string; conversation_id: string; agent_id: string }>(
    `select t.id, t.conversation_id, t.agent_id from agent_timers t
      where t.state = 'on'
        and (t.next_at <= $1 or t.zone is distinct from (select to_jsonb(a) ->> 'time_zone' from accounts a where a.principal_id = t.owner_id))
        and not exists (select 1 from agent_groups g where g.conversation_id = t.conversation_id and g.causes -> t.agent_id::text ->> 'timer' = t.id::text)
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

/**
 * The timer moved on from moment `at` (on `clock`): it `came`, or it did not and remembers why (a once is over: `done`, with why — its line
 * says 没做 and why, never 已做完). One that did not come fired nothing: its last firing stays what it was; that date is passed all the
 * same. Next: after `now`, on a later local date than this moment's (a repeating timer never comes twice on one date).
 */
async function moveOn(t: Tx, timer: TimerRow, at: Date, clock: OwnerClock, now: Date, came: boolean, missed: Missed | null = null): Promise<TimerRow> {
  const lastOn = localDate(at, clock.zone);
  const next = countFrom({ rule: timer.rule, last_on: lastOn }, clock, now);
  const { rows } = await t.query<TimerRow>(
    `update agent_timers t set missed = $2, next_at = $3, zone = $4, from_at = $5, last_on = $6::date, last_at = case when $7 then $5 else t.last_at end,
            state = case when $3::timestamptz is null then 'done' else 'on' end, changed_at = now()
      where t.id = $1 returning ${TIMER_COLUMNS}`,
    [timer.id, missed, next?.nextAt ?? null, clock.held, now, lastOn, came],
  );
  return rows[0]!;
}

/** One due timer (`id`, of `conversationId` and `agentId` as `dueTimers` read them), at `now`. */
export async function fireTimer(t: Tx, config: FireConfig, due: { id: string; conversationId: string; agentId: string }, now: Date): Promise<Fired> {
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
  // (A group of Agents: the only social conversation where a timer is set.)
  const keeper = !own && room.type === "agent_social";
  if (keeper && (await momentPosted(t, agent.id, due.conversationId, { id: timer.id, at: at.toISOString() }))) return { over: await moveOn(t, timer, at, clock, now, true) };
  // This moment does not run, quietly: the Agent paused (a resume does not bring back what a pause missed, as for messages; in a group of
  // Agents stopped there too, or kept from speaking there by anything else the keeper would refuse it for), or unable to reply at all.
  const skipped = async (why: Missed): Promise<Fired> => ({ skipped: why, timer: await moveOn(t, timer, at, clock, now, false, why) });
  if (agent.paused) return skipped("paused");
  if (!canReply(agent) || (agent.external !== undefined && agent.external !== null)) return skipped("no_model");
  if (keeper && (await groupRoster(t, due.conversationId)).find((m) => m.id === agent.id)?.unavailable !== false) return skipped("paused");
  // Its turn: after a reply under way there, and within its owner's replies of the minute.
  const busy = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [agent.id, due.conversationId]);
  if (busy.rowCount !== 0) return { waits: true };
  if (keeper) return toKeeper(t, config, timer, at, clock, now);
  if (await overLaneLimit(t, timer.owner_id, "own", config)) return { waits: true };
  const stop = own && rule.repeat !== "once" && (await unreadInARow(t, timer));
  const timed = await timedAt(t, timer, at, now, stop);
  const { rows } = await t.query<RunRow>(
    `insert into agent_runs as r (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs, timed)
     values ('reply', $1, $2, $3, 'queued', $4, 'timed', $3, 'own', array[$3::uuid], '{}'::bigint[], $5::jsonb) returning ${RUN_COLUMNS}`,
    [due.conversationId, agent.id, timer.owner_id, room.seq, JSON.stringify(timed)],
  );
  const queued: Announced = { ownerId: timer.owner_id, conversationId: due.conversationId, run: toWireRun(rows[0]!) };
  // (Its answers unread, it pauses there: going on later that day does not bring that date back.)
  const moved = await moveOn(t, timer, at, clock, now, true);
  return { queued, timer: stop ? await stopTimer(t, timer.id, "unread") : moved };
}

/**
 * Moment `at` in a group of Agents, where the group's keeper alone makes a reply (friends/groups.ts): it takes a place in the group's list
 * (`placed`), and the keeper makes its run when it is its turn, carrying the same fact. The timer stays at this moment until it is `over`,
 * and is looked at again whenever it has no place there. So a restart loses nothing and brings nothing twice, and what became of the runs
 * that carried this moment says what is next:
 * - its reply was posted: over, it came (`fireTimer`);
 * - cut short by a person's words, a pause taken back, a change of the group, or no run yet: a place, again (a run made from other words than
 *   the timer's now, changed by its owner while it was being written, is none);
 * - no model answered: a place again after a while, as often as any reply is tried again by itself (`AGENTS.autoRetryDelaysMs`), and by
 *   then it is over, remembering that it failed;
 * - its owner stopped it: over, nothing to remember; ended in any other way: over, remembering why (store.ts `timedRunEnded`).
 */
async function toKeeper(t: Tx, config: FireConfig, timer: TimerRow, at: Date, clock: OwnerClock, now: Date): Promise<Fired> {
  const { rows: made } = await t.query<{ status: string; error: string | null; finished_at: Date; timed: unknown }>(
    `select status, error, finished_at, timed from agent_runs
      where agent_id = $1 and conversation_id = $2 and triggered_by = 'timed' and timed ->> 'id' = $3 and timed ->> 'at' = $4 order by created_at`,
    [timer.agent_id, timer.conversation_id, timer.id, at.toISOString()],
  );
  const tries = made.filter((r) => { const of = timedOf(r.timed); return of === null || saysStill(timer, of); });
  const last = tries.at(-1);
  // (What cut a run short is written on it; one that ended quietly by itself says nothing.)
  if (last !== undefined && !(last.status === "cancelled" && last.error !== null)) {
    const wait = last.status === "failed" && last.error === "provider_unavailable" ? config.agents.autoRetryDelaysMs[tries.filter((r) => r.status === "failed").length - 1] : undefined;
    if (wait === undefined) return { over: await moveOn(t, timer, at, clock, now, false, last.status === "stopped" ? null : (timer.missed ?? "failed")) };
    if (last.finished_at.getTime() + wait > now.getTime()) return { waits: true };
  }
  const cause = { seq: 0, writer: "notice", why: "timed", timer: timer.id, at: at.toISOString(), asked: timer.said_seqs } as const;
  if (!(await placeMoment(t, { conversationId: timer.conversation_id, agentId: timer.agent_id }, cause))) return { waits: true };
  await t.query("update agent_timers set next_at = $2, zone = $3, missed = null, changed_at = now() where id = $1", [timer.id, at, clock.held]);
  return { placed: true };
}
