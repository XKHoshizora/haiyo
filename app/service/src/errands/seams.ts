import type { Built } from "./basis.ts";
import type { EndedRuns } from "../agents/group-leave.ts";
import type { RunEnd } from "../agents/runtime/port.ts";
import type { Config } from "../config.ts";
import type { Tx } from "../db.ts";
import type { MessageBody } from "../messages/model.ts";
import type { ErrandRow, QueuedTurn, RouteOutcome, RouteScores, RunErrand, ToolState } from "./types.ts";

/**
 * Errands (托办), ring 1: the cross-lane functions, one name each (docs/design/2026-11-28-errands-plan.md, Step 0, Task 0.2). `ErrandsDeps`
 * is what `app.deps.errands` is. Lane A provides all but `runEnded`, which is lane B's. FROZEN from Step 0's merge.
 */

export type AskTool = (run: { runId: string; agentId: string; ownerId: string; conversationId: string }) => Promise<{ state: ToolState; handles?: string[]; peer?: string }>;
/**
 * `ended`: the errand ended in `acceptOpening`'s own transaction for another reason (e.g. the judge count exhausted: `unavailable (judge)`);
 * like `private`, nothing more for the run.
 */
export type AcceptOpening = (runId: string, cleanedText: string) => Promise<"held" | "rewrite" | "private" | "ended">;
/**
 * Milestone 2, D7 (R7 calls it, S3 builds it): an extension run's post. In ONE transaction, under the opening's lock order (basis.ts), the
 * text is guarded against revision R's unreleased items; then the revision raised to R + 1, the card version bumped and the extension row
 * marked `posted`, with the message — and the card republished after commit. `private`: the guard held it (nothing posted); `refused`:
 * the run or the errand no longer admits it.
 * `cited` (R7x, finding 9; optional, so the seam's two-argument calls are unchanged): what the reply's text cites, stored with the message
 * as a step's post stores it (agents/conversation.ts `citedFields`: `cites`, `webSources`, `webCites`).
 */
export type AcceptExtension = (runId: string, cleanedText: string, cited?: ExtensionCited) => Promise<"posted" | "refused" | "private">;
/** What an extension's message keeps beside its text (agents/conversation.ts `citedFields`), validated by the port that made the text. */
export type ExtensionCited = Partial<Pick<MessageBody, "cites" | "webSources" | "webCites">>;
/**
 * Milestone 2, D2 (J1's judgement, S1's rule): a post's routing, decided BEFORE the post's transaction (R3). `outcome` the first of D2's
 * rules that holds (`unsure_*` when none does, or the judge could not answer); `consults` J2's yes (P(consults) ≥ `consultsAt`).
 */
export interface Route { outcome: RouteOutcome; consults: boolean }
/**
 * The judge's question for one post (J1; S1 doubles it until then): the topic (the opening as displayed), the last ≤ 4 cleaned messages
 * before it, the post — never notes or own-conversation text. `failed`: the call failed or was cut off; `spent`: a judge count refused it.
 * Counted on `ownerId`'s `judgePerOwnerDay` (A's).
 */
export type AskRoute = (ownerId: string, state: { topic: string; previous: readonly string[]; text: string }) => Promise<RouteScores | "failed" | "spent">;
/** Milestone 2, D2 (S1 builds it, R3 calls it): `AskRoute` and D2's thresholds for a post of `errand`'s run (not for the opening). */
export type RouteChecks = (errand: RunErrand, cleanedText: string) => Promise<Route>;
/**
 * Milestone 2, D4: the tool `consult_owner({about})` of an errand's `step` or `answer` run (R2 offers it). Y's: B gets `asks_you` linked
 * to the run's message in S once it posts; X's: an interim report to A. `noted` when it will be done at the post, `not_now` when the run
 * cannot consult (no message of it will post), `unavailable` when errands are off.
 */
export type ConsultOwner = (run: { runId: string; agentId: string; ownerId: string; conversationId: string }, about: string) => Promise<"noted" | "not_now" | "unavailable">;
/** `o.kind`: the run to admit, an `answer` (absent) or a `report` (admitted up to the whole share; M2's B9y). */
export type AskerAdmissible = (
  t: Tx,
  config: Pick<Config, "errands" | "others" | "siteTimezone">,
  errand: ErrandRow,
  now: Date,
  o?: { kind?: "answer" | "report"; built?: Built },
) => Promise<"ok" | "asker_share" | "asker_turns">;
export type GuardText = (errandId: string, cleanedText: string) => Promise<boolean>;
/**
 * The one place a queued errand run is told to the worker: it wakes the worker for `queued`, and pushes the run to its owner only when
 * `queued.errand.own` is false.
 */
export type AfterCommit = (errandId: string, o?: { ended?: EndedRuns | null; queued?: QueuedTurn | null }) => void;
/**
 * What a run of an errand's end does to its errand, in the caller's transaction: the turn it queued next (`queued`), and, when it ended the
 * errand, what `endErrand` ended (`ended`: runs cancelled, to be announced; runs marked, to be stopped; the pairs to take after commit).
 * The caller hands both to `AfterCommit` once committed.
 */
export type RunEnded = (t: Tx, run: RunErrand, end: RunEnd) => Promise<{ queued: QueuedTurn | null; ended: EndedRuns | null }>;

export interface ErrandsDeps { ask: AskTool; acceptOpening: AcceptOpening; acceptExtension: AcceptExtension; routeChecks: RouteChecks;
  consultOwner: ConsultOwner; askerAdmissible: AskerAdmissible; guardText: GuardText; afterCommit: AfterCommit; runEnded: RunEnded;
  sweep(): Promise<void>; idle(): Promise<void> }

const notBuilt = (): Promise<never> => Promise.reject(new Error("errands: not built"));

/** Step 0's value of `app.deps.errands`: every function throws `new Error("errands: not built")`, except `sweep` and `idle`, which resolve at once and `afterCommit`, which does nothing. */
export const errandsNotBuilt: ErrandsDeps = Object.freeze({
  ask: notBuilt,
  acceptOpening: notBuilt,
  acceptExtension: notBuilt,
  routeChecks: notBuilt,
  consultOwner: notBuilt,
  askerAdmissible: notBuilt,
  guardText: notBuilt,
  afterCommit: () => {},
  runEnded: notBuilt,
  sweep: () => Promise.resolve(),
  idle: () => Promise.resolve(),
});
