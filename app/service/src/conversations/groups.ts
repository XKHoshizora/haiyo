import { createHash, randomUUID } from "node:crypto";
import { departure, endRunsInGroup, endStays, type EndedRuns } from "../agents/group-leave.ts";
import { connectedByUrl } from "../agents/external/kind.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import type { StoredMessage } from "../messages/model.ts";
import { pollsNaming } from "../messages/polls.ts";
import { ownerActive } from "../principals/active.ts";
import { checkGroupAgents, checkGroupAudience, checkNewReaders, joiningAgents, leaveAgentGroups, seatGroupAgents } from "../social/agent-groups.ts";
import { lockPair, lockPairs } from "../social/pair.ts";
import { areFriends, blockBetween } from "../social/relations.ts";
import type { Change } from "./events.ts";
import {
  MAX_GROUP_MEMBERS,
  currentMemberIds,
  currentMembers,
  currentMembership,
  isAgentGroup,
  lockConversation,
  peekConversation,
  watcherLeavingWith,
  type ConversationRow,
  type Membership,
} from "./store.ts";
import { appendSystem } from "./system.ts";
import { expireOnLeave, type Whisper } from "../whispers/store.ts";
import { forgetSummaries } from "../agents/summary/store.ts";

const forbidden = () => new AppError(403, "forbidden");

/**
 * Only friends without a block in either direction may put each other into a group — and never one an operator disabled (停用账号: not
 * there for new contact, B34 review B5; a group they are in already stays). Caller holds the pair lock.
 */
async function mayAdd(t: Tx, actorId: string, targetId: string): Promise<boolean> {
  return (await areFriends(t, actorId, targetId)) && !(await blockBetween(t, actorId, targetId)) && (await ownerActive(t, targetId));
}

/**
 * An assistant its owner connected by URL stays out of groups (409 `private_only`, its owner alone can be told: nobody else can bring an
 * external Agent in). It can reach its owner's mail and files, and what it says in a group is read by everyone there. Given the external
 * Agents only: none, no statement.
 */
async function refusePrivateOnly(t: Tx, externalIds: readonly string[]): Promise<void> {
  if (await connectedByUrl(t, externalIds)) throw new AppError(409, "private_only");
}

/**
 * Locks an open group for a change by `actorId`: the pair lock with `pairWith` first (when the change
 * checks their relationship), then the row. 404 for direct chats, closed or missing groups and non-members.
 */
async function lockGroup(
  t: Tx,
  conversationId: string,
  actorId: string,
  pairWith?: string,
  agentGroups = false,
): Promise<{ conversation: ConversationRow; membership: Membership }> {
  const peek = await peekConversation(t, conversationId);
  if (peek?.type !== "group" && !(agentGroups && peek?.type === "agent_social" && await isAgentGroup(t, conversationId))) throw notFound();
  if (pairWith !== undefined && pairWith !== actorId) {
    await lockPair(t, actorId, pairWith);
    // A friend may already be watching. Protect the same audience check as a self-join
    // before taking the conversation, and always after the pair lock as at creation.
    await t.query("lock table blocks in share mode");
  }
  const conversation = await lockConversation(t, conversationId);
  if (!conversation || conversation.closedAt) throw notFound();
  const membership = await currentMembership(t, conversationId, actorId);
  if (!membership) throw notFound();
  return { conversation, membership };
}

/** The group held by its creator, for what they alone may do there; anybody else in it is refused. */
export async function lockAsCreator(t: Tx, conversationId: string, actorId: string, agentGroups = false): Promise<ConversationRow> {
  const { conversation } = await lockGroup(t, conversationId, actorId, undefined, agentGroups);
  if (conversation.creatorId !== actorId) throw forbidden();
  return conversation;
}

