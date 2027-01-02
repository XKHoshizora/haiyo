import { createHash } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { PRODUCT_NAME } from "../brand.ts";
import type { Config } from "../config.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import { alertSeatsSql, callsSql, clearedSeqSql, mutedSql } from "../conversations/attention.ts";
import { visibleJoin } from "../conversations/store.ts";
import type { Db } from "../db.ts";
import { countsForPush, type StoredMessage } from "../messages/model.ts";
import type { ReadConfig } from "../messages/read.ts";
import { blockedEitherWay } from "../social/relations.ts";
import { unreadTotal } from "../sync/unread.ts";
import { acceptedAlert, errandAlert, groupAlert, messageBlocked, namedMessage, requestAlert, waitingAlert, type Alert, type NamedAlert } from "./alert.ts";
import { CLOSE_GRACE_MS, CONFIGURATION_FAILURES, type ApnsClient, type ApnsFailure, type ApnsNotification, type ApnsOutcome } from "./apns.ts";
import type { AvatarKind } from "./avatar-link.ts";
import { DEFAULT_NOTIFICATION_DETAIL, getNotificationDetail, type NotificationDetail } from "./detail.ts";
import { type DeviceEnv, removeDeadDevice, removeExpiredDevices, type PushDevice } from "./devices.ts";
import { cutText, jsonBytes, PUSH_PAYLOAD_BYTES } from "./preview.ts";
import type { WebPush } from "./web.ts";

/**
 * What a message's push says when its person chose 「只提示有新消息」 (`notificationDetail` `none`), or when nothing more can be said of
 * it to them (push/alert.ts `namedMessage` null): system wording, never a sender, a group's name or a message's text. At `full` and
 * `sender` (the person's choice, push/detail.ts) the alert says who, and at `full` what (push/alert.ts).
 */
export const PUSH_BODY = "你有新消息";
/** What a push about a request says at `none`, or when the request no longer waits (system wording, never who asks, for whom, or which Agent). */
export const REQUEST_PUSH_BODY = "你有新的申请";
/**
 * The collapse id (and `thread-id`) of every push about a request: the phone shows one notification for all the requests that
 * wait, a later one replacing the earlier. A constant: it names no person and no request.
 */
export const REQUESTS_COLLAPSE_ID = "requests";
/** What stands on the phone in place of a recalled message's banner: that one was recalled, and nothing of it, of who wrote it or where. */
export const RECALLED_PUSH_BODY = "一条消息已撤回";
/**
 * How long the phones a message's banner went to are remembered: as long as the message can be recalled (messages/recall.ts: two minutes
 * from its sending), and a minute for a banner that went late and a recall that waited.
 */
export const BANNER_KEPT_MS = 3 * 60_000;
/**
 * The quiet window of a phone for pushes about requests: once APNs took one for that phone (`sent`), no other goes to it for
 * this long, whoever asks and whatever is asked (counted `coalesced`: the notification would be the same one, and the requests
 * are listed in the app all the same). Without it a stranger could ring a phone again and again: send, withdraw, send.
 */
export const REQUEST_QUIET_MS = 10 * 60_000;

/**
 * How long a socket of the phone's own session has to answer a ping before the phone is pushed anyway (`Hub.probe`): a page
 * in front answers within a round trip; a suspended app's socket that never got its close out cannot. So such a "ghost" costs
 * the push this much delay, never the push. A browser's page has as long to say that it is in front (`Hub.inFront`).
 */
export const PRESENCE_PROBE_MS = 3_000;

/**
 * How often the counters are written to the log, when anything was counted (and once more at the stop), and the phones of
 * expired sessions are deleted.
 */
const SUMMARY_EVERY_MS = 10 * 60_000;

/**
 * The most the whole stop takes: the sender's close (its retry waits end at once; its connections, a closing one too, are
 * destroyed after its grace) and then the pushes under way, within one deadline. What is still out then is abandoned —
 * nothing of it is written anywhere.
 */
export const STOP_WAIT_MS = 5_000;

/**
 * The number on the app icon after a read elsewhere (docs/design/2026-12-12-app-icon-number.md, part 3): the person's phones are
 * corrected this long after the first read that asks for it (later reads join it), and then not again for `BADGE_QUIET_MS` (a read
 * meanwhile is corrected once, at its end). At most `BADGE_TIMERS_MAX` people are held so; past it a read asks for nothing — the
 * next alert or the next open of the app sets the icon.
 */
// (Tuned on the owner's phone, 2026-12-12: 5 s and a quiet minute at priority 5 felt slow — "为什么就要等1分钟". Two seconds gathers the
// reads of one glance; ten bounds the pushes a phone gets to six a minute at the very most.)
export const BADGE_DEBOUNCE_MS = 2_000;
export const BADGE_QUIET_MS = 10_000;
export const BADGE_TIMERS_MAX = 10_000;
/**
 * The most readings of the number in flight at once, alerts' and corrections' together: the number is optional, and its readings must
 * not crowd the database's pool. A reading that would be one more is not started — that alert goes without a badge, that correction is
 * skipped (`badge_skipped_busy`).
 */
export const BADGE_COUNTS_MAX = 2;

/** What each configuration refusal tells the operator to check (said once per process, class and host). */
const CONFIGURATION_ADVICE: Readonly<Record<string, (host: string) => string>> = {
  auth: (host) =>
    host === "web" ? "a browser's push service refused this site's signature: check the server's clock, and that APP_ORIGIN is the site's https address; after AUTH_SECRET is changed it refuses the browsers registered before, each until its person opens the site again; no browser was deleted"
    : `APNs (${host}) refused the provider token or the request: check the push key and its id (外部服务 in the back office, else APNS_KEY_ID and APNS_KEY_P8) and APPLE_TEAM_ID; the pushes it covers (that host, or for a refusal Apple gives no cause for that phone) pause and are tried again later, or at once when the key is changed`,
  key_env: (host) =>
    `APNs: this key does not cover the ${host} environment: create the APNs key as "Sandbox & Production" (team-scoped) and set it with its id (外部服务 in the back office, or APNS_KEY_ID and APNS_KEY_P8); pushes to ${host} pause, the other environment is not affected`,
  topic: (host) =>
    `APNs (${host}) refused the topic: check APPLE_BUNDLE_ID (the app's bundle id is the push topic), or a phone runs another build of the app; no phone was deleted`,
  token_rate: (host) => `APNs (${host}) says the provider token was renewed too often (restarts in a row?); pushes to ${host} pause and are tried again later`,
};

/** Whether an alert names its sender (NOTIF-AV: push/alert.ts `NamedAlert`). */
const isNamed = (alert: Alert | NamedAlert): alert is NamedAlert => "from" in alert;

/** `aps.badge` when there is a number (sync/unread.ts, read while the alert was prepared), else nothing. */
const badged = (badge: number | undefined): { badge?: number } => (badge === undefined ? {} : { badge });

/**
 * A push's payload: the alert (by default the product's name and `PUSH_BODY`, content-free; at the person's `full` or `sender` what
 * push/alert.ts `namedMessage` says), the conversation's id to open it (`c`, what the shell turns into `haiyo:open {path: "/chat/<c>"}`)
 * and to group the conversation's pushes on the phone (`thread-id`). Only the alert's two strings differ between the settings; the
 * rest is the same bytes. `aps.badge`: the person's number on the app icon (sync/unread.ts `unreadTotal`) when it was read by the time
 * the payload is made — a count, under every setting; absent when it was not (the alert never waits for it).
 */
export function pushPayload(conversationId: string, alert: Alert = { title: PRODUCT_NAME, body: PUSH_BODY }, badge?: number): string {
  return JSON.stringify({ aps: { alert: { title: alert.title, body: alert.body }, sound: "default", "thread-id": conversationId, ...badged(badge) }, c: conversationId });
}

/**
 * A badge-only push (part 3: after a read elsewhere): the number and nothing else — no alert, no sound, no conversation, no name. An
 * `alert` push without an alert (a background push would carry no badge and is throttled to a few an hour).
 */
export function badgePayload(badge: number): string {
  return JSON.stringify({ aps: { badge } });
}

/**
 * The push that takes the place of a recalled message's banner (docs/design/2026-12-16-changed-messages.md, Lock-screen previews): sent
 * under that banner's collapse id, so the phone shows this line instead, without a sound or lighting up (`passive`), with the person's
 * number as it is now.
 */
export function recalledPayload(conversationId: string, badge?: number): string {
  return JSON.stringify({ aps: { alert: { title: PRODUCT_NAME, body: RECALLED_PUSH_BODY }, "interruption-level": "passive", "thread-id": conversationId, ...badged(badge) }, c: conversationId });
}

/**
 * Who a named push names, as the payload carries it (NOTIF-AV, the contract agreed with the iOS app): `from` (the sender's id and name,
 * its picture's signed link), `group` (its name, its picture's link, how many members), `mention`. A link is null when there is none to
 * give (no custom picture, one that cannot be decoded, push/avatar-link.ts).
 */
export interface Identity {
  from: { id: string; name: string; avatar: string | null };
  group: { name: string; members: number; avatar: string | null } | null;
  mention: boolean;
}

/**
 * The payload of a NAMED push (NOTIF-AV): `pushPayload`'s, with `aps.mutable-content: 1` (the app's notification service extension makes it
 * a communication notification), `from`, `group` in a group, `mention: true` when the reader is mentioned (absent otherwise), an avatar
 * only when there is a link. Within APNs' 4 KB (`PUSH_PAYLOAD_BYTES`) whatever the names and the links: if it would not fit, `group.avatar`
 * goes, then `from.avatar`, then the body is cut further — its `prefix` (「{from.name}：」) kept whole, so the app strips exactly that — and
 * if even that cannot fit, the content-free payload: never an invalid one. The badge (`pushPayload`) is in every one of them, counted in
 * the 4 KB.
 */
