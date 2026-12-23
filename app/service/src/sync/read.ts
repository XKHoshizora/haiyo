import { groupsOn, socialCanSendMany, VISIBLE_JOIN, type ConversationType } from "../conversations/store.ts";
import type { Config } from "../config.ts";
import { personCloseSql, personSql } from "../errands/store.ts";
import type { ErrandState, Side } from "../errands/types.ts";
import { onSnapshot, type Db, type Tx } from "../db.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow, type StoredMessage, type WireMessage } from "../messages/model.ts";
import { mentionedIn, readPrincipals, type SyncPrincipal } from "../messages/principals.ts";
import { toWireFor, type ReadConfig } from "../messages/read.ts";
import { friendChatShapes, type FriendChatShape } from "../social/friend-chat.ts";
import { canDirectSendMany, toldRefusal } from "../social/relations.ts";
import { waitingSql, whispersFrom } from "../whispers/store.ts";
import { attentionAfterSql, mutedSql, removedSql } from "../conversations/attention.ts";
import { readingSql, unreadTotal, type Reading } from "./unread.ts";
import { wireWhispers, type WireOptions, type WireWhisper } from "../whispers/wire.ts";

/** What sync and catch-up read by: the site models' labels (messages), the site's time zone and `WHISPERS` (whispers). */
export type SyncConfig = ReadConfig & Pick<Config, "siteTimezone" | "whispers" | "social" | "errands">;
const wireOptions = (config: SyncConfig): WireOptions => ({ elsewhereTtlHours: config.whispers.elsewhereTtlHours });

/** How many of the newest visible messages per conversation `GET /api/sync` returns. */
export const SYNC_MESSAGES_PER_CONVERSATION = 30;
/** At most this many messages per catch-up response. */
export const CATCHUP_MAX_MESSAGES = 500;
/** At most this many conversations per catch-up request. */
export const CATCHUP_MAX_POSITIONS = 500;

type Role = "speaker" | "observer";

/** What a social conversation (`agent_social`) shows of itself to everyone who is in it. Lane A fills it (A3b). */
export interface SyncSocial {
  /** The two participants (`social_pairs`), lower id first. */
  participants: string[];
  /** The participating Agents and their owners; nothing owner-only (no `paused`, no `deleted`: attack I12). */
  agents: Array<{ id: string; ownerId: string }>;
  /**
   * Agent friends (step A): only on the pair chat of two Agent friends (social/friend-chat.ts) — `kind` `friends`, and its friendship as
   * it stands: live or ended, and whose side its owner stopped (both owners read that in the chat already). Absent on every other
   * social conversation (the errand conversation of the same two Agents included).
   */
  kind?: "friends" | "group";
  paused?: string[];
  friendship?: FriendChatShape["friendship"];
}

