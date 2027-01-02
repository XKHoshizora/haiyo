import { externalWire } from "../messages/principals.ts";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import { formatPoints, lockAccount, midnightAfter, siteDay, siteDayStart } from "../accounts/store.ts";
import type { Config } from "../config.ts";
import { clearedSeqSql } from "../conversations/attention.ts";
import { currentMemberIds, currentMembership, groupsOn, isAgentGroup, lockForWrite, peekConversation, type ConversationType, type WriteLock } from "../conversations/store.ts";
import { appendSystem } from "../conversations/system.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { FAILED_PICTURE, notAcknowledgement, type MessageBody, type StoredMessage, type SystemEvent, type WireMessage } from "../messages/model.ts";
import { drawingRuns, recordFor, REDRAWABLE } from "../images/records.ts";
import { postingRun } from "../messages/read.ts";
import { othersLimitOf, othersReached } from "../metering/others.ts";
import { reach } from "../social/reach.ts";
import { disabledSql } from "../principals/active.ts";
import { originOnlySql, personLinesSql } from "./origin.ts";
import { hushGroup, shutTo, type GroupCause } from "./friends/groups.ts";
import type { FriendChatMessage } from "./friends/worker.ts";
import { refusedInGroup } from "./refusal.ts";
import { groupPlaceSql, placeOf, placeOfType, socialPlaceSql, type Place } from "../social/place.ts";
import { modelRouteOf, modelRoutes, modelUsable, plainRoute, providerOfRoute } from "../models/resolve.ts";
import { agentModelOf, lockAgent, type AgentRow } from "./store.ts";
import { mayTell, tellableRuns } from "../whispers/store.ts";
import { stayOf } from "./summary/store.ts";
import { momentPosted } from "./timers/store.ts";
import { timedOf } from "./timers/words.ts";
import { endCancelled, errandAsks, keepOwed, retryLostTurn, lateMessage, owedOf, ownerInThread, refuseReport, refuseReports, requeueReport, type CancelledRun } from "../errands/engine.ts";
import { endOrHalt, lockErrand, owedSql, requeueOnce } from "../errands/store.ts";
import { queueClamp } from "../errands/basis.ts";
import { hubControl, OFFER_EXPIRES_SECONDS } from "./external/contracts.ts";
import type { EndCause, ErrandStep, ReportKind } from "../errands/types.ts";
import {
  asksOf,
  canReply,
  decideCall,
  decideWaitedCall,
  deferredAskOf,
  deferredAsksOf,
  externalChainNominal,
  incomingErrands,
  interjectionAsk,
  leaveAsks,
  parseStanding,
  partition,
  replacementAsks,
  replyingFor,
  retryAsks,
  standingOf,
  writeAsks,
  writeDeferredAsk,
  type Ask,
  type DeferredAsk,
  type ErrandTuple,
  type ExternalSeam,
  type RetryClaim,
  type ExternalStanding,
  type WaitingCall,
  type WaitingNotice,
  type WithExternal,
  type WithStanding,
} from "./external/authority.ts";

/**
 * Reply runs (`agent_runs` rows of purpose `reply`) as the routes and the send path see them: the trigger, retry, stop,
 * dismiss, the latest run of a conversation, and what a group's members may know of its Agents' replies (`groupRuns`,
 * `runAudience`: the owner the run, everyone else its state). The worker's side is `port-impl.ts`. A run belongs to
 * one conversation (`conversation_id`), and everything here acts on that one: an Agent has at most one queued or
 * running run per conversation (a "pair"), whose lane and caller are fixed as its row is made and never change; a call on a
 * pair with an active run waits in `deferred_calls` (migration 078) until that run ends (`deferCall`, `takeDeferred`). In a group
 * a message calls the Agents its stored mentions mean (`messages.mentions`, decided once when it was sent:
 * mentions.ts; `triggerInGroup`, `triggerFromAgent`), under brakes on Agents calling Agents
 * (the chain limit, the halt, the chain budget) and, on what other people's calls spend of an owner's points, the
 * owner's one number for others' use (`refusedByOthersLimit`). Lock order everywhere: the run's conversation row → `agents` rows
 * (`lockAgent`; several in id order) → run rows → `accounts` rows (several in id order).
 */

export const RUN_STATUSES = ["queued", "running", "done", "failed", "stopped", "cancelled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/**
 * Errors after which trying again does not help. What its owner has to put right first (a key, an address, an account without money, a persona
 * too long) is not one: nothing tells this service that it was, so 重试 is offered from the start and the message need not be written again. A
 * model that is gone (`model_gone`) is `retryable`'s own
 * case: it follows the Agent's model as it is now. So is a refusal of `REFUSED_THERE` once the Agent's route is known: it is
 * retryable on another route than the one refused (`refusedRoute`).
 */
const NOT_RETRYABLE: ReadonlySet<string> = new Set(["agent_deleted", "model_refused", "content_refused"]);
/** The refusals that say something of the route alone: the model on its interface (`model_refused`), the message to that vendor (`content_refused`). */
const REFUSED_THERE: ReadonlySet<string> = new Set(["model_refused", "content_refused"]);

/**
 * Whether run `r`, failed by one of `REFUSED_THERE`, would be tried again on the route it was refused on: the Agent's route now (`route`,
 * models/resolve.ts `modelRoutes`) is the one the run was admitted on (`r.route`), or that one is not known (a run from before it
 * was recorded). A switch of model, of interface or of the interface's address is another route. That the model has answered there since
 * is one too for `model_refused`, and says nothing of a message refused for its content: that vendor would refuse it again.
 */
const refusedRoute = (r: Pick<RunRow, "error" | "route">, route: string): boolean =>
  r.route == null || r.route === (r.error === "content_refused" ? plainRoute(route) : route);

/**
 * The one rule of `retryable` (README "Run"): the run failed, trying it again as it is may work (not after an error of
 * `NOT_RETRYABLE`), and the Agent's model is there to call — while it is not, a retry is refused (409 `model_gone`, `retryRun`),
 * and a run that failed `model_gone` is retryable again once it is. `route`: the Agent's model's route as the reader knows it now
 * (`GET …/run`, `GET …/runs`: models/resolve.ts `modelRoutes`, null when it is not there to call); then a run refused
 * there (`REFUSED_THERE`) is retryable once that route is another than the one it was refused on (`refusedRoute`). Absent: as it was when
 * the run ended — usable, unless it ended `model_gone`, and a refused run not retryable.
 */
export const retryable = (r: Pick<RunRow, "status" | "error" | "route">, route?: string | null): boolean => {
  if (r.status !== "failed") return false;
  if (route === undefined) return r.error !== "model_gone" && !NOT_RETRYABLE.has(r.error ?? "");
  if (route === null) return false;
  if (REFUSED_THERE.has(r.error ?? "")) return !refusedRoute(r, route);
  return !NOT_RETRYABLE.has(r.error ?? "");
};

/**
 * What `retryable` reads as the route of an external Agent's run (it has no model): a route while its product can reply (`ok`: bound,
 * and THE evaluator would retry it), null — "not there to call" — otherwise. Never compared with a refused route: an external run is
 * never refused by one of `REFUSED_THERE`.
 */
export const externalRoute = (ok: boolean): string | null => (ok ? "external" : null);

/**
 * Each failed one of `rows` that is a told reply gets `tellable` and `tellable_until` (whispers/store.ts `tellableRuns`,
 * THE rule), in place: so its owner's wire offers 重试 only while its whisper may be told again, and says until when. One
 * statement; others are left as they are.
 */
export async function withTellable<R extends RunRow>(q: Queryable, rows: readonly R[], ttlHours: number): Promise<readonly R[]> {
  const failed = rows.filter((r) => r.status === "failed");
  if (failed.length === 0) return rows;
  const tellable = await tellableRuns(q, failed.map((r) => r.id), ttlHours);
  for (const r of failed) {
    const t = tellable.get(r.id);
    if (!t) continue;
    r.tellable = t.may;
    r.tellable_until = t.until;
  }
  return rows;
}

/**
 * Each failed one of `rows` whose messages are all from before a new topic its owner began since (`startedOver`) gets `started_over`, in
 * place: 重试 of it would be refused (`retryRun`), so its owner's wire does not offer it. For runs of an Agent's own conversation (there is no
 * topic elsewhere); one statement, only for a failure. A timer's reply is made from its fact, whatever the topic.
 */
export async function withStartedOver<R extends RunRow>(q: Queryable, rows: readonly R[]): Promise<readonly R[]> {
  const failed = rows.filter((r) => r.status === "failed");
  if (failed.length === 0) return rows;
  const over = await q.query<{ id: string }>(
    `select r.id from agent_runs r
      where r.id = any($1::uuid[]) and r.timed is null
        and exists (select 1 from messages m where m.conversation_id = r.conversation_id and m.seq >= r.covers_seq
                       and m.kind = 'system' and m.body ->> 'event' = 'topic_reset')`,
    [failed.map((r) => r.id)],
  );
  for (const r of failed) if (over.rows.some((o) => o.id === r.id)) r.started_over = true;
  return rows;
}

/**
 * The run slot its owner holds of whisper `w`'s told reply, when that is the Agent's latest reply there and it failed: as
 * it reads now (`tellable` by THE rule), with its group and Agent — what its owner is pushed once the whisper stops
 * reading open (sync/hub.ts, the whisper's own delivery: one place, whatever ended it), so 重试 is no longer offered on
 * her screen. Null when there is no such slot.
 */
export async function toldSlotOf(
  q: Queryable,
  w: { id: string; ownerId: string },
  ttlHours: number,
): Promise<{ conversationId: string; agentId: string; run: WireRun } | null> {
  const { rows } = await q.query<RunRow & { conversation_id: string; agent_id: string }>(
    `select ${RUN_COLUMNS}, r.conversation_id, r.agent_id from agent_runs r
      where r.whisper_id = $1 and r.owner_id = $2 and r.status = 'failed'
        and r.id = (select l.id from agent_runs l where l.agent_id = r.agent_id and l.conversation_id = r.conversation_id and l.purpose = 'reply'
                     order by l.created_at desc, l.id desc limit 1)`,
    [w.id, w.ownerId],
  );
  const row = rows[0];
  if (!row) return null;
  await withTellable(q, [row], ttlHours);
  return { conversationId: row.conversation_id, agentId: row.agent_id, run: toWireRun(row) };
}

/** A run on the wire (README "Wire shapes"). */
export const wireRunSchema = z.object({
  id: z.string(),
  status: z.enum(RUN_STATUSES),
  error: z.string().optional(),
  retryable: z.boolean(),
  retryableUntil: z.string().optional(),
  resetsAt: z.string().optional(),
  /** A new Agent's first reply (`agent_runs.greets`): the chat says it is being greeted (owner, 2026-12-04). Absent on any other run. */
  greets: z.literal(true).optional(),
  /**
   * The owner's 重新生成 (`agent_runs.redraw_seq`): the owner message whose picture this reply draws again — the page shows the failed
   * card of that message's latest reply waiting meanwhile (docs/design/2026-12-08-picture-retry.md). Absent on any other run.
   */
  redraws: z.number().optional(),
  /** Queued or running, and an automatic retry (`agent_runs.auto_attempt`): no answer came the time before. Absent on any other run. */
  again: z.literal(true).optional(),
  /**
   * Failed: the model its call was made to, written as an Agent's `model` is — the Agent may have another by now, and what is said of the
   * failure is said of this one. Absent when no call of it was admitted, and for an external Agent's. A site model's `id` is absent when
   * another of the site's models was answering in its place.
   */
  asked: z.union([z.object({ source: z.literal("site"), id: z.string().optional() }), z.object({ source: z.literal("provider"), providerId: z.string(), model: z.string() })]).optional(),
});
export type WireRun = z.infer<typeof wireRunSchema>;

export interface RunRow {
  id: string;
  status: RunStatus;
  error: string | null;
  resets_at: Date | null;
  dismissed_at: Date | null;
  /**
   * A told reply (`告诉他们`): whether its whisper may be told again (whispers/store.ts `tellableRuns`, THE rule), read where
   * its owner is told of it failed (`withTellable`); false keeps it from being offered 重试. Absent: not asked (any other run).
   */
  tellable?: boolean | null;
  /** With `tellable` true: the moment it stops (its whisper is a day old), for the wire's `retryableUntil`. */
  tellable_until?: Date | null;
  /** Its owner began a new topic after all it was to answer (`withStartedOver`): never offered 重试. Absent: not so, or not asked. */
  started_over?: boolean;
  /** The route its call was admitted on (models/resolve.ts `routeOf`); null when it was never admitted. Never on the wire. */
  route?: string | null;
  /** The model its call was admitted on, as usage records name it (with `route`: the wire's `asked`); null when it was never admitted. */
  source?: "site" | "provider" | "external" | null;
  model?: string | null;
  /** Another of the site's models was answering for the one chosen (`agent_runs.site_price`): `model` is that one. */
  stood_in?: boolean;
  /** A new Agent's first reply (`agent_runs.greets`); absent: not read (as false). */
  greets?: boolean;
  /** Private link only. A failed follow-up has already spent the reply's one repair. */
  follow_up_of?: string | null;
  /** The owner message a redraw draws for again (`agent_runs.redraw_seq`, as text); null or absent: not one. */
  redraw_seq?: string | null;
  /** Which automatic retry it is (`agent_runs.auto_attempt`); 0 or absent: none. */
  auto_attempt?: number;
  /** The seq of the last message it answers (`agent_runs.covers_seq`, as text). Absent: not read. */
  covers_seq?: string | null;
}

/** Columns of `agent_runs r` in the shape of `RunRow`. */
export const RUN_COLUMNS =
  "r.id, r.status, r.error, r.resets_at, r.dismissed_at, r.greets, r.follow_up_of, r.redraw_seq::text as redraw_seq, r.auto_attempt, r.source, r.model, r.route, r.site_price is not null as stood_in";

/** The model a run's call was made to (`wireRunSchema` `asked`), or null when none was. */
function askedOf(r: RunRow): WireRun["asked"] | null {
  if (r.source === "site") return { source: "site", ...(r.model && !r.stood_in ? { id: r.model } : {}) };
  const providerId = r.source === "provider" ? providerOfRoute(r.route) : null;
  return providerId !== null && r.model ? { source: "provider", providerId, model: r.model } : null;
}

/**
 * `retryable`: by its one rule (`retryable`, with the Agent's model's route as `modelRoutes` gives it, where known), never for a run
 * that did not fail — nor for a told reply whose whisper may not be told again (`tellable` false: declined, expired, a day
 * old, told; its retry would be refused `stale_whisper`), nor for one of an old topic (`started_over`); `retryableUntil`, for a told reply offered it, the moment that
 * stops (its whisper is a day old: fix round 3), so its owner's screen stops offering it then on its own. `resetsAt` only
 * for `no_quota` on a free-tier model. `greets` only for a new Agent's first reply (owner, 2026-12-04): the chat shows it is being
 * greeted, and a set-up greeting that failed is never offered 重试 (`retryRun` takes no greeting) — its owner's next message starts the
 * set-up, which the failed line says.
 */
export function toWireRun(r: RunRow, route?: string | null, here?: { social: boolean; external?: boolean }): WireRun {
  const offered = retryHere(here?.social === true, here?.external === true) && retryable(r, route) && r.tellable !== false && r.started_over !== true && r.greets !== true && !r.follow_up_of;
  const asked = r.status === "failed" ? askedOf(r) : null;
  return {
    id: r.id,
    status: r.status,
    ...(r.error === null ? {} : { error: r.error }),
    retryable: offered,
    ...(offered && r.tellable === true && r.tellable_until ? { retryableUntil: r.tellable_until.toISOString() } : {}),
    ...(r.error === "no_quota" && r.resets_at ? { resetsAt: r.resets_at.toISOString() } : {}),
    ...(r.greets === true ? { greets: true as const } : {}),
    ...(typeof r.redraw_seq === "string" ? { redraws: Number(r.redraw_seq) } : {}),
    ...((r.auto_attempt ?? 0) > 0 && (r.status === "queued" || r.status === "running") ? { again: true as const } : {}),
    ...(asked ? { asked } : {}),
  };
}

/**
 * What a member of a group who does not own the Agent is told of its reply there (wire contract "Run state"): replying
 * while its run is queued or running, unavailable while it failed (and someone had asked for it, `groupRunState`) and its
 * owner has not dismissed it, else nothing.
 */
export type GroupRunState = "replying" | "unavailable" | null;

// A social reply can be retried only through the external Agent's route. Use the same
// decision on the live run and when reading it back, even if its model is available.
const retryHere = (social: boolean, external: boolean) => !social || external;

/**
 * SQL: who asked for run `r` in their own chat with somebody else's Agent and waits for its answer there — the one person besides its owner
 * who may stop it (`stopRun`). Null for any other run: a group's, one nobody asked for (sent by itself, a timer's), an errand's, one its owner
 * called for.
 */
const askerSql = (r: string): string =>
  `(select ${r}.caller_id from social_pairs sp where sp.conversation_id = ${r}.conversation_id and ${r}.caller_id in (sp.a_id, sp.b_id)
      and ${r}.lane = 'others' and ${r}.triggered_by = 'human' and ${r}.errand_id is null)`;

/** What whoever asked for a reply (`askerSql`) is told of it beside its state: which one to stop, and that it was stopped. Nothing else of the run. */
export interface AskedAnswer {
  id: string;
  status: "replying" | "stopped";
}
/** `AskedAnswer` of a run whose state for them is `state`; undefined when there is nothing to stop and nothing was stopped. */
const answerTo = (r: { id: string; status: RunStatus }, state: GroupRunState): AskedAnswer | undefined =>
  state === "replying" ? { id: r.id, status: "replying" } : r.status === "stopped" ? { id: r.id, status: "stopped" } : undefined;

/**
 * The state of an Agent's reply in a group `to` its owner or to any other member (`GroupRunState`). A reply nobody had
 * asked for (lane `proactive`) that failed shows the others nothing — nobody asked them anything of it — while its owner
 * is told it failed. While it is queued or running the others see `replying`, the same as for any reply — an external Agent's
 * (`external`, known only where the external seam is given: its standing) only while it is running (`replyingFor`): queued, nothing.
 */
export function groupRunState(
  r: (Pick<RunRow, "status" | "dismissed_at"> & { lane: Lane; triggered_by?: string | null; external?: boolean; group_cause?: GroupCause | null }) | null | undefined,
  to: "owner" | "member",
): GroupRunState {
  if (!r) return null;
  if (r.status === "queued" || r.status === "running") return replyingFor(r.status, r.external === true) ? "replying" : null;
  if (r.status !== "failed" || r.dismissed_at !== null) return null;
  // In an Agent group the lane says who pays. Only a person's explicit call
  // promises an answer to the room, including when the owner pays for it.
  if (to === "member" && r.group_cause) return r.group_cause.writer === "person" && r.group_cause.why === "called" ? "unavailable" : null;
  // (Nor does a timer's reply that failed, agents/timers: nobody there asked for it at that moment; its owner sees it.)
  return to === "owner" || (r.lane !== "proactive" && r.triggered_by !== "timed") ? "unavailable" : null;
}

/**
 * The place of a conversation at a run site that names no Agent yet (a route's `:id`): `placeOf`'s rule (`placeOfType`) with the
 * conversation standing for the Agent's own where it is an Agent's conversation. 404 for a conversation that does not exist or is
 * a direct chat (an Agent is in none). `own` is then any Agent's own conversation: the caller's ownership is the site's to check.
 */
export async function runSitePlace(q: Queryable, conversationId: string): Promise<Place> {
  const peek = await peekConversation(q, conversationId);
  if (!peek || peek.type === "direct") throw notFound();
  return placeOfType(peek.type, conversationId, { conversationId });
}

/**
 * The run that decides what a group shows of an Agent member: the latest reply run of the member `m` (a `memberships`
 * alias, spliced into SQL: only these literals) in its conversation during that stay — one covering a message after it
 * joined, so a run from before it last left and came back is not it. A `lateral` subquery in the shape of `RunRow`, and
 * its `lane`.
 */
type StayAlias = "m" | "am";
const latestInStay = (m: StayAlias): string =>
  `lateral (select x.id, x.status, x.error, x.resets_at, x.dismissed_at, x.greets, x.follow_up_of, x.redraw_seq, x.auto_attempt, x.source, x.model, x.route, x.site_price, x.lane, x.triggered_by, x.group_cause, x.covers_seq::text as covers_seq, ${askerSql("x")} as asker_id from agent_runs x
             where x.agent_id = ${m}.principal_id and x.conversation_id = ${m}.conversation_id and x.purpose = 'reply'
               and x.errand_report is null
               and x.covers_seq > ${m}.joined_seq
             order by x.created_at desc, x.id desc limit 1)`;

/** One Agent's line in `GET /api/conversations/:id/runs`. */
export interface GroupRunEntry {
  agentId: string;
  /** Absent on a reply that was stopped, which is told to the Agent's owner and to whoever asked for it (`askerSql`) alone. */
  state?: Exclude<GroupRunState, null>;
  /** Only for the Agent's owner. */
  run?: WireRun;
  /** Only for whoever asked for it, in their chat with somebody else's Agent. */
  answer?: AskedAnswer;
  /** Of a stopped `run` or `answer`: the seq of the message under which its reader reads that none comes (`stoppedAfter`). */
  after?: number;
  /**
   * `image` while that reply is drawing (images/records.ts `drawingRuns`), to whoever is told it is replying: what its `activity` push
   * said when the drawing began, for a page that loaded or connected again since. Absent otherwise.
   */
  activity?: "image";
}

/**
 * `GET /api/conversations/:id/runs` for `readerId` (wire contract "Run state"): 404, as for a conversation that does not
 * exist, unless it is a group or a social conversation (`placeOf`) the reader is a current member of (a visitor, a supervising owner). One entry per current Agent member whose latest run
 * there in its current stay (`latestInStay`) has a state for the reader (`groupRunState`) or, the reader's own or asked for by them (`askerSql`), was stopped, in `agentId` order; the run
 * itself on the reader's own Agents' entries only (`answer` on those of the replies they asked for), `retryable` by the Agent's model as it is now (`retryable`). With the external seam
 * (`config.external`), each Agent's standing is spliced into the same statement (`standingSql`): an external Agent's queued run is shown
 * to nobody as replying (`groupRunState`), and an external Agent of the reader's is offered 重试 exactly when `retryRun` would take it —
 * bound (`canReply`) and THE evaluator's verdict on the copy (`externalRetry`, the same function `retryRun` calls). `o.pictures`: the
 * picture ledger is read (the port's `ledger`), so an entry whose running reply is drawing says so (`GroupRunEntry.activity`).
 * A reply that is over and answered nothing after what the reader cleared there (清空聊天记录) has no entry: its line went with the messages.
 */
export async function groupRuns(
  q: Queryable,
  readerId: string,
  conversationId: string,
  config: Pick<Config, "siteModels" | "whispers"> & WithExternal,
  o: { pictures?: boolean } = {},
): Promise<GroupRunEntry[]> {
  const place = await runSitePlace(q, conversationId);
  if (place === "own" || !(await currentMembership(q, conversationId, readerId))) throw notFound();
  return (await groupRunsIn(q, readerId, new Map([[conversationId.toLowerCase(), place]]), config, o)).get(conversationId.toLowerCase())!;
}

/**
 * `groupRuns` of several conversations at once, each with its `Place` (ids in lower case): the caller has just read, in the same
 * snapshot, that the reader is a current member of every one. The latest runs of all of them are read together: every client asks for
 * all of its chats each time it connects (`GET /api/runs/latest`), and after a deploy they all do so at once. Only whether a failed run
 * of an external Agent of the reader's may be retried is asked run by run.
 */
export async function groupRunsIn(
  q: Queryable,
  readerId: string,
  places: ReadonlyMap<string, Place>,
  config: Pick<Config, "siteModels" | "whispers"> & WithExternal,
  o: { pictures?: boolean } = {},
): Promise<Map<string, GroupRunEntry[]>> {
  const entries = new Map<string, GroupRunEntry[]>([...places.keys()].map((id) => [id, []]));
  if (places.size === 0) return entries;
  const seam = config.external;
  const { rows } = await q.query<RunRow & Parameters<typeof agentModelOf>[0] & { conversation_id: string; agent_id: string; owner_id: string; lane: Lane; triggered_by: string; group_cause: GroupCause | null; asker_id: string | null; cleared_seq: string | null; external?: unknown }>(
    `select m.conversation_id, m.principal_id as agent_id, p.owner_id, ${RUN_COLUMNS}, r.covers_seq, r.lane, r.triggered_by, r.group_cause, r.asker_id, ${clearedSeqSql("me")} as cleared_seq${seam ? `, (${seam.standingSql("m.principal_id")}) as external` : ""}, a.model_source, a.site_model_id, a.provider_id, a.provider_model
       from memberships m
       join principals p on p.id = m.principal_id and p.kind = 'agent'
       join agents a on a.principal_id = p.id
       join memberships me on me.conversation_id = m.conversation_id and me.principal_id = $2 and me.left_seq is null
       join ${latestInStay("m")} r on true
      where m.conversation_id = any($1::uuid[]) and m.left_seq is null
      order by m.principal_id`,
    [[...places.keys()], readerId],
  );
  const standings = new Map(rows.map((row) => [row.agent_id, seam ? parseStanding(row.external) : null]));
  const mine = rows.filter((row) => row.owner_id === readerId);
  // (By row: the same Agent may be in several of them, each with a run of its own there.)
  const usable = new Map(mine.map((row, i) => [row, i]));
  const now = [...(await modelRoutes(q, config, readerId, mine.map(agentModelOf)))];
  for (const [i, row] of mine.entries()) {
    const s = standings.get(row.agent_id) ?? null;
    if (s === null) continue;
    // An external Agent has no model's route: what `retryable` reads in its place is whether its product can reply (`externalRoute`).
    const again = row.status === "failed" && canReply({ model: null, external: s }) && !("refused" in (await externalRetry(q, readerId, row.id, s, readLineage(q, seam!, row.id))));
    now[i] = externalRoute(again);
    // An external Agent of the reader's whose latest run is no active one and offers no 重试: the 重试 its owner may still make is shown —
    // the latest failed run of its stay THE evaluator would retry (`externalRetry`, what `retryRun` asks), while any of its sequences is
    // left to retry (each decided alone: a later run that asked it closes that one, `taken`; a call that waited, by S4's claim).
    if (again || row.status === "queued" || row.status === "running" || !canReply({ model: null, external: s })) continue;
    const eligible = await eligibleExternalRetry(q, seam!, readerId, row.agent_id, row.conversation_id, row.id, s, Number(row.cleared_seq ?? 0));
    if (eligible !== null) {
      Object.assign(row, eligible);
      now[i] = externalRoute(true);
    }
  }
  // The reader's own failed told replies: offered 重试 only while their whispers may be told again (THE rule).
  await withTellable(q, mine, config.whispers.elsewhereTtlHours);
  const drawing = o.pictures ? await drawingRuns(q, rows.filter((row) => row.status === "running").map((row) => row.id)) : new Set<string>();
  const stopped = await stoppedAfter(q, rows.filter((row) => row.status === "stopped" && (row.owner_id === readerId || row.asker_id === readerId)).map((row) => row.id));
  for (const row of rows) {
    const under = row.status === "stopped" ? (stopped.get(row.id) ?? Number(row.covers_seq)) : Number(row.covers_seq);
    if (row.status !== "queued" && row.status !== "running" && under <= Number(row.cleared_seq ?? 0)) continue;
    const owns = row.owner_id === readerId;
    const asked = !owns && row.asker_id === readerId;
    const external = standings.get(row.agent_id) != null;
    const state = groupRunState({ ...row, external }, owns ? "owner" : "member");
    const answer = asked ? answerTo(row, state) : undefined;
    // (A stopped reply that posted nothing leaves its owner, and whoever asked for it, one line in its place, by which they know that none comes: as in an owner's own chat with it.)
    if ((owns || asked) && row.status === "stopped") entries.get(row.conversation_id)!.push({ agentId: row.agent_id, ...(owns ? { run: toWireRun(row, undefined) } : { answer: answer! }), after: stopped.get(row.id)! });
    if (state === null) continue;
    const draws = state === "replying" && drawing.has(row.id) ? { activity: "image" as const } : {};
    const social = places.get(row.conversation_id) === "social";
    entries.get(row.conversation_id)!.push({ agentId: row.agent_id, state, ...(owns ? { run: toWireRun(row, now[usable.get(row)!], { social, external }) } : answer ? { answer } : {}), ...draws });
  }
  return entries;
}

/**
 * Of the stopped replies `ids` of groups: under which message the owner of each reads that none comes — the last there was when it was
 * stopped, for others write on meanwhile. The last one it answers instead when more was said since, when it had said something itself, or
 * when what it answered was called back: a message stands under that one, or nobody waits any more, and the page says nothing.
 */
async function stoppedAfter(q: Queryable, ids: readonly string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const { rows } = await q.query<{ id: string; after: string }>(
    `select r.id, greatest(r.covers_seq, (
              select n.seq from messages n
               where n.conversation_id = r.conversation_id and n.seq = c.seq and n.created_at <= r.finished_at
                 and not exists (select 1 from messages p where p.conversation_id = r.conversation_id and p.sender_id = r.agent_id and p.client_txn = r.id::text)
                 and not exists (select 1 from messages m where m.conversation_id = r.conversation_id and m.seq = any(${callsForRecall}) and m.body -> 'recalled' = 'true'::jsonb)
            ))::text as after
       from agent_runs r join conversations c on c.id = r.conversation_id
      where r.id = any($1::uuid[]) and r.status = 'stopped' and r.covers_seq is not null`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, Number(r.after)]));
}

/**
 * The latest failed, undismissed reply run of external Agent `agentId` in `conversationId` during its current stay (as `latestInStay`
 * bounds it), older than run `latestId` and answering something after `clearedSeq`, that THE evaluator would let its owner `ownerId` retry now
 * (`externalRetry`); null when none.
 * Only for an external Agent of the reader's (`groupRuns`), never for an in-site one.
 */
async function eligibleExternalRetry(
  q: Queryable,
  seam: ExternalSeam,
  ownerId: string,
  agentId: string,
  conversationId: string,
  latestId: string,
  s: ExternalStanding,
  clearedSeq: number,
): Promise<(RunRow & { lane: Lane }) | null> {
  const { rows } = await q.query<RunRow & { lane: Lane }>(
    `select ${RUN_COLUMNS}, r.covers_seq::text as covers_seq, r.lane
       from agent_runs r
       join memberships m on m.conversation_id = r.conversation_id and m.principal_id = r.agent_id and m.left_seq is null
      where r.agent_id = $1 and r.conversation_id = $2 and r.purpose = 'reply' and r.errand_report is null and r.covers_seq > greatest(m.joined_seq, $4)
        and r.status = 'failed' and r.dismissed_at is null and r.id <> $3
        and exists (select 1 from external_run_asks k where k.run_id = r.id)
      order by r.created_at desc, r.id desc`,
    [agentId, conversationId, latestId, clearedSeq],
  );
  for (const r of rows) if (!("refused" in (await externalRetry(q, ownerId, r.id, s, readLineage(q, seam, r.id))))) return r;
  return null;
}