export function namedPayload(conversationId: string, alert: Alert & { prefix: string }, identity: Identity, badge?: number): string {
  const build = (body: string, fromAvatar: string | null, groupAvatar: string | null): string =>
    JSON.stringify({
      aps: { alert: { title: alert.title, body }, sound: "default", "thread-id": conversationId, "mutable-content": 1, ...badged(badge) },
      c: conversationId,
      from: { id: identity.from.id, name: identity.from.name, ...(fromAvatar ? { avatar: fromAvatar } : {}) },
      ...(identity.group ? { group: { name: identity.group.name, ...(groupAvatar ? { avatar: groupAvatar } : {}), members: identity.group.members } } : {}),
      ...(identity.mention ? { mention: true } : {}),
    });
  const fits = (p: string): boolean => Buffer.byteLength(p, "utf8") <= PUSH_PAYLOAD_BYTES;
  for (const [f, g] of [
    [identity.from.avatar, identity.group?.avatar ?? null],
    [identity.from.avatar, null],
    [null, null],
  ] as const) {
    const p = build(alert.body, f, g);
    if (fits(p)) return p;
  }
  // The body cut further: what follows its prefix, by what a person sees (push/preview.ts `cutText`), as much as the bytes over allow.
  const prefix = alert.body.startsWith(alert.prefix) ? alert.prefix : "";
  let rest = alert.body.slice(prefix.length).replace(/…$/, "");
  // (One cut is enough — the bytes over are taken off the text, 「…」 counted —; a few more in case, then the content-free payload.)
  for (let round = 0; round < 4 && rest !== ""; round++) {
    const over = Buffer.byteLength(build(`${prefix}${rest}…`, null, null), "utf8") - PUSH_PAYLOAD_BYTES;
    if (over > 0) rest = cutText(rest, Number.POSITIVE_INFINITY, false, Math.max(0, jsonBytes(rest) - over)).replace(/…$/, "");
    const p = build(`${prefix}${rest}…`, null, null);
    if (rest !== "" && fits(p)) return p;
  }
  return pushPayload(conversationId, undefined, badge);
}

/**
 * All incoming requests are listed in 通讯录. The shell described in the iOS review reads only c
 * (a UUID), so send the nil UUID too. It names nobody and can never be a generated conversation id.
 * The web bridge takes that one chat path as /contacts even when the shell ignored path.
 */
export function requestPushPayload(alert: Alert = { title: PRODUCT_NAME, body: REQUEST_PUSH_BODY }, badge?: number): string {
  return JSON.stringify({ aps: { alert: { title: alert.title, body: alert.body }, sound: "default", "thread-id": REQUESTS_COLLAPSE_ID, ...badged(badge) }, path: "/contacts", c: "00000000-0000-0000-0000-000000000000" });
}

/**
 * A request that newly waits for a person's answer (`Notifier.requestWaiting`): a friend request, by its id; an add of an
 * Agent that waits for its owner's decision, by the Agent and who asks (`agent_contacts`' key); or an Agent's request to be another
 * Agent's friend that waits for that Agent's owner (`agent_friendships`' id; Agent friends, step A).
 */
export type WaitingRequest = { friendRequestId: string } | { agentId: string; subjectId: string } | { friendshipId: string };

/** What has been counted since the last `flush` (README "Push notifications", Counters in the log). */
export interface PushStats {
  /** Pushes APNs took, or a browser's push service: here and in every other number a browser counts as a phone does. */
  sent: number;
  /** Devices deleted because APNs, or the browser's push service, said their token is dead. */
  removed: number;
  /** Phones not pushed to because a socket of their own session answered (`PRESENCE_PROBE_MS`), and browsers whose page is in front. */
  present: number;
  /**
   * Pushes not made because that phone's push for the same message (or about requests) was still out (asked, queued, sent
   * or retried), or, about requests, because that phone is in its quiet window (`REQUEST_QUIET_MS`).
   */
  coalesced: number;
  /**
   * Pushes not made because, after a probe without an answer, they were no longer wanted (`PushKind.stillWanted`), or because, when
   * they were to be sent, the phone was no longer the person's, the message had been read or that check could not be made.
   */
  stale: number;
  /** Pushes not delivered, by class (src/push/apns.ts `ApnsFailure`; only the classes that happened). */
  failed: Partial<Record<ApnsFailure, number>>;
  /**
   * Attempts that had to fall back to today's content-free text because what they could say could not be read (the person's setting —
   * a column taken back, a timeout — or the message, the names, the request). Even that text still needs the last check.
   */
  unreadDetail?: number;
  /** Badge-only pushes APNs took (part 3). Only there when it happened, as the two below. */
  badge_sent?: number;
  /**
   * Badge-only pushes not made because fewer than half of the sender's places were free (they never take a place an alert may need), or
   * because no reading of the number could start (`BADGE_COUNTS_MAX`).
   */
  badge_skipped_busy?: number;
  /** Reads that asked for a correction while `BADGE_TIMERS_MAX` people were held already: none was made. */
  badge_dropped_cap?: number;
}

export interface Notifier {
  /** Resolves once nothing is under way (the test harness waits on it before it empties the database). */
  idle(): Promise<void>;
  /** The counters since the last flush, zeroed; written to the log as one line when anything was counted. */
  flush(): PushStats;
  /**
   * What the timer does besides the counters: deletes the phones of expired sessions now, and forgets the quiet windows that are
   * over (`REQUEST_QUIET_MS`); how many phones were deleted.
   */
  sweepExpired(): Promise<number>;
  /** Whether the timer runs (not under the test harness: `everyMs` 0). */
  readonly ticking: boolean;
  /** How many quiet windows are held: those of phones in one now, and those over but not yet forgotten (`sweepExpired`). */
  readonly quietWindows: number;
  /**
   * Called once the transaction that made `request` has committed, and only when that call made it (not one that was waiting
   * already): it now waits for its person's answer, whose phones are pushed `REQUEST_PUSH_BODY` as a message's are (present,
   * coalesced, re-checked after a probe, counted). Never throws and never waits: the push runs on its own. Nothing without a sender
   * or once stopped.
   */
  requestWaiting(request: WaitingRequest): void;
  /** A committed yes, including two crossed requests between Agents. The asker may itself be an Agent. */
  requestAccepted(request: AcceptedRequest): void;
  /**
   * Errands (托办): a receipt, question or failure addressed to this owner was delivered. After commit
   * the owner's phones hear about it at their chosen detail. All errands share one quiet window on
   * each phone (ERRANDS.pushQuietMinutes), including notices recovered by the sweep. Only the delivery
   * knows whose turn it is to hear, so this never follows from a general system message.
   */
  errandReceived(r: { conversationId: string; ownerId: string; seq: number }): void;
  /**
   * External Agents (design 2026-12-01 §2.6, §8.3; task S4): a 留言 for the owner's external Agent was kept and its notice stored
   * (agents/external/waiting.ts, which decided in the send's transaction that this one is pushed: one per sender and Agent per 10
   * minutes, six per Agent an hour), after commit. At full detail the owner sees the notice, never the caller's
   * message. Open the Agent's own conversation (`c`), re-check after a probe (still
   * wanted while a call of the Agent still waits), one at a time per phone and Agent. Never throws, never waits.
   */
  waitingLeft(n: { ownerId: string; agentId: string; noticeId: string }): void;
  /**
   * A read moved the person's marker (the read route, after its commit, when it advanced): the number on their phones' icon may be
   * lower now. Their phones — not the reading session's, which the app sets itself — are sent one badge-only push (`badgePayload`)
   * `BADGE_DEBOUNCE_MS` after the first such call, then none for `BADGE_QUIET_MS` (a call meanwhile: one at its end). In memory only.
   * Never throws, never waits. Nothing without APNs or once stopped.
   */
  badgeMayHaveChanged(principalId: string, sessionId: string): void;
  /**
   * The message was recalled (the route, after its commit): each phone its banner went to in the last `BANNER_KEPT_MS` — whatever its
   * person chose to be shown, and whether or not they read it elsewhere since, which clears no phone — is sent `recalledPayload` in the
   * banner's place. A phone that got no banner gets no line. In memory only: a restart in between leaves the banner. Never throws, never
   * waits.
   */
  messageRecalled(conversationId: string, seq: number): void;
  /**
   * The stop: stops listening, closes the senders (their retry waits end at once), waits at most `STOP_WAIT_MS` for what is
   * under way, and writes the last counters. Again: nothing more.
   */
  close(): Promise<void>;
}

export interface NotifierDeps {
  db: Db;
  /** Null: push to phones is not configured, and none is pushed to. Closed by `close`. */
  apns: ApnsClient | null;
  /** The sender to browsers (push/web.ts); null or absent (a test's own notifier): none is pushed to. Closed by `close`. */
  web?: WebPush | null;
  /**
   * Whether a session has an open socket, whether it answers, and whether its page says it is in front (src/sync/hub.ts `hasSocketFor`,
   * `probe`, `inFront`; the last absent, in a test's own notifier: no page says anything).
   */
  presence: {
    hasSocketFor(sessionId: string): boolean;
    probe(sessionId: string, timeoutMs: number): Promise<boolean>;
    inFront?(sessionId: string, timeoutMs: number): Promise<boolean | null>;
  };
  conversations: ConversationEvents;
  log: Pick<FastifyBaseLogger, "info" | "warn">;
  /** The push variables that are unset when some are set, and those set but malformed (config.ts `AppleConfig`): one WARN line at start names them. */
  missing: string[];
  malformed: string[];
  /** Whether the universal-links file is served (`AppleConfig.app`): the same line says when it is not. */
  links: boolean;
  /**
   * The timer's period — the counters' line and the expired-phone sweep —, default 10 minutes; 0: no timer at all (the test
   * harness: no timer starts work between two tests; `sweepExpired` and `flush` are then called by hand). Tests only: no
   * variable sets it.
   */
  everyMs?: number;
  /** The clock of the quiet windows (`REQUEST_QUIET_MS`), default `Date.now`. Tests only: the harness's clock moves it. */
  now?: () => number;
  /** Errands: the quiet window of a phone's errand pushes (`ERRANDS.pushQuietMinutes`), default 10 minutes. */
  errandQuietMs?: number;
  /** Errands: `ERRANDS.enabled`. False: `errandReceived` pushes nothing (fix round 3, ruling 9). Default true. */
  errandsEnabled?: boolean;
  /**
   * What a push reads a message with for its person (push/alert.ts `namedMessage`, through messages/read.ts `toWireForReaders`), and the
   * switches the badge is counted under (sync/unread.ts): the app's config. Default: no site model and errands and social off (a test's
   * own notifier).
   */
  read?: ReadConfig & Partial<Pick<Config, "friends">>;
  /** Tests only: what the badge reads (default sync/unread.ts `unreadTotal` under `read`). */
  unreadTotal?: (principalId: string) => Promise<number>;
  /** Tests only: the timers of `badgeMayHaveChanged` (default `setTimeout`, unref'd); the harness's clock. */
  setTimer?: (fn: () => void, ms: number) => { clear(): void };
  /**
   * The signed links of a named push's avatars (push/avatar-link.ts `createPushAvatars`): a link, or null (none to give). Absent (a test's
   * own notifier, an APP_ORIGIN that is not https): no push carries an avatar; everything else of it is the same.
   */
  avatars?: { url(kind: AvatarKind, id: string, key: string): Promise<string | null> };
}