export interface SyncConversation {
  id: string;
  type: ConversationType;
  title: string | null;
  /** Groups only: a direct chat has no creator role (and `isCreator` is false for both of its members). */
  creatorId?: string;
  /** Groups with an avatar only: its change counter, for the avatar URL (`GET /api/conversations/:id/avatar?v=`). */
  avatarVersion?: number;
  myRole: Role;
  /** Watching because the group's creator took me out and left my Agents in: an invitation seats me again, not my own joining. */
  removed?: true;
  closed: boolean;
  /** When the conversation was created (ISO 8601): `/api/sync`'s order, and a place for one without messages. */
  createdAt: string;
  /** Direct chats only: the other party, from the pair the conversation belongs to (as the send path). */
  peerId?: string;
  /** Agent conversations only: the Agent (its owner's dedicated conversation has no peer). */
  agentId?: string;
  /** Agent conversations only. */
  agent?: { paused: boolean; deleted: boolean };
  canSend: { ok: true } | { ok: false; reason: "blocked" | "not_friends" | "account_closed" | "closed" | "agent_deleted" | "no_access" | "agent_unavailable" };
  /**
   * Social conversations only (`type` `agent_social`): the participants and their Agents. `myRole` there is `speaker` for a
   * participant and `observer` for a supervising owner.
   */
  social?: SyncSocial;
  members: Array<{ id: string; role: Role; isCreator: boolean }>;
  /** The conversation's last assigned seq (it reveals how much was said, also before the caller joined). */
  lastSeq: number;
  /** Only in the owner's own chat. A place in answered order, never the words of the summary. */
  gistAt?: number;
  readSeq: number;
  /** A group keeps visibility, reading and attention separate. Only a watcher gets the mark (zero when clear). */
  joinedSeq?: number;
  seatVersion?: number;
  attentionAfterSeq?: number;
  watchSeq?: number;
  unread: number;
  muted?: true;
  unreadMentions?: number;
  /** Direct chats: how far the other party has read; Agent conversations: how far the Agent has (it reads when it starts a reply). */
  peerReadSeq?: number;
  /**
   * How many of the caller's own whispers there wait for their answer (src/whispers/: open, and offering a button — one
   * that offers none only tells); only when there are any. Nobody else's are counted.
   */
  whispers?: number;
  /** An open thread can be waiting for an owner’s answer. */
  errand?: {
    id: string;
    state: ErrandState;
    initiatorId: string;
    targetId: string;
    nextSide: Side | null;
    idle: boolean;
    listening: boolean;
    consulting?: Side | null;
    /**
     * P2, an errand to a person only (absent for an Agent's): `targetKind` "person"; A (`ownerId`, `ownerName` as asked); X's name as asked
     * (`agentName`); `expiresAt`, the card's last update + `ERRANDS.lifetimeHours` (null before the post). No `consulting` (one life §6).
     * Shown to A (observer) and to P (a speaker of S, the target owner).
     */
    targetKind?: "person";
    ownerId?: string;
    ownerName?: string;
    agentName?: string;
    expiresAt?: string | null;
    /** One life §6, a person errand only: null while not closed; to A how it closed (errands/store.ts `personCloseSql`), to P `"closed"`. */
    close?: string | null;
  };
  /** Errands (A8b): of an own conversation, to its owner, the errands asked from it that are still live (only while errands are on). */
  errands?: Array<{ id: string; targetId: string; state: "drafting" | "holding" | "open" }>;
}

export interface SyncView {
  /** The number on the app icon: the two numbers of the tab bar together (sync/unread.ts). */
  unreadTotal: number;
  /** The site's Agent social switch (`SOCIAL.enabled`): a client shows nothing of Agent social while it is off. */
  social: { enabled: boolean; groups?: true };
  conversations: SyncConversation[];
  /** Every principal the response mentions: members, the caller, and anyone named in a visible message. */
  principals: SyncPrincipal[];
  /** Per conversation (in `conversations` order) its newest visible messages, ascending by seq. */
  messages: WireMessage[];
  /**
   * The caller's own whispers (src/whispers/): every open one, and the answered or expired ones that follow a message
   * `messages` holds (all of a conversation whose messages are all there); only when there are any.
   */
  whispers?: WireWhisper[];
  /**
   * What was removed lately (a sender's recall, an operator's removal) in the caller's conversations, newest first: a client that was
   * away when the removal was pushed drops the copy it holds, however old (`messages` only carries the newest of each conversation).
   */
  removed?: Array<{ conversationId: string; seq: number; recalled?: true }>;
}

export interface CatchUp {
  /** Per conversation (in request order) the next visible messages after the position, ascending by seq. */
  messages: WireMessage[];
  /** Requested ids the caller is not a current member of — left, removed, never a member or unknown alike. */
  gone: string[];
  /** The 500-message cap cut the response short: ask again with the advanced positions. */
  more: boolean;
  /** The caller's own whispers in the conversations caught up: the open ones and those at or after the position; only when there are any. */
  whispers?: WireWhisper[];
}

/**
 * What every member of a social conversation is shown of it: its two participants (lower id first) and the participating Agents
 * with their owners, for all `ids` in one statement. Nothing owner-only (no `paused`, no `deleted`: attack I12).
 */