/** The group one press makes: its id comes from who pressed and the press's own name, so that a second try meets the first one's room. */
function idOfPress(creatorId: string, clientTxn: string): string {
  const h = createHash("sha256").update(`${creatorId}:${clientTxn}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * One invitation, including the people who will read only because their Agent is here. Picking a person seats
 * me as a member too. With only Agents I watch through one of mine, wherever in the list I picked that Agent.
 * Count only speakers. An owner also invited as a friend has one seat, the speaking one. A person friendship
 * never stands in for an Agent friendship or the other way round. Check everything before writing the room.
 *
 * `clientTxn` names the press: pressed again because the first answer was lost, it is the same group's id, and nothing is written.
 */
export async function createGroup(
  t: Tx,
  creatorId: string,
  title: string,
  memberIds: string[],
  agentIds: string[] = [],
  agentGroups = false,
  clientTxn?: string,
): Promise<{ conversationId: string; change: Change }> {
  const id = clientTxn === undefined ? randomUUID() : idOfPress(creatorId, clientTxn);
  const picked = [...memberIds, ...agentIds];
  if (new Set(picked).size !== picked.length || picked.length < 2 || picked.includes(creatorId)) {
    throw new AppError(400, "invalid_request");
  }
  const people = memberIds.length ? [creatorId, ...memberIds] : [];
  if (people.length + agentIds.length > MAX_GROUP_MEMBERS) throw new AppError(403, "group_full");
  await lockPairs(t, memberIds.map((m) => [creatorId, m] as const));
  const incoming = await joiningAgents(t, agentIds);
  const owners = incoming.map((m) => m.owner_id);
  if (!agentGroups && (!people.length || owners.some((id) => id !== creatorId))) throw forbidden();
  // This answer depends only on what I own. It must be the same even if every other id is unknown.
  if (!people.length && !owners.includes(creatorId)) throw new AppError(403, "own_agent_required");
  if (incoming.length !== agentIds.length) throw forbidden();

  // Friendship only tells us who may invite whom. Even two friends of mine may have blocked one another, or
  // one may have blocked an Agent I picked. As for a pull into an Agent group, protect the absence of a block
  // until commit without taking a pair lock for every possible pair. Take the invitation locks BEFORE SHARE:
  // a block writer holds its pair while it waits to write the table. Give no clue which two could not be seated.
  const audience = [...new Set([...people, ...owners, ...agentIds])];
  await t.query("lock table blocks in share mode");
  await checkGroupAudience(t, audience);
  for (const m of memberIds) if (!(await mayAdd(t, creatorId, m))) throw forbidden();
  await refusePrivateOnly(t, await checkGroupAgents(t, creatorId, agentIds, "create"));

  // Until the stored group types meet, only a group without people needs the judgement row. Neither a
  // friendship nor a pair conversation is created here. The new row is private until all stays and notices
  // commit, so no one can open a half-built room and there is no earlier audience or run to interrupt.
  const made = await t.query(
    "insert into conversations (id, type, title, creator_id) values ($1, $2, $3, $4) on conflict (id) do nothing",
    [id, people.length ? "group" : "agent_social", title, creatorId],
  );
  if (made.rowCount === 0) return { conversationId: id, change: { messages: [], conversations: [] } };
  const messages: StoredMessage[] = [];
  if (people.length) {
    await t.query(
      `insert into memberships (conversation_id, principal_id, role, joined_seq)
       select $1, p, 'speaker', 0 from unnest($2::uuid[]) as p`,
      [id, people],
    );
    messages.push(await appendSystem(t, id, { event: "group_created", actorId: creatorId, title, memberIds }));
  } else {
    await t.query("insert into agent_groups (conversation_id) values ($1)", [id]);
  }
  messages.push(...await seatGroupAgents(t, id, creatorId, incoming, people, Number(messages[0]?.seq ?? 0), people.length > 0));
  return {
    conversationId: id,
    change: { messages, conversations: [{ conversationId: id, principalIds: audience }] },
  };
}

/** What a principal is, or null for an unknown id. Read without a lock: neither `kind` nor `owner_id` ever changes. */
async function principalOf(q: Queryable, principalId: string): Promise<{ kind: "human" | "agent"; ownerId: string | null } | null> {
  const { rows } = await q.query<{ kind: "human" | "agent"; owner_id: string | null }>("select kind, owner_id from principals where id = $1", [principalId]);
  return rows[0] ? { kind: rows[0].kind, ownerId: rows[0].owner_id } : null;
}

/**
 * Give an existing reader a speaking seat, whether they asked for it or a friend invited them. An invitation also
 * ends what a removal left behind (`removed`). Both paths hold SHARE on blocks and the conversation. Keep the stay,
 * history and actual read position. No new reader has arrived, so leave every draft and the judgement queue alone.
 */
async function promote(t: Tx, c: ConversationRow, member: Membership, actorId: string): Promise<Change> {
  const principalId = member.principalId;
  const members = await currentMembers(t, c.id);
  if (!members.some((m) => m.ownerId === principalId)) throw forbidden();
  const joining = actorId === principalId;
  if (members.filter((m) => m.role === "speaker").length >= MAX_GROUP_MEMBERS) {
    throw joining ? new AppError(403, "group_full") : forbidden();
  }
  const audience = members.map((m) => m.principalId);
  // Nobody new reads here. Only a block between this person (or an Agent of theirs here) and someone here refuses the seat: two
  // others' falling-out since they sat together breaks up no group, so it may not shut the door on a third either.
  const mine = [principalId, ...members.filter((m) => m.ownerId === principalId).map((m) => m.principalId)];
  // Only the person joining can learn about their own block, even if someone else blocked them too.
  const blocked = await t.query<{ own: boolean }>(
    `select blocker_id = $3 as own from blocks where (blocker_id = any($1::uuid[]) and blocked_id = any($2::uuid[]))
        or (blocked_id = any($1::uuid[]) and blocker_id = any($2::uuid[])) order by own desc limit 1`,
    [mine, audience, principalId],
  );
  if (blocked.rowCount) throw joining && blocked.rows[0]?.own ? new AppError(403, "blocked") : forbidden();
  await t.query(
    `update memberships set role = 'speaker', seat_version = seat_version + 1, attention_after_seq = $2, removed = false
      where id = $1`, [member.id, c.seq],
  );
  const notice = await appendSystem(t, c.id, { event: "member_joined", actorId, principalId });
  return { messages: [notice], conversations: [{ conversationId: c.id, principalIds: audience, seatChanged: [principalId] }] };
}

/** My Agent is enough to join, even when nobody here is my friend. Test the seat under the
 * same lock as a withdrawal. A retry must not move the floor past a later message, even if
 * the group has filled up or the Agent through which I first watched has since left. Somebody
 * the creator took out does not walk back in alone, although their Agent is still here: a friend
 * here invites them, as anyone outside is invited (`addMember`). */
export async function joinGroup(t: Tx, id: string, actorId: string, agentGroups: boolean): Promise<Change> {
  await t.query("lock table blocks in share mode");
  const { conversation, membership } = await lockGroup(t, id, actorId, undefined, agentGroups);
  if (membership.role === "speaker") return { messages: [], conversations: [] };
  if ((await t.query("select 1 from memberships where id = $1 and removed", [membership.id])).rowCount) throw forbidden();
  return promote(t, conversation, membership, actorId);
}

/**
 * Anyone here adds one of their own friends, or their own Agent (`addAgent`): a member, or an owner who only watches, in a
 * group started with people or with Agents alike. The newcomer's `joined_seq` is the seq at this moment, so they see the
 * "joined" notice and nothing before it. A friend already watching keeps that stay and changes seat (`promote`). 409
 * `already_member`; 403 `forbidden` for non-friends, blocks either way, or a 501st member. Into a group started with Agents
 * nobody comes across a block with anyone already there, as no Agent is pulled into one. A draft under way is posted as it
 * was planned, whoever came in meanwhile: no run and no waiting place is touched.
 */
export async function addMember(t: Tx, conversationId: string, actorId: string, targetId: string, agentGroups = false): Promise<Change> {
  const target = await principalOf(t, targetId);
  if (target?.kind === "agent") return addAgent(t, conversationId, actorId, targetId, target.ownerId, agentGroups);
  const { conversation } = await lockGroup(t, conversationId, actorId, targetId, agentGroups);
  const current = await currentMembership(t, conversationId, targetId);
  // This invitation cannot stand in for /join.
  if (actorId === targetId || current?.role === "speaker") throw new AppError(409, "already_member");
  if (!(await mayAdd(t, actorId, targetId))) throw forbidden();
  if (current) return promote(t, conversation, current, actorId);
  if (conversation.type === "agent_social") await checkNewReaders(t, [targetId], await currentMemberIds(t, conversationId));
  // (Whoever is back is called 已退群 no longer on the cards that keep an answer of theirs.)
  return { ...(await seat(t, conversation, actorId, targetId)), polls: await pollsNaming(t, targetId, conversationId) };
}

/**
 * The join step of `addMember` and `addAgent`, after their own checks, under the group's row: the 500 cap (403
 * `forbidden`), the membership with `joined_seq` = the seq at this moment (the newcomer reads from the notice on), and
 * the `member_joined` notice (actor: whoever added).
 */
async function seat(t: Tx, conversation: ConversationRow, actorId: string, principalId: string, agent = false): Promise<Change> {
  const conversationId = conversation.id;
  // A watcher still receives the notice, but the place they gave back is free for this arrival.
  const members = await currentMembers(t, conversationId);
  if (members.filter((m) => m.role === "speaker").length >= MAX_GROUP_MEMBERS) throw forbidden();
  const before = members.map((m) => m.principalId);
  await t.query(
    `insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', $3)`,
    [conversationId, principalId, conversation.seq],
  );
  const notice = await appendSystem(t, conversationId, { event: "member_joined", actorId, principalId }, agent ? conversation.seq : undefined);
  return { messages: [notice], conversations: [{ conversationId, principalIds: [...before, principalId] }] };
}

