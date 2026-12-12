// Agent groups (2026-12-10, revision 2). The list is who still owes an answer, in order. Queueing a turn leaves its Agent
// first until we know how the turn ended. Whenever the first place goes, the next is due, or the group rests if nobody is left.
//
// A post pays just the speaker's debt. The others wait for that line's judgement. Those it asks go first, once each, followed
// by the debts still outstanding in their old order. A missing, refused or incomplete judgement of an Agent's line adds nobody
// and lets those debts go on. Only an owner can ask for quiet. An owner's message discards the whole old list at once and
// starts a new one only on a complete judgement without a stop. The far fuse empties the list until an owner writes.
//
// The first time the guard withholds a line, the same Agent keeps first place for one redraft and everyone else waits.
// The second time, only that Agent loses its place and its owner alone is told. An unpaid turn loses just its own place.
// A model failure after the permitted attempts loses just that place. An empty answer does the same. A pause or disable after
// queueing costs only that Agent its place, even if the run was cancelled before it could start. A queued run survives a
// restart. A recovered running turn keeps a committed post or redraft, otherwise it loses just its place, as any other
// unfinished answer does (the run worker never schedules automatic retries for the proactive lane).
//
// A stop by an owner for one Agent takes only that Agent out of the list. Continuing never brings that place back.
// Making a group or pulling an Agent in creates no debt and takes none away. Leaving, removal and deletion (including all
// an owner's Agents leaving together) take out only those who left. With fewer than two members there is nobody to answer
// and the group rests. A change of audience invalidates a draft, never a surviving debt or the one redraft limit. A rename
// changes neither. No change releases a turn while a line is being judged, and no old run or judgement can pay or recreate
// a debt on a newer list.

import type { Config } from "../../config.ts";
import { groupsOn, lockConversation } from "../../conversations/store.ts";
import { appendSystem } from "../../conversations/system.ts";
import type { Queryable, Tx } from "../../db.ts";
import type { Mention, StoredMessage } from "../../messages/model.ts";
import { friendSpent } from "../../metering/others.ts";
import { principalDisabledSql } from "../../principals/active.ts";
import { handleOf } from "../../principals/store.ts";
import type { FriendRefusal } from "../../social/friend-chat.ts";
import { RUN_COLUMNS, toWireRun, type RunRow } from "../runs.ts";
import { labelName, labelSafe } from "../runtime/prompt.ts";
import { lockAgent } from "../store.ts";
import { continueLines } from "./continue.ts";
import { candidates, GROUP_OPTIONS, groupQuestions, groupState, waitingAfter, type Candidate } from "./group-decision.ts";
import { askFriendJudge, reserveFriendCalls } from "./judge.ts";
import { tellFriendSpent } from "./spent.ts";
import { friendRoom, type Queued } from "./turns.ts";
import type { FriendsWorkerDeps } from "./worker.ts";

interface Member extends Candidate {
  ownerId: string;
  owner: string;
}

/** One fact per Agent, in join order. A stop and the last time somebody spoke are for choosing candidates only: the system text gets
 * the public facts alone. A former stay is never counted towards how long a member has been quiet in this one. */
export async function groupRoster(q: Queryable, id: string): Promise<Member[]> {
  const { rows } = await q.query<Member>(
    `select p.id, p.display_name as name, ${handleOf("p")} as handle, p.owner_id as "ownerId", o.display_name as owner,
            (m.group_stopped or a.paused or a.deleted_at is not null or a.disabled_at is not null or a.model_source is null
              or a.producer = 'external' or ${principalDisabledSql("o")}) as unavailable,
            coalesce(s.last_seq, m.joined_seq)::float8 as last
       from memberships m join principals p on p.id = m.principal_id join agents a on a.principal_id = p.id
       join principals o on o.id = p.owner_id
       left join (select sender_id, max(seq) as last_seq from messages where conversation_id = $1 and kind = 'text' group by sender_id) s
         on s.sender_id = p.id and s.last_seq > m.joined_seq
      where m.conversation_id = $1 and m.left_seq is null order by m.joined_seq, m.id`, [id],
  );
  return rows.map((m) => ({ ...m, name: labelName(m.name, m.handle), owner: labelSafe(m.owner) }));
}

/** The copy on the run never names a friendship. The conversation is its identity. The head stays on the list while the run is
 * active, so admission, the guard (before each call), a redraft and the post all have exactly the same condition to check. */
