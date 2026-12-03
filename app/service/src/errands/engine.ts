import type { EndedRuns } from "../agents/group-leave.ts";
import { lockActiveRuns, RUN_COLUMNS, toWireRun, type Announced, type RunRow } from "../agents/runs.ts";
import { nextSiteMidnight } from "../accounts/store.ts";
import { lockAgent, lockAgentsOf } from "../agents/store.ts";
import type { Config } from "../config.ts";
import { lockConversation } from "../conversations/store.ts";
import { AppError } from "../errors.ts";
import { classOfCall } from "../metering/admit.ts";
import { lockPots } from "../metering/wallet.ts";
import { resolveModel } from "../models/resolve.ts";
import type { RunEnd } from "../agents/runtime/port.ts";
import type { Tx } from "../db.ts";
import { BUILT, type Built, type QueueClamp } from "./basis.ts";
import { unreadInThread, unreportedSpeech } from "./loaders.ts";
import type { Route, RunEnded } from "./seams.ts";
import { addDelivery, cardVersion, countMessage, countRoute, endErrand, lineFor, lockErrand, owe, oweFinal, owedKey, queueSummary, queueTurn, requeueOnce, settleErrand, takeOwed } from "./store.ts";
import type { CounterChange, EndCause, ErrandRow, ErrandStep, Fuse, LineCode, Owed, QueuedTurn, ReportKind, RouteOutcome, RunErrand, Side } from "./types.ts";

/**
 * Errands (托办), lane B: the thread engine (docs/design/2026-11-28-errands-plan.md, B2b; v2 §3.3). Every function takes the caller's
 * transaction, which holds the run's conversation row, its Agent's and the errand's (the lock order: the errand before the run, L2);
 * none logs anything but counters.
 */

/**
 * What a run's end did to its errand, for after commit (the seam's own shape, `RunEnded`): the run it queued (owed or requeued; its
 * errand is `queued.errand.errandId`, which may be an OLDER errand of the same Agent there: `takeOwed`), and, when it ended the run's own
 * errand (`run.errandId`), what `endErrand` ended.
 */
export type RunEndedResult = Awaited<ReturnType<RunEnded>>;

/**
 * Why a run that ended `end` ends its errand at once (never tried again: plan T34, T37): its owner's money (`no_quota`), its Agent
 * paused or deleted, its model gone — or its model's context unable to hold what the run must be given whole (`context_too_small`: no
 * call was made, and a second try would find the same; fix round 2, ruling 3: an opening whose instruction does not fit whole). For an
 * opening (or an extension: the instruction is what must be given whole) that is `too_long`, its own cause and A's own line (integration
 * part 2, seam 5); for any other run it is the model's (`model`). Null for anything else.
 */
export function causeOf(end: RunEnd, step?: ErrandStep): EndCause | null {
  if (end.status === "failed" && end.error === "no_quota") return "money";
  if (end.status === "failed" && end.error === "context_too_small" && (step === "opening" || step === "extension")) return "too_long";
  if (end.status === "failed" && (end.error === "model_gone" || end.error === "context_too_small")) return "model";
  if (end.status === "cancelled" && end.error === "agent_paused") return "paused";
  if (end.status === "cancelled" && end.error === "agent_deleted") return "deleted";
  return null;
}

/** The marker that owes run `run` again: its own step (an opening's by the errand's attempt; a report's by its kind). */
export function owedOf(run: Pick<RunErrand, "step" | "report">, e: Pick<ErrandRow, "openingAttempt">): Owed {
  switch (run.step) {
    case "opening":
      return e.openingAttempt === 2 ? "rewrite" : "opening";
    case "report":
      return run.report ?? "final";
    default:
      return run.step;
  }
}

/** What a turn's post did to its errand (`postTurn`), for after commit: the turn's number, whether the thread settled, the run it queued. */
export interface TurnPosted {
  errandId: string;
  /** The turn's number on its side (its claim's `turn`): the counter's bucket (`errand_turns {n}`). */
  n: number;
  settled: boolean;
  queued: QueuedTurn | null;
  /** Milestone 2 (R3, D3): the thread finished at this post — its counts, for `errand_thread_turns` (numbers only). */
  thread?: ThreadTurns;
  /**
   * Milestone 2 (R4, carried K4; D2): the thread ENDED at this post because its next turn could not be paid (`stopForBudget`) — what
   * `endErrand` ended, for after commit. The posting run itself is not among the runs it marked (its post stands: the caller unmarks it).
   */
  ended?: EndedRuns | null;
}

// ---------- milestone 2, R3: routing at the post (D2), the far fuse (D3), consulting an owner (D4)

/**
 * How a thread finished at a post (R3): settled by a confident outcome, provisionally (D2), or by the far fuse (D3); or (R4, carried K4)
 * ended because its next turn could not be paid (`budget`, D2's pre-emption).
 */
export type ThreadOutcome = "done" | "provisional" | "fuse_turns" | "fuse_hours" | "budget";

/**
 * Milestone 2 (R4, carried K4; D2's pre-emption, §5): whether the thread's NEXT turn could be admitted now — for X's step, Y's answer
 * under B's number and A's share (the `AskerAdmissible` seam, S5's limits). `ok`, or the cause it would be refused for. Asked at X's post,
 * under its locks, after privacy and before the fuse: the post itself was admitted and may finish.
 */
export type NextAdmissible = (t: Tx, e: ErrandRow, now: Date) => Promise<"ok" | "asker_share" | "asker_turns">;
/** `errand_thread_turns {outcome, x, y}` (D3: every finished thread, numbers only): how, and each side's turns. */
export interface ThreadTurns {
  outcome: ThreadOutcome;
  x: number;
  y: number;
}

/**
 * What a turn's post is handed of its routing (R3): the route asked BEFORE the post's transaction (conversation.ts `routeBeforePost`,
 * through the `RouteChecks` seam), whether its run called `consult_owner` and was told `noted` (`consulted`: the port knows), and the hand
 * that tells B Y is asking (`asksYou`: B's `asks_you` line linked to the message's S seq — S2's `addAsksYou`, which the port passes).
 */
export interface RoutedPost {
  route: Route;
  consulted?: boolean;
  /** Required (fix round 1, finding 5): a routed post of Y's that consults never commits without B's line. */
  asksYou: (t: Tx, errandId: string, seq: number) => Promise<unknown>;
  /** R4, carried K4: the next turn's budget at the post (`NextAdmissible`); absent: not asked. */
  nextAdmissible?: NextAdmissible;
}

/** D2: a side's unanswered consultations that settle the thread provisionally. A rule of the design, not a configured number. */
export const CONSULTS_SETTLE = 2;

/** D2: the four confident outcomes (each resets `unsure_run`); the rest are unsure (bounded continuation). */
const CONFIDENT: ReadonlySet<RouteOutcome> = new Set(["reply", "owner", "done", "circles"]);

/** D2, D4: whether a post of this route consults its writer's owner — an `owner` outcome, J2's `consults`, or a `consult_owner` call. */
export const consults = (r: RoutedPost): boolean => r.route.outcome === "owner" || r.route.consults || r.consulted === true;

/**
 * D2 (R3): the counters a routed post writes IN ITS CLAIM (store.ts `claimTurn`): `unsure_run` reset by a confident outcome, + 1 by an
 * unsure one; the writer's side's unanswered consultations + 1 — once a message, however many things say so — and `consulting` that side.
 * (The writer's fuse is the claim's own.) Nothing else: the other side's count is answered only by its own owner (R4).
 */
export function routeCounters(r: RoutedPost, side: Side): Omit<CounterChange, "fuse"> {
  const asks = consults(r);
  return { unsure: CONFIDENT.has(r.route.outcome) ? "reset" : "add", ...(asks ? { consults: { [side]: "add" as const }, consulting: side } : {}) };
}

/** D3: the far fuse is reached — either side's counted acts at `turnsPerSide` (the cap, once steps are built). */
export const fuseReached = (e: Pick<ErrandRow, "initiatorFuse" | "targetFuse">, cap: number): boolean => e.initiatorFuse >= cap || e.targetFuse >= cap;

/** D3: `lifetimeHours` (72) from `opened_at` have passed on this clock (the caller reads it after its last lock). */
export const pastLifetime = (e: Pick<ErrandRow, "openedAt">, lifetimeHours: number, now = Date.now()): boolean =>
  e.openedAt !== null && e.openedAt.getTime() + lifetimeHours * 3_600_000 <= now;

/**
 * D3 at the queue's and the admission's statements (R3; for the port's `ADMITTED` and the sweep — their writers wire it): SQL on errands
 * row `e`, the fuse not reached and the 72 hours not passed, `cap` and `hours` parameter references (`$n::int`).
 */
/**
 * D3 (R4, carried K4): which far fuse an open thread has met — 72 hours from `opened_at` first (on `now`, read by the caller after its last
 * lock), then either side's counted acts at `cap` — or null. What the admission, the queue and the post settle with (`settleAtPost`).
 */
export const fuseMet = (e: Pick<ErrandRow, "openedAt" | "initiatorFuse" | "targetFuse">, cap: number, lifetimeHours: number, now = Date.now()): "fuse_hours" | "fuse_turns" | null =>
  pastLifetime(e, lifetimeHours, now) ? "fuse_hours" : fuseReached(e, cap) ? "fuse_turns" : null;

export const fuseOpenSql = (cap: string, hours: string): string =>
  `(e.initiator_fuse < ${cap} and e.target_fuse < ${cap} and (e.opened_at is null or e.opened_at + make_interval(hours => ${hours}) > clock_timestamp()))`;

/**
 * R3 (D2, D3): an open thread finishes `how` at a post, in the post's transaction (the caller holds S's row, both Agents' and the errand's):
 * settled (`settleErrand`: `done`, `end_seq` frozen, listening; `provisional` and `fuse` recorded for the cards) and X's final owed at the
 * frozen endpoint and queued when X has no run in S (`oweFinals`). Its counts for `errand_thread_turns`. Null when it no longer settles.
 */
export async function settleAtPost(
  t: Tx,
  e: Pick<ErrandRow, "id" | "initiatorTurns" | "targetTurns" | "ownerId" | "targetOwnerId">,
  how: ThreadOutcome,
  config: { errands: { lifetimeHours: number } },
  clamp: QueueClamp,
): Promise<{ queued: QueuedTurn | null; thread: ThreadTurns } | null> {
  const fuse: Fuse | undefined = how === "fuse_turns" ? "turns" : how === "fuse_hours" ? "hours" : undefined;
  const settled = await settleErrand(t, e.id, config.errands.lifetimeHours, { provisional: how === "provisional", ...(fuse ? { fuse } : {}) });
  if (!settled) return null;
  // Fix round 1, finding 4 (D2, D3: "both finals owed"; D12: one final per owner): Y's final is owed in this commit too, at the same frozen
  // endpoint, across owners only (a same-owner thread has X's alone). Never run before R5 (store.ts `LIFTED_RUNNABLE`): it stays owed, and a
  // crash right after this commit still leaves it for the sweep.
  if (e.ownerId !== e.targetOwnerId) await oweFinal(t, e.id, "target");
  return { queued: await oweFinals(t, e.id, clamp), thread: { outcome: how, x: e.initiatorTurns, y: e.targetTurns } };
}