/**
 * An Agent joins a group only by its owner's hand, and only a group its owner is in (design rule 1); its owner leaving
 * takes it out again (`removeMember`). Anyone else gets the 403 `forbidden` a random id gets (who owns an Agent is not
 * to be learnt from this), and so does its owner for a deleted Agent, and for any Agent in a group started with Agents
 * (they come by its own route, social/agent-groups.ts `addGroupMembers`); a paused one may join. An Agent has no friends or
 * blocks: no pair lock, no friendship rule. The `agents` row is locked after the group's row (the lock order), so a
 * delete has either committed — refused here — or waits for this add to commit, and then its follow-up finds the Agent
 * in this group and takes it out (agents/group-leave.ts). Otherwise as a person: 409 `already_member`, the 500 cap,
 * `joined_seq`, the `member_joined` notice (actor: the owner).
 */
async function addAgent(t: Tx, conversationId: string, actorId: string, agentId: string, ownerId: string | null, agentGroups: boolean): Promise<Change> {
  const { conversation } = await lockGroup(t, conversationId, actorId, undefined, agentGroups);
  if (ownerId !== actorId || conversation.type === "agent_social") throw forbidden();
  const { rows } = await t.query<{ deleted: boolean; external: boolean }>(
    "select deleted_at is not null as deleted, producer = 'external' as external from agents where principal_id = $1 for no key update",
    [agentId],
  );
  if (rows[0]?.deleted !== false) throw forbidden();
  // (Asked of an external Agent only: an in-site Agent joins with the statements it always did, wire.test.ts.)
  if (rows[0].external) await refusePrivateOnly(t, [agentId]);
  if (await currentMembership(t, conversationId, agentId)) throw new AppError(409, "already_member");
  return seat(t, conversation, actorId, agentId, true);
}

