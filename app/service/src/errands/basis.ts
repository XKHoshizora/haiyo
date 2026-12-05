import { createHash } from "node:crypto";
import { lockAgents } from "../agents/store.ts";
import { lockConversation } from "../conversations/store.ts";
import type { Tx } from "../db.ts";
import { lockHearsay, lockRoom } from "../memory/write.ts";
import { lockPairs, orderedPair } from "../social/pair.ts";
import type { GuardState } from "./guard.ts";
import type { ErrandRow } from "./types.ts";

/**
 * Errands (托办), milestone 2, S0b (docs/design/2026-12-01-errands-m2-plan.md, the task table's row S0b; §0.1; D6; ruling 1, ruling 3): what
 * a post of an Agent's text in a thread rests on, in one place — the opening's post (opening.ts `postOpening`) and, from R2 on, X's
 * step take their locks and re-check their basis with these functions, so that both hold to ONE lock order:
 *   1. the pair advisory locks of (A, B) and (X, Y) → 2. S's row → 3. X's and Y's `agents` rows in id order (`lockForPost`) →
 *   4. cross-owner: Y's `agent_contacts` rows for X and for A (`lockContacts`) → 5. the errand's row (store.ts `lockErrand`) →
 *   6. `memory-room:owner:<A>` → `memory-room:self:<X>` → `memory-hearsay:<X>` (`lockMemoryOf`) → the clock → the re-check
 *   (guard.ts `guardState` → `basisHash`, guard.ts `guardHit`) → the writes → commit.
 * `lockForPost`, `lockMemoryOf`, `basisHash` and `acceptedPrefix` were moved here from opening.ts unchanged, and `lockContacts` is the
 * opening's contacts lock (its post's step 4) made a function: the same statements in the same order (tests/errands-m2-s0b.test.ts, the
 * oracle measured before the move). `guardState` and `guardHit` stay in guard.ts, already exported.
 *
 * And the clamp (ruling 1, ruling 6): milestone 1 allows one exchange. Until X's step (R2) and the extension run (R7) exist, a later turn
 * and an extension are refused at every point a run passes — queued (store.ts `takeOwed`, `queueTurn`), admitted at its begin (port-impl.ts
 * `ADMITTED`), posted (conversation.ts `errandRefusal`, and the cap `postTurn` settles at) and found due by the sweep (sweep.ts `turnDue`)
 * — whatever `ERRANDS.turnsPerSide` says. Constants, not configuration: the only edit that lifts them is I3's flip commit, which sets both
 * to `true`. Lane tests lift them through the `built` dependency (`Built`; app.ts passes `BUILT`).
 */

/** X's step (R2) is built: a side's turns are `ERRANDS.turnsPerSide`. Until then 1. */
export const STEPS_BUILT = true;
/** The extension run (R7) is built: an extension is queued, admitted and posted. Until then refused. */
export const EXTENSIONS_BUILT = true;

/**
 * An errand to a person (docs/design/2026-12-04-errand-to-person.md, Revision 2) is built: the ask tool reads the owner's friends as
 * candidates and hands a person to `askPerson` (to-person.ts). Until then the interim of lane fix-askperson (person.ts) answers.
 */
export const TO_PERSON_BUILT = false;

/** What is built, as the errands' and the runs' dependencies carry it (`built`): the constants, unless a lane test lifts them. */
export interface Built {
  steps: boolean;
  extensions: boolean;
  /** An errand to a person (`TO_PERSON_BUILT`); left out of a `built`: `BUILT.toPerson` (`toPersonBuilt`). */
  toPerson?: boolean;
}

/** The constants, as `Built`: what app.ts passes, and every `built` left out defaults to. */
export const BUILT: Readonly<Built> = { steps: STEPS_BUILT, extensions: EXTENSIONS_BUILT, toPerson: TO_PERSON_BUILT };

/** Whether an errand to a person is built: `built`'s, else the constants'. */
export function toPersonBuilt(built?: Pick<Built, "toPerson">): boolean {
  return built?.toPerson ?? BUILT.toPerson ?? false;
}

/**
 * THE clamp (S0b): the number of turns a side has — `turnsPerSide` (`ERRANDS.turnsPerSide`) once steps are built, else 1, whatever the
 * configuration says. Every place that admits, queues, posts or finds due a turn reads its cap here and nowhere else.
 */