export async function groupSpeaks(t: Tx, config: Pick<Config, "social">, run: { conversationId: string; agentId: string }, revision: number): Promise<FriendRefusal | null> {
  if (!groupsOn(config)) return "closed";
  const ok = await t.query(
    `select 1 from agent_groups g join conversations c on c.id = g.conversation_id
       join memberships m on m.conversation_id = c.id and m.principal_id = $2 and m.left_seq is null and not m.group_stopped
       join agents a on a.principal_id = m.principal_id join principals p on p.id = a.principal_id join principals o on o.id = p.owner_id
      where c.id = $1 and c.closed_at is null and not g.fused and g.revision = $3 and g.waiting[1] = $2
        and not a.paused and a.deleted_at is null and a.disabled_at is null and a.producer <> 'external' and not ${principalDisabledSql("o")}
        and exists (select 1 from memberships b where b.conversation_id = c.id and b.role = 'speaker' and b.left_seq is null and b.principal_id <> $2)
      for update of g`, [run.conversationId, run.agentId, revision],
  );
  return ok.rowCount ? null : "ended";
}

/** Claim a message once, before reserving its writer's judgement. No lock spans a model call. A later interjection clears the
 * list and raises the revision in the send itself: even a slow affirmative answer to an earlier message cannot revive a turn. */
export async function decideGroup(deps: FriendsWorkerDeps, at: { conversationId: string; seq: number }): Promise<Date | null> {
  const { db, config } = deps;
  const { conversationId: id, seq } = at;
  if (!groupsOn(config)) return null;
  const snapshot = await db.tx(async (t) => {
    if (!(await lockConversation(t, id))) return null;
    const found = await t.query<{ revision: number; waiting: string[]; sender: string; owner: string; human: boolean; mentions: Mention[] | null; text: string }>(
      `update agent_groups g set judged_seq = $2
         from messages m join principals p on p.id = m.sender_id
        where g.conversation_id = $1 and m.conversation_id = $1 and m.seq = $2 and m.kind = 'text'
          and not g.fused and g.judged_seq < $2 and not exists (select 1 from messages n where n.conversation_id = $1 and n.seq > $2 and n.kind = 'text')
        returning g.revision, g.waiting, p.id as sender, coalesce(p.owner_id, p.id) as owner, p.kind = 'human' as human, m.mentions, m.body ->> 'text' as text`, [id, seq],
    );
    const message = found.rows[0];
    if (!message) return null;
    // Nobody can release a debt on its own while this message is being judged. Keep the earlier debts in the snapshot alone
    // until the answer commits: a concurrent pause, an outage or a refused reservation must never restart a resting group.
    await t.query("update agent_groups set waiting = '{}', turn_at = null where conversation_id = $1", [id]);
    const roster = await groupRoster(t, id);
    if (roster.length < 2) return null;
    return { message, roster };
  });
  if (!snapshot) return null;
  const { message, roster } = snapshot;
  const ranked = candidates(roster, message.sender, message.text, (message.mentions ?? []).map((m) => m.id));
  const spent = new Map<string, boolean>();
  const options: Array<Member & { label: string }> = [];
  const now = new Date();
  for (const m of ranked) {
    if (!spent.has(m.ownerId)) spent.set(m.ownerId, await friendSpent(db, config, m.ownerId, now));
    if (!spent.get(m.ownerId)) options.push(m);
    else if (message.text.includes(m.name) || message.mentions?.some((a) => a.id === m.id)) await tellFriendSpent(deps, { conversationId: id, agentId: m.id, ownerId: m.ownerId });
    if (options.length === GROUP_OPTIONS) break;
  }
  if (options.length === 0 || await reserveFriendCalls(deps, message.owner, 1, "continue") !== null) return null;
  const lines = await continueLines(db, id, seq, config.proactive);
  if (!lines) return null;
  const state = groupState(options, lines);
  const answers = await askFriendJudge(deps, state, groupQuestions(options, message.human));
  const waiting = waitingAfter(options, message.waiting, answers, message.human);
  return db.tx(async (t) => {
    if (!(await lockConversation(t, id))) return null;
    // A stop during the judgement takes that member out only. Never put back a waiting member the owner just took out.
    const written = await t.query<{ turn_at: Date | null }>(
      `with still as (
         select array(select m.principal_id from memberships m where m.conversation_id = $1 and m.left_seq is null and not m.group_stopped
                       and m.principal_id = any($3::uuid[]) order by array_position($3::uuid[], m.principal_id)) as ids)
       update agent_groups g set waiting = still.ids, redraft = false,
         turn_at = case when cardinality(still.ids) > 0 then now() + make_interval(secs => $4::double precision / 1000) end
       from still where g.conversation_id = $1 and g.revision = $2 and not g.fused and judged_seq = $5 returning g.turn_at`,
      [id, message.revision, waiting, config.friends.turnDelayMs, seq],
    );
    return written.rows[0]?.turn_at ?? null;
  });
}

export async function dueGroups(q: Queryable, now: Date | null, limit: number): Promise<string[]> {
  const { rows } = await q.query<{ conversation_id: string }>(
    "select conversation_id from agent_groups where turn_at <= coalesce($1::timestamptz, now()) and not fused order by turn_at, conversation_id limit $2", [now, limit],
  );
  return rows.map((r) => r.conversation_id);
}

