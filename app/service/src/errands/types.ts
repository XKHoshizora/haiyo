import type { Announced } from "../agents/runs.ts";

/**
 * Errands (托办), ring 1: the types both lanes build on (docs/design/2026-11-28-errands-plan.md, Step 0, Task 0.2). Types only. FROZEN
 * from Step 0's merge: a change here is a change of what both lanes stand on.
 */

export type Side = "initiator" | "target";
export type ErrandState = "drafting" | "holding" | "open" | "done" | "ended";
export type EndReason = "cancelled" | "withdrawn" | "private" | "expired" | "declined" | "unavailable" | "needs_approval";
/** `too_long` (integration part 2): an opening's instruction the model's context could not hold whole. */
export type EndCause = "asker_share" | "asker_turns" | "others_limit" | "paused" | "deleted" | "model" | "money" | "lost" | "switch" | "judge" | "too_long";
export type StoredOutcome = "started" | "extended" | "not_named" | "ambiguous" | "whose" | "not_asked" | "in_thread" | "needs_approval" | "declined" | "limit";
export type ToolState = StoredOutcome | "unavailable" | "too_often" | "busy" | "not_now";
export type Owed = "opening" | "rewrite" | "extension" | "step" | "answer" | "interim" | "final" | "late";
export type ErrandStep = "opening" | "extension" | "step" | "answer" | "report";
export type ReportKind = "interim" | "final" | "late";
export type DeliveryKind = "card" | "received" | "vault" | "line" | "report";
export type LineCode = "done" | "withdrawn" | "ended_self" | "ended_other" | "private" | "expired" | "declined" | "needs_approval"
  | "unavailable_other" | "unavailable_self" | "too_long" | "said" | "asks_you";

/** The row, camel-cased column for column (ids as strings, timestamps as Date, bigints as number). */
export interface ErrandRow { id: string; ownerId: string; initiatorId: string; targetId: string; targetOwnerId: string;
  ownConversationId: string; conversationId: string | null; strong: boolean; state: ErrandState; endReason: EndReason | null;
  endCause: EndCause | null; endSide: Side | null; endedBy: string | null; openingText: string | null; openingAttempt: 1 | 2;
  holdUntil: Date | null; revision: number; notesRevision: number; notesStartedAt: Date | null; threadSeq: number; nextSide: Side | null;
  initiatorTurns: number; targetTurns: number; initiatorSearches: number; targetSearches: number; initiatorReports: number;
  targetReports: number; initiatorLate: number; targetLate: number; extensions: number; waits: number; initiatorOwed: Owed | null;
  targetOwed: Owed | null; requeued: boolean; idleSince: Date | null; createdAt: Date; openedAt: Date | null; endedAt: Date | null;
  listeningUntil: Date | null }

/** What a run is of its errand, read from the run's own row. */
export interface RunErrand { errandId: string; step: ErrandStep; report: ReportKind | null; side: Side; turn: number | null;
  revision: number | null; threadSeq: number | null }

export interface DisclosedNote { kind: "owner" | "self"; id: string; version: string; vault: boolean; how: "use" | "typed" | "named" | "said"; text: string }

export interface Disclosed { revision: number; opening: string | null; instructions: string[]; notes: DisclosedNote[];
  names: { a: string; x: string; y: string; b: string; xHandle: string; yHandle: string } }

/**
 * A run the store queued: what `Announced` is (agents/runs.ts:280), and that it is an errand's. `own`: it is in an own conversation, where
 * nothing of it is pushed to the owner. `errandId`: the errand the run is of (`takeOwed` always sets it; optional so that a double written
 * as a literal still compiles).
 */
export type QueuedTurn = Announced & { errand: { step: Owed; own: boolean; errandId?: string } };