/**
 * R4, carried K4 (D2's pre-emption, §5: "the thread ends with `share_self` / `stopped_b`, never mid-answer"): an open thread whose next
 * turn — Y's answer, under B's number and A's share — could not be admitted ends at the post that found it, in the post's transaction
 * (the caller holds S's row, both Agents' and the errand's): `unavailable` with that cause (`endErrand`, `end_seq` frozen; A's line
 * `share_self`), B told `stopped_b`, and both finals owed at the frozen endpoint (D12: one per owner, admitted on an ended errand; Y's never
 * run before R5) — X's queued when X has no run in S. Null when it no longer ends.
 */
export async function stopForBudget(
  t: Tx,
  e: ErrandRow,
  cause: "asker_share" | "asker_turns",
  clamp: QueueClamp,
): Promise<{ queued: QueuedTurn | null; ended: EndedRuns | null; thread: ThreadTurns } | null> {
  const ended = await endErrand(t, e.id, "unavailable", { cause, line: "share_self" });
  if (ended === null) return null;
  await addDelivery(t, { errandId: e.id, ownerId: e.targetOwnerId, agentId: e.targetId, kind: "line", code: "stopped_b" });
  if (e.ownerId !== e.targetOwnerId) await oweFinal(t, e.id, "target");
  return { queued: await oweFinals(t, e.id, clamp), ended, thread: { outcome: "budget", x: e.initiatorTurns, y: e.targetTurns } };
}

/**
 * A turn's post (plan B7a; v2 §3.3), in the post's transaction, right after its message was stored under its claim (`claimTurn`, which
 * found its row): the caller holds S's row, both Agents' rows (`lockAgentsOf`) and the errand's. When both sides have reached
 * `turnsPerSide` the thread settles (`settleErrand`: `done`, listening until `lifetimeHours` after it opened) and X's final report is owed
 * and taken at once (`queueTurn(initiator, 'final')`: queued in this transaction when X has no run in S, else left as the marker for that
 * run's end). No routing check is ever asked at the cap. Under the cap nothing is queued here: what follows a turn under the cap is
 * routing (B7b, M2) — at M1 `turnsPerSide` is 1 and both sides are at their cap after Y's answer. Y's own report (B9y, M2) is not owed.
 *
 * Milestone 2, R3 (D2, D3, D4), once steps are built (`clamp.built`; clamped none of this is read, milestone 1's statements exactly). The
 * claim has already counted the post on its side's fuse and, with `routed`, written the route's counters (`routeCounters`). Then the first
 * that applies (D2's pre-emption: an End, privacy and the budget were met before the claim):
 *   1. the far fuse — either side's counted acts at `turnsPerSide` → settled `fuse_turns` (with or without a route: D3 is no routing);
 *   2. consultations — either side's at `CONSULTS_SETTLE` → settled provisionally;
 *   3. the grace — `unsure_run` at `routeGrace` + 2 → settled provisionally;
 *   4. a confident `done` or `circles` → settled;
 *   5. otherwise the thread goes on: the writer's owner consulted when the post consults (Y: B's `asks_you` at the message's seq, `seq`,
 *      through `routed.asksYou`; X: an interim report owed, taken at X's run's end), and the other side's turn queued (`queueTurn`).
 * Each settling owes X's final at the frozen endpoint (`settleAtPost`) and hands back the thread's counts (`thread`).
 */
export async function postTurn(
  t: Tx,
  claim: { errandId: string; turn: number; side?: Side },
  config: { errands: { turnsPerSide: number; lifetimeHours: number; routeGrace?: number } },
  clamp: QueueClamp = {},
  routed?: RoutedPost & { seq: number; budget?: "asker_share" | "asker_turns" },
): Promise<TurnPosted> {
  const e = await lockErrand(t, claim.errandId);
  const posted: TurnPosted = { errandId: claim.errandId, n: claim.turn, settled: false, queued: null };
  if (!e || e.state !== "open") return posted;
  const cap = config.errands.turnsPerSide;
  if (reportsBuilt(clamp.built)) {
    // R4, carried K4 (D2's pre-emption: privacy → budget → the fuse): the post's next turn could not be paid (found under the post's locks,
    // `NextAdmissible`) — this post, admitted, stands; the thread ends here with the budget's sentence, before the fuse is read.
    if (routed?.budget !== undefined && claim.side !== undefined) {
      const stopped = await stopForBudget(t, e, routed.budget, clamp);
      return stopped === null ? posted : { ...posted, queued: stopped.queued, ended: stopped.ended, thread: stopped.thread };
    }
    const routing = routed !== undefined && claim.side !== undefined ? routed : undefined;
    const grace = config.errands.routeGrace;
    if (routing !== undefined && grace === undefined) throw new Error("errands: a routed post needs ERRANDS.routeGrace");
    // (R4, carried K4: the 72 hours at the queue too — no turn is queued past them.)
    const how: ThreadOutcome | null = fuseMet(e, cap, config.errands.lifetimeHours) !== null
      ? fuseMet(e, cap, config.errands.lifetimeHours)
      : routing === undefined
        ? null
        : e.initiatorConsults >= CONSULTS_SETTLE || e.targetConsults >= CONSULTS_SETTLE
          ? "provisional"
          : e.unsureRun >= grace! + 2
            ? "provisional"
            : routing.route.outcome === "done" || routing.route.outcome === "circles"
              ? "done"
              : null;
    if (how !== null) {
      const done = await settleAtPost(t, e, how, config, clamp);
      if (done === null) return posted;
      return { ...posted, settled: true, queued: done.queued, thread: done.thread };
    }
    if (routing !== undefined && claim.side !== undefined) {
      const side = claim.side;
      if (consults(routing)) {
        if (side === "target") await routing.asksYou(t, e.id, routing.seq);
        else await owe(t, e.id, "initiator", "interim", { keep: true, ...clamp });
      }
      const other: Side = side === "initiator" ? "target" : "initiator";
      if (e.nextSide === other && e.conversationId !== null) {
        const otherAgent = other === "target" ? e.targetId : e.initiatorId;
        const unavail = await endIfUnavailable(t, e, other, otherAgent, clamp);
        if (unavail !== null) {
          posted.ended = unavail.ended;
          posted.queued = unavail.queued;
          return posted;
        }
        // Fix round 1, finding 5: the other side's turn is owed BESIDE what it owes (`keep`), never in place of it — X's interim owed by
        // its consultation and not yet taken (its run not ended when Y's answer posts) is not replaced by the higher-ranked step.
        await owe(t, e.id, other, other === "target" ? "answer" : "step", { keep: true, ...clamp });
        posted.queued = await takeOwed(t, { agentId: otherAgent, conversationId: e.conversationId }, clamp);
      }
      return posted;
    }
  }
  if (e.initiatorTurns < cap || e.targetTurns < cap) return posted;
  posted.settled = await settleErrand(t, e.id, config.errands.lifetimeHours);
  if (!posted.settled) return posted;
  // Milestone 2 (R1, D12): the final is an obligation fixed to the endpoint the settling froze (`oweFinals`), so a final queued later
  // still covers exactly the thread to `end_seq`. Clamped (milestone 1), the final owed as before.
  if (reportsBuilt(clamp.built)) {
    posted.queued = await oweFinals(t, e.id, clamp);
    return posted;
  }
  const queued = await queueTurn(t, e.id, "initiator", "final");
  posted.queued = queued === "deferred" ? null : queued;
  return posted;
}

// ---------- milestone 2, R4: owners in S (D10) and the resets of D2

/**
 * D2's resets (R4) as one counter change (store.ts `countRoute`), by what happened:
 *  - an OWNER's message in S on `side` (`{ owner: side }`): `unsure_run` → 0, that side's unanswered consultations answered (B's words
 *    answer Y's, A's X's) and `consulting` cleared when it was that side; the other side's consultations stand (the other owner's words
 *    answer nothing of them). The same owner (`{ owner: "initiator", same: true }`) is both sides' owner: both answered;
 *  - an EXTENSION's post (`{ extension: true }`): `unsure_run` → 0, X's consultations answered (A answered), `consulting` cleared only when
 *    it was `'initiator'` (never B's `'target'`), counted on X's fuse (D3: an extension counts only toward the fuse). Note (R4 review 7):
 *    store.ts `postExtension` ALREADY performs these writes in the extension post's commit — R7 / S3 must call `postExtension` alone and
 *    must NOT also call `countRoute(t, id, resetsBy({ extension: true }))` (which would count the extension twice);
 * and nothing else resets (an interim, a search, a regeneration, a lost turn requeued, `consults` alone, a vault answer, the day turning).
 * The owner's message's own count (`*_turns`, `*_fuse`) is `countMessage`'s, not this.
 */
export function resetsBy(what: { owner: Side; same?: boolean; consulting?: Side | null } | { extension: true; consulting?: Side | null }): CounterChange {
  if ("extension" in what) {
    return { unsure: "reset", consults: { initiator: "reset" }, fuse: "initiator", ...(what.consulting === "initiator" ? { consulting: null } : {}) };
  }
  if (what.same === true) return { unsure: "reset", consults: { initiator: "reset", target: "reset" }, consulting: null };
  return { unsure: "reset", consults: { [what.owner]: "reset" }, ...(what.consulting === what.owner ? { consulting: null } : {}) };
}

/**
 * R4 review 6: availability check before queueing a turn for `side`'s Agent `agentId` (paused, deleted, or disabled — read under the
 * caller's Agent lock). If unavailable, ends the errand with the matching cause (`unavailable` paused/deleted or `declined` for disabled),
 * owes the other side's final (`oweFinals` when target is unavailable; `oweFinal(target)` when cross-owner initiator is unavailable), and
 * returns `{ ended, queued }`; null when `agentId` is available.
 */