/** What S4's claim would decide now for failed run `failedId`'s calls that once waited, read only (`ExternalSeam.retryLineage`). */
const readLineage =
  (q: Queryable, seam: ExternalSeam, failedId: string) =>
  (seqs: readonly number[]): Promise<ReadonlyMap<number, boolean>> =>
    seam.retryLineage(q, failedId, seqs);

/** Who is told what of a run, read when its push is delivered (`Hub.pushRun`). */
export interface RunAudience {
  /** `own` (the Agent's conversation with its owner), `group` or `social` (`placeOf`). */
  place: Place;
  agentId: string;
  /** The run's owner (`agent_runs.owner_id`): the one principal ever pushed the run itself. */
  ownerId: string;
  /** A group's or a social conversation's current members, people and Agents; empty in the Agent's own conversation. */
  memberIds: string[];
  /** In a group or a social conversation, what its members other than the run's owner are told: the Agent's state there now. */
  state: GroupRunState;
  /** The whisper the run tells (`告诉他们`'s told reply, `agent_runs.whisper_id`), its owner's: pushed to them after the run. */
  whisperId: string | null;
  /** The run serves an errand (`agent_runs.errand_id`): in the Agent's own conversation (an opening) nothing of it is pushed (B4a). */
  errand: boolean;
  /** The run is an Agent's report of an errand (`errand_report`): it posts nothing where it runs, and nothing of it is pushed anywhere (B9). */
  report: boolean;
  /** The conversation's last seq now. */
  seq: number;
  /** Of a stopped run in a group or a social conversation its owner is in: where they read that no reply comes (`stoppedAfter`). */
  after?: number;
  /** Whoever asked for the Agent's latest reply there (`askerSql`), while it is replying or was stopped: what they alone are told beside `state`. */
  asker?: { id: string; answer: AskedAnswer; after?: number };
}

/**
 * One statement for one delivery of run `runId` of `conversationId`, however many members the conversation has: its
 * type, the run's Agent and owner, and in a group its current members and the Agent's state there now as they are told
 * it (`groupRunState`) — that of its latest run in its current stay (`latestInStay`), null once it is not a member.
 * Null when there is no such run. With the external seam (`external`): whether the Agent is an external one (its standing spliced,
 * `standingSql`), so its queued run is told as nothing (`groupRunState`). One more statement for a run that was stopped (`stoppedAfter`).
 */
export async function runAudience(q: Queryable, conversationId: string, runId: string, external?: ExternalSeam): Promise<RunAudience | null> {
  const { rows } = await q.query<{
    type: ConversationType;
    own_conversation: string | null;
    agent_id: string;
    owner_id: string;
    members: string[] | null;
    latest_id: string | null;
    asker_id: string | null;
    status: RunStatus | null;
    dismissed_at: Date | null;
    lane: Lane | null;
    triggered_by: string | null;
    group_cause: GroupCause | null;
    whisper_id: string | null;
    errand: boolean;
    report: boolean;
    stopped: boolean;
    seq: string;
    external?: boolean;
  }>(
    `select c.type, c.seq, a.agent_id, a.owner_id, a.whisper_id, a.errand_id is not null as errand, a.errand_report is not null as report, a.status = 'stopped' as stopped,
            case when ${groupPlaceSql("c")} or ${socialPlaceSql("c")}
                 then array(select ms.principal_id from memberships ms where ms.conversation_id = c.id and ms.left_seq is null) end as members,
            r.id as latest_id, r.asker_id, r.status, r.dismissed_at, r.lane, r.triggered_by, r.group_cause${external ? `, (${external.standingSql("a.agent_id")}) is not null as external` : ""},
            (select ac.conversation_id from agent_conversations ac where ac.agent_id = a.agent_id) as own_conversation
       from agent_runs a
       join conversations c on c.id = a.conversation_id
       left join memberships am on (${groupPlaceSql("c")} or ${socialPlaceSql("c")}) and am.conversation_id = c.id and am.principal_id = a.agent_id and am.left_seq is null
       left join ${latestInStay("am")} r on true
      where a.id = $1 and a.conversation_id = $2`,
    [runId, conversationId],
  );
  const row = rows[0];
  if (!row) return null;
  const latest = row.status === null || row.lane === null ? null : { status: row.status, dismissed_at: row.dismissed_at, lane: row.lane, triggered_by: row.triggered_by, group_cause: row.group_cause, external: row.external === true };
  const state = groupRunState(latest, "member");
  const answer = row.asker_id !== null && row.members?.includes(row.asker_id) ? answerTo({ id: row.latest_id!, status: row.status! }, state) : undefined;
  const id = runId.toLowerCase();
  const told = new Set([...(row.stopped && row.members?.includes(row.owner_id) ? [id] : []), ...(answer?.status === "stopped" ? [answer.id] : [])]);
  const stopped = await stoppedAfter(q, [...told]);
  const after = told.has(id) ? stopped.get(id) : undefined;
  const asker = answer && { id: row.asker_id!, answer, ...(answer.status === "stopped" ? { after: stopped.get(answer.id)! } : {}) };
  return { place: placeOfType(row.type, conversationId, { conversationId: row.own_conversation ?? "" }), agentId: row.agent_id, ownerId: row.owner_id, memberIds: row.members ?? [], state, whisperId: row.whisper_id, errand: row.errand, report: row.report, seq: Number(row.seq), ...(after === undefined ? {} : { after }), ...(asker ? { asker } : {}) };
}

/** A run to push to its owner after the transaction that changed it commits. */
export interface Announced {
  ownerId: string;
  /** The run's own conversation. */
  conversationId: string;
  run: WireRun;
}

/**
 * The principals `message`'s stored mentions mean (`messages.mentions`, decided once when it was sent: mentions.ts
 * `mentionsAtSend`), each once, in the order they are first named; none for a message that names nobody, and for every
 * message from before mentions were stored. Its text is never read for it.
 */
export function mentionedIds(message: Pick<StoredMessage, "mentions">): string[] {
  return [...new Set((message.mentions ?? []).map((m) => m.id))];
}

/** The Agent of `conversationId` when it is an Agent conversation of `ownerId`'s, else null. */
export async function ownedAgentOf(q: Queryable, ownerId: string, conversationId: string): Promise<string | null> {
  const { rows } = await q.query<{ agent_id: string }>(
    "select agent_id from agent_conversations where conversation_id = $1 and owner_id = $2",
    [conversationId, ownerId],
  );
  return rows[0]?.agent_id ?? null;
}

/**
 * Those of `conversationIds` that are an Agent conversation of `ownerId`'s, by id: the Agent, and the conversation's newest run (there is
 * at most one active, and it is the newest; null before the first) that serves no errand — an errand's opening in an Agent's own
 * conversation is never shown to its owner (`GET …/run`, errands B4a). `clearedSeq`: how far its owner cleared it (清空聊天记录; 0: never).
 * One statement, however many are asked for.
 */
export async function latestOwnRuns(q: Queryable, ownerId: string, conversationIds: readonly string[]): Promise<Map<string, { agentId: string; clearedSeq: number; run: RunRow | null }>> {
  if (conversationIds.length === 0) return new Map();
  const { rows } = await q.query<RunRow & { conversation_id: string; agent_id: string; cleared_seq: string | null }>(
    `select ac.conversation_id, ac.agent_id, ${clearedSeqSql("me")} as cleared_seq, r.*
       from agent_conversations ac
       left join lateral (
         select ${RUN_COLUMNS}, r.covers_seq::text as covers_seq from agent_runs r
          where r.conversation_id = ac.conversation_id and r.errand_id is null
          order by r.created_at desc, r.id desc limit 1
       ) r on true
       left join memberships me on me.conversation_id = ac.conversation_id and me.principal_id = ac.owner_id and me.left_seq is null
      where ac.conversation_id = any($1::uuid[]) and ac.owner_id = $2`,
    [conversationIds, ownerId],
  );
  return new Map(rows.map(({ conversation_id, agent_id, cleared_seq, ...run }) => [conversation_id, { agentId: agent_id, clearedSeq: Number(cleared_seq ?? 0), run: run.id === null ? null : run }]));
}

/**
 * The limits on replies started a minute — an owner's own lane, the others' (every other lane together), one caller's —
 * the owner's one number for others' use and the site's time zone, whose day it is counted in (`refusedByOthersLimit`); and the
 * site's models, by which someone else's call on an Agent whose model is gone is refused as it is made (`reachAgents`). And, optionally,
 * the external seam (`external`, agents/external/authority.ts: external Agents' standings and 留言): absent, every path here is the in-site
 * one, statement for statement; present, an external Agent's calls get their recorded authority (§2.3 of the external Agents design).
 */
export type RunLimits = Pick<
  Config,
  "agentRunsPerMinute" | "agentOthersRunsPerMinute" | "agentCallerRunsPerMinute" | "siteTimezone" | "siteModels" | "others" | "social" | "errands"
> &
  WithExternal & Partial<Pick<Config, "friends" | "chatChoices">>;

/**
 * Of `agent_runs`: a reply started in the last minute — not one a limit refused (`rate_limited`), which started nothing
 * (`startedLastMinute`, `calledLastMinute`). Nor a reply the owner's interjection cancelled before it reached a model (`owner_spoke`,
 * never admitted): a visitor cannot make it, and it called nothing; one admitted first called the model and counts.
 */
const STARTED_LAST_MINUTE = "purpose = 'reply' and created_at > now() - interval '1 minute' and error is distinct from 'rate_limited' and (error is distinct from 'owner_spoke' or admitted_at is not null)";

/** A waiting opening that gave way before admission started no reply. Otherwise the very next
 * message could find the Agent free but still lose it to the owner's minute or the proactive fuse. */
export const CANCELLED_OPENING = "lane = 'proactive' and not_before is not null and status = 'cancelled' and admitted_at is null";

/**
 * `STARTED_LAST_MINUTE` as an owner's minute counts it (`startedLastMinute`): not a reply whose model was not there to
 * call either (`model_gone`) — it called nothing and spent nothing of the owner's, so calls on an Agent whose model is gone
 * cannot crowd out calls on the owner's other Agents. A caller's own minute counts it (`calledLastMinute`).
 */
const OWNER_STARTED_LAST_MINUTE = `${STARTED_LAST_MINUTE} and error is distinct from 'model_gone' and not (${CANCELLED_OPENING})`;

/**
 * Replies `ownerId` has started in the last minute in one lane: their own (`own`, `agentRunsPerMinute`), or else
 * every other together — what others called for, and what nobody did (`agentOthersRunsPerMinute`) — so neither uses up
 * the other. Counted under the owner's `accounts` row lock — the last lock of the order, taken here before counting and
 * held until the caller's transaction (which inserts the run) ends — so that two replies started at once, to two of the
 * owner's Agents, are counted one after the other. A run refused by this limit (`rate_limited`) started nothing and is
 * not counted. Others' calls waiting for a reply under way (`deferred_calls`) count in the others' lane as they are accepted
 * (`accepted_at`); the owner's own waiting calls do not, as the owner's own calls folded into a reply never did.
 */
async function startedLastMinute(t: Tx, ownerId: string, own: boolean, waiting = true): Promise<number> {
  await lockAccount(t, ownerId);
  const { rows } = await t.query<{ n: number }>(
    `select (select count(*) from agent_runs where owner_id = $1 and (lane = 'own') = $2 and ${OWNER_STARTED_LAST_MINUTE})::int
          + (case when $2 or not $3 then 0 else (select count(*) from deferred_calls where owner_id = $1 and lane = 'others' and accepted_at > now() - interval '1 minute') end)::int as n`,
    [ownerId, own, waiting],
  );
  return rows[0]!.n;
}

/**
 * Whether `ownerId` has started their replies a minute in `lane` (`startedLastMinute`): over it, a reply is refused. A
 * reply nobody called for (`proactive`) is held to the others' minute, as a call by someone else is
 * (agents/proactive/decide.ts). `waiting` false: only the replies started count, not the calls that wait — what an automatic
 * retry is held to (`scheduleAutoRetry`), so the calls waiting behind it never cost it its slot (invariant 5; T2 fix 1, F5b).
 */
export async function overLaneLimit(t: Tx, ownerId: string, lane: Lane, config: RunLimits, { waiting = true }: { waiting?: boolean } = {}): Promise<boolean> {
  const own = lane === "own";
  return (await startedLastMinute(t, ownerId, own, waiting)) >= (own ? config.agentRunsPerMinute : config.agentOthersRunsPerMinute);
}

/**
 * Locks the `accounts` rows of `ids` — owners', callers' — in ascending id, each once: the one order every transaction that locks
 * more than one account keeps (the lock order's last step), so two of them never wait on each other. A row held already is a no-op.
 */
export async function lockAccounts(t: Tx, ids: Iterable<string>): Promise<void> {
  for (const id of [...new Set(ids)].sort()) await lockAccount(t, id);
}

/**
 * Calls person `callerId` has made in the last minute on other people's Agents (`agentCallerRunsPerMinute`),
 * themselves or through an Agent's message they are behind (`behindAgentMessage`: their own Agents', or another's
 * relaying their call), whoever's Agents they were: the replies they are the caller of that are not
 * their owner's own (so a call on one of their own Agents never counts), and their calls waiting for a reply under way
 * (`deferred_calls`, each by its `accepted_at`: a call that waits is counted as it is accepted). A run an owner's limit refused
 * (`rate_limited`) started nothing and is not counted; nor is a mention folded into a reply not claimed yet, which starts
 * none. Counted under the caller's `accounts` row lock (`reachAgents` takes it with the owners', in id order), so two
 * calls the same person makes at once are counted one after the other. With the external seam (`external`), their calls kept as a
 * 留言 for an external Agent in the last minute count too (its `appendsLastMinute`, external Agents design §2.6): a 留言 is a call.
 */
export async function calledLastMinute(t: Tx, callerId: string, external: ExternalSeam | undefined = undefined): Promise<number> {
  await lockAccount(t, callerId);
  const { rows } = await t.query<{ n: number }>(
    `select (select count(*) from agent_runs where caller_id = $1 and lane <> 'own' and ${STARTED_LAST_MINUTE})::int
          + (select count(*) from deferred_calls where caller_id = $1 and lane = 'others' and accepted_at > now() - interval '1 minute')::int as n`,
    [callerId],
  );
  return rows[0]!.n + (external === undefined ? 0 : await external.appendsLastMinute(t, callerId));
}

/**
 * Why an Agent's running reply was cut short (`agent_runs.interrupted`): by the Agent's pause or delete, because the
 * Agent left the run's conversation (`agent_removed`), or because a member of the group halted Agents calling each
 * other and an Agent's message had called for it, in a group of Agents whatever had (`halted`, `haltAgents`). Agent social adds four: the owner wrote in the
 * social conversation the reply was for (`owner_spoke`), the access the reply was for ended (`access_ended`), an errand it served
 * ended (`errand_ended`; the errands plan's), and `notes_changed`, which no social reply writes any more (ring 1b, option A, has no
 * post-time note check) — only an errand's answer whose shown note went into the vault before its post (errands B6b,
 * conversation.ts `errandRefusal`).
 */
export type Interruption = "agent_paused" | "agent_deleted" | "agent_removed" | "halted" | "owner_spoke" | "access_ended" | "notes_changed" | "errand_ended";

/**
 * Whose message called for a run (`agent_runs.triggered_by`): a person's, or an Agent's in a group. (Two causes no call ever has: a group's
 * notice, agents/proactive/decide.ts, and the clock, a timer's reply — agents/timers/fire.ts writes it, with its `timed`.)
 */
export type TriggeredBy = "human" | "agent";

/**
 * A run's lane (`agent_runs.lane`), which the limits read: `own` when the Agent's owner called for it — themselves, or
 * through an Agent's message they are behind (`behindAgentMessage`); so is every reply in the Agent's own conversation, a
 * retry and a persona draft — `others` when someone else did, `proactive` when nobody did (batch 2D: the judgement
 * model picked the Agent, agents/proactive/decide.ts; no caller).
 */
export type Lane = "own" | "others" | "proactive";

/**
 * A reply's identity (limits redesign, Part 2): its lane and who called for it (`agent_runs.lane`, `caller_id`), decided ONCE, as the
 * call that makes its row is accepted, and never changed by anything after — a call folded into it, a refusal, a retry, an ending
 * of access, a crash. `caller_id`: the person behind the call, an Agent's call being that of the person behind its message
 * (`behindAgentMessage`); nobody for what is relayed from a reply nobody called for, and for a reply nobody asked for
 * (`proactive`). The owner's own (`own`, the owner its caller): the owner's own message or an Agent's message the owner is behind,
 * every reply in the Agent's own conversation, a tell, a greeting, and the owner's 重试 — the one deliberate case of a member's
 * question answered on the owner's terms: the owner asked again. A call of another identity on a pair with a reply under way waits
 * (`deferred_calls`) and is answered by a reply of its own (`takeDeferred`), never folded into that one.
 */
export type Caller = { id: string | null; lane: Lane };

/**
 * The call person `personId` makes on an Agent of `ownerId`'s: the owner's own, or someone else's. Nobody (`null`: a
 * call relayed from a reply nobody called for) is someone else: `others`, with no caller.
 */
export function callerOf(ownerId: string, personId: string | null): Caller {
  return { id: personId, lane: personId === ownerId ? "own" : "others" };
}

/** Whether two identities are one (`Caller`): the same lane and the same caller (nobody being nobody). */
const sameIdentity = (a: Caller, b: Caller): boolean => a.lane === b.lane && a.id === b.id;

/**
 * The person behind an Agent's message — whose call it is on the Agents it names: the caller of the run that posted it
 * (`postedBy`, that run's caller and lane) when that run is not its owner's own — so a member's call relayed through the
 * owner's Agent stays the member's, and what a reply nobody called for relays is nobody's (`null`) — otherwise (the run
 * is its owner's own, or no run posted the message) the Agent's owner. `behindMessageSql` reads the same rule from the stored
 * messages (the posting run is the one the message's `client_txn` names). A block, either way, between that person and
 * a named Agent's owner keeps the call off that Agent (`triggerFromAgent`, `takeDeferred`), as between the two owners.
 */
export function behindAgentMessage(ownerId: string, postedBy: Caller | null): string | null {
  return postedBy !== null && postedBy.lane !== "own" ? postedBy.id : ownerId;
}

/**
 * `behindAgentMessage`'s twin in SQL, for a query that reads many messages at once (`callRowsSql`; a test holds the two to
 * the same answers): the person behind a message from `sender` (a `principals` alias) that run `run` posted (an
 * `agent_runs` alias joined by `postingRun`, all null when no run did) — that run's caller when its lane is not `own`,
 * else the sender's owner; for a person's message (no run), that person. Only aliases are spliced in.
 */
export const behindMessageSql = (sender: string, run: string): string =>
  `case when ${run}.lane <> 'own' then ${run}.caller_id else coalesce(${sender}.owner_id, ${sender}.id) end`;

/**
 * In the pause's (or delete's) own transaction, which holds `lockAgent`: the Agent's active replies, in every
 * conversation, end for good. A queued one is cancelled at once (it never reached a model: nothing to settle). A
 * running one is marked `interrupted`: `postAsAgent` refuses it and `finish` records it `cancelled` with that reason —
 * even if the Agent is resumed before the worker notices — and every call waiting for the Agent (`deferred_calls`, every
 * conversation) is dropped: nothing written before the pause is answered. A call that waits from now on came after a resume
 * (nothing waits while the Agent is paused; what an Agent's message in a group writes for it as the pause commits, which this
 * cannot see, the resume drops: `endWhatPauseMissed`) and is answered as usual (`takeDeferred`). Returns the cancelled runs to
 * announce, each with its own conversation, and the running ones to stop.
 *
 * `account_disabled` (the back office's 停用账号, social/agent-contacts.ts `stopPersonWork`, in the operator's transaction, which holds the
 * owner's Agents' rows): the same ending of every lane — but the Agent is not paused (its owner is), so a queued run is cancelled with no
 * error and a running one marked `access_ended` (a group's and the owner's own end quietly, a social one `access_ended`: port-impl.ts
 * `interruptionEnd`), and an errand this ends ends for cause `operator`. The statements are the pause's, only their values differ.
 */
export async function interruptRuns(
  t: Tx,
  agent: Pick<AgentRow, "id" | "ownerId">,
  reason: "agent_paused" | "agent_deleted" | "account_disabled",
  config?: Pick<Config, "errands">,
): Promise<{ cancelled: Announced[]; running: string[]; errands?: string[] }> {
  // What each reason writes: the errand's end cause, a queued run's error and a running run's mark (`agent_runs_interrupted_check`).
  const cause: EndCause = reason === "agent_paused" ? "paused" : reason === "agent_deleted" ? "deleted" : "operator";
  const queuedError = reason === "account_disabled" ? null : reason;
  const mark: Interruption = reason === "account_disabled" ? "access_ended" : reason;
  // Preserve refused report obligations so the owner can request a summary once the Agent can run again.
  const endedToo = `
                or (e.state = 'ended' and (e.initiator_id = $1 or e.target_id = $1)
                    and (exists (select 1 from errand_owed o where o.errand_id = e.id and o.side = case when e.initiator_id = $1 then 'initiator' else 'target' end
                                   and o.kind = 'final' and o.refused_at is null)
                         or exists (select 1 from agent_runs x where x.errand_id = e.id and x.agent_id = $1 and x.status in ('queued', 'running') and x.errand_step = 'report')))`;
  // (`errands`, integration part 2: the errands whose ending or `done` line this wrote — present only when there is one — for the caller's
  // `AfterCommit`, so that their owners' lines are delivered now and not at the sweep's next pass.)
  // Errands (B2b; plan T37): a live errand whose turn waits on this Agent — owed on its side, or a run of it active now — cannot be made:
  // it ends `unavailable` with this cause in this transaction, not at the sweep. A `done` errand whose report waits on it (owed, or a
  // report run of it active) leaves that report unwritten, its marker cleared, and for the initiator's `final` the `done` line is
  // delivered so the thread still closes on its owner's screen (fix round 1, ruling f: the engine's rule for a report its Agent's pause
  // ends). Its rows are locked before any run row (L2). With errands off (`config` says so) the errands table is not read at all: an
  // ordinary pause makes the statements it made before errands (ruling a); what is left of an errand then is the sweep's (it ends every
  // open thread while the switch is off). A caller that passes no `config` is taken to have errands on.
  // One life (H1): every live card of this Agent to a PERSON is selected too (`target_id = target_owner_id`), an idle one included — P
  // could still answer it; it is halted below and closed after commit through person-close.ts `closePerson`.
  // A deleted Agent's live errands all end now, the ones where the other side writes too: it takes no further turn, and who has the
  // conversation open would read 「正在回复」 until that side's reply came to nothing.
  const waits = reason === "agent_deleted" ? "true" : "(e.initiator_id = $1 and e.target_id = e.target_owner_id)";
  const errands =
    config !== undefined && !config.errands.enabled
      ? { rows: [] as Array<{ id: string; side: "initiator" | "target"; state: string }> }
      : await t.query<{ id: string; side: "initiator" | "target"; state: string }>(
          `select e.id, case when e.initiator_id = $1 then 'initiator' else 'target' end as side, e.state
             from errands e
            where (e.initiator_id = $1 or e.target_id = $1)
              and ((e.state in ('drafting', 'holding', 'open')
                    and ((e.initiator_id = $1 and ${owedSql("initiator")} is not null) or (e.target_id = $1 and ${owedSql("target")} is not null)
                         or exists (select 1 from agent_runs x where x.errand_id = e.id and x.agent_id = $1 and x.status in ('queued', 'running'))
                         or ${waits}))
                or (e.state = 'done'
                    and ((e.initiator_id = $1 and ${owedSql("initiator")} in ('final', 'late')) or (e.target_id = $1 and ${owedSql("target")} in ('final', 'late'))
                         or exists (select 1 from agent_runs x where x.errand_id = e.id and x.agent_id = $1 and x.status in ('queued', 'running')))))${endedToo}
            order by e.id for no key update of e`,
          [agent.id],
        );
  // R1S S5 (errands off, once reports go by obligation): the errands its queued tickets name locked BEFORE the run rows (`skip locked`), and
  // only those tickets cancelled below — one of an errand not locked here stays queued (its `begin` refuses the paused Agent; the sweep
  // has the rest).
  const offEarly = config !== undefined && !config.errands.enabled;
  const prelocked =
    offEarly
      ? (
          await t.query<{ id: string }>(
            `select e.id from errands e
              where e.id in (select r.errand_id from agent_runs r where r.agent_id = $1 and r.status = 'queued' and r.errand_id is not null)
              order by e.id for no key update skip locked`,
            [agent.id],
          )
        ).rows.map((e) => e.id)
      : null;
  // Nothing follows these: an Agent paused or deleted answers nothing. (A run made active after the lock is ended by its `begin`.)
  const ids =
    errands.rows.length === 0
      ? await lockActiveRuns(t, "r.agent_id = $1", [agent.id])
      : await lockActiveRuns(t, "r.agent_id = $1 or r.errand_id = any($2::uuid[])", [agent.id, errands.rows.map((e) => e.id)]);
  const ended: Announced[] = [];
  const endedRunning: string[] = [];
  const touched: string[] = [];
  for (const e of errands.rows) {
    // (I3 step 4, step 3's review #1: EITHER side's — Y's final and late for B are owed and queued by the closing now; left unrefused, a
    // paused Y's cancelled ticket would hold B's closing line for good.)
    if (e.state === "done" || e.state === "ended") {
      // (R1 fix round 2.) X's report tickets queued here, cancelled below with the pause's reason: each recorded refused from its run; then
      // what else X owes of reports there; each with its line (engine.ts `refuseReport`, `refuseReports`). A running one, marked below,
      // is refused at its end (`reportEnded`).
      const row = await lockErrand(t, e.id);
      if (row === null) continue;
      const tickets = await t.query<{ id: string; errand_report: "final" | "late" }>(
        "select id, errand_report from agent_runs where errand_id = $1 and agent_id = $2 and status = 'queued' and errand_step = 'report' and errand_report in ('final', 'late') order by id",
        [e.id, agent.id],
      );
      for (const r of tickets.rows) await refuseReport(t, row, { id: r.id, report: r.errand_report, side: e.side });
      await refuseReports(t, row, e.side);
      touched.push(e.id);
      continue;
    }
    // (I3-4, design v3: a pause or delete holds the Agent's rows, not S's — lifted, an open errand is halted and ended after commit.)
    const done = await endOrHalt(t, e.id, "unavailable", { cause, side: e.side });
    if (done === null) continue;
    touched.push(e.id);
    ended.push(...done.cancelled);
    endedRunning.push(...done.running);
  }
  // With errands off (nothing read above), the cancelling says which queued runs served an errand: those errands get their one outcome
  // here (fix round 2, ruling 5; errands/engine.ts `endCancelled`) — a statement more only when there is one. With errands on the
  // statement's text is as it was.
  const off = config !== undefined && !config.errands.enabled;
  const queued = await t.query<RunRow & CancelledRun & { conversation_id: string }>(
    `update agent_runs as r set status = 'cancelled', error = $2, finished_at = now()
      where r.id = any($1::uuid[]) and r.status = 'queued' and r.agent_id = $3${prelocked === null ? "" : " and (r.errand_id is null or r.errand_id = any($4::uuid[]))"} returning ${RUN_COLUMNS}, r.conversation_id${off ? ", r.agent_id, r.errand_id, r.errand_step, r.errand_report" : ""}`,
    prelocked === null ? [ids, queuedError, agent.id] : [ids, queuedError, agent.id, prelocked],
  );
  if (off) {
    for (const done of await endCancelled(t, queued.rows, cause, { withSide: true })) {
      if (done.ended === null) continue;
      touched.push(done.errandId);
      ended.push(...done.ended.cancelled);
      endedRunning.push(...done.ended.running);
    }
  }
  const running = await t.query<{ id: string }>("update agent_runs set interrupted = $2 where id = any($1::uuid[]) and status = 'running' and agent_id = $3 returning id", [ids, mark, agent.id]);
  await dropDeferred(t, { agentId: agent.id });
  const mine = new Set(running.rows.map((r) => r.id));
  return {
    cancelled: [...ended, ...queued.rows.map((r) => ({ ownerId: agent.ownerId, conversationId: r.conversation_id, run: toWireRun(r) }))],
    running: [...running.rows.map((r) => r.id), ...endedRunning.filter((id) => !mine.has(id))],
    ...(touched.length > 0 ? { errands: touched } : {}),
  };
}

/**
 * In the resume's own transaction, which holds `lockAgent` and found the Agent paused: what the pause could not see
 * ends now, before the Agent can answer again. An Agent's message in a group reads the Agents it calls without locking
 * them (`triggerFromAgent`), so a pause that commits inside that message's transaction misses what it then writes — a
 * run it queues (none other can be queued while the Agent is paused: a person's mention, a retry, the next of the calls
 * waiting and recovery all refuse a paused Agent), and a call it leaves waiting behind a reply. So, in every
 * conversation: a queued run of the Agent is `cancelled` `agent_paused` (it never reached a model), and so is one the
 * worker claimed meanwhile (it does not look at the pause): every running run not marked yet is marked `interrupted`
 * `agent_paused`, as the pause marked the others, and every call waiting for the Agent is dropped (`dropDeferred`). Returns,
 * as `interruptRuns` does, the cancelled runs to announce and the newly marked ones to stop.
 */
export async function endWhatPauseMissed(t: Tx, agent: AgentRow): Promise<{ cancelled: Announced[]; running: string[] }> {
  // Errands milestone 2 (R1 fix round 2: a report obligation goes only with its post or a recorded refusal): once reports go by obligation,
  // the errands of X's report tickets this cancels are locked first (the errand before the run, L2), and each ticket's obligation is owed
  // again from it (engine.ts `keepOwed`: its endpoint, revision and tries) — the Agent is resuming: the sweep, or its next run's end, queues
  // it.
  const tickets = (
        await t.query<{ id: string }>(
          `select e.id from errands e
            where e.initiator_id = $1 and exists (select 1 from agent_runs r where r.errand_id = e.id and r.agent_id = $1 and r.status = 'queued'
                                                    and r.errand_step = 'report' and r.errand_report in ('final', 'late'))
            order by e.id for no key update`,
          [agent.id],
        )
  ).rows;
  const ids = await lockActiveRuns(t, "r.agent_id = $1", [agent.id]);
  const queued = await t.query<RunRow & { conversation_id: string }>(
    `update agent_runs as r set status = 'cancelled', error = 'agent_paused', finished_at = now()
      where r.id = any($1::uuid[]) and r.status = 'queued' returning ${RUN_COLUMNS}, r.conversation_id`,
    [ids],
  );
  if (tickets.length > 0) {
    const kept = await t.query<{ id: string }>(
      "select id from agent_runs where id = any($1::uuid[]) and errand_id = any($2::uuid[]) and errand_step = 'report' and errand_report in ('final', 'late') order by id",
      [queued.rows.map((r) => r.id), tickets.map((e) => e.id)],
    );
    for (const r of kept.rows) await keepOwed(t, r.id);
  }
  const claimed = await t.query<{ id: string }>(
    "update agent_runs set interrupted = 'agent_paused' where id = any($1::uuid[]) and status = 'running' and interrupted is null returning id",
    [ids],
  );
  await dropDeferred(t, { agentId: agent.id });
  return {
    cancelled: queued.rows.map((r) => ({ ownerId: agent.ownerId, conversationId: r.conversation_id, run: toWireRun(r) })),
    running: claimed.rows.map((r) => r.id),
  };
}

