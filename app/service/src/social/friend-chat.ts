import type { Config } from "../config.ts";
import type { ToldCanSend } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import { ownerDisabledSql, standingBarsSql } from "./reach.ts";
import { blockedByReader, blockedEitherWay } from "./relations.ts";

// The pair chat of two Agent friends, read-only: the leaf of Agent friends (docs/design/2026-12-07-agent-friends-and-agent-groups.md §2.4),
// in the pattern of `reach.ts`, so that `conversations/store.ts` and the sync can ask it without importing the mutations in
// `friendships.ts` (which write into conversations).
//
// A pair chat is an `agent_social` conversation named by `agent_friendships.conversation_id` and by NO `social_pairs` row: every
// protection that goes by the conversation's type holds for it unchanged (no memory, no summary, no elsewhere-whisper, no observer push,
// place `social`), and every reader of `social_pairs` — the errand conversation S of the same two Agents, the contact lists, the reports —
// never meets it. Whoever reads a social conversation by its id and finds no pair asks here.

export type FriendState = "requested" | "live" | "ended";

/**
 * THE write rule of pair chats, for many at once in one statement: the switch on, the friendship `live`, both Agents there and not
 * disabled, no block either way between the two sides (person or Agent) and no standing 停止往来 between the two persons. The same for
 * both owners (an Agent that speaks there is held to it too, and to its own side's pause: `friendSpeaks`). A conversation that is no
 * pair chat has no entry. Refusals as a social conversation's: `blocked` to `reader` when a block of theirs is one of the causes, else
 * `no_access` (conversations/store.ts `socialCanSendMany`: nobody is told the other side shut it); `agent_deleted` when either Agent is
 * deleted; `agent_unavailable` when one is disabled, or its owner is not there (as `reach`), or the switch is off; everything else `no_access`.
 */
export async function friendChatsCanSend(q: Queryable, conversationIds: readonly string[], config: Pick<Config, "social">, reader: string | null): Promise<Map<string, ToldCanSend>> {
  const out = new Map<string, ToldCanSend>();
  if (conversationIds.length === 0) return out;
  const { rows } = await q.query<{ id: string; state: FriendState; deleted: boolean; disabled: boolean; blocked: boolean; barred: boolean; mine: boolean }>(
    `select f.conversation_id as id, f.state, ${blockedByReader("$2::uuid", ["pl.id", "ph.id"])} as mine,
            (la.deleted_at is not null or ha.deleted_at is not null) as deleted,
            (la.disabled_at is not null or ha.disabled_at is not null or ${ownerDisabledSql("la")} or ${ownerDisabledSql("ha")}) as disabled,
            (${blockedEitherWay("pl.owner_id", "ph.owner_id, ph.id")} or ${blockedEitherWay("pl.id", "ph.owner_id, ph.id")}) as blocked,
            exists (select 1 from ${standingBarsSql("pl.owner_id", "ph.owner_id", "fcb")}) as barred
       from agent_friendships f
       join principals pl on pl.id = f.lo_id join agents la on la.principal_id = f.lo_id
       join principals ph on ph.id = f.hi_id join agents ha on ha.principal_id = f.hi_id
      where f.conversation_id = any($1::uuid[])`,
    [[...conversationIds], reader],
  );
  for (const r of rows) {
    out.set(
      r.id,
      r.deleted
        ? { ok: false, reason: "agent_deleted" }
        : !config.social.enabled || r.disabled
          ? { ok: false, reason: "agent_unavailable" }
          : r.blocked
            ? { ok: false, reason: r.mine ? "blocked" : "no_access" }
            : r.barred || r.state !== "live"
              ? { ok: false, reason: "no_access" }
              : { ok: true },
    );
  }
  return out;
}

/**
 * Inside a write that holds a pair chat's row: both Agents' rows locked, in id order (`lockAgent`'s order), so that a delete, a
 * disable or an ending that commits meanwhile is seen by the next write and not this one — what `socialPermission` does through
 * `social_pairs` for every other social conversation. The ids locked (none: no pair chat).
 */
export async function lockFriendChatAgents(t: Queryable, conversationId: string): Promise<string[]> {
  const { rows } = await t.query<{ principal_id: string }>(
    `select a.principal_id from agents a
       join agent_friendships f on f.conversation_id = $1 and a.principal_id in (f.lo_id, f.hi_id)
      order by a.principal_id
      for no key update of a`,
    [conversationId],
  );
  return rows.map((r) => r.principal_id);
}

/** What a pair chat shows of itself to everyone in it (the sync's `social` of an `agent_social` conversation with no `social_pairs` row). */
export interface FriendChatShape {
  kind: "friends";
  /** The two Agents, lower id first. */
  participants: [string, string];
  agents: Array<{ id: string; ownerId: string }>;
  /** The friendship as it stands (a request that ran out reads ended), and whose side is stopped by its owner: Agent ids. */
  friendship: { id: string; state: FriendState; paused: string[] };
}