async function socialShapes(t: Tx, ids: readonly string[]): Promise<Map<string, SyncSocial>> {
  const out = new Map<string, SyncSocial>();
  if (ids.length === 0) return out;
  const { rows } = await t.query<{ id: string; a_id: string; b_id: string; agent_id: string; owner_id: string }>(
    `select sp.conversation_id as id, sp.a_id, sp.b_id, p.id as agent_id, p.owner_id
       from social_pairs sp join principals p on p.id in (sp.a_id, sp.b_id) and p.kind = 'agent'
      where sp.conversation_id = any($1::uuid[])
      order by sp.conversation_id, p.id`,
    [ids],
  );
  for (const r of rows) {
    const shape = out.get(r.id) ?? { participants: [r.a_id, r.b_id] as [string, string], agents: [] };
    shape.agents.push({ id: r.agent_id, ownerId: r.owner_id });
    out.set(r.id, shape);
  }
  // One with no pair is the pair chat of two Agent friends: read only when one is among them (no statement more for anyone else).
  if (out.size < new Set(ids).size) for (const [id, shape] of await friendChatShapes(t, ids.filter((id) => !out.has(id)))) out.set(id, shape);
  if (out.size < new Set(ids).size) {
    // Preserve the group itself when a person who joined outstays the last Agent. Their
    // speaking row still carries the group into sync, with an empty list of Agents.
    const groups = await t.query<{ id: string; agent: string | null; owner_id: string | null; group_stopped: boolean }>(
      `select g.conversation_id as id, p.id as agent, p.owner_id, m.group_stopped
         from agent_groups g join memberships m on m.conversation_id = g.conversation_id and m.left_seq is null and m.role = 'speaker'
         left join principals p on p.id = m.principal_id and p.kind = 'agent' where g.conversation_id = any($1::uuid[]) order by m.joined_seq, m.id`,
      [ids.filter((id) => !out.has(id))],
    );
    for (const r of groups.rows) {
      const shape: SyncSocial = out.get(r.id) ?? { kind: "group", participants: [], agents: [], paused: [] };
      if (r.agent && r.owner_id) {
        shape.agents.push({ id: r.agent, ownerId: r.owner_id });
        shape.participants.push(r.agent);
        if (r.group_stopped) shape.paused!.push(r.agent);
      }
      out.set(r.id, shape);
    }
  }
  return out;
}

/**
 * The caller's entries for the conversations they are currently in (all of them, or only `onlyId`), in
 * `/api/sync` order: what both `GET /api/sync` and `GET /api/conversations/:id` answer.
 */
