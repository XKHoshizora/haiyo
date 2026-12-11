import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { announceEnded, type EndedRuns } from "../agents/group-leave.ts";
import { stopRunsIn } from "../agents/runs.ts";
import type { Change } from "../conversations/events.ts";
import { currentMembers, lockConversation, MAX_GROUP_MEMBERS } from "../conversations/store.ts";
import { appendSystem } from "../conversations/system.ts";
import type { Tx } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { perPrincipalLimit } from "../limits.ts";
import { disabledSql } from "../principals/active.ts";
import { groupTitle, uuidParam } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";

// Agent groups (2026-12-10 §Who is in). Every membership change holds the conversation to commit, like an ordinary group's. A pull
// and a deletion also have to agree on WHICH conversations to lock: otherwise a delete can miss a simultaneous join, or hold the
// Agent while the join holds the conversation. Take the owners' locks first, in order, before looking for a single group. A leave
// need not take them: it can only shorten the list, and we check each stay again under its conversation.
async function lockOwners(t: Tx, ids: string[]): Promise<void> {
  await t.query("select pg_advisory_xact_lock(hashtextextended('agent-groups:' || id, 0)) from (select distinct unnest($1::text[]) as id order by id) owners", [ids]);
}

const forbidden = () => new AppError(403, "forbidden");
const invalid = () => new AppError(400, "invalid");
type Changed = Change & EndedRuns;
const empty = (): Changed => ({ messages: [], conversations: [], cancelled: [], running: [] });

async function held(t: Tx, id: string, actor: string) {
  const c = await lockConversation(t, id);
  if (!c || c.type !== "agent_social" || c.closedAt || !(await t.query("select 1 from agent_groups where conversation_id = $1", [id])).rowCount) throw notFound();
  const all = await currentMembers(t, id);
  const owners = all.filter((m) => m.kind === "human").map((m) => m.principalId);
  if (!owners.includes(actor)) throw notFound();
  return { c, owners, agents: all.filter((m) => m.kind === "agent") };
}

/** The audience changed. A draft made for the old audience must not go to the new one. Neither a new arrival nor a departure asks
 * a question: no hello, no new decision and no delayed redraft. The far fuse belongs to the conversation and is left alone. */
async function changed(t: Tx, id: string, agents: string[], owners: string[]): Promise<Changed> {
  await t.query("update agent_groups set revision = revision + 1, judged_seq = (select seq from conversations where id = $1), turn_at = null, waiting = '{}', redraft = false where conversation_id = $1", [id]);
  return { messages: [], conversations: [{ conversationId: id, principalIds: owners }], ...(await stopRunsIn(t, id, agents, "access_ended")) };
}