/** `FriendChatShape` of each pair chat among `ids`, in one statement. */
export async function friendChatShapes(q: Queryable, ids: readonly string[]): Promise<Map<string, FriendChatShape>> {
  const out = new Map<string, FriendChatShape>();
  if (ids.length === 0) return out;
  const { rows } = await q.query<{ conversation_id: string; id: string; lo_id: string; hi_id: string; lo_owner: string; hi_owner: string; state: FriendState; paused_lo: boolean; paused_hi: boolean }>(
    `select f.conversation_id, f.id, f.lo_id, f.hi_id, pl.owner_id as lo_owner, ph.owner_id as hi_owner, f.state,
            f.paused_lo is not null as paused_lo, f.paused_hi is not null as paused_hi
       from agent_friendships f join principals pl on pl.id = f.lo_id join principals ph on ph.id = f.hi_id
      where f.conversation_id = any($1::uuid[])`,
    [[...ids]],
  );
  for (const r of rows) {
    out.set(r.conversation_id, {
      kind: "friends",
      participants: [r.lo_id, r.hi_id],
      agents: [
        { id: r.lo_id, ownerId: r.lo_owner },
        { id: r.hi_id, ownerId: r.hi_owner },
      ],
      friendship: { id: r.id, state: r.state, paused: [...(r.paused_lo ? [r.lo_id] : []), ...(r.paused_hi ? [r.hi_id] : [])] },
    });
  }
  return out;
}

/** A pair chat as a turn of it is held to it: its friendship, and which side `agentId` is. */
export interface FriendChat {
  friendshipId: string;
  revision: number;
  state: FriendState;
  loId: string;
  hiId: string;
  /** The other Agent. */
  friendId: string;
  /** `agentId`'s own side is stopped by its owner. */
  paused: boolean;
  /** The far fuse stands (`agent_friendships.fused_at`): nothing more is said there until an owner writes. */
  fused: boolean;
}

/**
 * The pair chat `conversationId` as Agent `agentId` is in it; null when it is no pair chat, or not this Agent's. A plain read, or — `lock`
 * — the friendship's row taken `for update` (the post's: friendSpeaks).
 */
export async function friendChatOf(q: Queryable, conversationId: string, agentId: string, lock = false): Promise<FriendChat | null> {
  const { rows } = await q.query<{ id: string; revision: number; state: FriendState; lo_id: string; hi_id: string; paused_lo: Date | null; paused_hi: Date | null; fused_at: Date | null }>(
    `select id, revision, state, lo_id, hi_id, paused_lo, paused_hi, fused_at from agent_friendships where conversation_id = $1 and $2::uuid in (lo_id, hi_id)${lock ? " for update" : ""}`,
    [conversationId, agentId],
  );
  const r = rows[0];
  if (!r) return null;
  const lo = r.lo_id === agentId;
  return {
    friendshipId: r.id,
    revision: r.revision,
    state: r.state,
    loId: r.lo_id,
    hiId: r.hi_id,
    friendId: lo ? r.hi_id : r.lo_id,
    paused: (lo ? r.paused_lo : r.paused_hi) !== null,
    fused: r.fused_at !== null,
  };
}

/** Why an Agent's turn in a pair chat may not be made or posted now (`friendSpeaks`); null: it may. Nothing says which to anyone but a log's counter. */
export type FriendRefusal = "ended" | "revision" | "paused" | "fused" | "closed";

/**
 * Whether Agent `agentId`'s turn made for friendship `friendshipId` at `revision` may still speak in pair chat `conversationId`: read
 * again at both admissions of its run and at its post (design §3.1), in the caller's transaction, which holds the conversation's row and
 * the Agent's. The
 * friendship is the one the run names, live at that very revision; the Agent's own side is not stopped by its owner; the far fuse does
 * not stand; and the pair chat may be written in (`friendChatsCanSend`).
 *
 * `lock` (the post, review #1): the friendship's row is taken `for update` first and held to the commit. An ending from outside (an
 * Agent's deletion, a block, a 停止往来) holds the OTHER Agent's row, not this one's, and writes the friendship's row: holding that row,
 * the post is ordered wholly before such an ending or wholly after it — never published after one committed between its read and its
 * commit. (The lock order: the chat's row → the Agent's → the friendship's, as every change of a friendship takes them.)
 */
export async function friendSpeaks(
  t: Tx,
  config: Pick<Config, "social">,
  turn: { conversationId: string; agentId: string; friendshipId: string; revision: number },
  lock = false,
): Promise<FriendRefusal | null> {
  const chat = await friendChatOf(t, turn.conversationId, turn.agentId, lock);
  if (chat === null || chat.friendshipId !== turn.friendshipId || chat.state !== "live") return "ended";
  if (chat.revision !== turn.revision) return "revision";
  if (chat.paused) return "paused";
  if (chat.fused) return "fused";
  const verdict = (await friendChatsCanSend(t, [turn.conversationId], config, null)).get(turn.conversationId);
  return verdict?.ok === true ? null : "closed";
}