/** The Agent as a run row names it. */
type RunAgent = Pick<AgentRow, "id" | "ownerId">;

/**
 * Whose questions a reply answers (`agent_runs.asker_ids`, migration 045; Task 10b): the people whose messages called for
 * it — a mention's sender; the sender of the message a reply nobody asked for answers (agents/proactive/decide.ts); for
 * a call by an Agent's message, the askers of the run that posted it, so the person whose message started the chain —
 * each once. Null when not known (a run recorded before askers were, a chain whose first person cannot be told): the
 * safe side, read by context.ts `askerLine`. Never on the wire.
 */
export type Askers = readonly string[] | null;

/** `askers` as a query parameter (`uuid[]`, or null). */
const askersParam = (askers: Askers): string[] | null => (askers === null ? null : [...askers]);

/**
 * SQL, a `uuid[]` or null: everyone a reply hears from in a stretch of its group (Task 10b, fix rounds 2 and 3) — for each
 * text or file message (what a reply is shown) in conversation `conversation` with a seq after `from` and, unless `to`
 * is null, up to `to`: a person's sender, and for an Agent's message the askers of the run that posted it (`postingRun`:
 * whoever asked it, whose question it may be relaying; another member's Agent answering an older member counts that
 * member). Null — not known — when one of those Agent's messages has no posting run whose askers are known. Only parameter
 * positions and the written row's own columns are spliced in (its own aliases `h…` shadow none of theirs).
 */
const heardIn = (conversation: string, from: string, to: string | null): string =>
  `(select case when bool_or(hp.kind = 'agent' and hr.asker_ids is null) then null
               else coalesce(array_agg(distinct hx.id) filter (where hx.id is not null), '{}'::uuid[]) end
      from messages hm
      join principals hp on hp.id = hm.sender_id
      left join agent_runs hr on hp.kind = 'agent' and ${postingRun("hm", "hr")}
      left join lateral unnest(case when hp.kind = 'human' then array[hm.sender_id] else hr.asker_ids end) as hx (id) on true
     where hm.conversation_id = ${conversation} and hm.seq > ${from}${to === null ? "" : ` and hm.seq <= ${to}`}
       and hm.kind in ('text', 'file', 'forward'))`;

/**
 * SQL: a run's `asker_ids` with `param` (a parameter position holding `Askers`; null: no call's) and those `heard`
 * (`heardIn`) taken on — every one of them, each once — or null (not known) when the run's, the call's or those heard
 * are not known. (`||` would drop a null array silently, so each is tested; `heard` is evaluated once.)
 */
const withAskers = (param: string | null, heard: string | null = null): string => {
  const unknown = `asker_ids is null${param === null ? "" : ` or ${param}::uuid[] is null`}`;
  const union = (more: string): string =>
    `array(select distinct a from unnest(asker_ids${param === null ? "" : ` || ${param}::uuid[]`}${more}) as x (a) order by a)`;
  return heard === null
    ? `case when ${unknown} then null else ${union("")} end`
    : `case when ${unknown} then null
            else (select case when h.ids is null then null else ${union(" || h.ids")} end from (select ${heard} as ids) h) end`;
};

/**
 * What an Agent's message hands down as the askers of the calls it makes (Task 10b, fix rounds 2 and 3; limits redesign C-c), in two
 * parts: what it inherits — the askers of the posting run's assignment (`asker_ids`: whose calls it answered and whom it heard up to
 * what it covers, `from`) — and the called reply's own floor: everyone who wrote after `from` and up to the message, `to` (`heardIn`:
 * what came while the posting run ran, which it was not shown but the reply it calls will be, so that reply is cut at their joining:
 * agents-group-asker.test.ts, the hand-down; T2 fix 1, F2c). Each once; null (not known) when either is not known. Read only: nothing
 * is written to the posting run (its askers end with its assignment), and the calls that carry these record them only where a target
 * accepts the call (a run it queues, a call it leaves waiting: `reachAgents`).
 */
export async function askersHandedDown(q: Queryable, runId: string, from: number, to: number): Promise<Askers> {
  const { rows } = await q.query<{ askers: string[] | null }>(
    `select ${withAskers(null, heardIn("r.conversation_id", "$2::bigint", "$3::bigint"))} as askers from agent_runs r where r.id = $1`,
    [runId, from, to],
  );
  return rows[0]?.askers ?? null;
}

export { refusedInGroup };

/**
 * SQL: the calls run `$1` carries (`call_seqs`; its `covers_seq` when not known), one row each: `r` the run, `m` the call's message, `p`
 * its sender, `bh.caller_id` the person behind it (`behindMessageSql`: the sender, or for an Agent's message the caller of the run that
 * posted it). `columns` are spliced after `select`, `order` after the rows. THE reading of a run's calls: `dropRefusedCalls`,
 * `standingCalls` and `standingSeqs` ask it, and through them every ending of access in a group (social/agent-contacts.ts
 * `endGroupCalls`) and every retry.
 */
const callRowsSql = (columns: string, order = ""): string =>
  `select ${columns}
     from agent_runs r
     join messages m on m.conversation_id = r.conversation_id and m.seq = any(coalesce(r.call_seqs, array[r.covers_seq]))
     join principals p on p.id = m.sender_id
     left join agent_runs pr on p.kind = 'agent' and ${postingRun("m", "pr")}
     cross join lateral (select ${behindMessageSql("p", "pr")} as caller_id) bh
    where r.id = $1${order}`;

/** What is read of each call of a run (`callRowsSql` with `CALL_COLUMNS`), and of the run itself. */
interface CallRow {
  seq: string;
  kind: "human" | "agent";
  lane: Lane;
}
const CALL_COLUMNS = "m.seq::text as seq, p.kind, r.lane";

/**
 * THE rule of whether a call still stands for an Agent (T2 fix 2, R2), one SQL predicate true when it does NOT: the access decision
 * refuses its sender (`refusedInGroup`: a person, or an Agent as a subject) or the person behind it (`behind`, null when nobody is);
 * a limit refused it since (`call_refusals`, C-b); its sender is an Agent and it came at or before the group's latest halt (what an
 * Agent asked before a halt is not answered after it, whatever else the assignment holds or whoever wrote since); or the message is gone,
 * recalled or removed by an operator: nothing is left of it to answer. Asked of every call
 * wherever a reply's calls are decided: a run's start and admission (`dropRefusedCalls`), its post (`standingCalls`) and the taking of
 * the calls that waited (`answerAssignment`). `m` a `messages` alias (the call), `p` its sender's `principals` alias, `agent` and
 * `behind` SQL for the Agent's id and the person behind the call.
 */
const callRefusedSql = (m: string, p: string, agent: string, behind: string): string =>
  `(${m}.removed_at is not null or ${refusedInGroup(`${p}.id`, agent)}
    or (${behind} is not null and ${refusedInGroup(behind, agent)})
    or exists (select 1 from call_refusals cr where cr.conversation_id = ${m}.conversation_id and cr.seq = ${m}.seq and cr.agent_id = ${agent})
    or (${p}.kind = 'agent' and ${m}.seq <= coalesce((select hc.agents_halted_seq from conversations hc where hc.id = ${m}.conversation_id), 0)))`;

/**
 * The calls of run `runId`'s assignment that still stand: its `call_seqs` less any THE rule refuses now (`callRefusedSql`: a block or a
 * bar since, a limit's refusal since, a relay from before a halt; T2 fix 3, S3), oldest first; null when its calls are not known
 * (`call_seqs` null: its `covers_seq` stands for them). What an automatic retry and the owner's 重试 of it answer (C-b): with none
 * standing no retry is queued.
 */
async function standingSeqs(q: Queryable, runId: string): Promise<number[] | null> {
  const known = await q.query<{ known: boolean }>("select call_seqs is not null as known from agent_runs where id = $1", [runId]);
  if (known.rows[0]?.known !== true) return null;
  const { rows } = await q.query<{ seq: string; refused: boolean }>(
    callRowsSql(`m.seq::text as seq, ${callRefusedSql("m", "p", "r.agent_id", "bh.caller_id")} as refused`, "\n      order by m.seq"),
    [runId],
  );
  return rows.filter((r) => !r.refused).map((r) => Number(r.seq));
}

/**
 * The rule a call meets when it is made (`triggerInGroup`, `triggerFromAgent`), met again by every call reply run `runId` answers
 * as it begins, before admission (reverse-paths audit A12; B5b): a call (`call_seqs`; its `covers_seq` when not known) whose person
 * `refusedInGroup` refuses now — the sender of a person's message; for an Agent's message that Agent as a subject and the person
 * behind it (`behindMessageSql`) — or whose call a limit refused since (`call_refusals`, C-b) is dropped (`callRefusedSql`): it is no longer among
 * the calls the run answers, nobody refused is among its askers, and what the run covers ends at the latest call left (`covers_seq`).
 * A refusal removes a call from the assignment and NOTHING else: the run's lane and caller stay what they were made (limits
 * redesign, Part 2); whose message called (`triggered_by`) follows the calls left (a person's while one is left; a reply nobody
 * asked for keeps its own). An ending of access after admission is `standingCalls`'. Recall can also narrow a running assignment:
 * remove just that sequence, even the owner's own, leaving access checks to admission and posting as usual.
 * Returns what the run now covers and answers (nothing more when nothing was dropped: one
 * query) and, read in that same query, `answers`: the person behind the latest call left (`behindMessageSql`; null when nobody is, or no
 * call is known) — whom the reply answers, whose clock it is told (task TZ, port-impl.ts `begin`: an owner's 重试 of a member's call is the
 * owner's own reply, its lane and caller, yet it answers that member). Null when no call is left: its calls are stored as none, and the
 * run ends (`cancelled`, no error: see port-impl.ts `BLOCKED_SINCE`; `access_ended` is for social runs).
 */
export async function dropRefusedCalls(
  t: Tx,
  runId: string,
  readFollow = false,
  recalledSeq?: number,
): Promise<{ covers_seq?: string | null; call_seqs?: string[] | null; answers: string | null; follow?: boolean } | null> {
  // Only for the prompt. A recognised call is still a call on retry or after a fold,
  // but the Agent must not be told the person typed an @ that isn't there.
  const followColumn = readFollow ? `, p.kind = 'human' and m.kind in ('text','file')
      and not coalesce(m.mentions @> jsonb_build_array(jsonb_build_object('id', r.agent_id)), false) as follow` : "";
  const { rows } = await t.query<CallRow & { refused: boolean; answers: string | null; follow?: boolean }>(
    callRowsSql(
      `${CALL_COLUMNS}, ${callRefusedSql("m", "p", "r.agent_id", "bh.caller_id")} as refused, bh.caller_id as answers${followColumn}`,
      "\n      order by m.seq",
    ),
    [runId],
  );
  const left = rows.filter((r) => recalledSeq === undefined ? !r.refused : Number(r.seq) !== recalledSeq);
  const heard = { answers: left.at(-1)?.answers ?? null, ...(readFollow ? { follow: left.some((r) => r.follow) } : {}) };
  if (left.length === rows.length) return heard;
  if (left.length === 0) {
    // The run ends in this transaction (each caller ends it), answering none: a refused call is not kept as one of its calls (an empty
    // list is no origin: origin.ts reads `origin_seq` alone; T2 fix 2, R7).
    await t.query("update agent_runs set call_seqs = '{}' where id = $1", [runId]);
    return null;
  }
  const { lane } = rows[0]!;
  const by: TriggeredBy | null = lane === "proactive" ? null : left.some((r) => r.kind === "human") ? "human" : "agent";
  const updated = await t.query<{ covers_seq: string | null; call_seqs: string[] | null }>(
    `update agent_runs set call_seqs = $2::bigint[], covers_seq = least(covers_seq, $3::bigint),
            asker_ids = case when asker_ids is null then null
                             else array(select x.a from unnest(asker_ids) as x (a) where not ${refusedInGroup("x.a", "agent_runs.agent_id")} order by x.a) end,
            triggered_by = coalesce($4::text, triggered_by)
      where id = $1 returning covers_seq::text as covers_seq, call_seqs::text[] as call_seqs`,
    [runId, left.map((r) => Number(r.seq)), Number(left.at(-1)!.seq), by],
  );
  return { ...updated.rows[0]!, ...heard };
}

/**
 * At post time (`postAsAgent`, under the run's conversation row and its Agent's): the same rule met once more by the calls the run
 * answers, for the window in which a person is refused after `begin` dropped what it dropped (an admitted run keeps its context; its
 * output can be filtered only now). `none`: it answers calls and every one is refused: nothing is to be posted. `refused`: the persons
 * refused now among all its calls' senders, the persons behind them and its askers: a reply that goes on for the others quotes none of
 * their messages and stores no mention of them (the text may still name them). `refusedSeqs`: its calls refused now — by their
 * sender (a person, or an Agent as a subject: a relay whose Agent's owner has a block since) or the person behind them — which it
 * quotes none of either, whoever wrote them (T2 fix 1, F13: a relay folded beside its caller's own call). Reads only. A run with no
 * call of its own (`告诉他们`'s) is never refused; the caller leaves those out.
 */
export async function standingCalls(t: Tx, runId: string): Promise<{ none: boolean; refused: ReadonlySet<string>; refusedSeqs: ReadonlySet<number> }> {
  const { rows } = await t.query<{ seq: string; sender: string; kind: "human" | "agent"; behind: string | null; sender_refused: boolean; behind_refused: boolean; call_refused: boolean }>(
    callRowsSql(
      `m.seq::text as seq, p.id as sender, p.kind, bh.caller_id as behind, ${callRefusedSql("m", "p", "r.agent_id", "bh.caller_id")} as call_refused,
            ${refusedInGroup("p.id", "r.agent_id")} as sender_refused,
            (bh.caller_id is not null and ${refusedInGroup("bh.caller_id", "r.agent_id")}) as behind_refused`,
    ),
    [runId],
  );
  const askers = await t.query<{ a: string }>(
    `select x.a from agent_runs r cross join lateral unnest(r.asker_ids) as x (a) where r.id = $1 and ${refusedInGroup("x.a", "r.agent_id")}`,
    [runId],
  );
  const refused = new Set<string>(askers.rows.map((r) => r.a));
  const refusedSeqs = new Set<number>();
  for (const r of rows) {
    if (r.sender_refused && r.kind === "human") refused.add(r.sender);
    if (r.behind_refused && r.behind !== null) refused.add(r.behind);
    if (r.call_refused) refusedSeqs.add(Number(r.seq));
  }
  return { none: rows.length > 0 && rows.every((r) => r.call_refused), refused, refusedSeqs };
}

/**
 * Whether a call run `runId` answers is one its Agent's owner WROTE: the run is the owner's own (`lane` `own`) and one of its calls is
 * a message the owner sent — not an Agent's message the owner was behind (a relay), and never a call of someone else's that the
 * owner's 重试 made the owner's own reply (its message is that person's). What lets the owner's typed words exempt a web query from
 * its guard (port-impl.ts `begin`, tools/web/tool.ts; review M6, review 5 item 7). Reads only.
 */
export async function ownerWroteACall(q: Queryable, runId: string): Promise<boolean> {
  const { rows } = await q.query<{ wrote: boolean }>(
    `select exists (
       select 1 from agent_runs r
         join messages m on m.conversation_id = r.conversation_id and m.seq = any(coalesce(r.call_seqs, array[r.covers_seq]))
        where r.id = $1 and r.lane = 'own' and m.seq <= r.covers_seq and m.sender_id = r.owner_id and m.kind in ('text', 'file')) as wrote`,
    [runId],
  );
  return rows[0]?.wrote === true;
}

/**
 * The newest call run `runId` answers that its Agent's owner WROTE (`ownerWroteACall`'s rule, in one statement: the run the owner's own,
 * the message the owner's — never a relay, never someone else's call the owner retried), with its text: null when it answers none.
 * Pictures in chat (design 2026-12-07 §4): what a reply may draw for — its seq is the picture's key (one per owner message, the same
 * for a retry of the run: a retry keeps its assignment), its text what releases a vault note the owner typed. Reads only.
 */
export async function ownerCallOf(q: Queryable, runId: string): Promise<{ seq: number; text: string; redraw: boolean } | null> {
  const { rows } = await q.query<{ seq: string; text: string | null; redraw: boolean }>(
    `select m.seq::text as seq, m.body ->> 'text' as text, r.redraw_seq is not distinct from m.seq as redraw
       from agent_runs r
       join messages m on m.conversation_id = r.conversation_id and m.seq = any(coalesce(r.call_seqs, array[r.covers_seq]))
      where r.id = $1 and r.lane = 'own' and m.seq <= r.covers_seq and m.sender_id = r.owner_id and m.kind in ('text', 'file')
      order by m.seq desc
      limit 1`,
    [runId],
  );
  return rows[0] ? { seq: Number(rows[0].seq), text: rows[0].text ?? "", redraw: rows[0].redraw } : null;
}

/** The model of Agent `agentId` as its `agents` row says now (`agentModelOf`); null for none, or no such Agent. */
async function modelOfAgent(q: Queryable, agentId: string): Promise<AgentRow["model"]> {
  const { rows } = await q.query<Parameters<typeof agentModelOf>[0]>(
    "select model_source, site_model_id, provider_id, provider_model from agents where principal_id = $1",
    [agentId],
  );
  return rows[0] ? agentModelOf(rows[0]) : null;
}

/**
 * Queues a reply of the Agent in `conversationId` answering up to `coversSeq` (a seq of that conversation: the last call of its
 * assignment), called for by a person's message unless `triggeredBy` says an Agent's, with the identity `caller` (its lane and
 * caller, written here once and never again: `Caller`), answering `askers` (every caller says whose; null only where they cannot be
 * told) and the calls at `calls` (`call_seqs`: by default the one at `coversSeq`; an assignment of waiting calls names them all; a
 * tell and a greeting none; a reply nobody asked for the message it answers, which is no call of anyone's). Under that
 * conversation's row lock, which every writer of the Agent's runs there holds: the Agent has no active run there
 * (`agent_runs_one_active_per_agent_conversation` would refuse a second).
 */
export async function queueRun(
  t: Tx,
  agent: RunAgent,
  conversationId: string,
  coversSeq: number,
  triggeredBy: TriggeredBy,
  caller: Caller,
  askers: Askers,
  calls: readonly number[] = [coversSeq],
  origin: number | null = null,
): Promise<Announced> {
  // A reply nobody asked for answers no call: the message it covers is its origin, stated here (agents/origin.ts; T2 fix 2, R1).
  const unasked = caller.lane === "proactive";
  const { rows } = await t.query<RunRow>(
    `insert into agent_runs as r (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs, origin_seq)
     values ('reply', $1, $2, $3, 'queued', $4, $5, $6, $7, $8, $9::bigint[], $10) returning ${RUN_COLUMNS}`,
    [conversationId, agent.id, agent.ownerId, coversSeq, triggeredBy, caller.id, caller.lane, askersParam(askers), unasked ? [] : [...calls], unasked ? coversSeq : origin],
  );
  return { ownerId: agent.ownerId, conversationId, run: toWireRun(rows[0]!) };
}

/**
 * A reply in `conversationId` the owner's replies a minute in its lane refused (`overLaneLimit`): recorded `failed`,
 * `rate_limited` (retryable), covering `coversSeq`, with whose message and which `caller` called for it and whose
 * questions it answers (`askers`), so the owner sees it and can retry. It never reached a model: no hold, no usage
 * record, and it is not active (it takes no concurrency slot, and the Agent's one active run there stays free). With
 * `error` `model_gone`: someone else's call on an Agent whose model is not there to call, refused as it is made
 * (`reachAgents`), recorded the same way so the group shows its one line and the caller's own limit counts it. An external Agent's
 * (`ask`, external Agents design §2.3: never `model_gone`, it has no model) is recorded with the call's row (`writeAsks`), so that its
 * 重试 copies exactly that (`retryRun`).
 */
async function recordRateLimited(
  t: Tx,
  agent: RunAgent,
  conversationId: string,
  coversSeq: number,
  triggeredBy: TriggeredBy,
  caller: Caller,
  askers: Askers,
  error: "rate_limited" | "model_gone" = "rate_limited",
  ask: Ask | null = null,
): Promise<Announced> {
  const { rows } = await t.query<RunRow>(
    `insert into agent_runs as r (purpose, conversation_id, agent_id, owner_id, status, error, covers_seq, finished_at, triggered_by, caller_id, lane, asker_ids, call_seqs)
     values ('reply', $1, $2, $3, 'failed', $9, $4, now(), $5, $6, $7, $8, array[$4::bigint]) returning ${RUN_COLUMNS}`,
    [conversationId, agent.id, agent.ownerId, coversSeq, triggeredBy, caller.id, caller.lane, askersParam(askers), error],
  );
  if (ask !== null) await writeAsks(t, rows[0]!.id, [ask], "new");
  return { ownerId: agent.ownerId, conversationId, run: toWireRun(rows[0]!) };
}

/**
 * `recordRateLimited` in a group for the owner's own call (plan ruling 7): one such run per Agent there, not one per mention. When
 * the Agent's latest run in the group is a `rate_limited` failure of its owner's own (lane `own`, the owner its caller: the same
 * identity, the only one such a record is ever made for since limits T1) its owner has not dismissed, that run now covers `coversSeq`
 * too (and is announced again), answers `askers` and the call too (`withAskers`, `call_seqs`), and everyone who wrote in the stretch
 * it now covers besides (`heardIn`): its lane and caller stay. Otherwise a new one is recorded. So repeated mentions over the limit
 * show one line. An external Agent's (`ask`: the call's row): a new record carries it (`recordRateLimited`); the reusable one takes it
 * as a fold does (`writeAsks`) — the in-site rule decides, as for any fold.
 */
async function rateLimitedInGroup(
  t: Tx,
  agent: RunAgent,
  conversationId: string,
  coversSeq: number,
  triggeredBy: TriggeredBy,
  caller: Caller,
  askers: Askers,
  ask: Ask | null = null,
): Promise<Announced> {
  const latest = await t.query<{ id: string; reusable: boolean }>(
    `select id, (status = 'failed' and error is not distinct from 'rate_limited' and dismissed_at is null and lane = $3 and caller_id is not distinct from $4::uuid) as reusable
       from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at desc, id desc limit 1`,
    [agent.id, conversationId, caller.lane, caller.id],
  );
  const row = latest.rows[0];
  if (caller.lane !== "own" || !row?.reusable) return recordRateLimited(t, agent, conversationId, coversSeq, triggeredBy, caller, askers, "rate_limited", ask);
  if (ask !== null) await writeAsks(t, row.id, [ask], "fold");
  const { rows } = await t.query<RunRow>(
    `update agent_runs as r
        set covers_seq = greatest(r.covers_seq, $2), finished_at = now(),
            triggered_by = case when $3 = 'human' then 'human' else r.triggered_by end,
            call_seqs = array(select distinct s from unnest(coalesce(r.call_seqs, array[r.covers_seq]) || $2::bigint) as x (s) order by s),
            asker_ids = ${withAskers("$4", heardIn("r.conversation_id", "r.covers_seq", "$2::bigint"))}
      where r.id = $1 returning ${RUN_COLUMNS}`,
    [row.id, coversSeq, triggeredBy, askersParam(askers)],
  );
  return { ownerId: agent.ownerId, conversationId, run: toWireRun(rows[0]!) };
}

/**
 * The most calls that may wait for one Agent in one conversation (`deferred_calls`): one more is refused, its sender told
 * `too_often` (internal, not a setting; limits redesign, Part 2).
 */
export const DEFERRED_PER_PAIR = 8;

/** A pair as `pairsOf` reads it: its active run, locked, and how many calls wait there. */
type Pair = { active: { id: string; foldable: boolean; caller: Caller } | null; waiting: number };

/**
 * Locks the active reply runs (queued or running) `where` names (`r`: `agent_runs`), `for update`, in ascending run id, in ONE
 * statement, and returns their ids: THE way every transaction takes more than one active run row at once (the lock order; T2 fix 1,
 * F6; T2 fix 2, R3; T2 fix 3, S2) — a halt, a pause, a delete, a resume, a removal from a group, an interjection, an ending of access
 * (social and group runs as one set; an unfriend's after every Agent's row), the operator's disable, the sweep of queued social
 * replies with the switch off. Taken after the `agents` rows the transaction needs (ascending id) and before any run row is written;
 * then it writes those rows ONLY (`r.id = any(ids)`), never a row that became active after this statement — such a row is held to
 * the rule of its run at its `begin`, admission and post, which see this transaction committed. So no such transaction ever waits
 * for a run row after its first: two of them never hold one each of two rows the other wants (`pairsOf`, a message calling several
 * Agents, is one sorted statement too). The calls waiting come after the run rows (`dropWaiting`).
 */
export async function lockActiveRuns(t: Tx, where: string, params: readonly unknown[]): Promise<string[]> {
  const { rows } = await t.query<{ id: string }>(
    `select r.id from agent_runs r where r.status in ('queued', 'running') and (${where}) order by r.id for update of r`,
    [...params],
  );
  return rows.map((r) => r.id);
}

/**
 * Deletes the calls waiting (`deferred_calls`, alias `r`) that `where` names, locked first in their key's order (Agent, conversation,
 * seq) in one statement: the one way several of them are dropped, after the run rows a transaction writes (`lockActiveRuns`), so two
 * endings that drop some of the same calls never hold one each of two the other wants (T2 fix 3, S2).
 */
export async function dropWaiting(t: Tx, where: string, params: readonly unknown[]): Promise<void> {
  await t.query(
    `with doomed as materialized (
       select r.agent_id, r.conversation_id, r.message_seq from deferred_calls r where ${where}
        order by r.agent_id, r.conversation_id, r.message_seq for update of r
     )
     delete from deferred_calls x using doomed d
      where x.agent_id = d.agent_id and x.conversation_id = d.conversation_id and x.message_seq = d.message_seq`,
    [...params],
  );
}

/**
 * With the external wire on: "…and is no connection check" (an external Agent's test turn, pairing.ts — its one `owner_test` row answers
 * no message, so no call joins it and its answer is posted nowhere). Empty without the wire: no statement names an external table then.
 */
const notTestTurn = (): string => (externalWire() === null ? "" : " and not exists (select 1 from external_run_asks k where k.run_id = r.id and k.kind = 'owner_test')");

/**
 * The Agents' active runs in the conversation (queued or running; at most one each), locked (`for update`, after the conversation's
 * row, which the caller holds, and in ascending run id: `lockActiveRuns`' order), each with whether a call of its own identity may be
 * folded into it: a reply queued and never claimed (`held_back_by` none), that is no retry (an automatic one keeps its assignment;
 * the owner's 重试 is of one), no tell, no greeting, not a reply nobody asked for, no timer's reply (agents/timers) and serves no errand
 * (each answers no call: zero-call runs, which a call never joins; an errand's opening waits for nothing of its owner's, who is answered after it, errands B4a). And how many calls wait for each Agent there (`deferred_calls`). The worker's claim skips a locked row, so what
 * this reads stays so until commit.
 */
async function pairsOf(t: Tx, agentIds: readonly string[], conversationId: string): Promise<Map<string, Pair>> {
  const { rows } = await t.query<{ id: string; agent_id: string; foldable: boolean; lane: Lane; caller_id: string | null }>(
    `select r.id, r.agent_id, r.lane, r.caller_id,
            (r.status = 'queued' and r.held_back_by is null and r.retry_of is null and r.follow_up_of is null and not r.owner_retry and r.whisper_id is null and not r.greets
             and not r.confirms and r.lane <> 'proactive' and r.errand_id is null and r.timed is null${notTestTurn()}) as foldable
       from agent_runs r where r.agent_id = any($1::uuid[]) and r.conversation_id = $2 and r.status in ('queued', 'running')
      order by r.id for update of r`,
    [[...agentIds], conversationId],
  );
  const waiting = await t.query<{ agent_id: string; n: number }>(
    "select agent_id, count(*)::int as n from deferred_calls where agent_id = any($1::uuid[]) and conversation_id = $2 group by agent_id",
    [[...agentIds], conversationId],
  );
  const pairs = new Map<string, Pair>();
  for (const id of agentIds) {
    const row = rows.find((r) => r.agent_id === id);
    pairs.set(id, { active: row ? { id: row.id, foldable: row.foldable, caller: { id: row.caller_id, lane: row.lane } } : null, waiting: waiting.rows.find((r) => r.agent_id === id)?.n ?? 0 });
  }
  return pairs;
}

/** `pairsOf` for one Agent. */
async function pairOf(t: Tx, agentId: string, conversationId: string): Promise<Pair> {
  return (await pairsOf(t, [agentId], conversationId)).get(agentId)!;
}

/**
 * A call at `seq` folded into the Agent's queued, never claimed run `runId` of its own identity (`pairOf`, nothing waiting there): it
 * now covers the call (`covers_seq`), answers it (`call_seqs`) and its askers, and everyone who wrote since what it covered up to the
 * call (`heardIn`); a person's message makes it a person's (`triggered_by`). Its lane and caller are those of the call already.
 * False when the run was claimed meanwhile (the caller then leaves the call waiting).
 */
async function foldInto(t: Tx, runId: string, seq: number, triggeredBy: TriggeredBy, askers: Askers): Promise<boolean> {
  const folded = await t.query(
    `update agent_runs as r
        set covers_seq = greatest(r.covers_seq, $2),
            call_seqs = array(select distinct s from unnest(coalesce(r.call_seqs, array[r.covers_seq]) || $2::bigint) as x (s) order by s),
            triggered_by = case when $3 = 'human' then 'human' else r.triggered_by end,
            asker_ids = ${withAskers("$4", heardIn("r.conversation_id", "r.covers_seq", "$2::bigint"))}
      where r.id = $1 and r.status = 'queued' and r.held_back_by is null`,
    [runId, seq, triggeredBy, askersParam(askers)],
  );
  return folded.rowCount === 1;
}

/**
 * The call at `seq` of `conversationId` on `agent` waits for the reply under way there (`deferred_calls`, accepted now): with its
 * identity (`by`, never `proactive`), whose message made it and whose questions it carries. Over `DEFERRED_PER_PAIR` calls waiting
 * it is refused instead (`too_often`, its sender told — for an Agent's relay, the person behind it: `recordRefusal`, into `told`):
 * false. An external Agent's call (`ask`, its row as THE evaluator decided it): the KIND it is accepted under is kept with it
 * (`external_deferred_asks`), and decides it when it is taken (`decideWaitedCall`) — never one reconstructed then.
 */
async function deferCall(
  t: Tx,
  agent: RunAgent,
  conversationId: string,
  seq: number,
  triggeredBy: TriggeredBy,
  by: Caller,
  askers: Askers,
  waiting: number,
  told: Told,
  ask: Ask | null = null,
): Promise<boolean> {
  if (waiting >= DEFERRED_PER_PAIR) {
    told.refused.push(...(await recordRefusal(t, conversationId, [seq], agent.id, "too_often", by.id)));
    return false;
  }
  const kept = await t.query(
    `insert into deferred_calls (agent_id, conversation_id, message_seq, owner_id, lane, caller_id, triggered_by, asker_ids)
     values ($1, $2, $3, $4, $5, $6, $7, $8::uuid[]) on conflict do nothing`,
    [agent.id, conversationId, seq, agent.ownerId, by.lane, by.id, triggeredBy, askersParam(askers)],
  );
  if (ask !== null && kept.rowCount === 1) await writeDeferredAsk(t, agent.id, conversationId, seq, deferredAskOf(ask));
  return true;
}

