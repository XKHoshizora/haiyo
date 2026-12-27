import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { endWaitingIn } from "../agents/external/waiting.ts";
import { announceEnded, closeGroup, type EndedRuns } from "../agents/group-leave.ts";
import { stopRunsIn } from "../agents/runs.ts";
import type { Change } from "../conversations/events.ts";
import { currentMembers, isAgentGroup, lockConversation, MAX_GROUP_MEMBERS, watcherLeavingWith } from "../conversations/store.ts";
import { appendSystem } from "../conversations/system.ts";
import type { Tx } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import type { PrincipalLimit } from "../limits.ts";
import { disabledSql } from "../principals/active.ts";
import { groupTitle, uuidParam } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";

// Agent groups (2026-12-10 §Who is in). Every membership change holds the conversation to commit, like an ordinary group's. A pull
// and a deletion also have to agree on WHICH conversations to lock: otherwise a delete can miss a simultaneous join, or hold the
// Agent while the join holds the conversation. Take the owners' locks first, in order, before looking for a single group. A leave
// need not take them: it can only shorten the list, and we check each stay again under its conversation.
async function lockJoiningOwners(t: Tx, ids: string[]): Promise<void> {
  await t.query(
    `select pg_advisory_xact_lock(hashtextextended('agent-groups:' || id, 0))
       from (select distinct unnest($1::text[]) as id order by id) owners`, [ids],
  );
}

const forbidden = () => new AppError(403, "forbidden");
const invalid = () => new AppError(400, "invalid");
type Changed = Change & EndedRuns;
const empty = (): Changed => ({ messages: [], conversations: [], cancelled: [], running: [] });

/** Only someone here now may even learn that the group exists. Managing Agents needs
 * the group's own judgement row, and must still refuse a pair even when both ends are Agents. */
async function lockWatchedGroup(t: Tx, id: string, actor: string) {
  const c = await lockConversation(t, id);
  if (!c || c.closedAt || c.type !== "agent_social" || !(await isAgentGroup(t, id))) throw notFound();
  const all = await currentMembers(t, id);
  const owners = all.filter((m) => m.kind === "human").map((m) => m.principalId);
  const me = all.find((m) => m.principalId === actor && m.kind === "human");
  if (!me) throw notFound();
  return { c, all, owners, agents: all.filter((m) => m.kind === "agent"), speakers: all.filter((m) => m.role === "speaker").length };
}

/** At creation, check the whole audience, including owners who only watch (a join checks only the joiner's pairs: groups.ts `promote`).
 * Take SHARE before any conversation lock, as for a pull below, and hold it until the seats commit. */
export async function checkGroupAudience(t: Tx, audience: string[]): Promise<void> {
  const blocked = await t.query(
    "select 1 from blocks where blocker_id = any($1::uuid[]) and blocked_id = any($1::uuid[]) limit 1", [audience],
  );
  if (blocked.rowCount) throw forbidden();
}

/** Whoever is new to this audience must not come in across a block with anyone who stays. A block between two
 * who already share the group is theirs. Under the same SHARE lock, taken before the conversation. */
export async function checkNewReaders(t: Tx, incoming: string[], present: string[]): Promise<void> {
  const blocked = await t.query(
    `select 1 from blocks where (blocker_id = any($1::uuid[]) and blocked_id = any($2::uuid[]))
                             or (blocked_id = any($1::uuid[]) and blocker_id = any($2::uuid[])) limit 1`, [incoming, present],
  );
  if (blocked.rowCount) throw forbidden();
}

/**
 * With the conversation locked, take the group row and then its active run. A draft made for one audience is never sent to
 * another. But a change of audience neither asks a new question nor cancels an old one. Leave the judgement in flight alone.
 * Pay only the departed Agent's debt, if any. A remaining first speaker starts over for the new audience, still on the one
 * redraft if the guard had already refused a line. When nobody has company (`alone`: at most one speaker stays, a seated
 * person being company as much as an Agent is) even that turn ends here.
 */
