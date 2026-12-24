import type { Announced } from "../agents/runs.ts";

/**
 * Errands (托办), ring 1: the types both lanes build on (docs/design/2026-11-28-errands-plan.md, Step 0, Task 0.2). Types only. FROZEN
 * from Step 0's merge: a change here is a change of what both lanes stand on.
 */

export type Side = "initiator" | "target";
export type ErrandState = "drafting" | "holding" | "open" | "done" | "ended";
export type EndReason = "cancelled" | "withdrawn" | "private" | "expired" | "declined" | "unavailable" | "needs_approval";
/**
 * `too_long` (integration part 2): an opening's instruction the model's context could not hold whole. `asker_turns` is no longer produced
 * (`askerTurnsPerDay` removed by I3's flip); it stays for errands stored before it, read back (`errands.end_cause`) and shown on B's card.
 */
export type EndCause = "asker_share" | "asker_turns" | "others_limit" | "paused" | "deleted" | "model" | "money" | "lost" | "switch" | "judge" | "too_long"
  // An errand to a person (migration 086, build notes N9, N10): P no longer reachable (reason `unavailable`), P's 不回答, no reply in time.
  | "unreachable" | "declined" | "no_reply"
  // An operator ended it (migration 118; the back office's 停用账号, later `errand.end`): `ended_by` null, the operator in the audit.
  | "operator";
/** What an errand's target is (migration 086): another Agent, or one of the owner's friends — a person, whose target owner is itself. */
export type TargetKind = "agent" | "person";
export type StoredOutcome = "started" | "extended" | "not_named" | "ambiguous" | "whose" | "not_asked" | "in_thread" | "needs_approval" | "declined" | "limit";
/**
 * `with_files` (design 2026-12-01 §7.2): the asking run's calls hold the owner's messages with files and no text message — nothing is
 * read, decided or stored; never a stored outcome.
 */
export type ToolState = StoredOutcome | "unavailable" | "too_often" | "busy" | "not_now" | "with_files";
export type Owed = "opening" | "rewrite" | "extension" | "step" | "answer" | "interim" | "final" | "late";
export type ErrandStep = "opening" | "extension" | "step" | "answer" | "report";
export type ReportKind = "interim" | "final" | "late";
export type DeliveryKind = "card" | "received" | "vault" | "line" | "report";
/**
 * A line's code. Milestone 1's 13, then milestone 2's 14 (plan revision 3, §4; S0a): 27. conversations/system.ts `ERRAND_LINES` and the
 * web's `errandCopy.js` say each one's sentence (app/web/tests/errand-copy.test.js compares the three lists).
 */
export type LineCode = "done" | "withdrawn" | "ended_self" | "ended_other" | "private" | "expired" | "declined" | "needs_approval"
  | "unavailable_other" | "unavailable_self" | "too_long" | "said" | "asks_you"
  | "provisional" | "provisional_b" | "fuse_turns" | "fuse_hours" | "done_b" | "ended_b" | "points_self" | "share_self" | "privacy_spent"
  | "peer_stopped" | "stopped_b" | "no_summary" | "no_summary_b" | "late_spent"
  // An errand to a person (P2, N9): the person could not be reached (no reason given) — A reads 「联系不上 {P}」.
  | "unreachable"
  // An errand to a person (P3, N10): the person pressed 不回答 — A reads 「{P} 没有回答。」.
  | "declined_by_person"
  // An errand to a person (P5, N10): no reply of the person's within the card's lifetime — A reads 「{P} 还没回复，这次已结束。」.
  | "no_reply"
  // One life (migration 097, person-close.ts `closePerson`): a supplement of A's not yet posted when the card closed — removed, A told once.
  | "supplement_unsent"
  // The back office (migration 118): an operator ended it (cause `operator`) — both owners read 「这次托办已被管理员结束。」.
  | "ended_operator"
  // A thread settled provisionally whose side's summary will not be written (that side's final refused): `provisional` / `provisional_b`
  // without the summary they name — 「先谈到这里，还有没定的。」 to A / to B. A sentence never promises what is not there.
  | "unsettled"
  | "unsettled_b";

/** Why the far fuse stopped a thread (D3): its turns on either side, or its hours since it opened. */
export type Fuse = "turns" | "hours";

/**
 * The row, camel-cased column for column (ids as strings, timestamps as Date, bigints as number); without `initiator_reports` and
 * `target_reports`, which nothing counts in any more (README, Errands, `interimReports`). `initiatorOwed` / `targetOwed` are no
 * columns since migration 084: each is the side's highest-ranked `errand_owed` row (store.ts `OWED_RANK`), null when it owes nothing — at
 * milestone 1 a side never owes two things at once, so it is that side's one obligation, as the marker was.
 */
