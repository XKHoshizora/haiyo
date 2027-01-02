import { groupsOn, socialCanSendMany, STAY_JOIN, VISIBLE_IN_ORDER_JOIN, VISIBLE_JOIN, visibleAfterSql, type ConversationType } from "../conversations/store.ts";
import type { Config } from "../config.ts";
import { personCloseSql, personSql } from "../errands/store.ts";
import type { ErrandState, Side } from "../errands/types.ts";
import { onSnapshot, tableThere, type Db, type Tx } from "../db.ts";
import { MESSAGE_COLUMNS, removedFileIdsSql, toStored, type MessageRow, type StoredMessage, type WireMessage } from "../messages/model.ts";
import { mentionedIn, readPrincipals, type SyncPrincipal } from "../messages/principals.ts";
import { toWireFor, type ReadConfig } from "../messages/read.ts";
import { friendChatShapes, type FriendChatShape } from "../social/friend-chat.ts";
import { directRefusal, directStandingSql, toldRefusal, type DirectStanding } from "../social/relations.ts";
import { waitingSql, whisperSeenSql, whispersFrom } from "../whispers/store.ts";
import { attentionAfterSql, clearedAtSql, clearedSeqSql, markedUnreadSql, mutedSql, removedSql } from "../conversations/attention.ts";
import { noticeSeenSql, noticeSql, noticeWords, type NoticeRow } from "../conversations/notice.ts";
import { takenOutSql, type TakenOut } from "../conversations/taken-out.ts";
import { offListSeqSql, readingSql, unreadTotalSql, type Reading } from "./unread.ts";
import { wireWhispers, type WireOptions, type WireWhisper } from "../whispers/wire.ts";

/** What sync and catch-up read by: the site models' labels (messages), the site's time zone and `WHISPERS` (whispers). */
export type SyncConfig = ReadConfig & Pick<Config, "siteTimezone" | "whispers" | "social" | "errands">;
const wireOptions = (config: SyncConfig): WireOptions => ({ elsewhereTtlHours: config.whispers.elsewhereTtlHours });

/** How many of the newest visible messages per conversation `GET /api/sync` returns. */
export const SYNC_MESSAGES_PER_CONVERSATION = 30;
/**
 * How many conversations, the pinned and then those with the newest messages, bring that many also in a short sync: more than the first
 * screen of the list shows, and most often the one that is opened next.
 */
export const SYNC_WHOLE_CONVERSATIONS = 20;
/** SQL, membership alias `me`: the caller has pinned the conversation (183; read by name from the row, so this serves on a schema rolled back before it). */
const PINNED = "coalesce((to_jsonb(me) ->> 'pinned')::boolean, false)";
/** At most this many conversations a client names as held in a short sync (they fit into an address). */
export const SYNC_HELD_MAX = 100;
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
  canSend: { ok: true } | { ok: false; reason: "blocked" | "not_friends" | "account_closed" | "account_unavailable" | "closed" | "agent_deleted" | "no_access" | "agent_unavailable" };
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
  /** My own choice, as `muted` is: this chat stands above the others in my list. */
  pinned?: true;
  /** My own mark (标为未读): in my list the chat reads as one with an unread message, until I open it. */
  markedUnread?: true;
  /** I took the chat off my list (不显示该聊天) when it had come to this seq. Only while it is off it: until something is said there, or a notice comes that counts as unread. */
  hiddenSeq?: number;
  /**
   * I cleared the chat up to this seq (清空聊天记录), for good: a client drops what it holds at it and before it. `clearedAt`: when I last did,
   * for what takes no seq and may have come since under the last of it, a whisper of mine. `clearedNewestAt`: when that last one was sent. The
   * chat keeps that place in my list until something is said there again.
   */
  clearedSeq?: number;
  clearedAt?: string;
  clearedNewestAt?: string;
  /** 群公告, for everybody there, whoever joined later and whoever only watches too: the message it was published in, what it says, and whether I have seen it. */
  notice?: { seq: number; text: string; at: string; seen?: true };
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
   * Only when there are any: the conversations of which `messages` holds fewer than SYNC_MESSAGES_PER_CONVERSATION although they have older
   * ones — in a short sync those of which only their row in the list was read; in any, one with a notice among the newest that nobody is sent
   * any more (`toWireForReaders`). Of a conversation not named here fewer than that many are all there are.
   */
  short?: string[];
  /**
   * The caller's own whispers (src/whispers/): every open one, and the answered or expired ones that follow a message
   * `messages` holds (all of a conversation whose messages are all there); only when there are any.
   */
  whispers?: WireWhisper[];
  /**
   * What was removed lately (a sender's recall, an operator's removal) in the caller's conversations, newest first: a client that was
   * away when the removal was pushed drops the copy it holds, however old (`messages` only carries the newest of each conversation).
   * With `files` (ids) the message stays: those files of it were removed.
   */
  removed?: Array<{ conversationId: string; seq: number; recalled?: true; files?: string[] }>;
  /** The groups somebody took the caller out of and they have not said 知道了 to (conversations/taken-out.ts), newest first; only when there are any. */
  takenOut?: TakenOut[];
}