async function changeAudience(t: Tx, id: string, agents: string[], owners: string[], leaving?: string, alone = false): Promise<Changed> {
  await t.query(
    `with remaining as (
       select case when $3 then '{}'::uuid[] else array_remove(waiting, $2::uuid) end as ids
         from agent_groups where conversation_id = $1)
     update agent_groups g set revision = revision + 1, waiting = remaining.ids,
            causes = case when $3 then '{}'::jsonb when $2::uuid is null then causes else causes - ($2::uuid)::text end,
            redraft = redraft and cardinality(remaining.ids) > 0 and waiting[1] = remaining.ids[1],
            turn_at = case when judge_at is null and cardinality(remaining.ids) > 0 then now() end
       from remaining where g.conversation_id = $1`,
    [id, leaving ?? null, alone],
  );
  const ended = await stopRunsIn(t, id, agents, "access_ended");
  return { messages: [], conversations: [{ conversationId: id, principalIds: owners }], ...ended };
}

type Incoming = { id: string; owner_id: string };

/** Ownership and kind never change. Learn who would read before taking any row lock, then order this admission
 * against a deletion by any of those owners. Preserve pick order for the notices, independently of lock order. */
export async function joiningAgents(t: Tx, ids: string[]): Promise<Incoming[]> {
  if (!ids.length) return [];
  const { rows } = await t.query<Incoming>(
    "select id, owner_id from principals where id = any($1::uuid[]) and kind = 'agent' order by array_position($1::uuid[], id)", [ids],
  );
  await lockJoiningOwners(t, rows.map((m) => m.owner_id));
  return rows;
}

/** Under the block lock and, for a later pull, the conversation. Only the owner can bring an external Agent
 * at creation. The existing pull into a running Agent group still takes in-site Agents only. A refusal, of either,
 * says no more about another person's Agent than about a missing id. Gives the external ones among them (a creation's only). */
export async function checkGroupAgents(t: Tx, actor: string, ids: string[], when: "create" | "pull"): Promise<string[]> {
  if (!ids.length) return [];
  const refused = when === "create" ? forbidden : notFound;
  const live = await t.query<{ id: string; external: boolean }>(
    `select a.principal_id as id, a.producer = 'external' as external from agents a join principals p on p.id = a.principal_id
      where p.id = any($1::uuid[]) and a.deleted_at is null and a.disabled_at is null
        and (a.producer <> 'external' or ($2 and p.owner_id = $3))
        and not ${disabledSql("p.owner_id")} order by a.principal_id for no key update of a`, [ids, when === "create", actor],
  );
  if (live.rowCount !== ids.length) throw refused();
  // Any of the watcher's own Agents can supply the friendship, even one that is not in the group. Lock the witness so an unfriend
  // racing this pull is ordered wholly before it or wholly after it. No person friendship, grant or errand ever supplies consent.
  const allowed = await t.query<{ id: string }>(
    `select p.id from principals p where p.id = any($1::uuid[]) and (p.owner_id = $2 or exists (
       select 1 from agent_friendships f join principals mine on mine.id in (f.lo_id, f.hi_id) and mine.id <> p.id
        where p.id in (f.lo_id, f.hi_id) and mine.owner_id = $2 and f.state = 'live' for share of f))`, [ids, actor],
  );
  if (allowed.rowCount !== ids.length) throw refused();
  return live.rows.filter((r) => r.external).map((r) => r.id);
}

/** The group already exists. Keep a pull's narrower question about blocks: only pairs who would newly
 * share the audience can refuse the pull. A block since two owners joined does not break up their group. */