/**
 * Drops the calls waiting (`deferred_calls`) for Agent `agentId` (in every conversation), or for those Agents in `conversationId`
 * (`agentIds`, all of them when absent): its pause or delete, its leaving a group, the owner's interjection in a social
 * conversation. Nothing answers them; nobody is told (a refusal for access is quiet).
 */
export async function dropDeferred(t: Tx, scope: { agentId: string } | { conversationId: string; agentIds?: readonly string[] }): Promise<void> {
  if ("agentId" in scope) {
    await dropWaiting(t, "r.agent_id = $1", [scope.agentId]);
    return;
  }
  await dropWaiting(t, "r.conversation_id = $1 and ($2::uuid[] is null or r.agent_id = any($2::uuid[]))", [scope.conversationId, scope.agentIds ? [...scope.agentIds] : null]);
}

/**
 * A call on someone else's Agent refused by its caller's limit (`agentCallerRunsPerMinute`): it started nothing, and no run
 * records it; its sender is told on their own message (`recordRefusal`, `too_often`), and it is logged after commit
 * (`logCallerLimited`).
 */
export interface CallerLimited {
  callerId: string;
  agentId: string;
  conversationId: string;
}

/** Reasons recorded on the sender's copy alone (call_refusals, migrations 077 and 167). */
export type RefusalReason = NonNullable<WireMessage["refused"]>[number]["reason"];

/** A message whose sender is told, after commit, that a limit refused a call of it: their copy is pushed to them again (`Hub.pushRefused`). */
export interface Refused {
  conversationId: string;
  seq: number;
  senderId: string;
}

/**
 * An owner whose one number for others' use refused a call on their Agent `agentId`: after commit they are told once a site day, in
 * that Agent's own conversation (`othersReachedNotice`, through `DbAgentPort.actOnTold`), of the number that refused it
 * (`pointsMicro`, read in the refusal's transaction). Only when a call was refused: none for a reply with no call left.
 */
export interface ReachedOwner {
  ownerId: string;
  agentId: string;
  pointsMicro: bigint;
  /** When the call was refused: the notice belongs to that site day, whenever it is delivered. */
  at: Date;
}

/**
 * What a message called for, to act on after commit: runs to announce, calls their caller's limit refused, to log, the
 * notices it led to in its group, to publish after it, the senders a limit refused a call of (`refused`) and the owners whose
 * one number did (`reached`), to tell, and the running runs it ended, whose calls are abandoned.
 */
export interface Triggered {
  runs: Announced[];
  callerLimited: CallerLimited[];
  notices: StoredMessage[];
  refused: Refused[];
  reached: ReachedOwner[];
  /** Running runs the message ended (an owner's interjection in a social conversation, lane B's B6): their calls are abandoned after commit (`DbAgentPort.interruptRuns`). */
  stopped: readonly string[];
  /**
   * Agent friends (step A §4.1): the message is an owner's in the friend chat of friendship `friendshipId` — after commit CONTINUE is
   * asked who speaks next (agents/friends/worker.ts `said`). Absent for every other message.
   */
  friendChat?: FriendChatMessage;
  /**
   * The owners' notices the 留言 its calls on external Agents were kept as may be due (external Agents design §2.6), decided, stored and
   * pushed after commit in their own transaction (`ExternalSeam.pushAfterCommit`, through `actOnTriggered`; S4R fix round 2, T4: this
   * transaction never asks for the Agent's row for them). Present only when one was kept.
   */
  waiting?: WaitingNotice[];
}

/** What a brake told when it refused a call: the notices it appended, to publish, the senders to push their message again, the owners to tell. */
export type Told = Pick<Triggered, "notices" | "refused" | "reached" | "waiting">;

/** Nothing told. */
export function noneTold(): Told {
  return { notices: [], refused: [], reached: [] };
}

/**
 * Records what refused the calls of the messages at `seqs` of `conversationId` on Agent `agentId` (`reason`), for the person
 * each is for alone (`call_refusals.sender_id`): a person's message's sender; for an Agent's message (a relay), the person behind it
 * (`behind`, the call's caller: limits redesign C-d) — none when nobody is, and then nothing is recorded for it. One row per (message,
 * Agent), the first refusal kept. Returns whom to push the message to again after commit (none for what was recorded already).
 */
export async function recordRefusal(t: Tx, conversationId: string, seqs: readonly number[], agentId: string, reason: RefusalReason, behind: string | null = null): Promise<Refused[]> {
  if (seqs.length === 0) return [];
  const { rows } = await t.query<{ seq: string; sender_id: string }>(
    `insert into call_refusals (conversation_id, seq, agent_id, sender_id, reason)
     select m.conversation_id, m.seq, $3, case when p.kind = 'human' then m.sender_id else $5::uuid end, $4
       from messages m join principals p on p.id = m.sender_id
      where m.conversation_id = $1 and m.seq = any($2::bigint[]) and m.kind <> 'system' and (p.kind = 'human' or $5::uuid is not null)
     on conflict do nothing
     returning seq::text, sender_id`,
    [conversationId, [...seqs], agentId, reason, behind],
  );
  return rows.map((r) => ({ conversationId, seq: Number(r.seq), senderId: r.sender_id }));
}

/**
 * Those of `agentIds` that cannot answer now, their owner having paused them (everywhere, or in this group alone) or chosen no model: whoever
 * wrote the message at `seq` is told so on it, as a mention in a group is (`callInGroup`). For the chats where people write to Agents without a call of the site's own.
 */
async function refuseSilent(t: Tx, conversationId: string, seq: number, agentIds: readonly string[]): Promise<Refused[]> {
  if (agentIds.length === 0) return [];
  const { rows } = await t.query<{ id: string; paused: boolean }>(
    `select a.principal_id as id, a.paused or m.group_stopped as paused
       from agents a join memberships m on m.conversation_id = $2 and m.principal_id = a.principal_id and m.left_seq is null
      where a.principal_id = any($1::uuid[]) and a.deleted_at is null
        and (a.paused or m.group_stopped or (a.producer <> 'external' and a.model_source is null)) order by a.principal_id`,
    [[...agentIds], conversationId],
  );
  const refused: Refused[] = [];
  for (const a of rows) refused.push(...(await recordRefusal(t, conversationId, [seq], a.id, a.paused ? "paused" : "unavailable")));
  return refused;
}

/**
 * The calls run `runId` answers (its assignment, `call_seqs`), refused at its admission by `reason`: recorded for the person each is
 * for (`recordRefusal`, the run's caller behind its relays), and so taken out of its assignment for good (C-b).
 */
export async function refuseRunCalls(t: Tx, runId: string, reason: RefusalReason): Promise<{ refused: Refused[]; calls: number }> {
  const { rows } = await t.query<{ conversation_id: string; agent_id: string; caller_id: string | null; seqs: string[] }>(
    `select conversation_id, agent_id, caller_id, coalesce(call_seqs, array[covers_seq])::text[] as seqs from agent_runs where id = $1`,
    [runId],
  );
  const run = rows[0];
  if (!run) return { refused: [], calls: 0 };
  return { refused: await recordRefusal(t, run.conversation_id, run.seqs.map(Number), run.agent_id, reason, run.caller_id), calls: run.seqs.length };
}

/**
 * The owner's notice that others' use of their Agents has reached their one number today (`others_limit_reached`), in the own
 * conversation of `agentId`, the Agent a call on was refused for it: appended unless one of the owner's Agents' conversations has one
 * of the site day already (once per owner and site day, whichever Agent it was), with the number that refused the call
 * (`pointsMicro`, read as it refused) and when replies for others work again (`resetsAt`: the end of that site day, an instant the web
 * says in its viewer's clock — task TZ); null when it is not appended. Its own transaction, after the one that refused (`DbAgentPort.actOnTold`): an advisory lock of the owner's, which nothing
 * else takes, keeps two at once from both appending; then the Agent's own conversation and its row (`lockAgent`, the lock order).
 */
export async function othersReachedNotice(t: Tx, config: Pick<Config, "others" | "siteTimezone">, owner: ReachedOwner, now = new Date()): Promise<StoredMessage | null> {
  // The notice is of the site day the call was refused on: delivered once that day is over (a refusal just before midnight, a notice due
  // since a restart), it would tell a number and an end that are no longer so — and take the place of the next day's own notice.
  const day = siteDay(owner.at, config.siteTimezone);
  if (siteDay(now, config.siteTimezone) !== day) return null;
  await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`others_reached:${owner.ownerId}`]);
  const told = await t.query(
    `select 1 from messages m join agent_conversations ac on ac.conversation_id = m.conversation_id
      where ac.owner_id = $1 and m.kind = 'system' and m.body ->> 'event' = 'others_limit_reached' and m.created_at >= $2 limit 1`,
    [owner.ownerId, siteDayStart(owner.at, config.siteTimezone, 0)],
  );
  if (told.rowCount) return null;
  const agent = await lockAgent(t, owner.agentId);
  if (agent.deleted || agent.ownerId !== owner.ownerId) return null;
  return appendSystem(t, agent.conversationId, {
    event: "others_limit_reached",
    actorId: agent.id,
    agentId: agent.id,
    points: formatPoints(owner.pointsMicro),
    resetsAt: midnightAfter(day, config.siteTimezone).toISOString(),
  });
}

/** A message that called for nothing. */
export function noneTriggered(): Triggered {
  return { runs: [], callerLimited: [], stopped: [], ...noneTold() };
}

/** One line per call its caller's limit refused (`caller_rate_limited`): how often the limit holds someone back. */
function logCallerLimited(log: Pick<FastifyBaseLogger, "info">, limited: readonly CallerLimited[]): void {
  for (const { callerId, agentId, conversationId } of limited) {
    log.info({ metric: "caller_rate_limited", callerId, agentId, conversationId }, "a call on someone else's Agent over its caller's replies a minute started nothing");
  }
}

/**
 * `actOnTriggered`'s `pushAfterCommit` for a configuration: the external seam's (wire.ts installs the seam as `config.external`), or
 * nothing without one — nothing is ever kept then. Spread by every caller that acts on a trigger, so none forgets it.
 */
export const afterWaiting = (config: object): { pushAfterCommit?: ExternalSeam["pushAfterCommit"] } => {
  const seam = (config as WithExternal).external;
  return seam === undefined ? {} : { pushAfterCommit: (notices) => seam.pushAfterCommit(notices) };
};

/**
 * After commit, what a message called for (`Triggered`) besides its notices, which are published with it: each run
 * announced (`DbAgentPort.announce`), each call its caller's limit refused logged, and the senders and owners a limit's refusal
 * tells (`tell`: `DbAgentPort.actOnTold`). The owners' notices of the 留言 kept (`waiting`) go to `pushAfterCommit` — the external seam's
 * (`ExternalSeam.pushAfterCommit`, S4's), which whoever wires the seam passes here (none without it: nothing is ever kept then).
 */
export function actOnTriggered(
  triggered: Triggered,
  to: {
    announce(run: Announced): void;
    log: Pick<FastifyBaseLogger, "info">;
    interrupt(runIds: readonly string[]): void;
    tell(told: Told): void;
    pushAfterCommit?: ExternalSeam["pushAfterCommit"];
  },
): void {
  for (const run of triggered.runs) to.announce(run);
  if (triggered.stopped.length > 0) to.interrupt(triggered.stopped);
  // External Agents, E1 (wiring EI-11): every run stopped here was stopped by its owner's words (`interjection`); an external one's product
  // is told so on its socket (`run.cancel {interjection}`) — the hub tells nothing of an in-site run, and nothing at all while none is wired.
  const hub = triggered.stopped.length > 0 ? hubControl() : null;
  for (const id of hub === null ? [] : triggered.stopped) hub!.cancel(id, "interjection");
  logCallerLimited(to.log, triggered.callerLimited);
  if (triggered.refused.length > 0 || triggered.reached.length > 0) to.tell({ notices: [], refused: triggered.refused, reached: triggered.reached });
  if (triggered.waiting !== undefined && triggered.waiting.length > 0) {
    if (to.pushAfterCommit === undefined) throw new Error("runs: a 留言 kept with nothing to push its notice");
    void to.pushAfterCommit(triggered.waiting);
  }
}

/**
 * A call on an Agent, who made it (`callerOf`) and whose questions it carries (`Askers`): what `reachAgents` acts on. `standing`: the
 * Agent's, when it is an external one (external/authority.ts); absent or null, an in-site Agent.
 */
interface Call {
  agent: RunAgent;
  by: Caller;
  askers: Askers;
  standing?: ExternalStanding | null;
  typed?: boolean;
  /** An external Agent's call as THE evaluator decided it where it was found (`decideCall`, once: a relay's in `triggerFromAgent`). */
  decided?: Ask | "waiting" | "none";
}

/** Whether an Agent row carries an external standing (`WithStanding`, S1's `lockAgent`): pure; false for every row without the seam. */
const isExternal = (agent: { id: string } & WithStanding): boolean => agent.external !== undefined && agent.external !== null;

/** The external seam a path with an external Agent needs (`RunLimits.external`): there is none only where no Agent is external. */
function seamOf(config: WithExternal): ExternalSeam {
  if (config.external === undefined) throw new Error("runs: an external Agent without the external seam");
  return config.external;
}

/**
 * A call no act covers on an external Agent (external Agents design §2.3: a subscription, or a form that answers only its owner) kept as a
 * 留言 (`ExternalSeam.leaveWaiting`, S4) — its owner's notice, stored by S4, into `told.waiting` to push after commit; over S4's bound (200
 * open items, §2.6) refused `too_often`, the person the call is for told on their message as for a call over `DEFERRED_PER_PAIR`
 * (`recordRefusal`, into `told`).
 */
async function leaveWaiting(t: Tx, config: WithExternal, call: WaitingCall, told: Pick<Told, "refused" | "waiting">): Promise<void> {
  const kept = await seamOf(config).leaveWaiting(t, call);
  if (kept.outcome === "kept") {
    if (kept.notices.length > 0) (told.waiting ??= []).push(...kept.notices);
    return;
  }
  told.refused.push(...(await recordRefusal(t, call.conversationId, call.seqs, call.agent.id, "too_often", call.caller.id)));
}

/**
 * Whether a call `by` (a 留言 to be) is over its caller's minute (external Agents design §2.6: "after access and the caller's minute"):
 * the identified caller's — the person behind a relay, the owner for the owner's own Agent's relay — whatever its lane; a call with no
 * caller has none to meet.
 */
async function waitingOverMinute(t: Tx, config: RunLimits, by: Caller): Promise<boolean> {
  return by.id !== null && (await calledLastMinute(t, by.id, config.external)) >= config.agentCallerRunsPerMinute;
}

/**
 * The fold of a call at `seq` into the pair's active run — the in-site rule alone decides (queued and never claimed, nothing waiting, the
 * same identity: parity), and for an external Agent one rule more: a run once offered (`offered_at`) takes nothing. The call's row
 * (`ask`) then joins the run's (`writeAsks`): whether it may run is THE evaluator's at the offer, never decided here. False when it may
 * not fold: the call then waits. For an in-site Agent (`ask` null) the statements of before (`foldInto` alone).
 */
async function foldCall(t: Tx, pair: Pair, ask: Ask | null, by: Caller, seq: number, triggeredBy: TriggeredBy, askers: Askers): Promise<boolean> {
  if (!pair.active?.foldable || pair.waiting !== 0 || !sameIdentity(pair.active.caller, by)) return false;
  if (ask !== null) {
    const open = await t.query("select 1 from agent_runs where id = $1 and offered_at is null", [pair.active.id]);
    if (open.rowCount === 0) return false;
  }
  if (!(await foldInto(t, pair.active.id, seq, triggeredBy, askers))) return false;
  if (ask !== null) await writeAsks(t, pair.active.id, [ask], "fold");
  return true;
}

/**
 * `queueRun`, and for an external Agent its rows (`asks`, one per call at `calls`) written on the row it made (`writeAsks`). Null `asks`:
 * an in-site Agent, `queueRun` alone.
 */
async function queueRunWith(
  t: Tx,
  asks: readonly Ask[] | null,
  agent: RunAgent,
  conversationId: string,
  coversSeq: number,
  triggeredBy: TriggeredBy,
  caller: Caller,
  askers: Askers,
  calls: readonly number[] = [coversSeq],
): Promise<Announced> {
  const queued = await queueRun(t, agent, conversationId, coversSeq, triggeredBy, caller, askers, calls);
  if (asks !== null) await writeAsks(t, queued.run.id, asks, "new");
  return queued;
}

/**
 * In a group, under its row lock: the message at `seq` reaches the Agent of each of `calls` (in id order; whether each may be called
 * is decided already, but for the owner's one number where it looks reached: the `doubtful` calls), called for by its `by` — the
 * call's identity, decided now and never again (`Caller`). ONE rule for every call, whatever stands on the Agent's pair there
 * (`pairOf`, its active run locked; the limits redesign, Part 2):
 * - The limits on someone else's call (any lane but `own`), met as it is accepted (`accepted_at`), whatever happens to it next
 *   (C-a): the owner's one number for a doubtful call (`refusedByOthersLimit`, under the accounts' locks); the caller's calls a
 *   minute (`calledLastMinute`; a call with no caller has none to meet: over it the call is returned in `callerLimited`, to log);
 *   the owner's others' replies a minute (`overLaneLimit`). Over a minute: nothing is queued, folded or left waiting, nothing is
 *   recorded for the owner or the other members: the person the call is for alone is told (`recordRefusal`, `too_often`: the
 *   sender of a person's message; for an Agent's relay, the person behind it, C-d).
 * - Nothing active there and nothing waiting: a reply is queued for the call (`queueRun`) — but someone else's call on an Agent whose
 *   model is not there to call is recorded failed `model_gone` at once (not held to the owner's minute: it would spend nothing of
 *   theirs), and the owner's own call over the owner's own minute is recorded on the reusable `rate_limited` run
 *   (`rateLimitedInGroup`). The owner's own call is never held to the others' numbers.
 * - A queued reply never claimed of the SAME identity, and nothing waiting: the call is folded into it (`foldInto`: what one person
 *   asking twice comes to). It starts no reply and is not counted.
 * - Otherwise (a reply under way, or one of another identity, a retry, a tell, a greeting, a reply nobody asked for, or calls waiting
 *   already: nothing passes the head): the call waits (`deferCall`, over `DEFERRED_PER_PAIR` refused `too_often`), to be answered
 *   when the active run ends (`takeDeferred`).
 * - An external Agent's call (`standing`, external Agents design §2.3): first THE evaluator on the row it would write (`decideCall`). A
 *   call no act covers — on a subscription anyone's but the owner's own message, any relay; in a form that answers only the owner,
 *   anyone's — is a 留言 (`leaveWaiting`), held to the identified caller's minute alone, whatever its lane (it spends nothing; access was
 *   decided as the call was found). Any other runs, folds or waits as above, its row written with the run (`queueRunWith`), the fold
 *   (`foldCall`) or the owner's `rate_limited` record.
 * Whose questions a call carries is recorded only where it is accepted (a run, a fold, a waiting call: C-c). The run rows first (the
 * pairs, in id order), then the `accounts` rows of every call's owner and caller, all in ascending id (`lockAccounts`: the lock
 * order's last step), before any is counted. Returns what to announce and what to log after commit (it appends no notice).
 */
async function reachAgents(
  t: Tx,
  conversationId: string,
  calls: readonly Call[],
  seq: number,
  triggeredBy: TriggeredBy,
  config: RunLimits,
  told: Told,
  doubtful: readonly Call[] = [],
): Promise<Pick<Triggered, "runs" | "callerLimited">> {
  const all = [...calls.map((call) => ({ call, doubtful: false })), ...doubtful.map((call) => ({ call, doubtful: true }))].sort((a, b) => (a.call.agent.id < b.call.agent.id ? -1 : 1));
  const pairs = await pairsOf(t, [...new Set(all.map(({ call }) => call.agent.id))], conversationId);
  await lockAccounts(
    t,
    all.flatMap(({ call }) => (call.by.lane !== "own" && call.by.id !== null ? [call.agent.ownerId, call.by.id] : [call.agent.ownerId])),
  );
  const out: Pick<Triggered, "runs" | "callerLimited"> = { runs: [], callerLimited: [] };
  for (const { call, doubtful: looked } of all) {
    const { agent, by, askers } = call;
    const pair = pairs.get(agent.id)!;
    // An external Agent (external Agents design §2.3): what the call comes to by its authority — a run's (the owner's message, a key's or
    // a hosted assistant's standing), or a 留言, which spends nothing and so meets only the caller's minute, then is kept (S4).
    const standing = call.standing ?? null;
    const decided = standing === null ? null : (call.decided ?? decideCall(standing, agent.ownerId, { by, triggeredBy, typed: call.typed }, seq));
    if (decided === "none") continue;
    if (decided === "waiting") {
      // Access was decided as the call was found (the trigger's query, `groupMentions`); then the identified caller's minute, whatever
      // its lane — the owner's own for their own Agent's relay (§2.6).
      if (await waitingOverMinute(t, config, by)) {
        out.callerLimited.push({ callerId: by.id!, agentId: agent.id, conversationId });
        told.refused.push(...(await recordRefusal(t, conversationId, [seq], agent.id, "too_often", by.id)));
        continue;
      }
      await leaveWaiting(t, config, { agent, conversationId, seqs: [seq], caller: by, triggeredBy, askers, errand: null, converted: false }, told);
      continue;
    }
    const ask = decided;
    if (looked && (await refusedByOthersLimit(t, conversationId, [seq], agent, by.lane, told, config, by.id))) continue;
    const idle = pair.active === null && pair.waiting === 0;
    if (by.lane !== "own") {
      // The 留言 a caller made count in their minute only on an external Agent's call: an in-site Agent's call reads what it always read.
      if (by.id !== null && (await calledLastMinute(t, by.id, standing === null ? undefined : config.external)) >= config.agentCallerRunsPerMinute) {
        out.callerLimited.push({ callerId: by.id, agentId: agent.id, conversationId });
        told.refused.push(...(await recordRefusal(t, conversationId, [seq], agent.id, "too_often", by.id)));
        continue;
      }
      // Someone else's call on an Agent whose model is not there to call (models/resolve.ts `modelUsable`) queues no reply and is
      // not held to its owner's minute (it would spend nothing of theirs): recorded failed `model_gone` at once. (An external Agent has
      // no model: it was found able to reply — bound, `canReply` — as it was called.)
      if (idle && standing === null && !(await modelUsable(t, config, { ownerId: agent.ownerId, model: await modelOfAgent(t, agent.id) }))) {
        out.runs.push(await recordRateLimited(t, agent, conversationId, seq, triggeredBy, by, askers, "model_gone"));
        continue;
      }
      if (await overLaneLimit(t, agent.ownerId, by.lane, config)) {
        told.refused.push(...(await recordRefusal(t, conversationId, [seq], agent.id, "too_often", by.id)));
        continue;
      }
    }
    if (idle) {
      // The owner's own call over their own minute: their `rate_limited` run, as ever.
      const over = by.lane === "own" && (await overLaneLimit(t, agent.ownerId, "own", config));
      out.runs.push(
        over ? await rateLimitedInGroup(t, agent, conversationId, seq, triggeredBy, by, askers, ask) : await queueRunWith(t, ask && [ask], agent, conversationId, seq, triggeredBy, by, askers),
      );
      continue;
    }
    if (await foldCall(t, pair, ask, by, seq, triggeredBy, askers)) continue;
    await deferCall(t, agent, conversationId, seq, triggeredBy, by, askers, pair.waiting, told, ask);
  }
  return out;
}

/**
 * Whether a call in `lane` on an Agent of `ownerId` looks refused by the owner's one number now: read without the account's lock,
 * so it decides nothing (`refusedByOthersLimit` decides, under it) — it only says whether the lock is worth taking.
 */
const looksReached = async (t: Tx, ownerId: string, lane: Lane, config: RunLimits): Promise<boolean> =>
  lane === "others" && (await othersReached(t, config, ownerId, new Date()));

/**
 * Whether the calls of the messages at `seqs` on `agent` in `lane` are refused by its owner's one number for others' use: only a
 * call someone other than its owner made (`others`) ever is, once others' use of the owner's Agents today has reached the number
 * (metering/others.ts `othersReached`, the measure admission decides by), read under the owner's account lock (`lockAccount`,
 * taken here unless the caller took it already: what it reads is then what a raise of the number has committed). Refused, each message's sender is told on their own copy (`recordRefusal`, `others_limit`; for an
 * Agent's relay the person behind it, `behind`: C-d), and the owner once a site day (`reached`): both go into `told`, to act on after
 * commit. Nothing is told the conversation.
 */
async function refusedByOthersLimit(
  t: Tx,
  conversationId: string,
  seqs: readonly number[],
  agent: Pick<AgentRow, "id" | "ownerId">,
  lane: Lane,
  told: Told,
  config: RunLimits,
  behind: string | null = null,
): Promise<boolean> {
  if (!(await looksReached(t, agent.ownerId, lane, config))) return false;
  // Decided under the owner's account lock (taken already where the caller's lock order needs it earlier: a no-op then).
  await lockAccount(t, agent.ownerId);
  const now = new Date();
  if (!(await othersReached(t, config, agent.ownerId, now))) return false;
  told.refused.push(...(await recordRefusal(t, conversationId, seqs, agent.id, "others_limit", behind)));
  // The owner is told only of a refused call, of the number that refused it, on the day it refused it.
  if (seqs.length > 0) told.reached.push({ ownerId: agent.ownerId, agentId: agent.id, pointsMicro: await othersLimitOf(t, config, agent.ownerId, now), at: now });
  return true;
}

/**
 * At admission (`DbAgentPort.begin`, in the transaction that admits the call, under the run's conversation row, its
 * Agent's and its own): whether `agent`'s run in `lane` is refused after all, by what its lane is held to that may have
 * changed while it waited queued: a reply nobody asked for (`proactive`) finds its owner has turned proactive replies off
 * since. Nobody is told — a notice about a reply nobody asked for would be noise. The owner's one number for others' use is
 * decided at admission itself, under the account lock (metering/others.ts `othersAdmissible`), not here. Null when it is not
 * refused; else what the refusal told: nothing.
 */
export function refusedAtAdmission(agent: Pick<AgentRow, "proactive">, lane: Lane): Told | null {
  return lane === "proactive" && !agent.proactive ? noneTold() : null;
}

/**
 * Between two rounds of a reply that offers tools (`DbAgentPort.extend`, under the run's conversation row, its Agent's
 * and its own), and at a web search's pre-hold: whether what the reply has cost so far (`extra`, not settled yet) reaches
 * the Agent's chain budget — a reply in a group that covers messages after the group's latest from a person (one in an
 * Agents' chain, counted toward the chain budget: `chargedSince`) — then no further round may call tools. The owner's one
 * number for others' use is not here: it is decided at admission (metering/others.ts `othersAdmission`), and for a reply others
 * caused, by the same measure with the reply's own spend in it, between two of its rounds (`DbAgentPort.extend`) and at each of its
 * web searches (tools/web/hold.ts) — metering/others.ts `othersRoomFor`. Only where `placeOf` is a group; an Agent has one active run in a conversation (agent_runs_one_active_per_agent_conversation), so the chain
 * budget needs no count of other replies.
 */
export async function budgetReachedWith(
  t: Tx,
  run: { conversationId: string; lane: Lane; coversSeq: number },
  agent: Pick<AgentRow, "id" | "conversationId" | "chainBudgetMicro">,
  extra: bigint,
): Promise<boolean> {
  if (run.conversationId === agent.conversationId) return false;
  if ((await placeOf(t, run.conversationId, agent)) !== "group") return false;
  const human = await latestHumanSeq(t, run.conversationId);
  return run.coversSeq > human && (await chargedSince(t, agent.id, run.conversationId, human)) + extra >= agent.chainBudgetMicro;
}

/**
 * A person's message in a group (plan rulings 6–8; Task M): no stored mention (`mentionedIds`; a file's caption is its
 * text, read at send) → nothing, not even a query. Otherwise one query finds, among those it means, the group's current
 * Agent members. A private access refusal is shown only as unavailable. Each accessible Agent, in id order, is
 * locked (`lockAgent` on the group, whose row the send already holds) and called unless it is
 * deleted, paused or has no model, or only its owner may call it (`groupMentions` `owner`) and this is someone else's
 * message. `replyMode` plays no part in a group. Someone else's message is then held to the owner's one number for others'
 * use (`refusedByOthersLimit`, decided in `reachAgents` under the accounts' locks for each call whose number looks reached):
 * once it is reached the Agent is not called — not even folded into a reply of its, nor left waiting —
 * the sender is told on their message and the owner once a day (into what is returned, to act on after commit). Its owner's message
 * never is. Then `reachAgents`, each called for by the sender (`callerOf`).
 */
async function triggerInGroup(t: Tx, conversationId: string, message: StoredMessage, config: RunLimits): Promise<Triggered> {
  const called = message.choiceAgent ? [message.choiceAgent] : mentionedIds(message);
  return callInGroup(t, conversationId, message, called, config);
}

/** A person's calls, whether named in the send or recognised afterwards. The caller holds the group lock.
 * The targets are separate from the stored mentions so a continuation needs no fictional @ range. */
export async function callInGroup(
  t: Tx, conversationId: string, message: Pick<StoredMessage, "senderId" | "seq" | "kind"> & Partial<Pick<StoredMessage, "mentions">>, called: readonly string[], config: RunLimits,
): Promise<Triggered> {
  if (called.length === 0) return noneTriggered();
  const { rows } = await t.query<{ id: string; refused: boolean }>(
    `select p.id, ${refusedInGroup("$3::uuid", "p.id")} as refused from memberships m
       join principals p on p.id = m.principal_id
       join agents a on a.principal_id = p.id
      where m.conversation_id = $1 and m.left_seq is null and p.kind = 'agent' and p.id = any($2::uuid[])
      order by p.id`,
    [conversationId, called, message.senderId],
  );
  const told = noneTold();
  const calls: Call[] = [];
  // The calls whose owner's number looks reached: decided in `reachAgents`, under the accounts' locks.
  const doubtful: Call[] = [];
  // An inferred continuation has no mention. Never announce a reply the sender did not request.
  const refuse = async (id: string, reason: RefusalReason) => {
    if (message.mentions?.some((m) => m.id === id)) told.refused.push(...await recordRefusal(t, conversationId, [message.seq], id, reason));
  };
  for (const { id, refused } of rows) {
    if (refused !== false) {
      await refuse(id, "unavailable");
      continue;
    }
    const agent = await lockAgent(t, id, conversationId, config.external?.standingSql);
    // An external Agent (only with the external seam): its standing comes with the row just locked (`standingOf`: no statement), and it
    // is able to reply while bound (`canReply`), not by a model.
    const standing = standingOf(agent, config.external);
    const reason = agent.deleted ? "unavailable" : agent.groupMentions === "owner" && message.senderId !== agent.ownerId ? "owner_only"
      : agent.paused ? "paused" : !canReply(agent) ? "unavailable" : null;
    if (reason) {
      await refuse(id, reason);
      continue;
    }
    const by = callerOf(agent.ownerId, message.senderId);
    // The sender asks (Task 10b): what the reply is shown starts no earlier than their joining.
    ((await looksReached(t, agent.ownerId, by.lane, config)) ? doubtful : calls).push({ agent, by, askers: [message.senderId], standing, typed: message.kind === "text" || message.kind === "file" });
  }
  const reached = await reachAgents(t, conversationId, calls, message.seq, "human", config, told, doubtful);
  return { ...reached, stopped: [], ...told };
}