async function conversationEntries(t: Tx, me: string, config: Pick<Config, "whispers" | "social" | "errands">, onlyId: string | null = null, counts?: Record<string, Reading>): Promise<SyncConversation[]> {
  const ttlHours = config.whispers.elsewhereTtlHours;
  const conversations = await t.query<{
    id: string;
    type: ConversationType;
    title: string | null;
    creator_id: string;
    avatar_version: number | null;
    seq: string;
    closed: boolean;
    created_at: Date;
    role: Role;
    read_seq: string;
    peer_id: string | null;
    peer_read_seq: string | null;
    joined_seq: string;
    seat_version: number;
    attention_after_seq: string;
    removed: boolean;
    muted: boolean;
    reading: Reading | null;
    agent_id: string | null;
    agent_paused: boolean | null;
    agent_deleted: boolean | null;
    gist_at: string | null;
    agent_read_seq: string | null;
    whispers: string;
  }>(
    // A direct chat's other party comes from its pair (direct_pairs), the one source the send path uses;
    // only the peer's read marker is read from their membership.
    `select c.id, c.type, c.title, c.creator_id,
            case when c.type = 'group' and c.avatar_key is not null then c.avatar_version end as avatar_version,
            c.seq, c.closed_at is not null as closed, c.created_at, me.role, me.read_seq,
            pair.peer_id, peer.read_seq as peer_read_seq,
            case when c.type = 'agent' then (
              select s.upto_seq from conversation_summaries s join principals p on p.id = s.agent_id and p.owner_id = me.principal_id
               where s.agent_id = ac.agent_id and s.conversation_id = c.id and s.from_seq > me.joined_seq and s.from_seq > agm.joined_seq
                 and jsonb_path_exists(s.items, '$.*[*].text')
                 and not exists (select 1 from messages reset where reset.conversation_id = c.id and reset.seq >= s.from_seq
                                  and reset.kind = 'system' and reset.body ->> 'event' = 'topic_reset')
            ) end as gist_at,
            ac.agent_id, ag.paused as agent_paused, ag.deleted_at is not null as agent_deleted, agm.read_seq as agent_read_seq,
            me.joined_seq, coalesce((to_jsonb(me) ->> 'seat_version')::integer, 1) as seat_version,
            ${attentionAfterSql("me")} as attention_after_seq, ${mutedSql("me")} as muted, ${removedSql("me")} as removed,
            ${counts ? "null" : `(${readingSql(config)})`} as reading,
            -- The caller's own whispers there that wait for an answer (open, offering a button; a found-elsewhere one neither
            -- told nor telling, with a hit left to read: whispers/store.ts), and nobody else's (owner_id is the reader).
            (select count(*) from whispers w
              where w.owner_id = $1 and w.conversation_id = c.id and ${waitingSql("w", ttlHours)}
                and w.after_seq >= me.joined_seq) as whispers
       from memberships me
       join conversations c on c.id = me.conversation_id
       left join lateral (
         select case when d.a_id = $1 then d.b_id else d.a_id end as peer_id
           from direct_pairs d where d.conversation_id = c.id
       ) pair on true
       left join memberships peer
         on peer.conversation_id = c.id and peer.principal_id = pair.peer_id and peer.left_seq is null
       left join agent_conversations ac on ac.conversation_id = c.id
       left join agents ag on ag.principal_id = ac.agent_id
       left join memberships agm
         on agm.conversation_id = c.id and agm.principal_id = ac.agent_id and agm.left_seq is null
      where me.principal_id = $1 and me.left_seq is null and ($2::uuid is null or me.conversation_id = $2::uuid)
      order by c.created_at, c.id`,
    [me, onlyId],
  );
  if (conversations.rows.length === 0) return [];

  const members = await t.query<{ conversation_id: string; principal_id: string; role: Role; is_creator: boolean }>(
    `select ms.conversation_id, ms.principal_id, ms.role, (c.type = 'group' and c.creator_id = ms.principal_id) as is_creator
       from memberships me
       join conversations c on c.id = me.conversation_id
       join memberships ms on ms.conversation_id = me.conversation_id and ms.left_seq is null
      where me.principal_id = $1 and me.left_seq is null and ($2::uuid is null or me.conversation_id = $2::uuid)
      order by ms.joined_seq, ms.id`,
    [me, onlyId],
  );
  const membersOf = new Map<string, SyncConversation["members"]>();
  for (const r of members.rows) {
    const list = membersOf.get(r.conversation_id) ?? [];
    list.push({ id: r.principal_id, role: r.role, isCreator: r.is_creator });
    membersOf.set(r.conversation_id, list);
  }

  const verdicts = await canDirectSendMany(
    t,
    me,
    conversations.rows.flatMap((c) => (c.peer_id ? [c.peer_id] : [])),
  );
  /** A direct chat without a verdict (cannot happen) shows as refused, never as allowed. */
  const directVerdict = (peerId: string | null): ReturnType<typeof toldRefusal> => {
    const verdict = peerId ? verdicts.get(peerId) : undefined;
    return verdict === undefined ? "not_friends" : toldRefusal(verdict);
  };
  // A social conversation: who is in it, and the write rule's answer for all of them in one statement (`socialCanSendMany`).
  const socialIds = conversations.rows.filter((c) => c.type === "agent_social").map((c) => c.id);
  const socialOf = await socialShapes(t, socialIds);
  const socialVerdicts = await socialCanSendMany(t, socialIds, config, me);
  const errandsOf = config.errands.enabled ? await errandFields(t, me, conversations.rows.map((c) => c.id), config.errands.lifetimeHours) : { thread: new Map(), own: new Map() };
  return conversations.rows.map((c) => {
    const thread = errandsOf.thread.get(c.id);
    const own = errandsOf.own.get(c.id);
    const verdict = c.type === "direct" ? directVerdict(c.peer_id) : c.agent_deleted ? "agent_deleted" : null;
    const social = c.type === "agent_social" ? socialOf.get(c.id) : undefined;
    const group = c.type === "group" || social?.kind === "group";
    const reading = counts?.[c.id] ?? c.reading;
    const watching = group && c.role === "observer";
    const socialSend = c.type === "agent_social" ? (socialVerdicts.get(c.id) ?? { ok: false as const, reason: "no_access" as const }) : null;
    return {
      id: c.id,
      type: c.type,
      title: c.title,
      ...(group ? { creatorId: c.creator_id, joinedSeq: Number(c.joined_seq), seatVersion: c.seat_version, attentionAfterSeq: Number(c.attention_after_seq) } : {}),
      ...(c.avatar_version !== null ? { avatarVersion: c.avatar_version } : {}),
      myRole: c.role,
      ...(watching && c.removed ? { removed: true as const } : {}),
      closed: c.closed,
      createdAt: c.created_at.toISOString(),
      ...(c.type === "direct" && c.peer_id ? { peerId: c.peer_id } : {}),
      ...(c.type === "agent" && c.agent_id
        ? { agentId: c.agent_id, agent: { paused: c.agent_paused === true, deleted: c.agent_deleted === true } }
        : {}),
      ...(social ? { social } : {}),
      canSend: c.closed ? { ok: false, reason: "closed" } : socialSend ? socialSend : verdict ? { ok: false, reason: verdict } : { ok: true },
      members: membersOf.get(c.id) ?? [],
      lastSeq: Number(c.seq),
      ...(c.type === "agent" && c.gist_at != null ? { gistAt: Number(c.gist_at) } : {}),
      readSeq: Number(c.read_seq),
      unread: watching ? 0 : reading?.unread ?? 0,
      ...(c.muted ? { muted: true as const, unreadMentions: watching ? 0 : reading?.mentions ?? 0 } : {}),
      ...(watching ? { watchSeq: reading?.latest ?? 0 } : {}),
      ...(c.type === "direct" && c.peer_read_seq !== null ? { peerReadSeq: Number(c.peer_read_seq) } : {}),
      ...(c.type === "agent" && c.agent_read_seq !== null ? { peerReadSeq: Number(c.agent_read_seq) } : {}),
      ...(Number(c.whispers) > 0 ? { whispers: Number(c.whispers) } : {}),
      ...(thread ? { errand: thread } : {}),
      ...(own && own.length > 0 ? { errands: own } : {}),
    };
  });
}

