import type { EndedRuns } from "../agents/group-leave.ts";
import {
  errandActCovers,
  isStandingKind,
  standingKind,
  writeAsks,
  type Ask,
  type AskKind,
  type ErrandTuple,
  type ExternalStanding,
  type WaitingNotice,
  type WithExternal,
} from "../agents/external/authority.ts";
import { lockActiveRuns, RUN_COLUMNS, toWireRun, type Announced, type Lane, type RunRow, type TriggeredBy } from "../agents/runs.ts";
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
import { BUILT, extensionsBuilt, type Built, type QueueClamp } from "./basis.ts";
import { bumpCard, CLOSING } from "./deliver.ts";
import { endLostExtension, recoverExtension } from "./extension.ts";
import { unreadInThread, unreportedSpeech } from "./loaders.ts";
import type { Route, RunEnded } from "./seams.ts";
import { closePerson, type How } from "./person-close.ts";
import { addDelivery, cardVersion, countMessage, countRoute, endErrand, endOrHalt, isHalted, isPerson, lineFor, lockErrand, owe, oweFinal, owedKey, personNews, personReplied, queueSummary, queueTurn, requeueOnce, settleErrand, takeOwed } from "./store.ts";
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
  if (end.status === "failed" && (end.error === "model_gone" || end.error === "model_refused" || end.error === "context_too_small")) return "model";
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

// ---------- external Agents, slice B (docs/design/2026-12-08-external-errands-and-agent-talk.md D5, D6): an external initiator takes ONE round

/**
 * Whether Agent `agentId` is an external Agent (agents/external/kind.ts: `agents.producer`) — its owner's own product writes its turns.
 * One read by its key, made only where the answer changes what an errand does next (never on an ordinary reply's path).
 *
 * THE RULE it serves (D5, D6, D7): an external X writes its opening and its one final report — what its owner's act of starting the
 * errand authorises (design 2026-12-01 §2.3) — and nothing by itself after the other side's words: no step (`postTurn`,
 * `ownerInThread`: the side that must act cannot, so the thread settles and X's final is owed), no late report (`lateMessage`: those
 * words wait as a 留言 its owner releases), no obligation that would queue one (`oweLate`). The authority's own fence is beside it
 * (`errandAsks`, authority.ts `partition`): a stray ticket of such a turn is asked nothing and never offered.
 */
export async function externalParty(t: Pick<Tx, "query">, agentId: string): Promise<boolean> {
  return ((await t.query("select 1 from agents where principal_id = $1 and producer = 'external'", [agentId])).rowCount ?? 0) > 0;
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
export type NextAdmissible = (t: Tx, e: ErrandRow, now: Date) => Promise<"ok" | "asker_share">;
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

/**
 * D3: `lifetimeHours` (72) from `opened_at` have passed on this clock (the caller reads it after its last lock). One life (migration 097,
 * R-deadline): a person card's from its LAST update (`lastAt`, `errands.person_last_at`) — `personDeadline(e)` = `lastAt ?? openedAt` +
 * `lifetimeHours`; an Agent errand's `lastAt` is always null (its opening, as before). Its SQL twin is `coalesce(e.person_last_at,
 * e.opened_at)` (store.ts `fuseBlockedSql`, sweep.ts `fuseHours`, the wire's `expiresAt`).
 */
export const pastLifetime = (e: Pick<ErrandRow, "openedAt"> & { lastAt?: Date | null }, lifetimeHours: number, now = Date.now()): boolean =>
  e.openedAt !== null && (e.lastAt ?? e.openedAt).getTime() + lifetimeHours * 3_600_000 <= now;

/**
 * D3 (R4, carried K4): which far fuse an open thread has met — 72 hours from `opened_at` first (on `now`, read by the caller after its last
 * lock), then either side's counted acts at `cap` — or null. THE decision (I3-6): what the admission, the post (`settleAtPost`) and the sweep
 * (sweep.ts `fuseOf`) settle with; the queue's statement reads the same two conditions in SQL (store.ts `fuseBlockedSql`).
 */
export const fuseMet = (e: Pick<ErrandRow, "openedAt" | "initiatorFuse" | "targetFuse"> & { lastAt?: Date | null }, cap: number, lifetimeHours: number, now = Date.now()): "fuse_hours" | "fuse_turns" | null =>
  pastLifetime(e, lifetimeHours, now) ? "fuse_hours" : fuseReached(e, cap) ? "fuse_turns" : null;

/**
 * R3 (D2, D3): an open thread finishes `how` at a post, in the post's transaction (the caller holds S's row, both Agents' and the errand's):
 * settled (`settleErrand`: `done`, `end_seq` frozen, listening; `provisional` and `fuse` recorded for the cards) and X's final owed at the
 * frozen endpoint and queued when X has no run in S (`oweFinals`). Its counts for `errand_thread_turns`. Null when it no longer settles.
 */
export async function settleAtPost(
  t: Tx,
  e: Pick<ErrandRow, "id" | "initiatorTurns" | "targetTurns" | "ownerId" | "targetOwnerId" | "targetKind">,
  how: ThreadOutcome,
  config: { errands: { lifetimeHours: number } },
  clamp: QueueClamp,
): Promise<{ queued: QueuedTurn | null; thread: ThreadTurns } | null> {
  const fuse: Fuse | undefined = how === "fuse_turns" ? "turns" : how === "fuse_hours" ? "hours" : undefined;
  // One life (§1, §3): a PERSON card is never settled — its turns' fuse and its deadline are closes (`closePerson`, in this transaction,
  // under the post's locks); any other outcome (a route's `done`, `circles`, provisional) leaves it open (§2: what the route owes is the
  // post's own). Every settle site that reaches here (postTurn, a run's end, the admission, errandRefusal, the sweep) closes alike.
  if (isPerson(e)) {
    const row = await lockErrand(t, e.id);
    if (row !== null) {
      if (fuse === undefined) return null;
      const closeHow: How =
        fuse === "turns"
          ? { reason: "expired", fuse: "turns", line: "fuse_turns" }
          : (await personReplied(t, row.id))
            ? { reason: "expired", line: null }
            : { reason: "expired", cause: "no_reply", side: "target" };
      const closed = await closePerson(t, row, closeHow, clamp.built ? { built: clamp.built } : {});
      return closed === null ? null : { queued: closed.queued, thread: { outcome: how, x: e.initiatorTurns, y: e.targetTurns } };
    }
  }
  const settled = await settleErrand(t, e.id, config.errands.lifetimeHours, { provisional: how === "provisional", ...(fuse ? { fuse } : {}), ...closing(clamp) });
  if (!settled) return null;
  // Fix round 1, finding 4 (D2, D3: "both finals owed"; D12: one final per owner): Y's final is owed in this commit too, at the same frozen
  // endpoint, across owners only (a same-owner thread has X's alone). Never run before R5 (store.ts `LIFTED_RUNNABLE`): it stays owed, and a
  // crash right after this commit still leaves it for the sweep.
  return { queued: await takeFinals(t, e.id, clamp), thread: { outcome: how, x: e.initiatorTurns, y: e.targetTurns } };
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
  cause: "asker_share",
  clamp: QueueClamp,
): Promise<{ queued: QueuedTurn | null; ended: EndedRuns | null; thread: ThreadTurns } | null> {
  const ended = await endErrand(t, e.id, "unavailable", { cause, side: "target", line: "share_self", ...closing(clamp) });
  if (ended === null) return null;
  return { queued: await takeFinals(t, e.id, clamp), ended, thread: { outcome: "budget", x: e.initiatorTurns, y: e.targetTurns } };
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
 *   4. a confident `done` or `circles` → settled, except that either with an unanswered consultation leaves the thread idle;
 *   5. each consultation owes the writer's interim at its run's end (Y also leaves B's `asks_you` at the message's seq). Unless
 *      the other side has already said it is done it gets its turn, so a second unanswered consultation can still end the thread.
 * Each settling owes X's final at the frozen endpoint (`settleAtPost`) and hands back the thread's counts (`thread`).
 *
 * External Agents, slice B (D6: one round): between 4 and 5, Y's post on a thread whose initiator is an EXTERNAL Agent — X cannot take
 * the step that would follow (`externalParty`) — settles the thread provisionally, routed or not: X's final, which its owner's act
 * authorised, is owed; no step is ever owed or queued. (1–4 came first: the fuse's and a confident `done`'s own lines stand.)
 */
export async function postTurn(
  t: Tx,
  claim: { errandId: string; turn: number; side?: Side },
  config: { errands: { turnsPerSide: number; lifetimeHours: number; routeGrace?: number } },
  clamp: QueueClamp = {},
  routed?: RoutedPost & { seq: number; budget?: "asker_share" },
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
    // One life (docs/design/2026-12-08-person-card-one-life.md §2, §3): X's post on a PERSON card. Nothing settles and no route counter is
    // read: the turns' fuse (this post took X's side to the cap) or the deadline closes the card through the one close (`settleAtPost`
    // dispatches a person card to person-close.ts `closePerson`; the post stands); otherwise the route decides ONE thing — whether A is
    // owed a report now: an interim iff P said something no written report covers (store.ts `personNews`) and the route is not a plain
    // `reply` (`done`, `circles`, `owner`, `consults`, every `unsure_*`, and a post with no route at all: inconclusive goes to A, R2-6).
    // Taken at X's run's end. Nothing is queued for P: P's next tagged reply owes X's step (person-thread.ts).
    if (isPerson(e)) {
      const fuse = fuseMet(e, cap, config.errands.lifetimeHours);
      if (fuse !== null) {
        const closed = await settleAtPost(t, e, fuse, config, clamp);
        return closed === null ? posted : { ...posted, queued: closed.queued, thread: closed.thread };
      }
      const plainReply = routing !== undefined && routing.route.outcome === "reply" && !consults(routing);
      if (claim.side === "initiator" && !plainReply && (await personNews(t, e.id))) await owe(t, e.id, "initiator", "interim", { keep: true, ...clamp });
      // (Review #5: the post moved the deadline — tagMessage wrote person_last_at — so the card is pushed: A's card, A's banner and S's
      // `errand` carry the new `expiresAt`. At most one raise a commit: deliver.ts `markCardPush`.)
      await bumpCard(t, e.id, clamp.built);
      return posted;
    }
    const grace = config.errands.routeGrace;
    if (routing !== undefined && grace === undefined) throw new Error("errands: a routed post needs ERRANDS.routeGrace");
    // Repeating the last word while the other Agent checks with its owner tells us as little about that owner's
    // answer as a polite acknowledgement does. Stop the exchange here, leaving the question open until D2's cutoff.
    const closing = routing?.route.outcome === "done" || routing?.route.outcome === "circles";
    const waiting = closing && (e.initiatorConsults > 0 || e.targetConsults > 0);
    // (R4, carried K4: the 72 hours at the queue too — no turn is queued past them.)
    const how: ThreadOutcome | null = fuseMet(e, cap, config.errands.lifetimeHours) !== null
      ? fuseMet(e, cap, config.errands.lifetimeHours)
      : routing === undefined
        ? null
        : e.initiatorConsults >= CONSULTS_SETTLE || e.targetConsults >= CONSULTS_SETTLE
          ? "provisional"
          : e.unsureRun >= grace! + 2
            ? "provisional"
            : closing && !waiting
              ? "done"
              : null;
    // (Slice B, D6: read only when the thread would otherwise go on to X's step.)
    const oneRound = how === null && claim.side === "target" && (await externalParty(t, e.initiatorId));
    if (how !== null || oneRound) {
      const done = await settleAtPost(t, e, how ?? "provisional", config, clamp);
      if (done === null) return posted;
      return { ...posted, settled: true, queued: done.queued, thread: done.thread };
    }
    if (routing !== undefined && claim.side !== undefined) {
      const side = claim.side;
      if (consults(routing)) {
        if (side === "target") await routing.asksYou(t, e.id, routing.seq);
        await owe(t, e.id, side, "interim", { keep: true, ...clamp });
      }
      if (waiting) {
        // A polite acknowledgement has no answer due from either Agent. Both columns matter: the sweep would repair a
        // missing turn, and would settle a thread stranded with nobody to act. Only the existing lifetime still runs.
        // The owner's words in S or an extension clear idle_since in the same write that gives the next turn.
        await t.query("update errands set next_side = null, idle_since = now() where id = $1", [e.id]);
        if (e.targetConsults > 0 && e.initiatorConsults === 0 && e.ownerId !== e.targetOwnerId) {
          // A is owed news, never a closing line. When X just posted, its own run's end takes this report.
          await owe(t, e.id, "initiator", "interim", { keep: true, ...clamp });
          if (side === "target" && e.conversationId !== null) posted.queued = await takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId }, clamp);
        }
        await bumpCard(t, e.id, clamp.built);
        return posted;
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
  posted.settled = await settleErrand(t, e.id, config.errands.lifetimeHours, closing(clamp));
  if (!posted.settled) return posted;
  // Milestone 2 (R1, D12): the final is an obligation fixed to the endpoint the settling froze (`oweFinals`), so a final queued later
  // still covers exactly the thread to `end_seq`. Clamped (milestone 1), the final owed as before.
  if (reportsBuilt(clamp.built)) {
    posted.queued = await takeFinals(t, e.id, clamp);
    return posted;
  }
  // (I3's flip: the post's own clamp — the default is the lifted constants now, which would queue milestone 1's final as milestone 2's.)
  const queued = await queueTurn(t, e.id, "initiator", "final", clamp);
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
      ? await endErrand(t, e.id, "unavailable", { cause: "deleted", side, ...closing(clamp) })
      : ag.disabled
        ? await endErrand(t, e.id, "declined", { side, ...closing(clamp), ...(reportsBuilt(clamp.built) ? { targetLine: side === "target" ? ("stopped_b" as const) : ("peer_stopped" as const) } : {}) })
        : await endErrand(t, e.id, "unavailable", { cause: "paused", side, ...closing(clamp) });
  if (ended === null) return null;
  // (R4 re-review 2) X's final is owed whichever side cannot go on — as every other ending owes it (`stopForBudget`, `settleAtPost`): an
  // unavailable X's final is refused at its admission with that cause recorded, which is what lets A ask for the summary once X is back.
  const queued = await takeFinals(t, e.id, clamp);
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
 *
 * External Agents, slice B (D5): B's words would pass the turn to an EXTERNAL X, which takes no step (`externalParty`) — the side that
 * must act cannot, so the thread settles as at 2, provisionally: both finals owed, Y's obsolete turn cancelled, nothing queued for X
 * but its final. B's words never owe X a run of their own.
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
  const met = fuseMet(now, clamp.turnsPerSide ?? 1, config.errands.lifetimeHours);
  const fuse: ThreadOutcome | null = met ?? (next === "initiator" && !isPerson(now) && (await externalParty(t, now.initiatorId)) ? "provisional" : null);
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
  return oweAndTakeX(t, e, clamp);
}

/** The closing's option of the two base actions (store.ts `endErrand` / `settleErrand`), from a queue's clamp: what is built, once reports go by obligation. */
export const closingOf = (built?: Built): { built?: Built } => (reportsBuilt(built) && built ? { built } : {});
const closing = (clamp: QueueClamp): { built?: Built } => closingOf(clamp.built);

/**
 * I3 step 4 (design I3-5, taker 1): right after a closing (the base action owed both finals; the caller holds S's row), each side's final
 * queued when its Agent has no run in S — X's, and across owners Y's (`takeTargetReport`: a run for A, lane `others`). The first run
 * queued (X's before Y's) for the caller to announce; the other is the worker's next claim. Null clamped, or for an errand that never opened.
 */
export async function takeFinals(t: Tx, errandId: string, clamp: QueueClamp = {}): Promise<QueuedTurn | null> {
  if (!reportsBuilt(clamp.built)) return null;
  const e = await lockErrand(t, errandId);
  if (!e || e.conversationId === null || e.openedAt === null) return null;
  const x = await takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId }, clamp);
  const y =
    e.ownerId === e.targetOwnerId
      ? null
      : ((await takeOwed(t, { agentId: e.targetId, conversationId: e.conversationId }, clamp)) ?? (await takeTargetReport(t, { agentId: e.targetId, conversationId: e.conversationId }, clamp)));
  return x ?? y;
}