async function addGroupMembers(t: Tx, actor: string, group: string, ids: string[]): Promise<Changed> {
  if (new Set(ids).size !== ids.length) throw invalid();
  // (An id that is no Agent's is not among them: `checkGroupAgents` refuses it, in the same place as an Agent they may not bring.)
  const incoming = await joiningAgents(t, ids);
  const owners = [...new Set(incoming.map((m) => m.owner_id))];
  // A missing block is precisely what we have to protect. FOR UPDATE of existing rows cannot lock that gap, and taking the
  // pair advisory lock for every newly shared pair could take 124750 locks for one batch, before even counting Agent blocks.
  // Take SHARE before any conversation, Agent or friendship, for this transaction only. A block or unblock may take its
  // pair advisory lock first (we never take it), but must write blocks BEFORE locking any row a pull needs. Thus it commits
  // before our check, or waits until the whole pull commits. Never call a writer of blocks from inside this pull.
  await t.query("lock table blocks in share mode");
  const before = await lockWatchedGroup(t, group, actor);
  const members = before.agents.map((m) => m.principalId);
  if (ids.some((id) => members.includes(id))) throw invalid();
  // Before the seats are counted: that the group is full is said of an Agent they may bring, not of one they may not know of.
  await checkGroupAgents(t, actor, ids, "pull");
  if (before.speakers + ids.length > MAX_GROUP_MEMBERS) throw forbidden();
  const prior = before.owners;
  const audience = [...new Set([...prior, ...owners])];
  const newcomers = owners.filter((id) => !prior.includes(id));
  // Existing shared pairs are left alone even after a block. Every observer newly sees each incoming Agent, and every
  // new observer also sees all the Agents already here. A third person's block does not end the pulling Agent's friendship.
  const blocks = await t.query(
    `select 1 from blocks
      where (blocker_id = any($1::uuid[]) and blocked_id = any($2::uuid[]))
         or (blocked_id = any($1::uuid[]) and blocker_id = any($2::uuid[]))
         or (blocker_id = any($2::uuid[]) and blocked_id = any($3::uuid[]))
         or (blocker_id = any($1::uuid[]) and blocked_id = any($4::uuid[]))
      limit 1`, [newcomers, audience, ids, members],
  );
  if (blocks.rowCount) throw forbidden();
  const change = await changeAudience(t, group, members, audience);
  change.messages = await seatGroupAgents(t, group, actor, incoming, prior, before.c.seq);
  return change;
}

/** One stay per owner, including an owner already seated as a person. A mixed group keeps the usual join
 * notice for my own Agent (including the processor disclosure). A pull names the owner too, so the new reader
 * is known and an owner watching through several Agents is marked for each of the pulls. */
export async function seatGroupAgents(t: Tx, id: string, actor: string, incoming: Incoming[], prior: string[], seq: number, mixed = false) {
  const messages: Change["messages"] = [];
  const watching = new Set(prior);
  // One invitation, one opportunity to speak. Only the last arrival carries the starting seq, so a
  // replay can recognise the very same invitation without inferring batches from timestamps. A mixed
  // creation already wrote group_created; with only Agents the arrivals themselves are the creation.
  const from = mixed ? 0 : seq;
  for (const m of incoming) {
    // Give each arrival its own seq: the transfer order is then unambiguous even when a single click brought everyone in. The
    // observer starts just before the notice, so the first pull can mark the row, and an earlier stay is never reopened.
    if (!watching.has(m.owner_id)) {
      await t.query(
        `insert into memberships (conversation_id, principal_id, role, joined_seq, read_seq)
         values ($1, $2, 'observer', $3, $3)`, [id, m.owner_id, seq],
      );
      watching.add(m.owner_id);
    }
    await t.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', $3)", [id, m.id, seq]);
    const notice = await appendSystem(t, id, mixed && m.owner_id === actor
      ? { event: "member_joined", actorId: actor, principalId: m.id }
      : { event: "agent_pulled", actorId: actor, agentId: m.id, ownerId: m.owner_id }, m === incoming.at(-1) ? from : undefined);
    messages.push(notice);
    seq = Number(notice.seq);
  }
  return messages;
}

/** Only the conversation. A title changes neither the audience nor the question, even while somebody is drafting. */
async function renameGroup(t: Tx, actor: string, id: string, title: string): Promise<Changed> {
  const { c, owners } = await lockWatchedGroup(t, id, actor);
  if (actor !== c.creatorId) throw forbidden();
  await t.query("update conversations set title = $2 where id = $1", [id, title]);
  const notice = await appendSystem(t, id, { event: "group_renamed", actorId: actor, title });
  return { ...empty(), messages: [notice], conversations: [{ conversationId: id, principalIds: owners }] };
}