/** The seq of the group's latest message from a person (a notice is nobody's message), 0 when there is none. */
async function latestHumanSeq(t: Tx, conversationId: string): Promise<number> {
  const { rows } = await t.query<{ seq: string }>(
    `select m.seq::text as seq from messages m join principals p on p.id = m.sender_id
      where m.conversation_id = $1 and m.kind <> 'system' and p.kind = 'human'
      order by m.seq desc limit 1`,
    [conversationId],
  );
  return rows[0] ? Number(rows[0].seq) : 0;
}

/** Whether Agents are halted in the group (ruling 11): its latest message from a person is at or before the halt. */
async function isHalted(t: Tx, conversationId: string, latestHuman: number): Promise<boolean> {
  const { rows } = await t.query<{ halted: string | null }>("select agents_halted_seq::text as halted from conversations where id = $1", [conversationId]);
  const halted = rows[0]?.halted ?? null;
  return halted !== null && latestHuman <= Number(halted);
}

/**
 * Whether a notice of `event` (about Agent `agentId`, when given) was appended to the conversation after `after`: a seq
 * (after that message: a person's latest, for the chain's notices) or a time (since then: `agent_quieted` once an hour,
 * proactive/decide.ts). What keeps each notice to once a period.
 * Those counted by time are appended by their Agent (`actorId` = `agentId`: the message's sender), so they are also
 * looked for by sender, which the sender's index finds without reading the group's history.
 */
export async function toldSince(q: Queryable, conversationId: string, after: number | Date, event: SystemEvent["event"], agentId: string | null = null): Promise<boolean> {
  const bySender = typeof after !== "number" && agentId !== null;
  const { rowCount } = await q.query(
    `select 1 from messages
      where conversation_id = $1 and ${typeof after === "number" ? "seq > $2" : "created_at >= $2"} and kind = 'system' and body ->> 'event' = $3
        and ($4::text is null or body ->> 'agentId' = $4)${bySender ? " and sender_id = $5" : ""}
      limit 1`,
    [conversationId, after, event, agentId, ...(bySender ? [agentId] : [])],
  );
  return rowCount !== 0;
}

/**
 * What Agent `agentId`'s owner was charged for its replies in the group covering messages after seq `since` — for an external Agent
 * (`external`), plus the nominal of its chains others' calls made on a key or a vendor (`externalChainNominal`, external Agents design
 * §2.7: they have no usage rows).
 */
async function chargedSince(t: Tx, agentId: string, conversationId: string, since: number, external = false): Promise<bigint> {
  const { rows } = await t.query<{ charged: string }>(
    `select coalesce(sum(u.free_micro + u.balance_micro), 0)::text as charged
       from agent_runs r join usage_records u on u.run_id = r.id
      where r.agent_id = $1 and r.conversation_id = $2 and r.purpose = 'reply' and r.covers_seq > $3`,
    [agentId, conversationId, since],
  );
  return BigInt(rows[0]!.charged) + (external ? await externalChainNominal(t, agentId, conversationId, since) : 0n);
}

/**
 * The chain budget (ruling 12) of Agent `agentId` in the group whose latest message from a person is at seq `human`:
 * null while what its owner was charged for its replies there covering messages after it is under `budgetMicro`; once
 * it has reached it, the `agent_budget_reached` notice about the Agent — appended now, unless one was since that
 * message: then null in its place. `external`: the Agent is an external one (`chargedSince` adds its chains' nominal).
 */
async function chainBudgetSpent(
  t: Tx,
  conversationId: string,
  agentId: string,
  budgetMicro: bigint,
  human: number,
  external = false,
): Promise<{ notice: StoredMessage | null } | null> {
  if ((await chargedSince(t, agentId, conversationId, human, external)) < budgetMicro) return null;
  if (await toldSince(t, conversationId, human, "agent_budget_reached", agentId)) return { notice: null };
  return { notice: await appendSystem(t, conversationId, { event: "agent_budget_reached", actorId: agentId, agentId }) };
}

/**
 * An Agent's own message in a group (plan rulings 10–12), in `postAsAgent`'s transaction, which holds the group's row
 * and the poster's `agents` row. Those its stored mentions mean (`mentionedIds`: read once at its post, Task M), less
 * itself (an Agent never calls itself); none → nothing.
 * One query finds, among them, the group's current Agent members that an Agent may call: not deleted, not
 * paused, with a model, `groupMentions` `members`, and of an owner with no block, in either direction, between them and
 * the poster's owner, nor between them and the person behind the message (`behindAgentMessage`; none when nobody is) —
 * neither of two people calls the other's Agents, through their own Agent or someone else's no more than themselves: a
 * member's call relayed through the owner's Agent to an Agent whose owner and the member have a block between them
 * reaches nothing, as the member's own mention would. Their `agents` rows are read, not locked — not even key-shared
 * by what this writes: a run refers to its Agent's principal, and so does a recorded refusal (migration 023) — since the
 * poster's is held already, and locking another's after it could take two Agents' rows out of id order — two Agents
 * calling each other from two groups at once would deadlock. What becomes of each call (`reachAgents`) needs no target's row: the
 * group's row, which this transaction holds, orders it with every other trigger, retry, run's end and halt in this group (the
 * one-active-run index backs that). A pause or delete that commits meanwhile takes the target's row, not the group's, and cannot see
 * the run this inserts or the call it leaves waiting (no predicate lock): a deleted Agent's run is ended by the worker without
 * a call (`begin`), and a paused one's by the resume, before the Agent answers again (`endWhatPauseMissed`; the worker's
 * `begin` too while it is still paused) — unless both the pause and the resume commit inside this transaction's few
 * queries: then the resume cannot see it either. With nobody to call, nothing more.
 * Then, in turn:
 * - halted (ruling 11): the group's latest message from a person is at or before `agents_halted_seq` → nothing;
 * - the chain limit (ruling 10): the group's last `agentChainLimit` messages that are not notices were all Agents' (this
 *   one among them) → nobody is called, and an `agent_chain_paused` notice is appended unless one was since a person
 *   last wrote;
 * - the chain budget (ruling 12), per Agent: what its owner was charged for its replies in this group covering
 *   messages after a person's latest has reached its `chainBudget` → it is not called, and an `agent_budget_reached`
 *   notice about it is appended unless one was since a person last wrote;
 * - the owner's one number for others' use, per Agent the call is not its owner's own on (see below): once it is reached
 *   (`refusedByOthersLimit`) → it is not called, and its owner is told once a day (returned, to act on after commit; an
 *   Agent's message has no sender to tell).
 * An Agent refused so, or for a block, is not called: no run of it answers the message and no call of it waits (nothing of the
 * refusal is written: it is never a call of anything — T2 fix 1, F14). Nor is one the query does not find (paused, deleted, without a
 * model, only its owner's to call, not a member).
 * The rest are reached as a person's message reaches them (`reachAgents`), as an Agent's (`triggered_by` `agent`),
 * called for by the person behind the message (`behindAgentMessage`, from `postedBy`, the caller and lane of the run that
 * posted it; null when no run did): the caller of that run when it is not its owner's own, else the poster's owner —
 * `callerOf`, the target's owner's own when they are that person. So a member's call relayed through the owner's Agent
 * stays the member's — held to the target's owner's one number, the member's caller limit and the others' lane — and a
 * call on someone else's Agent counts toward the caller limit of the person behind it, as their own call would; what a
 * reply nobody called for relays is others', with no caller (no caller limit; the budget and the others' lane hold).
 * Each call it makes carries `askers`, those of the run that posted the message (Task 10b: the person whose message
 * started the chain; null, not known, when no run posted it or that run's are not known) — every caller says whose; a
 * function (`postAsAgent`'s: runs.ts `askersHandedDown`, which writes nothing) is called only once the message may reach a
 * target, never for one that calls nobody, and what it returns is recorded only where a target accepts the call (C-c).
 */
export async function triggerFromAgent(
  t: Tx,
  conversationId: string,
  message: StoredMessage,
  poster: AgentRow,
  postedBy: Caller | null,
  config: RunLimits & Pick<Config, "agentChainLimit">,
  askers: Askers | (() => Promise<Askers>),
): Promise<Triggered> {
  const called = mentionedIds(message).filter((id) => id !== poster.id);
  if (called.length === 0) return noneTriggered();
  const behind = behindAgentMessage(poster.ownerId, postedBy);
  // The access decision (`refusedInGroup`) refuses the target for the poster Agent (a block, a bar, an ended row between its owner
  // and the target's owner, or against the target) or for the person behind the message (none to match when nobody is: `$4` null).
  // The in-site targets: the statement as it always was (fix round 4, item C: its TEXT unchanged, seam or not — an in-site Agent pays
  // nothing for the external status). An external Agent has no model of its own (S1), so this never finds one.
  const seam = config.external;
  const targetsSql = (external: boolean) => `select p.id, p.owner_id, a.chain_budget_micro::text as budget,
            (${refusedInGroup("$3::uuid", "p.id")} or ($4::uuid is not null and ${refusedInGroup("$4::uuid", "p.id")})) as blocked${external ? `, (${seam!.standingSql("p.id")}) as external` : ""}
       from memberships m
       join principals p on p.id = m.principal_id
       join agents a on a.principal_id = p.id
      where m.conversation_id = $1 and m.left_seq is null and p.kind = 'agent' and p.id = any($2::uuid[]) and p.id <> $3
        and a.deleted_at is null and not a.paused and a.model_source is ${external ? `null and (${seam!.standingSql("p.id")}) is not null` : "not null"} and a.group_mentions = 'members'
      order by p.id`;
  type Target = { id: string; owner_id: string; budget: string; blocked: boolean; external?: unknown };
  let rows = (await t.query<Target>(targetsSql(false), [conversationId, called, poster.id, behind])).rows;
  // With the external seam, and only for a called Agent that read did not find (no in-site Agent that is called): the external ones
  // among them, each with its standing (S1's expression) — called while bound (`canReply`).
  const unfound = seam ? called.filter((id) => !rows.some((r) => r.id === id)) : [];
  if (unfound.length > 0) {
    const ext = (await t.query<Target>(targetsSql(true), [conversationId, unfound, poster.id, behind])).rows;
    rows = [...rows, ...ext].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  const standings = new Map(rows.map((r) => [r.id, r.external === undefined ? null : parseStanding(r.external)]));
  // A target refused for a block is not called (nor below for the halt, the chain limit, a chain budget or the owner's one number); nor
  // an external one that cannot reply (`canReply`: bound). An in-site one was read with its model.
  const targets = rows.filter((r) => !r.blocked && canReply({ model: true, external: standings.get(r.id) }));
  if (targets.length === 0) return noneTriggered();

  const human = await latestHumanSeq(t, conversationId);
  if (await isHalted(t, conversationId, human)) return noneTriggered();
  const limit = config.agentChainLimit;
  // Every message after a person's latest that is not a notice is an Agent's; an acknowledgement is no Agent's turn.
  const inARow = await t.query<{ n: number }>(
    `select count(*)::int as n from (select 1 from messages m where m.conversation_id = $1 and m.seq > $2 and m.kind <> 'system' and ${notAcknowledgement("m")} limit $3) x`,
    [conversationId, human, limit],
  );
  if (inARow.rows[0]!.n >= limit) {
    if (await toldSince(t, conversationId, human, "agent_chain_paused")) return noneTriggered();
    return { ...noneTriggered(), notices: [await appendSystem(t, conversationId, { event: "agent_chain_paused", actorId: poster.id, limit })] };
  }

  const told = noneTold();
  const reached: Array<Omit<Call, "askers">> = [];
  // Those whose owner's number looks reached: decided in `reachAgents`, under the accounts' locks.
  const doubtful: Array<Omit<Call, "askers">> = [];
  for (const target of targets) {
    const standing = standings.get(target.id) ?? null;
    const agent = { id: target.id, ownerId: target.owner_id };
    const by = callerOf(agent.ownerId, behind);
    // An external Agent's relay is classified ONCE, here (THE evaluator, `decideCall`), and handed to `reachAgents` with the call. A relay
    // that will be a 留言 (§2.3) spends nothing: it is not held to the chain budget, only to its caller's minute; a relay that runs is.
    const decided = standing === null ? undefined : decideCall(standing, agent.ownerId, { by, triggeredBy: "agent" }, message.seq);
    const spent = decided === "waiting" ? null : await chainBudgetSpent(t, conversationId, target.id, BigInt(target.budget), human, standing !== null);
    if (spent?.notice) told.notices.push(spent.notice);
    if (spent) continue;
    ((await looksReached(t, agent.ownerId, by.lane, config)) ? doubtful : reached).push({ agent, by, standing, ...(decided === undefined ? {} : { decided }) });
  }
  // Whose questions the calls carry, read only now that the message may reach a run (fix round 3, M-10).
  const carried = reached.length + doubtful.length === 0 ? null : typeof askers === "function" ? await askers() : askers;
  const calls: Call[] = reached.map((c) => ({ ...c, askers: carried }));
  const out = await reachAgents(t, conversationId, calls, message.seq, "agent", config, told, doubtful.map((c) => ({ ...c, askers: carried })));
  return { ...out, stopped: [], ...told };
}

/** What a run's end calls for in its conversation, to act on after commit (`takeDeferred`). */
export interface Next extends Told {
  /** The reply queued for the next assignment of the calls that waited, to announce after the end of the run before it. */
  run: Announced | null;
}

/** The next `run` (null: none), and what deciding it `told` (nothing unless given). */
export function nextOf(run: Announced | null, told: Told = noneTold()): Next {
  return { run, ...told };
}

/** A call taken out of `deferred_calls` for an assignment (`takeHead`). */
interface Waited {
  seq: number;
  lane: "own" | "others";
  caller_id: string | null;
  triggered_by: TriggeredBy;
  asker_ids: string[] | null;
  /** Its caller is a person an operator disabled (停用账号): the assignment is not answered (`answerAssignment`; B34 review B2). */
  caller_disabled: boolean;
}

/**
 * The head of the calls waiting for `agentId` in `conversationId` — the oldest (by seq: the order they were accepted in, each under
 * the conversation's row) — and every call right after it of the same identity (lane and caller), up to the first of another:
 * ONE assignment, taken out of `deferred_calls` (deleted) and returned oldest first. Empty when nothing waits. Its calls are locked in
 * their key's order before any is deleted (`taken`), as every drop of several waiting calls takes them (`dropWaiting`; T2 fix 4, U3).
 */
async function takeHead(t: Tx, agentId: string, conversationId: string): Promise<Waited[]> {
  const { rows } = await t.query<Omit<Waited, "seq"> & { seq: string }>(
    `with head as (
       select lane, caller_id from deferred_calls where agent_id = $1 and conversation_id = $2 order by message_seq limit 1
     ), stop as (
       select min(d.message_seq) as seq from deferred_calls d cross join head h
        where d.agent_id = $1 and d.conversation_id = $2 and (d.lane is distinct from h.lane or d.caller_id is distinct from h.caller_id)
     ), taken as materialized (
       select d.agent_id, d.conversation_id, d.message_seq from deferred_calls d cross join head h cross join stop s
        where d.agent_id = $1 and d.conversation_id = $2 and d.lane = h.lane and d.caller_id is not distinct from h.caller_id
          and (s.seq is null or d.message_seq < s.seq)
        order by d.agent_id, d.conversation_id, d.message_seq for update of d
     )
     delete from deferred_calls x using taken k
      where x.agent_id = k.agent_id and x.conversation_id = k.conversation_id and x.message_seq = k.message_seq
     returning x.message_seq::text as seq, x.lane, x.caller_id, x.triggered_by, x.asker_ids, ${disabledSql("x.caller_id")} as caller_disabled`,
    [agentId, conversationId],
  );
  return rows.map((r) => ({ ...r, seq: Number(r.seq) })).sort((a, b) => a.seq - b.seq);
}

/**
 * THE consumption of the calls that wait (limits redesign, Part 2), in the transaction that ended the pair's active run — `finish`
 * and recovery (port-impl.ts `recordIn`, `recoverRun`: an answer, a failure that is not tried again, a stop, a run lost), the owner's
 * stop of a queued run (`stopRun`) and a halt (`haltAgents`) — or, for an ending made outside the conversation's lock order (an ending
 * of access, the operator's disable), the transaction right after it (`consumeIdle`). Under the conversation's row and the Agent's
 * (`lockAgent`), with nothing active on the pair: an automatic retry of the run that ended took the slot first (`scheduleAutoRetry`),
 * and then nothing is taken. The oldest call waiting and the calls right after it of its identity are ONE assignment (`takeHead`),
 * answered by ONE reply queued now in that identity — never another's, never the owner's for a member's call nor the other way — its
 * context, its tools' reach and what it hands down ending at the assignment's last call (`covers_seq`). Before it is queued each call
 * is held again to what may have changed while it waited, and a call refused so leaves the assignment and changes nothing else:
 * - in a group: the access decision (`refusedInGroup`: its sender, the person behind it), and the Agent's `groupMentions` (only its
 *   owner's own message calls one only its owner may call); then each relayed call (an Agent's message) on its own, whatever else the
 *   assignment holds: the halt (`callRefusedSql`: what an Agent asked before a halt is not answered after it) and the Agent's
 *   chain budget (`chainBudgetSpent`, settled by now: the notice into `told`) — a person's call beside it is answered all the same;
 *   in a social conversation the visitor's access (`reach`);
 * - someone else's (lane `others`): the owner's one number for others' use (`refusedByOthersLimit`: the people the calls are for told,
 *   the owner once a day). The minutes are not met again: they were met as each call was accepted (`accepted_at`).
 * An assignment with no call left is dropped and the next is taken. The owner's replies a minute play no part here (a reply waits;
 * it is not refused later for a minute that was free when it was asked). Whose questions it answers: each call's (a person's message,
 * its sender; a relay, the askers it carried) and everyone who wrote after `after` (what the run that just ended covered) up to its
 * last call (`heardIn`), or not known (null) when one of those is not. An Agent that cannot answer (paused, deleted, no model) answers
 * none of them: they are dropped. Returns the reply queued, to announce after the run that ended, and what deciding it told. An external
 * Agent (with the external seam) answers while it is bound (`canReply`), and each assignment meets its authority as it is now
 * (`answerAssignment`): what no act covers any more is kept as one 留言, the rest is answered by a run recording its authority.
 */
export async function takeDeferred(t: Tx, agent: AgentRow, conversationId: string, after: number, config: RunLimits): Promise<Next> {
  const active = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [agent.id, conversationId]);
  if (active.rowCount !== 0) return nextOf(null);
  // An external Agent (with the external seam; its standing on its row, `standingOf`): able to answer while bound (`canReply`); each
  // assignment's authority decided as it is taken.
  const standing = standingOf(agent, config.external);
  if (agent.paused || agent.deleted || !canReply(agent)) {
    await dropDeferred(t, { conversationId, agentIds: [agent.id] });
    return nextOf(null);
  }
  const place: Place = conversationId === agent.conversationId ? "own" : await placeOf(t, conversationId, agent);
  // An Agent that is no longer there answers nothing there.
  if (place !== "own" && !(await currentMembership(t, conversationId, agent.id))) {
    await dropDeferred(t, { conversationId, agentIds: [agent.id] });
    return nextOf(null);
  }
  const told = noneTold();
  // An external Agent's: the kinds its waiting calls were accepted under, read before `takeHead` deletes them with their calls.
  const kinds = standing === null ? null : await deferredAsksOf(t, agent.id, conversationId, config.chatChoices === "on");
  for (;;) {
    const taken = await takeHead(t, agent.id, conversationId);
    if (taken.length === 0) return nextOf(null, told);
    const run = await answerAssignment(t, agent, conversationId, place, taken, after, config, told, standing === null ? null : { standing, kinds: kinds! });
    if (run !== null) return nextOf(run, told);
  }
}

/** An external Agent's standing now, and the kinds its waiting calls were accepted under (`external_deferred_asks`). */
interface WaitedStanding {
  standing: ExternalStanding;
  kinds: ReadonlyMap<number, DeferredAsk>;
}

/** One assignment of `takeDeferred`: the reply queued for it, or null when no call of it is left to answer. */
async function answerAssignment(
  t: Tx,
  agent: AgentRow,
  conversationId: string,
  place: Place,
  taken: readonly Waited[],
  after: number,
  config: RunLimits,
  told: Told,
  standing: WaitedStanding | null = null,
): Promise<Announced | null> {
  const identity: Caller = { id: taken[0]!.caller_id, lane: taken[0]!.lane };
  // A call BY a person an operator disabled since (停用账号; B34 review B2): nobody answers it — the assignment is dropped (one identity: the
  // calls of everyone else in the conversation are other assignments, answered as usual).
  if (taken[0]!.caller_disabled) return null;
  // In its own conversation every call is its owner's, and nobody else can be refused there: an external Agent's reply is the owner's act
  // (each call by the kind it was accepted under; one with none is a 留言).
  // An external Agent's history (`covers_seq`) is never derived from its pins (fix round 4, item B): a call that became a 留言 here is
  // no longer asked, but the Agent still reads through it — the last call of the assignment still visible. (In-site: the same number.)
  if (place === "own") {
    const asks = standing === null ? null : (await decideWaited(t, config, agent, conversationId, standing, identity, taken, told)).asks;
    const seqs = asks === null ? taken.map((c) => c.seq) : asks.map((a) => a.seq);
    if (seqs.length === 0) return null;
    return queueRunWith(t, asks, agent, conversationId, taken.at(-1)!.seq, "human", identity, [agent.ownerId], seqs);
  }
  if (place === "social") {
    // A social conversation's one visitor (`triggerInSocial`): still one who may reach the Agent.
    if (identity.lane !== "others" || identity.id === null || identity.id === agent.ownerId) return null;
    if ((await reach(t, identity.id, agent.id, "social", config)) !== "ok") return null;
    // An external Agent's calls by THE evaluator now (§2.3): what no longer runs is a 留言 (`decideWaited`).
    const decided = standing === null ? null : await decideWaited(t, config, agent, conversationId, standing, identity, taken, told);
    const seqs = decided === null ? taken.map((c) => c.seq) : decided.asks.map((a) => a.seq);
    if (seqs.length === 0) return null;
    if (await refusedByOthersLimit(t, conversationId, seqs, agent, identity.lane, told, config, identity.id)) return null;
    return queueRunWith(t, decided?.asks ?? null, agent, conversationId, taken.at(-1)!.seq, "human", identity, [identity.id], seqs);
  }
  // In a group: each call held to THE rule of whether a call stands (`callRefusedSql`: the access decision for its sender and the person
  // behind it, the call's caller; a limit's refusal; a halt since an Agent's call) — the one a run's start and its post ask too.
  const { rows } = await t.query<{ seq: string; kind: "human" | "agent"; sender_id: string; refused: boolean }>(
    `select m.seq::text as seq, p.kind, m.sender_id, ${callRefusedSql("m", "p", "$3::uuid", "$4::uuid")} as refused
       from messages m join principals p on p.id = m.sender_id
      where m.conversation_id = $1 and m.seq = any($2::bigint[])
      order by m.seq`,
    [conversationId, taken.map((c) => c.seq), agent.id, identity.id],
  );
  const kept = new Set(
    rows.filter((r) => !r.refused && (agent.groupMentions === "members" || (r.kind === "human" && r.sender_id === agent.ownerId))).map((r) => Number(r.seq)),
  );
  // The relayed calls left (Agents' messages), each on its own whatever else the assignment holds: none once the Agent's chain budget
  // is spent (the reply that just ended is settled by now: it may have spent it) — a person's call in the same assignment is answered
  // all the same. (Each was held to the budget as it arrived too: `triggerFromAgent`.)
  let calls = taken.filter((c) => kept.has(c.seq));
  // An external Agent (§2.3), after access and before the chain budget (a 留言 spends nothing): each call by THE evaluator now — its row,
  // or, what no longer runs (another person's, any relay, on a subscription or a form that answers only the owner), one 留言 of their
  // identity (`decideWaited`).
  let asks: Ask[] | null = null;
  // The last call that became a 留言 here (external only): still visible, so the history reaches it though no pin does (item B).
  let waited = 0;
  if (standing !== null) {
    asks = (await decideWaited(t, config, agent, conversationId, standing, identity, calls, told)).asks;
    waited = Math.max(0, ...calls.filter((c) => !asks!.some((a) => a.seq === c.seq)).map((c) => c.seq));
    calls = calls.filter((c) => asks!.some((a) => a.seq === c.seq));
  }
  if (calls.some((c) => c.triggered_by === "agent")) {
    const spent = await chainBudgetSpent(t, conversationId, agent.id, agent.chainBudgetMicro, await latestHumanSeq(t, conversationId), standing !== null);
    if (spent?.notice) told.notices.push(spent.notice);
    if (spent) {
      calls = calls.filter((c) => c.triggered_by !== "agent");
      asks = asks?.filter((a) => calls.some((c) => c.seq === a.seq)) ?? null;
    }
  }

  if (calls.length === 0) return null;
  const last = calls.at(-1)!.seq;
  const asked = calls.some((c) => c.triggered_by === "human");
  const seqs = calls.map((c) => c.seq);

  if (await refusedByOthersLimit(t, conversationId, seqs, agent, identity.lane, told, config, identity.id)) return null;
  const heard = (await t.query<{ ids: string[] | null }>(`select ${heardIn("$1::uuid", "$2::bigint", "$3::bigint")} as ids`, [conversationId, after, last])).rows[0]!.ids;
  const askers: Askers = calls.some((c) => c.asker_ids === null) || heard === null ? null : [...new Set([...calls.flatMap((c) => c.asker_ids!), ...heard])];
  return queueRunWith(t, asks, agent, conversationId, Math.max(last, waited), asked ? "human" : "agent", identity, askers, seqs);
}

/**
 * Calls of `identity` that waited (`deferred_calls`) on an external Agent, taken now: each decided by THE evaluator with the standing
 * now on the row of the KIND it was accepted under (`decideWaitedCall`, `external_deferred_asks`: never reconstructed now) — its row
 * (`asks`), or, for the calls no act or standing covers any more, ONE 留言 of their identity, `converted`: each was counted in its
 * caller's minute when it was accepted, and the conversion counts nothing (§2.6).
 */
async function decideWaited(
  t: Tx,
  config: WithExternal,
  agent: RunAgent,
  conversationId: string,
  { standing, kinds }: WaitedStanding,
  identity: Caller,
  calls: readonly Waited[],
  told: Told,
): Promise<{ asks: Ask[] }> {
  const asks: Ask[] = [];
  const waits: Waited[] = [];
  for (const c of calls) {
    const d = decideWaitedCall(standing, agent.ownerId, kinds.get(c.seq), { by: identity, triggeredBy: c.triggered_by }, c.seq);
    if (d === "none") continue;
    if (d === "waiting") waits.push(c);
    else asks.push(d);
  }
  if (waits.length > 0) {
    const askers: Askers = waits.some((c) => c.asker_ids === null) ? null : [...new Set(waits.flatMap((c) => c.asker_ids!))];
    const triggeredBy: TriggeredBy = waits.some((c) => c.triggered_by === "human") ? "human" : "agent";
    await leaveWaiting(t, config, { agent, conversationId, seqs: waits.map((c) => c.seq), caller: identity, triggeredBy, askers, errand: null, converted: true }, told);
  }
  return { asks };
}

/**
 * The calls waiting for `agentId` in `conversationId` with nothing active there — left so by an ending made outside the conversation's
 * lock order (social/agent-contacts.ts: an ending of access in a group, the operator's disable; announced after it commits,
 * group-leave.ts `announceEnded`), or by a process that died between such an ending and this — taken now, in a transaction of their
 * own under the conversation's row and the Agent's (`lockAgent`, the lock order), by THE consumption (`takeDeferred`), as if the run
 * that ended had ended here. Its `after` is what the pair's latest reply covered. Null when the Agent is gone.
 */
export async function consumeIdle(t: Tx, agentId: string, conversationId: string, config: RunLimits): Promise<Next | null> {
  let agent: AgentRow;
  try {
    agent = await lockAgent(t, agentId, conversationId, config.external?.standingSql);
  } catch (err) {
    if (err instanceof AppError && err.status === 404) return null;
    throw err;
  }
  const latest = await t.query<{ covers: string | null }>(
    "select covers_seq::text as covers from agent_runs where agent_id = $1 and conversation_id = $2 and purpose = 'reply' order by created_at desc, id desc limit 1",
    [agentId, conversationId],
  );
  return takeDeferred(t, agent, conversationId, Number(latest.rows[0]?.covers ?? 0), config);
}

/** The pairs that have calls waiting and nothing active (`consumeIdle`'s): what start-up recovery and the stale-run sweep take. */
export async function idlePairs(q: Queryable): Promise<Array<{ agentId: string; conversationId: string }>> {
  const { rows } = await q.query<{ agent_id: string; conversation_id: string }>(
    `select distinct d.agent_id, d.conversation_id from deferred_calls d
      where not exists (select 1 from agent_runs r where r.agent_id = d.agent_id and r.conversation_id = d.conversation_id and r.status in ('queued', 'running'))
      order by d.agent_id, d.conversation_id`,
  );
  return rows.map((r) => ({ agentId: r.agent_id, conversationId: r.conversation_id }));
}

/** What a halt did, to act on after it commits. */
export interface Halted {
  /** The `agents_halted` notice, or null when the group was halted already. */
  notice: StoredMessage | null;
  /** Queued runs it cancelled, each to announce to its owner — and the replies queued for the calls that waited behind them. */
  cancelled: Announced[];
  /** What deciding those replies appended and whom it tells (`takeDeferred`'s notices, senders and owners), to act on after commit. */
  next: Told;
  /** Running runs it interrupted, whose calls this process abandons (`DbAgentPort.interruptRuns`). */
  running: string[];
}

/**
 * `POST /api/conversations/:id/agents/halt` (ruling 11), by `actorId`: unless the conversation is a group, 404 before
 * any lock; then under the group's row (`lockForWrite`: 404 unless a current member of an open conversation)
 * `agents_halted_seq` becomes the group's current seq, so Agents' messages call nobody until a person writes again (and,
 * batch 2D, no Agent replies unasked to a message before it). The runs Agents' messages called for end, and so do the
 * replies nobody called for (lane `proactive`): a queued one is `cancelled`, `halted` (it never reached a model); a running one
 * is marked `interrupted` `halted` — never posted, it ends `cancelled` with that reason and is settled as any. What waited behind
 * a queued one is taken now, by THE consumption (`takeDeferred`: what a person asked is answered; what only Agents asked before
 * the halt is not); behind a running one, when it ends. Runs a person called for are left alone, and so are the calls that wait
 * behind them (held to the halt when they are taken). The `agents_halted` notice is appended unless the group was halted already
 * (no person has written since the last halt): then nothing changes. Lock order: the group's row, the `agents` rows of the queued
 * runs with calls waiting behind them (in id order), then run rows, then the `accounts` rows of their owners, in id order, before
 * any is taken.
 *
 * In a group of Agents (its switches on), by anybody who is there, for whoever is there may write: what a person's 「别说了」 comes to
 * (friends/groups.ts `hushGroup`), at once. There no run of an Agent's is a person's to keep: whichever is queued or running ends, and
 * no call waits behind one. The same notice, once, by the same mark on the conversation (which also keeps the opening of a later
 * invitation back: proactive/occasion.ts). Lock order: the conversation, the group's own row, the run rows.
 */
