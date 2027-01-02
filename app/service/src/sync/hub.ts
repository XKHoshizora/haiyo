import type { WebSocket } from "@fastify/websocket";
import type { FastifyBaseLogger } from "fastify";
import { STREAM_CHARS } from "../../../shared/stream.mjs";
import type { WithExternal } from "../agents/external/authority.ts";
import { runAudience, toldSlotOf, type AskedAnswer, type GroupRunState, type RunAudience, type WireRun } from "../agents/runs.ts";
import type { Activity, Delta } from "../agents/runtime/port.ts";
import type { Config } from "../config.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import { currentMemberIds, currentMembership, peekConversation, visibleAfterSql } from "../conversations/store.ts";
import { takenOutOf } from "../conversations/taken-out.ts";
import type { Db, Queryable } from "../db.ts";
import type { LookState } from "../agents/look-store.ts";
import { closePolls } from "../messages/polls.ts";
import { acknowledgementTxn, MESSAGE_COLUMNS, toStored, type MessageRow, type StoredMessage, type WireMessage } from "../messages/model.ts";
import { hasReceiptUpdate, toWireForReaders, type ReadEvents, type ReadMarker } from "../messages/read.ts";
import { agentKnownSql, handleOf } from "../principals/store.ts";
import { liveSessions } from "../session.ts";
import type { SocialEvents } from "../social/events.ts";
import { lookRevisionSql, lookSeenSql, socialOnSql } from "../social/reach.ts";
import { whispersPointingInto } from "../whispers/store.ts";
import { wireWhispersOf, type WireWhisper } from "../whispers/wire.ts";
import type { TicketOwner } from "./tickets.ts";

/** The key of a principal's own queue of whisper pushes (`pushWhisper`), beside the conversations' (a uuid never starts so). */
const WHISPER_QUEUE = "whispers:";
/**
 * The states in which a `found_elsewhere` whisper no longer reads open for good (whispers/wire.ts `foundView`): delivered so,
 * its failed told reply's slot follows (`pushWhisperNow`). Not `telling`: then its latest reply there is that told reply,
 * under way, whose own deliveries say so.
 */
const ENDED: ReadonlySet<string> = new Set(["told", "declined", "expired"]);
/** The states a run ends in. */
const RUN_OVER: ReadonlySet<WireRun["status"]> = new Set(["done", "failed", "stopped", "cancelled"]);
/** Errands: the system events of an errand's cards and lines, pushed again to an open page when published again (`pushCharged`). */
const ERRAND_EVENTS: ReadonlySet<string> = new Set(["errand", "errand_line", "errand_received", "errand_vault"]);
/** Per connected (lower-cased) person a look change concerns, the revision of the look they may see (0: none): `Hub.lookAudience`. */
export type LookAudience = ReadonlyMap<string, number>;
type LookAudienceRow = { recipient: string; version: number; handle: string; name: string; look: number };
/** A principal's 6th socket closes its oldest. */
export const MAX_SOCKETS_PER_PRINCIPAL = 5;
/** WebSocket-level ping interval; a socket that has not answered the previous ping by the next one is dropped. */
export const HEARTBEAT_MS = 30_000;
/** Conversations whose highest announced read marker the hub remembers (`Hub.announcedReads`). */
const READ_GUARD_CONVERSATIONS = 5_000;
/**
 * How many pages a second may come back after the service was started again without a queue for its ten database connections: on a busy
 * machine sixty at once took a little over three seconds (docs/status/2026-12-23-load.md).
 */
export const RETURNS_PER_SECOND = 20;
/** However many there are, no page is asked to wait longer than this for its turn. */
export const GOODBYE_SPREAD_MAX_MS = 60_000;
/** Over how long `pages` pages are to spread their return. */
export const goodbyeSpreadMs = (pages: number): number => Math.min(GOODBYE_SPREAD_MAX_MS, Math.ceil((pages * 1000) / RETURNS_PER_SECOND));
/** A socket with this much unsent data cannot keep up; it is closed and its client catches up instead. */
export const MAX_BUFFERED_BYTES = 1024 * 1024;
/** At most this many messages of one conversation go out in one fan-out step; older ones are left to catch-up. */
const FANOUT_MAX_RANGE = 200;
/** How many conversations' "last pushed seq" are remembered (least recently active forgotten first). */
const REMEMBERED_CONVERSATIONS = 10_000;

export const CLOSE_CODES = {
  /** Sign-out, password reset, or the session expired. */
  sessionEnded: 4001,
  /** The principal opened a sixth socket; this was the oldest. */
  replaced: 4002,
  /** The client did not read its pushes fast enough. */
  tooSlow: 4003,
  /** A binary frame (the protocol is JSON text). */
  unsupportedData: 1003,
  /** A frame over this route's limit, where the plugin's own limit is another route's (sync/ws.ts `OtherSocket`): `ws`'s own code for it. */
  messageTooBig: 1009,
  /** The server could not confirm the session. */
  internalError: 1011,
  /** The service stops, to be started again (`Hub.goodbye`). The reason is a number: over how many milliseconds the pages spread their return. */
  restarting: 1012,
} as const;

/** Everything the server ever sends on a socket. */
/** Never an Activity: tool activities are delivered to the other members too. A null place takes away the
 * provisional line only; the last successful one still belongs to the conversation. */
type GistActivity = { activity: "gist" | null; gistAt: number | null };

export type PushEvent =
  | { type: "message"; message: WireMessage; cardUpdate?: true }
  | { type: "conversation"; id: string }
  // `takenOut`: somebody else took you out and you have not said 知道了 yet (conversations/taken-out.ts). Without it there is nothing to say.
  | { type: "gone"; id: string; takenOut?: { title: string | null } }
  | { type: "social" }
  | { type: "agent"; id: string }
  // `lookRevision`: the revision of an Agent's look this recipient may see. On an avatar, name or handle change only when > 0 (absent: 0);
  // on a look change (`pushLookChanged`) when what you may see changed, 0 included (none for you now: close any viewer).
  | { type: "principal"; id: string; avatarVersion: number; handle: string; displayName: string; lookRevision?: number }
  // For a former viewer: a withdrawal alone. Knowing the id once gives no access to a later rename or avatar.
  | { type: "principal"; id: string; lookRevision: 0; avatarVersion?: never; handle?: never; displayName?: never }
  // 备注名: the recipient's own private name for principal `id` changed (null: removed) — to its owner's sockets alone, never anyone else's.
  | { type: "remark"; id: string; remark: string | null }
  // An Agent's own conversation: to its owner. `activity`: what its running reply's tool is doing (`pushActivity`). `after`, of a
  // running one: its message, when it is posted, has a seq above this one.
  | { type: "run"; conversationId: string; run: WireRun; activity?: Activity | "gist" | null; gistAt?: number | null; progress?: number; after?: number }
  // A group: to the Agent's owner, and what every other current member is told of it. `answer` (`after` with a stopped one): to whoever asked for
  // the reply in their chat with somebody else's Agent, who may stop it.
  | { type: "run"; conversationId: string; agentId: string; run: WireRun; activity?: Activity | null; progress?: number; after?: number }
  | { type: "run"; conversationId: string; agentId: string; state: GroupRunState; answer?: AskedAnswer; after?: number; activity?: Activity | null; progress?: number }
  | ({ type: "delta"; conversationId: string; runId: string } & Delta)
  | { type: "read"; conversationId: string; principalId: string; seq: number }
  // A whisper of yours, made or changed (answered, expired): to its owner only.
  | { type: "whisper"; whisper: WireWhisper }
  // The timers of a conversation changed (set, moved on, stopped): to whoever sees them there now — refetch them (agents/timers/announce.ts).
  | { type: "timers"; conversationId: string }
  // What your Agents may tell your friends changed behind your memory page (memory/coverage.ts, agents/tell/untell.ts): to you alone — refetch it.
  | { type: "memory" }
  // A message its sender or an operator removed: to every current member connected now; the client drops its words and quotes of it.
  // With `files` (ids) the message stays and those files of it are gone.
  | { type: "removed"; conversationId: string; seq: number; recalled?: true; files?: string[] }
  // Is this page in front (`Hub.inFront`)? It answers with the same `ref`.
  | { type: "front"; ref: string }
  | { type: "pong" };