/**
 * Conversation, the current membership, the group and then the Agent's run. A stop is personal, even when the Agent
 * was already drafting. A resume never resurrects that turn: the run stays interrupted and the notice also tells a
 * judgement in flight not to put it back. When somebody else is first, leave their delay and redraft exactly as they were.
 */
async function pauseGroupMember(t: Tx, actor: string, id: string, agentId: string, paused: boolean): Promise<Changed> {
  const { owners, agents } = await lockWatchedGroup(t, id, actor);
  const member = agents.find((m) => m.principalId === agentId);
  if (!member) throw notFound();
  if (member.ownerId !== actor) throw forbidden();
  const updated = await t.query(
    "update memberships set group_stopped = $2 where id = $1 and group_stopped <> $2", [member.membershipId, paused],
  );
  if (!updated.rowCount) return empty();
  const change = empty();
  if (paused) {
    await t.query(
      `update agent_groups set waiting = array_remove(waiting, $2::uuid), causes = causes - ($2::uuid)::text,
              redraft = redraft and waiting[1] <> $2,
              turn_at = case when judge_at is not null then null
                             when waiting[1] <> $2 then turn_at
                             when cardinality(waiting) > 1 then now() end
        where conversation_id = $1 and $2 = any(waiting)`, [id, agentId],
    );
    Object.assign(change, await stopRunsIn(t, id, [agentId], "access_ended"));
  }
  change.conversations.push({ conversationId: id, principalIds: owners });
  change.messages.push(await appendSystem(t, id, { event: paused ? "friend_paused" : "friend_resumed", actorId: actor, agentId }));
  return change;
}

/** Conversation, group, run, then the stays protected by that conversation. Leaving and removal differ only in authority
 * and in the notice. Taking out one Agent can end a watcher's stay. Only an explicit choice to
 * leave together ends a speaker's too, at the last withdrawal and under the same lock. */
async function removeGroupMember(t: Tx, actor: string, id: string, agentId: string, together = false): Promise<Changed> {
  const { c, all, owners, agents } = await lockWatchedGroup(t, id, actor);
  const member = agents.find((m) => m.principalId === agentId);
  if (!member) throw notFound();
  if (member.ownerId !== actor && actor !== c.creatorId) throw forbidden();
  const rest = agents.filter((m) => m !== member);
  const personLeft = together && !rest.some((m) => m.ownerId === actor) ? actor : watcherLeavingWith(all, agentId);
  // A person who joined may outstay every Agent. Keep the usual succession among the
  // remaining Agents' owners, falling back to a remaining person when there are no Agents.
  const people = owners.filter((owner) => owner !== personLeft);
  const next = personLeft === c.creatorId ? rest[0]?.ownerId ?? people[0] ?? null : null;
  const staying = all.filter((m) => m.role === "speaker" && m.principalId !== agentId && m.principalId !== personLeft);
  const result = await changeAudience(t, id, agents.map((m) => m.principalId), owners, agentId, staying.length < 2);
  if (personLeft && result.conversations[0]) result.conversations[0].seatChanged = [personLeft];
  const notice = await appendSystem(t, id, member.ownerId === actor
    ? { event: "member_left", actorId: actor, principalId: agentId, newCreatorId: next }
    : { event: "member_removed", actorId: actor, principalId: agentId });
  await t.query(
    `update memberships set left_seq = $3
      where conversation_id = $1 and principal_id = any($2::uuid[]) and left_seq is null`,
    [id, personLeft ? [agentId, personLeft] : [agentId], notice.seq],
  );
  // (After the runs `changeAudience` stopped: an external Agent's 留言 here are set aside with its stay, external/waiting.ts `endWaitingIn`.)
  await endWaitingIn(t, id, [agentId]);
  if (next) await t.query("update conversations set creator_id = $2 where id = $1", [id, next]);
  // (Its picture is deleted by the sweep of held blobs.)
  if (!rest.length && !people.length) await closeGroup(t, id);
  result.messages.push(notice);
  return result;
}