async function oweAndTakeX(t: Tx, e: ErrandRow, clamp: QueueClamp): Promise<QueuedTurn | null> {
  // Fix round 1, finding 9: a final of X's already queued or running for this errand (it took the obligation as it was queued) is that
  // obligation — owed again beside it, it would run a second paid call whose report the one-final rule then drops.
  const active = await t.query(
    "select 1 from agent_runs where errand_id = $1 and agent_id = $2 and errand_step = 'report' and errand_report = 'final' and status in ('queued', 'running') limit 1",
    [e.id, e.initiatorId],
  );
  if ((active.rowCount ?? 0) > 0) return null;
  await oweFinal(t, e.id, "initiator");
  return takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId! }, clamp);
}

/**
 * Milestone 2, R5 (D12): takes the oldest runnable target report obligation (`final` or `late`) of Agent `at.agentId` in S
 * (`at.conversationId`) and queues a run for it (lane `others`, caller A, covering `upto_seq`, obligation row kept — never deleted).
 * Only when lifted (`reportsBuilt(clamp.built)`) and cross-owner (`e.owner_id <> e.target_owner_id`: a same-owner thread has X's final
 * alone). Fallback after `store.takeOwed` while frozen `store.ts` `LIFTED_RUNNABLE` excludes target reports (written need). Null clamped
 * or when Y has an active run in S.
 */