async function endIfUnavailable(
  t: Tx,
  e: Pick<ErrandRow, "id" | "ownerId" | "targetOwnerId">,
  side: Side,
  agentId: string,
  clamp: QueueClamp,
): Promise<{ ended: EndedRuns; queued: QueuedTurn | null } | null> {
  const ag = (
    await t.query<{ paused: boolean; deleted: boolean; disabled: boolean }>(
      "select paused, deleted_at is not null as deleted, disabled_at is not null as disabled from agents where principal_id = $1",
      [agentId],
    )
  ).rows[0];
  if (ag && !ag.deleted && !ag.paused && !ag.disabled) return null;
  const ended =
    !ag || ag.deleted
      ? await endErrand(t, e.id, "unavailable", { cause: "deleted", side })
      : ag.disabled
        ? await endErrand(t, e.id, "declined", { side })
        : await endErrand(t, e.id, "unavailable", { cause: "paused", side });
  if (ended === null) return null;
  // (R4 re-review 2) X's final is owed whichever side cannot go on — as every other ending owes it (`stopForBudget`, `settleAtPost`): an
  // unavailable X's final is refused at its admission with that cause recorded, which is what lets A ask for the summary once X is back.
  if (side === "initiator" && e.ownerId !== e.targetOwnerId) await oweFinal(t, e.id, "target");
  const queued = await oweFinals(t, e.id, clamp);
  return { ended, queued };
}

/** What an owner's message did to an open thread (`ownerInThread`), for after commit. */
export interface OwnerSpoke {
  /** The turn queued for the side that acts next (announced), or null. */
  queued: QueuedTurn | null;
  /** Obsolete queued runs of this errand cancelled by a fuse settling or unavailability ending here (announced). */
  cancelled: Announced[];
  /** The other side's stale running turn, interrupted (`owner_spoke`), or an obsolete running turn interrupted on settling/ending: its calls to be abandoned. */
  stopped: string[];
  /** The thread finished here at a fuse: its counts (`errand_thread_turns`). */
  thread?: ThreadTurns;
}

/**
 * D10 (R4): an OWNER's message in S while an errand there is `open`, in the send's transaction (it holds S's row and both Agents'; the
 * caller's interjection has already stopped the owner's own Agents' runs — runs.ts `interjection`, which owes again only a turn of the side
 * that acts next). Once steps are built (clamped: null, nothing read — milestone 1's interjection alone):
 *  1. the message counts ONCE on its owner's side (`countMessage`: `*_turns`, `*_fuse`, `thread_seq`) and the turn passes to the other
 *     side (`next_side`); the same owner's counts on the initiator's side and wakes Y (`next_side` target). D2's resets with it (`resetsBy`);
 *  2. the side that must act next cannot — either side at the fuse, or the 72 hours — → the thread settles with that fuse
 *     (`settleAtPost`: both finals owed), nothing queued;
 *  3. the other side's queued turn reads the owner's words (its `covers_seq` refreshed to the message); its running turn read S before
 *     them (stale) → interrupted (`owner_spoke`: its end queues its successor, free — an owner's words never cost the thread its retry);
 *  4. with no turn of the next side active, its turn is owed and queued (`queueTurn`; owed, when that Agent has another run in S).
 * Null when S holds no open errand, or the writer is neither owner. Takes the errand's row before any run's (L2).
 */
export async function ownerInThread(
  t: Tx,
  conversationId: string,
  senderId: string,
  seq: number,
  config: { errands: { lifetimeHours: number } },
  clamp: QueueClamp,
): Promise<OwnerSpoke | null> {
  if (!reportsBuilt(clamp.built)) return null;
  const open = await t.query<{ id: string }>("select id from errands where conversation_id = $1 and state = 'open' order by created_at desc, id desc limit 1", [conversationId]);
  const id = open.rows[0]?.id;
  if (id === undefined) return null;
  const e = await lockErrand(t, id);
  if (!e || e.state !== "open" || e.conversationId !== conversationId) return null;
  const same = e.ownerId === e.targetOwnerId;
  const side: Side | null = senderId === e.ownerId ? "initiator" : senderId === e.targetOwnerId ? "target" : null;
  if (side === null) return null;
  const next: Side = side === "initiator" ? "target" : "initiator";
  await countMessage(t, e.id, side, next);
  // R4 review 5: the owner's message is this side's act — remove any superseded turn obligation of this side (e.g. X's step owed behind
  // an interim when A speaks) so it cannot suppress the interim or be queued after the turn passed.
  await t.query("delete from errand_owed where errand_id = $1 and side = $2 and kind = $3", [e.id, side, side === "initiator" ? "step" : "answer"]);
  await countRoute(t, e.id, resetsBy({ owner: side, same, consulting: e.consulting }));
  const now = (await lockErrand(t, e.id))!;
  const fuse = fuseMet(now, clamp.turnsPerSide ?? 1, config.errands.lifetimeHours);
  if (fuse !== null) {
    // R4 review 6: cancel queued obsolete turns/interims/extensions and interrupt running ones BEFORE `settleAtPost` calls `oweFinals`,
    // so an obsolete queued step cannot occupy X's final-report slot.
    const obsolete = await lockActiveRuns(
      t,
      "r.errand_id = $1 and (r.errand_step in ('step', 'answer', 'extension') or (r.errand_step = 'report' and r.errand_report = 'interim'))",
      [e.id],
    );
    const cancelledRows = await t.query<RunRow & { owner_id: string; conversation_id: string }>(
      `update agent_runs as r set status = 'cancelled', error = 'errand_ended', finished_at = now()
        where r.id = any($1::uuid[]) and r.status = 'queued'
        returning ${RUN_COLUMNS}, r.owner_id, r.conversation_id`,
      [obsolete],
    );
    const interruptedRows = await t.query<{ id: string }>(
      "update agent_runs set interrupted = coalesce(interrupted, 'errand_ended') where id = any($1::uuid[]) and status = 'running' returning id",
      [obsolete],
    );
    const settled = await settleAtPost(t, now, fuse, config, clamp);
    return {
      queued: settled?.queued ?? null,
      cancelled: cancelledRows.rows.map((r) => ({ ownerId: r.owner_id, conversationId: r.conversation_id, run: toWireRun(r) })),
      stopped: interruptedRows.rows.map((r) => r.id),
      ...(settled ? { thread: settled.thread } : {}),
    };
  }
  const agent = next === "initiator" ? now.initiatorId : now.targetId;
  // R4 review 6: availability check before touching or queueing the next side's turn — a paused/deleted/disabled Y (or X) is never queued.
  const unavail = await endIfUnavailable(t, now, next, agent, clamp);
  if (unavail !== null) return { queued: unavail.queued, cancelled: unavail.ended.cancelled, stopped: unavail.ended.running };
  const ids = await lockActiveRuns(t, "r.errand_id = $1 and r.agent_id = $2 and r.errand_step in ('step', 'answer')", [e.id, agent]);
  await t.query(
    `update agent_runs set covers_seq = $2, call_seqs = case when call_seqs = array[covers_seq] then array[$2::bigint] else call_seqs end
      where id = any($1::uuid[]) and status = 'queued' and covers_seq < $2`,
    [ids, seq],
  );
  const stale = await t.query<{ id: string }>(
    "update agent_runs set interrupted = coalesce(interrupted, 'owner_spoke') where id = any($1::uuid[]) and status = 'running' returning id",
    [ids],
  );
  const stopped = stale.rows.map((r) => r.id);
  if (ids.length > 0) return { queued: null, cancelled: [], stopped };
  const q = await queueTurn(t, e.id, next, next === "target" ? "answer" : "step", clamp);
  return { queued: q === "deferred" ? null : q, cancelled: [], stopped };
}

/**
 * Milestone 2 (R1): whether X's reports go by obligation (D12: finals fixed to the frozen endpoint and admitted after an ending, read
 * whole in pages with a running summary, a refusal recorded, retries per obligation) — with X's step (basis.ts `STEPS_BUILT`, or the
 * `built` dependency a lane test lifts). False until I3's flip: milestone 1's reports, unchanged.
 */
export const reportsBuilt = (built?: Built): boolean => (built ?? BUILT).steps;

/**
 * Milestone 2 (R1, D12): after an ending or a settling (`end_seq` frozen; the caller holds S's row, L3, and the errand's), X's final owed
 * by obligation (`oweFinal`: at `end_seq`, once, never after X's final is written) and queued when X has no run in S (`takeOwed`, under
 * `clamp`). Only an errand that opened (a thread to report) and only once reports are built (`reportsBuilt`): clamped it writes nothing
 * (milestone 1 owes no final after an ending). Y's final (R5) is not owed here yet. The run it queued, or null.
 */
export async function oweFinals(t: Tx, errandId: string, clamp: QueueClamp = {}): Promise<QueuedTurn | null> {
  if (!reportsBuilt(clamp.built)) return null;
  const e = await lockErrand(t, errandId);
  if (!e || e.conversationId === null || e.openedAt === null) return null;
  // Fix round 1, finding 9: a final of X's already queued or running for this errand (it took the obligation as it was queued) is that
  // obligation — owed again beside it, it would run a second paid call whose report the one-final rule then drops.
  const active = await t.query(
    "select 1 from agent_runs where errand_id = $1 and agent_id = $2 and errand_step = 'report' and errand_report = 'final' and status in ('queued', 'running') limit 1",
    [e.id, e.initiatorId],
  );
  if ((active.rowCount ?? 0) > 0) return null;
  await oweFinal(t, e.id, "initiator");
  return takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId }, clamp);
}

/**
 * A message written in S while a `done` errand there listens (plan B8a; v2 §3.5), in the message's own transaction, under S's row: null
 * when S holds no such errand (`listening_until` ahead) — the caller goes on as before (the owner's interjection). Otherwise both Agents'
 * rows are locked (`lockAgentsOf`), then the listening errand's (the newest, should there be more), and the message is a late one: its
 * writer's side is the side whose owner wrote it (an owner of both sides — the same owner's errand — is no one's other side: nothing),
 * and the OTHER side is owed a `late` report (`queueTurn`: queued at once when that Agent has no run in S, else the marker for its run's
 * end) only while that side's late reports — written (`<side>_late`), queued or running, and the marker if it is `late` — are under
 * `lateReports`. At M1 only X reports: a message of A's side owes nothing (Y's reports are B9y, M2). It queues no turn, stops nothing
 * and is counted nowhere. `{ queued }`: the run it queued (null when owed, capped, or nothing).
 */