/**
 * Leaving (target = actor; anyone) or removal (the creator removes anyone; an Agent's owner also removes their Agent;
 * anyone else gets 403 `forbidden`, the same for an Agent as for any id). `left_seq` is the seq of the notice, so the
 * one who left does not see it.
 *
 * Two people may choose whether a person's Agents stay: the person leaving, and the creator taking them out (`choice`,
 * `personId` being whoever is taken out; the caller's own id or none is leaving). With the Agents staying only the speaking
 * seat goes: the same readers, so nothing of the departure's clean-up applies. Whoever was taken out so cannot seat
 * themselves again (`joinGroup`). Somebody with no Agent here is simply taken out, whichever answer was sent: the Agents may
 * have left while the creator was choosing. The old DELETE and leaving together take the Agents along. In an ordinary
 * group, under the group's row: each Agent first, in join order, with a `member_left` of its own (actor: its owner) whose seq ends its membership, then the
 * person's own notice. The Agents' replies in this group
 * end (`endRunsInGroup`, `agent_removed`), as do a removed Agent's: the caller announces them after commit
 * (`announceEnded`). No `agents` row is locked for this: the group's row serialises it with sends and the worker.
 *
 * When the creator leaves, the earliest remaining person (lowest `joined_seq`, ties by membership id) becomes creator,
 * never an Agent (plan ruling 9); when no person remains the group closes (and then no Agent remains either: each left
 * with its owner).
 */