/**
 * Errands (托办, A8b; README "Errand fields elsewhere"), read only while `ERRANDS.enabled`: of each social conversation S among `ids` that
 * caller `me` OBSERVES as the owner of one of its errand's two sides, its newest errand and where it stands (`errand`); of each own
 * conversation of `me`'s, the errands asked from it that are still live (`errands`, oldest first). Two statements; nobody else is given
 * Only open threads expose a consultation. Ending a thread leaves the stored column intact.
 */
async function errandFields(
  t: Tx,
  me: string,
  ids: readonly string[],
  lifetimeHours = 0,
): Promise<{ thread: Map<string, NonNullable<SyncConversation["errand"]>>; own: Map<string, NonNullable<SyncConversation["errands"]>> }> {
  const thread = new Map<string, NonNullable<SyncConversation["errand"]>>();
  const own = new Map<string, NonNullable<SyncConversation["errands"]>>();
  if (ids.length === 0) return { thread, own };
  // P2: an errand to a person is shown to its person P too — P is a speaker of S (not an observer) and the errand's target owner. (P2 fix
  // round 1, D: a person errand told by errands/store.ts `personSql`, never by the column `target_kind` — every Agent errand's sync reads
  // this statement, on a schema before 086 too.)
  const threads = await t.query<{
    conversation_id: string;
    id: string;
    state: ErrandState;
    initiator_id: string;
    target_id: string;
    next_side: Side | null;
    idle: boolean;
    listening: boolean;
    consulting?: Side | null;
    person: { ownerId: string; ownerName: string; agentName: string; openedAt: string | null; close: string | null } | null;
  }>(
    `select distinct on (e.conversation_id) e.conversation_id, e.id, e.state, e.initiator_id, e.target_id, e.next_side,
            (e.state = 'open' and e.idle_since is not null) as idle, (e.state = 'done' and coalesce(e.listening_until > now(), false)) as listening, case when e.state = 'open' then e.consulting end as consulting,
            case when ${personSql("e")} then json_build_object('ownerId', e.owner_id, 'ownerName', coalesce(e.owner_name, pa.display_name),
                 'agentName', coalesce(e.initiator_name, px.display_name), 'openedAt', coalesce(e.person_last_at, e.opened_at),
                 'close', ${personCloseSql("e")}) end as person
       from errands e
       join memberships me on me.conversation_id = e.conversation_id and me.principal_id = $1 and me.left_seq is null
            and (me.role = 'observer' or (${personSql("e")} and e.target_id = $1))
       join principals pa on pa.id = e.owner_id
       join principals px on px.id = e.initiator_id
      where e.conversation_id = any($2::uuid[]) and $1 in (e.owner_id, e.target_owner_id)
      order by e.conversation_id, e.created_at desc, e.id desc`,
    [me, ids],
  );
  for (const r of threads.rows) {
    const p = r.person;
    // (A person card reads as it is; the web reads open from `state`, `close` and `expiresAt` — one life §6.)
    const fields = { id: r.id, state: r.state, initiatorId: r.initiator_id, targetId: r.target_id, nextSide: r.next_side, idle: r.idle, listening: r.listening };
    const base = { ...fields, consulting: r.consulting ?? null };
    // P2: a person errand's fields (an Agent's errand: none of them — its field byte for byte as before): `targetKind`, A, X's name as
    // asked, when it expires (one life, 097: the card's last update — `person_last_at`, else the opening's post, read as `openedAt` — +
    // the lifetime). One life §6: no `consulting`; `close` — to A how it closed (errands/store.ts `personCloseSql`), to P only whether
    // it closed (`"closed"`, or null while it is not).
    thread.set(
      r.conversation_id,
      p === null
        ? base
        : {
            ...fields,
            targetKind: "person",
            ownerId: p.ownerId,
            ownerName: p.ownerName,
            agentName: p.agentName,
            expiresAt: p.openedAt === null ? null : new Date(Date.parse(p.openedAt) + lifetimeHours * 3_600_000).toISOString(),
            close: me === p.ownerId ? p.close : p.close === null ? null : "closed",
          },
    );
  }
  const live = await t.query<{ own_conversation_id: string; id: string; target_id: string; state: "drafting" | "holding" | "open" }>(
    `select e.own_conversation_id, e.id, e.target_id, e.state from errands e
      where e.own_conversation_id = any($2::uuid[]) and e.owner_id = $1 and e.state in ('drafting', 'holding', 'open')
      order by e.created_at, e.id`,
    [me, ids],
  );
  for (const r of live.rows) own.set(r.own_conversation_id, [...(own.get(r.own_conversation_id) ?? []), { id: r.id, targetId: r.target_id, state: r.state }]);
  return { thread, own };
}