export async function lateMessage(
  t: Tx,
  conversationId: string,
  senderId: string,
  config: { errands: { lateReports: number } },
  clamp: QueueClamp = {},
): Promise<{ queued: QueuedTurn | null } | null> {
  const listening = await t.query<{ id: string }>(
    "select id from errands where conversation_id = $1 and state = 'done' and listening_until > now() order by created_at desc, id desc limit 1",
    [conversationId],
  );
  const found = listening.rows[0];
  if (found === undefined) return null;
  const id = found.id;
  await lockAgentsOf(t, conversationId);
  const e = await lockErrand(t, id);
  // Still listening, compared in PostgreSQL at full precision (fix round 2, ruling 4: never through a millisecond `Date`).
  const still = e ? (await t.query<{ on: boolean }>("select coalesce(listening_until > now(), false) as on from errands where id = $1", [id])).rows[0]?.on === true : false;
  if (!e || e.state !== "done" || e.conversationId !== conversationId || !still) return { queued: null };
  const writer: Side | null = e.ownerId === e.targetOwnerId ? null : senderId === e.ownerId ? "initiator" : senderId === e.targetOwnerId ? "target" : null;
  // At M1 only the initiator writes reports: only a message of the target's side owes one.
  if (writer !== "target") return { queued: null };
  // Fix round 3, ruling 2: the count and the marker in ONE statement, each late report counted once. Written (`initiator_late`, raised with
  // the report's row) + X's late runs queued or running that have NOT written their row yet (a row of this errand's late kind made since
  // the run began — the store's `reportWritten` rule: a run whose row stands is no longer counted beside it) + the marker when it already
  // owes a late one (which then covers this message too: its run reads S as it is when queued). Under the cap the marker is set (kept when
  // it owes more: a final, queued after this message, reads it). The report run's post takes this errand's row before its row is written,
  // as this transaction holds it: the two never see each other half done.
  // R1S: once reports go by obligation, a message with nothing a report could relay (a file without a caption) owes nothing — a late one
  // owed for it would only end with nothing to tell.
  if (reportsBuilt(clamp.built) && !(await unreportedSpeech(t, e.id, null))) return { queued: null };
  if (!(await oweLate(t, e, config, clamp))) return { queued: null };
  // Queued at once when X has no run in S, else left for that run's end.
  return { queued: await takeOwed(t, { agentId: e.initiatorId, conversationId }, clamp) };
}

/**
 * Fix round 3, ruling 2 (`lateMessage`'s statement): X's late report owed under the cap, each late report counted once. Whether it is.
 * Milestone 2 (R1; fix round 1, finding 6), once reports go by obligation (`clamp`'s `built`): a REFUSED final (D12: waiting for its
 * owner's press) does not keep the late one from being owed beside it — it covers only to `end_seq`, the late one what came after — and a
 * late message past the cap says so to A once (`late_spent`, §4), instead of nothing.
 */
async function oweLate(t: Tx, e: ErrandRow, config: { errands: { lateReports: number } }, clamp: QueueClamp = {}): Promise<boolean> {
  if (!reportsBuilt(clamp.built)) return oweLateM1(t, e.id, config);
  // Fix round 2 (findings 3, 5, 6): the late one is owed BESIDE whatever else X owes — a final by obligation covers only to `end_seq`, the
  // late one what came after, so a final owed and then refused never takes B's later words with it.
  // R1S (migration 082's trigger): a late obligation is FIXED to S's last seq as it is owed (`upto_seq`: under S's row, the message that
  // owes it is the last), and that endpoint never moves. While one stands unrefused (or a late ticket of X's runs or waits), this message
  // is past its endpoint: it is owed when that one is discharged (S2), never merged into it. R2S: a late one REFUSED stands too until its
  // line is stored in A's chat — its discharge then derives these words (deliver.ts `storeDelivery`); only once it is discharged (out of
  // `errand_owed`, never deleted) is a new obligation owed for words past it.
  // (Only the ROW: a ticket is never the obligation once reports go by obligation — one cancelled in this transaction, a pause's, must not
  // keep these words from being owed.)
  const pending = await t.query("select 1 from errand_owed o where o.errand_id = $1 and o.side = 'initiator' and o.kind = 'late'", [e.id]);
  if ((pending.rowCount ?? 0) > 0) return true;
  const under = await t.query("select 1 from errands where id = $1 and state in ('open', 'done') and initiator_late < $2", [e.id, config.errands.lateReports]);
  if ((under.rowCount ?? 0) > 0) {
    await t.query(
      `insert into errand_owed (errand_id, side, kind, revision, upto_seq)
       select e.id, 'initiator', 'late', e.revision, (select coalesce(max(m.seq), 0) from messages m where m.conversation_id = e.conversation_id)
         from errands e where e.id = $1`,
      [e.id],
    );
    return true;
  }
  await addDelivery(t, { errandId: e.id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: "late_spent" });
  return false;
}

/**
 * R1S (S2): what re-deriving a late report after a discharge needs — the cap (`lateReports`) and the clamp. A caller without the
 * configuration (a test's pause) passes none: the cap is then 0, so B's words past the endpoint are TOLD (`late_spent`), never owed beyond
 * a cap nobody gave.
 */
export interface LateCtx {
  config?: { errands: { lateReports: number } };
  clamp?: QueueClamp;
}

/**
 * R1S (S2: late obligations are derived, never merged): right after a late obligation of errand `e` was DISCHARGED — its report posted, or
 * refused with its line — in that transaction: whether B's words past `after` (its endpoint) are still unreported (loaders.ts
 * `unreportedSpeech`: past what the reports cover too, written while the thread listened), and if so a NEW late obligation for them, fixed
 * to S's last seq, under the cap (`oweLate`; past it, `late_spent` told). A failed late merged with a newer one can never lose the newer
 * words: no late's endpoint ever moves (migration 082's trigger), and whatever lies past a discharged one is owed again here. Nothing is
 * queued here (the caller's run end, the next claim or the sweep queues it). Only once reports go by obligation, on a `done` errand. True
 * iff a late one is owed now.
 */
export async function deriveLate(t: Tx, e: ErrandRow, after: number, late: LateCtx = {}): Promise<boolean> {
  const clamp = late.clamp ?? {};
  if (!reportsBuilt(clamp.built)) return false;
  const now = await lockErrand(t, e.id);
  if (!now || now.state !== "done" || now.conversationId === null) return false;
  if (!(await unreportedSpeech(t, e.id, after))) return false;
  return oweLate(t, now, late.config ?? { errands: { lateReports: 0 } }, clamp);
}

/** Milestone 1's `oweLate` statement, exactly. */
async function oweLateM1(t: Tx, errandId: string, config: { errands: { lateReports: number } }): Promise<boolean> {
  const owed = await t.query(
    // (`late` ranks below every other obligation in the store's `owe`: one owed there stays, and no `late` is added beside it. 082: the
    // obligation is an `errand_owed` row; the errand's row is taken as the marker's `update` took it.)
    `with e as (
       select e.id, e.revision from errands e
        where e.id = $1 and e.state in ('open', 'done')
          and e.initiator_late
              + (select count(*) from agent_runs r
                  where r.errand_id = e.id and r.agent_id = e.initiator_id and r.errand_step = 'report' and r.errand_report = 'late'
                    and r.status in ('queued', 'running')
                    and not exists (select 1 from errand_reports p
                                     where p.errand_id = e.id and p.side = 'initiator' and p.kind = 'late' and p.created_at >= r.started_at))
              + (case when exists (select 1 from errand_owed o where o.errand_id = e.id and o.side = 'initiator' and o.kind = 'late') then 1 else 0 end) < $2
        for update),
     owed as (insert into errand_owed (errand_id, side, kind, revision)
              select e.id, 'initiator', 'late', e.revision from e
               where not exists (select 1 from errand_owed o where o.errand_id = e.id and o.side = 'initiator')
              on conflict do nothing)
     select 1 from e`,
    [errandId, config.errands.lateReports],
  );
  return (owed.rowCount ?? 0) > 0;
}

/**
 * Fix round 4, items 4 and 5: at the end of X's `final` or `late` report run that did all it was for (its row written, or nothing new to
 * read), in that end's transaction, under the errand's row: what of the `done` thread is still unread past the latest report's endpoint
 * (loaders.ts `unreadInThread`: a part of its range the bounded transcript could not give it, or — while the thread listens — a message
 * that came while it was queued or running and was not owed then, because this run was counted against the cap) is owed as a late
 * report, under the cap (`oweLate`), and queued when X has no run in S. With the cap spent nothing more is written: the plan has no
 * third late report and no line for one (B8a: "the third → none"). The run of `runId` is no longer active, so it is not counted.
 */
export async function oweUnread(t: Tx, errandId: string, runId: string, config: { errands: { lateReports: number } }, clamp: QueueClamp = {}): Promise<QueuedTurn | null> {
  const e = await lockErrand(t, errandId);
  if (!e || e.state !== "done" || e.conversationId === null) return null;
  // A report already owed (the marker) or queued or running (it reads S up to its own `covers_seq`, taken as it was queued, and a message
  // after that is `lateMessage`'s, counted against it) reads what is unread now: nothing more to owe.
  if (e.initiatorOwed === "late" || e.initiatorOwed === "final") return null;
  const busy = await t.query(
    "select 1 from agent_runs where errand_id = $1 and agent_id = $2 and errand_step = 'report' and status in ('queued', 'running') limit 1",
    [errandId, e.initiatorId],
  );
  if ((busy.rowCount ?? 0) > 0) return null;
  const run = await t.query<{ covers: string | null }>("select covers_seq::text as covers from agent_runs where id = $1", [runId]);
  // (By obligation, fix round 1, findings 6 and 7: unread past what the reports cover; past the cap, `late_spent`.)
  const byObligation = reportsBuilt(clamp.built);
  if (!(await unreadInThread(t, { errandId, upTo: Number(run.rows[0]?.covers ?? 0), ...(byObligation ? { byObligation } : {}) }))) return null;
  if (!(await oweLate(t, e, config, clamp))) return null;
  // (R1S: under the same clamp — once reports go by obligation a ticket never takes the late one's row.)
  return takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId }, ...(byObligation ? [clamp] : []));
}

/** A queued run a bulk path cancelled, as its cancelling statement returned it (`returning r.agent_id, r.errand_id, …`). */
export interface CancelledRun {
  /** The run's id: read once reports go by obligation (its refusal is recorded from the run, `refuseReport`). */
  id?: string;
  agent_id: string;
  errand_id: string | null;
  errand_step: ErrandStep | null;
  errand_report: ReportKind | null;
}