export async function takeTargetReport(t: Tx, at: { agentId: string; conversationId: string }, clamp: QueueClamp = {}): Promise<QueuedTurn | null> {
  if (!reportsBuilt(clamp.built)) return null;
  const { rows } = await t.query<{
    id: string;
    owner_id: string;
    target_owner_id: string;
    target_id: string;
    conversation_id: string;
    revision: number;
    kind: "final" | "late";
    upto_seq: string | null;
  }>(
    `select e.id, e.owner_id, e.target_owner_id, e.target_id, e.conversation_id, e.revision, o.kind, o.upto_seq::text as upto_seq
       from errands e
       join lateral (
         select o.kind, o.upto_seq from errand_owed o
          where o.errand_id = e.id and o.side = 'target' and o.kind in ('final', 'late')
            and o.refused_at is null and o.report_id is null
            and ((o.kind = 'final' and e.state in ('done', 'ended') and (o.upto_seq is not null or e.end_seq is not null))
              or (o.kind = 'late' and e.state = 'done'))
          order by case o.kind when 'final' then 1 else 2 end
          limit 1
       ) o on true
      where e.target_id = $1 and e.conversation_id = $2 and e.owner_id <> e.target_owner_id
      order by e.created_at, e.id
      limit 1
      for update of e skip locked`,
    [at.agentId, at.conversationId],
  );
  const row = rows[0];
  if (!row) return null;
  const active = await t.query(
    "select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1",
    [at.agentId, at.conversationId],
  );
  if ((active.rowCount ?? 0) > 0) return null;
  if (row.upto_seq === null) {
    await t.query(
      `update errand_owed o set upto_seq = case when o.kind = 'final' then coalesce(e.end_seq, s.seq) else s.seq end
         from errands e, (select coalesce(max(m.seq), 0) as seq from messages m where m.conversation_id = $3) s
        where o.errand_id = $1 and o.side = 'target' and o.kind = $2 and o.upto_seq is null and e.id = o.errand_id`,
      [row.id, row.kind, row.conversation_id],
    );
  }
  const inserted = await t.query<RunRow>(
    `with o as (select o.upto_seq, o.revision from errand_owed o where o.errand_id = $4 and o.side = 'target' and o.kind = $5),
          c as (select coalesce((select upto_seq from o), (select coalesce(max(m.seq), 0) from messages m where m.conversation_id = $1)) as seq)
     insert into agent_runs as r (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                                  asker_ids, errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq)
     select 'reply', 'queued', $1, $2, $3, $6, 'others', 'agent', c.seq, '{}'::bigint[],
            array[$6::uuid], $4, 'report', $5, null, coalesce((select revision from o), $7), null
       from c
     returning ${RUN_COLUMNS}`,
    [row.conversation_id, row.target_id, row.target_owner_id, row.id, row.kind, row.owner_id, row.revision],
  );
  return {
    ownerId: row.target_owner_id,
    conversationId: row.conversation_id,
    run: toWireRun(inserted.rows[0]!),
    errand: { step: row.kind, own: false, errandId: row.id },
  };
}

/**
 * Milestone 2, R5 (D12): after an ending or settling (`end_seq` frozen; the caller holds S's row and may hold the errand's), Y's final owed
 * by obligation (`oweFinal`: at `end_seq`, once, never after Y's final is written, cross-owner only — a same-owner thread has X's final
 * alone) and queued when Y has no run in S (`takeOwed` ?? `takeTargetReport`). Clamped, same-owner, or never opened: null, writes nothing.
 */
export async function oweTargetFinal(t: Tx, errandId: string, clamp: QueueClamp = {}): Promise<QueuedTurn | null> {
  if (!reportsBuilt(clamp.built)) return null;
  const e = await lockErrand(t, errandId);
  if (!e || e.conversationId === null || e.openedAt === null || e.ownerId === e.targetOwnerId) return null;
  const active = await t.query(
    "select 1 from agent_runs where errand_id = $1 and agent_id = $2 and errand_step = 'report' and errand_report = 'final' and status in ('queued', 'running') limit 1",
    [e.id, e.targetId],
  );
  if ((active.rowCount ?? 0) > 0) return null;
  await oweFinal(t, e.id, "target");
  return (await takeOwed(t, { agentId: e.targetId, conversationId: e.conversationId }, clamp)) ?? (await takeTargetReport(t, { agentId: e.targetId, conversationId: e.conversationId }, clamp));
}

/**
 * A message written in S while a `done` errand there listens (plan B8a; v2 §3.5; milestone 2, R5: both sides), in the message's own
 * transaction, under S's row: null when S holds no such errand (`listening_until` ahead of the message's time), also once its row,
 * waited for, says it no longer does — the caller goes on as before (the owner's interjection). Otherwise both Agents' rows are locked (`lockAgentsOf`), then the listening errand's (the newest, should there be more),
 * and the message is a late one: its writer's side is the side whose owner wrote it (an owner of both sides — the same owner's errand — is
 * no one's other side: nothing), and the OTHER side is owed a `late` report only while that side's late reports are under `lateReports`.
 * Clamped (M1): only X reports (only B's message owes one). Lifted (R5, D12): A's message owes Y a `late` report too (never after an End:
 * only `done` threads listen). It queues no turn, stops nothing and is counted nowhere. `{ queued }`: the run it queued (null when owed,
 * capped, or nothing).
 *
 * External Agents, slice B (D5; design 2026-12-01 §2.3 "Identity kept", §2.6 errand items): B's later words owe an EXTERNAL X no late
 * report — nothing is owed and nothing queued. They wait as a 留言 of the errand in X's list (`leaveLate`: one call a message, its errand
 * turn `report` / `late`, its caller A in A's own lane), which only its owner's 让它处理 turns into a run (`owner_release`); unreleased, it
 * expires with the listening or after seven days (S4's sweep). `waiting`: the owner's notices it is due, for the caller to push after
 * commit (runs.ts `Triggered.waiting`).
 */
export async function lateMessage(
  t: Tx,
  conversationId: string,
  senderId: string,
  config: { errands: { lateReports: number } } & WithExternal,
  clamp: QueueClamp = {},
): Promise<{ queued: QueuedTurn | null; waiting?: WaitingNotice[] } | null> {
  const listening = await t.query<{ id: string }>(
    "select id from errands where conversation_id = $1 and state = 'done' and listening_until > now() order by created_at desc, id desc limit 1",
    [conversationId],
  );
  const found = listening.rows[0];
  if (found === undefined) return null;
  const id = found.id;
  await lockAgentsOf(t, conversationId);
  const e = await lockErrand(t, id);
  // Still listening, compared in PostgreSQL at full precision (fix round 2, ruling 4: never through a millisecond `Date`), at the
  // message's own time — its transaction's start, `now()`, which is its `created_at`, the time the report derivation reads it at
  // (loaders.ts `unreportedSpeech`: `created_at` at or before `listening_until`) — so the two never disagree about it; and on the
  // errand as it is now that its row is ours: an End or a cut of the listening that committed while this send waited is seen.
  const still = e ? (await t.query<{ on: boolean }>("select coalesce(listening_until > now(), false) as on from errands where id = $1", [id])).rows[0]?.on === true : false;
  // No longer a thread listening at the message's time: as if the lookup had found none — the caller goes on with the owner's
  // ordinary interjection, as for a thread that had stopped listening before the send began.
  if (!e || e.state !== "done" || e.conversationId !== conversationId || !still) return null;
  const writer: Side | null = e.ownerId === e.targetOwnerId ? null : senderId === e.ownerId ? "initiator" : senderId === e.targetOwnerId ? "target" : null;
  const lifted = reportsBuilt(clamp.built);
  // At M1 (clamped) only the initiator writes reports: only a message of the target's side owes one. Lifted (R5), both sides do.
  if (writer === null || (!lifted && writer !== "target")) return { queued: null };
  const reportSide: Side = writer === "target" ? "initiator" : "target";
  // R1S: once reports go by obligation, a message with nothing a report could relay (a file without a caption) owes nothing — a late one
  // owed for it would only end with nothing to tell.
  if (lifted && !(await unreportedSpeech(t, e.id, null, reportSide))) return { queued: null };
  const external = reportSide === "initiator" && (await externalParty(t, e.initiatorId));
  if (external) return { queued: null, waiting: await leaveLate(t, e, config.external) };
  if (!(await oweLate(t, e, config, clamp, reportSide, false))) return { queued: null };
  const agentId = reportSide === "initiator" ? e.initiatorId : e.targetId;
  // Queued at once when that side's Agent has no run in S, else left for that run's end.
  const queued =
    (await takeOwed(t, { agentId, conversationId }, clamp)) ??
    (reportSide === "target" ? await takeTargetReport(t, { agentId, conversationId }, clamp) : null);
  return { queued };
}

/**
 * Slice B (D5): the other owner's message just written in S (the caller holds S's row: it is S's last) kept as ONE call of errand `e`'s 留言
 * for its external initiator — through the external seam (`leaveWaiting`), in this transaction: its errand turn the late report it would
 * have been (`report` / `late`, at the errand's revision), its caller the errand's owner in the owner's own lane (what a late report's
 * run is admitted as, port-impl.ts `errandAccess`), fresh (`converted` false: nobody's minute counts a call in lane `own`). Nothing kept
 * without the seam, or past the Agent's 200 waiting calls (S4's far fuse). The owner's notices it is due.
 */
async function leaveLate(t: Tx, e: ErrandRow, seam: WithExternal["external"]): Promise<WaitingNotice[]> {
  if (seam === undefined || e.conversationId === null) return [];
  const last = await t.query<{ seq: string }>("select coalesce(max(seq), 0)::text as seq from messages where conversation_id = $1", [e.conversationId]);
  const seq = Number(last.rows[0]!.seq);
  if (!(seq > 0)) return [];
  const kept = await seam.leaveWaiting(t, {
    agent: { id: e.initiatorId, ownerId: e.ownerId },
    conversationId: e.conversationId,
    seqs: [seq],
    caller: { id: e.ownerId, lane: "own" },
    triggeredBy: "human",
    askers: null,
    errand: { id: e.id, step: "report", report: "late", turn: null, revision: e.revision },
    converted: false,
  });
  return kept.outcome === "kept" ? kept.notices : [];
}

/**
 * Fix round 3, ruling 2 (`lateMessage`'s statement): `side`'s late report owed under the cap, each late report counted once. Whether it is.
 * Milestone 2 (R1, R5; fix round 1, finding 6), once reports go by obligation (`clamp`'s `built`): a REFUSED final (D12: waiting for its
 * owner's press) does not keep the late one from being owed beside it — it covers only to `end_seq`, the late one what came after — and a
 * late message past the cap says so to A once (`late_spent`, §4), and says nothing to B (§4: B reads `—`).
 */