/** The key of the errands' push on a phone: one quiet window for every errand's card (a constant: it names no person and no errand). */
const ERRANDS_KEY = "errands";

/**
 * A call can leave a notice in the Agent's own chat, and an errand can send a question or a
 * report there. Opening that chat must not give a muted conversation another way to ring. Only
 * this phone's person can silence the source. They need not have a seat there at all (another
 * person's chat with the Agent), and an errand that never opened has no thread to mute.
 */
const sourceAudible = (source: string): string =>
  `not exists (select 1 from memberships ms where ms.conversation_id = ${source}
                and ms.principal_id = d.principal_id and ms.left_seq is null and ${mutedSql("ms")})`;

/**
 * Match the actual delivery, not merely a system message in a chat this person can see. A line to
 * one side of the errand never rings for the other, even when both sides are following it.
 */
async function errandTargets(db: Db, r: { conversationId: string; ownerId: string; seq: number }): Promise<MessageTarget[]> {
  const { rows } = await db.query<PhoneRow & { membership_id: string; source_id: string | null }>(
    `select distinct ${PHONE_COLUMNS}, ms.id as membership_id, e.conversation_id as source_id
       from memberships ms
       join messages m on m.conversation_id = ms.conversation_id and m.seq = $3 and m.kind = 'system'
       join errand_deliveries ed on ed.message_id = m.id and ed.owner_id = ms.principal_id and ed.agent_id = m.sender_id
       join errands e on e.id = ed.errand_id
       join push_devices d on d.principal_id = ms.principal_id
       ${LASTING_SESSION}
      where ms.conversation_id = $1 and ms.principal_id = $2 and ms.left_seq is null and not ${mutedSql("ms")}
        and ${sourceAudible("e.conversation_id")}
      order by d.id`,
    [r.conversationId, r.ownerId, r.seq],
  );
  return rows.map((p) => ({ ...phoneOf(p), conversationId: r.conversationId, pushSeq: r.seq, membershipId: p.membership_id, sourceId: p.source_id }));
}

/** A phone to push, or a browser (`env` `web`), as it was read when its push was decided. */
type Phone = PushDevice & { seenAt: string };
type PhoneRow = { id: string; principal_id: string; session_id: string; token: string; env: DeviceEnv; p256dh: string | null; auth: string | null; seen_at: string };
/** A phone's columns (`push_devices d`), `last_seen_at` as text: to the microsecond, for `removeDeadDevice` and the re-checks. */
const PHONE_COLUMNS = "d.id, d.principal_id, d.session_id, d.token, d.env, d.p256dh, d.auth, d.last_seen_at::text as seen_at";
const phoneOf = (r: PhoneRow): Phone => ({ id: r.id, principalId: r.principal_id, sessionId: r.session_id, token: r.token, env: r.env, p256dh: r.p256dh, auth: r.auth, seenAt: r.seen_at });
/** Only a phone whose session still lasts is pushed (an expired session's row is never pushed to). */
const LASTING_SESSION = `join "session" s on s.id = d.session_id and s."expiresAt" > now()`;

/**
 * SQL: the phone `d` is as it was when its push was decided — the same id, session, person and registration (not signed out,
 * not moved to another account, not registered again) — and its session still lasts. Its four parameters from `$n`
 * (`phoneParams`).
 */
const unchangedPhone = (n: number): string =>
  `d.id = $${n} and d.session_id = $${n + 1} and d.principal_id = $${n + 2} and d.last_seen_at = $${n + 3}::timestamptz
   and exists (select 1 from "session" s where s.id = d.session_id and s."expiresAt" > now())`;
const phoneParams = (p: Phone): string[] => [p.id, p.sessionId, p.principalId, p.seenAt];

/**
 * One kind of push (a message's, a request's). One per phone and `key` at a time: a later one while it is out (asked, queued,
 * sent or retried) adds none — it is folded into the one out (`absorb`) and counted `coalesced` —, since it would carry the
 * same event. `stillWanted`: whether a push decided before a probe is still wanted after it (the probe can
 * take `PRESENCE_PROBE_MS`), for everything folded into it meanwhile too; one indexed query, asked only when a probe ran and
 * had no answer. `quietMs`: once APNs took one (`sent`), none more of the same key goes to that phone for this long (counted
 * `coalesced` too); a kind without it has no window.
 */
interface PushKind<T extends Phone> {
  key(t: T): string;
  /** Separate banners still share the most recent reading while they wait on the same phone. */
  badgeKey?(t: T): string;
  collapseId(t: T): string | undefined;
  /** Where there is no message read marker, check the event itself before each attempt too. */
  checkAtSend?: boolean;
  /** The payload with today's content-free alert (the person's `none`, and whenever nothing more can be said), and the badge if any. */
  payload(t: T, badge: number | undefined): string;
  /** What the alert says at the person's `full` or `sender`, read at the send (push/alert.ts); null: today's. */
  alert(db: Db, read: ReadConfig, t: T, detail: Exclude<NotificationDetail, "none">): Promise<Alert | NamedAlert | null>;
  /** The payload with that alert: the same bytes as `payload` but the alert's two strings. */
  withAlert(t: T, alert: Alert, badge: number | undefined): string;
  /** A kind whose alert may name its sender (a message's): the payload with who it names (`namedPayload`). */
  named?(t: T, alert: NamedAlert, identity: Identity, badge: number | undefined): string;
  absorb(out: T, later: T): void;
  stillWanted(db: Db, t: T): Promise<boolean>;
  quietMs?: number;
}

/**
 * A message's push: the particular message this phone was chosen for, and the stay whose read
 * marker can cancel it. A later line from a blocked sender, from the reader or after a departure cannot
 * keep a read alert alive. An errand card has its own recipient rule and still uses the current own chat.
 */
type MessageTarget = Phone & { conversationId: string; pushSeq: number; membershipId: string; sourceId?: string | null; messageId?: string };

/** A removal tombstone cancels a pending banner. A missing row still gets the generic alert, as before.
 * The read that cancels a message after a probe and at each send attempt; so does clearing the chat. The parameters are the
 * original membership id and this message's seq, immediately after the phone's own parameters.
 * Only a delivery from another thread has a third parameter. Keep the ordinary read as it was. */
const messageParams = (t: MessageTarget) => [t.membershipId, t.pushSeq, ...(t.sourceId ? [t.sourceId] : [])];
const notRead = (n: number, t: MessageTarget): string =>
  `exists (select 1 from memberships ms where ms.id = $${n} and ms.principal_id = d.principal_id and greatest(ms.read_seq, ${clearedSeqSql("ms")}) < $${n + 1}
           and not exists (select 1 from messages m where m.conversation_id = ms.conversation_id and m.seq = $${n + 1} and m.removed_at is not null)
           and (not ${mutedSql("ms")} or exists (
                select 1 from messages m where m.conversation_id = ms.conversation_id and m.seq = $${n + 1} and (${callsSql("ms.principal_id")}))))
   ${t.sourceId ? `and ${sourceAudible(`$${n + 2}`)}` : ""}`;

const messageKey = (t: { conversationId: string; pushSeq: number }): string => `${t.conversationId}:${t.pushSeq}`;
/** A message's collapse id: its banner's, and that of the line a recall puts in the banner's place. */
const bannerId = (messageId: string): string => `message:${createHash("sha256").update(messageId).digest("base64url")}`;

/**
 * A message gets a banner of its own, even if the previous message is still waiting on a ping.
 * Keep the conversation as the thread only. APNs may have taken the first POST even when we
 * never heard its answer. Give every attempt and later announcement of this one message the
 * same collapse id. Hash the stored bigint as text so the counter stays off the wire and two
 * ids beyond JavaScript's safe integers stay distinct. The prefix and digest take 51 of 64 bytes.
 * Only ordinary messages carry this id. An errand notice shares the read check and keeps its
 * own rules for which notices ring.
 * A departure, removal or change of seat after posting does not withdraw it. Look only for a
 * read on the original stay, even if it has ended. The join marker of a later stay is not a read.
 */
const MESSAGE_PUSH: PushKind<MessageTarget> = {
  key: messageKey,
  badgeKey: (t) => t.conversationId,
  collapseId: (t) => t.messageId === undefined ? undefined : bannerId(t.messageId),
  payload: (t, badge) => pushPayload(t.conversationId, undefined, badge),
  alert: (db, read, t, detail) => namedMessage(db, read, t.principalId, t.conversationId, t.pushSeq, detail),
  withAlert: (t, alert, badge) => pushPayload(t.conversationId, alert, badge),
  named: (t, alert, identity, badge) => namedPayload(t.conversationId, alert, identity, badge),
  absorb() {},
  async stillWanted(db, t) {
    const { rowCount } = await db.query(
      `select 1 from push_devices d where ${unchangedPhone(1)} and ${notRead(5, t)}`,
      [...phoneParams(t), ...messageParams(t)],
    );
    return (rowCount ?? 0) > 0;
  },
};

// An errand shares a message's seat and read checks. Its card is system copy and never acquires
// a communication avatar or any other field of a person's message.
const ERRAND_PUSH: PushKind<MessageTarget> = {
  ...MESSAGE_PUSH,
  alert: (db, read, t, detail) => errandAlert(db, read, t.principalId, t.conversationId, t.pushSeq, detail),
};

/**
 * The seats are decided at posting (messages/model.ts insertMessage). Even an empty list is final.
 * Join those stays to lasting sessions and check blocks either way with the sender's person as before.
 * This never grants access to history: the alert's detail still goes through ordinary current visibility.
 * Keep every eligible seq and its own stay together, even in a batch announced after a single commit.
 */