/** A reply being written in an Agent's own conversation, as a page of its owner's that was there all along holds it (`Hub.writing`). */
interface Writing {
  readonly ownerId: string;
  /** Its `run` as last delivered: what its tool does with it, and `after`. */
  run: Extract<PushEvent, { type: "run"; agentId?: never }>;
  /** What of its words and thinking was delivered since they last began, each at most one character more than a page keeps. */
  text: string;
  reasoning: string;
  /** The newest delivered piece's: no once the reply was interrupted. */
  wanted?: () => boolean;
}

export interface Connection {
  readonly ws: WebSocket;
  readonly principalId: string;
  readonly sessionId: string;
  /** Answered the last WebSocket ping. */
  alive: boolean;
}

/** One unit of delivery work for a conversation; a conversation's tasks run strictly one after another. */
type Task =
  | { kind: "choices"; ids: string[] }
  | { kind: "polls" }
  | { kind: "messages"; fromSeq: number; toSeq: number }
  | { kind: "membership"; principalIds: string[]; seatChanged: string[] }
  | { kind: "read"; marker: ReadMarker }
  | { kind: "push"; principalId: string; event: PushEvent; wanted?: () => boolean }
  /**
   * The Agent's reply at `seq`, again, to `principalId` (its run's owner) once its run is charged. `done` (`pushNoticeAgain`): told once
   * the task has run to its end (true) — rendered and sent, or nothing to send — or did not (false: its render failed, or the hub stopped
   * before it ran).
   */
  | { kind: "charged"; principalId: string; seq: number; done?: (completed: boolean) => void }
  /** Whisper `whisperId` of `principalId`'s, as it is when delivered (`pushWhisper`). */
  | { kind: "whisper"; principalId: string; whisperId: string }
  /** The reply being written in the conversation, to the one page that has just come (`confirmSession`). */
  | { kind: "writing"; conn: Connection }
  /** `principalId`'s whispers that point into `conversationId`, found and pushed when delivered (`pushWhispersPointingInto`). */
  | { kind: "pointing"; principalId: string; conversationId: string }
  /**
   * Run `runId` of the conversation: `run` to the owner its row names (none: the owner is not told), its state to a
   * group's others. `activity` (`pushActivity`): what its tool is doing, with both — dropped if `wanted` says no by then.
   * `ownerOnly` (`pushRunToOwner`): to none of the others; `retry` (`pushRetry`): of them to whoever asked for it alone.
   */
  | { kind: "run"; conversationId: string; runId: string; run: WireRun | null; activity?: Activity | null; progress?: number; wanted?: () => boolean; ownerOnly?: true; retry?: true; gist?: GistActivity };

interface Queue {
  tasks: Task[];
  running: boolean;
}

export interface HubDeps {
  db: Db;
  /**
   * The site models' labels, read when a message is rendered (`via`); the site's time zone and `WHISPERS`, a whisper's copy; the
   * external seam, so that a run's push tells its members what `groupRuns` answers them.
   */
  config: Pick<Config, "siteModels" | "siteTimezone" | "whispers" | "social"> & Partial<Pick<Config, "chatChoices">> & WithExternal;
  conversations: ConversationEvents;
  social: SocialEvents;
  reads: ReadEvents;
  log: Pick<FastifyBaseLogger, "error">;
}

/**
 * The in-process registry of open sockets and the delivery of push events to them. Single instance only:
 * a second process would neither see these sockets nor receive these events (see README).
 *
 * Every conversation event is delivered through that conversation's queue, so each socket receives one
 * conversation's events in commit order. Every decision about who receives what is made against the
 * database when the event is delivered, never from a cached member list:
 * - messages: rendered per reader with `toWireForReaders`, which shows a message (and its quote) only to
 *   readers who can see it now, and an Agent's reasoning in a group, and `via`, only to that Agent's owner; an Agent's
 *   reply goes once more to its run's owner when that run has been charged (`pushChargedReply`), so that it carries its
 *   `via`;
 * - membership changes: `conversation` to the affected principals who are current members now, `gone`
 *   to those who are not (more than once, when a change announced before they left is delivered after
 *   it) — so after `gone` nothing more of that conversation reaches them until they are added again, except
 *   the `run` of a reply of their own Agent there (below), so that its end reaches them;
 * - read markers: the reader's own sockets everywhere, a peer's only in direct chats or for an Agent reading its owner's chat;
 * - a reply's progress (`run`, `delta`), in order with the conversation's messages: `delta` to the Agent's owner only;
 *   `run` to the owner the run's row names (also after they left a group), and in a group also its state
 *   (`replying` / `unavailable` / null) to every other current member, read once per delivery whatever their number
 *   (`announceRun`); what its tool is doing (`pushActivity`) with both, as a kind only. A page that comes while a reply is
 *   written in an Agent's own conversation is sent what is written so far (`writing`), its owner's alone;
 * - a whisper (`pushWhisper`): to its owner only, as it is when delivered (whispers/wire.ts `wireWhispers`: a
 *   `found_elsewhere` one's state derived then, its hits read as she may read them then), on a queue of that owner's
 *   whispers alone; and, after each delivery of a run that tells one (`告诉他们`'s told reply, `agent_runs.whisper_id`),
 *   that whisper too — so every change of a told reply (queued, running, ended, posted or not) reaches its owner's view of
 *   the whisper, without anything being written to the whisper itself. A `found_elsewhere` whisper delivered no longer
 *   reading open — whatever ended it: 不用, its day, its last hit lost to a leaving, told — is followed by its failed told
 *   reply's slot (`ENDED`), read there and pushed as it is on the group's queue, so 重试 goes at once (fix round 4).
 */
export class Hub {
  /** Open connections per principal, oldest first. */
  private readonly byPrincipal = new Map<string, Connection[]>();
  private readonly bySession = new Map<string, Set<Connection>>();
  /** The probes under way (`probe`), by session: one at a time each. */
  private readonly probes = new Map<string, Promise<boolean | null>>();
  /** The questions whether a page is in front (`inFront`), likewise, and to whom each was put. */
  private readonly fronts = new Map<string, Promise<boolean | null>>();
  private readonly asked = new Map<Connection, { ref: string; answered: (front: boolean) => void }>();
  private questions = 0;
  private readonly queues = new Map<string, Queue>();
  /** The last seq fanned out per conversation. */
  private readonly fanned = new Map<string, number>();
  /**
   * The reply being written in each Agent's own conversation (one at a time: migration 016), for a page that comes meanwhile
   * (`tellWriting`). In this memory only, never stored nor logged; brought up to date as things are DELIVERED, never when they are queued, so
   * it is what a page that was there all along holds. Its words begin anew where that page's do: at a `reset`, and once they are posted
   * ahead of a tool. It goes when the reply is posted, when its run ends, and when another run waits or writes there (of an attempt that
   * failed and is made again nobody is told the end).
   */
  private readonly writing = new Map<string, Writing>();
  /**
   * The highest read marker announced so far, per conversation and (lower-cased) principal, so that what is pushed for one
   * reader only ever moves forward. Bounded: at most `READ_GUARD_CONVERSATIONS` conversations, the oldest dropped first (a
   * dropped one lets a very late, lower announcement through once, nothing worse). In this process only (see below).
   */
  private readonly announcedReads = new Map<string, Map<string, number>>();
  /**
   * Per connected (lower-cased) principal, the (lower-cased) Agents whose look they were served (`noteLookOpened`). Bounded by the
   * sockets: a principal's entry goes with their last one (`forget`).
   */
  private readonly lookOpened = new Map<string, Set<string>>();
  private readonly unsubscribe: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly polls = new Map<string, { ids: Set<string>; timer: NodeJS.Timeout }>();
  private stopped = false;

  constructor(private readonly deps: HubDeps) {}

  /** Subscribes to the event registries and starts the heartbeat (unless `heartbeat` is false: `tick` then runs by hand). */
  start({ heartbeat = true }: { heartbeat?: boolean } = {}): void {
    const { conversations, social, reads, log } = this.deps;
    this.unsubscribe.push(
      conversations.onMessages((messages) => this.onMessages(messages)),
      conversations.onPollChanged((room, id) => this.pollChanged(room, id)),
      conversations.onMembershipChanged((id, principalIds, seatChanged) => {
        this.announcedReads.delete(id.toLowerCase()); // (A member who comes back starts a marker of their own at 0.)
        this.enqueue(id, { kind: "membership", principalIds, seatChanged });
      }),
      reads.onRead((marker) => this.onRead(marker)),
      social.on((principalIds) => {
        for (const id of new Set(principalIds)) this.push(id, { type: "social" });
      }),
    );
    if (!heartbeat) return;
    this.timer = setInterval(() => void this.tick().catch((err) => log.error({ err }, "realtime heartbeat failed")), HEARTBEAT_MS);
    this.timer.unref();
  }