async function oweLate(t: Tx, e: ErrandRow, config: { errands: { lateReports: number } }, clamp: QueueClamp = {}, side: Side = "initiator", external?: boolean): Promise<boolean> {
  // Slice B (D5): an EXTERNAL initiator is owed no late report by anything (`external`: read here unless the caller has) — the other
  // owner's later words are its 留言 (`lateMessage`), and no line says a report was "spent" that was never X's to write by itself.
  if (side === "initiator" && (external ?? (await externalParty(t, e.initiatorId)))) return false;
  if (!reportsBuilt(clamp.built)) return oweLateM1(t, e.id, config);
  if (side === "target" && e.ownerId === e.targetOwnerId) return false;
  // Fix round 2 (findings 3, 5, 6): the late one is owed BESIDE whatever else the side owes — a final by obligation covers only to `end_seq`,
  // the late one what came after, so a final owed and then refused never takes later words with it.
  // R1S (migration 084's trigger): a late obligation is FIXED to S's last seq as it is owed (`upto_seq`: under S's row, the message that
  // owes it is the last), and that endpoint never moves. While one stands (or is refused awaiting delivery of its line), this message is
  // past its endpoint: derived when that one is discharged (deliver.ts `storeDelivery`), never merged into it.
  const pending = await t.query("select 1 from errand_owed o where o.errand_id = $1 and o.side = $2 and o.kind = 'late'", [e.id, side]);
  if ((pending.rowCount ?? 0) > 0) return true;
  const col = side === "initiator" ? "initiator_late" : "target_late";
  const states = side === "initiator" ? "state in ('open', 'done')" : "state = 'done' and owner_id <> target_owner_id";
  const under = await t.query(`select 1 from errands where id = $1 and ${states} and ${col} < $2`, [e.id, config.errands.lateReports]);
  if ((under.rowCount ?? 0) > 0) {
    await t.query(
      `insert into errand_owed (errand_id, side, kind, revision, upto_seq)
       select e.id, $2, 'late', e.revision, (select coalesce(max(m.seq), 0) from messages m where m.conversation_id = e.conversation_id)
         from errands e where e.id = $1`,
      [e.id, side],
    );
    return true;
  }
  if (side === "initiator") await addDelivery(t, { errandId: e.id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: "late_spent" });
  return false;
}

/**
 * R1S (S2), R5: what re-deriving a late report after a discharge needs — the cap (`lateReports`), the clamp, and which side (`side`,
 * default `"initiator"`). A caller without the configuration (a test's pause) passes none: the cap is then 0, so words past the endpoint
 * are TOLD (`late_spent` for A, nothing for B), never owed beyond a cap nobody gave.
 */
export interface LateCtx {
  config?: { errands: { lateReports: number } };
  clamp?: QueueClamp;
  side?: Side;
}

/**
 * R1S (S2: late obligations are derived, never merged), R5 (both sides): right after a report obligation of errand `e` was DISCHARGED —
 * its report posted, or refused with its line — in that transaction: whether the other owner's words past `after` (its endpoint) are still
 * unreported (loaders.ts `unreportedSpeech`: past what `side`'s reports cover too, written while the thread listened), and if so a NEW late
 * obligation for them, fixed to S's last seq, under the cap (`oweLate`). Only once reports go by obligation, on a `done` errand. True iff a
 * late one is owed now.
 *
 * R5 fix round 1, finding 3: with no `side` given (the outbox's discharge, deliver.ts, which names only the endpoint), the side is the one
 * whose obligation at `after` stands discharged (`dischargedSides`) — Y's late one discharged derives A's words for Y, never B's for X; two
 * finals at the same `end_seq` derive for each side discharged there (a derivation owes only what no report of that side covers).
 */
export async function deriveLate(t: Tx, e: ErrandRow, after: number, late: LateCtx = {}): Promise<boolean> {
  const clamp = late.clamp ?? {};
  if (!reportsBuilt(clamp.built)) return false;
  const now = await lockErrand(t, e.id);
  if (!now || now.state !== "done" || now.conversationId === null) return false;
  const sides: Side[] = late.side !== undefined ? [late.side] : await dischargedSides(t, e.id, after);
  let owed = false;
  for (const side of sides) {
    if (side === "target" && now.ownerId === now.targetOwnerId) continue;
    if (!(await unreportedSpeech(t, e.id, after, side))) continue;
    if (await oweLate(t, now, late.config ?? { errands: { lateReports: 0 } }, clamp, side)) owed = true;
  }
  return owed;
}

/**
 * R5 fix round 1, finding 3: the sides whose final or late obligation of errand `errandId` fixed to `after` stands discharged (its report in
 * its owner's chat, or its refusal's line) — the obligation an outbox discharge just closed. None found: the initiator's (milestone 2's
 * earlier rule).
 */
async function dischargedSides(t: Tx, errandId: string, after: number): Promise<Side[]> {
  const { rows } = await t.query<{ side: Side }>(
    `select distinct side from errand_obligations
      where errand_id = $1 and upto_seq = $2 and kind in ('final', 'late') and (report_message_id is not null or refusal_line_id is not null)
      order by side`,
    [errandId, after],
  );
  return rows.length === 0 ? ["initiator"] : rows.map((r) => r.side);
}