/**
 * One conversation as the caller's `/api/sync` shows it, or null unless they are a current member (never,
 * left, removed, unknown alike).
 */
export async function syncConversation(db: Db, me: string, conversationId: string, config: Pick<Config, "whispers" | "social" | "errands">): Promise<SyncConversation | null> {
  return onSnapshot(db, async (t) => (await conversationEntries(t, me, config, conversationId))[0] ?? null);
}

/**
 * Everything the web client loads at start: the caller's current conversations and what they may read of them. `built` (milestone 2,
 * errands/basis.ts; absent: the constants): what of milestone 2's sync fields is sent (S's `consulting`).
 */
/** A removal is replayed to a reconnecting client for this long (a client away longer starts from a fresh read anyway), and at most this many. */
const REMOVED_REPLAY_DAYS = 7;
const REMOVED_REPLAY_MAX = 500;

export async function syncView(db: Db, me: string, config: SyncConfig): Promise<SyncView> {
  const view = await onSnapshot(db, async (t) => {
    const counts = await unreadTotal(t, me, config, true);
    const out = await conversationEntries(t, me, config, null, counts.byConversation);

    const recent = await t.query<MessageRow>(
      `select ${MESSAGE_COLUMNS}
         from memberships me
         cross join lateral (
           select m.* from messages m ${VISIBLE_JOIN}
            where m.conversation_id = me.conversation_id
            order by m.seq desc limit ${SYNC_MESSAGES_PER_CONVERSATION}
         ) m
        where me.principal_id = $1 and me.left_seq is null`,
      [me],
    );
    const recentOf = new Map<string, StoredMessage[]>();
    for (const m of recent.rows.map(toStored)) {
      const list = recentOf.get(m.conversationId) ?? [];
      list.push(m);
      recentOf.set(m.conversationId, list);
    }
    const ordered = out.flatMap((c) => (recentOf.get(c.id) ?? []).sort((x, y) => x.seq - y.seq));
    // The messages' cards of the same milestone as the entries (S2 fix round 2, #7).
    const messages = await toWireFor(t, me, ordered, config);
    // The caller's whispers: open ones, and those that follow a message returned here (of a conversation whose visible
    // messages are all here, every one).
    const whispers = await whispersFrom(
      t,
      me,
      out.map((c) => {
        const held = recentOf.get(c.id) ?? [];
        return { conversationId: c.id, seq: held.length < SYNC_MESSAGES_PER_CONVERSATION ? 0 : Math.min(...held.map((m) => m.seq)) };
      }),
      config.whispers.elsewhereTtlHours,
    );

    const mentioned = new Set<string>([me.toLowerCase()]);
    for (const c of out) for (const m of c.members) mentioned.add(m.id);
    for (const m of messages) for (const id of mentionedIn(m)) mentioned.add(id);
    const principals = await readPrincipals(t, mentioned, { id: me, config });

    return {
      social: { enabled: config.social.enabled, ...(groupsOn(config) ? { groups: true as const } : {}) },
      unreadTotal: counts.total,
      conversations: out,
      principals,
      messages,
      ...(whispers.length > 0 ? { whispers: await wireWhispers(t, whispers, wireOptions(config)) } : {}),
    };
  });
  const removed = await recentRemovals(db, me);
  return removed.length > 0 ? { ...view, removed } : view;
}