  // Test seam: Observe whether teardown stopped the heartbeat.
  get beating(): boolean {
    return this.timer !== null;
  }

  // Test seam: Wait for outstanding deliveries before assertions and database teardown.
  async idle(): Promise<void> {
    while (!this.stopped && this.queues.size > 0) await new Promise<void>((r) => setImmediate(r));
  }

  stop(): void {
    this.stopped = true;
    this.writing.clear();
    for (const { timer } of this.polls.values()) clearTimeout(timer);
    this.polls.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const off of this.unsubscribe.splice(0)) off();
    // A push waited on that will never run now (`pushNoticeAgain`) is told so at once: not complete.
    for (const queue of this.queues.values()) for (const task of queue.tasks.splice(0)) if (task.kind === "charged") task.done?.(false);
  }

  /** Tells each of `principalIds` that the timers of `conversationId` changed: refetch them (agents/timers/announce.ts says to whom). */
  pushTimers(principalIds: readonly string[], conversationId: string): void {
    for (const id of new Set(principalIds)) this.push(id, { type: "timers", conversationId });
  }

  /** Tells `ownerId`'s own sockets that what their Agents may tell their friends changed: an open memory page reads itself again. */
  pushMemory(ownerId: string): void {
    this.push(ownerId, { type: "memory" });
  }

  /** Tells `principalId`'s sockets that Agent `agentId` changed (config, pause, delete, avatar): refetch it. */
  pushAgentChanged(principalId: string, agentId: string): void {
    this.push(principalId, { type: "agent", id: agentId });
  }

  /**
   * After a committed removal of a message (src/admin/commands/reports.ts `message.hide`): every member connected now who could see it is told the
   * conversation and the seq — a message already delivered is never sent again (`fanOut`), so this is how a copy held anywhere loses its
   * words, and every quote of it. `files`: those files of it are gone, and nothing else. Never throws: the removal is committed; a client not
   * connected reads it removed when it reads again. The group's notice (群公告) is known to whoever joined later too: everybody there is told of
   * the group again when it was that one.
   */
  async pushRemoved(conversationId: string, seq: number, { recalled = false, files }: { recalled?: boolean; files?: string[] } = {}): Promise<void> {
    try {
      // Only those who could see it (the visibility rule: a membership now, begun before it, that did not clear it); one who joined after never had it.
      const { rows } = await this.deps.db.query<{ principal_id: string; saw: boolean; notice: boolean }>(
        `select ms.principal_id, ${visibleAfterSql("ms")} < $2 as saw, coalesce((to_jsonb(c) ->> 'notice_seq')::bigint = $2, false) as notice
           from memberships ms join conversations c on c.id = ms.conversation_id where ms.conversation_id = $1 and ms.left_seq is null`,
        [conversationId, seq],
      );
      if (rows[0]?.notice) for (const id of this.connectedAmong(rows.map((r) => r.principal_id))) this.push(id, { type: "conversation", id: conversationId });
      for (const id of this.connectedAmong(rows.filter((r) => r.saw).map((r) => r.principal_id))) {
        this.push(id, { type: "removed", conversationId, seq, ...(recalled ? { recalled: true as const } : {}), ...(files ? { files } : {}) });
        // A whisper elsewhere holds only a reference, but its owner may still have the excerpt open.
        this.pushWhispersPointingInto(id, conversationId);
      }
    } catch (err) {
      this.deps.log.error({ code: (err as { code?: string }).code, conversationId }, "a removal could not be pushed");
    }
  }

  /**
   * After a committed change of `ownerId`'s 备注名 for `targetId` (principals/remarks.ts; null: removed): tells `ownerId`'s own sockets —
   * their other devices, and the one that made it — what it is now. Nobody else is pushed anything of it, ever.
   */
  pushRemark(ownerId: string, targetId: string, remark: string | null): void {
    this.push(ownerId, { type: "remark", id: targetId.toLowerCase(), remark });
  }

  /**
   * After a committed avatar, name or handle change of `principalId`: tells everyone who can see that principal (they themselves,
   * whoever shares a conversation with them now, their friends, and an Agent's owner) the new `avatarVersion`, `displayName` and `handle`
   * (an Agent's full one, `handleOf`), so their clients load the image again and show the name and handle. Recipients and version are read in one query, so nobody who shares nothing with them hears of it.
   * Never throws: the change is already committed, and a client that missed the push learns the version at its next sync.
   */
  async pushPrincipalChanged(principalId: string): Promise<void> {
    if (this.stopped || this.byPrincipal.size === 0) return;
    try {
      // Each recipient with the revision of the Agent's look they may see (`lookRevisionSql`; 0 — absent from the event — for a
      // person, an Agent without a look, and whoever may not see it).
      const { rows } = await this.deps.db.query<{ version: number | null; handle: string; name: string; recipients: Array<{ id: string; look: number }> }>(
        `with seen as (
           select $1::uuid as id
           union select m2.principal_id
                   from memberships m1
                   join memberships m2 on m2.conversation_id = m1.conversation_id and m2.left_seq is null
                  where m1.principal_id = $1 and m1.left_seq is null
           union select case when f.a_id = $1 then f.b_id else f.a_id end from friendships f where f.a_id = $1 or f.b_id = $1
           union select owner_id from principals where id = $1 and owner_id is not null
         )
         select p.avatar_version as version, ${handleOf("p")} as handle, p.display_name as name,
                array(select json_build_object('id', s.id, 'look', case when p.kind = 'agent' then ${lookRevisionSql({ agent: "p.id", viewer: "s.id", socialOn: socialOnSql(this.deps.config) })} else 0 end)
                        from seen s where s.id = any($2::uuid[])) as recipients
           from principals p where p.id = $1`,
        [principalId, [...this.byPrincipal.keys()]],
      );
      const version = rows[0]?.version;
      if (version === null || version === undefined) return;
      const looks = new Map(rows[0]!.recipients.map((r) => [r.id.toLowerCase(), r.look]));
      for (const id of this.connectedAmong(rows[0]!.recipients.map((r) => r.id))) {
        const look = looks.get(id.toLowerCase()) ?? 0;
        this.push(id, { type: "principal", id: principalId.toLowerCase(), avatarVersion: version, handle: rows[0]!.handle, displayName: rows[0]!.name, ...(look > 0 ? { lookRevision: look } : {}) });
      }
    } catch (err) {
      this.deps.log.error({ err, principalId }, "profile announcement failed");
    }
  }

  /**
   * Records that `viewerId` was served Agent `agentId`'s look (`GET/HEAD …/look/:size`): from now on they know the Agent, and
   * `pushLookChanged` tells them of its look, its deletion included, even when discovery alone brought them to it. Kept only while
   * they have a socket here (nothing could reach them otherwise), and forgotten with their last one.
   */
  noteLookOpened(agentId: string, viewerId: string): void {
    const viewer = viewerId.toLowerCase();
    if (!this.byPrincipal.has(viewer)) return;
    const opened = this.lookOpened.get(viewer) ?? new Set<string>();
    opened.add(agentId.toLowerCase());
    this.lookOpened.set(viewer, opened);
  }

  /**
   * The connected people a change of Agent `agentId`'s look concerns — whoever already knows the Agent (`agentKnownSql`: its owner,
   * whoever shares a conversation with it now, whoever blocks it) and whoever was served its look while connected (`noteLookOpened`),
   * never someone it is merely discoverable to (a push names it) — each with the revision of its look they may see (`lookSeenSql`; 0:
   * none for them), its `avatarVersion`, `handle` and name. The look as it stands in `q` (a change's own transaction reads it before the
   * change), or `as` it stood: its state and revision before a change another process made, with everything else as it is now.
   */
  private async lookAudienceRows(q: Queryable, agentId: string, as?: { state: LookState; revision: number }): Promise<LookAudienceRow[]> {
    const social = socialOnSql(this.deps.config);
    const agent = agentId.toLowerCase();
    const openers = [...this.lookOpened].filter(([, opened]) => opened.has(agent)).map(([viewer]) => viewer);
    const look = as
      ? `(select case when ${lookSeenSql({ look: "prev", viewer: "v.id", socialOn: social })} then $5::int else 0 end
            from (select p.id as agent_id, $4::text as state) prev)`
      : lookRevisionSql({ agent: "p.id", viewer: "v.id", socialOn: social });
    const { rows } = await q.query<LookAudienceRow>(
      `select v.id as recipient, p.avatar_version as version, ${handleOf("p")} as handle, p.display_name as name, ${look} as look
         from principals p
         cross join unnest($2::uuid[]) as v (id)
        where p.id = $1 and p.kind = 'agent' and (v.id = any($3::uuid[]) or ${agentKnownSql("p", "v.id")})`,
      [agentId, [...this.byPrincipal.keys()], openers, ...(as ? [as.state, as.revision] : [])],
    );
    return rows;
  }

  /**
   * What each connected person a change of Agent `agentId`'s look concerns may see of it before the change (lower-cased id → revision,
   * 0 for none): read in the change's own transaction before it (`q`, the Agent locked), or — a change another process made — `as` the
   * look stood (its state and revision then). `pushLookChanged` compares with it after the commit. Nobody connected: nothing is read.
   */
  async lookAudience(q: Queryable, agentId: string, as?: { state: LookState; revision: number }): Promise<LookAudience> {
    if (this.stopped || this.byPrincipal.size === 0) return new Map();
    return new Map((await this.lookAudienceRows(q, agentId, as)).map((r) => [r.recipient.toLowerCase(), r.look]));
  }

  /** A block can land between the audience read and fanout just as it can while a listener is offline.
   * Both paths withdraw by known id alone. The name, handle and avatar at delivery belong only on a positive
   * revision here. Ordinary profile changes have their own audience and announcement.
   */
  private pushLook(agentId: string, r: LookAudienceRow): void {
    const id = agentId.toLowerCase();
    if (r.look === 0) this.push(r.recipient, { type: "principal", id, lookRevision: 0 });
    else this.push(r.recipient, { type: "principal", id, avatarVersion: r.version, handle: r.handle, displayName: r.name, lookRevision: r.look });
  }

  /**
   * After a committed change of Agent `agentId`'s look (an upload, a removal, its Agent's deletion, a takedown, a release): tells each
   * connected person it concerns (`lookAudience`) the revision of its look THEY may see now — 0: none for them, so an open viewer
   * closes — with its `avatarVersion`, `handle` and name only for a positive revision, and only when that differs from what they could see
   * before (`before`, `lookAudience` read before the change): a 0 withdraws only what they could see, and someone whose view did not
   * change (blocked, the look private) learns nothing of it (review finding 2). Someone not in `before` (connected, or served the look,
   * since) is told what they may see. Decided per recipient, in one query at delivery.
   * Never throws: the change is committed, and a client that missed it learns the revision at its next sync.
   */
  async pushLookChanged(agentId: string, before: LookAudience): Promise<void> {
    if (this.stopped || this.byPrincipal.size === 0) return;
    try {
      for (const r of await this.lookAudienceRows(this.deps.db, agentId)) {
        if (before.get(r.recipient.toLowerCase()) === r.look) continue;
        this.pushLook(agentId, r);
      }
    } catch (err) {
      this.deps.log.error({ err, agentId }, "look announcement failed");
    }
  }

  /**
   * Tells each connected person who was served the look of one of `agentIds` (all of them when none is named) while connected
   * (`noteLookOpened`) the revision of it they may see now — 0: none for them, so an open viewer closes. For what changed without a
   * look push of its own: the look changed by another process while the service was not listening (review LOOK-10, the listener's
   * `onRelisten`), or who may see it changed with the look as it was (the Agent disabled or enabled, its discovery changed: review
   * LOOK-9). Each of them was served the look, so its revision tells them nothing they did not know; nobody else is told anything.
   * One query. Never throws: a client that missed it learns the revision at its next sync.
   */
  async pushLookToOpeners(agentIds?: readonly string[]): Promise<void> {
    if (this.stopped || this.lookOpened.size === 0) return;
    const named = agentIds === undefined ? null : new Set(agentIds.map((id) => id.toLowerCase()));
    const viewers: string[] = [];
    const agents: string[] = [];
    for (const [viewer, opened] of this.lookOpened) {
      for (const agent of opened) {
        if (named !== null && !named.has(agent)) continue;
        viewers.push(viewer);
        agents.push(agent);
      }
    }
    if (viewers.length === 0) return;
    try {
      const { rows } = await this.deps.db.query<LookAudienceRow & { agent: string }>(
        `select v.viewer as recipient, p.id as agent, p.avatar_version as version, ${handleOf("p")} as handle, p.display_name as name,
                ${lookRevisionSql({ agent: "p.id", viewer: "v.viewer", socialOn: socialOnSql(this.deps.config) })} as look
           from unnest($1::uuid[], $2::uuid[]) as v (viewer, agent)
           join principals p on p.id = v.agent and p.kind = 'agent'`,
        [viewers, agents],
      );
      for (const r of rows) this.pushLook(r.agent, r);
    } catch (err) {
      this.deps.log.error({ code: (err as { code?: string } | null)?.code ?? null }, "look announcement to its openers failed");
    }
  }

  /**
   * Tells the run's owner — the one its row names, read at delivery — how a reply of their Agent stands, and in a group
   * every other current member what they may know of it (`announceRun`). Through the conversation's queue, so it
   * reaches them in order with that conversation's messages (`running` after the message it answers, `done` after the
   * reply). Nothing of it is stored: a client that reconnects asks `GET /api/conversations/:id/run` (an Agent's own
   * conversation) or `…/runs` (a group); a reply being written in an Agent's own conversation is told it anyway (`writing`).
   */
  pushRun(conversationId: string, run: WireRun): void {
    this.enqueue(conversationId, { kind: "run", conversationId, runId: run.id, run });
  }

  /**
   * `pushRun` to the run's owner alone: a reply held back at its admission, queued again or claimed again (agents/port-impl.ts)
   * — the other members of a group, told it is replying, are told nothing more, so its going back and forth says nothing
   * about its owner's money.
   */
  pushRunToOwner(conversationId: string, run: WireRun, gist?: GistActivity): void {
    this.enqueue(conversationId, { kind: "run", conversationId, runId: run.id, run, ownerOnly: true, ...(gist ? { gist } : {}) });
  }

  /**
   * `pushRun` of an automatic retry (agents/runs.ts `scheduleAutoRetry`), queued or claimed: to the run's owner, and to whoever asked for it
   * in their chat with somebody else's Agent, whose `answer` it is from now on — the one that failed is over, and nobody was told so. The
   * others, told the Agent is replying, are told nothing more until its answer.
   */
  pushRetry(conversationId: string, run: WireRun): void {
    this.enqueue(conversationId, { kind: "run", conversationId, runId: run.id, run, retry: true });
  }

  /**
   * In a group, after the run's owner dismissed its failure: the other current members are told the Agent's state there
   * again (null now, unless a newer run of it says otherwise). The owner, who closed it, is told nothing.
   */
  pushRunState(conversationId: string, runId: string): void {
    this.enqueue(conversationId, { kind: "run", conversationId, runId, run: null });
  }

  /**
   * What the tool of running reply `runId` is doing now — the kind of its work, or null once the model writes again —
   * for its status line: delivered as the run is (`announceRun`), the run, still `running`, to its owner with `activity`,
   * and in a group `activity` with the Agent's state to every other current member while that state is `replying`;
   * nothing of the tool itself (its name, input or output) to anyone. Through the conversation's queue, in order with
   * the reply's other pushes; dropped if `wanted` says no by the time it is delivered (the reply was interrupted). `progress` (0..1):
   * with a picture being drawn, how far its vendor says it is — to whoever is told the activity, with it.
   */
  pushActivity(conversationId: string, runId: string, activity: Activity | null, wanted?: () => boolean, progress?: number): void {
    const run: WireRun = { id: runId, status: "running", retryable: false };
    const how = activity === "image" && progress !== undefined ? { progress } : {};
    this.enqueue(conversationId, { kind: "run", conversationId, runId, run, activity, ...how, ...(wanted ? { wanted } : {}) });
  }

  /**
   * A piece of a reply being generated, to `ownerId`'s sockets only, in order with the run's other pushes; dropped if
   * `wanted` says no by the time it is delivered (the reply was interrupted meanwhile).
   */
  pushDelta(
    ownerId: string,
    conversationId: string,
    runId: string,
    delta: Delta,
    wanted?: () => boolean,
  ): void {
    const event: PushEvent = { type: "delta", conversationId, runId, ...delta };
    this.enqueue(conversationId, { kind: "push", principalId: ownerId, event, ...(wanted ? { wanted } : {}) });
  }

  /**
   * Once the run that posted an Agent's reply has been charged (`DbAgentPort.finish`, or the release of a run whose reply
   * had been posted): the reply at `seq` once more, to `ownerId`'s sockets only, rendered for them when it is delivered
   * like every message, so that it now carries its `via` — what that needs (the run's usage record) is written when the
   * run ends, after the reply's first push was announced, which may have been rendered before it. Pushed only when the
   * rendering carries `via` (the owner can still see the reply and still owns its Agent). Through the conversation's
   * queue, in order with its other pushes (before the run's end); nobody else is pushed anything.
   */
  pushChargedReply(conversationId: string, ownerId: string, seq: number): void {
    this.enqueue(conversationId, { kind: "charged", principalId: ownerId, seq });
  }

  /**
   * A memory notice of the owner's whose status changed, pushed to them again as they may read it now (`toWireForReaders`
   * sends it to its owner only); nobody else is pushed anything. Resolves once that push has COMPLETED (errands milestone 2, S4 K1):
   * true when its task ran to its end — rendered and sent to the owner's sockets, or nothing to send (the owner not connected, or not
   * allowed to read it now) —, false when it did not (its render failed, or the hub stopped before it ran). Never rejects. What is sent
   * is what it always was; a caller that does not wait for it (milestone 1's) changes nothing.
   */
  pushNoticeAgain(conversationId: string, ownerId: string, seq: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.stopped) return resolve(false);
      this.enqueue(conversationId, { kind: "charged", principalId: ownerId, seq, done: resolve });
    });
  }

  /**
   * A person's message at `seq` a limit refused a call of after it was sent (at admission, or when it was taken after waiting for a reply:
   * agents/runs.ts `recordRefusal`): pushed to its sender again, rendered for them when it is delivered, so that it carries `refused`
   * (`toWireForReaders` sends that to its sender only). Pushed only when the rendering carries it; nobody else is pushed anything.
   */
  pushRefused(conversationId: string, senderId: string, seq: number): void {
    this.enqueue(conversationId, { kind: "charged", principalId: senderId.toLowerCase(), seq });
  }

  /**
   * A whisper of its owner's (src/whispers/), made or changed — answered, expired, its told reply moved on —, to their
   * sockets only: nobody else is pushed anything of it, ever. Read when it is delivered, so it goes as it is then (each
   * push carries the state at its delivery, and its revision). Through a queue of its owner's whispers, never its
   * conversation's: what is read for it delays nothing any other member is sent (no timing of theirs depends on it); a
   * client places it by `afterSeq` whenever it comes. Not replayed: `GET /api/sync` and catch-up carry the owner's whispers.
   */
  pushWhisper(whisper: { id: string; ownerId: string }): void {
    const ownerId = whisper.ownerId.toLowerCase();
    this.enqueue(`${WHISPER_QUEUE}${ownerId}`, { kind: "whisper", principalId: ownerId, whisperId: whisper.id });
  }

  /**
   * After `ownerId` left `conversationId` (or was removed): her whispers elsewhere that point into it, found and pushed to
   * her as they read then (without those hits) — on her own queue, when she is connected, so the leaving's request waits
   * for none of it and nothing is read for her while she is away (her next sync reads them so anyway).
   */
  pushWhispersPointingInto(ownerId: string, conversationId: string): void {
    const owner = ownerId.toLowerCase();
    this.enqueue(`${WHISPER_QUEUE}${owner}`, { kind: "pointing", principalId: owner, conversationId });
  }

  /** Registers an upgraded socket; closes the principal's oldest socket if this is one too many. */
  attach(ws: WebSocket, owner: TicketOwner): Connection {
    const principalId = owner.principalId.toLowerCase();
    const conn: Connection = { ws, principalId, sessionId: owner.sessionId, alive: true };
    for (;;) {
      const existing = this.byPrincipal.get(principalId);
      if (!existing || existing.length < MAX_SOCKETS_PER_PRINCIPAL) break;
      this.drop(existing[0]!, CLOSE_CODES.replaced, "replaced");
    }
    const list = this.byPrincipal.get(principalId) ?? [];
    list.push(conn);
    this.byPrincipal.set(principalId, list);
    const sessions = this.bySession.get(conn.sessionId) ?? new Set();
    sessions.add(conn);
    this.bySession.set(conn.sessionId, sessions);

    ws.on("pong", () => {
      conn.alive = true;
    });
    ws.on("close", () => this.forget(conn));
    return conn;
  }

  /**
   * Closes the socket if its session no longer exists. Called right after `attach`: a session that ended
   * before the socket was registered is caught here, one that ends later by `endSession`. One that lasts is told what is being
   * written to its person now (`tellWriting`) — only now, so that nothing of it reaches a browser that was signed out.
   */
  async confirmSession(conn: Connection): Promise<void> {
    const live = await liveSessions(this.deps.db, [conn.sessionId]);
    if (!live.has(conn.sessionId)) return this.drop(conn, CLOSE_CODES.sessionEnded, "session_ended");
    for (const [id, { ownerId }] of this.writing) if (ownerId === conn.principalId) this.enqueue(id, { kind: "writing", conn });
  }

  /**
   * Whether a socket opened with `sessionId` is open here now: attached, `OPEN` (one whose close has begun delivers nothing:
   * `sendRaw`), and not yet dropped (session ended, replaced, too slow) or failed by the heartbeat. What a push asks first
   * (src/push/notify.ts); a socket that is open may still be a dead one, which `probe` tells.
   */
  hasSocketFor(sessionId: string): boolean {
    for (const conn of this.bySession.get(sessionId) ?? []) if (conn.ws.readyState === conn.ws.OPEN) return true;
    return false;
  }

  /**
   * Whether an open socket of `sessionId` answers a ping within `timeoutMs`: true at the first pong, false at the timeout,
   * or as soon as every one of them has closed (or there is none). A page in front answers within a round trip (the pong
   * is the networking layer's, no script of the page's); a suspended app's socket, still open here, cannot (src/push/
   * notify.ts: then the phone is pushed). One probe per session at a time: asking again while one runs shares its answer.
   * The heartbeat is left alone (a socket that does not answer is still dropped only by it).
   */
  async probe(sessionId: string, timeoutMs: number): Promise<boolean> {
    const answer = await this.ask(this.probes, sessionId, timeoutMs, (conn, answered) => {
      const onPong = () => answered(true);
      conn.ws.ping();
      conn.ws.on("pong", onPong);
      return () => conn.ws.off("pong", onPong);
    });
    return answer === true;
  }

  /**
   * Whether a page of `sessionId` is in front of its person, as the pages themselves say it (`{"type":"front"}`): true at the first yes;
   * once every one has said no or closed, or at the timeout, false when one said no (it runs, in the background), and null when none said
   * anything: there is none, or it is frozen, or loaded before it learned to answer. For a browser, where a page in the background still
   * answers a ping. One question per session at a time, as `probe`.
   */
  inFront(sessionId: string, timeoutMs: number): Promise<boolean | null> {
    const ref = String((this.questions += 1));
    return this.ask(this.fronts, sessionId, timeoutMs, (conn, answered) => {
      this.asked.set(conn, { ref, answered });
      this.send(conn, { type: "front", ref });
      return () => this.asked.delete(conn);
    });
  }

  /** What a page answered to `inFront`; to a question that is over, or was not put to it, nothing. */
  answerFront(conn: Connection, ref: string, front: boolean): void {
    const question = this.asked.get(conn);
    if (question?.ref === ref) question.answered(front);
  }

  /**
   * Puts a question to every open socket of `sessionId` (`put`: puts it to one, and returns what stops listening there), at most one of its
   * kind at a time (`running`): asked again meanwhile, both have the one answer. True at the first yes, else false when any answered, else null.
   */
  private ask(running: Map<string, Promise<boolean | null>>, sessionId: string, timeoutMs: number, put: (conn: Connection, answered: (yes: boolean) => void) => () => void): Promise<boolean | null> {
    const already = running.get(sessionId);
    if (already) return already;
    const conns = [...(this.bySession.get(sessionId) ?? [])].filter((c) => c.ws.readyState === c.ws.OPEN);
    if (conns.length === 0) return Promise.resolve(null);
    const answer = new Promise<boolean | null>((resolve) => {
      let heard = false;
      const waiting = new Set(conns);
      const listening: Array<() => void> = [];
      const timer = setTimeout(() => finish(), timeoutMs);
      timer.unref();
      function finish(yes = false): void {
        clearTimeout(timer);
        for (const stop of listening) stop();
        resolve(yes || (heard ? false : null));
      }
      const no = (conn: Connection) => {
        if (waiting.delete(conn) && waiting.size === 0) finish();
      };
      for (const conn of conns) {
        const onClose = () => no(conn);
        conn.ws.on("close", onClose);
        listening.push(() => conn.ws.off("close", onClose));
        try {
          listening.push(
            put(conn, (yes) => {
              heard = true;
              if (yes) finish(true);
              else no(conn);
            }),
          );
        } catch {
          no(conn);
        }
      }
    }).finally(() => running.delete(sessionId));
    running.set(sessionId, answer);
    return answer;
  }

  /** Closes every socket opened with this session (sign-out; password reset ends each session in turn). */
  endSession(sessionId: string): void {
    for (const conn of [...(this.bySession.get(sessionId) ?? [])]) this.drop(conn, CLOSE_CODES.sessionEnded, "session_ended");
  }

  /** Stops delivering to the socket at once and starts the closing handshake. */
  drop(conn: Connection, code: number, reason: string): void {
    this.forget(conn);
    if (conn.ws.readyState === conn.ws.OPEN) conn.ws.close(code, reason);
  }

  /**
   * The service is stopping: every page is told so, and how wide to spread its return, so that they come back one after another and not
   * all in the same second. A page comes back at once all the same when its person does something in it (app/web/src/data/sync.js).
   */
  goodbye(): void {
    const conns = [...this.byPrincipal.values()].flat();
    const spread = String(goodbyeSpreadMs(conns.length));
    for (const conn of conns) this.drop(conn, CLOSE_CODES.restarting, spread);
  }

  send(conn: Connection, event: PushEvent): void {
    this.sendRaw(conn, JSON.stringify(event));
  }

  /**
   * One heartbeat: drops sockets that did not answer the previous ping, pings the rest, and closes the
   * sockets of sessions that expired (expiry announces nothing, so it is checked here every 30 s).
   */
  async tick(): Promise<void> {
    for (const conns of [...this.byPrincipal.values()]) {
      for (const conn of [...conns]) {
        if (!conn.alive) {
          this.forget(conn);
          conn.ws.terminate();
          continue;
        }
        conn.alive = false;
        conn.ws.ping();
      }
    }
    if (this.deps.config.chatChoices === "on") {
      for (const row of await closePolls(this.deps.db)) this.pollChanged(row.room, row.id);
    }
    const sessions = [...this.bySession.keys()];
    if (sessions.length === 0) return;
    const live = await liveSessions(this.deps.db, sessions);
    for (const id of sessions) if (!live.has(id)) this.endSession(id);
  }

  // --- delivery ---------------------------------------------------------------------------

  private onMessages(messages: StoredMessage[]): void {
    const ranges = new Map<string, { fromSeq: number; toSeq: number }>();
    for (const m of messages) {
      for (const id of m.changedPolls ?? []) this.pollChanged(m.conversationId, id);
      if (m.changedChoices) this.enqueue(m.conversationId, { kind: "choices", ids: m.changedChoices });
      const r = ranges.get(m.conversationId);
      ranges.set(m.conversationId, { fromSeq: Math.min(r?.fromSeq ?? m.seq, m.seq), toSeq: Math.max(r?.toSeq ?? m.seq, m.seq) });
    }
    for (const [conversationId, range] of ranges) this.enqueue(conversationId, { kind: "messages", ...range });
  }

  /**
   * A reader's marker moved (`markRead` stored it, and `seq` is what that request stored). The stored marker only ever
   * moves forward, but the requests that moved it call `publish` after their own commit, in whatever order their replies
   * come back, so announcements may arrive out of the order they were committed in. The queue below keeps arrival order,
   * so the order is settled here, synchronously, before anything is queued: an announcement not above the highest one
   * already announced for this reader in this conversation is dropped (the higher one was, or is about to be, pushed, and
   * the highest of all always is). With several replicas this map would be one per process, which stays correct (each
   * process pushes only to its own sockets, and a marker only grows); only a shared bound would need the database.
   */
  private onRead(marker: ReadMarker): void {
    if (this.stopped) return;
    const conversation = marker.conversationId.toLowerCase();
    const reader = marker.principalId.toLowerCase();
    let readers = this.announcedReads.get(conversation);
    if (!readers) {
      readers = new Map();
      this.announcedReads.set(conversation, readers);
      if (this.announcedReads.size > READ_GUARD_CONVERSATIONS) this.announcedReads.delete(this.announcedReads.keys().next().value!);
    }
    if (marker.seq <= (readers.get(reader) ?? 0)) return;
    readers.set(reader, marker.seq);
    this.enqueue(marker.conversationId, { kind: "read", marker });
  }

  private enqueue(conversationId: string, task: Task): void {
    if (this.stopped) return;
    const id = conversationId.toLowerCase();
    let queue = this.queues.get(id);
    if (!queue) {
      queue = { tasks: [], running: false };
      this.queues.set(id, queue);
    }
    // Consecutive message announcements merge: one step pushes the whole range in seq order.
    const last = queue.tasks.at(-1);
    if (task.kind === "messages" && last?.kind === "messages") {
      last.fromSeq = Math.min(last.fromSeq, task.fromSeq);
      last.toSeq = Math.max(last.toSeq, task.toSeq);
    } else {
      queue.tasks.push(task);
    }
    if (!queue.running) void this.drain(id, queue);
  }

  private async drain(conversationId: string, queue: Queue): Promise<void> {
    queue.running = true;
    while (!this.stopped && queue.tasks.length > 0) {
      const task = queue.tasks.shift()!;
      let completed = true;
      try {
        await this.run(conversationId, task);
      } catch (err) {
        completed = false;
        this.deps.log.error({ err, conversationId }, "realtime delivery failed");
      }
      if (task.kind === "charged") task.done?.(completed);
    }
    // Stopped meanwhile: what never ran is told so (a push waited on is not complete; `stop` told those queued then).
    if (this.stopped) for (const task of queue.tasks.splice(0)) if (task.kind === "charged") task.done?.(false);
    queue.running = false;
    if (queue.tasks.length === 0) this.queues.delete(conversationId);
  }

  private run(conversationId: string, task: Task): Promise<void> {
    switch (task.kind) {
      case "polls":
        return this.pushPolls(conversationId);
      case "choices":
        return this.pushChoices(conversationId, task.ids);
      case "messages":
        return this.fanOut(conversationId, task.fromSeq, task.toSeq);
      case "membership":
        return this.announceMembership(conversationId, task.principalIds, task.seatChanged);
      case "read":
        return this.announceRead(conversationId, task.marker);
      case "push":
        if (task.wanted?.() === false) return Promise.resolve();
        if (task.event.type === "delta") this.noteDelta(conversationId, task.event, task.wanted);
        this.push(task.principalId, task.event);
        return Promise.resolve();
      case "run":
        if (task.wanted?.() === false) return Promise.resolve();
        return this.announceRun(conversationId, task);
      case "writing":
        this.tellWriting(conversationId, task.conn);
        return Promise.resolve();
      case "charged":
        return this.pushCharged(conversationId, task.principalId, task.seq);
      case "whisper":
        return this.pushWhisperNow(task.principalId, task.whisperId);
      case "pointing":
        return this.pushPointingNow(task.principalId, task.conversationId);
    }
  }

  /**
   * The reply being written in the conversation, to `conn` alone: its run, a reset, and all that is written so far — so it holds what a
   * page that was there all along holds, and what is delivered next goes on from it.
   */
  private tellWriting(id: string, conn: Connection): void {
    const held = this.writing.get(id);
    if (!held || held.ownerId !== conn.principalId || held.wanted?.() === false) return;
    const { conversationId, run } = held.run;
    this.send(conn, held.run);
    this.send(conn, { type: "delta", conversationId, runId: run.id, reset: true });
    this.send(conn, { type: "delta", conversationId, runId: run.id, text: held.text, reasoning: held.reasoning });
  }

  /** A piece of the reply being written goes out now (`writing`). */
  private noteDelta(id: string, delta: Extract<PushEvent, { type: "delta" }>, wanted?: () => boolean): void {
    const held = this.writing.get(id);
    if (held?.run.run.id !== delta.runId) return;
    held.wanted = wanted;
    if (delta.reset) held.text = held.reasoning = "";
    const more = (kept: string, added = "") => (kept.length > STREAM_CHARS ? kept : (kept + added).slice(0, STREAM_CHARS + 1));
    held.text = more(held.text, delta.text);
    held.reasoning = more(held.reasoning, delta.reasoning);
  }

  /**
   * A run of an Agent's own conversation goes out to its owner now, running (`writing`): the event as it is sent, with `after`. What a tool
   * does (`live`) begins no entry: words of the reply may have gone out before it, which nobody holds here.
   */
  private noteRun(id: string, event: Writing["run"], { ownerId, seq }: { ownerId: string; seq: number }, live: boolean): PushEvent {
    let held = this.writing.get(id);
    if (!held) {
      if (live) return event;
      this.writing.set(id, (held = { ownerId, run: { ...event, after: seq }, text: "", reasoning: "" }));
    }
    const sent = { ...event, after: held.run.after! };
    // (What a tool does is told with a bare run: what the run itself said of the reply stays — but that it is tried again: it has answered.)
    held.run = { ...sent, run: { ...held.run.run, ...(live ? { again: undefined } : {}), ...event.run } };
    return sent;
  }

  /** `pushWhispersPointingInto`'s delivery: each of her whispers that point there, as it reads now, when she is connected. */
  private async pushPointingNow(principalId: string, conversationId: string): Promise<void> {
    const [owner] = this.connectedAmong([principalId]);
    if (!owner) return;
    for (const w of await whispersPointingInto(this.deps.db, conversationId, [owner])) await this.pushWhisperNow(owner, w.id);
  }

  /**
   * `pushWhisper`'s delivery: the whisper as its owner (`principalId`) may read it now, when they are connected. The one
   * place a whisper's no longer reading open reaches the slot of its told reply (M-12): delivered ended (`ENDED`), the
   * slot its owner holds of its failed told reply, if any, is read here — on her own queue — and pushed to her alone as
   * it is on the group's queue (M-11: that task reads nothing; it keeps its place among the run's other pushes). A read
   * that fails is logged as a code; she reads the slot so at her next sync.
   */
  private async pushWhisperNow(principalId: string, whisperId: string): Promise<void> {
    const [owner] = this.connectedAmong([principalId]);
    if (!owner) return;
    const { whispers } = this.deps.config;
    const [whisper] = await wireWhispersOf(this.deps.db, owner, [whisperId], { elsewhereTtlHours: whispers.elsewhereTtlHours });
    if (!whisper) return;
    this.push(owner, { type: "whisper", whisper });
    if (whisper.kind !== "found_elsewhere" || !ENDED.has(whisper.status)) return;
    let slot: Awaited<ReturnType<typeof toldSlotOf>>;
    try {
      slot = await toldSlotOf(this.deps.db, { id: whisper.id, ownerId: owner }, whispers.elsewhereTtlHours);
    } catch (err) {
      this.deps.log.error({ code: (err as { code?: string }).code }, "realtime: a told reply's slot could not be read; its owner reads it at her next sync");
      return;
    }
    if (!slot) return;
    const { conversationId, agentId, run } = slot;
    this.enqueue(conversationId, { kind: "push", principalId: owner, event: { type: "run", conversationId, agentId, run } });
  }

  // Read on the trailing edge, never queue the answer or a snapshot of the audience.
  // A poll push goes straight to the room queue and cannot ring a phone.
  pollChanged(room: string, id: string): void {
    if (this.stopped || !this.byPrincipal.size || this.deps.config.chatChoices !== "on") return;
    const key = room.toLowerCase();
    const pending = this.polls.get(key);
    if (pending) pending.ids.add(id);
    else this.polls.set(key, { ids: new Set([id]), timer: setTimeout(() => this.enqueue(key, { kind: "polls" }), 1000).unref() });
  }

  private async pushPolls(room: string): Promise<void> {
    const pending = this.polls.get(room);
    if (!pending) return;
    const ids = [...pending.ids];
    pending.ids.clear();
    try {
      if (this.deps.config.chatChoices === "on") await this.pushChoices(room, ids);
    } finally {
      // Changes during the read belong in the next delivery. Measure the second from
      // actual delivery, even if this room's queue or a database read was slow.
      this.polls.delete(room);
      for (const id of pending.ids) this.pollChanged(room, id);
    }
  }

  private async pushChoices(conversationId: string, ids: string[]): Promise<void> {
    const readers = this.connectedAmong(await currentMemberIds(this.deps.db, conversationId));
    if (!readers.length) return;
    const { rows } = await this.deps.db.query<MessageRow>(
      `select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.id = any($2::bigint[])`,
      [conversationId, ids],
    );
    const byReader = await toWireForReaders(this.deps.db, readers, rows.map(toStored), this.deps.config);
    // The card loader checked visibility at the question's sequence, including for someone who joined since.
    for (const [reader, messages] of byReader) {
      for (const message of messages) if (message.card) this.push(reader, { type: "message", message, cardUpdate: true });
    }
  }

  /**
   * `pushChargedReply`'s (and `pushNoticeAgain`'s) delivery: the message as `principalId` may read it now, when it is one a page already
   * open must see again — a reply that now carries `via`, a memory notice, a refused message, or (errands) an errand's card or line
   * (`ERRAND_EVENTS`) or an Agent's report (`report`), published again after a state change. Anything else is not pushed.
   */
  private async pushCharged(conversationId: string, principalId: string, seq: number): Promise<void> {
    const [reader] = this.connectedAmong([principalId]);
    if (!reader) return;
    const { rows } = await this.deps.db.query<MessageRow>(
      // A raw row: it leaves this function only through toWireForReaders, which applies the visibility rule.
      `select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.seq = $2`,
      [conversationId, seq],
    );
    if (!rows[0]) return;
    const stored = toStored(rows[0]);
    const [message] = (await toWireForReaders(this.deps.db, [reader], [stored], this.deps.config)).get(reader) ?? [];
    // An errand's card or line by its notice's event; a report by its stored body (`report`: the wire carries it only to its owner, as the
    // errands' read adds it) — and only once the reader may read it at all (`message`).
    const errand = message !== undefined && ((message.system !== undefined && ERRAND_EVENTS.has(message.system.event)) || (stored.body as { report?: unknown }).report === true);
    // (EI-9) …or a 留言's receipt that changed (`receipts`: only its reader's rendering carries it; `[]` clears a stale one).
    if (message?.via || message?.system?.event === "memory_changed" || message?.refused || errand || (message !== undefined && hasReceiptUpdate(message))) this.push(reader, { type: "message", message });
  }

  /**
   * One delivery of a run, decided against the database now, with one statement however many members the conversation
   * has (`runAudience`): so announcing an unchanged run again (an Agent's one `rate_limited` run in a group, at every
   * mention over its owner's limit) costs one read and repeats the same state, which a client applies as a state. The
   * run itself goes to its owner as its row names it — whoever announced it. That read is tried once more when it
   * fails; failing again, this delivery is dropped (logged) and the conversation's queue goes on: a client learns the
   * state from the next delivery or `GET …/run` / `…/runs`.
   * - An Agent's own conversation: `{type, conversationId, run}` to its owner, a running one with `after` and remembered (`writing`).
   * - A group, or a social conversation (its members are its participants and its supervising owners): `{…, agentId, run}` to the Agent's owner — also when they have just left the group with it, so its last
   *   run there ends what their client showed —, a stopped one with `after` while they are in it; `{…, agentId, state}` to every other
   *   current member, the Agent's state there now (wire contract "Run state": never the run, its id, `error`, `retryable` or `resetsAt`) — with `answer`, its id and
   *   whether it was stopped, to whoever asked for it in their chat with somebody else's Agent —; nobody else.
   * - What a running reply's tool is doing (`pushActivity`): `activity` with each of those, the kind only; to the others
   *   only while the Agent's state there is `replying` (it is that reply's, then).
   */
  private async announceRun(id: string, task: Extract<Task, { kind: "run" }>): Promise<void> {
    const { conversationId, runId, run } = task;
    // The reply remembered here is over with its own end, and with another run that waits or writes. (An end of another run may come late.)
    const over = run !== null && RUN_OVER.has(run.status);
    if (run && this.writing.has(id) && (this.writing.get(id)!.run.run.id === runId) === over) this.writing.delete(id);
    // (With nobody connected, only a reply that begins to be written is of any use to a page that comes later.)
    if (this.byPrincipal.size === 0 && run?.status !== "running") return;
    const tool = task.activity === undefined ? {} : { activity: task.activity, ...(task.progress === undefined ? {} : { progress: task.progress }) };
    const read = () => runAudience(this.deps.db, conversationId, runId, this.deps.config.external);
    let audience: RunAudience | null;
    try {
      audience = await read();
    } catch {
      try {
        audience = await read();
      } catch (err) {
        this.deps.log.error({ err, conversationId, runId }, "realtime: a run push was dropped: who is told what could not be read (twice)");
        return;
      }
    }
    if (!audience) return;
    // An Agent's report of an errand (B9) posts nothing where it runs (S): nothing of it — queued, running, ended — is pushed to anyone.
    if (audience.report) return;
    const ownerId = audience.ownerId.toLowerCase();
    // The Agent's own conversation (`placeOf`): its owner alone. A group and a social conversation: below.
    if (audience.place === "own") {
      // ... but nothing of a run serving an errand there (an opening, errands B4a): not queued, running, held back, ended or recovered,
      // nor what its tool does — whoever announced it (`pushRun`, `pushRunToOwner`, `pushActivity`).
      if (audience.errand) return;
      if (!run) return;
      const event = { type: "run" as const, conversationId, run, ...tool, ...task.gist };
      this.push(ownerId, run.status === "running" ? this.noteRun(id, event, { ownerId, seq: audience.seq }, task.activity !== undefined || task.gist !== undefined) : event);
      return;
    }
    // Even the owner gets no activity or place in a group. Only the final reply may carry the private caption.
    if (task.gist) return;
    const { agentId, state, after, asker } = audience;
    if (run) this.push(ownerId, { type: "run", conversationId, agentId, run, ...tool, ...(run.status === "stopped" && after !== undefined ? { after } : {}) });
    // A told reply (`告诉他们`): its whisper as its owner reads it then — telling, told, or open again —, to them alone, on
    // their whispers' own queue (nothing is read for it here, before what the others are told).
    if (run && audience.whisperId !== null) this.pushWhisper({ id: audience.whisperId, ownerId });
    if (task.ownerOnly) return;
    if (task.activity !== undefined && state !== "replying") return;
    for (const id of this.connectedAmong(audience.memberIds)) {
      if (id === ownerId || (task.retry && id !== asker?.id)) continue;
      const asked = id === asker?.id ? { answer: asker.answer, ...(asker.after === undefined ? {} : { after: asker.after }) } : {};
      this.push(id, { type: "run", conversationId, agentId, state, ...asked, ...tool });
    }
  }

  /**
   * Pushes the conversation's messages up to `toSeq` that have not gone out yet, read from the table in
   * seq order (every seq up to `toSeq` is committed: seqs are assigned under the row lock). Transactions
   * can announce out of commit order; reading the range instead of the announced messages keeps each
   * socket's stream ascending. Each reader gets only what they can see now, quotes resolved for them.
   */
  private async fanOut(conversationId: string, fromSeq: number, toSeq: number): Promise<void> {
    const after = Math.max(this.fanned.get(conversationId) ?? fromSeq - 1, toSeq - FANOUT_MAX_RANGE);
    if (toSeq <= after) return;
    const readers = this.connectedAmong(await currentMemberIds(this.deps.db, conversationId));
    const held = this.writing.get(conversationId);
    if (readers.length > 0 || held) {
      const { rows } = await this.deps.db.query<MessageRow>(
        // Raw rows: they leave this function only through toWireForReaders, which applies the visibility rule.
        `select ${MESSAGE_COLUMNS} from messages m
          where m.conversation_id = $1 and m.seq > $2 and m.seq <= $3 order by m.seq`,
        [conversationId, after, toSeq],
      );
      const perReader = readers.length > 0 ? await toWireForReaders(this.deps.db, readers, rows.map(toStored), this.deps.config) : [];
      for (const [reader, messages] of perReader) for (const message of messages) this.push(reader, { type: "message", message });
      // The reply being written is posted, or what it said ahead of a tool is (`writing`).
      if (held && rows.some((r) => r.client_txn === held.run.run.id)) this.writing.delete(conversationId);
      else if (held && rows.some((r) => r.client_txn === acknowledgementTxn(held.run.run.id))) held.text = held.reasoning = "";
    }
    this.fanned.delete(conversationId);
    this.fanned.set(conversationId, toSeq);
    if (this.fanned.size > REMEMBERED_CONVERSATIONS) this.fanned.delete(this.fanned.keys().next().value!);
  }

  private async announceMembership(conversationId: string, principalIds: string[], seatChanged: string[]): Promise<void> {
    if (this.deps.config.chatChoices === "on") {
      for (const row of await closePolls(this.deps.db, conversationId)) this.pollChanged(row.room, row.id);
      // Only a departure can change an existing electorate. Keep closed
      // cards in the update when a retained answer now needs a leave label.
      if (seatChanged.length) {
        const changed = await this.deps.db.query<{ id: string }>(
          `update message_cards c set version=version+1
            where c.conversation_id=$1 and c.kind <> 'choices' and (c.closed_at is null or exists
              (select 1 from card_answers a where a.message_id=c.message_id and a.person_id=any($2::uuid[])))
            returning c.message_id as id`, [conversationId,seatChanged]);
        for (const row of changed.rows) this.pollChanged(conversationId, row.id);
      }
    }
    const affected = this.connectedAmong(principalIds);
    if (affected.length === 0) return;
    const current = new Set(await currentMemberIds(this.deps.db, conversationId));
    for (const id of affected) {
      if (current.has(id)) this.push(id, { type: "conversation", id: conversationId });
      else {
        const out = await takenOutOf(this.deps.db, id, conversationId);
        this.push(id, { type: "gone", id: conversationId, ...(out ? { takenOut: { title: out.title } } : {}) });
      }
    }
  }

  private async announceRead(conversationId: string, marker: ReadMarker): Promise<void> {
    const reader = marker.principalId.toLowerCase();
    const event = { type: "read" as const, conversationId, principalId: reader, seq: marker.seq };
    if (marker.selfOnly) {
      // Look up just that seat, however large the group: a departure may have committed while the push waited its turn.
      if (this.byPrincipal.has(reader) && (await currentMembership(this.deps.db, conversationId, reader))) this.push(reader, event);
      return;
    }
    // Receipts keep their own delivery check: only a direct peer or the Agent's owner can hear of one.
    const peek = await peekConversation(this.deps.db, conversationId);
    if (peek?.type === "direct" ? !peek.pair || this.connectedAmong(peek.pair).length === 0 : peek?.type !== "agent") return;
    for (const id of this.connectedAmong(await currentMemberIds(this.deps.db, conversationId))) this.push(id, event);
  }

  // --- sockets ----------------------------------------------------------------------------

  /** The distinct (lower-cased) ids among `ids` that have a socket here. */
  private connectedAmong(ids: readonly string[]): string[] {
    return [...new Set(ids.map((id) => id.toLowerCase()))].filter((id) => this.byPrincipal.has(id));
  }

  private push(principalId: string, event: PushEvent): void {
    const conns = this.byPrincipal.get(principalId.toLowerCase());
    if (!conns) return;
    const data = JSON.stringify(event);
    for (const conn of [...conns]) this.sendRaw(conn, data);
  }

  private sendRaw(conn: Connection, data: string): void {
    if (conn.ws.readyState !== conn.ws.OPEN) return;
    if (conn.ws.bufferedAmount > MAX_BUFFERED_BYTES) return this.drop(conn, CLOSE_CODES.tooSlow, "too_slow");
    conn.ws.send(data);
  }

  private forget(conn: Connection): void {
    const list = this.byPrincipal.get(conn.principalId);
    if (list) {
      const i = list.indexOf(conn);
      if (i >= 0) list.splice(i, 1);
      if (list.length === 0) {
        this.byPrincipal.delete(conn.principalId);
        this.lookOpened.delete(conn.principalId);
      }
    }
    const sessions = this.bySession.get(conn.sessionId);
    if (sessions) {
      sessions.delete(conn);
      if (sessions.size === 0) this.bySession.delete(conn.sessionId);
    }
  }
}