type Leaving = { ownerId: string; agentId?: string };

/**
 * Deletion needs several conversations in ONE transaction: no last observer may receive even one more line. First the
 * owner's advisory lock (so no new join is missed), then all affected group conversations in id order. No Agent, friendship
 * or run yet. The caller next locks the dedicated conversation and its Agent exactly as a pause does. Taking a run here
 * instead would leave deletion waiting for the Agent while a pause held that Agent waiting for the very same run.
 */
export async function lockGroupsForDeletion(t: Tx, who: Leaving): Promise<string[]> {
  await lockJoiningOwners(t, [who.ownerId]);
  const groups = await t.query<{ id: string }>(
    `select c.id from conversations c join agent_groups g on g.conversation_id = c.id
      where exists (
        select 1 from memberships m join principals p on p.id = m.principal_id
         where m.conversation_id = c.id and m.left_seq is null and p.owner_id = $1 and ($2::uuid is null or p.id = $2))
      order by c.id for no key update of c`, [who.ownerId, who.agentId ?? null],
  );
  return groups.rows.map((g) => g.id);
}

/** After lockGroupsForDeletion, the dedicated conversation, Agent and friendships: take the groups and their runs.
 * The conversations are already locked. Re-read the stays, since a withdrawal could have won before we got the locks.
 * Omitting agentId means the person explicitly chose to leave with all their Agents. */
export async function leaveAgentGroups(t: Tx, who: Leaving, conversations: readonly string[]): Promise<Changed[]> {
  const changes: Changed[] = [];
  for (const id of conversations) {
    for (const member of await currentMembers(t, id)) {
      if (member.ownerId === who.ownerId && (!who.agentId || who.agentId === member.principalId)) {
        changes.push(await removeGroupMember(t, who.ownerId, id, member.principalId, who.agentId === undefined));
      }
    }
  }
  return changes;
}

export async function publishGroupChange(app: FastifyInstance, change: Changed): Promise<void> {
  await announceEnded(app.agentPort, change);
  app.deps.conversations.publish(change, app.log);
}

export function registerAgentGroups(app: FastifyInstance, limit: PrincipalLimit): void {
  const { config, db } = app.deps;
  if (!config.social.enabled || !config.friends.groups) return;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const params = z.object({ id: uuidParam });
  const member = params.extend({ agentId: uuidParam });
  const memberIds = z.array(uuidParam).min(1).max(MAX_GROUP_MEMBERS - 1);
  const response = { 200: z.object({ ok: z.literal(true) }) };
  const change = async (fn: (t: Tx) => Promise<Changed>) => {
    await publishGroupChange(app, await db.tx(fn));
    return { ok: true as const };
  };
  api.post("/api/agent-groups/:id/members", { schema: { params, body: z.object({ memberIds }), response } }, async (req) => {
    const me = await requirePrincipal(req);
    await limit(req, me.id);
    return change((t) => addGroupMembers(t, me.id, req.params.id, req.body.memberIds));
  });
  api.patch("/api/agent-groups/:id", { schema: { params, body: z.object({ title: groupTitle }), response } }, async (req) => {
    const me = await requirePrincipal(req);
    await limit(req, me.id);
    return change((t) => renameGroup(t, me.id, req.params.id, req.body.title));
  });
  api.delete("/api/agent-groups/:id/members/:agentId", { schema: { params: member, response } }, async (req) => {
    const me = await requirePrincipal(req);
    await limit(req, me.id);
    return change((t) => removeGroupMember(t, me.id, req.params.id, req.params.agentId));
  });
  api.put("/api/agent-groups/:id/members/:agentId/pause", { schema: { params: member, body: z.object({ paused: z.boolean() }), response } }, async (req) => {
    const me = await requirePrincipal(req);
    await limit(req, me.id);
    return change((t) => pauseGroupMember(t, me.id, req.params.id, req.params.agentId, req.body.paused));
  });
}