/**
 * Fix round 2, ruling 5: the errands of queued runs that a bulk path cancelled in this transaction WITHOUT having read the errands first
 * (errands off: a pause's `interruptRuns`, an owner's interjection; fix round 1 ruling a — an ordinary pause or interjection reads no
 * errand) — each gets its one outcome here: a live one (`drafting`, `holding`, `open`) ends `unavailable` with `cause` (and, for a
 * pause's, the cancelled run's side); a `done` one whose initiator's `final` report was cancelled gets the `done` line (the engine's rule
 * for a report that will not be written), its marker cleared. A run whose Agent is no party to the errand it names changes nothing.
 * Nothing is read when no cancelled run names an errand, so an ordinary pause or interjection makes no statement more.
 *
 * The caller holds the run rows already (taken before any errand: it did not know of one). The errands are taken `for update skip
 * locked`, in id order, so this never waits on a transaction that holds an errand and waits for one of those runs (every path that
 * takes an errand and then runs of an Agent takes that Agent's row, or the conversation's, first — rows the caller holds — but a path
 * that does not, a sweep, is never waited on): an errand held elsewhere is that holder's to end, or the sweep's.
 */
export async function endCancelled(
  t: Tx,
  runs: readonly CancelledRun[],
  cause: EndCause,
  o: { withSide: boolean; built?: Built; lateReports?: number },
): Promise<Array<{ errandId: string; ended: EndedRuns | null }>> {
  const named = runs.filter((r): r is CancelledRun & { errand_id: string } => r.errand_id !== null);
  if (named.length === 0) return [];
  const { rows } = await t.query<{ id: string }>("select id from errands where id = any($1::uuid[]) order by id for update skip locked", [[...new Set(named.map((r) => r.errand_id))]]);
  const out: Array<{ errandId: string; ended: EndedRuns | null }> = [];
  for (const { id } of rows) {
    const e = await lockErrand(t, id);
    if (!e) continue;
    const mine = named.filter((r) => r.errand_id === id && (r.agent_id === e.initiatorId || r.agent_id === e.targetId));
    if (mine.length === 0) continue;
    // Fix round 2 (one rule: a report obligation goes only with its post or a recorded refusal): once reports go by obligation, X's final or
    // late report ticket cancelled here (a switch off) is recorded REFUSED on its obligation, with its line (`refuseReport`) — on a `done`
    // errand and on an `ended` one alike — never dropped. The owner's button asks for the final again once the switch is back.
    if (reportsBuilt(o.built) && (e.state === "done" || e.state === "ended")) {
      // (Re-deriving a late one reads only `built`: nothing is queued here, so no turn cap is needed.)
      const late: LateCtx = { clamp: { built: o.built!, turnsPerSide: 1 }, ...(o.lateReports !== undefined ? { config: { errands: { lateReports: o.lateReports } } } : {}) };
      for (const r of mine) if (r.id !== undefined && isReportOfX(r, e)) await refuseReport(t, e, { id: r.id, report: r.errand_report as "final" | "late" }, late);
      continue;
    }
    if (e.state === "done") {
      if (mine.some((r) => r.agent_id === e.initiatorId && r.errand_step === "report" && r.errand_report === "final")) {
        await t.query("delete from errand_owed where errand_id = $1 and side = 'initiator' and kind in ('final', 'late')", [id]);
        await addDelivery(t, { errandId: id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: "done" });
      }
      continue;
    }
    const side: Side = mine[0]!.agent_id === e.initiatorId ? "initiator" : "target";
    const ended = await endErrand(t, id, "unavailable", o.withSide ? { cause, side } : { cause });
    if (ended !== null) out.push({ errandId: id, ended });
  }
  return out;
}

/**
 * The `RunEnded` seam (plan B2b; PA2-N3, N4; `ErrandsDeps.runEnded`, the port's own way to it too): every errand run that ended, in the transaction that
 * recorded its end (its row no longer active), after its row's end was written. A run that ended having written what it was for
 * (`done`; a report run whose report's row stands is handed in as `done` by its caller) changes nothing here. Otherwise:
 * - any kind ended for its owner's money, its Agent paused or deleted, or its model gone → the errand ends `unavailable` with that
 *   cause and the run's side, at once (an initiator's final report also delivers the `done` line, so the thread closes on A's screen);
 * - a `step` / `answer` whose turn is still due (`open`, `next_side` its side): stopped by its owner's message (`owner_spoke`) → owed
 *   again, free (an owner's words never cost the thread its one second try); otherwise (lost, another interruption, a refused claim or
 *   guard) → `requeueOnce`, and `"spent"` → `unavailable` (`lost`, its side);
 * - an `opening` of a `drafting` errand with no opening yet → `requeueOnce` (`opening`, or `rewrite` on the second attempt), and
 *   `"spent"` → `unavailable` (`lost`);
 * - a `report` its state still admits → `requeueOnce` of its kind; `"spent"` → nothing more is tried, and for the initiator's `final`
 *   the `done` line is delivered;
 * - an `extension` (M2, B10) → nothing here.
 * Then what is owed of that Agent in that conversation (`takeOwed`), when nothing was queued above.
 *
 * `clamp` (milestone 2, S0b fix round 2, item C): what every queue here is held to — the caller's override (basis.ts `queueClamp`: the
 * port's `built` and `ERRANDS.turnsPerSide`), as the direct queue is. Left out (the seam's three arguments) it is the constants with a
 * cap of 1. It is an extra, optional argument: the frozen `RunEnded` seam is unchanged (`satisfies`).
 */
export const runEnded = (async (
  t: Tx,
  run: RunErrand & { id?: string },
  end: RunEnd,
  clamp: QueueClamp = {},
  config?: { errands: { lateReports: number; lifetimeHours?: number } },
): Promise<RunEndedResult & { thread?: ThreadTurns }> => {
  const e = await lockErrand(t, run.errandId);
  if (!e) return { queued: null, ended: null };
  let queued: QueuedTurn | null = null;
  let ended: EndedRuns | null = null;
  // (R4, carried K4: a thread settled here at a fuse — its counts, for the caller's `errand_thread_turns` after commit.)
  let thread: ThreadTurns | undefined;
  // Only a run recorded `done` wrote what it was for (its post, or — the caller's durable evidence — its report's row: port-impl.ts
  // `errandAfterEnd`). A `stopped` one may have stopped before any output (fix round 1, ruling f): it goes by the rules below, whose
  // checks of the errand (a turn still due, an opening not yet stored) leave alone whatever a stopped run did write.
  const wrote = end.status === "done";
  const cause = wrote ? null : causeOf(end, run.step);
  const finalOfInitiator = run.step === "report" && run.report === "final" && run.side === "initiator";
  // (R4, carried K2: the recorded cause of a settling — `closingLine`; milestone 1 records none, so this is its `done` line exactly.)
  const doneLine = () => addDelivery(t, { errandId: e.id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: closingLine(e) });
  const lost = async () => {
    ended = await endErrand(t, e.id, "unavailable", { cause: "lost", side: run.side });
  };
  const again = (o: { free?: boolean } = {}) => requeueOnce(t, e.id, run.side, owedOf(run, e), { ...clamp, ...o });
  if (cause !== null) {
    if (finalOfInitiator) await doneLine();
    ended = await endErrand(t, e.id, "unavailable", { cause, side: run.side });
  } else if (!wrote) {
    switch (run.step) {
      case "step":
      case "answer": {
        if (e.state !== "open" || e.nextSide !== run.side) break;
        // R4, carried K4 (D3: "no turn is admitted, queued or posted" past a fuse): lifted, a turn still due on a thread past either fuse is
        // not queued again — the thread settles with that fuse here, both finals owed (`settleAtPost`).
        const hours = config?.errands.lifetimeHours ?? clamp.lifetimeHours;
        const fuse = reportsBuilt(clamp.built) && hours !== undefined ? fuseMet(e, clamp.turnsPerSide ?? 1, hours) : null;
        if (fuse !== null) {
          const settled = await settleAtPost(t, e, fuse, { errands: { lifetimeHours: hours! } }, clamp);
          queued = settled?.queued ?? null;
          if (settled) thread = settled.thread;
          break;
        }
        const ownerSpoke = end.status === "cancelled" && end.error === "owner_spoke";
        const r = await again(ownerSpoke ? { free: true } : {});
        if (r === "spent") await lost();
        else if (r !== "deferred") queued = r;
        break;
      }
      case "opening": {
        if (e.state !== "drafting" || e.openingText !== null) break;
        // The rewrite owed (`acceptOpening`'s first hit, plan A7a, committed in its own transaction): this run did what it was for, though
        // it never reached its end (a restart) — the rewrite is taken from the marker below, its own one second try untouched (fix round 2,
        // review finding 5). No run can be lost while a `rewrite` marker it did not cause is set: a requeued rewrite leaves its marker only
        // when no run of X's is queued for it (`requeueOnce` deferred), and the marker is cleared as that run is queued.
        if (e.initiatorOwed === "rewrite") break;
        const r = await again();
        if (r === "spent") await lost();
        else if (r !== "deferred") queued = r;
        break;
      }
      case "report": {
        // Fix round 4, item 2: at M1 a report of the target's side is never admitted (Y's end report is B9y, M2): its end changes nothing of
        // the errand — not X's markers, not the listening.
        if (run.side !== "initiator") break;
        // Fix round 3, ruling 1: a report whose access ended (refused at its begin or at its post: a switch off, `reach` refused; or marked so
        // by an ending elsewhere) is not tried again. A live errand was ended where that was found; a `done` one gets its one outcome here:
        // it stops listening (no later message owes a report), no report of it stays owed, and X's final closes on A's screen (`done` line).
        if (end.status === "cancelled" && end.error === "access_ended") {
          // R1S (migration 082's trigger: a report obligation ends only by its report or a told refusal): once reports go by obligation (X's
          // final and late go by `reportEnded`; here an interim, or a report of the other side), only an access that ENDED — the run marked
          // so where a switch or `reach` was found closed — closes the thread's reports, each told (`refuseReports`), never deleted. A ticket
          // its errand did not admit as it is (`no_access`, unmarked: an interim begun after its thread settled) changes nothing of them.
          if (reportsBuilt(clamp.built)) {
            // (The run's id: the port hands it in once reports go by obligation; without it, no mark is known — nothing is closed.)
            const marked = run.id === undefined ? { rows: [] } : await t.query<{ marked: boolean }>("select interrupted = 'access_ended' as marked from agent_runs where id = $1", [run.id]);
            if (e.state === "done" && marked.rows[0]?.marked === true) await closeReports(t, e, { clamp, ...(config ? { config } : {}) });
            break;
          }
          if (e.state === "done") {
            await t.query(
              `with owed as (delete from errand_owed where errand_id = $1 and kind in ('final', 'late'))
               update errands set listening_until = null where id = $1`,
              [e.id],
            );
            if (finalOfInitiator) await doneLine();
          }
          break;
        }
        const admits = run.report === "interim" ? e.state === "open" : e.state === "open" || e.state === "done";
        if (!admits) break;
        // R4 review 4 (D3): a lost interim on a thread past either fuse is not queued again — the thread settles with that fuse here.
        if (run.report === "interim" && reportsBuilt(clamp.built)) {
          const hours = config?.errands.lifetimeHours ?? clamp.lifetimeHours ?? 72;
          const fuse = fuseMet(e, clamp.turnsPerSide ?? 1, hours);
          if (fuse !== null) {
            const settled = await settleAtPost(t, e, fuse, { errands: { lifetimeHours: hours } }, clamp);
            queued = settled?.queued ?? null;
            if (settled) thread = settled.thread;
            break;
          }
          // R4 review 5: a running interim interrupted by its owner's message re-queues free (`keep: true` so no higher-ranked obligation
          // can suppress A's question).
          const ownerSpoke = end.status === "cancelled" && end.error === "owner_spoke";
          if (!ownerSpoke) {
            const spent = await t.query("update errands set requeued = true where id = $1 and not requeued", [e.id]);
            if ((spent.rowCount ?? 0) === 0) break;
          }
          await owe(t, e.id, "initiator", "interim", { keep: true, ...clamp });
          if (e.conversationId !== null) queued = await takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId }, clamp);
          break;
        }
        // A late report owed behind this final (B's message while it ran: `lateMessage`). One marker a side, and the final outranks the
        // late (Step 0's `owe`): queuing the final again would drop it. Both are owed — the final is outside the report cap, B's message is
        // reported (fix round 2, ruling 9a) — so once the final is queued again (its marker cleared as its run is queued), the late is
        // owed again behind it, taken at its end. Should the final stay owed instead (`deferred`: no run could be queued), its marker
        // holds it alone: that final, queued after B's message, reads B's words, so nothing of them is lost; the late report itself then
        // needs a second marker (a need for the frozen store, fix round 2 report).
        const lateBehind = finalOfInitiator && e.initiatorOwed === "late";
        const r = await again();
        if (r === "spent") {
          if (finalOfInitiator) await doneLine();
        } else if (r !== "deferred") {
          queued = r;
          if (lateBehind) await queueTurn(t, e.id, "initiator", "late", clamp);
        }
        break;
      }
      default:
        break;
    }
  }
  // Milestone 2 (R1, D12): an ending here (for a cause, or a turn lost twice) owes X's final at the frozen endpoint — unless X itself is
  // what cannot run (paused, deleted, its model gone). Never from a report's own end. Clamped: nothing (`oweFinals`).
  // (Fix round 1, finding 4: an interim's end too — X's interim unpaid ends the errand for A's points, and X's final is owed all the same:
  // refused in its turn, it is recorded with `no_summary` and the owner's button.)
  const xCannot = run.side === "initiator" && (cause === "paused" || cause === "deleted" || cause === "model" || cause === "too_long");
  if (ended !== null && (run.step !== "report" || run.report === "interim") && !xCannot) queued ??= await oweFinals(t, e.id, clamp);
  const conversationId = run.step === "opening" ? e.ownConversationId : e.conversationId;
  if (conversationId !== null) queued ??= await takeOwed(t, { agentId: run.side === "initiator" ? e.initiatorId : e.targetId, conversationId }, clamp);
  return thread === undefined ? { queued, ended } : { queued, ended, thread };
}) satisfies RunEnded;