export function effectiveTurns(turnsPerSide: number, built: Pick<Built, "steps"> = BUILT): number {
  return built.steps ? turnsPerSide : 1;
}

/** Whether an extension may be queued, admitted or posted (S0b): only once it is built. */
export function extensionsBuilt(built: Pick<Built, "extensions"> = BUILT): boolean {
  return built.extensions;
}

/**
 * What the store's queue (store.ts `owe`, `takeOwed`, `queueTurn`, `requeueOnce`) and the sweep read the clamp from: `built` (default
 * `BUILT`) and `ERRANDS.turnsPerSide`. A caller that lifts the clamp (`built` given) names the cap too (fix round 1, finding 7); without
 * `turnsPerSide` the cap is 1 whatever is built — a queue that does not know the configuration never queues past the first turn.
 */
export type QueueClamp =
  | { built?: undefined; turnsPerSide?: number; lifetimeHours?: number }
  | { built: Built; turnsPerSide: number; lifetimeHours?: number };

/**
 * THE override every queue site passes (fix round 2, item C): `ERRANDS.turnsPerSide` and the caller's `built` (absent: the constants).
 * The direct queue (port-impl.ts `errandAfterEnd`'s `takeOwed`), a run's end (engine.ts `runEnded`, through the port), recovery
 * (port-impl.ts `recoverRun`, `recoverRuns`, `releaseRun`), the claim (`claimNext`'s cleanup), the sweep (sweep.ts `clampOf`) and the
 * owner's interjection (runs.ts `interjection`) all build their clamp here.
 */
export function queueClamp(turnsPerSide: number, built?: Built, lifetimeHours?: number): QueueClamp {
  const hours = lifetimeHours === undefined ? {} : { lifetimeHours };
  return built ? { built, turnsPerSide, ...hours } : { turnsPerSide, ...hours };
}

/** The clamp's two parameters as the SQL of `heldBackSql` takes them: the cap (`effectiveTurns`), and whether extensions run. */
export function clampParams(c: QueueClamp): [cap: number, extensions: boolean] {
  return [effectiveTurns(c.turnsPerSide ?? 1, c.built), extensionsBuilt(c.built)];
}

/**
 * Whether a run ticket (`errand_step`, `errand_turn`) is one the clamp forbids (fix round 2, item A): a `step` or an `answer` at a turn
 * past the cap, or an `extension` while extensions are not built. Such a ticket is never started (port-impl.ts `claimNext`).
 */
export function clampForbids(run: { errand_step: string | null; errand_turn: number | null }, c: QueueClamp): boolean {
  const [cap, ext] = clampParams(c);
  return ((run.errand_step === "step" || run.errand_step === "answer") && run.errand_turn !== null && run.errand_turn > cap) || (run.errand_step === "extension" && !ext);
}

/** `clampForbids` as SQL on agent_runs row `r` (`cap`, `ext`: parameter references, `clampParams`). */
export const clampForbidsSql = (r: string, cap: string, ext: string): string =>
  `(${r}.errand_id is not null and ((${r}.errand_step in ('step', 'answer') and ${r}.errand_turn > ${cap}) or (${r}.errand_step = 'extension' and not ${ext})))`;

/**
 * THE clamp as SQL (fix round 1, findings 1–3): whether an obligation of kind `kind` of errands row `e` is held back — a `step` while X's
 * turns are at the cap `cap`, an `answer` while Y's are, an `extension` while `ext` (extensions built) is false. A held-back obligation is
 * kept (never dropped) but is no obligation to the queue: it outranks nothing, replaces nothing, and keeps neither a due turn of the other
 * side nor the settling of a thread from happening. `cap` and `ext` are parameter references (`$3::int`, `$4::boolean`): `clampParams`.
 */
export const heldBackSql = (kind: string, cap: string, ext: string): string =>
  `((${kind} = 'step' and e.initiator_turns >= ${cap}) or (${kind} = 'answer' and e.target_turns >= ${cap}) or (${kind} = 'extension' and not ${ext}))`;

/**
 * The locks the post and 撤回 begin with (X18, PA-I1): the pair locks of (A, B) and (X, Y) → S's row when the pair has one → both Agents'
 * rows in one statement (then contacts, the errand, runs). The pair's S as it stands, or null.
 */
