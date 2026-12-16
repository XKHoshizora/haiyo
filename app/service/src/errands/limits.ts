import { ledgerForMoney } from "../images/settings.ts";
import { lockAccount, MICRO_PER_POINT, nextSiteMidnight, siteDayStart } from "../accounts/store.ts";
import type { EndedRuns } from "../agents/group-leave.ts";
import { lockAgent, lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import { lockConversation } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import { classOfCall } from "../metering/admit.ts";
import { chainsCountSql, countsNominalSql, othersLimitOf, OWN_KEY_NOMINAL_MICRO } from "../metering/others.ts";
import { room, somethingLeft, type PayClass } from "../metering/pool.ts";
import { maxCostMicro } from "../metering/prices.ts";
import { lockPots, readParts } from "../metering/wallet.ts";
import { resolveModel, type Resolved } from "../models/resolve.ts";
import { BUILT, type Built } from "./basis.ts";
import { bumpCard, m2Wire, summaryState, type TargetLineCode } from "./deliver.ts";
import { cardVersion, endErrand, lockErrand, queueSummary } from "./store.ts";
import type { EndCause, ErrandRow, ErrandStep, LineCode, QueuedTurn, Side } from "./types.ts";

/** Whether X's steps are built (basis.ts; absent: the constants) — what lifts milestone 2's limits. */
const stepsBuilt = (built: Pick<Built, "steps"> = BUILT): boolean => built.steps;

/**
 * I3 step 4 review, first bullet (hardening): `ERRANDS.crossOwner` off is a switch off for a run of a cross-owner errand (its target's
 * owner is not its owner: another owner's Agent, or a person) — at its admission (`errandAccess`) and at its report's post
 * (`postReportIn`), as the post of a turn (agents/conversation.ts `errandRefusal`), an opening and an extension already read it — so
 * nothing of it is paid from the other owner's points or reaches that side while the operator has it off. X's own reports aside: A's
 * points, written to A alone, and every closing owes X's final (as a person final asks no way to P).
 */
export const crossSwitchOff = (config: Pick<Config, "errands">, e: ErrandRow, side: Side | null, step: ErrandStep | null): boolean =>
  e.targetOwnerId !== e.ownerId && !config.errands.crossOwner && !(side === "initiator" && step === "report");

/**
 * Errands (托办), lane A, A5: the daily numbers (docs/design/2026-11-28-errands-plan.md, A5; v2 §4; T11, T12, T33; X9). Two kinds:
 *  - A's own: threads A started that reached `open` in the site day — `threadsPerDay` in all, `threadsPerTargetOwnerDay` toward one target
 *    owner's Agents (read at the ask, step 3, cross-owner only);
 *  - per asker (`askerAdmissible`, read at the admission of a run of Y's): per asking owner A, per target owner B, per site day — the
 *    runs of B's side of A's errands settled that day against the asker's share of B's own number N.
 * Counts only; nothing here logs.
 */

/** Millionths: a share (0–1) as a whole number, so that a threshold is compared in exact integers (127.5 is 127.5, not 127.4999…). */
const PPM = 1_000_000n;
const ppm = (share: number): bigint => BigInt(Math.round(share * 1_000_000));

/** The site day `now` is in, as the half-open range [from, to). */
function today(config: Pick<Config, "siteTimezone">, now: Date): [Date, Date] {
  return [siteDayStart(now, config.siteTimezone, 0), nextSiteMidnight(now, config.siteTimezone)];
}

/**
 * Whether A's daily thread numbers are reached for one more thread toward target owner `targetOwnerId`: A's threads (any target, the same
 * owner's too) that reached `open` in the site day of `now` — `opened_at` in it, whatever they became since — together with the threads
 * PROMISED (ruling h of fix round 2: an errand `drafting` or `holding`, which may still open), at `threadsPerDay` or more, or those toward
 * that target owner's Agents at `threadsPerTargetOwnerDay` or more. A thread withdrawn or ended `private` never opened and is not counted.
 * One statement; the ask reads it again under A's account row before it writes the draft (`askAgent`), so the last unit of a day is
 * promised once.
 */
export async function threadsReached(
  q: Queryable,
  config: Pick<Config, "errands" | "siteTimezone">,
  ownerId: string,
  targetOwnerId: string,
  now: Date,
): Promise<boolean> {
  const [from, to] = today(config, now);
  const { rows } = await q.query<{ total: number; target: number }>(
    `select count(*)::int as total, count(*) filter (where target_owner_id = $2)::int as target
       from errands where owner_id = $1 and ((opened_at >= $3 and opened_at < $4) or state in ('drafting', 'holding'))`,
    [ownerId, targetOwnerId, from, to],
  );
  const r = rows[0]!;
  return r.total >= config.errands.threadsPerDay || r.target >= config.errands.threadsPerTargetOwnerDay;
}

/**
 * An errand's answer refused at admission by its asker's numbers (`askerAdmissible` not `ok`): what agents/external/admit.ts
 * `admitExternal` throws (port-impl's private class of the same name is the in-site one; S6 report, written needs).
 */
export class AskerRefused extends Error {
  constructor(readonly refused: "asker_share") {
    super(`errand turn refused at admission: ${refused}`);
    this.name = "AskerRefused";
  }
}

/** What the runs of the target's side of A's errands toward B settled in the site day, in micro-points. */
async function askerUseToday(
  q: Queryable,
  config: Pick<Config, "siteTimezone">,
  ownerId: string,
  targetOwnerId: string,
  now: Date,
  lifted: boolean,
): Promise<{ micro: bigint }> {
  const [from, to] = today(config, now);
  // A run of the target's side: the run's Agent is the errand's target (so the same owner's own Agent asking is never counted as B's side).
  // Milestone 2 (S5 fix round 1 #4), lifted only: and a run for A (`others`, caller A) — B's own press of Y's final (lane `own`, caller B,
  // on B's own points, D12) is no use of A's share. As shipped every run of the target's side is `others` for A: the statement as it was.
  const forA = lifted ? " and r.lane = 'others' and r.caller_id = e.owner_id" : "";
  const { rows } = await q.query<{ micro: string }>(
    `with mine as (
       select r.id, r.admitted_at, r.source, r.billing, coalesce(r.retry_of, r.id) as chain, r.external_cost_micro as cost
         from agent_runs r join errands e on e.id = r.errand_id
        where e.owner_id = $1 and e.target_owner_id = $2 and r.agent_id = e.target_id and r.purpose = 'reply'${forA})
     select ((select coalesce(sum(u.free_micro + u.balance_micro), 0) from usage_records u join mine m on m.id = u.run_id
               where u.created_at >= $3 and u.created_at < $4)
             + ${chainsCountSql(`select chain, cost from mine where ${countsNominalSql("")} and admitted_at >= $3 and admitted_at < $4`, "$5")})::text as micro`,
    [ownerId, targetOwnerId, from, to, OWN_KEY_NOMINAL_MICRO.toString()],
  );
  return { micro: BigInt(rows[0]!.micro) };
}

/**
 * The `AskerAdmissible` seam: whether a run of Y's for `errand` may be admitted now by the per-asker numbers (A = `errand.ownerId`, B =
 * `errand.targetOwnerId`), under B's account lock (as `othersAdmissible` reads B's number):
 *  - `o.kind` `answer` (absent: an answer): what B's side of A's errands settled today at `askerTurnShare` of the share or more →
 *    `asker_share` (the count of answers, `askerTurnsPerDay` → `asker_turns`, was removed by I3's flip);
 *  - `o.kind` `report` (Y's end report, B9y): admitted up to the whole share — at the share or more → `asker_share`.
 * The share is ⌊N × askerShare⌋ points, N being B's own number (`accounts.others_points_micro`, else `OTHERS.pointsPerDay`). What B's side
 * settled is the one measure of `metering/others.ts` restricted to those runs: settled charges today, plus the nominal count of a chain
 * admitted today that the one counting rule counts (`countsNominalSql`, the predicate every reader of others' use shares: a provider's
 * model, or an external Agent on a key or a hosted vendor). A's ordinary chats with B's Agents are no errand's and count
 * toward neither number. The seam's type (Step 0) has no `o`: the report's call needs it added (lane report).
 *
 * Milestone 2 (S5, §5): Y's answer is admitted while A's use of B's others' points today is below 0.85 × ⌊N × 0.5⌋ (127.5 of N 300) and
 * Y's final (any report of Y's) below the whole share (150) — admission thresholds, nothing reserved (an answer admitted below runs to its
 * end). `o.built` (absent: the constants): lifted, only B's side's runs for A count (`askerUseToday`). B's N itself is
 * admission's own check (metering/admit.ts `othersAdmissible`).
 */
export async function askerAdmissible(
  t: Tx,
  config: Pick<Config, "errands" | "others" | "siteTimezone">,
  errand: Pick<ErrandRow, "ownerId" | "targetOwnerId">,
  now: Date,
  o: { kind?: "answer" | "report"; built?: Built } = {},
): Promise<"ok" | "asker_share"> {
  const E = config.errands;
  await lockAccount(t, errand.targetOwnerId);
  const used = await askerUseToday(t, config, errand.ownerId, errand.targetOwnerId, now, stepsBuilt(o.built));
  const report = o.kind === "report";
  // Milestone 2 (S5, §5; O1: no count caps as product rules): a thread runs to its far fuse (20 answers a side), so no count of answers
  // refuses anything (`askerTurnsPerDay` was removed by I3's flip) — B's answer threshold is the share alone.
  const n = await othersLimitOf(t, config, errand.targetOwnerId, now);
  // ⌊N × askerShare⌋ points, in micro-points.
  const shareMicro = ((n * ppm(E.askerShare)) / (PPM * MICRO_PER_POINT)) * MICRO_PER_POINT;
  const over = report ? used.micro >= shareMicro : used.micro * PPM >= ppm(E.askerTurnShare) * shareMicro;
  return over ? "asker_share" : "ok";
}

// ---------- Milestone 2 (S5, §5): A's spending — X's step only while A's pots cover it and one final page.

/**
 * Whether A's pots cover X's step (§5, "A's spending"): checked at the step's admission, under A's account lock (`lockPots`; the caller —
 * the admission of X's `step` or `extension` run, R lane — holds the run's row; lock order: the run's row, then the account), against the
 * step's hold `o.stepHoldMicro` (what admission will hold for it: `maxCostMicro` of its input bound, plus its last call's room) plus ONE
 * final page's hold on the same model: its input what a page can carry (`pageInputTokens`: the step's own held input — the persona, D5's
 * set and its frame are in it —, a whole page of the thread, the running summary and the report's frame; never more than the model's context
 * leaves beside the page's output) and its output `reportOutputTokens` (at most the model's own). The pots
 * are read by the model's class (admission's `classOfCall` rule: a free-tier model the free allowance then the balance, a paid-tier one
 * the balance alone), beside everything A's other running runs hold (`readParts`, the run `o.runId` aside): `ok` while the step and the
 * page fit in that room (pool.ts `room`), else `points_self` — the caller (agents/port-impl.ts `begin`, the admission of X's step or
 * extension: `stepHook`) then stops the thread with it (the base ending with `STOPS.points`' cause and line: A reads `points_self`, B `peer_stopped`). A check, not a reservation: A's own chat can still spend the rest, and X's final is then refused
 * (`no_summary`, 「让 {X} 总结一下」). On A's own provider key nothing is debited and nothing is checked → `ok`. As shipped (steps not built,
 * `o.built` absent: the constants) → `ok` with not one statement.
 */
/** Bytes a token of a running summary is held at (a hold counts a byte a token, tokens.ts `holdTokens`; a CJK character is 3 bytes). */
const SUMMARY_BYTES_PER_TOKEN = 8;
/** Bytes of a report's own frame (its instructions and labels) beyond a step's. */
const PAGE_FRAME_BYTES = 2000;

/**
 * The input a final page is held at, as far as a step can tell (2026-12-05: the bound was the model's WHOLE context, so a paid model
 * asked for some 300 points of balance before a second exchange). A page's request is the persona, D5's set, the running summary carried
 * in and one page of the thread (`stepThreadWeight`, 3 bytes a weight) in a report's frame; the step's own held input `stepHeld` already
 * holds the persona, the set and a frame, so: that, a whole page, a summary (`reportOutputTokens`) and a frame's difference — capped by
 * what one call of the model carries beside the page's output (tokens.ts `holdTokens` caps every hold there). An estimate from above in
 * the ordinary case, not a reservation: a final that still does not fit its owner's points is refused with its own line (`no_summary`).
 */
export function pageInputTokens(config: Pick<Config, "errands">, stepHeld: number, contextTokens: number, output: number): number {
  const page = stepHeld + 3 * config.errands.stepThreadWeight + SUMMARY_BYTES_PER_TOKEN * config.errands.reportOutputTokens + PAGE_FRAME_BYTES;
  return Math.max(0, Math.min(page, contextTokens - output));
}

export async function stepCovered(
  t: Tx,
  config: Pick<Config, "errands" | "freeDailyMicro" | "siteTimezone"> & Partial<Pick<Config, "images">>,
  o: {
    ownerId: string;
    runId: string | null;
    resolved: Pick<Resolved, "source" | "tier" | "price" | "call" | "contextTokens">;
    stepHoldMicro: bigint;
    /** The input tokens the step's hold was worked out from (agents/port-impl.ts `begin`: `held`). */
    stepHeldTokens: number;
    now: Date;
    built?: Built;
  },
): Promise<"ok" | "points_self"> {
  if (!stepsBuilt(o.built) || o.resolved.source === "provider") return "ok";
  const cls: PayClass = o.resolved.tier === "free" ? "AB" : "B";
  const { pots } = await lockPots(t, config, o.ownerId, o.now);
  // (I3 steps 5–6 review #5: admission's own class rule first — nothing left of what the model's class may use is refused there,
  // `no_quota`, whatever the step and the page cost: a zero-priced site model's cost nothing, so the room below would say ok.)
  if (!somethingLeft(pots, cls)) return "points_self";
  const parts = await readParts(t, o.ownerId, o.runId, ledgerForMoney(config));
  const output = Math.min(o.resolved.call.maxOutputTokens, config.errands.reportOutputTokens);
  const input = pageInputTokens(config, o.stepHeldTokens, o.resolved.contextTokens, output);
  const page = maxCostMicro({ price: o.resolved.price, call: { ...o.resolved.call, maxOutputTokens: output } }, input);
  return o.stepHoldMicro + page <= room(pots, parts, cls) ? "ok" : "points_self";
}

// ---------- Milestone 2 (S5; §4's table "What each owner reads, by cause"): a limit that stops the thread says so to each owner.

/**
 * The limits that stop an open thread (§4, §5): `points` A's own points (X's step not covered: `stepCovered`); `share` A's share of B's
 * others' points (Y's answer refused `asker_share`); `others_limit` B's N (Y's answer refused by admission's `OthersLimit`); `privacy` a
 * privacy check that cannot run (the judge's daily number: `reveals` not counted).
 */
export type LimitCause = "points" | "share" | "others_limit" | "privacy";

/**
 * What each limit ends with: the ending's cause and side (store.ts `endErrand`, milestone 1's own: the line it writes for A is `m1`), and
 * at milestone 2 what A reads instead (`a`, null: the same) and B's closing line (`b`).
 */
const STOPS: Record<LimitCause, { cause: EndCause; side?: Side; m1: LineCode; a: LineCode | null; b: TargetLineCode }> = {
  points: { cause: "money", m1: "unavailable_self", a: "points_self", b: "peer_stopped" },
  share: { cause: "asker_share", side: "target", m1: "unavailable_other", a: "share_self", b: "stopped_b" },
  others_limit: { cause: "others_limit", side: "target", m1: "unavailable_other", a: null, b: "stopped_b" },
  privacy: { cause: "judge", m1: "unavailable_self", a: "privacy_spent", b: "peer_stopped" },
};

/**
 * Errand `errandId` stopped by limit `cause`, in the caller's transaction (under the locks it holds; `endErrand` takes the errand's row
 * and then its active runs — a run's admission holds the run's row and the errand's first): ended `unavailable` with the cause and side of
 * milestone 1 (`STOPS`; the stored reason, its runs cancelled or marked, A's line — exactly what admission's refusal writes today). Once
 * built (`m2Wire`), the real reason to the owner it concerns (§4): A's line is `points_self` / `share_self` / `privacy_spent` (B's N: A's
 * `unavailable_other`, as today; one statement, the line not yet delivered), then the closing (deliver.ts `closeOpenedErrand`): both finals
 * owed — each side's final, or its `no_summary` line when it cannot be paid —, B's line (`peer_stopped`: never A's reason; `stopped_b`: Y
 * could not go on), the cards made visible with the ending's one version raise; each closing line is held until its side's final or
 * refusal (`CLOSING_HELD`). What the ending ended (`EndedRuns`) for `AfterCommit` after commit; null, writing nothing, for an errand that
 * is not live. Counts and codes only; nothing logged here.
 */
export async function stopByLimit(t: Tx, errandId: string, cause: LimitCause, built: Built = BUILT): Promise<EndedRuns | null> {
  const s = STOPS[cause];
  if (m2Wire(built)) {
    // S6 K3 (S5 re-review #6; D12): `end_seq` is frozen holding S's row — End's order, conversation → both Agents → the errand — so a speaker
    // in S that holds only S's row (its message written, the errand not yet taken) commits first and is inside the endpoint. A caller holding
    // these already takes nothing new (a row lock held is held); one holding the errand's row must take them before it (the lock order).
    const head = await t.query<{ conversation_id: string | null; initiator_id: string; target_id: string }>(
      "select conversation_id, initiator_id, target_id from errands where id = $1",
      [errandId],
    );
    const h = head.rows[0];
    if (!h) return null;
    if (h.conversation_id !== null) await lockConversation(t, h.conversation_id);
    await lockAgents(t, [h.initiator_id, h.target_id]);
  }
  // I3 step 6: the closing is the base action's (store.ts `endErrand` with `built`): A's line as `STOPS` words it, both finals owed, B's line.
  return endErrand(t, errandId, "unavailable", {
    cause: s.cause,
    ...(s.side ? { side: s.side } : {}),
    ...(m2Wire(built) ? { ...(s.a !== null ? { line: s.a } : {}), built, targetLine: s.b } : {}),
  });
}

// ---------- Milestone 2 (S5; D12): 「让 {Agent} 总结一下」 — the owner's press of a final that could not be paid.

/**
 * `POST /api/errands/:id/summary {version}` (D12; routes.ts): the press of `by`, the owner of one side — A (X's final; a same-owner thread
 * has one final in all, X's) or B (Y's final) — on the card showing `version` (the errand's card version, store.ts `cardVersion`), while
 * that side's final stands refused. One transaction, in End's order: S's row → both Agents' rows → the errand's; then that side's final
 * queued as THE OWNER'S OWN run (store.ts `queueSummary`: lane `own`, owner and caller the presser, covering the frozen end; the refusal
 * stays until the report is written, so the button goes with the report); then — the money of admission, read now so that a press that
 * cannot be paid is answered at once (D12: "Refused again → the app's usual inline points error, the button stays") — on a site model the
 * presser's pots by the model's class under the account lock (`classOfCall`, admission's rule): nothing left → throws the app's 402
 * `no_quota` with `reason` (`free_and_balance` with `resetsAt` on a free-tier model, `balance` on a paid one), as admission does, and the
 * transaction rolls back: nothing queued, the version as it was. On the owner's own provider key nothing is checked. Then the card's
 * change made visible (`bumpCard`: the version raised, the push marked — the card's `summary` is `running`). Null (the route's
 * `not_found`), changing nothing: steps not built (as shipped the route is no route), no S, a thread not `done` or `ended` or with no
 * frozen endpoint (fix round 1 #8), not that side's owner, another version, no
 * refused final for that side, that side's Agent busy in S (pressed again while it runs). Locks: S → Agents → the errand → the run it writes
 * → the account.
 */
export async function summaryPress(
  t: Tx,
  config: Pick<Config, "errands" | "siteModels" | "providerKeySecret" | "providerDefaultMaxOutputTokens" | "reasoningAllowanceTokens" | "freeDailyMicro" | "siteTimezone">,
  o: { errandId: string; by: string; version: number; now: () => Date; built?: Built },
): Promise<QueuedTurn | null> {
  const built = o.built ?? BUILT;
  if (!stepsBuilt(built)) return null;
  const head = await t.query<{ conversation_id: string | null; initiator_id: string; target_id: string }>(
    "select conversation_id, initiator_id, target_id from errands where id = $1",
    [o.errandId],
  );
  const h = head.rows[0];
  if (!h || h.conversation_id === null) return null;
  if ((await lockConversation(t, h.conversation_id)) === null) return null;
  await lockAgents(t, [h.initiator_id, h.target_id]);
  const e = await lockErrand(t, o.errandId);
  // Fix round 1 #8: only a thread whose endpoint is frozen (`done` or `ended`, D12) has a final to press; a refused row on anything else is
  // never queued.
  if (!e || e.conversationId === null || !(e.state === "done" || e.state === "ended") || e.endSeq === null) return null;
  const side: Side | null = o.by === e.ownerId ? "initiator" : o.by === e.targetOwnerId ? "target" : null;
  if (side === null || (await cardVersion(t, e.id)) !== o.version) return null;
  // M5: a press must not write a ticket or raise the card to running when this same switch would cancel the ticket
  // at admission. Leave the refused obligation and the version alone, so it is still there if the switch opens again.
  if (crossSwitchOff(config, e, side, "report")) return null;
  const agentId = side === "initiator" ? e.initiatorId : e.targetId;
  const queued = await queueSummary(t, e.id, side);
  if (queued === null) {
    // S6 K5 (S5 re-review #8): an eligible press (that side's owner, its final refused, the card's version) that `queueSummary` could not
    // queue because that side's Agent is busy in S with an UNRELATED run is no 404: the retryable 503 `busy` (the button stays; pressed
    // again once the Agent is free it queues). Busy with the final this press queues (pressed again while it runs) stays 404. One statement.
    // I3 step 3 (design I3-3): eligible is what the card shows as the button (`summaryState` `refused`: the obligation row, told or not).
    if ((await summaryState(t, e.id, side)) === "refused") {
      const busy = await t.query(
        "select 1 from agent_runs r where r.agent_id = $1 and r.conversation_id = $2 and r.status in ('queued', 'running') limit 1",
        [agentId, e.conversationId],
      );
      if ((busy.rowCount ?? 0) > 0) throw new AppError(503, "busy");
    }
    return null;
  }
  let resolved: Resolved | null = null;
  try {
    resolved = await resolveModel(t, config, { ...(await lockAgent(t, agentId, e.conversationId)), reasoning: "none" });
  } catch {
    // (A key that cannot be read, or no model: the run's own begin says so, as for any run.)
    resolved = null;
  }
  if (resolved !== null && resolved.source === "site") {
    const free = resolved.tier === "free";
    // Fix round 1 #9: the day is the one the account lock is held in (as admission's clock is read), never the one the press began in.
    await lockAccount(t, o.by);
    const now = o.now();
    const { pots } = await lockPots(t, config, o.by, now);
    if ((await classOfCall(t, { freeTier: free, freeLeft: pots.A, balance: pots.B })) === null) {
      throw new AppError(402, "no_quota", free ? { reason: "free_and_balance", resetsAt: nextSiteMidnight(now, config.siteTimezone).toISOString() } : { reason: "balance" });
    }
  }
  await bumpCard(t, e.id, built);
  return queued;
}