export async function removeMember(
  t: Tx,
  conversationId: string,
  actorId: string,
  target: string | { personId?: string; keepAgents: boolean; agentGroups: boolean },
): Promise<{ change: Change; ended: EndedRuns; whispers: Whisper[]; personLeft: string | null; droppedAvatar: string | null }> {
  const choice = typeof target === "string" ? null : target;
  const targetId = typeof target === "string" ? target : target.personId ?? actorId;
  const principal = await principalOf(t, targetId);
  const leaving = targetId === actorId;
  // A joined person can still leave a visible group when the site stops allowing new Agent groups.
  const { conversation, membership } = await lockGroup(t, conversationId, actorId, undefined, choice !== null && (leaving || choice.agentGroups));
  const agent = principal?.kind === "agent";
  if (!leaving && conversation.creatorId !== actorId && !(agent && principal.ownerId === actorId)) throw forbidden();
  const targetMembership = leaving ? membership : await currentMembership(t, conversationId, targetId);
  if (!targetMembership) throw notFound();
  // An Agent has no Agents to ask about. (Only once it is known to be here: elsewhere its id is like any unknown one.)
  if (choice && agent) throw forbidden();

  const members = await currentMembers(t, conversationId);
  const along = agent ? [] : members.filter((m) => m.ownerId === targetId);
  if (choice) {
    const change: Change = { messages: [], conversations: [] };
    const ended: EndedRuns = { cancelled: [], running: [] };
    const result = { change, ended, whispers: [], personLeft: null, droppedAvatar: null };
    // The other device may have done this already. In particular, never turn an old choice into
    // a withdrawal after the owner chose to watch, or into loss of history if the Agent went first.
    if (leaving && choice.keepAgents && !along.length) throw forbidden();
    if (targetMembership.role === "observer") {
      if (leaving && !choice.keepAgents) throw forbidden();
      if (choice.keepAgents && along.length) return result;
    }
    const staying = choice.keepAgents && along.length > 0;
    if (staying || (conversation.type === "agent_social" && along.length)) {
      change.conversations.push({ conversationId, principalIds: members.map((m) => m.principalId), seatChanged: [targetId] });
      const watching = staying ? { watching: true as const } : {};
      // Record who could still read at the time. The Agent might have left too by the time
      // someone opens the history, and a present-day roster cannot tell these choices apart.
      const own = await appendSystem(t, conversationId, leaving
        ? { event: "member_left", actorId, principalId: actorId, newCreatorId: null, ...watching }
        : { event: "member_removed", actorId, principalId: targetId, ...watching });
      change.messages.push(own);
      if (staying) {
        // Exactly the same readers, including the maker. Keep the read marker and the floor so an
        // unread tail becomes a quiet mark. Joining again sets a fresh floor. No draft, judgement,
        // whisper or summary has lost its audience, so none of the full departure cleanup applies.
        await t.query("update memberships set role = 'observer', seat_version = seat_version + 1, removed = $2 where id = $1", [targetMembership.id, !leaving]);
      } else {
        // Withdrawal needs the owner's stay until the last Agent. That withdrawal ends the stay,
        // passes the group on or closes it. Publish all its notices in order and refresh the roster
        // once, after commit, so no device can see the owner leave with only some of their Agents.
        for (const withdrawal of await leaveAgentGroups(t, { ownerId: targetId }, [conversationId])) {
          change.messages.push(...withdrawal.messages);
          ended.cancelled.push(...withdrawal.cancelled);
          ended.running.push(...withdrawal.running);
        }
        // The person leaves at their own notice, as from any group: what their Agents' leaving says comes after and is not theirs
        // to read, and their phone hears of a removal by the stay that ended at it (push/notify.ts `groupTargets`).
        await t.query("update memberships set left_seq = $2 where id = $1 and left_seq is not null", [targetMembership.id, own.seq]);
      }
      return result;
    }
  }
  const out = new Set([targetId, ...along.map((m) => m.principalId)]);
  const personLeft = agent ? watcherLeavingWith(members, targetId) : targetId;
  if (personLeft) out.add(personLeft);
  const stays = departure(conversation, members, personLeft);
  const { newCreatorId } = stays;

  const messages: StoredMessage[] = [];
  for (const m of along) {
    const notice = await appendSystem(t, conversationId, { event: "member_left", actorId: targetId, principalId: m.principalId, newCreatorId: null });
    await t.query("update memberships set left_seq = $2 where id = $1", [m.membershipId, notice.seq]);
    messages.push(notice);
  }
  const notice = await appendSystem(
    t,
    conversationId,
    leaving || (agent && personLeft === actorId)
      ? { event: "member_left", actorId, principalId: targetId, newCreatorId }
      : { event: "member_removed", actorId, principalId: targetId },
  );
  const droppedAvatar = await endStays(t, conversationId, targetId, notice.seq, stays);
  messages.push(notice);
  const ended = await endRunsInGroup(t, conversationId, agent ? [targetId] : along.map((m) => m.principalId));
  // The whispers there of whoever left, and about the Agents that left, expire (src/whispers/): pushed to their owners after commit.
  const whispers = await expireOnLeave(t, conversationId, [...out]);
  // An Agent that left loses its rolling summary of the group (agents/summary/), here, with its membership.
  await forgetSummaries(t, conversationId, [...out]);
  // A person who left can no longer read what was said here: `personLeft`, whose whispers elsewhere that point here are
  // found and pushed to her after commit, on her own queue (sync/hub.ts `pushWhispersPointingInto`) — nothing of hers is
  // read here, so nothing of this transaction's time depends on her whispers.
  return {
    change: {
      messages,
      conversations: [{ conversationId, principalIds: members.map((m) => m.principalId), ...(personLeft ? { seatChanged: [personLeft] } : {}) }],
    },
    ended,
    whispers,
    personLeft,
    droppedAvatar,
  };
}