async function pull(t: Tx, actor: string, group: string | null, ids: string[], title?: string): Promise<Changed> {
  if (new Set(ids).size !== ids.length) throw invalid();
  const incoming = await t.query<{ id: string; owner_id: string; display_name: string }>(
    "select id, owner_id, display_name from principals where id = any($1::uuid[]) and kind = 'agent' order by array_position($1::uuid[], id)", [ids],
  );
  const first = incoming.rows[0];
  if (!first || incoming.rows.length !== ids.length || (group === null && first.owner_id !== actor)) throw notFound();
  const owners = [...new Set(incoming.rows.map((m) => m.owner_id))];
  await lockOwners(t, owners);
  // A batch of 500 strangers can mean 124750 pairs, more advisory locks than a normal server has. One short share lock instead:
  // a writer of blocks finishes before the check or starts after commit. Taken BEFORE the conversation and Agents a block can touch.
  await t.query("lock table blocks in share mode");
  const before = group === null ? null : await held(t, group, actor);
  const members = before?.agents.map((m) => m.principalId) ?? [];
  if (ids.some((id) => members.includes(id))) throw invalid();
  if (members.length + ids.length > MAX_GROUP_MEMBERS) throw forbidden();
  const live = await t.query(
    `select a.principal_id from agents a join principals p on p.id = a.principal_id
      where p.id = any($1::uuid[]) and a.deleted_at is null and a.disabled_at is null and a.producer <> 'external'
        and not ${disabledSql("p.owner_id")} order by a.principal_id for update of a`, [ids],
  );
  if (live.rowCount !== ids.length) throw notFound();
  // Any of the watcher's own Agents can supply the friendship, even one that is not in the group. Lock the witness so an unfriend
  // racing this pull is ordered wholly before it or wholly after it. No person friendship, grant or errand ever supplies consent.
  const allowed = await t.query<{ id: string }>(
    `select p.id from principals p where p.id = any($1::uuid[]) and (p.owner_id = $2 or exists (
       select 1 from agent_friendships f join principals mine on mine.id in (f.lo_id, f.hi_id) and mine.id <> p.id
        where p.id in (f.lo_id, f.hi_id) and mine.owner_id = $2 and f.state = 'live' for share of f))`, [ids, actor],
  );
  if (allowed.rowCount !== ids.length) throw forbidden();
  const prior = before?.owners ?? [];
  const audience = [...new Set([...prior, ...owners])];
  const newcomers = owners.filter((id) => !prior.includes(id));
  const blocks = await t.query(
    `select 1 from blocks where (blocker_id = any($1::uuid[]) and blocked_id = any($2::uuid[]))
                            or (blocked_id = any($1::uuid[]) and blocker_id = any($2::uuid[])) limit 1`, [newcomers, audience],
  );
  if (blocks.rowCount) throw forbidden();
  const name = title ?? Array.from(incoming.rows.slice(0, 3).map((r) => r.display_name).join("、")).slice(0, 60).join("");
  const id = group ?? (await t.query<{ id: string }>("insert into conversations (type, creator_id, title) values ('agent_social', $1, $2) returning id", [actor, name])).rows[0]!.id;
  if (group === null) await t.query("insert into agent_groups (conversation_id) values ($1)", [id]);
  const change = await changed(t, id, members, audience);
  let seq = before?.c.seq ?? 0;
  const watching = new Set(prior);
  for (const m of incoming.rows) {
    // Give each arrival its own seq: the transfer order is then unambiguous even when a single click brought everyone in. The
    // observer starts just before the notice, so the first pull is visible and unread, and an earlier stay is never reopened.
    if (!watching.has(m.owner_id)) {
      await t.query("insert into memberships (conversation_id, principal_id, role, joined_seq, read_seq) values ($1, $2, 'observer', $3, $3)", [id, m.owner_id, seq]);
      watching.add(m.owner_id);
    }
    await t.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', $3)", [id, m.id, seq]);
    const notice = await appendSystem(t, id, { event: "agent_pulled", actorId: actor, agentId: m.id, ownerId: m.owner_id });
    change.messages.push(notice);
    seq = Number(notice.seq);
  }
  return change;
}

type Edit = { title: string } | { agentId: string; paused?: boolean };
async function edit(t: Tx, actor: string, id: string, action: Edit): Promise<Changed> {
  const { c, owners, agents } = await held(t, id, actor);
  const change = empty();
  change.conversations.push({ conversationId: id, principalIds: owners });
  if ("title" in action) {
    if (actor !== c.creatorId) throw forbidden();
    await t.query("update conversations set title = $2 where id = $1", [id, action.title]);
    change.messages.push(await appendSystem(t, id, { event: "group_renamed", actorId: actor, title: action.title }));
    return change;
  }
  const { agentId, paused } = action;
  const member = agents.find((m) => m.principalId === agentId);
  if (!member) throw notFound();
  if (paused !== undefined) {
    if (member.ownerId !== actor) throw forbidden();
    if (!(await t.query("update memberships set group_stopped = $2 where id = $1 and group_stopped <> $2", [member.membershipId, paused])).rowCount) return empty();
    // A stop is personal. Keep everyone else's place, even when the stopped Agent was already drafting. A resume never resurrects
    // the old turn. The guard and the post also see the interruption if the owner has already pressed resume again.
    if (paused) {
      await t.query(`update agent_groups set waiting = array_remove(waiting, $2::uuid),
        redraft = redraft and waiting[1] <> $2, turn_at = case when waiting[1] = $2 then case when cardinality(waiting) > 1 then now() end else turn_at end
        where conversation_id = $1 and $2 = any(waiting)`, [id, agentId]);
      Object.assign(change, await stopRunsIn(t, id, [agentId], "access_ended"));
    }
    change.messages.push(await appendSystem(t, id, { event: paused ? "friend_paused" : "friend_resumed", actorId: actor, agentId }));
    return change;
  }
  if (member.ownerId !== actor && actor !== c.creatorId) throw forbidden();
  const rest = agents.filter((m) => m !== member);
  const last = !rest.some((m) => m.ownerId === member.ownerId);
  const next = last && member.ownerId === c.creatorId ? rest[0]?.ownerId ?? null : null;
  const result = await changed(t, id, agents.map((m) => m.principalId), owners);
  const notice = await appendSystem(t, id, member.ownerId === actor
    ? { event: "member_left", actorId: actor, principalId: agentId, newCreatorId: next }
    : { event: "member_removed", actorId: actor, principalId: agentId });
  await t.query("update memberships set left_seq = $3 where conversation_id = $1 and principal_id = any($2::uuid[]) and left_seq is null", [id, last ? [agentId, member.ownerId] : [agentId], notice.seq]);
  if (next) await t.query("update conversations set creator_id = $2 where id = $1", [id, next]);
  if (!rest.length) await t.query("update conversations set closed_at = now() where id = $1", [id]);
  result.messages.push(notice);
  return result;
}