/**
 * Milestone 2 (R1, D12): the end of X's `final` or `late` report run once reports go by obligation (`reportsBuilt`; the port calls this in
 * the run end's transaction in place of `runEnded`, which keeps milestone 1's rules for everything else). Under the errand's row:
 * - a PAGE posted (its running summary on the run, `errand_basis`, its endpoint short of what it covers; durable, so also a run the process
 *   lost after that post) → the obligation's next page queued (`nextPage`), whatever else the run's end says;
 * - `done` (the report written, or nothing new for a late) → nothing more than what is owed of X there;
 * - a FINAL refused for its owner's points (`no_quota`, admission) → recorded on its obligation (`refuseOwed`: refused, one try more,
 *   at its endpoint) and, the first time only, A's lines `points_self` and `no_summary` (§5) — never a `done` line, never a word of the
 *   Agent's: the card offers 「让 {X} 总结一下」, the owner's own run (store.ts `queueSummary`); that run refused again counts a try and says
 *   nothing more (its own end, `failed` `no_quota` with its reset, is the app's usual points error);
 * - any other cause (a late one's owner's points, paused, deleted, model gone, its context too small for its smallest page) or its access
 *   ended → recorded REFUSED with its line (`refuseReport`; fix round 2); its access ended on a `done` errand also stops the listening and
 *   refuses what else it owes (`refuseReports`);
 * - lost or stopped otherwise, while its errand still runs its kind (a final: `done` or `ended`; a late: `done`) → owed again at ITS OWN
 *   endpoint (`keepOwed`: `covers_seq`, never S's later words; its revision; beside a later obligation of its kind the earliest endpoint
 *   and the tries kept), once per obligation (its earlier lost runs counted; the errand's `requeued` is not spent); the second loss →
 *   recorded refused with its line (`refuseReport`).
 * Nothing here drops an obligation: it goes with its report's post or a recorded refusal that tells its owner (fix round 2). Then what is
 * owed of X in S (`takeOwed`).
 */
export async function reportEnded(
  t: Tx,
  run: RunErrand & { id: string; report: "final" | "late"; side: "initiator" },
  end: RunEnd,
  clamp: QueueClamp = {},
  config?: { errands: { lateReports: number } },
): Promise<RunEndedResult> {
  const e = await lockErrand(t, run.errandId);
  if (!e || e.conversationId === null) return { queued: null, ended: null };
  const owedOfX = () => takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId! }, clamp);
  // (R1S, S2: what a late one's refusal re-derives with — the cap and this clamp.)
  const late: LateCtx = { clamp, ...(config ? { config } : {}) };
  const page = await t.query<{ paged: boolean }>(
    "select (errand_basis is not null and errand_thread_seq < covers_seq) as paged from agent_runs where id = $1",
    [run.id],
  );
  if (page.rows[0]?.paged === true) return { queued: (await nextPage(t, run.id)) ?? (await owedOfX()), ended: null };
  if (end.status === "done") {
    // R1S: a late one that ended with nothing to tell (`NOTHING_NEW`: nothing readable in its range — a message there was taken back since
    // it was owed) wrote no report, so its obligation still stands — and would be queued again for ever. Recorded refused, told
    // (`late_spent`): nothing of it is relayed. (A report written took its obligation with it: port-impl.ts `postReport`.)
    if (run.report === "late") {
      const stands = await t.query(
        `select 1 from errand_owed o join agent_runs r on r.id = $2
          where o.errand_id = $1 and o.side = 'initiator' and o.kind = 'late' and o.refused_at is null and o.report_id is null
            and o.upto_seq is not null and o.upto_seq <= r.covers_seq`,
        [e.id, run.id],
      );
      if ((stands.rowCount ?? 0) > 0) await refuseTold(t, e, "late");
    }
    return { queued: await owedOfX(), ended: null };
  }
  const cause = causeOf(end, run.step);
  const final = run.report === "final";
  if (cause === "money" && final) {
    // Fix round 2, finding 1 (§5: "X's final is refused, A reads `points_self` and `no_summary`"): A's own points are spent — said first —
    // and the refusal names `no_summary`, the line that tells A of it (R1S). A refusal of the owner's press, refused already, counts a try
    // and says nothing more (`refuseTold`).
    await refuseTold(t, e, "final", {
      from: run.id,
      line: async (key) => {
        await addDelivery(t, { errandId: e.id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: "points_self" });
        return lineTo(t, e, "no_summary", 0, key);
      },
    });
    return { queued: await owedOfX(), ended: null };
  }
  // A live errand (none of X's reports by obligation runs on one; a stray ticket): `runEnded`'s rule, which ends it for the cause.
  // (Its access ended: a switch or `reach` found closed at its begin or its post, which mark the run `access_ended` — not a ticket its
  // errand did not admit as it is, `no_access`, unmarked: that one is no access ending, it goes by the loss rule below, owed again at its
  // own endpoint held to `end_seq`, once.)
  const access =
    end.status === "cancelled" &&
    end.error === "access_ended" &&
    (await t.query<{ marked: boolean }>("select interrupted = 'access_ended' as marked from agent_runs where id = $1", [run.id])).rows[0]?.marked === true;
  if ((cause !== null || access) && (e.state === "drafting" || e.state === "holding" || e.state === "open")) return runEnded(t, run, end, clamp, config);
  // Fix round 2 (findings 3, 5, 6: a report obligation goes only with its post or a recorded refusal that tells its owner): a report that
  // cannot be made — its Agent paused or deleted, its model gone or its context too small even for its smallest page (`reportPlan`), its
  // access ended, a late one's owner's points spent — is recorded REFUSED on its obligation with its line (`refuseReport`: a final of a
  // `done` errand the `done` line, of an `ended` one the ending's line that stands; a late one `late_spent`), never dropped. Its access
  // ended on a `done` errand: it stops listening too (no later message owes a report), and what else it owes is refused with it.
  if (cause !== null || access) {
    await refuseReport(t, e, run, late);
    // (C2, R1S review; R2S D3: the listening stops here, its cutoff HELD while anything whose discharge derives stands — `closeReports`.)
    if (access && e.state === "done") await closeReports(t, e, late);
    return { queued: await owedOfX(), ended: null };
  }
  const runs = final ? e.state === "done" || e.state === "ended" : e.state === "done";
  if (!runs) return { queued: await owedOfX(), ended: null };
  // This obligation's lost runs, this one included: its runs share its endpoint (`covers_seq`); a posted page is no loss, nor (fix round 1,
  // finding 8) a refusal for its owner's points (recorded on the obligation, not lost) or a run its owner's words stopped (D10: an owner's
  // message never costs a second try).
  const lost = await t.query<{ n: number }>(`select ${LOST_RUNS} as n from agent_runs r where r.id = $1`, [run.id]);
  const n = lost.rows[0]?.n ?? 1;
  // A final its owner's press ran (its obligation stands, refused: store.ts `queueSummary` leaves it): tried again once as that press — the
  // owner's own run — and lost again, left for the button (the refused obligation and its `no_summary` stand; no other line).
  const refused = final && ((await t.query(REFUSED_FINAL, [e.id])).rowCount ?? 0) > 0;
  if (refused) return { queued: (n < 2 ? await queueSummary(t, e.id, "initiator") : null) ?? (await owedOfX()), ended: null };
  if (n >= 2) {
    // Lost twice (fix round 1, finding 8): recorded on its obligation as one that could not be made (`refuseReport`: a final's owner's
    // button asks for it again, nothing made up), and only then does a `done` errand close with its `done` line (D12: a closing line only
    // after a report or a recorded refusal). Fix round 2: a late one too, with `late_spent` — never dropped without a word.
    await refuseReport(t, e, run, late);
    return { queued: await owedOfX(), ended: null };
  }
  // Still owed at its own endpoint (R1S: its row stands — a ticket never takes it — its tries brought up to its lost runs).
  await keepOwed(t, run.id);
  return { queued: await owedOfX(), ended: null };
}