async function messageTargets(db: Db, messages: StoredMessage[]): Promise<MessageTarget[]> {
  // A report arrives as text. Take just the thread reference that errands/deliver.ts stored with
  // it, also when the sweep announces it again. No part of the report itself goes to this lookup.
  const { rows } = await db.query<PhoneRow & { message_id: string; conversation_id: string; push_seq: string; membership_id: string; source_id: string | null }>(
    `select distinct on (m.conversation_id, d.id, m.seq) ${PHONE_COLUMNS}, m.message_id, m.conversation_id, m.seq as push_seq, r.id as membership_id, m.source_id
       from jsonb_to_recordset($1::jsonb) as m (message_id text, conversation_id uuid, seq bigint, sender_id uuid, seats uuid[], mentioned uuid[], source_id uuid)
       join principals snd on snd.id = m.sender_id
       join memberships r on r.id = any(coalesce(m.seats, ${alertSeatsSql}))
       join push_devices d on d.principal_id = r.principal_id
       ${LASTING_SESSION}
      where (not ${mutedSql("r")} or array[r.principal_id, m.conversation_id] && m.mentioned)
        and (m.source_id is null or ${sourceAudible("m.source_id")})
        and not ${blockedEitherWay("r.principal_id", "coalesce(snd.owner_id, snd.id)")}
      order by m.conversation_id, d.id, m.seq`,
    [JSON.stringify(messages.map((m) => ({
      message_id: m.id, conversation_id: m.conversationId, seq: m.seq, sender_id: m.senderId, seats: m.alertSeats, mentioned: m.mentions?.map((call) => call.id) ?? [],
      source_id: m.body.report === true ? (m.body.errand as { conversationId?: string } | undefined)?.conversationId : undefined,
    })))],
  );
  return rows.map((r) => ({ ...phoneOf(r), messageId: r.message_id, conversationId: r.conversation_id, pushSeq: Number(r.push_seq), membershipId: r.membership_id, sourceId: r.source_id }));
}

/** `watching`: taken out as a person while their Agents stay. The stay goes on, so the chat is there to open. */
type GroupTarget = MessageTarget & { removed: boolean; watching: boolean; actorId: string };

/**
 * An invitation belongs to the stay, or the speaking seat of a watcher seated in place (`attention_after_seq`), beginning at this
 * notice; a removal belongs to the stay ending at it. The people receiving the ordinary conversation refresh include every bystander, and after
 * a removal the one person we do want is already gone. Match the boundary and the addressee on
 * the committed notice. A removal that left the person's Agents in ends no stay: it is told to the same
 * person, who watches from there on. A group started with Agents tells an invited person the same.
 */
async function groupTargets(db: Db, message: StoredMessage): Promise<GroupTarget[]> {
  const { rows } = await db.query<PhoneRow & { membership_id: string }>(
    `select ${PHONE_COLUMNS}, ms.id as membership_id
       from messages m join conversations c on c.id = m.conversation_id
            and (c.type = 'group' or exists (select 1 from agent_groups ag where ag.conversation_id = c.id))
       join memberships ms on ms.conversation_id = c.id and ms.principal_id <> m.sender_id
       join push_devices d on d.principal_id = ms.principal_id
       ${LASTING_SESSION}
      where m.conversation_id = $1 and m.seq = $2 and m.kind = 'system' and not ${mutedSql("ms")}
        and not ${blockedEitherWay("ms.principal_id", "m.sender_id")}
        and case m.body ->> 'event'
              when 'group_created' then ms.left_seq is null and ms.joined_seq = 0 and (m.body -> 'memberIds') ? ms.principal_id::text
              when 'member_joined' then ms.left_seq is null and m.seq - 1 in (ms.joined_seq, ms.attention_after_seq)
                                    and m.body ->> 'principalId' = ms.principal_id::text
              when 'member_removed' then m.body ->> 'principalId' = ms.principal_id::text
                                     and case when m.body ? 'watching' then ms.left_seq is null and ms.joined_seq < m.seq else ms.left_seq = m.seq end
              else false end`,
    [message.conversationId, message.seq],
  );
  return rows.map((r) => ({
    ...phoneOf(r), conversationId: message.conversationId, membershipId: r.membership_id, pushSeq: message.seq,
    removed: message.body.event === "member_removed", watching: message.body.watching === true, actorId: message.senderId,
  }));
}

// There is no chat to open after a removal. Do not offer a dead link or send the old id. Keep
// the read and mute checks on that particular stay, including when the phone answered no ping.
function groupPayload(t: GroupTarget, alert: Alert = { title: PRODUCT_NAME, body: PUSH_BODY }, badge?: number): string {
  return t.removed && !t.watching
    ? JSON.stringify({ aps: { alert, sound: "default", ...badged(badge) }, path: "/" })
    : pushPayload(t.conversationId, alert, badge);
}

const GROUP_PUSH: PushKind<GroupTarget> = {
  key: (t) => `group:${t.conversationId}:${t.pushSeq}`,
  collapseId: () => undefined,
  payload: (t, badge) => groupPayload(t, undefined, badge),
  alert: (db, _read, t, detail) => groupAlert(db, t, detail),
  withAlert: groupPayload,
  absorb() {},
  checkAtSend: true,
  async stillWanted(db, t) {
    const { rowCount } = await db.query(
      `select 1 from push_devices d join memberships ms on ms.id = $5 and ms.principal_id = d.principal_id
        where ${unchangedPhone(1)} and not ${mutedSql("ms")} and ms.read_seq < $6
          and ${t.removed && !t.watching ? "ms.left_seq = $6" : "ms.left_seq is null"} and not ${blockedEitherWay("ms.principal_id", "$7::uuid")}`,
      [...phoneParams(t), t.membershipId, t.pushSeq, t.actorId],
    );
    return (rowCount ?? 0) > 0;
  },
};

/** A request's push: a phone of the person the requests wait for, and the requests it stands for (those folded into it too). */
type RequestTarget = Phone & { requests: WaitingRequest[] };

/**
 * SQL: the people the given requests wait for — each request that still waits gives its person. A friend request pending and
 * not past its deadline (`expires_at`, as the lists read it): its recipient. An add of an Agent still `requested` and not past
 * its `until`, of an Agent that is not deleted, by a subject that is no deleted Agent (as the owner's `waiting` list reads it,
 * social/agent-contacts.ts `contactsOf`): the Agent's owner. Never across a block either way — between the two people of a
 * friend request; between whoever asks (the subject, the person behind it) and the owner or the Agent, as `discoverableSql`
 * has it — although a block cancels the one and ends the other already: a push cannot disagree with the request. Whoever asked
 * is never given. Its four parameters from `$n` (`waitingParams`).
 */
const waitingSql = (n: number): string => `
  select r.to_id as principal_id from friend_requests r
   where r.id = any($${n}::uuid[]) and r.status = 'pending' and r.expires_at >= now() and not ${blockedEitherWay("r.to_id", "r.from_id")}
  union
  select a.owner_id from unnest($${n + 1}::uuid[], $${n + 2}::uuid[]) as w (agent_id, subject_id)
    join agent_contacts c on c.agent_id = w.agent_id and c.subject_id = w.subject_id
    join principals a on a.id = c.agent_id
    join agents ag on ag.principal_id = c.agent_id and ag.deleted_at is null
   where c.state = 'requested' and c.until > now()
     and not exists (select 1 from agents sa where sa.principal_id = c.subject_id and sa.deleted_at is not null)
     and not ${blockedEitherWay("a.owner_id", "c.person_id, c.subject_id")} and not ${blockedEitherWay("c.agent_id", "c.person_id, c.subject_id")}
  union
  -- An Agent friendship still asked for (social/friendships.ts): the owner of the Agent that was asked, while both Agents are there (a
  -- block or a 停止往来 between the two sides ended the row already).
  select fo.owner_id from agent_friendships f
    join principals fo on fo.id = case when f.asked_by = f.lo_id then f.hi_id else f.lo_id end
   where f.id = any($${n + 3}::uuid[]) and f.state = 'requested' and f.until > now()
     and not exists (select 1 from agents fa where fa.principal_id in (f.lo_id, f.hi_id) and fa.deleted_at is not null)`;

function waitingParams(requests: readonly WaitingRequest[]): [string[], string[], string[], string[]] {
  const friends: string[] = [];
  const agents: string[] = [];
  const subjects: string[] = [];
  const friendships: string[] = [];
  for (const r of requests) {
    if ("friendRequestId" in r) friends.push(r.friendRequestId);
    else if ("friendshipId" in r) friendships.push(r.friendshipId);
    else {
      agents.push(r.agentId);
      subjects.push(r.subjectId);
    }
  }
  return [friends, agents, subjects, friendships];
}

/** The phones a request is pushed to: of the person it waits for (`waitingSql`), whose session still lasts. */
async function requestTargets(db: Db, request: WaitingRequest): Promise<RequestTarget[]> {
  const { rows } = await db.query<PhoneRow>(
    `select distinct ${PHONE_COLUMNS}
       from (${waitingSql(1)}) w
       join push_devices d on d.principal_id = w.principal_id
       ${LASTING_SESSION}
      order by d.id`,
    waitingParams([request]),
  );
  return rows.map((r) => ({ ...phoneOf(r), requests: [request] }));
}

/**
 * A request's push, one per phone for every request: its collapse id the constant `REQUESTS_COLLAPSE_ID`, so that several
 * requests show as one notification, and after one is sent none more for that phone within `REQUEST_QUIET_MS`. Still wanted
 * after a probe while the phone is unchanged (`unchangedPhone`) and any request it stands for still waits for its person
 * (`waitingSql`: not withdrawn, accepted, declined, expired or blocked meanwhile).
 */
const REQUEST_PUSH: PushKind<RequestTarget> = {
  quietMs: REQUEST_QUIET_MS,
  key: () => REQUESTS_COLLAPSE_ID,
  collapseId: () => REQUESTS_COLLAPSE_ID,
  payload: (_t, badge) => requestPushPayload(undefined, badge),
  // `full` and `sender` say the same: what was written with a friend request is read in the app (push/alert.ts `requestAlert`).
  alert: (db, _read, t) => requestAlert(db, t.principalId, t.requests),
  withAlert: (_t, alert, badge) => requestPushPayload(alert, badge),
  absorb(out, later) {
    out.requests.push(...later.requests);
  },
  async stillWanted(db, t) {
    const { rowCount } = await db.query(`select 1 from push_devices d where ${unchangedPhone(1)} and d.principal_id in (${waitingSql(5)})`, [
      ...phoneParams(t),
      ...waitingParams(t.requests),
    ]);
    return (rowCount ?? 0) > 0;
  },
};

type AcceptedRequest = { conversationId: string; asker: string; other: string };
type AcceptedTarget = Phone & AcceptedRequest;