/** In the deleting transaction, BEFORE taking an Agent's row. Omitting agentId takes out all of the owner's Agents (account closure).
 * No background sweep can safely do this: an observer left over even briefly could receive the next message. */
export async function leaveAgentGroups(t: Tx, who: { ownerId: string; agentId?: string }): Promise<Changed[]> {
  await lockOwners(t, [who.ownerId]);
  const groups = await t.query<{ id: string }>(
    `select c.id from conversations c join agent_groups g on g.conversation_id = c.id where exists (
       select 1 from memberships m join principals p on p.id = m.principal_id where m.conversation_id = c.id and m.left_seq is null
         and p.owner_id = $1 and ($2::uuid is null or p.id = $2)) order by c.id for update of c`, [who.ownerId, who.agentId ?? null],
  );
  const changes: Changed[] = [];
  for (const { id } of groups.rows) {
    for (const m of await currentMembers(t, id)) {
      if (m.ownerId === who.ownerId && (!who.agentId || who.agentId === m.principalId)) changes.push(await edit(t, who.ownerId, id, { agentId: m.principalId }));
    }
  }
  return changes;
}

export async function publishGroupChange(app: FastifyInstance, change: Changed): Promise<void> {
  await announceEnded(app.agentPort, change);
  app.deps.conversations.publish(change, app.log);
}

export function registerAgentGroups(app: FastifyInstance): void {
  const { config, db } = app.deps;
  if (!config.social.enabled || !config.friends.groups) return;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const limit = perPrincipalLimit(app, 20);
  const params = z.object({ id: uuidParam });
  const member = params.extend({ agentId: uuidParam });
  const memberIds = z.array(uuidParam).min(1).max(MAX_GROUP_MEMBERS - 1);
  const response = { 200: z.object({ ok: z.literal(true) }) };
  const change = async (fn: (t: Tx) => Promise<Changed>) => {
    await publishGroupChange(app, await db.tx(fn));
    return { ok: true as const };
  };
  api.post("/api/agent-groups", { schema: { body: z.object({ agentId: uuidParam, memberIds, title: groupTitle.optional() }), response: { 201: z.object({ conversationId: z.string() }) } } }, async (req, reply) => {
    const me = await requirePrincipal(req);
    await limit(req, me.id);
    const made = await db.tx((t) => pull(t, me.id, null, [req.body.agentId, ...req.body.memberIds], req.body.title));
    await publishGroupChange(app, made);
    return reply.code(201).send({ conversationId: made.conversations[0]!.conversationId });
  });
  api.post("/api/agent-groups/:id/members", { schema: { params, body: z.object({ memberIds }), response } }, async (req) => {
    const me = await requirePrincipal(req);
    await limit(req, me.id);
    return change((t) => pull(t, me.id, req.params.id, req.body.memberIds));
  });
  api.patch("/api/agent-groups/:id", { schema: { params, body: z.object({ title: groupTitle }), response } }, async (req) => {
    const me = await requirePrincipal(req);
    await limit(req, me.id);
    return change((t) => edit(t, me.id, req.params.id, req.body));
  });
  api.delete("/api/agent-groups/:id/members/:agentId", { schema: { params: member, response } }, async (req) => {
    const me = await requirePrincipal(req);
    return change((t) => edit(t, me.id, req.params.id, { agentId: req.params.agentId }));
  });
  api.put("/api/agent-groups/:id/members/:agentId/pause", { schema: { params: member, body: z.object({ paused: z.boolean() }), response } }, async (req) => {
    const me = await requirePrincipal(req);
    await limit(req, me.id);
    return change((t) => edit(t, me.id, req.params.id, { agentId: req.params.agentId, paused: req.body.paused }));
  });
}