/**
 * The replay list, read by itself after the snapshot: it tells a client what to drop and decides nothing else, and on a schema from
 * before removals (below migration 150, during a rollback) there is simply nothing to replay.
 */
async function recentRemovals(db: Db, me: string): Promise<NonNullable<SyncView["removed"]>> {
  try {
    const { rows } = await db.query<{ conversation_id: string; seq: string; recalled: boolean | null }>(
      `select m.conversation_id, m.seq::text as seq, m.body -> 'recalled' = 'true'::jsonb as recalled
         from memberships me join messages m on m.conversation_id = me.conversation_id
        where me.principal_id = $1 and me.left_seq is null and m.seq > me.joined_seq
          and m.removed_at > now() - make_interval(days => ${REMOVED_REPLAY_DAYS})
        order by m.removed_at desc limit ${REMOVED_REPLAY_MAX}`,
      [me],
    );
    return rows.map((r) => ({ conversationId: r.conversation_id, seq: Number(r.seq), ...(r.recalled ? { recalled: true as const } : {}) }));
  } catch (err) {
    if ((err as { code?: string }).code === "42703") return [];
    throw err;
  }
}

/**
 * Splits `budget` over the backlogs as evenly as they allow (a conversation with little to send leaves its
 * share to the others), so one busy conversation cannot starve the rest across repeated calls.
 */