export interface CatchUp {
  /** Per conversation (in request order) the next visible messages after the position, ascending by seq. */
  messages: WireMessage[];
  /** Requested ids the caller is not a current member of — left, removed, never a member or unknown alike. */
  gone: string[];
  /** The 500-message cap cut the response short: ask again with the advanced positions. */
  more: boolean;
  /**
   * Of the conversations the caller cleared (清空聊天记录) past the position asked from: up to which seq, and when they last did, as the entries say
   * it. What follows begins behind it, and a client that did not know takes the jump for that and not for messages it missed. Only when there are any.
   */
  cleared?: Record<string, { seq: number; at?: string }>;
  /**
   * How far each conversation was read (its last seq), for src/mydata/; the route's answer leaves it out. The last of `messages` does not
   * say it: a row this reader is sent nothing of (somebody else's card) was read too.
   */
  readTo?: ReadonlyMap<string, number>;
  /** The caller's own whispers in the conversations caught up: the open ones and those at or after the position; only when there are any. */
  whispers?: WireWhisper[];
}

/**
 * SQL (jsonb): what every member of the social conversation `c` is shown of it: its two participants (lower id first) and the
 * participating Agents with their owners. Nothing owner-only (no `paused`, no `deleted`: attack I12). Null for one with no pair.
 */
const pairSql = `(select jsonb_build_object('participants', jsonb_build_array(sp.a_id, sp.b_id), 'agents',
                     (select jsonb_agg(jsonb_build_object('id', p.id, 'ownerId', p.owner_id) order by p.id)
                        from principals p where p.id in (sp.a_id, sp.b_id) and p.kind = 'agent'))
                from social_pairs sp where sp.conversation_id = c.id)`;