export async function haltAgents(t: Tx, conversationId: string, actorId: string, config: RunLimits): Promise<Halted> {
  const type = (await peekConversation(t, conversationId))?.type;
  const friends = type === "agent_social" && groupsOn(config) && (await isAgentGroup(t, conversationId)) ? config.friends : undefined;
  if (type !== "group" && !friends) throw notFound();
  const lock = await lockForWrite(t, conversationId, actorId);
  const already = await isHalted(t, conversationId, await latestHumanSeq(t, conversationId));
  await t.query("update conversations set agents_halted_seq = greatest(coalesce(agents_halted_seq, 0), $2) where id = $1", [conversationId, lock.conversation.seq]);
  const appendNotice = async () => (already ? null : appendSystem(t, conversationId, { event: "agents_halted", actorId }));
  if (friends) {
    await hushGroup(t, { friends }, conversationId, lock.conversation.seq);
    const ended = await stopRunsIn(t, conversationId, await currentMemberIds(t, conversationId), "halted");
    return { notice: await appendNotice(), cancelled: ended.cancelled, next: noneTold(), running: ended.running };
  }
  // The Agents of the queued runs it ends that have calls waiting behind them, before any run row (nothing changes that while the
  // group's row is held).
  const waiting = await t.query<{ agent_id: string }>(
    `select distinct r.agent_id from agent_runs r
      where r.conversation_id = $1 and r.status = 'queued' and (r.triggered_by = 'agent' or r.lane = 'proactive')
        and exists (select 1 from deferred_calls d where d.agent_id = r.agent_id and d.conversation_id = r.conversation_id)
      order by r.agent_id`,
    [conversationId],
  );
  const agents = new Map<string, AgentRow>();
  for (const { agent_id } of waiting.rows) agents.set(agent_id, await lockAgent(t, agent_id, conversationId, config.external?.standingSql));
  const ids = await lockActiveRuns(t, "r.conversation_id = $1 and (r.triggered_by = 'agent' or r.lane = 'proactive')", [conversationId]);
  const queued = await t.query<RunRow & { owner_id: string; agent_id: string; covers: string | null }>(
    `update agent_runs as r set status = 'cancelled', error = 'halted', finished_at = now()
      where r.id = any($1::uuid[]) and r.status = 'queued'
      returning ${RUN_COLUMNS}, r.owner_id, r.agent_id, r.covers_seq::text as covers`,
    [ids],
  );
  const running = await t.query<{ id: string }>(
    "update agent_runs set interrupted = 'halted' where id = any($1::uuid[]) and status = 'running' and interrupted is null returning id",
    [ids],
  );
  const notice = await appendNotice();
  // Then what waited, after the notice (what an Agent asked before it is not answered after it). Their owners' accounts first, all
  // of them in ascending id (`lockAccounts`), whatever order the runs came back in.
  const cancelled: Announced[] = [];
  const next = noneTold();
  await lockAccounts(t, queued.rows.filter((r) => agents.has(r.agent_id)).map((r) => r.owner_id));
  for (const r of queued.rows) {
    cancelled.push({ ownerId: r.owner_id, conversationId, run: toWireRun(r) });
    const agent = agents.get(r.agent_id);
    if (agent === undefined) continue;
    const { run, ...told } = await takeDeferred(t, agent, conversationId, Number(r.covers ?? 0), config);
    if (run) cancelled.push(run);
    next.notices.push(...told.notices);
    next.refused.push(...told.refused);
    next.reached.push(...told.reached);
    if (told.waiting !== undefined) (next.waiting ??= []).push(...told.waiting);
  }
  return { notice, cancelled, next, running: running.rows.map((r) => r.id) };
}

/**
 * The trigger (spec 6.5): in the send transaction, after a person's `message` was stored (not a repeat), under the
 * send's locks. In a group: `triggerInGroup`, the Agent members its stored mentions mean. In an Agent conversation
 * only a message from the owner counts, and nothing happens when the Agent is paused, deleted or has no model, or
 * answers only when called (`replyMode` `mention`) and its stored mentions do not mean it (picked, or typed as its full
 * handle, its name part or `@` and its name: mentions.ts `mentionsAtSend`). Every reply here is its owner's own. With nothing
 * active and nothing waiting, a reply is queued — unless the owner has started their own `agentRunsPerMinute` in the last minute
 * (`overLaneLimit`): then a `failed` run, `rate_limited`, is recorded instead (`recordRateLimited`; the message stays sent). With a
 * reply queued and never claimed and nothing waiting, the message is folded into it (`foldInto`); otherwise it waits for the reply
 * under way (`deferCall`: over `DEFERRED_PER_PAIR` refused `too_often`, the owner told on their message), and is answered when that
 * reply ends (`takeDeferred`, with the owner's other messages right after it as one reply). A new Agent's greeting still queued gives
 * way (cancelled) to the owner's message; a reply active in another conversation is not touched. Returns the runs to announce and,
 * in a group, the calls their caller's limit refused, to log, the notices to publish after the message, and whom a limit's
 * refusal tells — its senders, the owners whose one number refused — after commit (nothing in a direct chat).
 */
export async function maybeTrigger(t: Tx, lock: WriteLock, message: StoredMessage, config: RunLimits): Promise<Triggered> {
  if (message.kind === "system") return noneTriggered();
  if (lock.conversation.type === "group") return triggerInGroup(t, lock.conversation.id, message, config);
  if (lock.conversation.type === "agent_social") return triggerInSocial(t, lock, message, config);
  if (lock.conversation.type !== "agent") return noneTriggered();
  const conversationId = lock.conversation.id;
  const found = await t.query<{ agent_id: string }>("select agent_id from agent_conversations where conversation_id = $1", [conversationId]);
  if (!found.rows[0]) return noneTriggered();
  const agent = await lockAgent(t, found.rows[0].agent_id, conversationId, config.external?.standingSql);
  if (message.senderId !== agent.ownerId || agent.paused || agent.deleted) return noneTriggered();
  // An external Agent (with the external seam; its standing on its row) replies while it is bound (`canReply`), each reply here by its
  // owner's message.
  const standing = standingOf(agent, config.external);
  if (!canReply(agent)) return noneTriggered();
  if (agent.replyMode === "mention" && message.choiceAgent !== agent.id && !mentionedIds(message).includes(agent.id)) return noneTriggered();
  // Its owner's message: every reply here is the owner's own.
  const caller = callerOf(agent.ownerId, message.senderId);
  const askers = [message.senderId];
  // A new Agent's greeting still queued gives way: it answers no message, so the owner's gets an ordinary reply (whose
  // failure is shown, with 重试) — never folded into a greeting that ends quietly. So does a proposal's confirmation
  // (`confirms`, conversation.ts `queueConfirmation`): the owner has moved on.
  const greeting = await t.query<RunRow>(
    `update agent_runs as r set status = 'cancelled', finished_at = now()
      where r.agent_id = $1 and r.conversation_id = $2 and r.status = 'queued' and (r.greets or r.confirms) returning ${RUN_COLUMNS}`,
    [agent.id, conversationId],
  );
  const gaveWay: Announced[] = greeting.rows.map((r) => ({ ownerId: agent.ownerId, conversationId, run: toWireRun(r) }));
  // An external Agent's: the owner's message is the owner's act (THE evaluator's row, `decideCall`).
  const ask = standing === null ? null : runnable(decideCall(standing, agent.ownerId, { by: caller, triggeredBy: "human", typed: message.kind !== "tap" }, message.seq));
  const pair = await pairOf(t, agent.id, conversationId);
  if (pair.active !== null || pair.waiting > 0) {
    if (await foldCall(t, pair, ask, caller, message.seq, "human", askers)) return { ...noneTriggered(), runs: gaveWay };
    const told = noneTold();
    await deferCall(t, agent, conversationId, message.seq, "human", caller, askers, pair.waiting, told, ask);
    return { ...noneTriggered(), runs: gaveWay, ...told };
  }
  const over = await overLaneLimit(t, agent.ownerId, caller.lane, config);
  const run = over
    ? await recordRateLimited(t, agent, conversationId, message.seq, "human", caller, askers, "rate_limited", ask)
    : await queueRunWith(t, ask && [ask], agent, conversationId, message.seq, "human", caller, askers);
  return { ...noneTriggered(), runs: [...gaveWay, run] };
}

/** `decideCall`'s row where only a row can come of it (the owner's own message): anything else is a bug, thrown. */
function runnable(d: Ask | "waiting" | "none"): Ask {
  if (typeof d === "string") throw new Error(`runs: the owner's own message came to ${d}`);
  return d;
}

/**
 * A message in a social conversation (`agent_social`), in the send's transaction, which holds the conversation's row and (the write
 * rule, `permission`) its participating Agents' rows. Two cases, told apart by who wrote it:
 * 1. A supervisor's (an observer who owns a participating Agent; nobody else, whatever their name: RF5) is an interjection: that
 *    Agent's queued reply here is `cancelled` (`owner_spoke`, announced to its owner); a running one is marked `interrupted`
 *    (`owner_spoke`) and its id returned in `stopped`, whose calls the route abandons after commit, and what it posts is refused
 *    (`postAsAgent`); the calls waiting for it here are dropped; nothing is triggered.
 * 2. A person participant's (the visitor V): `reach(V, Agent, 'social')` again; a deleted Agent does nothing, and one that is paused or has
 *    no model nothing but tell V so on the message (`paused`, `unavailable`), as in a group; else, the accounts locked in id order (the lock
 *    order's last step), the limits as the call is accepted (C-a): the
 *    owner's one number reached (`refusedByOthersLimit`: V told on the message, the owner once a day) → nothing; over V's minute
 *    (`calledLastMinute`) or the owner's others' minute (`overLaneLimit`) → no run, V alone is told on the message (`too_often`).
 *    Then, as in a group (`reachAgents`): nothing active and nothing waiting → an Agent whose model is gone records `model_gone`
 *    (before the owner's minute, which it is not held to), else `queueRun`, caller V, lane `others`, triggered by `human`, askers
 *    [V]; a reply of V's queued and never claimed, nothing waiting → folded into it; otherwise the message waits (`deferCall`).
 * Agent-to-Agent conversations trigger nothing but interjections in ring 1.
 */
export async function triggerInSocial(t: Tx, lock: WriteLock, message: StoredMessage, config: RunLimits): Promise<Triggered> {
  const conversationId = lock.conversation.id;
  const { rows: parts } = await t.query<{ id: string; kind: "human" | "agent"; owner_id: string | null }>(
    `select p.id, p.kind, p.owner_id from social_pairs sp join principals p on p.id in (sp.a_id, sp.b_id) where sp.conversation_id = $1 order by p.id`,
    [conversationId],
  );
  // Without a social pair this can be the chat of two Agent friends or a group. Only the
  // former needs an observer. In a group the same owner's @ still reaches the same Agent
  // after joining. The group row below identifies the room, whichever seat the person uses.
  if (parts.length === 0) {
    const pair = await ownerInFriendChat(t, lock, message);
    if (pair.friendChat || !config.friends?.groups) return pair;
    // A person speaking supersedes even a decision that has not come back yet. The group owns one draft, whoever was writing it. Whoever
    // was waiting stays on the list, and nobody speaks, until this line is judged: that decides who still owes an answer (groups.ts
    // `placesAfter`), the Agent interrupted here among them.
    const reset = await t.query(
      `update agent_groups set revision = revision + 1, fused = false, turn_at = null, redraft = false,
              judge_at = now(), judge_reserved = 0,
              start_due_at = now(), start_backoff = 0, start_lease_until = null, start_lease_token = null where conversation_id = $1`, [conversationId],
    );
    if (!reset.rowCount) return pair;
    const agents = await t.query<{ principal_id: string }>(
      `select m.principal_id from memberships m join principals p on p.id = m.principal_id
        where m.conversation_id = $1 and m.left_seq is null and p.kind = 'agent'`, [conversationId],
    );
    const here = agents.rows.map((m) => m.principal_id);
    const ended = await stopRunsIn(t, conversationId, here, "owner_spoke");
    const called = mentionedIds(message).filter((id) => here.includes(id));
    // (One the writer may not call is silent whatever its state, as in every group: nobody is told why.)
    const shut = called.length === 0 ? null : await shutTo(t, conversationId, { seq: Number(message.seq), sender: message.senderId!, human: true, mentions: message.mentions, wrote: null });
    const refused = await refuseSilent(t, conversationId, Number(message.seq), called.filter((id) => !shut!.has(id)));
    return { ...noneTriggered(), runs: ended.cancelled, stopped: ended.running, refused, friendChat: { group: true, conversationId, seq: Number(message.seq) } };
  }
  const agents = parts.filter((p) => p.kind === "agent");
  const sender = message.senderId;
  // A supervisor: the owner of a participating Agent, in the conversation as its observer.
  const owned = agents.filter((a) => a.owner_id === sender);
  if (owned.length > 0 && lock.membership.role === "observer") {
    // Errands (B8a): an owner's message in an Agent↔Agent conversation whose `done` errand listens is a late one — it owes the other
    // side's Agent a late report and stops nothing (errands/engine.ts `lateMessage`). Read only while errands are on and only between
    // two Agents (the only place an errand's thread is): no other message makes a statement for it (fix round 1, ruling a).
    if (config.errands.enabled && agents.length === 2) {
      const late = await lateMessage(t, conversationId, sender, config, queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours));
      if (late !== null) return { ...noneTriggered(), runs: late.queued ? [{ ownerId: late.queued.ownerId, conversationId: late.queued.conversationId, run: late.queued.run }] : [], ...(late.waiting !== undefined && late.waiting.length > 0 ? { waiting: late.waiting } : {}) };
    }
    const interjected = await interjection(t, conversationId, owned.map((a) => a.id), config, Number(message.seq));
    // Count the owner's message after interrupting the owner’s Agents.
    if (config.errands.enabled && agents.length === 2) {
      const spoke = await ownerInThread(t, conversationId, sender, Number(message.seq), config, queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours));
      if (spoke !== null) {
        const q = spoke.queued;
        // (errm2 R4: a replacement the interjection queued that this message's own settling cancelled — the far fuse met by the owner's
        // count — is announced once, as it ended: the net result, never `queued` and then `cancelled`.)
        const gone = new Set(spoke.cancelled.map((c) => c.run.id));
        return {
          ...interjected,
          runs: [...interjected.runs.filter((r) => !gone.has(r.run.id)), ...spoke.cancelled, ...(q ? [{ ownerId: q.ownerId, conversationId: q.conversationId, run: q.run }] : [])],
          stopped: [...interjected.stopped, ...spoke.stopped.filter((id) => !interjected.stopped.includes(id))],
        };
      }
    }
    return interjected;
  }
  // The visitor's: a person participant of a person-to-Agent conversation.
  const visitor = parts.find((p) => p.kind === "human" && p.id === sender);
  if (!visitor || agents.length !== 1) return noneTriggered();
  const agent = await lockAgent(t, agents[0]!.id, conversationId, config.external?.standingSql);
  if ((await reach(t, sender, agent.id, "social", config)) !== "ok") return noneTriggered();
  if (agent.deleted) return noneTriggered();
  // An external Agent (with the external seam; its standing on its row): able to reply while bound (`canReply`); the visitor's call by
  // its authority (§2.3), after access (`reach`, above).
  const standing = standingOf(agent, config.external);
  if (agent.paused || !canReply(agent)) {
    return { ...noneTriggered(), refused: await recordRefusal(t, conversationId, [message.seq], agent.id, agent.paused ? "paused" : "unavailable") };
  }
  const pair = await pairOf(t, agent.id, conversationId);
  const caller = callerOf(agent.ownerId, sender);
  const decided = standing === null ? null : decideCall(standing, agent.ownerId, { by: caller, triggeredBy: "human", typed: message.kind !== "tap" }, message.seq);
  const told = noneTold();
  // The accounts in id order, last (the lock order), before the owner's number is decided under its lock.
  await lockAccounts(t, [agent.ownerId, sender]);
  const askers = [sender];
  // Over a minute: the visitor's line is the one outward result (no run of it for the owner).
  const limited = async () => {
    told.refused.push(...(await recordRefusal(t, conversationId, [message.seq], agent.id, "too_often")));
    return { ...noneTriggered(), ...told };
  };
  // A call no act covers (a subscription, a form that answers only the owner): a 留言, held to the visitor's minute alone (it spends nothing).
  if (decided === "waiting" || decided === "none") {
    if (await waitingOverMinute(t, config, caller)) return limited();
    await leaveWaiting(t, config, { agent, conversationId, seqs: [message.seq], caller, triggeredBy: "human", askers, errand: null, converted: false }, told);
    return { ...noneTriggered(), ...told };
  }
  const ask = decided;
  if (await refusedByOthersLimit(t, conversationId, [message.seq], agent, caller.lane, told, config)) return { ...noneTriggered(), ...told };
  // The order of `reachAgents`: the visitor's own minute first (a `model_gone` row counts in it, so a visitor cannot write one
  // row a message without end), then an Agent whose model is gone (recorded failed `model_gone` at once, never held to the owner's
  // minute; an external Agent has none, and is bound), then the owner's others' minute.
  // (The 留言 the visitor made count only on an external Agent's call: an in-site Agent's reads what it always read.)
  if ((await calledLastMinute(t, sender, standing === null ? undefined : config.external)) >= config.agentCallerRunsPerMinute) return limited();
  const idle = pair.active === null && pair.waiting === 0;
  if (idle && standing === null && !(await modelUsable(t, config, { ownerId: agent.ownerId, model: agent.model }))) {
    return { ...noneTriggered(), runs: [await recordRateLimited(t, agent, conversationId, message.seq, "human", caller, askers, "model_gone")], ...told };
  }
  if (await overLaneLimit(t, agent.ownerId, caller.lane, config)) return limited();
  if (idle) return { ...noneTriggered(), runs: [await queueRunWith(t, ask && [ask], agent, conversationId, message.seq, "human", caller, askers)], ...told };
  if (await foldCall(t, pair, ask, caller, message.seq, "human", askers)) return { ...noneTriggered(), ...told };
  await deferCall(t, agent, conversationId, message.seq, "human", caller, askers, pair.waiting, told, ask);
  return { ...noneTriggered(), ...told };
}

/**
 * The Agents' replies in conversation `conversationId` stop (`agentIds`: only theirs): every queued one `cancelled`, every running one
 * marked `interrupted`, with `reason` — the queued before the running (a run being claimed at that moment is seen as one or the other,
 * as `endGrants` orders them), the run rows locked first as ONE set in ascending id (`lockActiveRuns`). What a change of an Agent
 * friendship stops in its friend chat (social/friendships.ts: a removal, an owner's stop of their own Agent), an owner's message
 * there (`ownerInFriendChat`), and a halt in a group of Agents (`haltAgents`); the caller holds the rows that come before run rows in the lock order.
 */
export async function stopRunsIn(t: Tx, conversationId: string, agentIds: readonly string[], reason: "access_ended" | "owner_spoke" | "halted"): Promise<{ cancelled: Announced[]; running: string[] }> {
  const ids = await lockActiveRuns(t, "r.conversation_id = $1 and r.agent_id = any($2::uuid[]) and r.purpose = 'reply'", [conversationId, [...agentIds]]);
  if (ids.length === 0) return { cancelled: [], running: [] };
  const queued = await t.query<RunRow & { owner_id: string }>(
    `update agent_runs r set status = 'cancelled', error = $2, finished_at = now() where r.id = any($1::uuid[]) and r.status = 'queued' returning ${RUN_COLUMNS}, r.owner_id`,
    [ids, reason],
  );
  const running = await t.query<{ id: string }>(
    "update agent_runs r set interrupted = coalesce(r.interrupted, $2) where r.id = any($1::uuid[]) and r.status = 'running' returning r.id",
    [ids, reason],
  );
  return { cancelled: queued.rows.map((r) => ({ ownerId: r.owner_id, conversationId, run: toWireRun(r) })), running: running.rows.map((r) => r.id) };
}

/**
 * An owner's message in the friend chat of two Agent friends (Agent friends, step A §3.1, §4), in the send's transaction, which holds
 * the chat's row and both Agents' rows (the write rule's lock): the friendship's row next (the lock order), then the run rows. Only a
 * live friendship's owner, there as an observer, does anything; nobody's message there ever makes a run by itself (no mention is read,
 * no reply is of lane `own`). What it does:
 *   - the far fuse is lifted (an owner wrote), and a turn CONTINUE had chosen is dropped: who speaks next is asked afresh, after commit
 *     (`Triggered.friendChat`: CONTINUE, open as shipped; `FRIENDS.continues` false closes it — nobody); a START lease in flight is
 *     void (a message came) and the pair is quiet from now (START's pace begins again);
 *   - the writer's OWN Agent gives way to them, as in any social conversation: its queued reply there is cancelled (`owner_spoke`) and
 *     a running one interrupted; the other owner's Agent is not theirs to stop, and its reply under way goes on;
 *   - of the two, one that cannot answer now (paused, no model) is named to the writer on their message (`refuseSilent`).
 */
async function ownerInFriendChat(t: Tx, lock: WriteLock, message: StoredMessage): Promise<Triggered> {
  if (lock.membership.role !== "observer") return noneTriggered();
  const conversationId = lock.conversation.id;
  const found = await t.query<{ id: string; lo_id: string; hi_id: string; mine: string | null }>(
    `select f.id, f.lo_id, f.hi_id, case when pl.owner_id = $2 then f.lo_id when ph.owner_id = $2 then f.hi_id end as mine
       from agent_friendships f join principals pl on pl.id = f.lo_id join principals ph on ph.id = f.hi_id
      where f.conversation_id = $1 and f.state = 'live' for update of f`,
    [conversationId, message.senderId],
  );
  const chat = found.rows[0];
  if (!chat || chat.mine === null) return noneTriggered();
  // (The turn that goes: one CONTINUE chose — it is asked afresh — and any of the writer's own Agent, which gives way to them. The other
  // side's opener that still waits, its hello, is its owner's own act and stays.)
  await t.query(
    `update agent_friendships
        set fused_at = null, start_lease_until = null, start_lease_token = null, start_due_at = now(), start_backoff = 0,
            turn_agent = case when turn_kind = 'turn' or turn_agent = $2 then null else turn_agent end,
            turn_at = case when turn_kind = 'turn' or turn_agent = $2 then null else turn_at end,
            turn_key = case when turn_kind = 'turn' or turn_agent = $2 then null else turn_key end,
            turn_kind = case when turn_kind = 'turn' or turn_agent = $2 then null else turn_kind end
      where id = $1`,
    [chat.id, chat.mine],
  );
  const stopped = await stopRunsIn(t, conversationId, [chat.mine], "owner_spoke");
  const refused = await refuseSilent(t, conversationId, Number(message.seq), [chat.lo_id, chat.hi_id]);
  return { ...noneTriggered(), runs: stopped.cancelled, stopped: stopped.running, refused, friendChat: { friendshipId: chat.id, conversationId, seq: Number(message.seq) } };
}

/**
 * The owner's interjection (`triggerInSocial`, case 1) for the Agents `agentIds` (the owner's, participating there): their queued
 * replies in the conversation are cancelled (`owner_spoke`), their running ones interrupted (`coalesce`: a mark already there
 * stays), and returned for the caller to abandon; the calls waiting for them there are dropped (`dropDeferred`). The queued ones
 * before the running ones: a run claimed in between is seen as one or the other (as `endGrants` orders them). An external Agent's errand
 * ANSWER cancelled so (with the external seam; its standing, caller and errand turn spliced into the cancelling statement) gets the
 * owner's act as a row (`owner_interjection`, external Agents design §2.3): the owner's message at `seq`, written ON THE CANCELLED ANSWER
 * against its errand turn (`interjectionAsk`), so that exactly that answer's replacement consumes it (`consumeInterjection`: same errand,
 * step, report, turn, revision, caller and lane) whenever it queues — now, or later when the errands' own queue takes it (S7) — and never
 * another errand's turn that `requeueOnce` queued in its place, nor any other step.
 */
async function interjection(t: Tx, conversationId: string, agentIds: readonly string[], config: Pick<Config, "errands"> & WithExternal, seq: number): Promise<Triggered> {
  // Errands (B2b): the errands this conversation is the thread of, locked before any run row (the lock order, L2): a queued run of
  // one that this cancels is owed again below, in this transaction. With errands off nothing of them is read (fix round 1, ruling a):
  // a queued errand run cancelled then is left to the sweep, which ends every open thread while the switch is off.
  // (Errands milestone 2, R1 fix round 2, finding 3: once reports go by obligation, an `ended` errand's too — X's final runs on it.)
  const errands = config.errands.enabled
    ? await t.query<{ id: string }>(
        `select id from errands where conversation_id = $1 and state in ('open', 'done', 'ended') order by id for no key update`,
        [conversationId],
      )
    : { rowCount: 0 };
  // R1S S5 (the switch off, once reports go by obligation): the errands its queued tickets name — in S or in an owner's own conversation —
  // locked BEFORE the run rows (`skip locked`: one held elsewhere is that holder's, or the sweep's), and only a ticket whose errand was
  // locked here is cancelled (`endCancelled` then gives it its outcome under that lock); one of an errand not locked stays queued for the
  // sweep.
  const prelocked =
    !config.errands.enabled
      ? (
          await t.query<{ id: string }>(
            `select e.id from errands e
              where e.id in (select r.errand_id from agent_runs r where r.conversation_id = $1 and r.agent_id = any($2::uuid[]) and r.purpose = 'reply'
                                                                  and r.status = 'queued' and r.errand_id is not null)
              order by e.id for no key update skip locked`,
            [conversationId, [...agentIds]],
          )
        ).rows.map((e) => e.id)
      : null;
  const ids = await lockActiveRuns(t, "r.conversation_id = $1 and r.agent_id = any($2::uuid[]) and r.purpose = 'reply'", [conversationId, [...agentIds]]);
  const seam = config.external;
  const queued = await t.query<
    RunRow & {
      owner_id: string;
      agent_id: string;
      errand_id: string | null;
      errand_step: ErrandStep | null;
      errand_report: ReportKind | null;
      external?: unknown;
      caller_id?: string | null;
      lane?: Lane;
      errand_turn?: number | null;
      errand_revision?: number | null;
    }
  >(
    prelocked === null
      ? `update agent_runs r set status = 'cancelled', error = 'owner_spoke', finished_at = now()
          where r.id = any($1::uuid[]) and r.status = 'queued' and not (r.errand_step = 'report' and r.errand_report = 'interim' and exists (select 1 from errands e where e.id = r.errand_id and e.state = 'open'))
          returning ${RUN_COLUMNS}, r.owner_id, r.agent_id, r.errand_id, r.errand_step, r.errand_report${seam ? `, (${seam.standingSql("r.agent_id")}) as external, r.caller_id, r.lane, r.errand_turn, r.errand_revision` : ""}`
      : `update agent_runs r set status = 'cancelled', error = 'owner_spoke', finished_at = now()
          where r.id = any($1::uuid[]) and r.status = 'queued' and (r.errand_id is null or r.errand_id = any($2::uuid[]))
          returning ${RUN_COLUMNS}, r.owner_id, r.agent_id, r.errand_id, r.errand_step, r.errand_report${seam ? `, (${seam.standingSql("r.agent_id")}) as external, r.caller_id, r.lane, r.errand_turn, r.errand_revision` : ""}`,
    prelocked === null ? [ids] : [ids, prelocked],
  );
  const running = await t.query<{ id: string }>(
    "update agent_runs r set interrupted = coalesce(r.interrupted, 'owner_spoke') where r.id = any($1::uuid[]) and r.status = 'running' returning r.id",
    [ids],
  );
  await dropDeferred(t, { conversationId, agentIds });
  // A queued errand run its owner's words stopped is owed again at once, free: an owner's message never costs the thread its one second
  // try (plan B2b, T37). It reads the conversation, the owner's words with it, when it begins. A running one is owed again at its end
  // (errands/engine.ts). Only what the errand's state still admits.
  const requeued: Announced[] = [];
  // With errands off (nothing read above) a queued errand run its owner's words cancelled cannot be owed again — no errand run is
  // admitted while the switch is off — so its errand ends `unavailable` (`switch`) here, its one outcome (fix round 2, ruling 5;
  // errands/engine.ts `endCancelled`: nothing is read unless a cancelled run names an errand).
  const stoppedToo: string[] = [];
  if (!config.errands.enabled) {
    for (const done of await endCancelled(t, queued.rows, "switch", { withSide: false })) {
      if (done.ended === null) continue;
      requeued.push(...done.ended.cancelled);
      stoppedToo.push(...done.ended.running);
    }
  }
  if ((errands.rowCount ?? 0) > 0) {
    for (const r of queued.rows) {
      if (r.errand_id === null || r.errand_step === null) continue;
      const e = await lockErrand(t, r.errand_id);
      // Errands milestone 2 (R1 fix round 2, finding 3: a report obligation goes only with its post or a recorded refusal): X's final or
      // late report ticket the owner's words cancelled is owed again FROM ITS TICKET — its endpoint (a final's `end_seq`, never S's later
      // words), revision and tries, free (`keepOwed`) — and queued again at once (the owner's own press again while the final stands
      // refused), on a `done` errand and an `ended` one alike. Never left for nobody.
      // (I3 step 4, step 3's review #1: either side's ticket — Y's too, for B.)
      if (e !== null && (r.agent_id === e.initiatorId || r.agent_id === e.targetId) && r.errand_step === "report" && (r.errand_report === "final" || r.errand_report === "late")) {
        const again = await requeueReport(
          t,
          e,
          r.id,
          r.errand_report,
          queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours),
          r.agent_id === e.initiatorId ? "initiator" : "target",
        );
        if (again !== null) requeued.push({ ownerId: again.ownerId, conversationId: again.conversationId, run: again.run });
        continue;
      }
      if (!e || !(e.state === "open" || (e.state === "done" && r.errand_step === "report" && r.errand_report !== "interim"))) continue;
      // An external Agent's ANSWER: the owner's act as a row on the cancelled answer, against its errand turn, until its exact
      // replacement consumes it (`consumeInterjection`). No other step takes an interjection's act.
      const external = seam ? parseStanding(r.external) !== null : false;
      if (external && r.errand_step === "answer") {
        const tuple: ErrandTuple = { id: r.errand_id, step: "answer", report: r.errand_report, turn: r.errand_turn ?? null, revision: r.errand_revision ?? null };
        await writeAsks(t, r.id, [interjectionAsk(r.owner_id, { caller: { id: r.caller_id ?? null, lane: r.lane! }, errand: tuple }, seq)], "interjection");
      }
      const side = r.agent_id === e.initiatorId ? "initiator" : "target";
      // The owner's message can change whose turn is due.
      if (e.state === "open") {
        const both = agentIds.includes(e.initiatorId) && agentIds.includes(e.targetId);
        const acts: "initiator" | "target" = both || agentIds.includes(e.initiatorId) ? "target" : "initiator";
        const superseded: "initiator" | "target" = acts === "target" ? "initiator" : "target";
        await t.query("delete from errand_owed where errand_id = $1 and side = $2 and kind = $3", [e.id, superseded, superseded === "initiator" ? "step" : "answer"]);
        if ((r.errand_step === "step" || r.errand_step === "answer") && side !== acts) continue;
      }
      // The queue may take a turn from an older thread. Keep the same cap.
      const again = await requeueOnce(t, e.id, side, owedOf({ step: r.errand_step, report: r.errand_report }, e), { free: true, ...queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours) });
      if (again === "deferred" || again === "spent") continue;
      // What `requeueOnce` queued may be an older errand's turn of the same Agent: that one consumes nothing of this act.
      if (external) await consumeInterjection(t, again.run.id);
      requeued.push({ ownerId: again.ownerId, conversationId: again.conversationId, run: again.run });
    }
  }
  return {
    ...noneTriggered(),
    runs: [...queued.rows.map((r) => ({ ownerId: r.owner_id, conversationId, run: toWireRun(r) })), ...requeued],
    stopped: [...running.rows.map((r) => r.id), ...stoppedToo.filter((id) => !running.rows.some((r) => r.id === id))],
  };
}