function allot(backlogs: Array<{ id: string; missed: number }>, budget: number): Map<string, number> {
  const take = new Map(backlogs.map((b) => [b.id, 0]));
  let active = backlogs.filter((b) => b.missed > 0);
  while (budget > 0 && active.length > 0) {
    const share = Math.max(1, Math.floor(budget / active.length));
    for (const b of active) {
      const n = Math.min(share, b.missed - take.get(b.id)!, budget);
      take.set(b.id, take.get(b.id)! + n);
      budget -= n;
      if (budget === 0) break;
    }
    active = active.filter((b) => take.get(b.id)! < b.missed);
  }
  return take;
}

/**
 * The visible messages after each given position (conversation id, lower-case → last seq the client has),
 * at most 500 in total, each conversation's share a gapless prefix of what it missed. Ids the caller is
 * not a current member of are only listed in `gone`, whatever the reason; conversations the caller is in
 * but sent no position for are not looked at. `built` (errands milestone 2; absent: the constants): which milestone's cards it carries.
 */
export async function catchUp(db: Db, me: string, positions: ReadonlyMap<string, number>, config: SyncConfig): Promise<CatchUp> {
  if (positions.size === 0) return { messages: [], gone: [], more: false };
  const ids = [...positions.keys()];

  return onSnapshot(db, async (t) => {
    // First only which ids the caller is currently in (one index probe per id). Nothing more is looked
    // at for the others, so an id you are not in costs the same whether it exists, is busy, or not.
    const member = await t.query<{ id: string }>(
      `select p.id from unnest($2::uuid[]) as p (id)
         join memberships me on me.conversation_id = p.id and me.principal_id = $1 and me.left_seq is null`,
      [me, ids],
    );
    const memberOf = new Set(member.rows.map((r) => r.id));
    const gone = ids.filter((id) => !memberOf.has(id));
    const memberIds = ids.filter((id) => memberOf.has(id));
    if (memberIds.length === 0) return { messages: [], gone, more: false };
    // The caller's own whispers there: the open ones, and those at or after the position (made or answered meanwhile).
    const found = await whispersFrom(t, me, memberIds.map((id) => ({ conversationId: id, seq: positions.get(id)! })), config.whispers.elsewhereTtlHours);
    const whispers = found.length > 0 ? { whispers: await wireWhispers(t, found, wireOptions(config)) } : {};

    // Per conversation the caller is in: how many visible messages follow the position (counted up to
    // one past the cap: enough to know whether more remain).
    const backlog = await t.query<{ id: string; missed: string }>(
      `select p.id,
              (select count(*) from (
                 select 1 from messages m ${VISIBLE_JOIN}
                  where m.conversation_id = p.id and m.seq > p.after
                  limit $4
              ) x) as missed
         from unnest($2::uuid[], $3::bigint[]) with ordinality as p (id, after, ord)
        order by p.ord`,
      [me, memberIds, memberIds.map((id) => positions.get(id)!), CATCHUP_MAX_MESSAGES + 1],
    );
    const mine = backlog.rows.map((r) => ({ id: r.id, missed: Number(r.missed) }));
    const take = allot(mine, CATCHUP_MAX_MESSAGES);
    const more = mine.some((b) => b.missed > take.get(b.id)!);
    const wanted = mine.filter((b) => take.get(b.id)! > 0);
    if (wanted.length === 0) return { messages: [], gone, more, ...whispers };

    const { rows } = await t.query<MessageRow>(
      `select ${MESSAGE_COLUMNS}
         from unnest($2::uuid[], $3::bigint[], $4::int[]) with ordinality as p (id, after, take, ord)
         cross join lateral (
           select m.* from messages m ${VISIBLE_JOIN}
            where m.conversation_id = p.id and m.seq > p.after
            order by m.seq limit p.take
         ) m
        order by p.ord, m.seq`,
      [me, wanted.map((b) => b.id), wanted.map((b) => positions.get(b.id)!), wanted.map((b) => take.get(b.id)!)],
    );
    return { messages: await toWireFor(t, me, rows.map(toStored), config), gone, more, ...whispers };
  });
}
