import type { EndedRuns } from "../agents/group-leave.ts";
import type { RunEnd } from "../agents/runtime/port.ts";
import type { Config } from "../config.ts";
import type { Tx } from "../db.ts";
import type { ErrandRow, QueuedTurn, RunErrand, ToolState } from "./types.ts";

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
export type AcceptExtension = (runId: string, cleanedText: string) => Promise<"posted" | "refused">;
export type RouteChecks = (errand: RunErrand, cleanedText: string, previous: string | null) => Promise<"on" | "waits" | "settled">;
/** `o.kind`: the run to admit, an `answer` (absent) or a `report` (admitted up to the whole share; M2's B9y). */
export type AskerAdmissible = (
  t: Tx,
  config: Pick<Config, "errands" | "others" | "siteTimezone">,
  errand: ErrandRow,
  now: Date,
  o?: { kind?: "answer" | "report" },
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
  askerAdmissible: AskerAdmissible; guardText: GuardText; afterCommit: AfterCommit; runEnded: RunEnded;
  sweep(): Promise<void>; idle(): Promise<void> }

const notBuilt = (): Promise<never> => Promise.reject(new Error("errands: not built"));

/** Step 0's value of `app.deps.errands`: every function throws `new Error("errands: not built")`, except `sweep` and `idle`, which resolve at once and `afterCommit`, which does nothing. */
export const errandsNotBuilt: ErrandsDeps = Object.freeze({
  ask: notBuilt,
  acceptOpening: notBuilt,
  acceptExtension: notBuilt,
  routeChecks: notBuilt,
  askerAdmissible: notBuilt,
  guardText: notBuilt,
  afterCommit: () => {},
  runEnded: notBuilt,
  sweep: () => Promise.resolve(),
  idle: () => Promise.resolve(),
});