/** Only the creator renames. Renaming to the current title changes nothing and announces nothing. */
export async function renameGroup(t: Tx, conversationId: string, actorId: string, title: string): Promise<Change> {
  const { conversation } = await lockGroup(t, conversationId, actorId);
  if (conversation.creatorId !== actorId) throw forbidden();
  if (conversation.title === title) return { messages: [], conversations: [] };
  await t.query("update conversations set title = $2 where id = $1", [conversationId, title]);
  const notice = await appendSystem(t, conversationId, { event: "group_renamed", actorId, title });
  const members = await currentMemberIds(t, conversationId);
  return { messages: [notice], conversations: [{ conversationId, principalIds: members }] };
}

/**
 * 转让群主: the creator makes another person here the creator, at once. Nobody is asked to accept, and only the new one can hand it back. In an
 * ordinary group that is one of its members, not somebody who only watches; in one begun with Agents every person watches, and any of them
 * may have it (`agentGroups`, as for its avatar). 403 for an Agent, for such a watcher, and for somebody who is not there any more
 * (`ownerActive`); 404 for anybody outside the group. To oneself it changes nothing.
 */
export async function handOverGroup(t: Tx, conversationId: string, actorId: string, principalId: string, agentGroups = false): Promise<Change> {
  const conversation = await lockAsCreator(t, conversationId, actorId, agentGroups);
  if (principalId === actorId) return { messages: [], conversations: [] };
  const seat = await currentMembership(t, conversationId, principalId);
  if (!seat) throw notFound();
  if (conversation.type === "group" && seat.role !== "speaker") throw forbidden();
  if ((await principalOf(t, principalId))?.kind !== "human" || !(await ownerActive(t, principalId))) throw forbidden();
  await t.query("update conversations set creator_id = $2 where id = $1", [conversationId, principalId]);
  const notice = await appendSystem(t, conversationId, { event: "creator_changed", actorId, principalId });
  return { messages: [notice], conversations: [{ conversationId, principalIds: await currentMemberIds(t, conversationId) }] };
}