export async function lockForPost(t: Tx, e: Pick<ErrandRow, "ownerId" | "targetOwnerId" | "initiatorId" | "targetId">): Promise<string | null> {
  await lockPairs(t, [
    [e.ownerId, e.targetOwnerId],
    [e.initiatorId, e.targetId],
  ]);
  const [lo, hi] = orderedPair(e.initiatorId, e.targetId);
  const s = (await t.query<{ conversation_id: string }>("select conversation_id from social_pairs where a_id = $1 and b_id = $2", [lo, hi])).rows[0]?.conversation_id ?? null;
  if (s !== null) await lockConversation(t, s);
  await lockAgents(t, [e.initiatorId, e.targetId]);
  return s;
}

/**
 * The contacts before the errand (the plan's lock order, ruling 5), for a cross-owner errand only: the row for X on Y and Y's row for A,
 * as the add flow locks them (`for update`, by subject id). Nothing for the same owner's errand.
 */
export async function lockContacts(t: Tx, e: Pick<ErrandRow, "ownerId" | "targetOwnerId" | "initiatorId" | "targetId">): Promise<void> {
  if (e.targetOwnerId === e.ownerId) return;
  await t.query("select 1 from agent_contacts where agent_id = $1 and subject_id = any($2::uuid[]) order by subject_id for update", [
    e.targetId,
    [e.initiatorId, e.ownerId],
  ]);
}

/**
 * The memory locks of the asking side, in the memory write path's own order (memory/apply.ts `loadState`, memory/routes.ts): A's room →
 * X's room → X's hearsay. Every writer of a note or hearsay item the post re-reads holds one of them while it writes (memory/write.ts
 * `lockRoom`, `lockHearsay`), so under them nothing the post reads can change until it commits.
 */
export async function lockMemoryOf(t: Tx, e: Pick<ErrandRow, "ownerId" | "initiatorId">): Promise<void> {
  await lockRoom(t, { kind: "owner", ownerId: e.ownerId });
  await lockRoom(t, { kind: "self", agentId: e.initiatorId });
  await lockHearsay(t, e.initiatorId);
}

// ---------- what an accepted opening rests on (fix round 3, ruling 1)

/**
 * `errand_marks` keys of an accepted opening's basis: `errand-accepted:<errand id>:<sha-256 of the basis>`. WHERE: these want columns
 * (`errands.accepted_revision`, and per listed note `errand_notes.accepted_version`, `accepted_vault`); migration 079 is Step 0's and
 * frozen, so until they exist the record is kept in `errand_marks` (079's free key table, as askback.ts keeps its record), written in the
 * transaction that records `holding` and read by the post under its locks.
 */
export const acceptedPrefix = (errandId: string): string => `errand-accepted:${errandId}:`;

/**
 * The record of one snapshot of what an opening's checks are taken against (`guardState`; fix round 4, A1 b–d), hashed (sha-256): the
 * disclosure revision; every note the errand lists at it (`use`, `typed`, `named`, `said`) with its kind, id, how, listed version, version
 * now and vault state now (null when gone); the SET of unreleased items (A's and X's unreleased vault notes, X's hearsay) each with its
 * version and whether the site judge reads it (`unjudged`, which the account's `new_notes` moves); and the asking side's memory undos
 * (`undone`, which only grows: an undo that puts an old version back is a change). Equal records: nothing the checks read has moved, in
 * any way, since — an item added, gone, edited, released, moved into or out of the vault, a note listed differently, the revision, an undo.
 */
export function basisHash(s: Pick<GuardState, "revision" | "listed" | "items" | "undone" | "access">): string {
  const items = s.items.map((i) => [i.kind, i.id, i.version, i.unjudged] as const).sort((x, y) => (`${x[0]}:${x[1]}` < `${y[0]}:${y[1]}` ? -1 : 1));
  // (Integration part 3, item 3: X's memory permission, `access`, which decides what of the listed notes the disclosed set supplies.)
  const body = JSON.stringify([s.revision, s.listed.map((l) => [l.kind, l.id, l.how, l.listedVersion, l.version, l.vault]), items, s.undone, s.access]);
  return createHash("sha256").update(body, "utf8").digest("hex");
}