/** The conversation serialises the worker with both kinds of writer. A redraft waits for the refused run to finish too. When the
 * head can no longer speak, take it off and make the next one due. Never hold two different owners' accounts in one transaction. */
export async function queueGroup(t: Tx, config: Config, id: string, now: Date | null): Promise<Queued> {
  if (!groupsOn(config)) return null;
  const c = await lockConversation(t, id);
  if (!c || c.closedAt) return null;
  const turn = (await t.query<{ revision: number; agent: string; redraft: boolean }>(
    `select revision, waiting[1] as agent, redraft from agent_groups where conversation_id = $1 and not fused
       and turn_at <= coalesce($2::timestamptz, now()) and cardinality(waiting) > 0 for update`, [id, now],
  )).rows[0];
  if (!turn) return null;
  if ((await t.query("select 1 from agent_runs where conversation_id = $1 and status in ('queued','running')", [id])).rowCount) return { waits: "active" };
  const agent = await lockAgent(t, turn.agent, id);
  const speaker = { conversationId: id, agentId: agent.id, ownerId: agent.ownerId };
  const skip = () => skipGroupHead(t, speaker, turn.revision);
  if (!agent.model || await groupSpeaks(t, config, speaker, turn.revision)) {
    await skip();
    return { dropped: "agent" };
  }
  const room = await friendRoom(t, config, agent.ownerId);
  if (room === "spent") {
    await skip();
    return { spent: speaker };
  }
  if (room) return { waits: room };
  const made = await t.query<RunRow>(
    `insert into agent_runs as r (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs, agent_group_revision, friend_redraft)
     values ('reply', $1, $2, $3, 'queued', $4, 'agent', null, 'proactive', null, '{}'::bigint[], $5, $6) returning ${RUN_COLUMNS}`,
    [id, agent.id, agent.ownerId, c.seq, turn.revision, turn.redraft || null],
  );
  await t.query("update agent_groups set turn_at = null where conversation_id = $1", [id]);
  return { queued: { ownerId: agent.ownerId, conversationId: id, run: toWireRun(made.rows[0]!) } };
}

/** A share can run out between queueing and admission. Only that owner's turn is lost. Do not revive an old list after an
 * interjection, or after a stop has already advanced it. Called with the conversation locked. */
export async function skipGroupHead(t: Tx, run: { conversationId: string; agentId: string }, revision: number): Promise<void> {
  await t.query(
    `update agent_groups set waiting = waiting[2:], redraft = false, turn_at = case when cardinality(waiting) > 1 then now() end
      where conversation_id = $1 and waiting[1] = $2 and revision = $3 and not fused`, [run.conversationId, run.agentId, revision],
  );
}

export async function groupWithheld(t: Tx, config: Config, run: { id: string; agentId: string; conversationId: string }, revision: number): Promise<"redraft" | "tell" | "gone"> {
  await lockAgent(t, run.agentId, run.conversationId);
  if (await groupSpeaks(t, config, run, revision)) return "gone";
  const mine = (await t.query<{ friend_redraft: boolean }>("select friend_redraft from agent_runs where id = $1 and status = 'running' and interrupted is null", [run.id])).rows[0];
  if (!mine) return "gone";
  if (mine.friend_redraft) {
    await t.query("update agent_groups set waiting = '{}', redraft = false, turn_at = null where conversation_id = $1", [run.conversationId]);
    return "tell";
  }
  await t.query("update agent_groups set turn_at = now(), redraft = true where conversation_id = $1", [run.conversationId]);
  return "redraft";
}

/** The answer removes just its own debt. No further turn becomes due until this answer, too, has been judged. Count real messages,
 * never a pull, stop or rename. An owner's interjection lifts the fuse in its own transaction. */
export async function groupPosted(t: Tx, config: Config, run: { conversationId: string; agentId: string }): Promise<StoredMessage | null> {
  const { rows } = await t.query<{ fused: boolean }>(
    `update agent_groups set waiting = waiting[2:], turn_at = null, redraft = false, fused = (
       select count(*) filter (where p.kind = 'agent') >= $2
       from (select sender_id from messages where conversation_id = $1 and kind = 'text' order by seq desc limit $2) recent
       join principals p on p.id = recent.sender_id)
     where conversation_id = $1 returning fused`, [run.conversationId, config.friends.fuse],
  );
  if (!rows[0]?.fused) return null;
  await t.query("update agent_groups set waiting = '{}' where conversation_id = $1", [run.conversationId]);
  return appendSystem(t, run.conversationId, { event: "agent_group_fused", actorId: run.agentId, agentId: run.agentId });
}