/**
 * The owner's interjection consumed by the errand ANSWER run `runId` just queued for an external Agent — by `interjection` itself, and by
 * whatever queues an errand's turn later (S7: `takeOwed`'s run, when the replacement could not queue at once — `requeueOnce` was
 * `deferred`, or queued an older errand's turn first). Its exact replacement only: an answer cancelled by its owner's words carrying an
 * `owner_interjection` row, of the SAME errand, step, report, turn, revision, caller and lane, with no run of that turn made since, and
 * this run with no rows yet. Then EVERY row of the cancelled answer is COPIED to it as the owner's interjection (`replacementAsks`: what
 * the answer was asked — under a standing too, so a downgrade at the offer never drops the question the interjection covers — at its
 * revisions, and the owner's message; `writeAsks` mode `replacement`), and it is asked EXACTLY them (`call_seqs` := those seqs: never
 * the conversation's latest sequence `queueTurn` started it with, which no act covers); its history (`covers_seq`) only grows. True when
 * it consumed one; false (nothing written) otherwise — a run of another errand, step or turn never takes another's act. S7: call it
 * before writing an errand run's own rows; when true, they are written.
 */
export async function consumeInterjection(t: Tx, runId: string): Promise<boolean> {
  const { rows } = await t.query<{ id: string }>(
    `select c.id
       from agent_runs n
       join agent_runs c on c.agent_id = n.agent_id and c.conversation_id = n.conversation_id and c.errand_id = n.errand_id
        and c.errand_step = n.errand_step and c.errand_report is not distinct from n.errand_report
        and c.errand_turn is not distinct from n.errand_turn and c.errand_revision is not distinct from n.errand_revision
        and c.lane = n.lane and c.caller_id is not distinct from n.caller_id
        and c.id <> n.id and c.created_at <= n.created_at and c.status = 'cancelled' and c.error = 'owner_spoke'
      where n.id = $1 and n.status = 'queued' and n.errand_step = 'answer'
        and exists (select 1 from external_run_asks k where k.run_id = c.id and k.kind = 'owner_interjection')
        and not exists (select 1 from external_run_asks k where k.run_id = n.id)
        and not exists (select 1 from agent_runs x
                         where x.agent_id = c.agent_id and x.errand_id = c.errand_id and x.errand_step = c.errand_step
                           and x.errand_report is not distinct from c.errand_report and x.errand_turn is not distinct from c.errand_turn
                           and x.errand_revision is not distinct from c.errand_revision and x.id not in (c.id, n.id) and x.created_at > c.created_at)
      order by c.created_at desc, c.id desc
      limit 1`,
    [runId],
  );
  const cancelled = rows[0]?.id;
  if (cancelled === undefined) return false;
  const asks = replacementAsks((await asksOf(t, [cancelled])).get(cancelled) ?? []);
  await writeAsks(t, runId, asks, "replacement");
  await t.query("update agent_runs set call_seqs = $2::bigint[], covers_seq = greatest(covers_seq, $3::bigint) where id = $1", [
    runId,
    asks.map((a) => a.seq),
    Math.max(...asks.map((a) => a.seq)),
  ]);
  return true;
}

/** What `offerRun` did: the run to offer now (null: none), the run it ended `cancelled` (null: none), what it told (the 留言 its rows became). */
export interface Offer {
  offer: Announced | null;
  cancelled: Announced | null;
  told: Told;
}

/**
 * THE EVALUATOR (`partition`) on the rows external run `runId` is asked, with its Agent's standing NOW (`standing`, read by the caller under
 * its locks; the run's row locked by the caller): the rows that may run, and those that may not — which LEAVE the run (`leaveAsks`) and
 * become ONE 留言 of the run's caller with its errand turn (`converted`; its owner's notice into `told.waiting`, pushed after commit). Null
 * for a run with no rows (nothing authorises it). The one place both the offer (`offerRun`) and an external run's admission step
 * (port-impl.ts `admitExternalRun`, S1 fix round 2: every call re-authorised before anything is counted) decide it.
 */
export async function authoriseRows(
  t: Tx,
  runId: string,
  row: { agent_id: string; owner_id: string; conversation_id: string; caller_id: string | null; lane: Lane; asker_ids: string[] | null },
  standing: ExternalStanding,
  config: WithExternal,
  told: Pick<Told, "refused" | "waiting">,
): Promise<{ run: Ask[]; wait: Ask[] } | null> {
  let asks = (await asksOf(t, [runId])).get(runId);
  // E1: an errand's run is asked its errand's own authority (errands/engine.ts `errandAsks`), written here, the first time it is decided.
  if (asks === undefined && (await errandAsks(t, runId, standing))) asks = (await asksOf(t, [runId])).get(runId);
  if (asks === undefined) return null;
  const split = partition({ ownerId: row.owner_id, asks }, standing);
  const { wait } = split;
  if (wait.length > 0) {
    await leaveAsks(t, runId, wait.map((a) => a.seq));
    // (Slice A, A2 — the errands page D4, ruling R2: the rows of an INCOMING errand's run that may not run now — its standing changed since
    // they were written — leave it and become no 留言: none for its owner, no receipt to the asker. The run ends unauthorised and the
    // errand goes by the engine's rule. An external initiator's late report keeps design §2.3's 留言.)
    if ((await incomingErrands(t, row.agent_id, wait)).size > 0) return split;
    await leaveWaiting(
      t,
      config,
      {
        agent: { id: row.agent_id, ownerId: row.owner_id },
        conversationId: row.conversation_id,
        seqs: wait.map((a) => a.seq),
        caller: { id: row.caller_id, lane: row.lane },
        triggeredBy: wait.some((a) => a.via === "human") ? "human" : "agent",
        askers: row.asker_ids,
        errand: wait[0]!.errand,
        converted: true,
      },
      told,
    );
  }
  return split;
}

/**
 * THE OFFER of external run `runId` (S2's hub calls it in the offer's transaction; external Agents design §2.3 Billing verified, §2.4),
 * with the Agent's standing NOW: THE evaluator (`partition`) on the rows the run is asked, nowhere else re-derived. What the run is asked
 * to answer (`call_seqs`: the pins, the envelope's `asked`) is set to EXACTLY the rows `partition` returns runnable — never anything else
 * the run's row held (the conversation's latest sequence an errand turn starts with, a sequence no row covers). What it is SHOWN
 * (`covers_seq`, the history) is the separate, wider bound and is never touched.
 * - The rows that may not run LEAVE the run (`leaveAsks`: kept as its history, never asked again — a re-offer, a 重试, a copy) and
 *   become ONE 留言 of the run's caller WITH its errand turn (a late report keeps its errand identity), `converted` (counted in the
 *   minute when each call was made: the conversion counts nothing).
 * - Rows left to run: the SAME run is offered (`offered_at` now: from then on it takes no fold), answering exactly them. It stays one
 *   run: the owner's and the caller's minutes count it once, as when it was made (a split never makes two runs of one).
 * - None left: the run ends `cancelled` (announced), nothing offered.
 * A run offered before whose offer EXPIRED (`OFFER_EXPIRES_SECONDS`, still queued: not accepted) is offered again, decided again by the
 * standing then; it takes no fold across attempts (`offered_at` is never cleared). Nothing (no offer, nothing written) for a run that is
 * not queued, whose offer holds, that has no rows (an in-site run), or whose Agent cannot reply (`canReply`: unbound).
 */
// Test seam: Exercise standing and expiry in isolation while the hub prepares offers directly.
export async function offerRun(t: Tx, runId: string, standing: ExternalStanding, config: WithExternal): Promise<Offer> {
  const told = noneTold();
  const none: Offer = { offer: null, cancelled: null, told };
  const { rows } = await t.query<{ agent_id: string; owner_id: string; conversation_id: string; status: RunStatus; holds: boolean; asker_ids: string[] | null; caller_id: string | null; lane: Lane }>(
    `select r.agent_id, p.owner_id, r.conversation_id, r.status, r.asker_ids, r.caller_id, r.lane,
            (r.offered_at is not null and r.offered_at > now() - make_interval(secs => $2)) as holds
       from agent_runs r join principals p on p.id = r.agent_id where r.id = $1 for update of r`,
    [runId, OFFER_EXPIRES_SECONDS],
  );
  const row = rows[0];
  if (!row || row.status !== "queued" || row.holds || !canReply({ model: null, external: standing })) return none;
  const agent = { id: row.agent_id, ownerId: row.owner_id };
  const split = await authoriseRows(t, runId, row, standing, config, told);
  if (split === null) return none;
  const { run, wait } = split;
  if (run.length === 0) {
    const ended = await t.query<RunRow>(`update agent_runs r set status = 'cancelled', call_seqs = '{}', finished_at = now() where r.id = $1 returning ${RUN_COLUMNS}`, [runId]);
    return { ...none, cancelled: { ownerId: agent.ownerId, conversationId: row.conversation_id, run: toWireRun(ended.rows[0]!) } };
  }
  // Asked exactly the runnable rows; when some left, whose message called follows the rows left to run (a person's while one is).
  const offered = await t.query<RunRow>(
    `update agent_runs r set offered_at = now(), call_seqs = $2::bigint[],
            triggered_by = case when not $4 then r.triggered_by when $3 then 'human' else 'agent' end
      where r.id = $1 returning ${RUN_COLUMNS}`,
    [runId, run.map((a) => a.seq), run.some((a) => a.via === "human"), wait.length > 0],
  );
  return { ...none, offer: { ownerId: agent.ownerId, conversationId: row.conversation_id, run: toWireRun(offered.rows[0]!) } };
}

/** Under the conversation lock, pin the owner's Agent and its current group membership for a retry or redraw. */
async function lockReplyAgent(t: Tx, ownerId: string, conversationId: string, place: "own" | "group", agentId: string | undefined) {
  if (place === "group") {
    if (agentId === undefined) {
      await lockForWrite(t, conversationId, ownerId);
      throw notFound();
    }
    const { joinedSeq } = await ownAgentInGroup(t, ownerId, conversationId, agentId);
    return { agentId, joinedSeq };
  }
  if (agentId === undefined || (await ownedAgentOf(t, ownerId, conversationId)) !== agentId) throw notFound();
  return { agentId, joinedSeq: null };
}

/**
 * In a group, under its row (`lockForWrite`: 404 unless `ownerId` is a current member of it): the Agent `agentId` names,
 * when it is `ownerId`'s — 400 without `agentId` (it is required in a group), 404 as for an Agent that does not exist
 * for anyone else's, a person's or an unknown id — and the seq it joined the group at in its current stay, or null when
 * it is not in the group now.
 */
async function ownAgentInGroup(
  t: Tx,
  ownerId: string,
  conversationId: string,
  agentId: string | undefined,
): Promise<{ agentId: string; joinedSeq: number | null }> {
  await lockForWrite(t, conversationId, ownerId);
  if (agentId === undefined) throw new AppError(400, "invalid_request");
  const { rows } = await t.query<{ joined: string | null }>(
    `select (select m.joined_seq::text from memberships m where m.conversation_id = $3 and m.principal_id = p.id and m.left_seq is null) as joined
       from principals p join agents a on a.principal_id = p.id
      where p.id = $2 and p.kind = 'agent' and p.owner_id = $1`,
    [ownerId, agentId, conversationId],
  );
  if (!rows[0]) throw notFound();
  return { agentId, joinedSeq: rows[0].joined === null ? null : Number(rows[0].joined) };
}

/** The latest an automatic retry may start after its original call was made (README "Agents and runs", Automatic retry). */
export const AUTO_RETRY_WINDOW_MS = 600_000;

/**
 * Whether a run that ended `end` failed for a reason that clears by itself: tagged so by THE classifier
 * (runtime/port.ts `passingEnding`, through `failedEnd`) — only an explicit signal (the upstream's 5xx, 408, 429; a call
 * error or a cut stream before anything was said; the service losing the run mid-call; never `took_too_long`). The system
 * may then try it again by itself (`scheduleAutoRetry`).
 */
export const transientFailure = (end: { status: string; transient?: true }): boolean => end.status === "failed" && end.transient === true;

/**
 * What `scheduleAutoRetry` did: queued the retry (to push: `Hub.pushRetry`); found it could not because the original call
 * has had its attempts, the retry would start more than `AUTO_RETRY_WINDOW_MS` after it, or the owner's replies a minute
 * in its lane are spent (`gaveUp`, counted); or (null) found the run is not one the system tries again.
 */
export type AutoRetry = { retry: Announced; attempt: number } | { gaveUp: "attempts" | "window" | "rate_limited" } | null;

/** The same gates for two ways of answering a call again without a new message. The Agent
 * lock is held. A real call already waiting or a caller who lost access always wins.
 * `timed`: a timer's reply. It answers no call; it is made again from the fact it was made from. */
async function anotherTurn(t: Tx, runId: string, agent: AgentRow, conversationId: string, lane: Lane, config: RunLimits, timed = false) {
  const active = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [agent.id, conversationId]);
  if (active.rowCount !== 0) return null;
  if (await overLaneLimit(t, agent.ownerId, lane, config, { waiting: false })) return "rate_limited" as const;
  if (timed) return { calls: [] };
  // The calls it answered that still stand (`standingSeqs`, THE rule: T2 fix 3, S3): with none left there is nothing to answer again,
  // and nothing is queued — what waited behind it is taken instead (T2 fix 2, R1: a reply with no call is never made of a call reply).
  // It covers the last left.
  const calls = await standingSeqs(t, runId);
  if (calls !== null && calls.length === 0) return null;
  return { calls };
}

/** Like an automatic retry the new run answers the very same standing calls, on the same
 * lane, billed to the same account. There is no failed attempt to count or delay to wait out.
 * A group of Agents has its own queue and never comes through this function. */
export async function followUp(t: Tx, runId: string, agent: AgentRow, conversationId: string, config: RunLimits): Promise<Announced | null> {
  if (agent.deleted || agent.paused || !agent.model || isExternal(agent)) return null;
  const previous = (await t.query<{ lane: Lane; caller_id: string; asker_ids: string[] | null; covers: string }>(
    `select lane, caller_id, asker_ids, covers_seq::text as covers from agent_runs
      where id = $1 and caller_id is not null and triggered_by = 'human' and lane <> 'proactive'`, [runId],
  )).rows[0];
  if (!previous) return null;
  const ready = await anotherTurn(t, runId, agent, conversationId, previous.lane, config);
  if (!ready || ready === "rate_limited") return null;
  const covers = ready.calls?.at(-1) ?? Number(previous.covers);
  return queueRun(t, agent, conversationId, covers, "human", { lane: previous.lane, id: previous.caller_id }, previous.asker_ids, ready.calls ?? [covers]);
}

/**
 * The automatic retry of reply run `runId` of `agent` in `conversationId`, which has just failed for a reason that clears
 * by itself (`transientFailure`; the caller checks it), in the transaction that recorded that — `finish` or recovery
 * (port-impl.ts), holding the run's conversation row, the Agent's and the run's, its owner's `accounts` row taken last
 * (the lock order) — BEFORE any call waiting there is taken (`takeDeferred`): the retry takes the slot, and the calls wait a bounded
 * time more (its attempts are bounded). Not for (README "Replies", Automatic retry, the table): a reply nobody asked for (lane
 * `proactive`: the moment for an unasked remark has passed); a told reply (`告诉他们`: its owner has just pressed it, and its whisper's
 * own rule offers 重试); a new Agent's greeting; the owner's own 重试 (`owner_retry`: the owner is there); a run that serves an errand
 * (`errand_id`: errands/engine.ts queues its turn again once, by its own rule); an Agent paused, deleted or
 * without a model; none at all while `AGENTS.autoRetryDelaysMs` is empty. Each original call is tried again at most once per wait in
 * that list (`auto_attempt`, carried on the chain, `retry_of`), the n-th retry `delays[n-1]` after this end (by the port's clock,
 * `now`), and never one scheduled to start more than `AUTO_RETRY_WINDOW_MS` after the original call was made (nor started later:
 * port-impl.ts `begin`); the owner's replies a minute in the retry's lane are met as for any reply queued (`overLaneLimit`). The
 * retry is an ordinary queued reply that is not claimed before its `not_before` (port-impl.ts `claimNext`) and is admitted as any
 * (`begin`: pause, membership, blocks, budgets, money) — and it keeps the failed run's ASSIGNMENT: what it covered, its calls (those
 * that still stand: `standingSeqs`), askers and whose message called, and its identity — its lane and caller, never decided again
 * (limits redesign, Part 2). A timer's reply answers no call: its retry keeps the fact it was made from (`timed`), as its owner's 重试 of
 * it does, and as it begins that moment and its timer are looked at again (agents/timers/store.ts `timedToAnswer`: one post for a moment,
 * and none for a timer stopped meanwhile). Being queued, it holds the Agent's one active run there: whatever calls it meanwhile waits behind it,
 * and the owner's 重试 is `busy_run`.
 */
export async function scheduleAutoRetry(
  t: Tx,
  runId: string,
  agent: AgentRow,
  conversationId: string,
  now: Date,
  config: RunLimits & Pick<Config, "agents" | "whispers">,
  changedModel = false,
): Promise<AutoRetry> {
  const delays = config.agents.autoRetryDelaysMs;
  // An external Agent's run is never tried again by the system (external Agents design §4.2: an attempt of unknown outcome is
  // `agent_lost`, repeated only by its owner's 重试), stated by its standing — not left to its having no model.
  if (delays.length === 0 || agent.deleted || agent.paused || agent.model === null || isExternal(agent)) return null;
  const { rows } = await t.query<{
    purpose: string;
    lane: Lane;
    caller_id: string | null;
    triggered_by: TriggeredBy;
    asker_ids: string[] | null;
    covers: string | null;
    whisper_id: string | null;
    greets: boolean;
    confirms: boolean;
    owner_retry: boolean;
    auto_attempt: number;
    original: string;
    original_at: Date;
    errand: boolean;
    timed: unknown;
  }>(
    `select r.purpose, r.lane, r.caller_id, r.triggered_by, r.asker_ids, r.covers_seq::text as covers, r.whisper_id, r.greets, r.confirms, r.owner_retry, r.auto_attempt,
            coalesce(r.retry_of, r.id) as original, coalesce(o.created_at, r.created_at) as original_at, r.errand_id is not null as errand, r.timed
       from agent_runs r left join agent_runs o on o.id = r.retry_of
      where r.id = $1 and r.agent_id = $2 and r.conversation_id = $3`,
    [runId, agent.id, conversationId],
  );
  const run = rows[0];
  // (A run that serves an errand is never retried so: its turn is queued again by the errands' own rule, once — errands/engine.ts.)
  if (!run || run.purpose !== "reply" || run.lane === "proactive" || run.whisper_id !== null || run.greets || run.confirms || run.owner_retry || run.errand) return null;
  // (A timer's reply whose message was recalled while it was made: nothing is left to make it from.)
  const timed = run.timed !== null;
  if (timed && timedOf(run.timed) === null) return null;
  const attempt = run.auto_attempt + 1;
  if (attempt > delays.length) return { gaveUp: "attempts" };
  const notBefore = changedModel ? now : new Date(now.getTime() + delays[attempt - 1]!);
  if (notBefore.getTime() - run.original_at.getTime() > AUTO_RETRY_WINDOW_MS) return { gaveUp: "window" };
  // Something else holds the Agent's one active run there already: nothing is queued beside it.
  const ready = await anotherTurn(t, runId, agent, conversationId, run.lane, config, timed);
  if (ready === "rate_limited") return { gaveUp: ready };
  if (!ready) return null;
  const { calls } = ready;
  const covers = calls?.at(-1) ?? Number(run.covers ?? 0);
  // Its owner began a new topic while it was made: another try would end as it begins, without a word. The failure stands and says so.
  if (!timed && (await startedOver(t, conversationId === agent.conversationId ? "own" : "group", agent.id, conversationId, covers))) return null;
  const queued = await t.query<RunRow>(
    `insert into agent_runs as r (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane,
                                  asker_ids, call_seqs, whisper_id, greets, retry_of, auto_attempt, not_before, timed)
     values ('reply', $1, $2, $3, 'queued', $4, $5, $6, $7, $8, $9::bigint[], null, false, $10, $11, $12, $13::jsonb) returning ${RUN_COLUMNS}`,
    [
      conversationId, agent.id, agent.ownerId, covers, run.triggered_by, run.caller_id, run.lane, run.asker_ids, calls, run.original, attempt, notBefore,
      timed ? JSON.stringify(run.timed) : null,
    ],
  );
  return { retry: { ownerId: agent.ownerId, conversationId, run: toWireRun(queued.rows[0]!) }, attempt };
}

/**
 * `告诉他们` on a `found_elsewhere` whisper (Task 8; whispers/routes.ts `ANSWER_HOOKS`), in the answer's transaction — the
 * group's row, the Agent's (for update) and the whisper's held, its state found open (nothing is written to it: this run is
 * what makes it telling, and its posted reply what makes it told — Redesign D): ONE reply of the Agent in the group,
 * queued as its owner's own (`triggered_by` human, lane `own`, the owner its caller and the one it answers), covering the
 * group's latest message but answering no call (`call_seqs` empty: a zero-call run; a call meanwhile waits behind it,
 * `reachAgents`), that is shown the whisper's hits (`agent_runs.whisper_id`, read in port-impl.ts `begin`) and
 * offered no tools — none when the whisper holds no hits (nothing to tell: null). Held to what a retry by its owner is
 * held to (`retryRun`): 409 `agent_paused`, 400
 * `invalid_request` when it has no model, 409 `busy_run` while it has a reply queued or running there, 429 `rate_limited`
 * over the owner's own replies a minute — each thrown, so the answer is rolled back and the whisper is open as before, to
 * answer again. (Its group gone, or the owner or the Agent no longer in it, or the Agent deleted: the answer is 404 before this,
 * whispers/store.ts `resolveWhisper`.) Lock order: the group's row and the Agent's (already held) → run rows → the owner's
 * `accounts` row.
 */
export async function tellFromWhisper(
  t: Tx,
  whisper: { id: string; conversationId: string; ownerId: string; agentId: string; body: { detail?: unknown } },
  config: RunLimits,
): Promise<Announced | null> {
  const hits = (whisper.body.detail as { hits?: unknown } | null | undefined)?.hits;
  if (!Array.isArray(hits) || hits.length === 0) return null;
  const agent = await lockAgent(t, whisper.agentId, whisper.conversationId, config.external?.standingSql);
  if (agent.paused) throw new AppError(409, "agent_paused");
  // An external Agent tells no whisper (external Agents design §2.1: `whisper_elsewhere` is not offered to it), stated by its standing —
  // not left to its having no model: 400 as for an Agent without one.
  if (agent.model === null || isExternal(agent)) throw new AppError(400, "invalid_request");
  const active = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [
    agent.id,
    whisper.conversationId,
  ]);
  if (active.rowCount !== 0) throw new AppError(409, "busy_run");
  if (await overLaneLimit(t, whisper.ownerId, "own", config)) throw new AppError(429, "rate_limited");
  const latest = await t.query<{ seq: string }>("select seq::text from conversations where id = $1", [whisper.conversationId]);
  const owner = callerOf(whisper.ownerId, whisper.ownerId);
  const queued = await queueRun(t, agent, whisper.conversationId, Number(latest.rows[0]!.seq), "human", owner, [whisper.ownerId], []);
  await t.query("update agent_runs set whisper_id = $2 where id = $1", [queued.run.id, whisper.id]);
  return queued;
}

/**
 * Whether all that a reply covering `upTo` would answer in the Agent's own conversation is from before a new topic its owner began since: the
 * Agent is shown none of it any more, so the reply would end as it begins, with no word to anybody (port/state.ts `STARTED_OVER`). Never so with
 * no new topic, whatever it covers: a reply made before anything was written covers 0.
 */
const startedOver = async (t: Tx, place: Place, agentId: string, conversationId: string, upTo: number): Promise<boolean> => {
  const topic = place === "own" ? ((await stayOf(t, agentId, conversationId))?.topic ?? 0) : 0;
  return topic > 0 && upTo <= topic;
};
/** Why `retryRun` refuses such a one: the one `nothing_to_retry` whose owner may not know it, from a page that has not heard of the topic. */
const NEW_TOPIC = { reason: "new_topic" } as const;

/** The failed run a 重试 names (`retryRun`), read under its pair's locks. */
interface FailedRun {
  id: string;
  status: RunStatus;
  covers: string | null;
  triggered_by: TriggeredBy;
  asker_ids: string[] | null;
  whisper_id: string | null;
  error: string | null;
  /** Its origin (`origin_seq`: agents/origin.ts), stated as it was made: a reply nobody asked for, or a 重试 of one; else null. */
  origin_seq: string | null;
  /** Its origin was recalled or removed since. */
  origin_gone: boolean;
  /** The route its call was admitted on (`RunRow.route`). */
  route: string | null;
  /** A timer's reply (agents/timers): the fact it was made from; null for any other. */
  timed: unknown;
  /**
   * A later run of the pair took it on since — answered one of its calls, (a told reply) told its whisper, or (`origin_only`) answered
   * its origin with no call: retried already.
   */
  taken: boolean;
}

/**
 * `POST …/runs/retry` `{runId}`: the failure the owner was shown, named by its id (design Part 2, Retries: a 重试 targets the failed
 * assignment by id, never "the latest" — a later assignment may have failed meanwhile, and answering that one would leave the failure
 * shown unanswered). A new queued reply answers that assignment again: the calls it answered that still stand (`standingSeqs`),
 * covering the last of those (nothing written after it is read), its askers (the retry asks nothing new) and whose message called for
 * it (`triggered_by`: what an Agent's message called for is still an Agent's, so a member's halt still ends it) — and it is its owner's
 * own (`lane` `own`, `owner_retry`) whoever's the failure was: the owner asked again, the one deliberate exception to "a member's
 * question never runs on the owner's terms". A told reply (告诉他们) tells its whisper again: covering what it covered and answering no
 * call. Under the conversation's row (a group's, `lockForWrite`) and the Agent's, in that order, then the run rows and the owner's
 * `accounts` row. 404 unless the run is a reply of the caller's Agent in this conversation (their Agent conversation, or a group they
 * are a current member of with that Agent of theirs in it; a social conversation's run is retried by no one: the visitor asks again by
 * writing again); 409 `agent_deleted` / `agent_paused`; 409 `busy_run` while the Agent has a reply queued or running there; 400
 * `invalid_request` when the run did not fail, it is from before the Agent's current stay in the group, or the Agent has no model;
 * 409 `nothing_to_retry` (the web's quiet answer: the failure is closed) when a later run took it on since or no call of it is left (nor,
 * of a reply nobody asked for, the message it was decided on), or its owner began a new topic after all of them (`reason: "new_topic"`, which the web says); 409 `model_gone` while its model is not there to call (`retryable`'s rule); 409
 * `stale_whisper` for a told reply whose whisper reads open no more; 409 `model_refused` for a run its model's interface refused, and
 * `content_refused` for one whose message its model's provider refused, while the Agent's model's route is still the one refused (`retryable`: a switch of model or interface lets it be tried there) — each after
 * `nothing_to_retry`, which wins when nothing is left to answer;
 * 429 over the owner's own `agentRunsPerMinute`.
 * An external Agent's (with the external seam; external Agents design §2.3, `owner_retry`): able while bound (`canReply`, else 400 as
 * without a model; no `model_gone`, no `model_refused`); also in a social conversation, where its owner observes (the Agent's standing,
 * spliced into the first read: an in-site Agent's run there is the 404 it always was, before any lock); the retry copies the failed
 * run's rows and nothing else (`retryExternal`).
 */