/**
 * The first speaker may be an Agent. Its observer is the person who asked, so a speaker-only
 * message lookup would miss the very person waiting for the answer. Keep the two owners' blocks,
 * and ask again at send in case the new chat was muted or the connection ended during a probe.
 */
const acceptanceSeats = `
  from principals a join principals o on o.id = $3
  join memberships ms on ms.conversation_id = $1 and ms.principal_id = coalesce(a.owner_id, a.id) and ms.left_seq is null
  join push_devices d on d.principal_id = ms.principal_id
  ${LASTING_SESSION}
 where a.id = $2 and not ${mutedSql("ms")}
   and not ${blockedEitherWay("ms.principal_id", "o.id, coalesce(o.owner_id, o.id)")}
   and not exists (select 1 from agents x where x.principal_id in (a.id, o.id) and x.deleted_at is not null)
   and (exists (select 1 from friendships f where f.a_id = least(a.id, o.id) and f.b_id = greatest(a.id, o.id))
        or exists (select 1 from agent_contacts c where c.agent_id = o.id and c.subject_id = a.id and c.state = 'live')
        or exists (select 1 from agent_friendships f where f.conversation_id = $1 and f.state = 'live' and f.asked_by = a.id))`;
const acceptedParams = (r: AcceptedRequest) => [r.conversationId, r.asker, r.other];

async function acceptedTargets(db: Db, r: AcceptedRequest): Promise<AcceptedTarget[]> {
  const { rows } = await db.query<PhoneRow>(`select ${PHONE_COLUMNS} ${acceptanceSeats}`, acceptedParams(r));
  return rows.map((p) => ({ ...phoneOf(p), ...r }));
}

const ACCEPTED_PUSH: PushKind<AcceptedTarget> = {
  // The incoming list has its own collapse id and window. An answer opens a particular chat and
  // must not replace an unanswered request, nor keep an unrelated answer from reaching the asker.
  key: (t) => `accepted:${t.conversationId}`,
  collapseId: (t) => `accepted:${t.conversationId}`,
  quietMs: REQUEST_QUIET_MS,
  payload: (t, badge) => pushPayload(t.conversationId, { title: PRODUCT_NAME, body: "你的申请已通过" }, badge),
  alert: (db, _read, t) => acceptedAlert(db, t.principalId, t.asker, t.other),
  withAlert: (t, alert, badge) => pushPayload(t.conversationId, alert, badge),
  absorb() {},
  checkAtSend: true,
  async stillWanted(db, t) {
    const { rowCount } = await db.query(`select 1 ${acceptanceSeats} and ${unchangedPhone(4)}`, [...acceptedParams(t), ...phoneParams(t)]);
    return (rowCount ?? 0) > 0;
  },
};

/** A 留言's push: a phone of the Agent's owner, and the Agent's own conversation it opens. */
type WaitingTarget = Phone & { agentId: string; conversationId: string; noticeId: string; sourceId: string | null };

/**
 * The phones a 留言's notice is pushed to: the Agent's owner's (a current member of the Agent's own conversation, which the push opens),
 * whose session still lasts — while any call of the Agent still waits. The inbox can hold calls from
 * several conversations. Only the stored notice says which conversation to check for this push,
 * even if the owner has already answered the particular call that left it (migration 101, S4R).
 */
async function waitingTargets(db: Db, n: { ownerId: string; agentId: string; noticeId: string }): Promise<WaitingTarget[]> {
  const { rows } = await db.query<PhoneRow & { conversation_id: string; source_id: string | null }>(
    `select distinct ${PHONE_COLUMNS}, ac.conversation_id, n.conversation_id as source_id
       from agent_conversations ac
       join external_waiting_notices n on n.id = $3 and n.agent_id = ac.agent_id and n.owner_id = $1
       join memberships ms on ms.conversation_id = ac.conversation_id and ms.principal_id = $1 and ms.left_seq is null and not ${mutedSql("ms")}
       join push_devices d on d.principal_id = $1
       ${LASTING_SESSION}
      where ac.agent_id = $2 and exists (select 1 from external_waiting c where c.agent_id = $2 and c.owner_id = $1 and c.state = 'waiting')
        and ${sourceAudible("n.conversation_id")}
      order by d.id`,
    [n.ownerId, n.agentId, n.noticeId],
  );
  return rows.map((r) => ({ ...phoneOf(r), agentId: n.agentId, noticeId: n.noticeId, conversationId: r.conversation_id, sourceId: r.source_id }));
}

/**
 * A 留言's push, one per phone and Agent at a time: its collapse id the Agent's own conversation (a later push of it replaces the earlier
 * on the phone), opening that conversation (`c`) at any preview detail. Still wanted after a probe while the phone is unchanged and
 * a call of the Agent still waits.
 */
const WAITING_PUSH: PushKind<WaitingTarget> = {
  key: (t) => `waiting:${t.agentId}`,
  collapseId: (t) => t.conversationId,
  payload: (t, badge) => pushPayload(t.conversationId, undefined, badge),
  checkAtSend: true,
  alert: (db, _read, t, detail) => waitingAlert(db, t.principalId, t.agentId, t.noticeId, detail),
  withAlert: (t, alert, badge) => pushPayload(t.conversationId, alert, badge),
  absorb() {},
  async stillWanted(db, t) {
    const { rowCount } = await db.query(
      `select 1 from push_devices d where ${unchangedPhone(1)} and exists (select 1 from external_waiting c where c.agent_id = $5 and c.owner_id = d.principal_id and c.state = 'waiting')
        and exists (select 1 from memberships ms where ms.principal_id = d.principal_id and ms.conversation_id = $6 and ms.left_seq is null and not ${mutedSql("ms")})
        and ${sourceAudible("$7")}`,
      [...phoneParams(t), t.agentId, t.conversationId, t.sourceId],
    );
    return (rowCount ?? 0) > 0;
  },
};

/**
 * The phones a badge-only push goes to (part 3): the person's, whose session still lasts, but the reading session's (`exclude`) —
 * that phone's app sets its own icon from what it reads. Never a browser: what it shows goes by what was read, not by a number.
 */
async function badgePhones(db: Db, principalId: string, exclude: string): Promise<Phone[]> {
  const { rows } = await db.query<PhoneRow>(
    `select ${PHONE_COLUMNS} from push_devices d ${LASTING_SESSION}
      where d.principal_id = $1 and d.session_id is distinct from $2 and d.env <> 'web'
      order by d.id`,
    [principalId, exclude],
  );
  return rows.map(phoneOf);
}

/**
 * An alert's badge (part 2): the person's number, read ONCE while the alert is prepared — never while it is sent (`payloadOf` runs with a
 * place of the sender held, and again for every retry). `value` once the reading is there; nothing if it failed or is not there yet.
 */
interface Badge {
  readonly value: number | undefined;
}

/** The push out, with the reading of its most recent preparation, shared by all attempts. */
type Prepared<T extends Phone> = { t: T; number: { latest?: Badge; held: number } };

/**
 * Pushes to phones (README "Push notifications"). Listens to every stored message (after its commit, as the hub does) and,
 * for those that count (`countsForPush`), pushes each target phone (`messageTargets`) unless its own session is present: it has an
 * open socket at the hub AND that socket answers a ping within `PRESENCE_PROBE_MS` (the page closes its socket when the app
 * goes to the background; a suspended app whose close never got out leaves an open socket that cannot answer — pushed after
 * the probe instead of never). A browser's page answers in the background too, so it is asked whether it is in front (`Hub.inFront`). One banner for each message. The repeat announcement of the same message
 * while its push is out counts once (`coalesced`). The conversation groups the banners on the phone.
 * A request that newly waits for a person's answer (`requestWaiting`, called by its route after the commit) is pushed to that
 * person's phones the same way (`requestTargets`, `REQUEST_PUSH`), one push per phone for all requests at a time, and none
 * more to a phone within `REQUEST_QUIET_MS` of one that was sent to it.
 * Every alert carries the person's number on the app icon (`aps.badge`, read once while it is prepared: `badgesOf`), and a read
 * elsewhere corrects their other phones a little later with a badge-only push (`badgeMayHaveChanged`; docs/design/2026-12-12-app-icon-number.md).
 * A dead token (410, `BadDeviceToken`) deletes the device; a configuration refusal pauses pushes in the sender and is said
 * once per class. Never logs a token, a conversation's id, a request's, a person or any text: counters only (`flush`), every
 * `SUMMARY_EVERY_MS` and at the stop.
 */