/** Milestone 1's `oweLate` statement, exactly. */
async function oweLateM1(t: Tx, errandId: string, config: { errands: { lateReports: number } }): Promise<boolean> {
  const owed = await t.query(
    // (`late` ranks below every other obligation in the store's `owe`: one owed there stays, and no `late` is added beside it. 084: the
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
export async function oweUnread(
  t: Tx,
  errandId: string,
  runId: string,
  config: { errands: { lateReports: number } },
  clamp: QueueClamp = {},
  side: Side = "initiator",
): Promise<QueuedTurn | null> {
  const e = await lockErrand(t, errandId);
  if (!e || e.state !== "done" || e.conversationId === null) return null;
  const byObligation = reportsBuilt(clamp.built);
  if (side === "target" && (!byObligation || e.ownerId === e.targetOwnerId)) return null;
  // A report already owed (the marker) or queued or running (it reads S up to its own `covers_seq`, taken as it was queued, and a message
  // after that is `lateMessage`'s, counted against it) reads what is unread now: nothing more to owe.
  const owed = side === "initiator" ? e.initiatorOwed : e.targetOwed;
  if (owed === "late" || owed === "final") return null;
  const agentId = side === "initiator" ? e.initiatorId : e.targetId;
  const busy = await t.query(
    "select 1 from agent_runs where errand_id = $1 and agent_id = $2 and errand_step = 'report' and status in ('queued', 'running') limit 1",
    [errandId, agentId],
  );
  if ((busy.rowCount ?? 0) > 0) return null;
  const run = await t.query<{ covers: string | null }>("select covers_seq::text as covers from agent_runs where id = $1", [runId]);
  // (By obligation, fix round 1, findings 6 and 7: unread past what the reports cover; past the cap, `late_spent` for A, nothing for B.)
  // (P4, N3: a person errand's thread is its tagged messages — P's untagged chat with X is never a report's.)
  const person = isPerson(e) ? { person: true } : {};
  if (!(await unreadInThread(t, { errandId, upTo: Number(run.rows[0]?.covers ?? 0), ...(byObligation ? { byObligation } : {}), ...(side === "target" ? { side } : {}), ...person }))) return null;
  if (!(await oweLate(t, e, config, clamp, side))) return null;
  // The same clamp for selecting as for owing. Even a milestone 1 report must not pick up a lifted turn in its place.
  return (
    (await takeOwed(t, { agentId, conversationId: e.conversationId }, clamp)) ??
    (side === "target" ? await takeTargetReport(t, { agentId, conversationId: e.conversationId }, clamp) : null)
  );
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
      for (const r of mine) {
        if (r.id === undefined || !isReportOfParty(r, e)) continue;
        const side: Side = r.agent_id === e.initiatorId ? "initiator" : "target";
        const late: LateCtx = { clamp: { built: o.built!, turnsPerSide: 1 }, side, ...(o.lateReports !== undefined ? { config: { errands: { lateReports: o.lateReports } } } : {}) };
        await refuseReport(t, e, { id: r.id, report: r.errand_report as "final" | "late", side }, late);
      }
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
    // (I3-4, design v3: this caller holds run rows, not S's — lifted, an open errand is halted and ended after commit, store.ts `endOrHalt`.)
    const ended = await endOrHalt(t, id, "unavailable", o.withSide ? { cause, side } : { cause }, reportsBuilt(o.built));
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
 * - an `extension` → milestone 1: nothing here. Milestone 2, R7 (D9), once extensions are built: on an `open` errand, its `passed` row owed
 *   again once (`recoverExtension`), the second death `unavailable` (`lost`, X's side; B told `peer_stopped`: `endLostExtension`).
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
  // I3-4 (design v3): an open errand marked for its ending (store.ts `endOrHalt`) — the run that ends here was halted with it, and the
  // ending is `endDeferred`'s, on its way: nothing is queued again, lost or ended from this run. Lifted only (one read; clamped none).
  if (reportsBuilt(clamp.built) && e.state === "open" && end.status !== "done" && (await isHalted(t, e.id))) return { queued: null, ended: null };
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
    ended = await endErrand(t, e.id, "unavailable", { cause: "lost", side: run.side, ...closing(clamp) });
  };
  const again = (o: { free?: boolean } = {}) => requeueOnce(t, e.id, run.side, owedOf(run, e), { ...clamp, ...o });
  if (cause !== null) {
    if (finalOfInitiator) await doneLine();
    ended = await endErrand(t, e.id, "unavailable", { cause, side: run.side, ...closing(clamp) });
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
        // External Agents (the errands page D4, slice A; correcting design §4.2 / wiring EI-11 for TURNS): an external turn lost after its
        // product accepted it (`agent_lost`) goes by the rule below as any failed turn — queued once more, then that side unavailable — never
        // left idle for its owner's 重试: a thread does not wait on an owner. Its product has only the site's tools and a stale attempt's post
        // is fenced (§4.2), so the one cost of trying again is one more launch, counted by the key rule. (`retryLostTurn` stays for a turn
        // left so before this rule.)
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
        if (run.side !== "initiator" && !(reportsBuilt(clamp.built) && run.report === "interim" && e.targetConsults > 0)) break;
        // Fix round 3, ruling 1: a report whose access ended (refused at its begin or at its post: a switch off, `reach` refused; or marked so
        // by an ending elsewhere) is not tried again. A live errand was ended where that was found; a `done` one gets its one outcome here:
        // it stops listening (no later message owes a report), no report of it stays owed, and X's final closes on A's screen (`done` line).
        if (end.status === "cancelled" && end.error === "access_ended") {
          // R1S (migration 084's trigger: a report obligation ends only by its report or a told refusal): once reports go by obligation (X's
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
          await owe(t, e.id, run.side, "interim", { keep: true, ...clamp });
          if (e.conversationId !== null) queued = await takeOwed(t, { agentId: run.side === "initiator" ? e.initiatorId : e.targetId, conversationId: e.conversationId }, clamp);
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
      case "extension": {
        // Milestone 2, R7 (D9): X's extension that ended without its post (lost, refused at its post, interrupted) while its thread is still
        // open and its row `passed` — the obligation its queueing took is owed again EXACTLY ONCE (extension.ts `recoverExtension`, the one
        // retry the sweep's recovery shares; `takeOwed` below queues it); its second death ends the thread lost on X's side, as a turn lost
        // twice does (`lost`, then both finals below). Anything else (not built, not open, the row not `passed`, something still keeping it)
        // changes nothing here.
        if (!extensionsBuilt(clamp.built) || e.state !== "open") break;
        // (R7 fix round 1, finding 7: the ending the sweep's recovery makes — `endLostExtension`, B told `peer_stopped` — not a bare `lost`.)
        if ((await recoverExtension(t, e, clamp.built!)) === "spent") ended = await endLostExtension(t, e.id, clamp.built!);
        break;
      }
      default:
        break;
    }
  }
  // Milestone 2 (R1, R5; D12): an ending here (for a cause, or a turn lost twice) owes X's final at the frozen endpoint — unless X itself is
  // what cannot run (paused, deleted, its model gone) — and, across owners, Y's final beside it (`oweFinal(target)`). Never from a report's
  // own end (except an interim, fix round 1 finding 4). Clamped: nothing (`reportsBuilt` / `oweFinals`).
  // (R7 fix round 1, finding 6: an extension too long for X's context is its whole thread and A's addition — X's final reads revision R's
  // set in pages, so it is still owed.)
  const xCannot =
    run.side === "initiator" && (cause === "paused" || cause === "deleted" || cause === "model" || (cause === "too_long" && run.step !== "extension"));
  if (ended !== null && (run.step !== "report" || run.report === "interim")) {
    // (I3 step 4: both finals are owed by the ending itself; an X that cannot run has its final refused at its admission, which tells A
    // and leaves the button.)
    if (!xCannot) queued ??= await takeFinals(t, e.id, clamp);
  }
  const conversationId = run.step === "opening" ? e.ownConversationId : e.conversationId;
  if (conversationId !== null) queued ??= await takeOwed(t, { agentId: run.side === "initiator" ? e.initiatorId : e.targetId, conversationId }, clamp);
  // I3 step 4 (its review #1; design I3-5, taker 2): Y's slot is free now — a target report owed there (Y's final after the very answer
  // that settled the thread, a late one) is taken at this run's end, as X's is by `takeOwed`. Lifted, across owners (`takeTargetReport`).
  if (conversationId !== null && run.side === "target" && run.step !== "opening") queued ??= await takeTargetReport(t, { agentId: e.targetId, conversationId }, clamp);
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
  run: RunErrand & { id: string; report: "final" | "late"; side: Side },
  end: RunEnd,
  clamp: QueueClamp = {},
  config?: { errands: { lateReports: number } },
): Promise<RunEndedResult> {
  const e = await lockErrand(t, run.errandId);
  if (!e || e.conversationId === null) return { queued: null, ended: null };
  const side = run.side;
  const agentId = side === "initiator" ? e.initiatorId : e.targetId;
  const owedOfSide = async () =>
    (await takeOwed(t, { agentId, conversationId: e.conversationId! }, clamp)) ??
    (side === "target" ? await takeTargetReport(t, { agentId, conversationId: e.conversationId! }, clamp) : null);
  // (R1S, S2: what a late one's refusal re-derives with — the cap, this side and this clamp.)
  const late: LateCtx = { clamp, side, ...(config ? { config } : {}) };
  const page = await t.query<{ paged: boolean }>(
    "select (errand_basis is not null and errand_thread_seq < covers_seq) as paged from agent_runs where id = $1",
    [run.id],
  );
  if (page.rows[0]?.paged === true) return { queued: (await nextPage(t, run.id)) ?? (await owedOfSide()), ended: null };
  if (end.status === "done") {
    // R1S, R5: a late one that ended with nothing to tell (`NOTHING_NEW`: nothing readable in its range — a message there was taken back
    // since it was owed) wrote no report, so its obligation still stands — and would be queued again for ever. Recorded refused, told
    // (`late_spent` for A, `stopped_b` for B): nothing of it is relayed.
    if (run.report === "late") {
      const stands = await t.query(
        `select 1 from errand_owed o join agent_runs r on r.id = $2
          where o.errand_id = $1 and o.side = $3 and o.kind = 'late' and o.refused_at is null and o.report_id is null
            and o.upto_seq is not null and o.upto_seq <= r.covers_seq`,
        [e.id, run.id, side],
      );
      if ((stands.rowCount ?? 0) > 0) await refuseTold(t, e, "late", { side });
    }
    return { queued: await owedOfSide(), ended: null };
  }
  const cause = causeOf(end, run.step);
  const final = run.report === "final";
  if (cause === "money" && final) {
    // Fix round 2, finding 1 (§5) & R5 (D12): X's final refused for A's points → `points_self` + `no_summary`; Y's final refused for A's
    // share, B's N or B's own points → `no_summary_b` (nothing to A, no `done_b`). A refusal of the owner's press, refused already, counts
    // a try and says nothing more (`refuseTold`).
    await refuseTold(t, e, "final", {
      side,
      from: run.id,
      line:
        side === "initiator"
          ? async (key) => {
              await addDelivery(t, { errandId: e.id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: "points_self" });
              return lineTo(t, e, "initiator", "no_summary", 0, key);
            }
          : (key) => lineTo(t, e, "target", "no_summary_b", 0, key),
    });
    return { queued: await owedOfSide(), ended: null };
  }
  // (R5 fix round 1, finding 6: Y's LATE report refused for the money is told as any refused late one of Y's — `stopped_b` at its endpoint,
  // `refusedLine` below — never `no_summary_b`, which says Y's summary could not be written: a late one follows a final, often written.)
  // A live errand (stray ticket): `runEnded`'s rule, which ends it for the cause.
  // (Its access ended: a switch or `reach` found closed at its begin or its post, which mark the run `access_ended` — not a ticket its
  // errand did not admit as it is, `no_access`, unmarked: that one goes by the loss rule below, owed again at its own endpoint held to
  // `end_seq`, once.)
  const access =
    end.status === "cancelled" &&
    end.error === "access_ended" &&
    (await t.query<{ marked: boolean }>("select interrupted = 'access_ended' as marked from agent_runs where id = $1", [run.id])).rows[0]?.marked === true;
  if ((cause !== null || access) && (e.state === "drafting" || e.state === "holding" || e.state === "open")) return runEnded(t, run, end, clamp, config);
  // Slice B (D5): an EXTERNAL X's late report runs only as its owner's release of a 留言 (`owner_release`; a stray ticket of the errands'
  // own is asked nothing it may run and ends here too). It answers no obligation: none is kept, owed again or refused with a line —
  // its 留言 reopens for its owner by S4's rule (waiting.ts `settleWaitingRun`: the item with 重试). Its access ended still stops the listening.
  if (run.report === "late" && side === "initiator" && (await externalParty(t, e.initiatorId))) {
    if (access && e.state === "done") await closeReports(t, e, late, side);
    return { queued: await owedOfSide(), ended: null };
  }
  if (cause !== null || access) {
    await refuseReport(t, e, run, late);
    // (C2, R1S review; R2S D3: the listening stops here, its cutoff HELD while anything whose discharge derives stands — `closeReports`.)
    if (access && e.state === "done") await closeReports(t, e, late, side);
    return { queued: await owedOfSide(), ended: null };
  }
  const runs = final ? e.state === "done" || e.state === "ended" : e.state === "done";
  if (!runs) return { queued: await owedOfSide(), ended: null };
  const lost = await t.query<{ n: number }>(`select ${LOST_RUNS} as n from agent_runs r where r.id = $1`, [run.id]);
  const n = lost.rows[0]?.n ?? 1;
  // A final its owner's press ran (its obligation stands, refused: store.ts `queueSummary` leaves it): tried again once as that press — the
  // owner's own run — and lost again, left for the button (the refused obligation and its `no_summary`/`no_summary_b` stand; no other line).
  const refused = final && ((await t.query(REFUSED_FINAL, [e.id, side])).rowCount ?? 0) > 0;
  if (refused) return { queued: (n < 2 ? await queueSummary(t, e.id, side) : null) ?? (await owedOfSide()), ended: null };
  if (n >= 2) {
    await refuseReport(t, e, run, late);
    return { queued: await owedOfSide(), ended: null };
  }
  await keepOwed(t, run.id);
  return { queued: await owedOfSide(), ended: null };
}

/** Whether a run of errand `e` is a party's final or late report (the reports that go by obligation: X's always, Y's across owners). */
function isReportOfParty(
  r: Pick<CancelledRun, "agent_id" | "errand_step" | "errand_report">,
  e: Pick<ErrandRow, "initiatorId" | "targetId" | "ownerId" | "targetOwnerId">,
): boolean {
  if (r.errand_step !== "report" || (r.errand_report !== "final" && r.errand_report !== "late")) return false;
  return r.agent_id === e.initiatorId || (r.agent_id === e.targetId && e.ownerId !== e.targetOwnerId);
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
 * SQL (`$1` the errand, `$2` the side): `side`'s final stands refused, waiting for its owner's press — refused, told or about to be, and
 * not written since. R2S: read from every obligation row (`errand_obligations`).
 */
const REFUSED_FINAL = `select 1 from errand_obligations o where o.errand_id = $1 and o.side = $2 and o.kind = 'final' and o.refused_at is not null
  and not exists (select 1 from errand_reports p where p.errand_id = o.errand_id and p.side = $2 and p.kind = 'final')`;

/**
 * SQL: the endpoint report run `r` (of errand row `e`) works to — what its obligation is fixed to: a final's held to its errand's frozen
 * `end_seq` (fix round 1, finding 2: a final is admitted only there), a late one's what the run covers.
 */
const RUN_ENDPOINT = "case when r.errand_report = 'final' then least(r.covers_seq, e.end_seq) else r.covers_seq end";

/**
 * Milestone 2 (R1S, R5; migration 084's trigger `errand_owed_discharge`): X's or Y's final or late report ticket `runId` that ended
 * without its post and without a refusal leaves its obligation owed — its tries brought up to `LOST_RUNS`, its endpoint/kind/revision
 * immutable. Only while its errand still runs it (a final: `done` or `ended`, its side's final not written; a late: `done`; Y's across
 * owners only). Takes the errand's row first. True iff owed now.
 */
export async function keepOwed(t: Tx, runId: string): Promise<boolean> {
  await t.query("select 1 from errands e join agent_runs r on r.errand_id = e.id where r.id = $1 for update of e", [runId]);
  const { rowCount } = await t.query(
    `insert into errand_obligations as o (errand_id, side, kind, revision, upto_seq, tries)
     select r.errand_id, s.side, r.errand_report, r.errand_revision, ${RUN_ENDPOINT}, ${LOST_RUNS}
       from agent_runs r join errands e on e.id = r.errand_id
      cross join lateral (select case when r.agent_id = e.initiator_id then 'initiator' else 'target' end as side) s
      where r.id = $1 and r.errand_step = 'report' and r.errand_report in ('final', 'late')
        and (r.agent_id = e.initiator_id or (r.agent_id = e.target_id and e.owner_id <> e.target_owner_id))
        and (e.state = 'done' or (e.state = 'ended' and r.errand_report = 'final'))
        and not (r.errand_report = 'final' and exists (select 1 from errand_reports p where p.errand_id = e.id and p.side = s.side and p.kind = 'final'))
        and not exists (select 1 from errand_obligations x
                         where x.delivery_key = errand_owed_key(r.errand_id, s.side, r.errand_report, ${RUN_ENDPOINT})
                           and (x.report_message_id is not null or x.refusal_line_id is not null))
     on conflict (errand_id, side, kind) where kind <> 'late' or (report_message_id is null and refusal_line_id is null)
     do update set tries = greatest(o.tries, excluded.tries) where o.refused_at is null`,
    [runId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Fix round 2, R5: a side's report ticket `runId` that its owner's words cancelled before it began (runs.ts `interjection`) — free, as D10
 * has it — still owed (`keepOwed`) and queued at once: the owner's own press again while the final stands refused (`queueSummary`), else
 * what that side's Agent owes in S (`takeOwed` / `takeTargetReport`, under `clamp`).
 */
export async function requeueReport(t: Tx, e: ErrandRow, runId: string, report: "final" | "late", clamp: QueueClamp = {}, side: Side = "initiator"): Promise<QueuedTurn | null> {
  await keepOwed(t, runId);
  if (e.conversationId === null) return null;
  const refused = report === "final" && ((await t.query(REFUSED_FINAL, [e.id, side])).rowCount ?? 0) > 0;
  const agentId = side === "initiator" ? e.initiatorId : e.targetId;
  return (
    (refused ? await queueSummary(t, e.id, side) : null) ??
    (await takeOwed(t, { agentId, conversationId: e.conversationId }, clamp)) ??
    (side === "target" ? await takeTargetReport(t, { agentId, conversationId: e.conversationId }, clamp) : null)
  );
}

/**
 * R1S (S4), R5 (D12: "A press queues that final as the owner's own run: lane `own`, caller that owner, on the owner's own points — B's
 * press is B's points, not the share"): A's press of 「让 {X} 总结一下」 or B's press of 「让 {Y} 总结一下」 — that owner's side's refused
 * final queued as that owner's own run (store.ts `queueSummary`) and, in the same transaction, held to what admission will ask of it: on a
 * site model, that owner's pots (`classOfCall`) must have something left, else 402 `no_quota` inline (rolling back; the button stays). On
 * the owner's own provider key nothing is checked. Null for anything else (stranger, stale version, no refused final on that owner's side,
 * Agent busy in S): the route's `not_found`. Same-owner matches initiator (one final in all: X's).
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
  if (!e) return null;
  const side: Side | null = e.ownerId === o.by ? "initiator" : e.targetOwnerId === o.by ? "target" : null;
  if (side === null || (await cardVersion(t, e.id)) !== o.version) return null;
  const queued = await queueSummary(t, e.id, side);
  if (queued === null) return null;
  const agentId = side === "initiator" ? e.initiatorId : e.targetId;
  const ownerId = side === "initiator" ? e.ownerId : e.targetOwnerId;
  let resolved: Awaited<ReturnType<typeof resolveModel>> = null;
  try {
    resolved = await resolveModel(t, config, { ...(await lockAgent(t, agentId, s)), reasoning: "none" });
  } catch {
    return queued; // (A key that cannot be read: the run's own begin says so.)
  }
  if (resolved === null || resolved.source === "provider") return queued;
  const tier = resolved.tier === "free" ? "free" : "paid";
  const { pots } = await lockPots(t, config, ownerId, o.now);
  if ((await classOfCall(t, { freeTier: tier === "free", freeLeft: pots.A, balance: pots.B })) === null) {
    throw new AppError(402, "no_quota", tier === "free" ? { reason: "free_and_balance", resetsAt: nextSiteMidnight(o.now, config.siteTimezone).toISOString() } : { reason: "balance" });
  }
  return queued;
}

/**
 * R1S, R2S, R5: the `line` delivery that tells errand `e`'s `side` owner (A for initiator, B for target) `code` (number `n`) FOR the
 * obligation whose delivery key is `owedKey` (store.ts `lineFor`) — its id, which that obligation's refusal names (`line_id`). One statement.
 */
function lineTo(
  t: Tx,
  e: Pick<ErrandRow, "id" | "ownerId" | "initiatorId" | "targetOwnerId" | "targetId">,
  side: Side,
  code: LineCode,
  n: number,
  owedKey: string,
): Promise<string> {
  const ownerId = side === "initiator" ? e.ownerId : e.targetOwnerId;
  const agentId = side === "initiator" ? e.initiatorId : e.targetId;
  return lineFor(t, { errandId: e.id, ownerId, agentId, code, n, owedKey });
}

/**
 * R1S (S3), R5: the line a refused report of `side` tells its owner, and its number —
 *  - initiator (X → A): late → `late_spent` (n = upto); done final → `closingLine(e, "initiator")` (n = 0); ended final → `unavailable_self` (n = upto);
 *  - target (Y → B): late (any cause, its owner's money too) → `stopped_b` (n = upto; frozen table has no `late_spent_b`); done final →
 *    `closingLine(e, "target")` (n = 0) — but never `provisional_b` (「…{Y} 在总结里写了」: the summary it names was not written; R5 fix
 *    round 1, finding 6) → `done_b`; ended final → `stopped_b` (n = upto).
 */
function refusedLine(e: Pick<ErrandRow, "state" | "provisional" | "fuse">, side: Side, kind: "final" | "late", upto: number): { code: LineCode; n: number } {
  if (side === "target") {
    if (kind === "late") return { code: "stopped_b", n: upto };
    if (e.state !== "done") return { code: "stopped_b", n: upto };
    const closing = closingLine(e, "target");
    return { code: closing === "provisional_b" ? "done_b" : closing, n: 0 };
  }
  if (kind === "late") return { code: "late_spent", n: upto };
  return e.state === "done" ? { code: closingLine(e, "initiator"), n: 0 } : { code: "unavailable_self", n: upto };
}

/**
 * Milestone 2 (R4, carried K2; R5 W7; D2, D3, §4): the line `side`'s thread closes with once it SETTLED (`done`), chosen from the cause
 * the settling recorded on the row: by the far fuse `fuse_turns` / `fuse_hours` (both sides); provisionally `provisional` (A) /
 * `provisional_b` (B); otherwise `done` (A) / `done_b` (B). At milestone 1 nothing records either: always `done` for initiator.
 */
export function closingLine(e: Pick<ErrandRow, "provisional" | "fuse">, side: Side = "initiator"): LineCode {
  if (e.fuse === "turns") return "fuse_turns";
  if (e.fuse === "hours") return "fuse_hours";
  if (side === "target") return e.provisional ? "provisional_b" : "done_b";
  return e.provisional ? "provisional" : "done";
}

/**
 * R1S, R2S, R5 (migration 084: a report obligation ends only by its report or a TOLD refusal): `side`'s obligation of `kind` on errand `e`
 * recorded refused, naming the line that tells its owner (`line`: else `refusedLine`'s), written for its delivery key — one try more.
 * Discharged in the transaction that STORES that line in the owner's chat (deliver.ts `storeDelivery`). Refused before: one try more and no
 * new line. The caller holds the errand's row. True iff refused now.
 */
async function refuseTold(
  t: Tx,
  e: ErrandRow,
  kind: "final" | "late",
  o: { side?: Side; from?: string; line?: (owedKey: string, upto: number) => Promise<string> } = {},
): Promise<boolean> {
  const side: Side = o.side ?? "initiator";
  if (kind === "final" && ((await t.query("select 1 from errand_reports where errand_id = $1 and side = $2 and kind = 'final'", [e.id, side])).rowCount ?? 0) > 0) return false;
  const row = await t.query<{ id: string; refused: boolean; upto: string | null; named: boolean }>(
    `select id, refused_at is not null as refused, upto_seq::text as upto, report_id is not null as named
       from ${kind === "final" ? "errand_obligations" : "errand_owed"} where errand_id = $1 and side = $2 and kind = $3`,
    [e.id, side, kind],
  );
  const at = row.rows[0];
  if (at?.named === true) return false;
  if (at?.refused === true) {
    await t.query("update errand_obligations set tries = tries + 1 where id = $1", [at.id]);
    return false;
  }
  let upto = at?.upto ?? null;
  if (upto === null && o.from !== undefined) {
    const r = await t.query<{ upto: string | null }>(
      `select (${RUN_ENDPOINT})::text as upto from agent_runs r join errands e on e.id = r.errand_id
        where r.id = $1 and r.errand_id = $2 and r.agent_id = case when $4 = 'initiator' then e.initiator_id else e.target_id end
          and r.errand_step = 'report' and r.errand_report = $3`,
      [o.from, e.id, kind, side],
    );
    upto = r.rows[0]?.upto ?? null;
  }
  if (upto === null && at !== undefined) {
    upto =
      kind === "final"
        ? e.endSeq === null ? null : String(e.endSeq)
        : (await t.query<{ s: string }>("select coalesce(max(seq), 0)::text as s from messages where conversation_id = $1", [e.conversationId])).rows[0]!.s;
  }
  if (upto === null) return false;
  const key = owedKey(e.id, side, kind, Number(upto));
  if (at === undefined) {
    const ended = await t.query<{ id: string; refused: boolean }>("select id, refused_at is not null as refused from errand_obligations where delivery_key = $1", [key]);
    const was = ended.rows[0];
    if (was !== undefined) {
      if (was.refused) await t.query("update errand_obligations set tries = tries + 1 where id = $1", [was.id]);
      return false;
    }
  }
  const named = refusedLine(e, side, kind, Number(upto));
  // Slice B (D6's lost-final line): an EXTERNAL X's final lost for good on a thread settled provisionally is never told `provisional`
  // (「…{X} 在总结里写了」: the summary it names was not written) — A reads `unavailable_self` (「{X} 现在没法继续，这次已结束。」). Read only
  // where that line would be told. (PARKED for an in-site X, whose refused final on such a thread still reads `provisional`: a copy
  // decision outside this slice.)
  const lost = o.line === undefined && named.code === "provisional" && side === "initiator" && (await externalParty(t, e.initiatorId));
  const told: { code: LineCode; n: number } = lost ? { code: "unavailable_self", n: named.n } : named;
  const line = o.line ? await o.line(key, Number(upto)) : (((kind === "final" ? await adoptClosing(t, e, side, key, lost) : null)) ?? (await lineTo(t, e, side, told.code, told.n, key)));
  if (at !== undefined) {
    await t.query("update errand_obligations set refused_at = now(), tries = tries + 1, line_id = $2, upto_seq = coalesce(upto_seq, $3::bigint) where id = $1", [at.id, line, upto]);
  } else {
    await t.query(
      `insert into errand_obligations (errand_id, side, kind, revision, upto_seq, tries, refused_at, line_id)
       select r.errand_id, $5, r.errand_report, r.errand_revision, $3::bigint, 1, now(), $4 from agent_runs r where r.id = $1 and r.errand_id = $2`,
      [o.from, e.id, upto, line, side],
    );
  }
  return true;
}

/**
 * I3 step 4 (design v3, "one held delivery per side"): the line that tells `side`'s owner its FINAL was refused is that side's closing
 * line itself when it is still held (written by the ending or the settling, not yet in the owner's chat, naming no obligation yet) — it
 * is made the refusal's line (its `owed_key` the obligation's), so the owner reads ONE line for the thread's end, never the ending's and
 * then the refusal's with the same words. Worded truthfully: B's `provisional_b` (「…{Y} 在总结里写了」) becomes `done_b` — no summary
 * was written; and (slice B, `lost`) A's `provisional` (「…{X} 在总结里写了」) of an external X whose final is lost becomes
 * `unavailable_self`, for the same reason. Its id; null when no closing line is held (delivered already, an errand closed while clamped):
 * the caller writes the refusal's own line then, as before.
 */
async function adoptClosing(t: Tx, e: ErrandRow, side: Side, key: string, lost = false): Promise<string | null> {
  const ownerId = side === "initiator" ? e.ownerId : e.targetOwnerId;
  const agentId = side === "initiator" ? e.initiatorId : e.targetId;
  const { rows } = await t.query<{ id: string }>(
    `update errand_deliveries d
        set owed_key = $4,
            code = case when d.code = $6::text and not exists (select 1 from errand_deliveries x where x.errand_id = d.errand_id and x.owner_id = d.owner_id
                                                                     and x.kind = 'line' and x.code = $7::text and x.n = d.n)
                        then $7::text else d.code end
      where d.id = (select c.id from errand_deliveries c
                     where c.errand_id = $1 and c.owner_id = $2 and c.agent_id = $3 and c.kind = 'line' and c.message_id is null and c.owed_key is null
                       and c.code = any($5::text[])
                     order by c.id limit 1)
        and not exists (select 1 from errand_deliveries m where m.errand_id = $1 and m.owner_id = $2 and m.kind = 'line' and m.owed_key = $4)
      returning d.id`,
    // (What a held line that names an unwritten summary is told as instead: B's always, A's only for an external X's lost final.)
    [e.id, ownerId, agentId, key, [...CLOSING], side === "target" ? "provisional_b" : lost ? "provisional" : null, side === "target" ? "done_b" : lost ? "unavailable_self" : null],
  );
  return rows[0]?.id ?? null;
}

/**
 * Fix round 2, R1S, R5: a party's final or late report run `run` that cannot be made is recorded refused on its obligation with the line
 * that tells its owner (`refuseTold`).
 */
export async function refuseReport(t: Tx, e: ErrandRow, run: { id: string; report: "final" | "late"; side?: Side }, _late?: LateCtx): Promise<void> {
  await refuseTold(t, e, run.report, { side: run.side ?? "initiator", from: run.id });
}

/**
 * Fix round 2, R1S, R5: every final or late report errand `e` owes `side` (default `"initiator"`, preserving pre-R5 sweep callers; `"target"`
 * or `"both"` for R5/S6) and no run can make now recorded refused where it stands, each told by its own line (`refuseTold`).
 */
export async function refuseReports(t: Tx, e: ErrandRow, _late?: LateCtx, side: Side | "both" = "initiator"): Promise<void> {
  const { rows } = await t.query<{ side: Side; kind: "final" | "late" }>(
    `select side, kind from errand_owed
      where errand_id = $1 and ${side === "both" ? "side in ('initiator', 'target')" : "side = $2"}
        and kind in ('final', 'late') and refused_at is null and report_id is null
      order by side, kind`,
    side === "both" ? [e.id] : [e.id, side],
  );
  for (const r of rows) await refuseTold(t, e, r.kind, { side: r.side });
}

/**
 * SQL (`errands e`): either side still has a report on its way whose DISCHARGE derives the other owner's words past its endpoint (engine.ts
 * `deriveLate`, read against the cutoff those words were written under, `listening_until`) — a late one owed (refused or not: its told line
 * not stored yet), or a final whose report is written and not yet in its owner's chat. While one stands the listening cutoff is kept.
 */
export const DERIVES_LATER = `exists (select 1 from errand_owed o where o.errand_id = e.id and o.side in ('initiator', 'target')
  and (o.kind = 'late' or (o.kind = 'final' and o.report_id is not null)))`;

/**
 * C2 (R1S review), R2S (D3), R3 (K3), R5: a `done` errand `e` whose access ended — every report `side` owes refused with its line
 * (`refuseReports`) — stops listening, holding `listening_until` at `clock_timestamp()` while anything whose discharge derives stands
 * (`DERIVES_LATER`). The caller holds the errand's row.
 */
async function closeReports(t: Tx, e: ErrandRow, late?: LateCtx, side: Side = "initiator"): Promise<void> {
  await refuseReports(t, e, late, side);
  await t.query(
    `update errands e set listening_until = case when e.listening_until is not null and ${DERIVES_LATER} then least(e.listening_until, clock_timestamp()) end where e.id = $1`,
    [e.id],
  );
}

/**
 * Milestone 2 (R1, R5; D12): the next page of the report obligation whose page run `runId` posted — a run of the same kind, Agent, owner,
 * caller and lane (the owner's own press stays the owner's own), the same endpoint (`covers_seq`) and revision, queued in this transaction
 * (its page begins where `runId`'s ended: loaders.ts `pageBefore`). Only while its errand still runs it (a final: `done` or `ended`; a late:
 * `done`; Y's across owners only), its side's final not written, and that Agent has no run in S. Null otherwise.
 */
async function nextPage(t: Tx, runId: string): Promise<QueuedTurn | null> {
  const { rows } = await t.query<RunRow & { owner_id: string; conversation_id: string; errand_id: string; errand_report: "final" | "late" }>(
    `insert into agent_runs as r (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                                  asker_ids, errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq)
     select o.purpose, 'queued', o.conversation_id, o.agent_id, o.owner_id, o.caller_id, o.lane, o.triggered_by, o.covers_seq, '{}'::bigint[],
            o.asker_ids, o.errand_id, 'report', o.errand_report, null, o.errand_revision, null
       from agent_runs o join errands e on e.id = o.errand_id
      where o.id = $1 and o.errand_step = 'report' and o.errand_report in ('final', 'late')
        and (o.agent_id = e.initiator_id or (o.agent_id = e.target_id and e.owner_id <> e.target_owner_id))
        and (e.state = 'done' or (e.state = 'ended' and o.errand_report = 'final'))
        and not exists (select 1 from errand_reports p
                         where p.errand_id = e.id and p.side = case when o.agent_id = e.initiator_id then 'initiator' else 'target' end
                           and p.kind = 'final' and o.errand_report = 'final')
        and not exists (select 1 from agent_runs a where a.agent_id = o.agent_id and a.conversation_id = o.conversation_id and a.status in ('queued', 'running'))
     returning ${RUN_COLUMNS}, r.owner_id, r.conversation_id, r.errand_id, r.errand_report`,
    [runId],
  );
  const r = rows[0];
  return r ? { ownerId: r.owner_id, conversationId: r.conversation_id, run: toWireRun(r), errand: { step: r.errand_report, own: false, errandId: r.errand_id } } : null;
}

/**
 * External Agents, E1 (wiring EI-11; design §2.3, S7): what an EXTERNAL Agent's errand run `runId` is asked — written through THE writer
 * (`writeAsks`, mode `new`) the first time anything decides it (runs.ts `authoriseRows`: the offer and the admission step), so that no
 * queue of the errands (their many tickets: `takeOwed`, `queueSummary`, a report's next page, a 重试) has to know of external Agents:
 * - its owner's errand (an errand of its owner's with this Agent its initiator, or its target too when both are the owner's): the owner's
 *   act `owner_errand` (§2.3: the opening and redraft, the steps, the reports — "the owner starts an errand"), signed by the owner, in the
 *   run's own identity (caller, lane, whose message, errand turn: "Identity kept" — a late report keeps its errand's);
 * - someone else's errand (an incoming errand's answer or report): the Agent's standing now (`standingKind`: `key` or `hosted`), signed by
 *   nobody — none in a reduced form or on a subscription, and then nothing is written (the ask refuses such a target, `askAgent`).
 * One row per sequence the run answers (`call_seqs`), else one for the last message it covers (`covers_seq`; an opening, a step and a
 * report answer no call). True when rows were written; false (nothing written) for a run that serves no errand, has rows already, is no
 * longer queued, or that nothing authorises.
 *
 * Slice B (the errands page D5, D6, D7; F3, F4): the owner's act covers the opening and the one final report (and an answer to the
 * owner's own Agent's errand) — authority.ts `errandActCovers`. A late report's ticket is still written as that act's row, which THE
 * evaluator does not let run: at its offer it leaves the run as a 留言 with its errand turn (§2.3 "Identity kept"), released by its owner.
 * A STEP, an EXTENSION and an INTERIM of the owner's errand are asked NOTHING — false: nothing authorises a turn that would answer the
 * other side by itself, and a thread never waits on a 留言 — so such a ticket is never offered and ends unauthorised at its admission.
 */
export async function errandAsks(t: Tx, runId: string, standing: ExternalStanding): Promise<boolean> {
  const { rows } = await t.query<{
    status: string;
    owner_id: string;
    caller_id: string | null;
    lane: Lane;
    triggered_by: TriggeredBy;
    calls: string[] | null;
    covers: string | null;
    errand_id: string;
    errand_step: ErrandStep;
    errand_report: ReportKind | null;
    errand_turn: number | null;
    errand_revision: number | null;
    owners: boolean;
  }>(
    `select r.status, p.owner_id, r.caller_id, r.lane, r.triggered_by, r.call_seqs::text[] as calls, r.covers_seq::text as covers,
            r.errand_id, r.errand_step, r.errand_report, r.errand_turn, r.errand_revision,
            (e.owner_id = p.owner_id and r.agent_id in (e.initiator_id, e.target_id)) as owners
       from agent_runs r join principals p on p.id = r.agent_id join errands e on e.id = r.errand_id
      where r.id = $1 and r.errand_step is not null and not exists (select 1 from external_run_asks k where k.run_id = r.id)`,
    [runId],
  );
  const r = rows[0];
  if (!r || r.status !== "queued") return false;
  const kind: AskKind | null = r.owners ? "owner_errand" : standingKind(standing);
  if (kind === null) return false;
  const seqs = r.calls !== null && r.calls.length > 0 ? r.calls.map(Number) : r.covers === null ? [] : [Number(r.covers)];
  if (seqs.length === 0 || seqs.some((s) => !(s > 0))) return false;
  const errand: ErrandTuple = { id: r.errand_id, step: r.errand_step, report: r.errand_report, turn: r.errand_turn, revision: r.errand_revision };
  if (kind === "owner_errand" && !errandActCovers(errand) && !(errand.step === "report" && errand.report === "late")) return false;
  const caller = { id: r.caller_id, lane: r.lane };
  const by = isStandingKind(kind) ? null : r.owner_id;
  await writeAsks(t, runId, seqs.map((seq): Ask => ({ seq, rev: null, kind, authorisedBy: by, caller, via: r.triggered_by, errand })), "new");
  return true;
}

/**
 * External Agents, E1 (wiring EI-11; design §4.2): the owner's 重试 of their external Agent's errand TURN (`step`, `answer`) that was lost
 * after its product accepted it (`failed agent_lost`: never made again by itself — `runEnded` leaves the turn owed and the thread idle). In
 * the caller's transaction, which holds S's row (runs.ts `retryRun`: the lock order, S before the errand): the errand locked, then the turn
 * queued again for that side, FREE (the owner's act never costs the thread its one second try) and the thread no longer idle. Undefined
 * when run `runId` is no such run of `ownerId`'s Agent `agentId` in `conversationId` (the caller goes on as for any run); 409
 * `nothing_to_retry` when the turn is no longer due (the thread moved on, or ended); 409 `busy_run` while that Agent has a run queued or
 * running there.
 */
export async function retryLostTurn(t: Tx, ownerId: string, agentId: string, conversationId: string, runId: string, clamp: QueueClamp): Promise<QueuedTurn | undefined> {
  const found = await t.query<{ errand_id: string; agent_id: string; step: "step" | "answer"; status: string; error: string | null }>(
    `select r.errand_id, r.agent_id, r.errand_step as step, r.status, r.error
       from agent_runs r join principals p on p.id = r.agent_id
      where r.id = $1 and r.conversation_id = $2 and r.agent_id = $3 and p.owner_id = $4 and r.errand_id is not null and r.errand_step in ('step', 'answer')`,
    [runId, conversationId, agentId, ownerId],
  );
  const r = found.rows[0];
  if (!r || r.status !== "failed" || r.error !== "agent_lost") return undefined;
  const e = await lockErrand(t, r.errand_id);
  if (!e) return undefined;
  const side: Side = r.agent_id === e.initiatorId ? "initiator" : "target";
  const live = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [r.agent_id, conversationId]);
  if ((live.rowCount ?? 0) > 0) throw new AppError(409, "busy_run");
  if (e.state !== "open" || e.nextSide !== side || e.idleSince === null) throw new AppError(409, "nothing_to_retry");
  const queued = await requeueOnce(t, e.id, side, r.step, { ...clamp, free: true });
  if (queued === "deferred" || queued === "spent") throw new AppError(409, "nothing_to_retry");
  await t.query("update errands set idle_since = null where id = $1", [e.id]);
  return queued;
}