/** The same of the social conversations `ids` that have no pair: asked only when somebody has one. */
async function pairlessShapes(t: Tx, ids: readonly string[]): Promise<Map<string, SyncSocial>> {
  // The pair chat of two Agent friends.
  const out = new Map<string, SyncSocial>(await friendChatShapes(t, ids));
  if (out.size < ids.length) {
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

/** A removal is replayed to a reconnecting client for this long (a client away longer starts from a fresh read anyway), and at most this many. */
const REMOVED_REPLAY_DAYS = 7;
const REMOVED_REPLAY_MAX = 500;

/**
 * SQL (jsonb): the latest removals in `c` that the seat `me` may be told of, each `[seq, recalled, when, files]` (`messages_removed_at`).
 * `files`: null, or the ids of the files taken out of a message that stays — a report closed by a removal while its message is still there
 * (messages/removed.ts `takeOutFiles`; `agent_reports_hidden_at`), left out on a schema from before 185 (during a rollback).
 */
const removalsSql = (files: boolean): string => `(select jsonb_agg(jsonb_build_array(x.seq, x.recalled, x.at, x.files)) from (
              (select m.seq, m.body -> 'recalled' = 'true'::jsonb as recalled, extract(epoch from m.removed_at) as at, null::jsonb as files
                from messages m
               where m.conversation_id = c.id and m.seq > ${visibleAfterSql("me")} and m.removed_at > now() - make_interval(days => ${REMOVED_REPLAY_DAYS})
               order by m.removed_at desc limit ${REMOVED_REPLAY_MAX})${
                 files
                   ? `
              union all
              (select m.seq, false, extract(epoch from max(r.handled_at)), ${removedFileIdsSql("m")}
                from agent_reports r join messages m on m.id = r.message_id
               where r.conversation_id = c.id and r.outcome = 'hidden' and r.handled_at > now() - make_interval(days => ${REMOVED_REPLAY_DAYS})
                 and m.removed_at is null and m.seq > ${visibleAfterSql("me")}
               group by m.id order by max(r.handled_at) desc limit ${REMOVED_REPLAY_MAX})`
                   : ""
               }) x)`;

/** SQL: when the last message that the seat `me` cleared in `c` was sent: the last one somebody said, as the client's list dates a chat, or else the last notice. */
const clearedNewestAtSql = (() => {
  const last = (also: string) => `(select m.created_at from messages m where m.conversation_id = c.id and m.seq > me.joined_seq and m.seq <= ${clearedSeqSql("me")}${also} order by m.seq desc limit 1)`;
  return `case when ${clearedSeqSql("me")} is not null then coalesce(${last(" and m.kind <> 'system'")}, ${last("")}) end`;
})();

/** What stands beside the entries in a full sync: about the caller, not about one conversation. */
interface Mine {
  entries: SyncConversation[];
  unreadTotal: number;
  removed: NonNullable<SyncView["removed"]>;
  /** Whether a whisper was ever written for the caller: with none, none is looked for. */
  whispered: boolean;
  /** `accounts.time_zone` as stored. */
  timeZone: string | null;
  takenOut: TakenOut[];
}

/**
 * The caller's entries for the conversations they are currently in (all of them, or only `onlyId`), in
 * `/api/sync` order: what both `GET /api/sync` and `GET /api/conversations/:id` answer.
 *
 * Everything about a conversation that hangs on nothing but the caller and it is read by one statement, however many there are, and with
 * all of them what the sync says about the caller comes along: everybody asks for this at once when the service was started again, and each
 * statement more is one more trip there and back with one of the pool's connections in hand. What only some conversations need (a social conversation's
 * write rule, an errand's thread) is asked by itself, and only when there is one.
 */
async function readMine(t: Tx, me: string, config: Pick<Config, "whispers" | "social" | "errands">, onlyId: string | null = null): Promise<Mine> {
  const ttlHours = config.whispers.elsewhereTtlHours;
  const all = onlyId === null;
  // On a schema from before the replay's index (during a rollback) there is nothing to replay.
  const replay = all && (await tableThere(t, "messages_removed_at"));
  const replayFiles = replay && (await tableThere(t, "agent_reports_hidden_at"));
  const { rows } = await t.query<{
    total?: string;
    whispered?: boolean;
    time_zone?: string | null;
    taken_out?: TakenOut[] | null;
    id: string | null;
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
    pinned: boolean;
    marked_unread: boolean;
    hidden_seq: string | null;
    cleared_seq: string | null;
    cleared_at: Date | null;
    cleared_newest_at: Date | null;
    notice: NoticeRow | null;
    notice_seen: string;
    reading: Reading | null;
    agent_id: string | null;
    agent_paused: boolean | null;
    agent_deleted: boolean | null;
    gist_at: string | null;
    agent_read_seq: string | null;
    whispers: string;
    members: Array<{ id: string; role: Role }>;
    standing: DirectStanding | null;
    pair: { participants: string[]; agents: SyncSocial["agents"] | null } | null;
    removals: Array<[seq: number, recalled: boolean | null, at: number, files: string[] | null]> | null;
    own_errands: SyncConversation["errands"] | null;
  }>(
    // A direct chat's other party comes from its pair (direct_pairs), the one source the send path uses;
    // only the peer's read marker is read from their membership.
    `with ${all ? `unread as materialized (${unreadTotalSql(config, true)}),` : ""}
     ${
       // Errands (A8b), read only while `ERRANDS.enabled`: the ones asked from each of my own conversations that are still live, oldest first.
       config.errands.enabled
         ? `own as (select e.own_conversation_id, jsonb_agg(jsonb_build_object('id', e.id, 'targetId', e.target_id, 'state', e.state) order by e.created_at, e.id) as errands
                    from errands e where e.owner_id = $1 and e.state in ('drafting', 'holding', 'open') group by 1),`
         : ""
     }
     mine as materialized (
     select c.id, c.type, c.title, c.creator_id,
            case when c.avatar_key is not null then c.avatar_version end as avatar_version,
            c.seq, c.closed_at is not null as closed, c.created_at, me.role, me.read_seq,
            pair.peer_id, peer.read_seq as peer_read_seq,
            case when c.type = 'agent' then (
              select s.upto_seq from conversation_summaries s join principals p on p.id = s.agent_id and p.owner_id = me.principal_id
               where s.agent_id = ac.agent_id and s.conversation_id = c.id and s.from_seq > me.joined_seq and s.from_seq > agm.joined_seq and s.upto_seq > ${visibleAfterSql("me")}
                 and jsonb_path_exists(s.items, '$.*[*].text')
                 and not exists (select 1 from messages reset where reset.conversation_id = c.id and reset.seq >= s.from_seq
                                  and reset.kind = 'system' and reset.body ->> 'event' = 'topic_reset')
            ) end as gist_at,
            ac.agent_id, ag.paused as agent_paused, ag.deleted_at is not null as agent_deleted, agm.read_seq as agent_read_seq,
            me.joined_seq, coalesce((to_jsonb(me) ->> 'seat_version')::integer, 1) as seat_version,
            ${attentionAfterSql("me")} as attention_after_seq, ${mutedSql("me")} as muted, ${PINNED} as pinned, ${removedSql("me")} as removed,
            ${markedUnreadSql("me")} as marked_unread, ${offListSeqSql(config)} as hidden_seq,
            ${clearedSeqSql("me")} as cleared_seq, ${clearedAtSql("me")} as cleared_at, ${clearedNewestAtSql} as cleared_newest_at,
            ${noticeSql("c")} as notice, ${noticeSeenSql("me")} as notice_seen,
            ${all ? "" : `(${readingSql(config)}) as reading,`}
            (select jsonb_agg(jsonb_build_object('id', ms.principal_id, 'role', ms.role) order by ms.joined_seq, ms.id)
               from memberships ms where ms.conversation_id = c.id and ms.left_seq is null) as members,
            case when pair.peer_id is not null then (select to_jsonb(s) from (select ${directStandingSql("$1::uuid", "pair.peer_id")}) s) end as standing,
            case when c.type = 'agent_social' then ${pairSql} end as pair,
            ${replay ? removalsSql(replayFiles) : "null::jsonb"} as removals,
            -- The caller's own whispers there that wait for an answer (open, offering a button; a found-elsewhere one neither
            -- told nor telling, with a hit left to read: whispers/store.ts), and nobody else's (owner_id is the reader).
            (select count(*) from whispers w
              where w.owner_id = $1 and w.conversation_id = c.id and ${waitingSql("w", ttlHours)}
                and ${whisperSeenSql("me")}) as whispers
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
      where me.principal_id = $1 and me.left_seq is null and ($2::uuid is null or me.conversation_id = $2::uuid))
     select mine.*, ${config.errands.enabled ? "own.errands" : "null::jsonb"} as own_errands
            ${
              all
                ? `, unread.total, unread.counts -> mine.id::text as reading, exists (select 1 from whispers w where w.owner_id = $1) as whispered,
            (select to_jsonb(a) ->> 'time_zone' from accounts a where a.principal_id = $1) as time_zone,
            ${takenOutSql("$1::uuid")} as taken_out`
                : ""
            }
       from ${all ? "unread left join mine on true" : "mine"} ${config.errands.enabled ? "left join own on own.own_conversation_id = mine.id" : ""}
      order by mine.created_at, mine.id`,
    [me, onlyId],
  );
  // (Somebody in no conversation is one row with no id: what was read about them alone.)
  const conversations = rows.filter((c): c is typeof c & { id: string } => c.id !== null);
  const socialIds = conversations.filter((c) => c.type === "agent_social").map((c) => c.id);
  const socialOf = new Map<string, SyncSocial>();
  for (const { id, pair } of conversations) if (pair?.agents) socialOf.set(id, { participants: pair.participants, agents: pair.agents });
  const pairless = socialIds.filter((id) => !socialOf.has(id));
  if (pairless.length > 0) for (const [id, shape] of await pairlessShapes(t, pairless)) socialOf.set(id, shape);
  // The write rule's answer for all of them in one statement.
  const socialVerdicts = await socialCanSendMany(t, socialIds, config, me);
  const threads = config.errands.enabled ? await errandThreads(t, me, socialIds, config.errands.lifetimeHours) : new Map<string, NonNullable<SyncConversation["errand"]>>();
  const entries = conversations.map((c): SyncConversation => {
    const thread = threads.get(c.id);
    const own = c.own_errands;
    // (A direct chat with no pair, which cannot happen, shows as refused, never as allowed. A block by the other is not told: `toldRefusal`.)
    const verdict = c.type === "direct" ? (c.standing ? toldRefusal(directRefusal(c.standing)) : "not_friends") : c.agent_deleted ? "agent_deleted" : null;
    const social = c.type === "agent_social" ? socialOf.get(c.id) : undefined;
    const group = c.type === "group" || social?.kind === "group";
    const reading = c.reading;
    const watching = group && c.role === "observer";
    const notice = noticeWords(c.notice);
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
      members: c.members.map((m) => ({ id: m.id, role: m.role, isCreator: c.type === "group" && c.creator_id === m.id })),
      lastSeq: Number(c.seq),
      ...(c.type === "agent" && c.gist_at != null ? { gistAt: Number(c.gist_at) } : {}),
      readSeq: Number(c.read_seq),
      unread: watching ? 0 : reading?.unread ?? 0,
      ...(c.muted ? { muted: true as const, unreadMentions: watching ? 0 : reading?.mentions ?? 0 } : {}),
      ...(c.pinned ? { pinned: true as const } : {}),
      ...(c.marked_unread ? { markedUnread: true as const } : {}),
      ...(c.hidden_seq !== null ? { hiddenSeq: Number(c.hidden_seq) } : {}),
      ...(c.cleared_seq !== null
        ? {
            clearedSeq: Number(c.cleared_seq),
            ...(c.cleared_at ? { clearedAt: c.cleared_at.toISOString() } : {}),
            ...(c.cleared_newest_at ? { clearedNewestAt: c.cleared_newest_at.toISOString() } : {}),
          }
        : {}),
      ...(notice !== null ? { notice: { seq: c.notice!.seq, text: notice, at: new Date(c.notice!.at).toISOString(), ...(Number(c.notice_seen) >= c.notice!.seq ? { seen: true as const } : {}) } } : {}),
      ...(watching ? { watchSeq: reading?.latest ?? 0 } : {}),
      ...(c.type === "direct" && c.peer_read_seq !== null ? { peerReadSeq: Number(c.peer_read_seq) } : {}),
      ...(c.type === "agent" && c.agent_read_seq !== null ? { peerReadSeq: Number(c.agent_read_seq) } : {}),
      ...(Number(c.whispers) > 0 ? { whispers: Number(c.whispers) } : {}),
      ...(thread ? { errand: thread } : {}),
      ...(own ? { errands: own } : {}),
    };
  });
  const removed = conversations
    .flatMap((c) => (c.removals ?? []).map(([seq, recalled, at, files]) => ({ at, entry: { conversationId: c.id, seq, ...(recalled ? { recalled: true as const } : {}), ...(files ? { files } : {}) } })))
    .sort((a, b) => b.at - a.at)
    .slice(0, REMOVED_REPLAY_MAX)
    .map((r) => r.entry);
  return { entries, removed, unreadTotal: Number(rows[0]?.total ?? 0), whispered: rows[0]?.whispered === true, timeZone: rows[0]?.time_zone ?? null, takenOut: rows[0]?.taken_out ?? [] };
}

/**
 * Errands (托办, A8b; README "Errand fields elsewhere"), read only while `ERRANDS.enabled`: of each social conversation S among `ids` that
 * caller `me` OBSERVES as the owner of one of its errand's two sides, its newest errand and where it stands (`errand`). Nobody else is
 * given any. Only open threads expose a consultation. Ending a thread leaves the stored column intact.
 */
async function errandThreads(t: Tx, me: string, ids: readonly string[], lifetimeHours: number): Promise<Map<string, NonNullable<SyncConversation["errand"]>>> {
  const thread = new Map<string, NonNullable<SyncConversation["errand"]>>();
  if (ids.length === 0) return thread;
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
  return thread;
}

/**
 * One conversation as the caller's `/api/sync` shows it, or null unless they are a current member (never,
 * left, removed, unknown alike).
 */
export async function syncConversation(db: Db, me: string, conversationId: string, config: Pick<Config, "whispers" | "social" | "errands">): Promise<SyncConversation | null> {
  return onSnapshot(db, async (t) => (await readMine(t, me, config, conversationId)).entries[0] ?? null);
}

/**
 * Everything the web client loads at start: the caller's current conversations and what they may read of them. `built` (milestone 2,
 * errands/basis.ts; absent: the constants): what of milestone 2's sync fields is sent (S's `consulting`). `timeZone`: the caller's zone as
 * stored, for the route (accounts/zone.ts `noteTimeZone`), never sent.
 *
 * `held`: a short sync, for somebody in many conversations who looks at the first screen of a list and opens one of them: thirty messages
 * of each were six thousand to read, to open and to send before anything was seen. The SYNC_WHOLE_CONVERSATIONS on top of the list (the
 * pinned first, then by their newest message) and those named in `held` (their messages are on the page already, and may have changed) come
 * as ever; of every other what its row in the list is made of, back to what was last said there. The rest is read when it is opened, as any
 * older page is. Without `held`: everything.
 */
export async function syncView(db: Db, me: string, config: SyncConfig, held?: readonly string[]): Promise<SyncView & { timeZone: string | null }> {
  return onSnapshot(db, async (t) => {
    const mine = await readMine(t, me, config);
    const out = mine.entries;

    // (Where the newest message was said by somebody it is all the row needs, and the only one read. After a notice it is not known yet how
    // far back the last said one is. A chat whose newest message I cleared stands where it stood, and nothing of it is read.)
    const recent = await t.query<MessageRow & { whole: boolean; visible_after: string }>(
      `select ${MESSAGE_COLUMNS}, chat.whole, chat.visible_after
         from (
           select me.conversation_id, ${visibleAfterSql("me")} as visible_after, newest.seq, newest.kind,
                  $2::uuid[] is null or me.conversation_id = any($2::uuid[])
                    or row_number() over (order by ${PINNED} desc, newest.created_at desc nulls last, me.conversation_id) <= ${SYNC_WHOLE_CONVERSATIONS} as whole
             from memberships me
             left join lateral (
               select m.seq, m.kind, m.created_at from messages m ${STAY_JOIN}
                where m.conversation_id = me.conversation_id
                order by m.seq desc limit 1
             ) newest on true
            where me.principal_id = $1 and me.left_seq is null
         ) chat
         cross join lateral (
           select m.* from messages m ${STAY_JOIN}
            where m.conversation_id = chat.conversation_id and m.seq > chat.visible_after and m.seq >= case when chat.whole or chat.kind = 'system' then 0 else chat.seq end
            order by m.seq desc limit ${SYNC_MESSAGES_PER_CONVERSATION}
         ) m`,
      [me, held ?? null],
    );
    const recentOf = new Map<string, StoredMessage[]>();
    const visibleAfter = new Map<string, number>();
    const rowOnly = new Set<string>();
    for (const row of recent.rows) {
      const m = toStored(row);
      const list = recentOf.get(m.conversationId) ?? [];
      list.push(m);
      recentOf.set(m.conversationId, list);
      visibleAfter.set(m.conversationId, Number(row.visible_after));
      if (!row.whole) rowOnly.add(m.conversationId);
    }
    for (const list of recentOf.values()) list.sort((x, y) => x.seq - y.seq);
    for (const id of rowOnly) {
      const list = recentOf.get(id)!;
      recentOf.set(id, list.slice(Math.max(0, list.findLastIndex((m) => m.kind !== "system"))));
    }
    const ordered = out.flatMap((c) => recentOf.get(c.id) ?? []);
    // The messages' cards of the same milestone as the entries (S2 fix round 2, #7).
    const messages = await toWireFor(t, me, ordered, config);
    // (By what is sent of each, for that is what the client counts: of thirty read, one that nobody is sent any more leaves twenty-nine.)
    const sent = new Map<string, number>();
    for (const m of messages) sent.set(m.conversationId, (sent.get(m.conversationId) ?? 0) + 1);
    const short = [...recentOf].filter(([id, list]) => (sent.get(id) ?? 0) < SYNC_MESSAGES_PER_CONVERSATION && list[0]!.seq > visibleAfter.get(id)! + 1).map(([id]) => id);
    const isShort = new Set(short);
    // The caller's whispers: open ones, and those that follow a message returned here (of a conversation whose visible
    // messages are all here, every one).
    const whispers = await whispersFrom(
      t,
      me,
      (mine.whispered ? out : []).map((c) => {
        const read = recentOf.get(c.id) ?? [];
        return { conversationId: c.id, seq: read.length < SYNC_MESSAGES_PER_CONVERSATION && !isShort.has(c.id) ? 0 : read[0]!.seq };
      }),
      config.whispers.elsewhereTtlHours,
    );

    const mentioned = new Set<string>([me.toLowerCase()]);
    for (const c of out) for (const m of c.members) mentioned.add(m.id);
    for (const m of messages) for (const id of mentionedIn(m)) mentioned.add(id);
    const principals = await readPrincipals(t, mentioned, { id: me, config });

    return {
      social: { enabled: config.social.enabled, ...(groupsOn(config) ? { groups: true as const } : {}) },
      unreadTotal: mine.unreadTotal,
      conversations: out,
      principals,
      messages,
      ...(short.length > 0 ? { short } : {}),
      ...(whispers.length > 0 ? { whispers: await wireWhispers(t, whispers, wireOptions(config)) } : {}),
      ...(mine.removed.length > 0 ? { removed: mine.removed } : {}),
      ...(mine.takenOut.length > 0 ? { takenOut: mine.takenOut } : {}),
      timeZone: mine.timeZone,
    };
  });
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
    // Which ids the caller is currently in (one index probe per id), and per conversation of those how many
    // visible messages follow the position (counted up to one past the cap: enough to know whether more remain).
    // Nothing more is looked at for the others, so an id you are not in costs the same whether it exists, is
    // busy, or not.
    const backlog = await t.query<{ id: string; missed: string; cleared: string | null; cleared_at: Date | null; whispered: boolean }>(
      `select p.id, missed.n as missed, case when ${clearedSeqSql("me")} > p.after then ${clearedSeqSql("me")} end as cleared, ${clearedAtSql("me")} as cleared_at, exists (select 1 from whispers w where w.owner_id = $1) as whispered
         from unnest($2::uuid[], $3::bigint[]) with ordinality as p (id, after, ord)
         join memberships me on me.conversation_id = p.id and me.principal_id = $1 and me.left_seq is null
         cross join lateral (
           select count(*) as n from (
             select 1 from messages m ${VISIBLE_IN_ORDER_JOIN}
              where m.conversation_id = p.id and m.seq > p.after
              limit $4
           ) x
         ) missed
        order by p.ord`,
      [me, ids, ids.map((id) => positions.get(id)!), CATCHUP_MAX_MESSAGES + 1],
    );
    const mine = backlog.rows.map((r) => ({ id: r.id, missed: Number(r.missed) }));
    const memberOf = new Set(mine.map((r) => r.id));
    const gone = ids.filter((id) => !memberOf.has(id));
    if (mine.length === 0) return { messages: [], gone, more: false };
    // The caller's own whispers there: the open ones, and those at or after the position (made or answered meanwhile).
    const found = await whispersFrom(t, me, (backlog.rows[0]!.whispered ? mine : []).map(({ id }) => ({ conversationId: id, seq: positions.get(id)! })), config.whispers.elsewhereTtlHours);
    const whispers = found.length > 0 ? { whispers: await wireWhispers(t, found, wireOptions(config)) } : {};
    const behind = backlog.rows.flatMap((r) => (r.cleared === null ? [] : [[r.id, { seq: Number(r.cleared), ...(r.cleared_at ? { at: r.cleared_at.toISOString() } : {}) }] as const]));
    const cleared = behind.length > 0 ? { cleared: Object.fromEntries(behind) } : {};
    const take = allot(mine, CATCHUP_MAX_MESSAGES);
    const more = mine.some((b) => b.missed > take.get(b.id)!);
    const wanted = mine.filter((b) => take.get(b.id)! > 0);
    if (wanted.length === 0) return { messages: [], gone, more, ...cleared, ...whispers };

    const { rows } = await t.query<MessageRow>(
      `select ${MESSAGE_COLUMNS}
         from unnest($2::uuid[], $3::bigint[], $4::int[]) with ordinality as p (id, after, take, ord)
         cross join lateral (
           select m.* from messages m ${VISIBLE_JOIN}
            where m.conversation_id = p.id and m.seq > p.after
            order by m.seq limit p.take
         ) m
        order by p.ord, m.seq`,
      [me, wanted.map((b) => b.id), wanted.map((b) => Math.max(positions.get(b.id)!, cleared.cleared?.[b.id]?.seq ?? 0)), wanted.map((b) => take.get(b.id)!)],
    );
    const readTo = new Map(rows.map((r) => [r.conversation_id, Number(r.seq)]));
    return { messages: await toWireFor(t, me, rows.map(toStored), config), gone, more, readTo, ...cleared, ...whispers };
  });
}