export function createNotifier(deps: NotifierDeps): Notifier {
  const { db, apns, presence, log } = deps;
  const web = deps.web ?? null;
  const now = deps.now ?? Date.now;
  const under = new Set<Promise<unknown>>();
  const said = new Set<string>();
  /**
   * The quiet windows (`PushKind.quietMs`: the requests'), by `<device id>:<person>:<key>`: until when no push of that key goes
   * to that phone for the person signed in on it (another account registering the same token starts with none). Set only when APNs took one (`sent`): a phone that was present, a push no longer wanted, one that failed or went to a
   * dead token told the person nothing. In memory (a restart forgets them); one that is over is forgotten when it is next read
   * and by the timer (`sweepExpired`), so the map holds at most the phones sent such a push in the last window.
   */
  const quietUntil = new Map<string, number>();
  const inQuiet = (key: string): boolean => {
    const until = quietUntil.get(key);
    if (until === undefined) return false;
    if (now() < until) return true;
    quietUntil.delete(key);
    return false;
  };
  const forgetQuiet = (): void => {
    const at = now();
    for (const [key, until] of quietUntil) if (until <= at) quietUntil.delete(key);
  };
  /**
   * The phones each message's banner went to, by `messageKey`, the oldest message first; those past `BANNER_KEPT_MS` go as the next banner
   * is noted. Noted as its push goes to the sender, with what is known once that push is over: whether the phone may have it (`shown`: APNs
   * took it, or never answered) — so a recall in between finds the phone, and one APNs refused the banner of is told nothing. Ids and tokens
   * alone, never what the banner said.
   */
  const banners = new Map<string, { until: number; collapseId: string; phones: Map<string, { phone: Phone; shown: Promise<boolean> }> }>();
  function noteBanner(t: MessageTarget, shown: Promise<boolean>): void {
    if (t.messageId === undefined) return;
    const at = now();
    for (const [key, banner] of banners) {
      if (banner.until > at) break;
      banners.delete(key);
    }
    const key = messageKey(t);
    const banner = banners.get(key) ?? { until: at + BANNER_KEPT_MS, collapseId: bannerId(t.messageId), phones: new Map<string, { phone: Phone; shown: Promise<boolean> }>() };
    const phone = { id: t.id, principalId: t.principalId, sessionId: t.sessionId, token: t.token, env: t.env, p256dh: t.p256dh, auth: t.auth, seenAt: t.seenAt };
    // (Announced again, the message can be pushed twice: the phone has its banner when either push reached it.)
    const before = banner.phones.get(t.id)?.shown;
    banner.phones.set(t.id, { phone, shown: before ? Promise.all([before, shown]).then((either) => either.includes(true)) : shown });
    banners.set(key, banner);
  }
  let stats: PushStats = { sent: 0, removed: 0, present: 0, coalesced: 0, stale: 0, failed: {} };
  let closed = false;
  let closing: Promise<void> | null = null;

  if (apns === null && (deps.missing.length > 0 || deps.malformed.length > 0)) {
    // Names only: never a value (the key is a secret). Without both Team and bundle ids the universal-links file is off too,
    // and the line says so: an operator who set up the links alone would otherwise read only "push off".
    log.warn(
      { metric: "push_off", missing: deps.missing, malformed: deps.malformed, links: deps.links ? "on" : "off" },
      deps.links
        ? "push notifications to phones are off: these Apple variables are missing or malformed (a malformed one is ignored; fix it and restart)"
        : "push notifications to phones and universal links are off: these Apple variables are missing or malformed (a malformed one is ignored; fix it and restart)",
    );
  } else if (apns !== null && (deps.malformed.length > 0 || deps.missing.length === 1)) {
    // The sender is built on the Team and bundle ids (revision 5): the deployment's key pair is optional — the back office may keep
    // one, and both variables unset is no fault. Half a pair, or a malformed one, is not used: said once, by name only.
    log.warn(
      { metric: "push_key_ignored", missing: deps.missing, malformed: deps.malformed },
      "the deployment's APNs key pair is not used: these variables are missing or malformed (fix them and restart); a pair kept on the back office's 外部服务 is used whatever they say",
    );
  }
  /** Whether phones are pushed to: a sender, not stopped, with a pair to sign with now. */
  const phonesReady = (): boolean => apns !== null && !closed && apns.hasKey?.() !== false;
  /** Whether a push is to be made at all: to phones or to browsers (else nothing is read or sent, as without push). */
  const ready = (): boolean => phonesReady() || (web !== null && !closed);
  /**
   * Which devices have a sender, as of now (asked when a push is asked for, before its devices are read): one without is left out wherever
   * devices are read, and counted nowhere.
   */
  function withSender(): (t: Phone) => boolean {
    const phones = phonesReady();
    return (t) => (t.env === "web" ? web !== null : phones);
  }
  /**
   * One push to a device that has a sender (`withSender`), by the one of its kind: this is the one place that chooses. `seq`: that of the
   * message it is about, for a browser alone.
   */
  function send(t: Phone, { seq, ...push }: Omit<ApnsNotification, "token" | "env"> & { seq?: number | undefined }): Promise<ApnsOutcome> {
    if (t.env === "web") return web!.send({ id: t.id, token: t.token, p256dh: t.p256dh!, auth: t.auth!, seq, payload: push.payload });
    return apns!.send({ ...push, token: t.token, env: t.env });
  }

  const count = (why: ApnsFailure, host: DeviceEnv) => {
    stats.failed[why] = (stats.failed[why] ?? 0) + 1;
    // The configuration's refusal is the key's, the ids' or the topic's fault, not a phone's: said once per class and host,
    // by its class and the host alone (the host is a name of Apple's, or `web` for the browsers', not anything of a person's).
    const key = `${why}:${host}`;
    if (CONFIGURATION_FAILURES.has(why) && !said.has(key)) {
      said.add(key);
      log.warn({ metric: "push_config_refused", class: why, host }, CONFIGURATION_ADVICE[why]?.(host) ?? "APNs refused the configuration");
    }
  };

  const read: ReadConfig = deps.read ?? { siteModels: [] };
  /** Who a named alert names, as the payload carries it: the avatars' keys made signed links (`deps.avatars`), or none. */
  async function identityOf(a: NamedAlert): Promise<Identity> {
    const link = (kind: AvatarKind, id: string, key: string | null): Promise<string | null> => (key && deps.avatars ? deps.avatars.url(kind, id, key) : Promise.resolve(null));
    return {
      from: { id: a.from.id, name: a.from.name, avatar: await link("p", a.from.id, a.from.avatarKey) },
      group: a.group && { name: a.group.name, members: a.group.members, avatar: await link("g", a.group.id, a.group.avatarKey) },
      mention: a.mention,
    };
  }
  async function stillTheirs(t: Phone | MessageTarget, preview?: NotificationDetail): Promise<"current" | "generic" | null> {
    // The sender can wait for a place or retry without ever probing a socket. At both ownership
    // checks a read of this message has the same effect as a read during a probe.
    // Converting a picture can wait on storage. Check the preview against the same snapshot as
    // the phone. The original stay still earns a banner after departure, but no longer its words.
    const params = [t.id, t.token, t.principalId, ...("membershipId" in t ? messageParams(t) : [])];
    const allowed = preview ? `coalesce((select notification_detail from accounts where principal_id = d.principal_id),
                                      '${DEFAULT_NOTIFICATION_DETAIL}') = $${params.length + 1}` : "true";
    if (preview) params.push(preview);
    const visible = preview && "membershipId" in t && !("removed" in t) ? `and exists (
      select 1 from (select $3::uuid as reader_id) r cross join messages m ${visibleJoin("r.reader_id")}
        join principals p on p.id = m.sender_id
       where vis.id = $4 and m.seq = $5 and not (m.body @> '{"removed":true}') and not ${messageBlocked("r.reader_id")})` : "";
    const { rowCount, rows } = await db.query<{ allowed: boolean }>(
      `select ${allowed} ${visible} as allowed from push_devices d
        where d.id = $1 and d.token = $2 and d.principal_id = $3
          and exists (select 1 from "session" s where s.id = d.session_id and s."expiresAt" > now())
          ${"membershipId" in t ? `and ${notRead(4, t)}` : ""}`,
      params,
    );
    if (!rowCount) return null;
    return !preview || rows[0]?.allowed ? "current" : "generic";
  }
  /** A person's number on the app icon (sync/unread.ts): one statement, outside any transaction. */
  const numberOf = deps.unreadTotal ?? (async (principalId: string): Promise<number> => (await unreadTotal(db, principalId, read)).total);
  /** Readings of the number in flight now (`BADGE_COUNTS_MAX`). */
  let counting = 0;
  /** A reading of `principalId`'s number started (on its own: `idle` and the stop wait for it), or null: `BADGE_COUNTS_MAX` are in flight. */
  function countOf(principalId: string): Promise<number> | null {
    if (counting >= BADGE_COUNTS_MAX) return null;
    counting++;
    const reading = numberOf(principalId).finally(() => void counting--);
    void start(reading.catch(() => undefined));
    return reading;
  }
  const NO_BADGE: Badge = { value: undefined };
  /**
   * The badges of one preparation (part 2): the first ask for a person starts the reading of their number (`countOf`; the alert never
   * waits for it); every phone of theirs in the same preparation shares it. None when no reading could be started.
   */
  function badgesOf(): (principalId: string) => Badge {
    const badges = new Map<string, Badge>();
    return (principalId) => {
      let badge = badges.get(principalId);
      if (!badge) {
        let value: number | undefined;
        const reading = countOf(principalId);
        reading?.then((n) => void (value = n), () => undefined);
        badge = reading
          ? {
              get value() {
                return value;
              },
            }
          : NO_BADGE;
        badges.set(principalId, badge);
      }
      return badge;
    };
  }
  /**
   * What the push says, decided when it is SENT: called by the sender once its place is held, right before each attempt — the
   * first and every retry (apns.ts `ApnsNotification.payload`) — so nothing read earlier (before a wait for a place, before a retry's
   * wait) is ever sent. Read then, for the phone as it is then: still this phone, this token, the account it was decided for, a session
   * that lasts (else — signed over to another account, signed out — nothing at all: null, since even today's content-free payload
   * names the first account's conversation; checked again once the alert is made); that account's choice then
   * (push/detail.ts); and at `full` or `sender` what push/alert.ts says to them then, of what the push stands for then
   * (the same message or every request folded in). Today's payload at `none`, when nothing more can be said (null), and when anything of it
   * cannot be read — counted (`unreadDetail`), never logged with a name, a text or an id. A failure of the setting or the preview
   * says less, without a number. A failure to check the phone or the read marker sends nothing at all, just as a read does.
   */
  async function payloadOf<T extends Phone>(kind: PushKind<T>, t: T, badge: Badge): Promise<string | null> {
    // Spare the detail reads for a registration already gone. Neither check belongs in the preview's
    // fallback: a failed check gives us no permission to send even the conversation id.
    if (!(await stillTheirs(t).catch(() => false))) return null;
    let payload: string;
    let preview: NotificationDetail | undefined;
    try {
      const detail = await getNotificationDetail(db, t.principalId);
      const alert: Alert | NamedAlert | null = detail === "none" ? null : await kind.alert(db, read, t, detail);
      // A named alert (NOTIF-AV): who it names goes with it, read in this same moment — its avatars' links made now (one that cannot be
      // given is left out, nothing else changes).
      if (alert === null) payload = kind.payload(t, badge.value);
      else if (isNamed(alert) && kind.named) {
        payload = kind.named(t, alert, await identityOf(alert), badge.value);
      } else payload = kind.withAlert(t, alert, badge.value);
      if (alert) preview = detail;
    } catch {
      stats.unreadDetail = (stats.unreadDetail ?? 0) + 1;
      payload = kind.payload(t, undefined);
    }
    // Even reading just the setting takes time. Another device may have read the message meanwhile,
    // or the phone changed hands. Every preview choice and every retry must pass here, badge or none.
    if (kind.checkAtSend && !(await kind.stillWanted(db, t).catch(() => false))) return null;
    const phone = await stillTheirs(t, preview).catch(() => null);
    if (!phone) return null;
    return phone === "generic" ? kind.payload(t, badge.value) : payload;
  }

  /**
   * One push of `kind` to its phone: skipped as present, dropped as no longer wanted after a probe, or sent and its outcome
   * counted. Whether APNs took it (`sent`). `badge`: the person's number, read while the push was prepared (`badgesOf`); a browser shows none.
   */
  async function pushOne<T extends Phone>(kind: PushKind<T>, t: T, prepareBadge: () => Badge): Promise<boolean> {
    // Present only when a socket of its own session is open and answers (a browser's: that its page is in front); else (none, closing,
    // silent, closed meanwhile) pushed.
    if (presence.hasSocketFor(t.sessionId)) {
      if (await (t.env === "web" ? presence.inFront?.(t.sessionId, PRESENCE_PROBE_MS) : presence.probe(t.sessionId, PRESENCE_PROBE_MS))) {
        stats.present++;
        return false;
      }
      // The probe took up to `PRESENCE_PROBE_MS`: what was read before it is asked once more, with what was folded into it since.
      if (!(await kind.stillWanted(db, t))) {
        stats.stale++;
        return false;
      }
    }
    // The person may have left while the phone was being asked. They still get this alert, with the
    // number of the conversations they belong to now. As before, no place in the sender waits for it.
    const badge = t.env === "web" ? NO_BADGE : prepareBadge();
    // What it says is made by the sender when the push goes (after its place is held, again for a retry): `payloadOf`.
    // Each attempt keeps its own seq and membership. Only the number is shared between banners.
    const about = "pushSeq" in t ? (t as Phone as MessageTarget) : undefined;
    const sending = send(t, { collapseId: kind.collapseId(t), seq: about?.pushSeq, payload: () => payloadOf(kind, { ...t }, badge) });
    if (about) noteBanner(about, sending.then((r) => r.outcome === "sent" || r.unanswered === true, () => true));
    const result = await sending;
    if (result.outcome === "sent") stats.sent++;
    else if (result.outcome === "withdrawn") stats.stale++;
    else if (result.outcome === "gone") {
      if (await removeDeadDevice(db, t)) stats.removed++;
    } else count(result.why, t.env);
    return result.outcome === "sent";
  }

  /**
   * The pushes of one kind: of the phones `read` gives, each pushed (`pushOne`) unless that phone's push of the same key is out
   * already — then folded into it (`PushKind.absorb`) and counted `coalesced` — or, for a kind with a quiet window, that phone is
   * in it (`coalesced` too; asked before any probe is spent). The pushes out, by `<device id>:<person>:<key>`, are the targets
   * as they now stand: what is folded into one is what the re-check after its probe asks about (the message itself, or every request that joined). A key is held until its push is over, and a window, when that push was sent, is set
   * before the key is let go — in the same step, so that a push racing it finds the one or the other, never neither. The person
   * is in the key: a token registered by another account keeps its device row (devices.ts `registerDevice`), and its new person
   * neither inherits the previous person's window nor has a push folded into one the re-check would then drop as theirs.
   * Each preparation reads each of its people's number once (`badgesOf`): a push made takes its own; one folded into a push out
   * leaves it the newer reading. Each distinct message keeps its own words and marker.
   */
  function pushesOf<T extends Phone>(kind: PushKind<T>, out = new Map<string, Prepared<T>>()): (read: () => Promise<T[]>) => Promise<void> {
    // A later preparation can finish before the first gets a place. Keep one current number for
    // those outstanding banners, just as before stacking. Drop the reference with the last send;
    // this is never a cache of the number last sent to a phone (the app can change that itself).
    const numbers = new Map<string, Prepared<T>["number"]>();
    async function pushOnce(t: T, badgeOf: (principalId: string) => Badge): Promise<void> {
      const key = `${t.id}:${t.principalId}:${kind.key(t)}`;
      const already = out.get(key);
      if (already) {
        kind.absorb(already.t, t);
        if (t.env !== "web") already.number.latest = badgeOf(t.principalId);
        stats.coalesced++;
        return;
      }
      if (kind.quietMs !== undefined && inQuiet(key)) {
        stats.coalesced++;
        return;
      }
      const group = kind.badgeKey ? `${t.id}:${t.principalId}:${kind.badgeKey(t)}` : key;
      const number = numbers.get(group) ?? { held: 0 };
      number.held++;
      numbers.set(group, number);
      out.set(key, { t, number });
      try {
        const prepare = () => {
          number.latest = badgeOf(t.principalId);
          return { get value() { return number.latest?.value; } };
        };
        if ((await pushOne(kind, t, prepare)) && kind.quietMs !== undefined) quietUntil.set(key, now() + kind.quietMs);
      } finally {
        if (--number.held === 0) numbers.delete(group);
        out.delete(key);
      }
    }
    return async (read) => {
      let found: T[];
      const reachable = withSender();
      const badgeOf = badgesOf();
      try {
        found = (await read()).filter(reachable);
      } catch (err) {
        // Nobody is pushed for this; the message or the request reaches its people by every other way as ever.
        log.warn({ metric: "push_targets_failed", code: (err as { code?: string }).code }, "push: who to push to could not be read");
        return;
      }
      await Promise.all(
        found.map((t) =>
          pushOnce(t, badgeOf).catch((err: unknown) => {
            log.warn({ metric: "push_failed", code: (err as { code?: string }).code }, "push: a push could not be finished");
          }),
        ),
      );
    };
  }

  const messagesOut = new Map<string, Prepared<MessageTarget>>();
  const pushMessages = pushesOf(MESSAGE_PUSH, messagesOut);
  const pushGroup = pushesOf(GROUP_PUSH);
  // A phone can be waiting for a place in the sender when its person leaves or changes seats. Refresh
  // only those people — never everyone else in the conversation, or three waiting phones would exhaust
  // BADGE_COUNTS_MAX and strip later phones' badges — and skip entries still probing (not prepared yet:
  // their own prepare() reads the post-change number once the probe ends). Replace the pending number
  // once per person across phones. Never withdraw the alert, start another one or make a send wait.
  const offMembership = deps.conversations.onMembershipChanged((id, _people, seatChanged) => {
    if (messagesOut.size === 0 || !ready() || seatChanged.length === 0) return;
    const conv = id.toLowerCase();
    const affected = new Set(seatChanged.map((p) => p.toLowerCase()));
    const badgeOf = badgesOf();
    for (const entry of messagesOut.values()) {
      if (entry.t.conversationId === conv && entry.number.latest !== undefined && affected.has(entry.t.principalId)) {
        entry.number.latest = badgeOf(entry.t.principalId);
      }
    }
  });
  const pushRequests = pushesOf(REQUEST_PUSH);
  const pushAccepted = pushesOf(ACCEPTED_PUSH);
  const pushWaiting = pushesOf(WAITING_PUSH);
  /**
   * Runs a job on its own (`idle` and the stop wait for it), and gives it back. A job never rejects: `pushesOf` and the sweep
   * catch every failure.
   */
  const start = <R>(job: Promise<R>): Promise<R> => {
    const tracked: Promise<R> = job.finally(() => under.delete(tracked));
    under.add(tracked);
    return tracked;
  };

  /** The errands' pushes out now, by `<device id>:<person>:errands` (one at a time a phone, as `pushesOf` holds its keys). */
  const errandsOut = new Set<string>();
  const errandQuietMs = deps.errandQuietMs ?? 10 * 60_000;
  /**
   * A phone's errand quiet window is kept in the database (`errand_marks`, key `errand-push:<device id>:<person>`, `at` the moment its
   * push was taken), so that two service processes, or one before and after a restart, never ring one phone twice inside it (fix round 3,
   * finding 5). Claimed in one statement before the push (only when no window stands); let go again when no push went out.
   */
  const quietKey = (key: string): string => `errand-push:${key}`;
  const claimQuiet = async (key: string, at: number): Promise<boolean> =>
    ((
      await db.query(
        `insert into errand_marks (key, at) values ($1, to_timestamp($2::double precision / 1000))
         on conflict (key) do update set at = excluded.at where errand_marks.at <= to_timestamp($3::double precision / 1000)
         returning 1`,
        [quietKey(key), at, at - errandQuietMs],
      )
    ).rowCount ?? 0) > 0;
  const releaseQuiet = (key: string, at: number): Promise<unknown> =>
    db.query("delete from errand_marks where key = $1 and at = to_timestamp($2::double precision / 1000)", [quietKey(key), at]);
  /**
   * An errand notice (`errandReceived`): to each of its owner's phones unless that phone's errand push is out or in its quiet window (`coalesced`,
   * asked before any probe), else pushed as a message's push is (`pushOne`: present, re-checked after a probe — a phone that has read the
   * card meanwhile is not pushed); a push APNs took opens the window. Never rejects.
   */
  async function pushErrand(r: { conversationId: string; ownerId: string; seq: number }): Promise<void> {
    let found: MessageTarget[];
    const reachable = withSender();
    try {
      found = (await errandTargets(db, r)).filter(reachable);
    } catch (err) {
      log.warn({ metric: "push_targets_failed", code: (err as { code?: string }).code }, "push: who to push to could not be read");
      return;
    }
    const badgeOf = badgesOf();
    await Promise.all(
      found.map(async (t) => {
        const key = `${t.id}:${t.principalId}:${ERRANDS_KEY}`;
        if (errandsOut.has(key) || inQuiet(key)) {
          stats.coalesced++;
          log.info({ metric: "errand_push", outcome: "coalesced" }, "push: an errand's card was coalesced");
          return;
        }
        errandsOut.add(key);
        const at = now();
        let claimed = false;
        try {
          claimed = await claimQuiet(key, at);
          if (!claimed) {
            stats.coalesced++;
            log.info({ metric: "errand_push", outcome: "coalesced" }, "push: an errand's card was coalesced");
            return;
          }
          if (await pushOne(ERRAND_PUSH, t, () => badgeOf(t.principalId))) {
            claimed = false;
            quietUntil.set(key, at + errandQuietMs);
            log.info({ metric: "errand_push", outcome: "sent" }, "push: an errand's card was pushed");
          }
        } catch (err) {
          log.warn({ metric: "push_failed", code: (err as { code?: string }).code }, "push: a push could not be finished");
        } finally {
          // Claimed and nothing went out (present, stale, failed): the window is let go again.
          if (claimed) await releaseQuiet(key, at).catch(() => {});
          errandsOut.delete(key);
        }
      }),
    );
  }

  /**
   * Part 3, per person (by principal id), in memory: the one timer of their correction — `BADGE_DEBOUNCE_MS` after the read that asked
   * first, or the end of their quiet spell (`BADGE_QUIET_MS`) after one was made —, whether a read asks for one (`pending`), and the
   * session whose phone is left out (`except`: the latest reading session's). At most `BADGE_TIMERS_MAX` people at a time.
   */
  const corrections = new Map<string, { timer: { clear(): void }; pending: boolean; except: string }>();
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return { clear: () => clearTimeout(timer) };
    });

  function askCorrection(principalId: string, sessionId: string): void {
    if (!phonesReady()) return;
    const held = corrections.get(principalId);
    if (held) {
      // A read while one waits joins it; one in the quiet spell is corrected once, at its end. The latest reader's phone is spared.
      Object.assign(held, { pending: true, except: sessionId });
      return;
    }
    if (corrections.size >= BADGE_TIMERS_MAX) {
      stats.badge_dropped_cap = (stats.badge_dropped_cap ?? 0) + 1;
      return;
    }
    corrections.set(principalId, { pending: true, except: sessionId, timer: setTimer(() => due(principalId), BADGE_DEBOUNCE_MS) });
  }

  /** A person's timer is due: their correction, if one was asked for, and a quiet spell after it; else they are forgotten. */
  function due(principalId: string): void {
    const held = corrections.get(principalId);
    if (!held) return;
    if (!held.pending || !phonesReady()) {
      corrections.delete(principalId);
      return;
    }
    const except = held.except;
    Object.assign(held, { pending: false, timer: setTimer(() => due(principalId), BADGE_QUIET_MS) });
    start(correct(principalId, except));
  }

  /**
   * One correction: the person's phones but the reading session's (`badgePhones`), their number read once (`countOf`: when no reading
   * can start, `badge_skipped_busy` for each), and to each phone a badge-only push (`badgePayload`) — sent only while at least half of
   * the sender's places are free (`spare`: else `badge_skipped_busy`), and only while the phone is still theirs when it goes
   * (`stillTheirs`, else `stale`). Never rejects.
   */
  async function correct(principalId: string, except: string): Promise<void> {
    let phones: Phone[];
    let payload: string;
    try {
      phones = await badgePhones(db, principalId, except);
      if (phones.length === 0) return;
      const reading = countOf(principalId);
      if (reading === null) {
        stats.badge_skipped_busy = (stats.badge_skipped_busy ?? 0) + phones.length;
        return;
      }
      payload = badgePayload(await reading);
    } catch (err) {
      log.warn({ metric: "push_targets_failed", code: (err as { code?: string }).code }, "push: who to push to could not be read");
      return;
    }
    await sendQuietly(phones, { spare: true, payload });
  }

  /**
   * A push that rings nobody (a correction, a recalled message's line) to each of `phones`, sent only while the phone is still theirs when
   * it goes (`stillTheirs`, else `stale`). A correction (`spare`) has counters of its own. Never rejects.
   */
  async function sendQuietly(phones: readonly Phone[], push: { payload: string; collapseId?: string; spare?: true; seq?: number }): Promise<void> {
    await Promise.all(
      phones.map(async (t) => {
        try {
          const result = await send(t, { ...push, payload: async () => ((await stillTheirs(t).catch(() => false)) ? push.payload : null) });
          if (result.outcome === "sent") {
            if (push.spare) stats.badge_sent = (stats.badge_sent ?? 0) + 1;
            else stats.sent++;
          } else if (result.outcome === "withdrawn") stats.stale++;
          else if (result.outcome === "gone") {
            if (await removeDeadDevice(db, t)) stats.removed++;
          } else if (push.spare && result.why === "overloaded") stats.badge_skipped_busy = (stats.badge_skipped_busy ?? 0) + 1;
          else count(result.why, t.env);
        } catch (err) {
          log.warn({ metric: "push_failed", code: (err as { code?: string }).code }, "push: a push could not be finished");
        }
      }),
    );
  }

  /**
   * Whether `t` is a browser that nothing need be sent to for the recall of a message: Haiyo is in front there, or a page of it runs and the
   * message was read. In both the page closes the notification itself (app/web/src/pages/BrowserNotifications.jsx), and a push would put
   * a new one before somebody who has nothing left to be told.
   */
  async function seesToItself(t: Phone, conversationId: string, seq: number): Promise<boolean> {
    if (t.env !== "web" || !presence.hasSocketFor(t.sessionId)) return false;
    const front = (await presence.inFront?.(t.sessionId, PRESENCE_PROBE_MS)) ?? null;
    if (front !== false) return front === true;
    const { rowCount } = await db.query("select 1 from memberships where conversation_id = $1 and principal_id = $2 and read_seq >= $3 limit 1", [conversationId, t.principalId, seq]);
    return (rowCount ?? 0) > 0;
  }

  /**
   * The line in a recalled message's banner's place (`messageRecalled`), to every phone that may have it (`shown`), each once its own
   * banner's push is over. Unlike an alert this push waits for the number, since it is also what corrects it: one person's reading after
   * another's (`countOf`), and without one the line goes alone. For somebody whose banner went to browsers alone there is none to read. Not
   * to a browser that sees to it itself (`seesToItself`; when that cannot be read, the line goes).
   */
  async function replaceBanner(
    conversationId: string,
    seq: number,
    banner: { collapseId: string; phones: ReadonlyMap<string, { phone: Phone; shown: Promise<boolean> }> },
  ): Promise<void> {
    const reachable = withSender();
    const went = [...banner.phones.values()].filter(({ phone }) => reachable(phone));
    const sends: Promise<void>[] = [];
    for (const person of new Set(went.map(({ phone }) => phone.principalId))) {
      const icon = went.some(({ phone }) => phone.principalId === person && phone.env !== "web");
      const badge = icon ? await countOf(person)?.catch(() => undefined) : undefined;
      const line = { payload: recalledPayload(conversationId, badge), collapseId: banner.collapseId, seq };
      for (const { phone, shown } of went) {
        if (phone.principalId === person) sends.push(shown.then(async (yes) => (yes && !(await seesToItself(phone, conversationId, seq).catch(() => false)) ? sendQuietly([phone], line) : undefined)));
      }
    }
    await Promise.all(sends);
  }

  const off = deps.conversations.onMessages((messages) => {
    if (!ready()) return;
    for (const m of messages) {
      if (m.kind === "system" && (m.body.event === "group_created" || m.body.event === "member_joined" || m.body.event === "member_removed")) {
        start(pushGroup(() => groupTargets(db, m)));
      }
    }
    const counted = messages.filter(countsForPush);
    if (counted.length === 0) return;
    start(pushMessages(() => messageTargets(db, counted)));
  });

  function flush(): PushStats {
    const counted = stats;
    stats = { sent: 0, removed: 0, present: 0, coalesced: 0, stale: 0, failed: {} };
    const failed = Object.values(counted.failed).reduce((n, k) => n + (k ?? 0), 0);
    const badges = (counted.badge_sent ?? 0) + (counted.badge_skipped_busy ?? 0) + (counted.badge_dropped_cap ?? 0);
    if (counted.sent + counted.removed + counted.present + counted.coalesced + counted.stale + failed + (counted.unreadDetail ?? 0) + badges > 0) log.info({ metric: "push", ...counted }, "push: counters since the last line");
    return counted;
  }

  /**
   * The phones of expired sessions deleted (push/devices.ts `removeExpiredDevices`), counted, and the quiet windows that are
   * over forgotten; on this timer, which always runs — with or without APNs (phones are registered either way), whatever
   * `MEMORY.changesSweepMs` says.
   */
  function sweepExpired(): Promise<number> {
    if (closed) return Promise.resolve(0);
    forgetQuiet();
    return start(
      removeExpiredDevices(db).then(
        (n) => {
          if (n > 0) log.info({ metric: "push_devices_expired", removed: n }, "phones of expired sessions were removed");
          return n;
        },
        (err: unknown) => {
          log.warn({ code: (err as { code?: string }).code }, "push device sweep failed; trying again next interval");
          return 0;
        },
      ),
    );
  }

  const everyMs = deps.everyMs ?? SUMMARY_EVERY_MS;
  const timer =
    everyMs > 0
      ? setInterval(() => {
          flush();
          void sweepExpired();
        }, everyMs)
      : null;
  timer?.unref();

  async function stop(): Promise<void> {
    closed = true;
    off();
    offMembership();
    if (timer) clearInterval(timer);
    for (const held of corrections.values()) held.timer.clear();
    corrections.clear();
    // One deadline for all of it. The senders first: their retry waits end at once and their connections — a closing one too —
    // are destroyed by their grace, so nothing here can hold the stop for a slow APNs; then what is under way, until the
    // deadline.
    const deadline = Date.now() + STOP_WAIT_MS;
    await Promise.all([apns, web].map((sender) => sender?.close(Math.min(CLOSE_GRACE_MS, STOP_WAIT_MS))));
    let waited: NodeJS.Timeout | undefined;
    await Promise.race([
      (async () => {
        while (under.size > 0) await Promise.allSettled([...under]);
      })(),
      new Promise<void>((resolve) => {
        waited = setTimeout(resolve, Math.max(0, deadline - Date.now()));
        waited.unref();
      }),
    ]);
    clearTimeout(waited);
    quietUntil.clear();
    banners.clear();
    flush();
  }

  return {
    async idle() {
      while (under.size > 0) await Promise.allSettled([...under]);
    },
    flush,
    sweepExpired,
    get ticking() {
      return timer !== null && !closed;
    },
    get quietWindows() {
      return quietUntil.size;
    },
    requestWaiting(request) {
      if (!ready()) return;
      start(pushRequests(() => requestTargets(db, request)));
    },
    requestAccepted(request) {
      if (!ready()) return;
      start(pushAccepted(() => acceptedTargets(db, request)));
    },
    errandReceived(r) {
      if (!ready() || deps.errandsEnabled === false) return;
      start(pushErrand(r));
    },
    waitingLeft(n) {
      if (!ready()) return;
      start(pushWaiting(() => waitingTargets(db, n)));
    },
    badgeMayHaveChanged: askCorrection,
    messageRecalled(conversationId, seq) {
      const key = messageKey({ conversationId: conversationId.toLowerCase(), pushSeq: seq });
      const banner = banners.get(key);
      if (banner === undefined || banner.until <= now() || !ready()) return;
      banners.delete(key);
      start(replaceBanner(conversationId, seq, banner));
    },
    close() {
      closing ??= stop();
      return closing;
    },
  };
}