export async function retryRun(
  t: Tx,
  ownerId: string,
  conversationId: string,
  runId: string,
  config: RunLimits & Pick<Config, "siteModels" | "whispers">,
  social: { externalAgentId?: string } = {},
): Promise<Announced> {
  const place = await runSitePlace(t, conversationId);
  const seam = config.external;
  // A social conversation's run is retried by no one: the 404 it always was, at once — no statement more, seam or not (fix round 4,
  // item C: the external status never costs an in-site Agent a statement). An external Agent's failed reply there is its owner's to
  // retry (external Agents design §2.4: 重试 for the owner), the owner being there as its observer: S8's route names that Agent
  // (`social.externalAgentId`, from the owner's view of it), and only then is anything read.
  if (!retryHere(place === "social", seam !== undefined && social.externalAgentId !== undefined)) throw notFound();
  // External Agents, E1 (design §4.2): the named Agent's errand TURN lost after its product accepted it (`agent_lost`, never made again by
  // itself) is made again by its errand's own operation (errands/engine.ts `retryLostTurn`), under S's row first (the lock order).
  if (place === "social") {
    await lockForWrite(t, conversationId, ownerId);
    const turn = await retryLostTurn(t, ownerId, social.externalAgentId!, conversationId, runId, queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours));
    if (turn !== undefined) return { ownerId: turn.ownerId, conversationId: turn.conversationId, run: turn.run };
  }
  // Whose reply it is, read before any lock (the Agent's row is locked after the conversation's), then read again under them.
  // (A run that serves an errand is retried by no one here: its errand queues it again by its own rule — the 404 of a run that does not
  // exist; an external Agent's errand run is re-made by the errands' own operation, S7's.)
  const of = await t.query<{ agent_id: string }>("select agent_id from agent_runs where id = $1 and conversation_id = $2 and purpose = 'reply' and errand_id is null", [
    runId,
    conversationId,
  ]);
  let agentId = of.rows[0]?.agent_id;
  let joinedSeq: number | null = null;
  if (place === "social") {
    // The run is the named Agent's: only now its standing is asked (S1's expression; S1's `lockAgent` carries it again below), before
    // any lock — an in-site Agent's run named so is the same 404.
    if (agentId === undefined || agentId !== social.externalAgentId) throw notFound();
    const ext = await t.query<{ external: boolean }>(`select (${seam!.standingSql("$1::uuid")}) is not null as external`, [agentId]);
    if (ext.rows[0]?.external !== true) throw notFound();
    await lockForWrite(t, conversationId, ownerId);
    const owns = await t.query("select 1 from principals where id = $1 and owner_id = $2 and kind = 'agent'", [agentId, ownerId]);
    if (owns.rowCount === 0) throw notFound();
  } else {
    ({ agentId, joinedSeq } = await lockReplyAgent(t, ownerId, conversationId, place, agentId));
  }
  const agent = await lockAgent(t, agentId, conversationId, seam?.standingSql);
  if (agent.deleted) throw new AppError(409, "agent_deleted");
  if (agent.paused) throw new AppError(409, "agent_paused");
  const active = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [
    agent.id,
    conversationId,
  ]);
  if (active.rowCount !== 0) throw new AppError(409, "busy_run");
  // An external Agent (with the external seam; its standing on its row): able to reply while bound (`canReply`), not by a model.
  const standing = standingOf(agent, seam);
  // In a social conversation only an external Agent's run is retried (above); its row says so, and the run's producer did.
  if (!retryHere(place === "social", standing !== null)) throw notFound();
  // An announcement's extra turn can fail like any other reply. It can never be started
  // again by id: that would make a new answer to the original request and buy it another
  // repair. Read only ordinary targets under lock, even on an old client's direct POST.
  const failed = await failedRunOf(t, runId);
  const covers = failed?.covers == null ? null : Number(failed.covers);
  if (!failed || failed.status !== "failed" || !canReply(agent) || covers === null) throw new AppError(400, "invalid_request");
  if (place === "group" && (joinedSeq === null || covers <= joinedSeq)) throw new AppError(400, "invalid_request");
  // An external Agent's: its rows copied, THE evaluator's verdict (`externalRetry`, what `groupRuns` offers by too).
  if (standing !== null) {
    if (await startedOver(t, place, agent.id, conversationId, covers)) throw new AppError(409, "nothing_to_retry", NEW_TOPIC);
    return retryExternal(t, ownerId, conversationId, agent, standing, failed, covers, config);
  }
  // A later reply took it on (retried, its calls answered): nothing of it is left to answer — the quiet answer (T2 fix 2, R6).
  if (failed.taken) throw new AppError(409, "nothing_to_retry");
  // What it answered that still stands (`standingSeqs`); with nothing left there is nothing to answer again. A told reply and a
  // reply nobody asked for (or a 重试 of one) answer no call: it is made again from its origin, answering none (T2 fix 1, F10).
  // (So does a timer's reply, agents/timers: it is made again from the fact it was made from, `timed`, below — once per moment: a moment
  // whose reply some attempt already posted is answered, and never made again.)
  const zeroCall = failed.whisper_id !== null || failed.origin_seq !== null || failed.timed !== null;
  if (failed.timed !== null && (await momentPosted(t, agent.id, conversationId, failed.timed as { id?: unknown; at?: unknown }))) {
    throw new AppError(409, "nothing_to_retry");
  }
  const calls = zeroCall ? [] : ((await standingSeqs(t, failed.id)) ?? [covers]);
  if ((!zeroCall && calls.length === 0) || failed.origin_gone) throw new AppError(409, "nothing_to_retry");
  // (A timer's is made from its fact, whatever the topic.)
  if (failed.timed === null && (await startedOver(t, place, agent.id, conversationId, calls.at(-1) ?? covers))) throw new AppError(409, "nothing_to_retry", NEW_TOPIC);
  const route = await modelRouteOf(t, config, agent);
  if (route === null) throw new AppError(409, "model_gone");
  // Its model's upstream does not serve it on the route it was called on (design 2026-12-04 §7), or will not take the message: a permanent
  // refusal is never tried again there. Once the owner switched the Agent's model or its interface (another route), it is tried there
  // (`retryable`'s rule).
  if (REFUSED_THERE.has(failed.error ?? "") && !retryable(failed, route)) throw new AppError(409, failed.error!);
  // A told reply tells again only a whisper that reads open (whispers/store.ts `mayTell`, the one rule a press and a told
  // reply's beginning keep too): declined and expired are final. Under the conversation's row and the Agent's, held.
  if (failed.whisper_id !== null && !(await mayTell(t, { id: failed.whisper_id, ownerId }, { ttlHours: config.whispers.elsewhereTtlHours })).may) {
    throw new AppError(409, "stale_whisper");
  }
  if (await overLaneLimit(t, ownerId, "own", config)) throw new AppError(429, "rate_limited");
  const queued = await queueRun(
    t,
    agent,
    conversationId,
    zeroCall ? covers : calls.at(-1)!,
    failed.timed !== null ? "human" : failed.triggered_by,
    callerOf(ownerId, ownerId),
    failed.asker_ids,
    calls,
    failed.origin_seq === null ? null : Number(failed.origin_seq),
  );

  // That it is its owner's own 重试 (`owner_retry`): the owner is there, so the system never tries it again by itself
  // (`scheduleAutoRetry`) — what bounds the attempts of one call across a manual 重试; a told reply's whisper, told again; and a
  // redraw (the owner's 重新生成) that failed, a redraw again (`redraw_seq`).
  // The owner now pays for the reply as their own, but this is still the failed reply for the writer.
  // Keep the parent even across another manual retry: its original row carries the single attempt.
  const again = await t.query<{ redraw_seq: string | null }>(
    `update agent_runs r set owner_retry = true, retry_of = $3, whisper_id = $2, redraw_seq = f.redraw_seq,
            timed = f.timed, triggered_by = case when f.timed is not null then 'timed' else r.triggered_by end
       from agent_runs f where r.id = $1 and f.id = $3 returning r.redraw_seq::text as redraw_seq`,
    [queued.run.id, failed.whisper_id, failed.id],
  );
  const redraws = again.rows[0]?.redraw_seq;
  return typeof redraws === "string" ? { ...queued, run: { ...queued.run, redraws: Number(redraws) } } : queued;
}

/** The notes of a picture that did not come after which its owner may ask for it again (重新生成): not `refused`, `vault` or `no_points`. */
const REDRAW_NOTES: ReadonlySet<string> = new Set(["not_made", "unavailable"]);

/**
 * Why a reply asked to draw a picture again could not draw now, by the reads its offer and its drawing make (agents/port-impl.ts
 * `drawRefusal`): the site does not draw (`pictures_off`), the Agent's model cannot use tools (`model_cannot_draw`) or has none
 * (`model_gone`), the drawing service is off for a while (`pictures_unavailable`: the site breaker). Null: it could.
 */
export type DrawRefusal = "pictures_off" | "model_cannot_draw" | "model_gone" | "pictures_unavailable";

/**
 * `POST …/pictures/redraw` `{seq}`: the owner's 重新生成 on the failed picture card of reply `seq` (docs/design/2026-12-08-picture-retry.md)
 * — the owner asks for the same picture again. A new reply of the Agent answering again the owner message `T` the reply drew for
 * (`pictureFor`): queued as the owner's 重试 is — the owner's own (`lane` `own`, the owner as caller), `T` its one call, `owner_retry`
 * (never tried again by the system on its own) — and `redraw_seq = T`: its tool may make the next attempt of `T`'s picture
 * (tools/image.ts), reserved, charged and limited as a first attempt is; its reply and picture come in a new message.
 * Checked in `retryRun`'s order, under the same locks (the conversation's row, a group's for write, then the Agent's): 404 unless `seq`
 * is a reply of the caller's own Agent in their Agent conversation or in a group they are a current member of with that Agent (a social
 * conversation's: never); 409 `agent_deleted` / `agent_paused`; 409 `busy_run` while the Agent has a reply queued or running there (never
 * two attempts in flight); 400 `invalid_request` when the reply carries no failed picture that may be asked for again (its note is not
 * `not_made` or `unavailable`, or says no message), when that message is not the owner's own, is from before the Agent's current stay
 * in the group, or the Agent has no model; 409 `nothing_to_retry` (the quiet answer) when a later reply drew for the same message, its
 * latest record may not be drawn again, or a new topic began after that message; 409 `model_gone` while its model is not there to call; 429 over the owner's own
 * `agentRunsPerMinute`.
 */
export async function redrawPicture(
  t: Tx,
  ownerId: string,
  conversationId: string,
  seq: number,
  config: RunLimits & Pick<Config, "siteModels">,
  canDraw: (t: Tx, agent: AgentRow & WithStanding) => Promise<DrawRefusal | null>,
): Promise<Announced> {
  const place = await runSitePlace(t, conversationId);
  if (place === "social") throw notFound();
  // Whose reply it is, read before any lock (the Agent's row is locked after the conversation's), then held under them.
  const of = await t.query<{ agent_id: string; body: MessageBody }>(
    "select sender_id as agent_id, body from messages where conversation_id = $1 and seq = $2 and kind = 'text' and sender_id is not null",
    [conversationId, seq],
  );
  const { agentId, joinedSeq } = await lockReplyAgent(t, ownerId, conversationId, place, of.rows[0]?.agent_id);
  // (Its standing with its row, as 重试 reads it: an external Agent draws nothing here — the 404 of a reply that is not one to redraw.)
  const agent = await lockAgent(t, agentId, conversationId, config.external?.standingSql);
  if (standingOf(agent, config.external) !== null) throw notFound();
  if (agent.deleted) throw new AppError(409, "agent_deleted");
  if (agent.paused) throw new AppError(409, "agent_paused");
  const active = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [agent.id, conversationId]);
  if (active.rowCount !== 0) throw new AppError(409, "busy_run");
  const body = of.rows[0]!.body;
  const note = body.pictureNote as { status?: unknown } | undefined;
  const drewFor = body.pictureFor;
  if (!canReply(agent) || typeof note?.status !== "string" || !REDRAW_NOTES.has(note.status) || typeof drewFor !== "number" || !Number.isSafeInteger(drewFor)) {
    throw new AppError(400, "invalid_request");
  }
  // The message drawn for: the owner's own, after the Agent joined (a group).
  const asked = await t.query("select 1 from messages where conversation_id = $1 and seq = $2 and sender_id = $3 and kind in ('text', 'file')", [conversationId, drewFor, ownerId]);
  if (asked.rowCount === 0 || (place === "group" && (joinedSeq === null || drewFor <= joinedSeq))) throw new AppError(400, "invalid_request");
  // The latest attempt only: a later reply that drew for the same message and shows a card (its picture, or its failed card) — or a record
  // that may not be drawn again — leaves nothing to do. A later one that drew nothing (a description held back, points short) does not:
  // the card is still the one to press (the page's rule too: data/viewmodel.js `latestAttempts`).
  // (Its picture: a reply that says what it drew for and carries no note of a picture not made — `postAsAgent` writes `pictureFor` with
  // a picture or with a note, never both and never with neither (conversation.ts: `pictureNote` only when no picture is carried,
  // `pictureFor` only with one of the two). Not "has an attachment": a reply may carry a file it wrote, `send_file`, beside either — one
  // that drew nothing and wrote a file has an `attachment` and no picture, and one with both has `attachments` and no `attachment`
  // (tests/send-file-redraw.test.ts).)
  const later = await t.query(
    `select 1 from messages
      where conversation_id = $1 and sender_id = $2 and seq > $3 and kind = 'text' and body -> 'pictureFor' = to_jsonb($4::bigint)
        and (not (body ? 'pictureNote') or body #>> '{pictureNote,status}' = any($5::text[]))
      limit 1`,
    [conversationId, agent.id, seq, drewFor, [...FAILED_PICTURE]],
  );
  if (later.rowCount !== 0) throw new AppError(409, "nothing_to_retry");
  const latest = await recordFor(t, { agentId: agent.id, conversationId, triggerSeq: drewFor });
  if (latest !== null && !REDRAWABLE.has(latest.state)) throw new AppError(409, "nothing_to_retry");
  if (await startedOver(t, place, agent.id, conversationId, drewFor)) throw new AppError(409, "nothing_to_retry");
  const route = await modelRouteOf(t, config, agent);
  if (route === null) throw new AppError(409, "model_gone");
  // Never a paid reply that cannot draw: what its offer and its drawing would read, asked now (`canDraw`: the port's).
  const refusal = await canDraw(t, agent);
  if (refusal !== null) throw new AppError(409, refusal);
  if (await overLaneLimit(t, ownerId, "own", config)) throw new AppError(429, "rate_limited");
  const queued = await queueRun(t, agent, conversationId, drewFor, "human", callerOf(ownerId, ownerId), [ownerId], [drewFor]);
  await t.query("update agent_runs set owner_retry = true, redraw_seq = $2 where id = $1", [queued.run.id, drewFor]);
  return { ...queued, run: { ...queued.run, redraws: drewFor } };
}

/**
 * THE verdict on the owner's 重试 of external run `failedId` — what `retryRun` queues and what `groupRuns` offers, from the same
 * statements: its rows (`asksOf`), the sequences of them that still stand (`standingSeqs`: THE rule), and — EACH SEQ ALONE (S4R fix round
 * 2, T2) — whether a later run of the Agent there asked it (`taken`, by its row: that seq is not retried here, its neighbours still are);
 * then THE evaluator
 * (`retryAsks`: the copy as the owner's act, `partition`). No rows (nothing recorded, an in-site run): `nothing_to_retry`.
 * A sequence that is a call that once WAITED (a 留言's lineage, S4R fix round 2, T1) is decided by S4's claim alone (`lineageOf`: the
 * seam's `claimForRetry` under the 重试's locks, its read-only `retryLineage` for `groupRuns`) — never by `taken`, which reasons about runs.
 */
async function externalRetry(
  q: Queryable,
  ownerId: string,
  failedId: string,
  standing: ExternalStanding,
  lineageOf: (seqs: readonly number[]) => Promise<ReadonlyMap<number, boolean>>,
): Promise<ReturnType<typeof retryAsks>> {
  const asks = (await asksOf(q, [failedId])).get(failedId) ?? [];
  if (asks.length === 0) return { refused: "nothing_to_retry" };
  // Which of its ROWS still stand: THE rule (`callRefusedSql`) asked of each row's own message — never of the run's `call_seqs`.
  const { rows: standingRows } = await q.query<{ seq: string; refused: boolean }>(
    `select k.seq::text as seq, ${callRefusedSql("m", "p", "r.agent_id", "bh.caller_id")} as refused
       from external_run_asks k
       join agent_runs r on r.id = k.run_id
       join messages m on m.conversation_id = k.conversation_id and m.seq = k.seq
       join principals p on p.id = m.sender_id
       left join agent_runs pr on p.kind = 'agent' and ${postingRun("m", "pr")}
       cross join lateral (select ${behindMessageSql("p", "pr")} as caller_id) bh
      where k.run_id = $1 and k.seq = any($2::bigint[])`,
    [failedId, asks.map((a) => a.seq)],
  );
  const standingNow = new Set(standingRows.filter((r) => !r.refused).map((r) => Number(r.seq)));
  // The calls that once waited: S4's claim decides each (T1).
  const lineage = await lineageOf(asks.map((a) => a.seq).filter((s) => standingNow.has(s)));
  const others = asks.map((a) => a.seq).filter((s) => !lineage.has(s));
  // S3's rule, PER SEQ (S4R fix round 2, T2): a later run of the Agent there ASKED this one (a row of it that did not leave it as a 留言)
  // — then it is that run's to answer, nothing of it to retry here. Its neighbours are decided alone: a call taken does not take the others.
  const taken =
    others.length === 0
      ? new Set<number>()
      : new Set(
          (
            await q.query<{ seq: string }>(
              `select distinct k.seq::text as seq from agent_runs f
                 join agent_runs x on x.agent_id = f.agent_id and x.conversation_id = f.conversation_id and x.purpose = 'reply' and x.id <> f.id
                  and (x.created_at, x.id) > (f.created_at, f.id)
                 join external_run_asks k on k.run_id = x.id and k.seq = any($2::bigint[])
                where f.id = $1 and not exists (select 1 from external_run_asks_left l where l.run_id = k.run_id and l.seq = k.seq)`,
              [failedId, others],
            )
          ).rows.map((r) => Number(r.seq)),
        );
  const eligible = new Set([...standingNow].filter((s) => lineage.get(s) ?? !taken.has(s)));
  return retryAsks(ownerId, asks, eligible, false, standing);
}

/**
 * `retryRun` for an external Agent's failed run (external Agents design §2.3, `owner_retry`), under the same locks, with `standing` its
 * Agent's now: the failed run's rows COPIED as the owner's act (`externalRetry`: refused `nothing_to_retry` or `owner_only` as it says;
 * a told reply or one nobody asked for is never an external Agent's). The new run asks exactly the copied sequences (`call_seqs`, the
 * pins), keeps the failed run's identity (caller and lane — never made the owner's own as an in-site 重试), its history (`covers_seq`: a
 * 重试 never reduces what the Agent is shown, a 重试 of a 重试 neither), and is linked to the chain's first run (`retry_of`: one chain,
 * counted once, `externalChainNominal`). Held to the owner's minute in its lane (`overLaneLimit`): 429 `rate_limited`.
 */
async function retryExternal(
  t: Tx,
  ownerId: string,
  conversationId: string,
  agent: AgentRow,
  standing: ExternalStanding,
  failed: FailedRun,
  covers: number,
  config: RunLimits,
): Promise<Announced> {
  if (failed.whisper_id !== null || failed.origin_seq !== null) throw new AppError(409, "nothing_to_retry");
  // S4R fix round 2, T1: each call of the run that once waited is CLAIMED by S4 (its lineage's current live row), per seq, before
  // anything is queued; the run asks only what was claimed, and the calls with no lineage S3's rule lets through. Nothing claimed and
  // nothing else: no run (the refusal rolls the claim back).
  const seam = seamOf(config);
  let claim: RetryClaim | null = null;
  const verdict = await externalRetry(t, ownerId, failed.id, standing, async (seqs) => (claim = await seam.claimForRetry(t, failed.id, agent, standing, seqs)).eligible);
  if ("refused" in verdict) throw new AppError(409, verdict.refused);
  const caller = verdict.asks[0]!.caller;
  if (await overLaneLimit(t, ownerId, caller.lane, config)) throw new AppError(429, "rate_limited");
  const calls = verdict.asks.map((a) => a.seq);
  const queued = await queueRun(t, agent, conversationId, covers, failed.triggered_by, caller, failed.asker_ids, calls, null);
  await t.query("update agent_runs set owner_retry = true, retry_of = (select coalesce(f.retry_of, f.id) from agent_runs f where f.id = $2) where id = $1", [queued.run.id, failed.id]);
  await writeAsks(t, queued.run.id, verdict.asks, "new");
  await (claim as RetryClaim | null)?.bind(queued.run.id);
  return queued;
}

/** Run `runId` as a 重试 reads it (`retryRun`), locked; null when there is none. */
async function failedRunOf(t: Tx, runId: string): Promise<FailedRun | null> {
  const { rows } = await t.query<FailedRun>(
    `select r.id, r.status, r.covers_seq::text as covers, r.triggered_by, r.asker_ids, r.whisper_id, r.error, r.origin_seq::text as origin_seq, r.route, r.timed,
            exists (select 1 from messages o where o.conversation_id = r.conversation_id and o.seq = r.origin_seq and o.removed_at is not null) as origin_gone,
            exists (select 1 from agent_runs x
                     where x.agent_id = r.agent_id and x.conversation_id = r.conversation_id and x.purpose = 'reply' and x.id <> r.id
                       and (x.created_at, x.id) > (r.created_at, r.id)
                       and (r.call_seqs is null or x.call_seqs is null or x.call_seqs && r.call_seqs
                            or (r.whisper_id is not null and x.whisper_id = r.whisper_id)
                            or (${originOnlySql("r")} and x.origin_seq = r.origin_seq))) as taken
       from agent_runs r where r.id = $1 and r.follow_up_of is null for update of r`,
    [runId],
  );
  return rows[0] ?? null;
}

/**
 * `POST …/runs/:runId/stop`: a queued run is stopped at once (it never reached a model: nothing to settle), and what waited behind
 * it is taken in the same transaction (`takeDeferred`); a running one is reported, so the caller can flag it for the worker working
 * on it, or release it when nobody here is (its end takes what waited); a finished one is left as it is. 404 unless the run is of the
 * caller's Agent conversation — or, in a group or a social conversation the caller is a current member of (whose row is locked first,
 * `lockForWrite`, as every writer of runs there does), one of the caller's Agents' runs there, or, in a person's chat with somebody else's
 * Agent, the answer to what that person asked (`askerSql`): any other run is the 404 of a run that does not exist.
 */
export async function stopRun(
  t: Tx,
  personId: string,
  conversationId: string,
  runId: string,
  config: RunLimits,
): Promise<StopResult> {
  // A group or a social conversation: the person is a current member there (its owner an observer in a social one), under its row.
  if ((await runSitePlace(t, conversationId)) !== "own") await lockForWrite(t, conversationId, personId);
  else if (!(await ownedAgentOf(t, personId, conversationId))) throw notFound();
  const theirs = `r.id = $1 and r.conversation_id = $2 and (r.owner_id = $3 or ${askerSql("r")} = $3) and r.purpose = 'reply'`;
  // The run's Agent row before the run's (the lock order): the stop of a queued run may take what waited behind it.
  // (A run that serves an errand is stopped by no one here: the 404 of a run that does not exist; its errand ends it, errands B4a.)
  const peek = (await t.query<{ agent_id: string }>(`select r.agent_id from agent_runs r where ${theirs} and r.errand_id is null`, [runId, conversationId, personId])).rows[0];
  if (!peek) throw notFound();
  const agent = await lockAgent(t, peek.agent_id, conversationId, config.external?.standingSql);
  const { rows } = await t.query<{ status: RunStatus; covers: string | null }>(
    `select r.status, r.covers_seq::text as covers from agent_runs r where ${theirs} for update of r`,
    [runId, conversationId, personId],
  );
  if (!rows[0]) throw notFound();
  return stopLockedRun(t, agent, conversationId, runId, rows[0], config);
}

export interface StopResult {
  stopped: Announced | null;
  running: boolean;
  next: Next;
}

/** Both the owner's stop and a recall have locked the conversation, Agent and run, in that order. */
async function stopLockedRun(
  t: Tx,
  agent: AgentRow,
  conversationId: string,
  runId: string,
  { status, covers }: { status: RunStatus; covers: string | null },
  config: RunLimits,
): Promise<StopResult> {
  if (status === "running") {
    // Kept in the row (`stop_asked`): an attempt that begins after this — the same, or the next after its admission held
    // it back — ends stopped (port-impl.ts `halted`), whatever this process's flags say.
    await t.query("update agent_runs set stop_asked = true where id = $1", [runId]);
    return { stopped: null, running: true, next: nextOf(null) };
  }
  // Stop can be pressed on the last streamed words while the post and settlement are crossing
  // the wire. Keep the successful post and its charge. The optional turn checks this bit again
  // under the same Agent lock, including when a different instance handled the button.
  if (status === "done") await t.query("update agent_runs set stop_asked = true where id = $1 and not stop_asked", [runId]);
  if (status !== "queued") return { stopped: null, running: false, next: nextOf(null) };
  const stopped = await t.query<RunRow>(`update agent_runs as r set status = 'stopped', finished_at = now() where r.id = $1 returning ${RUN_COLUMNS}`, [runId]);
  const ended = { ownerId: agent.ownerId, conversationId, run: toWireRun(stopped.rows[0]!) };
  return { stopped: ended, running: false, next: await takeDeferred(t, agent, conversationId, Number(covers ?? 0), config) };
}

/**
 * Most replies name their calls directly. The two kinds of social turn have empty call_seqs: an Agent group
 * records the lines it chose to answer (friends/groups.ts `GroupCause`, a person's line and those kept under it), and a pair's CONTINUE answers the last text, file or forward it saw, never an opener.
 * A group's inherited audience (group_cause.asked) still limits what a reply to another Agent may read.
 * A reply nobody asked for (and its owner's 重试 of one) has none either: it answers the message it was decided on, its origin
 * (origin.ts), so that message's recall stops it like a call's. A reminder come due answers every line it was set from (agents/timers;
 * `saidSeq`: a row written before all of them were kept).
 */
export const callsForRecall = `coalesce(${personLinesSql("r")}, case
  when r.friendship_id is not null and r.opener is null then array[
    (select max(f.seq) from messages f where f.conversation_id = r.conversation_id and f.seq <= r.covers_seq and f.kind in ('text', 'file', 'forward'))]
  when ${originOnlySql("r")} then array[r.origin_seq]
  when r.timed is not null then (select array_agg(s.seq::bigint) from jsonb_array_elements_text(coalesce(r.timed -> 'saidSeqs', jsonb_build_array(r.timed -> 'saidSeq'))) s (seq))
  else coalesce(r.call_seqs, array[r.covers_seq]) end)`;

/** A stopped stream normally posts its draft. A recall that won the conversation lock leaves nothing to answer. */
export async function stoppedByRecall(t: Tx, runId: string): Promise<boolean> {
  const { rows } = await t.query(
    `select 1 from agent_runs r join messages m on m.conversation_id = r.conversation_id and m.seq = any(${callsForRecall})
      where r.id = $1 and r.stop_asked and r.errand_id is null and m.body -> 'recalled' = 'true'::jsonb limit 1`, [runId],
  );
  return rows.length > 0;
}

/**
 * The failures shown for message `seq`, which was just recalled, closed as their owners close one (`dismissRun`): of each Agent there the
 * latest reply (what `GET …/run` and `…/runs` show), when it failed and no call of it stands any more (`standingSeqs`). The row keeps what
 * happened; every open page is told of a reply that ended without failing, which takes the red line and its 重试 away.
 */
async function closeFailures(t: Tx, conversationId: string, seq: number): Promise<Array<{ runId: string; result: StopResult }>> {
  const { rows } = await t.query<{ id: string; owner_id: string }>(
    `select r.id, r.owner_id from agent_runs r
      where r.conversation_id = $1 and r.purpose = 'reply' and r.errand_id is null and r.status = 'failed' and r.dismissed_at is null
        and $2::bigint = any(${callsForRecall})
        and not exists (select 1 from agent_runs x where x.agent_id = r.agent_id and x.conversation_id = r.conversation_id
                          and x.purpose = 'reply' and x.errand_id is null and (x.created_at, x.id) > (r.created_at, r.id))
      order by r.id for update of r`,
    [conversationId, seq],
  );
  const closed: Array<{ runId: string; result: StopResult }> = [];
  for (const { id, owner_id } of rows) {
    if ((await standingSeqs(t, id))?.length) continue;
    await t.query("update agent_runs set dismissed_at = now() where id = $1", [id]);
    closed.push({ runId: id, result: { stopped: { ownerId: owner_id, conversationId, run: { id, status: "stopped", retryable: false } }, running: false, next: nextOf(null) } });
  }
  return closed;
}

/**
 * The sender has recalled this message under the conversation lock, which also orders posts (including acknowledgements).
 * It can have called several Agents. Lock all their rows before any run row, then recheck the active runs in id order:
 * a worker may have claimed one in between. Only the call authorises this stop, never ownership of the Agent.
 * A reply that failed at it is closed with them (`closeFailures`).
 */
export async function recallCalls(t: Tx, conversationId: string, seq: number, config: RunLimits): Promise<Array<{ runId: string; result: StopResult }>> {
  const match = `r.conversation_id = $1 and r.purpose = 'reply' and r.errand_id is null and r.status in ('queued', 'running')
          and $2::bigint = any(${callsForRecall})
          and not exists (select 1 from messages m where m.conversation_id = r.conversation_id and m.sender_id = r.agent_id
                            and m.client_txn in (r.id::text, 'ack:' || r.id::text))`;
  const found = await t.query<{ agent_id: string }>(`select r.agent_id from agent_runs r where ${match} order by r.agent_id`, [conversationId, seq]);
  const agents = new Map<string, AgentRow>();
  for (const { agent_id } of found.rows) agents.set(agent_id, await lockAgent(t, agent_id, conversationId, config.external?.standingSql));
  const { rows } = await t.query<{
    id: string; agent_id: string; owner_id: string; status: RunStatus; covers: string | null; calls: string[] | null; producer: string;
  }>(
    `select r.id, r.agent_id, r.owner_id, r.status, r.covers_seq::text as covers, r.call_seqs::text[] as calls, r.producer
       from agent_runs r where ${match} and r.agent_id = any($3::uuid[]) order by r.id for update of r`,
    [conversationId, seq, [...agents.keys()]],
  );
  // A call waiting behind another reply must not turn into a fresh assignment when that reply ends.
  await dropWaiting(t, "r.conversation_id = $1 and r.message_seq = $2", [conversationId, seq]);
  const stops = await closeFailures(t, conversationId, seq);
  await lockAccounts(t, rows.filter(r => r.status === "queued").map(r => r.owner_id));
  for (const run of rows) {
    if (run.calls && run.calls.length > 1) {
      const left = await dropRefusedCalls(t, run.id, false, seq);
      if (left !== null) {
        // A later offer reads the external Agent's asks again.
        if (run.producer === "external") await leaveAsks(t, run.id, [seq]);
        continue;
      }
    }
    const result = await stopLockedRun(t, agents.get(run.agent_id)!, conversationId, run.id, run, config);
    stops.push({ runId: run.id, result });
  }
  return stops;
}

/**
 * The owner cleared their own conversation with an Agent up to `seq` (清空聊天记录): the failure of a reply to something they cleared is no
 * longer shown, as when they dismiss it. One that fails later is, whatever it was to answer. Nobody else reads that conversation's replies,
 * so nobody else is told less; a group's are left out reader by reader (`groupRunsIn`).
 */
export async function dismissCleared(q: Queryable, ownerId: string, conversationId: string, seq: number): Promise<void> {
  await q.query(
    `update agent_runs r set dismissed_at = now() from agent_conversations ac
      where ac.conversation_id = $1 and ac.owner_id = $2 and r.conversation_id = ac.conversation_id
        and r.status = 'failed' and r.dismissed_at is null and r.covers_seq <= $3`,
    [conversationId, ownerId, seq],
  );
}

/** A failure its owner dismissed in a group: the others are told its Agent's state again (`Hub.pushRunState`). */
export interface Dismissed {
  conversationId: string;
  runId: string;
}

/**
 * `POST …/runs/dismiss`: the latest run (in an Agent's own conversation, of those `GET …/run` shows: none serving an errand), if it
 * failed, is no longer shown by `GET …/run`. 404 unless the caller's. In a
 * group (`agentId` required; `ownAgentInGroup`): the latest run of that Agent there, also when the Agent has left the
 * group since; returns it when this dismissed it, so the other members can be told. Elsewhere `agentId` plays no part.
 */
export async function dismissRun(t: Tx, ownerId: string, conversationId: string, agentId: string | undefined): Promise<Dismissed | null> {
  if ((await runSitePlace(t, conversationId)) !== "own") {
    const own = await ownAgentInGroup(t, ownerId, conversationId, agentId);
    const { rows } = await t.query<{ id: string }>(
      `update agent_runs set dismissed_at = now()
        where id = (select id from agent_runs where agent_id = $1 and conversation_id = $2 and purpose = 'reply' order by created_at desc, id desc limit 1)
          and status = 'failed' and dismissed_at is null
        returning id`,
      [own.agentId, conversationId],
    );
    return rows[0] ? { conversationId, runId: rows[0].id } : null;
  }
  if (!(await ownedAgentOf(t, ownerId, conversationId))) throw notFound();
  await t.query(
    `update agent_runs set dismissed_at = now()
      where id = (select id from agent_runs where conversation_id = $1 and errand_id is null order by created_at desc, id desc limit 1)
        and status = 'failed' and dismissed_at is null`,
    [conversationId],
  );
  return null;
}
