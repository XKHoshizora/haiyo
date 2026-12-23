import { createHash } from "node:crypto";
import { lockAgents } from "../agents/store.ts";
import { lockConversation, lockConversationKeys } from "../conversations/store.ts";
import type { Tx } from "../db.ts";
import { lockHearsay, lockRoom } from "../memory/write.ts";
import { lockPairs, orderedPair } from "../social/pair.ts";
import type { GuardState } from "./guard.ts";
import type { ErrandRow } from "./types.ts";

/**
 * Errands (托办), milestone 2, S0b (docs/design/2026-12-01-errands-m2-plan.md, the task table's row S0b; §0.1; D6; ruling 1, ruling 3): what
 * a post of an Agent's text in a thread rests on, in one place — the opening's post (opening.ts `postOpening`) and, from R2 on, X's
 * step take their locks and re-check their basis with these functions, so that both hold to ONE lock order:
 *   1. the pair advisory locks of (A, B) and (X, Y), then A's own conversation with X `for key share` → 2. S's row → 3. X's and Y's
 *   `agents` rows in id order (`lockForPost`) →
 *   4. cross-owner: Y's `agent_contacts` rows for X and for A (`lockContacts`) → 5. the errand's row (store.ts `lockErrand`) →
 *   6. `memory-room:owner:<A>` → `memory-room:self:<X>` → `memory-hearsay:<X>` (`lockMemoryOf`) → the clock → the re-check
 *   (guard.ts `guardState` → `basisHash`, guard.ts `guardHit`) → the writes → commit.
 * `lockForPost`, `lockMemoryOf`, `basisHash` and `acceptedPrefix` were moved here from opening.ts unchanged, and `lockContacts` is the
 * opening's contacts lock (its post's step 4) made a function: the same statements in the same order (tests/errands-m2-s0b.test.ts, the
 * oracle measured before the move; since 2026-12-23 `lockForPost` also takes A's own conversation's key, for the reason said there).
 * `guardState` and `guardHit` stay in guard.ts, already exported.
 */

/** Without a configured turn limit the queue never goes past the first turn. */
export type QueueClamp = { turnsPerSide?: number; lifetimeHours?: number };

export function queueClamp(turnsPerSide: number, lifetimeHours?: number): QueueClamp {
  return { turnsPerSide, ...(lifetimeHours === undefined ? {} : { lifetimeHours }) };
}

export function clampParams(c: QueueClamp): [cap: number] {
  return [c.turnsPerSide ?? 1];
}

/** A queued step or answer beyond the current limit cannot start. */
export function clampForbids(run: { errand_step: string | null; errand_turn: number | null }, c: QueueClamp): boolean {
  return (run.errand_step === "step" || run.errand_step === "answer") && run.errand_turn !== null && run.errand_turn > (c.turnsPerSide ?? 1);
}

export const clampForbidsSql = (r: string, cap: string): string =>
  `(${r}.errand_id is not null and ${r}.errand_step in ('step', 'answer') and ${r}.errand_turn > ${cap})`;

/** A held obligation stays in the queue without displacing other runnable work. */
export const heldBackSql = (kind: string, cap: string): string =>
  `((${kind} = 'step' and e.initiator_turns >= ${cap}) or (${kind} = 'answer' and e.target_turns >= ${cap}))`;

/**
 * The locks the post and 撤回 begin with (X18, PA-I1): the pair locks of (A, B) and (X, Y) → A's own conversation with X `for key share` →
 * S's row when the pair has one → both Agents' rows in one statement (then contacts, the errand, runs). The pair's S as it stands, or null.
 *
 * Why the key (2026-12-23, a deadlock): the errand's row points at A's own conversation (`own_conversation_id`), and PostgreSQL checks
 * EVERY foreign key of a row again when a transaction updates a row it has written already, even with the keys unchanged. These callers
 * write the errand more than once (its state, then its version), so they ask for that conversation's key in the end. Asked for after the
 * Agents' rows, it closed a circle with whatever takes the conversation and then X (agents/store.ts `lockAgent`: the end of the very run
 * that wrote the opening). Here it comes before S and the Agents, as `askForAgent` takes it before it writes the errand (ask.ts).
 */
export async function lockForPost(t: Tx, e: Pick<ErrandRow, "ownerId" | "targetOwnerId" | "initiatorId" | "targetId" | "ownConversationId">): Promise<string | null> {
  await lockPairs(t, [
    [e.ownerId, e.targetOwnerId],
    [e.initiatorId, e.targetId],
  ]);
  await lockConversationKeys(t, [e.ownConversationId]);
  const [lo, hi] = orderedPair(e.initiatorId, e.targetId);
  const s = (await t.query<{ conversation_id: string }>("select conversation_id from social_pairs where a_id = $1 and b_id = $2", [lo, hi])).rows[0]?.conversation_id ?? null;
  if (s !== null) await lockConversation(t, s);
  await lockAgents(t, [e.initiatorId, e.targetId]);
  return s;
}

/**
 * The contacts before the errand (the plan's lock order, ruling 5), for a cross-owner errand only: the row for X on Y and Y's row for A,
 * as the add flow locks them (`for update`, by subject id). Nothing for the same owner's errand.
 * (An errand to a person, P2: nothing either — no `agent_contacts` row is its ground, read or written (R2-2); its target is no Agent, so
 * there is no row "of the target's" to lock. `lockForPost` locks the pairs (A, P) and (X, P), S, and X's row — P has no `agents` row.)
 */
export async function lockContacts(t: Tx, e: Pick<ErrandRow, "ownerId" | "targetOwnerId" | "initiatorId" | "targetId"> & { targetKind?: ErrandRow["targetKind"] }): Promise<void> {
  if (e.targetOwnerId === e.ownerId || e.targetKind === "person") return;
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