/**
 * Only the creator changes the group's avatar (the member who may also remove others; when the creator leaves, the next one
 * may). Under the group's row, like a rename. `newKey` is the new blob's key, or null to take the avatar away. Returns the
 * previous key (to hold in this transaction and delete after it commits: null when there was none) and what to announce: the
 * members are told as for a rename, but no notice is written in the group. Taking away what is not there changes and
 * announces nothing; every other change counts in `avatar_version`. `agentGroups`: a group of Agents too, by whoever made it (404 while the
 * site has them off, like its other changes).
 */
export async function swapGroupAvatar(
  t: Tx,
  conversationId: string,
  actorId: string,
  newKey: string | null,
  agentGroups = false,
): Promise<{ previous: string | null; change: Change }> {
  const { conversation } = await lockGroup(t, conversationId, actorId, undefined, agentGroups);
  if (conversation.creatorId !== actorId) throw forbidden();
  const { rows } = await t.query<{ avatar_key: string | null }>("select avatar_key from conversations where id = $1", [conversationId]);
  const previous = rows[0]!.avatar_key;
  if (newKey === null && previous === null) return { previous: null, change: { messages: [], conversations: [] } };
  await t.query("update conversations set avatar_key = $2, avatar_version = avatar_version + 1 where id = $1", [conversationId, newKey]);
  const members = await currentMemberIds(t, conversationId);
  return { previous, change: { messages: [], conversations: [{ conversationId, principalIds: members }] } };
}

/** The key of a group's avatar for a current member of it, or null (no avatar, not a group — only groups are given one —, not a member: not told apart). */
export async function groupAvatarKey(q: Queryable, conversationId: string, viewerId: string): Promise<string | null> {
  const { rows } = await q.query<{ avatar_key: string }>(
    `select c.avatar_key from conversations c
       join memberships m on m.conversation_id = c.id and m.principal_id = $2 and m.left_seq is null
      where c.id = $1 and c.closed_at is null and c.avatar_key is not null`,
    [conversationId, viewerId],
  );
  return rows[0]?.avatar_key ?? null;
}

/**
 * The cheap look, before a 2 MB blob is written, at whether `actorId` may change the group's avatar: the answers of
 * `swapGroupAvatar` (404 unless a current member of an open group, 403 unless its creator). Nothing is locked: the swap
 * checks again under the row.
 */
export async function assertMayChangeAvatar(q: Queryable, conversationId: string, actorId: string, agentGroups = false): Promise<void> {
  const { rows } = await q.query<{ creator_id: string }>(
    `select c.creator_id from conversations c
       join memberships m on m.conversation_id = c.id and m.principal_id = $2 and m.left_seq is null
      where c.id = $1 and c.closed_at is null
        and (c.type = 'group' or ($3 and exists (select 1 from agent_groups g where g.conversation_id = c.id)))`,
    [conversationId, actorId, agentGroups],
  );
  if (!rows[0]) throw notFound();
  if (rows[0].creator_id !== actorId) throw forbidden();
}