/** Whether a run of errand `e` is X's final or late report (the reports that go by obligation). */
function isReportOfX(r: Pick<CancelledRun, "agent_id" | "errand_step" | "errand_report">, e: Pick<ErrandRow, "initiatorId">): boolean {
  return r.agent_id === e.initiatorId && r.errand_step === "report" && (r.errand_report === "final" || r.errand_report === "late");
}

/**
 * SQL: run `r`'s lost runs at its endpoint (its obligation's runs share `covers_seq`) — a posted page is no loss, nor a refusal for its
 * owner's points (recorded on the obligation) nor a stop by its owner's words (D10: an owner's message never costs a second try).
 */
const LOST_RUNS = `(select count(*)::int from agent_runs p
  where p.errand_id = r.errand_id and p.agent_id = r.agent_id and p.errand_step = 'report' and p.errand_report = r.errand_report
    and p.covers_seq = r.covers_seq and p.status in ('failed', 'cancelled') and p.errand_basis is null
    and p.error is distinct from 'no_quota' and p.error is distinct from 'owner_spoke')`;

/**
 * SQL (`$1` the errand): X's final stands refused, waiting for its owner's press — refused, told or about to be, and not written since.
 * R2S: read from every obligation row (`errand_obligations`): a refused final is discharged once its told line is stored in A's chat, and
 * leaves what is owed (`errand_owed`), but its press stays (store.ts `queueSummary`, the same reading).
 */
const REFUSED_FINAL = `select 1 from errand_obligations o where o.errand_id = $1 and o.side = 'initiator' and o.kind = 'final' and o.refused_at is not null
  and not exists (select 1 from errand_reports p where p.errand_id = o.errand_id and p.side = 'initiator' and p.kind = 'final')`;

/**
 * SQL: the endpoint report run `r` (of errand row `e`) works to — what its obligation is fixed to: a final's held to its errand's frozen
 * `end_seq` (fix round 1, finding 2: a final is admitted only there), a late one's what the run covers.
 */
const RUN_ENDPOINT = "case when r.errand_report = 'final' then least(r.covers_seq, e.end_seq) else r.covers_seq end";

/**
 * Milestone 2 (R1S: the table refuses to lose a report obligation — migration 082's trigger `errand_owed_discharge`): X's final or late
 * report ticket `runId` that ended without its post and without a refusal — stopped by its owner's words, lost once, cancelled before it
 * began — leaves its obligation owed. Once reports go by obligation a ticket never takes its row (store.ts `takeOwed`), so it STANDS: only
 * its tries are brought up to the ticket's lost runs (`LOST_RUNS`). Its endpoint, kind and revision are never changed (the table refuses
 * it). A ticket whose row is not there (one queued as milestone 1 queued it, which took its row) owes it again from the ticket — its kind,
 * revision, endpoint (`RUN_ENDPOINT`) and tries; beside a row of its kind that stands, that row is kept as it is (a late one reads from what
 * the reports cover to ITS endpoint, which is the later: nothing of the older range is lost). Only while its errand still runs it (a final:
 * `done` or `ended`, its side's final not written; a late: `done`). Takes the errand's row first. True iff owed now. R2S: an obligation
 * of its key DISCHARGED already (its report or its told refusal stored) is never owed again; the statement reads every obligation row.
 */