export interface ErrandRow { id: string; ownerId: string; initiatorId: string; targetId: string; targetOwnerId: string;
  ownConversationId: string; conversationId: string | null; strong: boolean; state: ErrandState; endReason: EndReason | null;
  endCause: EndCause | null; endSide: Side | null; endedBy: string | null; openingText: string | null; openingAttempt: 1 | 2;
  holdUntil: Date | null; revision: number; notesRevision: number; notesStartedAt: Date | null; threadSeq: number; nextSide: Side | null;
  initiatorTurns: number; targetTurns: number; initiatorSearches: number; targetSearches: number;
  initiatorLate: number; targetLate: number; extensions: number; waits: number; initiatorOwed: Owed | null;
  targetOwed: Owed | null; requeued: boolean; idleSince: Date | null; createdAt: Date; openedAt: Date | null; endedAt: Date | null;
  listeningUntil: Date | null;
  /** The card version (084; was the `errand-version:` mark): rises with every change a card shows. */
  version: number;
  /** The four names the errand was asked with (084; was the `errand-names:` mark); all null for an errand written with none. */
  names: { a: string; b: string; x: string; y: string } | null;
  /** D2: consecutive unsure routing outcomes; D2's unanswered consultations a side. */
  unsureRun: number; initiatorConsults: number; targetConsults: number;
  /** D3: every counted act of a side (its Agent's posts, interims, extensions, its owner's messages in S). */
  initiatorFuse: number; targetFuse: number;
  /** D4: the side whose owner is being consulted now, if any. */
  consulting: Side | null;
  /** D3: the fuse that stopped the thread; D2: whether it settled provisionally. */
  fuse: Fuse | null; provisional: boolean;
  /** D12: S's last seq when the thread ended or settled; null before. */
  endSeq: number | null;
  /** Migration 086: an Agent's errand, or a person's (then `targetId` = `targetOwnerId` = P; store.ts `isPerson`). */
  targetKind: TargetKind;
  /**
   * Migration 097 (`errands.person_last_at`): when a person card's thread last moved — written by person-thread.ts `tagMessage` alone, so
   * every message of the thread moves it. Its deadline is this (else `openedAt`) + `ERRANDS.lifetimeHours` (engine.ts `pastLifetime`). An
   * Agent errand's is always null (and null on a schema before 097).
   */
  lastAt: Date | null }

/** One obligation of a side (`errand_owed`, 084): what it owes, at which revision, how far it is to cover, tried how often, refused when. */
export interface OwedRow { errandId: string; side: Side; kind: Owed; revision: number; uptoSeq: number | null; tries: number;
  refusedAt: Date | null; createdAt: Date }

export type ExtensionState = "staged" | "passed" | "posted";
/** An extension of an open thread (`errand_extensions`, 084; D9). */
export interface ExtensionRow { errandId: string; revision: number; callSeqs: number[]; reportId: string | null; state: ExtensionState;
  createdAt: Date }

/** A change of the routing counters (D2, D3, D4), made in one statement (store.ts `countRoute`, and `claimTurn`'s `counters`). */
export interface CounterChange {
  /** `reset`: a confident outcome, an owner's message in S, an extension's post; `add`: one more unsure post. */
  unsure?: "reset" | "add";
  /** Per side: one more unanswered consultation (`add`), or answered by that side's owner (`reset`). */
  consults?: Partial<Record<Side, "reset" | "add">>;
  /** The side being consulted now (null: nobody); absent: unchanged. */
  consulting?: Side | null;
  /** One more counted act on that side's fuse. */
  fuse?: Side;
}

/** The vault card (`errand_vault`) as milestone 2 sends it (D8): each note carries the version it was displayed at. S2 fills it. */
export interface VaultCardWire {
  notes: Array<{ kind: "owner" | "self"; id: string; version: string; text: string | null; answer: null | "unsaid" | "said" | "told" }>;
  open: boolean;
  version: number;
}

/** What A's card (`errand`) adds at milestone 2 (S2; W1 reads it). */
export interface ErrandCardM2 { turns: { initiator: number; target: number }; nextSide: Side | null; consulting: Side | null;
  provisional: boolean; fuse: Fuse | null; summary: "refused" | "running" | null }

/** What B's card (`errand_received`) adds at milestone 2 (S2; W2 reads it). */
export interface ReceivedCardM2 { asking: boolean; endReport: boolean; summary: "refused" | "running" | null }

/** D2: a routing judgement's outcome (`errand_route`'s `outcome`). */
export type RouteOutcome = "reply" | "owner" | "done" | "circles" | "unsure_low" | "unsure_failed" | "unsure_spent";
/** J1 + J2's scores for one post, each from 0 to 1. */
export interface RouteScores { reply: number; owner: number; done: number; circles: number; consults: number }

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