export async function keepOwed(t: Tx, runId: string): Promise<boolean> {
  await t.query("select 1 from errands e join agent_runs r on r.errand_id = e.id where r.id = $1 for update of e", [runId]);
  const { rowCount } = await t.query(
    `insert into errand_obligations as o (errand_id, side, kind, revision, upto_seq, tries)
     select r.errand_id, 'initiator', r.errand_report, r.errand_revision, ${RUN_ENDPOINT}, ${LOST_RUNS}
       from agent_runs r join errands e on e.id = r.errand_id
      where r.id = $1 and r.errand_step = 'report' and r.errand_report in ('final', 'late') and r.agent_id = e.initiator_id
        and (e.state = 'done' or (e.state = 'ended' and r.errand_report = 'final'))
        and not (r.errand_report = 'final' and exists (select 1 from errand_reports p where p.errand_id = e.id and p.side = 'initiator' and p.kind = 'final'))
        and not exists (select 1 from errand_obligations x
                         where x.delivery_key = errand_owed_key(r.errand_id, 'initiator', r.errand_report, ${RUN_ENDPOINT})
                           and (x.report_message_id is not null or x.refusal_line_id is not null))
     on conflict (errand_id, side, kind) where kind <> 'late' or (report_message_id is null and refusal_line_id is null)
     do update set tries = greatest(o.tries, excluded.tries) where o.refused_at is null`,
    [runId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Fix round 2: X's report ticket `runId` that its owner's words cancelled before it began (runs.ts `interjection`) — free, as D10 has it —
 * still owed (`keepOwed`) and queued at once: the owner's own press again while the final stands refused (store.ts `queueSummary`), else
 * what X owes in S (`takeOwed`, under `clamp`). The run queued, or null (the obligation then stays for the next run's end or the sweep).
 */
export async function requeueReport(t: Tx, e: ErrandRow, runId: string, report: "final" | "late", clamp: QueueClamp = {}): Promise<QueuedTurn | null> {
  await keepOwed(t, runId);
  if (e.conversationId === null) return null;
  const refused = report === "final" && ((await t.query(REFUSED_FINAL, [e.id])).rowCount ?? 0) > 0;
  return (refused ? await queueSummary(t, e.id, "initiator") : null) ?? (await takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId }, clamp));
}

/**
 * R1S (S4; D12: "Refused again → the app's usual inline points error, the button stays"): A's press of 「让 {X} 总结一下」 — X's refused
 * final queued as A's own run (store.ts `queueSummary`) and, in the same transaction, held to what admission will ask of it: on a site
 * model, A's pots (by the model's class, under the account lock: metering/admit.ts's rule, `classOfCall`) must have something left, else
 * the press is answered at once with the app's usual points error — 402 `no_quota` with `reason` and, on a free-tier model, `resetsAt`, as
 * admission throws it — and nothing of it stays (the transaction rolls back: the obligation stays refused, the button stays). On A's own
 * provider key nothing is checked. Null for anything else (not A, not the card's version, no refused final, X busy in S): the route's
 * `not_found`. Only reports by obligation ever record a refused final, so clamped (milestone 1) there is none to press: always null.
 * Locks: S's row, both Agents', the errand's (`queueSummary`), the run it writes, then the account.
 */
export async function pressSummary(
  t: Tx,
  config: Pick<Config, "siteModels" | "providerKeySecret" | "providerDefaultMaxOutputTokens" | "reasoningAllowanceTokens" | "freeDailyMicro" | "siteTimezone">,
  o: { errandId: string; by: string; version: number; now: Date },
): Promise<QueuedTurn | null> {
  const head = await t.query<{ conversation_id: string | null }>("select conversation_id from errands where id = $1", [o.errandId]);
  const s = head.rows[0]?.conversation_id ?? null;
  if (s === null) return null;
  if (!(await lockConversation(t, s))) return null;
  await lockAgentsOf(t, s);
  const e = await lockErrand(t, o.errandId);
  if (!e || e.ownerId !== o.by || (await cardVersion(t, e.id)) !== o.version) return null;
  const queued = await queueSummary(t, e.id, "initiator");
  if (queued === null) return null;
  let resolved: Awaited<ReturnType<typeof resolveModel>> = null;
  try {
    resolved = await resolveModel(t, config, { ...(await lockAgent(t, e.initiatorId, s)), reasoning: "none" });
  } catch {
    return queued; // (A key that cannot be read: the run's own begin says so.)
  }
  if (resolved === null || resolved.source === "provider") return queued;
  const tier = resolved.tier === "free" ? "free" : "paid";
  const { pots } = await lockPots(t, config, e.ownerId, o.now);
  if ((await classOfCall(t, { freeTier: tier === "free", freeLeft: pots.A, balance: pots.B })) === null) {
    throw new AppError(402, "no_quota", tier === "free" ? { reason: "free_and_balance", resetsAt: nextSiteMidnight(o.now, config.siteTimezone).toISOString() } : { reason: "balance" });
  }
  return queued;
}

/**
 * R1S, R2S: the `line` delivery that tells errand `e`'s owner A `code` (number `n`) FOR the obligation whose delivery key is `owedKey`
 * (store.ts `lineFor`: the key on the line) — its id, which that obligation's refusal names (`line_id`). One statement.
 */
function lineTo(t: Tx, e: Pick<ErrandRow, "id" | "ownerId" | "initiatorId">, code: LineCode, n: number, owedKey: string): Promise<string> {
  return lineFor(t, { errandId: e.id, ownerId: e.ownerId, agentId: e.initiatorId, code, n, owedKey });
}

/**
 * R1S (S3: a refusal tells the person, every time): the line a refused report of X's tells A, and its number — a late one `late_spent`
 * (「{Y} 那边后来又说了几句，这次不再转述了」), numbered by its endpoint so that each refused late is told by a line of its own; a final of a `done`
 * errand the `done` line (the thread closes on A's screen; the card offers 「让 {X} 总结一下」); a final of an `ended` errand its OWN line,
 * `unavailable_self` (「{X} 现在没法继续，这次已结束。」) numbered by its endpoint — never the ending's line delivered before (number 0).
 */
function refusedLine(e: Pick<ErrandRow, "state" | "provisional" | "fuse">, kind: "final" | "late", upto: number): { code: LineCode; n: number } {
  if (kind === "late") return { code: "late_spent", n: upto };
  // (R4, carried K2: a settled thread closes with the RECORDED cause of its settling — `closingLine` — never `done` for a provisional or a
  // fuse ending.)
  return e.state === "done" ? { code: closingLine(e), n: 0 } : { code: "unavailable_self", n: upto };
}

/**
 * Milestone 2 (R4, carried K2; D2, D3, §4): the line A's thread closes with once it SETTLED (`done`), chosen from the cause the settling
 * recorded on the row: provisionally (the grace, two unanswered consultations) `provisional`; by the far fuse `fuse_turns` / `fuse_hours`;
 * otherwise — a confident `done`/`circles`, or milestone 1's cap — `done`. At milestone 1 nothing records either: always `done`.
 */
export function closingLine(e: Pick<ErrandRow, "provisional" | "fuse">): LineCode {
  if (e.fuse === "turns") return "fuse_turns";
  if (e.fuse === "hours") return "fuse_hours";
  return e.provisional ? "provisional" : "done";
}

/**
 * R1S, R2S (migration 082: a report obligation ends only by its report or a TOLD refusal): X's obligation of `kind` on errand `e` recorded
 * refused, naming the line that tells A (`line`: else `refusedLine`'s), written for its delivery key — one try more. The refusal is NOT its
 * discharge (R2S, D2): the obligation stays, refused (no run takes it), until that line is STORED in A's chat — the delivery's transaction
 * discharges it (`refusal_line_id`) and, for a late one, derives what B said past its endpoint (deliver.ts `storeDelivery`). Refused
 * before (the owner's press of a refused final, run and refused again — told already or not yet): one try more and no new line. Its row,
 * when it is not there (a ticket queued as milestone 1 queued it, `from`), is written from that run — kind, revision, endpoint
 * (`RUN_ENDPOINT`). Nothing once X's final is written, for a late one whose obligation at that endpoint is discharged already, nor for a run
 * that is no report of X's on this errand. The caller holds the errand's row. True iff refused now.
 */
async function refuseTold(t: Tx, e: ErrandRow, kind: "final" | "late", o: { from?: string; line?: (owedKey: string) => Promise<string> } = {}): Promise<boolean> {
  if (kind === "final" && ((await t.query("select 1 from errand_reports where errand_id = $1 and side = 'initiator' and kind = 'final'", [e.id])).rowCount ?? 0) > 0) return false;
  // (A final: its one row, told or not — a refused final discharged by its told line is no longer owed, and refused all the same. A late
  // one: the one owed.)
  const row = await t.query<{ id: string; refused: boolean; upto: string | null; named: boolean }>(
    `select id, refused_at is not null as refused, upto_seq::text as upto, report_id is not null as named
       from ${kind === "final" ? "errand_obligations" : "errand_owed"} where errand_id = $1 and side = 'initiator' and kind = $2`,
    [e.id, kind],
  );
  const at = row.rows[0];
  // (R2 fix round 2, F1: its report written — named, its message on its way to A — it is no refusal's: it goes when that message is stored.)
  if (at?.named === true) return false;
  if (at?.refused === true) {
    await t.query("update errand_obligations set tries = tries + 1 where id = $1", [at.id]);
    return false;
  }
  // The endpoint it is refused at: its row's; a row with none (milestone 1's shape) or no row, the run's (`RUN_ENDPOINT`).
  let upto = at?.upto ?? null;
  if (upto === null && o.from !== undefined) {
    const r = await t.query<{ upto: string | null }>(
      `select (${RUN_ENDPOINT})::text as upto from agent_runs r join errands e on e.id = r.errand_id
        where r.id = $1 and r.errand_id = $2 and r.agent_id = e.initiator_id and r.errand_step = 'report' and r.errand_report = $3`,
      [o.from, e.id, kind],
    );
    upto = r.rows[0]?.upto ?? null;
  }
  // (A row with no endpoint and no run — milestone 1's shape: a final its frozen `end_seq`, a late one S's last seq.)
  if (upto === null && at !== undefined) {
    upto =
      kind === "final"
        ? e.endSeq === null ? null : String(e.endSeq)
        : (await t.query<{ s: string }>("select coalesce(max(seq), 0)::text as s from messages where conversation_id = $1", [e.conversationId])).rows[0]!.s;
  }
  if (upto === null) return false;
  const key = owedKey(e.id, "initiator", kind, Number(upto));
  if (at === undefined) {
    // (R2S: the obligation of this key ended already — its report or its told refusal stored: a refused one counts a try, nothing more.)
    const ended = await t.query<{ id: string; refused: boolean }>("select id, refused_at is not null as refused from errand_obligations where delivery_key = $1", [key]);
    const was = ended.rows[0];
    if (was !== undefined) {
      if (was.refused) await t.query("update errand_obligations set tries = tries + 1 where id = $1", [was.id]);
      return false;
    }
  }
  const told = refusedLine(e, kind, Number(upto));
  // (C1, R2S: the line is written FOR this obligation — its delivery key on the line — and the refusal names it.)
  const line = o.line ? await o.line(key) : await lineTo(t, e, told.code, told.n, key);
  if (at !== undefined) {
    await t.query("update errand_obligations set refused_at = now(), tries = tries + 1, line_id = $2, upto_seq = coalesce(upto_seq, $3::bigint) where id = $1", [at.id, line, upto]);
  } else {
    await t.query(
      `insert into errand_obligations (errand_id, side, kind, revision, upto_seq, tries, refused_at, line_id)
       select r.errand_id, 'initiator', r.errand_report, r.errand_revision, $3::bigint, 1, now(), $4 from agent_runs r where r.id = $1 and r.errand_id = $2`,
      [o.from, e.id, upto, line],
    );
  }
  return true;
}

/**
 * Fix round 2 (the one rule: a report obligation goes only with its post or a RECORDED REFUSAL THAT TELLS ITS OWNER), R1S: X's final or late
 * report run `run` that cannot be made is recorded refused on its obligation with the line that tells A (`refuseTold`: the trigger of
 * migration 082 refuses a refusal naming no line); the sweep and `takeOwed` never run a refused obligation. Nothing once X's final is
 * written; a refusal of a refused one counts a try and tells nothing new. A late one refused: B's words past it re-derived (`late`, S2).
 */
export async function refuseReport(t: Tx, e: ErrandRow, run: { id: string; report: "final" | "late" }, _late?: LateCtx): Promise<void> {
  await refuseTold(t, e, run.report, { from: run.id });
}

/**
 * Fix round 2, R1S: every final or late report errand `e` owes X and no run can make now (its Agent paused or deleted, a switch off, its
 * access ended) recorded refused where it stands (its endpoint and revision kept, one try more), each told by its own line (`refuseTold`).
 * The caller holds the errand's row. None of it is dropped: a refused final waits for its owner's press.
 */
export async function refuseReports(t: Tx, e: ErrandRow, _late?: LateCtx): Promise<void> {
  const { rows } = await t.query<{ kind: "final" | "late" }>(
    "select kind from errand_owed where errand_id = $1 and side = 'initiator' and kind in ('final', 'late') and refused_at is null and report_id is null order by kind",
    [e.id],
  );
  for (const r of rows) await refuseTold(t, e, r.kind);
}

/**
 * SQL (`errands e`): X still has a report on its way whose DISCHARGE derives B's words past its endpoint (engine.ts `deriveLate`, read
 * against the cutoff those words were written under, `listening_until`) — a late one owed (refused or not: its told line not stored yet),
 * or a final whose report is written and not yet in A's chat (R2S: a discharge happens where its report's message or its refusal's line
 * is STORED, deliver.ts `storeDelivery`). While one stands the listening cutoff is kept (sweep.ts `stopListening`, `closeReports`).
 */
export const DERIVES_LATER = `exists (select 1 from errand_owed o where o.errand_id = e.id and o.side = 'initiator'
  and (o.kind = 'late' or (o.kind = 'final' and o.report_id is not null)))`;

/**
 * C2 (R1S review: a discharge keeps the listening cutoff it needs), R2S (D3): a `done` errand `e` whose access ended — every report X owes
 * and nobody wrote refused with its line (`refuseReports`) — stops listening: no later message of B's owes a report. Each such obligation
 * is discharged, and a late one's later words derived, only where its line (or a written report's message) is stored in A's chat
 * (deliver.ts `storeDelivery`), against the cutoff those words were written under. So while one of them stands (`DERIVES_LATER`) the
 * listening is not cleared but HELD AT NOW (`least`: a cutoff already past stays as it was): every word written while it listened stays
 * readable for that derivation, and none written later is owed (every arrival reads `listening_until > now()`). With none standing it is
 * cleared, as before. The sweep clears a held cutoff once nothing stands (sweep.ts `stopListening`). The caller holds the errand's row.
 * R3, carried K3 (R2S review, D3): "now" is the clock read HERE, after the errand's row is held (`clock_timestamp()`), never the
 * transaction's start (`now()`): words B posted and committed after this transaction began but before it took the row are inside.
 */
async function closeReports(t: Tx, e: ErrandRow, late?: LateCtx): Promise<void> {
  await refuseReports(t, e, late);
  await t.query(
    `update errands e set listening_until = case when e.listening_until is not null and ${DERIVES_LATER} then least(e.listening_until, clock_timestamp()) end where e.id = $1`,
    [e.id],
  );
}

/**
 * Milestone 2 (R1, D12): the next page of the report obligation whose page run `runId` posted — a run of the same kind, Agent, owner,
 * caller and lane (the owner's own press stays the owner's own), the same endpoint (`covers_seq`) and revision, queued in this transaction
 * (its page begins where `runId`'s ended: loaders.ts `pageBefore`). Only while its errand still runs it (a final: `done` or `ended`; a late:
 * `done`), its side's final not written, and that Agent has no run in S (the run that ended was its one). Null otherwise.
 */
async function nextPage(t: Tx, runId: string): Promise<QueuedTurn | null> {
  const { rows } = await t.query<RunRow & { owner_id: string; conversation_id: string; errand_id: string; errand_report: "final" | "late" }>(
    `insert into agent_runs as r (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                                  asker_ids, errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq)
     select o.purpose, 'queued', o.conversation_id, o.agent_id, o.owner_id, o.caller_id, o.lane, o.triggered_by, o.covers_seq, '{}'::bigint[],
            o.asker_ids, o.errand_id, 'report', o.errand_report, null, o.errand_revision, null
       from agent_runs o join errands e on e.id = o.errand_id
      where o.id = $1 and o.errand_step = 'report' and o.errand_report in ('final', 'late')
        and (e.state = 'done' or (e.state = 'ended' and o.errand_report = 'final'))
        and not exists (select 1 from errand_reports p where p.errand_id = e.id and p.side = 'initiator' and p.kind = 'final' and o.errand_report = 'final')
        and not exists (select 1 from agent_runs a where a.agent_id = o.agent_id and a.conversation_id = o.conversation_id and a.status in ('queued', 'running'))
     returning ${RUN_COLUMNS}, r.owner_id, r.conversation_id, r.errand_id, r.errand_report`,
    [runId],
  );
  const r = rows[0];
  return r ? { ownerId: r.owner_id, conversationId: r.conversation_id, run: toWireRun(r), errand: { step: r.errand_report, own: false, errandId: r.errand_id } } : null;
}
