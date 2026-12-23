import type { FastifyBaseLogger } from "fastify";
import type { EndedRuns } from "../agents/group-leave.ts";
import { lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import { ensureSocial, lockConversation, takenBackSql } from "../conversations/store.ts";
import type { Db, Tx } from "../db.ts";
import { exactTs } from "../memory/write.ts";
import { insertMessage, MESSAGE_COLUMNS, toStored, type MessageRow, type StoredMessage } from "../messages/model.ts";
import type { Notifier } from "../push/notify.ts";
import { addContact } from "../social/agent-contacts.ts";
import type { SocialEvents } from "../social/events.ts";
import { closedBySubject, reach } from "../social/reach.ts";
import { errandReach } from "./ground.ts";
import { acceptedPrefix, basisHash, lockContacts, lockForPost, lockMemoryOf, queueClamp } from "./basis.ts";
import { bumpCard, deliverCardIn, publishDelivered, republishCards, VAULT_OFFER, vaultOfferKey, vaultOfferPrefix, type DeliverDeps } from "./deliver.ts";
import { takeFinals } from "./engine.ts";
import { endLostExtension, latestReportOf, postHeldSupplement, recoverExtension, stageExtension, withdrawSupplement } from "./extension.ts";
import { guardHit, guardState, reveals, type GuardDeps, type GuardItem } from "./guard.ts";
import { initiatorState, personReach } from "./person-reach.ts";
import { closePerson, personOpen, type Closed } from "./person-close.ts";
import { declineErrand, tagMessage, touchPerson } from "./person-thread.ts";
import type { AfterCommit } from "./seams.ts";
import {
  addDelivery,
  cardVersion,
  countMessage,
  endErrand,
  errandOfRun,
  isPerson,
  lockErrand,
  owe,
  passExtension,
  queueTurn,
  readErrand,
  setNotesRevision,
  stopListening,
  takeOwed,
  touchErrand,
} from "./store.ts";
import type { EndCause, EndReason, ErrandRow, QueuedTurn, Side } from "./types.ts";

/**
 * Errands (托办), lane A: the opening — accepted (A7b), held, withdrawn or posted (A9) (docs/design/2026-11-28-errands-plan.md, "The opening
 * run in A's own conversation"; v2 §3.2 "Checks before anything leaves"). Nothing here logs a text: counters only.
 */

export interface OpeningDeps extends GuardDeps {
  config: GuardDeps["config"] & Pick<Config, "social">;
  log: Pick<FastifyBaseLogger, "info" | "error">;
  /** After commit: an ending's runs, and what the errand's state change owes (the outbox): the `AfterCommit` seam. */
  afterCommit?: AfterCommit;
  /** A delivered card pushed to its owner again (X17). */
  realtime?: DeliverDeps["realtime"];
  /** After commit: A's card delivered by the acceptance, and A's own conversation announced changed. */
  conversations?: Pick<ConversationEvents, "publish">;
  /** After an opening was held (committed): its post is due at `holdUntil` (the service's timer, A9). */
  held?: (errandId: string, holdUntil: Date) => void;
  /** The service's clock (ms): the hold window is on it, and so is the `Date` of every answer. Default `Date.now`. */
  now?: () => number;
}

/** What the post and 撤回 need (A9). */
export interface PostDeps {
  db: Db;
  config: Pick<Config, "errands" | "social" | "others">;
  log: Pick<FastifyBaseLogger, "info" | "error">;
  /** After commit: S, its members and its messages to their sockets. */
  conversations?: Pick<ConversationEvents, "publish">;
  /** After commit: A and B refetch their contact lists (the new row; a request made). */
  social?: Pick<SocialEvents, "emit">;
  /** After commit: a request this post made to B (its phones are told someone waits). */
  push?: Pick<Notifier, "requestWaiting">;
  afterCommit?: AfterCommit;
  realtime?: DeliverDeps["realtime"];
  /** The service's clock (ms), the hold window's. Default `Date.now`. */
  now?: () => number;
}

/**
 * 立即发送 (send now; the owner's request of 2026-11-30): the asking owner A's press on A's held card — `by` A's principal id, `version`
 * the card version the card showed (`ErrandCardWire.version`). The post then skips the rest of the window and nothing else.
 */
export interface SendNow {
  by: string;
  version: number;
  /**
   * On an open person card's held supplement: the supplement's window A's card showed (`supplement.holdUntil`, ISO) — the press is bound
   * to that preview, not to `version`, which anything else on the card may raise (one life, §4, review #1).
   */
  holdUntil?: string;
}

export type PostOutcome = "posted" | "early" | "not_holding" | "needs_approval" | "declined" | "unavailable" | "redrafted" | "private";

/**
 * `postOpening(errandId, press?)` (A9; "The opening run", 4; fix round 3, rulings 1, 4, 5): the service's own post of a held opening, one
 * transaction — `lockForPost` (pair locks → A's own conversation's key → S → both Agents) → the contacts (cross-owner: Y's rows for X and
 * for A) → the errand; THEN the service's clock (read after every lock) — `holding` and due (`hold_until` ≤ now; not due → `early`,
 * anything else → `not_holding`) →
 * (立即发送, `press`: instead of "due", the errand A's and its card version the one A's card showed, else `not_holding`; all below is the
 * same post as the timer's and the sweep's — one function under one errand lock, so a press racing the timer, the sweep or 撤回 is
 * ordered by that lock and the later one finds the errand no longer `holding`: `not_holding`, nothing written) →
 *  - a message the ask came from recalled (the service stopped between the recall and `withdrawRecalled`) → ended as that ends it
 *    (`endWithdrawn`) → `not_holding`;
 *  - held past `sweepMs` + 60 s (a post the timer and the sweep both missed) → `endErrand(unavailable, lost)`;
 *  - `ERRANDS.enabled` or `SOCIAL.enabled` off, or `ERRANDS.crossOwner` off for a cross-owner errand → `endErrand(unavailable, switch)`;
 *  - under the asking side's memory locks: the verbatim guard hits the opening on the current unreleased items, or what the checks read
 *    (`basisHash`: the revision, every listed note, the set and versions of unreleased items, the memory undos) is no longer the record the
 *    acceptance made, or no record → nothing posted: attempt 1 → back to `drafting`, the opening dropped, `opening_attempt = 2`, the
 *    rewrite owed (queued after commit in A's own conversation) → `redrafted`; attempt 2 → `endErrand(private)` → `private`;
 *  - X or Y deleted → `unavailable (deleted)`; X or Y disabled by the operator → `declined` (Y's: the other side's, fix round 5); X or Y
 *    paused → `unavailable (paused)` (Y's: the other side's);
 *  - another owner's Y: `reach(X, Y, 'social')` — `gone`, `blocked`, `barred` → `endErrand(declined)`; `no_access` → THE add flow
 *    (`addContact(X → Y)`, which makes S when it lets X in): a request → kept, `endErrand(needs_approval)`; refused → `declined`; let in
 *    → `reach` again must be `ok`;
 *  - `ensureSocial(X, Y)` (S as it stands, or new: members and `social_opened`) → `conversation_id`, `open`, `opened_at` →
 *    `stopListening(X, Y)` (an older `done` thread of the pair stops listening now, PA2-N10) → the opening as X's message
 *    (`client_txn` `errand:<id>:opening`, no mentions) → `countMessage(initiator, next: target)` → `queueTurn(target, answer)` → B's card
 *    into the outbox (not for the same owner) → `posted`.
 * After commit (PA2-N14): S's members and messages published, A and B told to refetch their lists, A's card drawn again, and
 * `AfterCommit` with the queued turn or the ending's runs (it delivers the outbox). Nothing of S, no membership and no row exists before.
 *
 * THE POST'S LOCK ORDER (fix round 4, A1 a), all held to the commit:
 *   1. the pair advisory locks of (A, B) and (X, Y) (social/pair.ts `lockPairs`, in their own order), then the row of A's own conversation
 *      with X `for key share`: the errand's foreign key to it, which this post's second write of the errand checks again (`lockForPost`);
 *   2. S's row `for update`, when the pair has one;
 *   3. X's and Y's `agents` rows `for update`, in id order, one statement;
 *   4. cross-owner: Y's `agent_contacts` rows for X and for A `for update`, by subject id;
 *   5. the errand's row `for update`;
 *   6. the asking side's memory: `memory-room:owner:<A>` → `memory-room:self:<X>` → `memory-hearsay:<X>` (advisory, memory/write.ts);
 *   then the clock; and after these only rows this post writes or makes (the contact the add flow writes, S, its memberships and messages,
 *   other errands of the pair, runs, deliveries, marks).
 * Why it cannot deadlock with the memory write path: every writer of A's or X's notes or X's hearsay takes, in this order, [the
 * conversations its rows point at, `for key share`] → [A's account] → [X's own conversation and X's row] → A's room → X's room → X's
 * hearsay (memory/apply.ts `loadState`, `applyHearsay`, `undoChange`; memory/pipeline.ts `inLockedAgent`; memory/routes.ts; persona-aid.ts
 * takes X's row before A's room) and, once it holds a room or the hearsay lock, only note rows, hearsay rows, `memory_changes` rows, `for key
 * share` of `principals` (their foreign keys) and X's own conversation's notices — nothing of 1–5 and nothing the post takes after 6. The
 * one place the two orders meet is the rooms themselves, taken in the same order by both. So a writer that holds a room never waits for
 * the post, and the post, holding 1–5, waits for that writer only, which can finish: no cycle. (The same holds for the run lane's answer
 * recheck, agents/conversation.ts, which takes S → both Agents → the errand → Y's side's rooms.)
 */
export async function postOpening(deps: PostDeps, errandId: string, press?: SendNow): Promise<PostOutcome> {
  const head = await readErrand(deps.db, errandId);
  if (!head || (press !== undefined && head.ownerId !== press.by)) return "not_holding";
  // The integrated fix round, C: an OPEN person errand's hold is its supplement's — the same timer, sweep and 立即发送 post it.
  if (head.state === "open" && isPerson(head)) return postHeldSupplement(deps, head, press);
  const E = deps.config.errands;
  const cross = head.targetOwnerId !== head.ownerId;
  let ended: EndedRuns | null = null;
  let queued: QueuedTurn | null = null;
  let requestMade = false as boolean;
  let published: { s: string; messages: StoredMessage[] } | null = null;
  const end = async (t: Tx, reason: EndReason, o: { cause?: EndCause; side?: Side } = {}): Promise<void> => {
    ended = await endErrand(t, errandId, reason, o);
    await t.query("delete from errand_marks where starts_with(key, $1)", [acceptedPrefix(errandId)]);
  };
  const outcome = await deps.db.tx(async (t): Promise<PostOutcome> => {
    requestMade = false;
    published = null;
    ended = null;
    const existing = await lockForPost(t, head);
    // The contacts before the errand (the plan's lock order, ruling 5): the row for X on Y and Y's row for A, as the add flow locks them
    // (a cross-owner errand's only: basis.ts `lockContacts`).
    await lockContacts(t, head);
    const e = await lockErrand(t, errandId);
    // The asking side's memory (fix round 4, A1 a): A's room → X's room → X's hearsay, the memory write path's locks in its order, held to
    // the commit — no note or hearsay item the post re-reads below changes between that read and the opening's message.
    if (e) await lockMemoryOf(t, e);
    // The clock read AFTER every lock is held (ruling 4): a wait for a lock never lets an early or a lost post through.
    const now = new Date((deps.now ?? Date.now)());
    if (!e || e.state !== "holding" || e.holdUntil === null || e.openingText === null) return "not_holding";
    // 立即发送 (`press`): A's own errand, held at the card version A's card showed — read under the errand's lock, which every raise of it
    // holds, so no answer, redraft or new hold slips in between — else nothing, as after the window. Then the timer's post, without the wait.
    if (press !== undefined) {
      if (e.ownerId !== press.by || (await cardVersion(t, errandId)) !== press.version) return "not_holding";
    } else if (e.holdUntil.getTime() > now.getTime()) return "early";
    // The whole guard input read again under the memory locks, in one statement (ruling 1; fix round 4, A1 b–d); then, in one more, whether
    // the acceptance recorded this state (below) and whether A took the ask back. That goes before every other ending: an ask taken back is
    // withdrawn, never lost or refused.
    const nowState = await guardState(t, errandId);
    const found = (
      await t.query<{ accepted: boolean; recalled: boolean }>(
        `select exists (select 1 from errand_marks where key = $1) as accepted,
                exists (select 1 from errand_instructions i where i.errand_id = $2 and ${takenBackSql("i.own_conversation_id", "i.call_seqs")}) as recalled`,
        [acceptedPrefix(errandId) + basisHash(nowState), errandId],
      )
    ).rows[0]!;
    if (found.recalled) {
      ended = await endWithdrawn(t, errandId, e.ownerId, true);
      return "not_holding";
    }
    if (now.getTime() - e.holdUntil.getTime() > E.sweepMs + 60_000) {
      await end(t, "unavailable", { cause: "lost" });
      return "unavailable";
    }
    if (!E.enabled || !deps.config.social.enabled || (cross && !E.crossOwner)) {
      await end(t, "unavailable", { cause: "switch" });
      return "unavailable";
    }
    // The verbatim guard run on the opening against the CURRENT unreleased vault notes and hearsay of the asking side (`nowState`), and the
    // record of this state compared with the record the acceptance made of the snapshot its checks were taken against (`basisHash`: the
    // revision, the listed notes, the set of unreleased items with their versions and judge eligibility, the memory undos). A guard hit, any
    // difference, or no record at all → nothing is posted: the opening is drafted again once (the ladder's one rewrite), else the errand is
    // private.
    if (!found.accepted || guardHit(e.openingText, nowState.items)) {
      deps.log.info({ metric: "errand_opening_moved", at: "post" }, "what an errand's held opening rests on changed before its post");
      await t.query("delete from errand_marks where starts_with(key, $1)", [acceptedPrefix(errandId)]);
      if (e.openingAttempt === 1) {
        await t.query("update errands set state = 'drafting', opening_text = null, hold_until = null, opening_attempt = 2, requeued = false where id = $1", [errandId]);
        await touchErrand(t, errandId);
        await owe(t, errandId, "initiator", "rewrite");
        return "redrafted";
      }
      await end(t, "private");
      return "private";
    }
    if (isPerson(e)) return postToPerson(t, e);
    const agents = await t.query<{ id: string; paused: boolean; deleted: boolean; disabled: boolean }>(
      "select principal_id as id, paused, deleted_at is not null as deleted, disabled_at is not null as disabled from agents where principal_id = any($1::uuid[])",
      [[e.initiatorId, e.targetId]],
    );
    const x = agents.rows.find((r) => r.id === e.initiatorId);
    const y = agents.rows.find((r) => r.id === e.targetId);
    if (!x || x.deleted || !y || y.deleted) {
      await end(t, "unavailable", { cause: "deleted", side: !x || x.deleted ? "initiator" : "target" });
      return "unavailable";
    }
    // The operator's disable (fix round 5, item 2), read here under both Agents' row locks (the disable writes `disabled_at` on its Agent's
    // row): X or Y disabled during the hold → nothing posted, `declined` — the outcome a disable gives an errand (social/agent-contacts.ts
    // `interruptOthersRuns`), same owner or not. Y's is the other side's (`end_side` target: A reads `unavailable`, deliver.ts `shownLine`).
    // (Integration part 2, seam 5: X's own disable is X's side — `end_side` initiator, A reads `unavailable_self` — never a refusal.)
    if (x.disabled || y.disabled) {
      await end(t, "declined", x.disabled ? { side: "initiator" } : { side: "target" });
      return "declined";
    }
    if (x.paused) {
      await end(t, "unavailable", { cause: "paused", side: "initiator" });
      return "unavailable";
    }
    // Y paused during the hold (a pause ends only what waits on the paused Agent, and a held opening owes Y nothing yet): nothing posted,
    // the errand ends as a later turn's queueing ends it (engine.ts `endIfUnavailable`) — A reads that Y cannot answer now — rather than
    // opening a thread whose first answer could never be queued and waiting out its lifetime (hardening 61).
    if (y.paused) {
      await end(t, "unavailable", { cause: "paused", side: "target" });
      return "unavailable";
    }
    if (e.targetOwnerId !== e.ownerId) {
      // F1 fix round 1, item 7: an answer errand passes a policy that would ask (ground.ts `errandReach`); nothing else changes.
      let r = await errandReach(t, e, deps.config);
      if (r === "no_access") {
        // In a savepoint: a let-in that `reach` then refuses leaves nothing behind (no S, no row); a request is kept.
        await t.query("savepoint errand_post_add");
        const added = await addContact(t, deps.config, e.initiatorId, e.targetId);
        if ("refused" in added) {
          await t.query("rollback to savepoint errand_post_add");
          // Integration part 3, item 2: whose setting refused decides the side (B's policy none before any grant, B's stop, block or
          // decline → the other side's; A's own block or stop → A's).
          await end(t, "declined", (await closedBySubject(t, e.initiatorId, e.targetId)) ? {} : { side: "target" });
          return "declined";
        }
        if (added.state === "requested") {
          await t.query("release savepoint errand_post_add");
          requestMade = added.created;
          await end(t, "needs_approval");
          return "needs_approval";
        }
        r = await reach(t, e.initiatorId, e.targetId, "social", deps.config);
        await t.query(r === "ok" ? "release savepoint errand_post_add" : "rollback to savepoint errand_post_add");
      }
      if (r !== "ok") {
        await end(t, "declined", (await closedBySubject(t, e.initiatorId, e.targetId)) ? {} : { side: "target" });
        return "declined";
      }
    }
    const social = await ensureSocial(t, e.initiatorId, e.targetId);
    const s = social.conversationId;
    await t.query("delete from errand_marks where starts_with(key, $1)", [acceptedPrefix(errandId)]);
    await t.query("update errands set conversation_id = $2, state = 'open', opened_at = now() where id = $1", [errandId, s]);
    await touchErrand(t, errandId);
    await stopListening(t, e.initiatorId, e.targetId);
    const opening = await insertMessage(t, s, e.initiatorId, "text", { text: e.openingText }, `errand:${errandId}:opening`, null);
    await countMessage(t, errandId, "initiator", "target");
    // The opening already counted against the fuse. Pass the configured cap so Y can answer.
    const turn = await queueTurn(t, errandId, "target", "answer", queueClamp(deps.config.errands.turnsPerSide, deps.config.errands.lifetimeHours));
    queued = turn === "deferred" ? null : turn;
    if (e.targetOwnerId !== e.ownerId) await addDelivery(t, { errandId, ownerId: e.targetOwnerId, agentId: e.targetId, kind: "received" });
    // A conversation made here (by this post, or by the add flow above) is published whole: `social_opened`, then the opening.
    const made = existing === null;
    const messages = made
      ? (await t.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 order by m.seq`, [s])).rows.map(toStored)
      : [opening];
    published = { s, messages };
    return "posted";
  });
  /**
   * P2 (N1, N4, N9): the post of an errand to a PERSON P, after the basis and the guard as for an Agent, under the same locks (`lockForPost`
   * took the pairs (A, P) and (X, P), S's row when P and X have one, and X's row — P has no `agents` row; `lockContacts` took nothing):
   *  - X deleted → `unavailable (deleted)`; X disabled → `declined` (X's side); X paused → `unavailable (paused)` — as for an Agent;
   *  - `personReach(A, X, P)` not `ok` → `endErrand(unavailable, cause unreachable, side target)`: A reads 「联系不上 {P}」 (line
   *    `unreachable`), whatever failed;
   *  - S = `ensureSocial(P, X)` (as it stands, or new: P and X speakers, A observer, `social_opened`) → `open`, `opened_at` → the
   *    opening as X's text message in S (`client_txn` `errand:<id>:opening`, body `{ text, errand: { id } }`, `errand_reply_of` the errand's
   *    id: the tag P's reply is matched by, P3) → `countMessage(initiator, next: target)` → `posted`.
   * NOTHING is queued for the target (no turn: P answers by hand), no `received` delivery (P sees the message in S), no contact row read or
   * written, no `agents` row required of P. `stopListening` is the Agent pair's (an older thread of X and P: none can be listening).
   */
  async function postToPerson(t: Tx, e: ErrandRow): Promise<PostOutcome> {
    const x = await initiatorState(t, e.initiatorId);
    if (!x || x.deleted) {
      await end(t, "unavailable", { cause: "deleted", side: "initiator" });
      return "unavailable";
    }
    if (x.disabled) {
      await end(t, "declined", { side: "initiator" });
      return "declined";
    }
    if (x.paused) {
      await end(t, "unavailable", { cause: "paused", side: "initiator" });
      return "unavailable";
    }
    if ((await personReach(t, { ownerId: e.ownerId, agentId: e.initiatorId, personId: e.targetId })) !== "ok") {
      await end(t, "unavailable", { cause: "unreachable", side: "target" });
      return "unavailable";
    }
    const social = await ensureSocial(t, e.targetId, e.initiatorId);
    const s = social.conversationId;
    await t.query("delete from errand_marks where starts_with(key, $1)", [acceptedPrefix(errandId)]);
    await t.query("update errands set conversation_id = $2, state = 'open', opened_at = now() where id = $1", [errandId, s]);
    await touchErrand(t, errandId);
    const opening = await insertMessage(t, s, e.initiatorId, "text", { text: e.openingText!, errand: { id: errandId } }, `errand:${errandId}:opening`, null);
    await tagMessage(t, opening.id, errandId);
    // (One life, the fuse §3: the opening counts nothing — X's posts AFTER it do.)
    await touchPerson(t, errandId, "target");
    // (One life, §5: one card per pair is migration 086's index — a closed card stays closed; nothing is superseded here.)
    const messages = social.created
      ? (await t.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 order by m.seq`, [s])).rows.map(toStored)
      : [opening];
    published = { s, messages };
    return "posted";
  }
  const owners = [...new Set([head.ownerId, head.targetOwnerId])];
  if (outcome === "posted" && published !== null) {
    const p: { s: string; messages: StoredMessage[] } = published;
    deps.conversations?.publish({ messages: p.messages, conversations: [{ conversationId: p.s, principalIds: [...owners, head.initiatorId, head.targetId] }] }, deps.log);
    deps.social?.emit(owners, deps.log);
    await republishCards(deps, errandId);
    deps.afterCommit?.(errandId, { queued });
  } else if (outcome === "redrafted") {
    // The rewrite owed is queued in A's own conversation, in a transaction of its own (L1: never under S's row): its row, then `takeOwed`.
    // A crash before leaves the marker for the next run end there or the sweep (A12).
    const again = await deps.db.tx(async (t) => {
      await lockConversation(t, head.ownConversationId);
      return takeOwed(t, { agentId: head.initiatorId, conversationId: head.ownConversationId });
    });
    await republishCards(deps, errandId);
    deps.afterCommit?.(errandId, again === null ? undefined : { queued: again });
  } else if (ended !== null || outcome === "needs_approval" || outcome === "declined" || outcome === "unavailable" || outcome === "private") {
    if (requestMade) {
      deps.push?.requestWaiting({ agentId: head.targetId, subjectId: head.initiatorId });
      deps.social?.emit(owners, deps.log);
    }
    await republishCards(deps, errandId);
    deps.afterCommit?.(errandId, { ended });
  }
  return outcome;
}

/** An errand that has not gone out ended by its owner `byId` (its row locked by the caller): by 撤回, or by recalling the ask (`recalled`). */
async function endWithdrawn(t: Tx, errandId: string, byId: string, recalled: boolean): Promise<EndedRuns | null> {
  const ended = await endErrand(t, errandId, "withdrawn", { by: byId });
  // (The ask itself was recalled: what was written from it is not shown any more.)
  if (recalled) await t.query("update errands set opening_text = null where id = $1", [errandId]);
  await t.query("delete from errand_marks where starts_with(key, $1)", [acceptedPrefix(errandId)]);
  return ended;
}

/**
 * 撤回 (A9): A ends their errand while it is `drafting` or `holding` — the post's first locks (`lockForPost`), then
 * `endErrand(withdrawn, by A)`: no S, no membership, no row and no message were ever made, so B's every answer stays as it was. Any other
 * state (posted already, ended), another person, an unknown errand → `not_found`, nothing changed (the route's 404, A11). After commit
 * the ending's runs and line to `AfterCommit`, A's card drawn again.
 */
export async function withdraw(deps: PostDeps, errandId: string, byId: string, holdUntil?: string, o: { recalled?: true } = {}): Promise<"withdrawn" | "not_found"> {
  const head = await readErrand(deps.db, errandId);
  if (!head || head.ownerId !== byId) return "not_found";
  // The integrated fix round, C: 撤回 on an OPEN person card withdraws its held supplement (the card stays as it was) — one life, §4: only
  // the preview shown, named by its `holdUntil` (review #1). (An opening's 撤回 reads nothing more: nothing of it has gone out.)
  if (head.state === "open" && isPerson(head)) return withdrawSupplement(deps, head, byId, holdUntil);
  let ended: EndedRuns | null = null;
  const outcome = await deps.db.tx(async (t): Promise<"withdrawn" | "not_found"> => {
    await lockForPost(t, head);
    const e = await lockErrand(t, errandId);
    if (!e || !(e.state === "drafting" || e.state === "holding")) return "not_found";
    ended = await endWithdrawn(t, errandId, byId, o.recalled === true);
    return "withdrawn";
  });
  if (outcome === "withdrawn") {
    await republishCards(deps, errandId);
    deps.afterCommit?.(errandId, { ended });
  }
  return outcome;
}

/**
 * A recalled message of `byId`'s own conversation `conversationId` (messages/recall.ts, after its commit): each errand it asked for that has
 * not gone out — `drafting`, `holding` — is withdrawn, and so is a supplement to a person still held for its owner's look. As between two
 * people: "ask her whether…" taken back before I asked is not asked. What was sent already stays (its post won): that cannot be unsaid.
 * What this does not find — an addition its Agent is still writing, anything at all when the service stops before it — its post does
 * (`postOpening`, extension.ts `acceptExtension`, `postHeldSupplement`): each asks whether the message still stands before it sends.
 */
export async function withdrawRecalled(deps: PostDeps, conversationId: string, seq: number, byId: string): Promise<void> {
  const { rows } = await deps.db.query<{ id: string; hold_until: Date | null }>(
    `select distinct e.id, x.hold_until from errand_instructions i join errands e on e.id = i.errand_id and e.owner_id = $3
       left join errand_extensions x on x.errand_id = e.id and x.revision = e.revision + 1 and $2::bigint = any(x.call_seqs) and x.held_text is not null
      where i.own_conversation_id = $1 and $2::bigint = any(i.call_seqs) and (e.state in ('drafting', 'holding') or (e.state = 'open' and x.errand_id is not null))`,
    [conversationId, seq, byId],
  );
  for (const r of rows) await withdraw(deps, r.id, byId, r.hold_until?.toISOString(), { recalled: true });
}

/**
 * 结束 (A11): A or B ends their open thread — S's row → both Agents' rows (one statement) → the errand → `endErrand(cancelled, by)` (its
 * runs: a queued answer cancelled, a running one marked). A's line says who ended it (`ended_self` / `ended_other`); B's card says it by
 * `endedBy`. Anyone else, any other state (before the post, done, ended), an unknown errand → `not_found`, nothing changed. After commit
 * both cards drawn again and the ending's runs and line to `AfterCommit`.
 * An errand to a person (P3, N10): P's 结束 is P's 不回答 — one implementation, person-thread.ts `declineErrand` (`closed` → `not_found`).
 */
export async function endThread(deps: PostDeps, errandId: string, byId: string): Promise<"ended" | "not_found"> {
  const head = await readErrand(deps.db, errandId);
  if (head !== null && isPerson(head) && byId === head.targetId) return (await declineErrand(deps, errandId, byId)) === "declined" ? "ended" : "not_found";
  if (!head || (byId !== head.ownerId && byId !== head.targetOwnerId) || head.conversationId === null) return "not_found";
  const s = head.conversationId;
  let ended: EndedRuns | null = null;
  let queued: QueuedTurn | null = null;
  let changed = false;
  const outcome = await deps.db.tx(async (t): Promise<"ended" | "not_found"> => {
    ended = null;
    queued = null;
    changed = false;
    await lockConversation(t, s);
    await lockAgents(t, [head.initiatorId, head.targetId]);
    const e = await lockErrand(t, errandId);
    if (!e || e.conversationId !== s) return "not_found";
    // One life (§1): A's 结束 on a person card asks R-open under these locks — open → THE close (cancelled by A; one final iff P said
    // something unreported; a supplement not yet posted told); due to close otherwise (its deadline, …) → closed as R-open says (its
    // deadline's ending, not `cancelled`), and A's 结束 is answered as done — the card A asked to end IS closed (review #7); closed → nothing.
    if (isPerson(e)) {
      const open = await personOpen(t, e, (deps.now ?? Date.now)(), deps);
      const how = open === "ok" ? { reason: "cancelled" as const, by: byId } : "close" in open ? open.close : null;
      const closed: Closed | null = how === null || byId !== e.ownerId ? null : await closePerson(t, e, how);
      if (closed !== null) {
        ended = closed.ended;
        queued = closed.queued;
        changed = true;
      }
      return closed !== null ? "ended" : "not_found";
    }
    if (e.state !== "open") return "not_found";
    ended = await endErrand(t, errandId, "cancelled", { by: byId });
    // Queue the finals while the thread is locked.
    queued = await takeFinals(t, errandId, queueClamp(deps.config.errands.turnsPerSide, deps.config.errands.lifetimeHours));
    return "ended";
  });
  if (outcome === "ended" || changed) {
    await republishCards(deps, errandId);
    deps.afterCommit?.(errandId, { ended, queued });
  }
  return outcome;
}

/**
 * What a 说 / 不说 answers (A11): the route's 404, or whether the disclosed set of the current exchange changed (`applied`). Milestone 2
 * (S4): `applied` is also true when a 说 while the thread is open is carried by an extension (D7, D9) — the notes join the thread once its
 * post publishes them.
 */
export type VaultAnswer = { applied: boolean } | "not_found";

/**
 * Milestone 2 (D8, S4): what the vault card displayed, sent back with 说 / 都说 (and optionally 不说): each note with the version it was
 * listed at (`VaultCardWire` note `version`) and the card's `revision` (the vault card's own, `errand_vault`'s `revision`).
 */
export interface VaultConsent {
  notes: ReadonlyArray<{ kind: "owner" | "self"; id: string; version: string }>;
  revision: number;
}

const VAULT_ROWS = `select note_kind as kind, note_id::text as id, how, revision from errand_notes
        where errand_id = $1 and vault and ($2::text is null or (note_kind = $2 and note_id = $3::uuid))
        order by note_kind, note_id for update`;
const VAULT_ANSWER = `update errand_notes en set how = $4, revision = $5 from unnest($2::text[], $3::uuid[]) as x (kind, id)
        where en.errand_id = $1 and en.note_kind = x.kind and en.note_id = x.id`;
/** S5 fix round 1 #10: `VAULT_ANSWER` at each note's recorded offer (`$6`, deliver.ts `VAULT_OFFER`; deliver.ts `vaultOfferKey`), else `$5`. */
const VAULT_UNDO_AT_OFFER = `update errand_notes en set how = $4,
            revision = coalesce((select split_part(k.key, ':', 5)::int from errand_marks k
                                  where starts_with(k.key, $6 || en.errand_id::text || ':' || en.note_kind || ':' || en.note_id::text || ':') limit 1), $5)
          from unnest($2::text[], $3::uuid[]) as x (kind, id)
        where en.errand_id = $1 and en.note_kind = x.kind and en.note_id = x.id`;

/** Thrown inside `answerVault`'s transaction to roll back everything it wrote (an extension that could not pass). */
const UNANSWERED = new Error("errands: the vault answer could not be applied");

/**
 * A vault note's 说 / 这次别说 (A11; `note` one note, or `"all"`: every note of the errand's vault cards), by the errand's owner A alone,
 * while the errand is live — under `lockForPost`'s locks and then the errand's (so a post, an acceptance and 撤回 are never interleaved):
 *  - 说 (`say`) of a vault note not released (`related`, or `unsaid`) → `said` at the errand's revision + 1: staged, not in the disclosed
 *    set (at milestone 1 the thread is one exchange: `{applied: false}`; it joins at the next revision, A14);
 *  - 不说 of a `related` note, or of a staged 说 → `unsaid` at the errand's revision (it was never in the set: `{applied: false}`);
 *  - 这次别说 of a RELEASED vault note (`typed`, `named`, or a released `said`; one note only) while the opening is held (`holding`) → `unsaid`
 *    at the revision: it leaves the disclosed set, so the held opening may not leave — back to `drafting`, the opening and its window
 *    dropped, `opening_attempt` unchanged (no rung of the ladder spent), the acceptance's record deleted (the rewrite's acceptance records
 *    its own basis, and no post re-validates a basis this answer changed), the rewrite owed and, after commit, queued in A's own
 *    conversation (its row, then `takeOwed`; L1) → `{applied: true}`; the window restarts at the rewrite's acceptance.
 * Nothing to change (answered already, a released note outside `holding`, not a vault note of this errand, a `use` note), another person,
 * an unknown errand → `not_found`. A press on an errand that is no longer live is counted `errand_vault_card {lapsed}`; an answer
 * `errand_vault_card {said | unsaid}` with how many notes it changed.
 *
 * Consent refers to the exact versions on the vault card.
 *  - a 说 (one note, or 都说) must send what the card displayed (`consent`: each note with its listed version, and the card's revision);
 *    without it → `not_found`. A 不说 may send it too (then it is exact as well), or not (milestone 1's 不说);
 *  - with `consent` the answer applies to exactly the notes sent — never to a note the card did not show when it was pressed (an older card
 *    never releases a note offered after it, C3) — and only when EVERY one of them is, under the locks: a vault note of this errand that
 *    the card of `consent.revision` shows (`related` / `unsaid` at that revision, `said` at it or the next; for 这次别说 of a released note,
 *    listed at that revision or below), listed at the version sent AND still at that version now (not edited since it was displayed), and
 *    answerable as asked (the rules above; the one-note route's note must be the one sent). Anything else → `not_found`, nothing changed (the
 *    card refetches). Fix round 1: the card of `consent.revision` must be one A was shown (its `errand_vault` delivered to A, #5; a
 *    这次别说 of a released note only from a card not above the errand's revision); A's and X's memory locks are taken after the errand's
 *    (basis.ts's order) before the versions are read, so no edit commits between that read and the answer (#4); a 不说 writes `unsaid` at
 *    the card's revision, so the note stays on the card it was answered from (#5);
 *  - a 说 while the thread is open stages an extension. In the
 *    extension at R + 1 — the `errand_extensions` row staged (`stageExtension`, no call seqs, bound to the latest delivered report) and, its
 *    notes being the 说 itself (no judge pass), at once `passed` with its obligation (`passExtension`), the pass recorded for R + 1
 *    (`setNotesRevision`) and X's extension run queued in S under the clamp (`takeOwed`; X busy there → owed, as every extension) →
 *    `{applied: true}`. When an extension is already unposted at R + 1 (A's ask), the said notes, at R + 1 too, join it (its pass still runs)
 *    → `{applied: true}`. The notes are usable only after that extension's post publishes them (D7: it raises the revision, and A's card then
 *    lists them); the extension's own text is still guarded against R. An extension that cannot pass → `not_found`, nothing changed;
 *  - the cards' change is made visible by `bumpCard` (the version raised once and the push marked) instead of `touchErrand`.
 */
export async function answerVault(
  deps: PostDeps,
  errandId: string,
  byId: string,
  note: { kind: "owner" | "self"; id: string } | "all",
  say: boolean,
  consent?: VaultConsent,
): Promise<VaultAnswer> {
  const head = await readErrand(deps.db, errandId);
  if (!head || head.ownerId !== byId) return "not_found";
  const lapsed = (): "not_found" => {
    deps.log.info({ metric: "errand_vault_card", answer: "lapsed", n: 1 }, "a vault card was answered after its errand ended");
    return "not_found";
  };
  if (!(head.state === "drafting" || head.state === "holding" || head.state === "open")) return lapsed();
  // D8: what the card displayed — required for a 说 once the card carries versions; ignored as shipped.
  const shown = consentOf(consent, note);
  if (shown === "invalid" || (say && shown === null)) return "not_found";
  const sent = shown;
  let changed = 0;
  let redrafted = false;
  let extended = false;
  let queued: QueuedTurn | null = null;
  let ended: EndedRuns | null = null;
  const outcome = await deps.db
    .tx(async (t): Promise<VaultAnswer | "lapsed"> => {
      changed = 0;
      redrafted = false;
      extended = false;
      queued = null;
      ended = null;
      await lockForPost(t, head);
      const e = await lockErrand(t, errandId);
      if (!e) return "not_found";
      if (!(e.state === "drafting" || e.state === "holding" || e.state === "open")) return "lapsed";
      // D8 (fix round 1, #4): A's and X's memory locks after the errand's (basis.ts's order), so no note edit commits between the version
      // read below and this answer's commit.
      if (sent !== null) await lockMemoryOf(t, e);
      const { rows } =
        sent === null
          ? await t.query<{ kind: "owner" | "self"; id: string; how: string; revision: number; listed: string; now: string | null }>(VAULT_ROWS, [
              errandId,
              note === "all" ? null : note.kind,
              note === "all" ? null : note.id,
            ])
          : await lockConsented(t, e, sent);
      const released = (r: { how: string; revision: number }) => (r.how === "typed" || r.how === "named" || r.how === "said") && r.revision <= e.revision;
      // What this answer changes, note by note (`all`: the vault cards' notes — related, unsaid, said — never a typed or named one).
      const answerable = (r: { how: string; revision: number }) => {
        if (note === "all" && !(r.how === "related" || r.how === "unsaid" || r.how === "said")) return false;
        if (say) return r.how === "related" || r.how === "unsaid";
        if (released(r)) return note !== "all" && e.state === "holding";
        return r.how === "related" || r.how === "said";
      };
      let targets = rows.filter(answerable);
      if (sent !== null) {
        // D8: every note sent, exactly as the card of `sent.revision` displayed it and as it still is — else nothing at all.
        const card = sent.revision;
        // (Fix round 1, #5: and a 这次别说 of a released note only from a card not above the errand's revision.)
        // (S5 K1: a `said` is on the card that offered it — its offer recorded apart from the revision that releases it — else, with no
        // offer recorded, on the card of its revision or the one below.)
        const onCard = (r: { how: string; revision: number; offer?: number | null }) =>
          ((r.how === "related" || r.how === "unsaid") && r.revision === card) ||
          (r.how === "said" && (r.offer != null ? r.offer === card : r.revision === card || r.revision === card + 1)) ||
          (!say && released(r) && r.revision <= card && card <= e.revision);
        const byKey = new Map(rows.map((r) => [`${r.kind}:${r.id}`, r]));
        const all = sent.notes.every((n) => {
          const r = byKey.get(`${n.kind}:${n.id}`);
          return r !== undefined && r.listed === n.version && r.now === n.version && onCard(r) && answerable(r);
        });
        if (!all) return "not_found";
        targets = sent.notes.map((n) => byKey.get(`${n.kind}:${n.id}`)!);
      }
      if (targets.length === 0) return "not_found";
      // S6 K2 (S4 re-review #2): the unposted extension a 说 while open joins must still be kept — owed, or its run queued or running. One
      // whose run died is owed again here, once, under the errand's lock (extension.ts `recoverExtension`; queued below); dead a second time,
      // the thread ends as A and B see it (`endLostExtension`) and the 说 is not applied — never `{applied: true}` with nothing to publish it.
      // (Fix round 1 #10: decided before anything of the answer is written, so the ending's raise is the commit's one version raise.)
      const joins = say && e.state === "open" && e.conversationId !== null;
      const kept = joins ? await recoverExtension(t, e) : "none";
      if (kept === "spent") {
        ended = await endLostExtension(t, e.id);
        return { applied: false };
      }
      redrafted = !say && targets.some(released);
      // A 不说 with the consent stays on the card it was answered from (fix round 1, #5: `unsaid` at that card's revision; the card lists
      // `unsaid` at its own revision only). A 说 is staged above the errand's revision (published by the extension's post, D7).
      const at = say ? e.revision + 1 : sent !== null ? sent.revision : e.revision;
      // S5 fix round 1 #10: a 不说 sent without the card's revision (milestone 2's wire, an older client) undoes a 说 on the card that offered
      // it — `unsaid` at the recorded offer, else at the revision as before.
      const undoByOffer = !say && sent === null;
      await t.query(undoByOffer ? VAULT_UNDO_AT_OFFER : VAULT_ANSWER, [
        errandId,
        targets.map((r) => r.kind),
        targets.map((r) => r.id),
        say ? "said" : "unsaid",
        at,
        ...(undoByOffer ? [VAULT_OFFER] : []),
      ]);
      // S5 K1 (S4 re-review #5): with the consent, the card a 说 was pressed on is recorded apart from `at` (the revision that releases it,
      // which is above that card's + 1 once the thread moved on), so the `said` stays on the card it was answered from; a 不说 (`unsaid` at
      // the card's own revision) needs none. Any older record of these notes goes (fix round 1 #10: on every answer once the card carries
      // versions, a 不说 without the card's revision too). One statement.
      if (sent !== null || undoByOffer) {
        await t.query(
          `with gone as (delete from errand_marks k using unnest($1::text[]) as p (prefix) where starts_with(k.key, p.prefix) and not (k.key = any($2::text[])))
           insert into errand_marks (key) select unnest($2::text[]) on conflict (key) do nothing`,
          [targets.map((r) => vaultOfferPrefix(errandId, r.kind, r.id)), say && sent !== null ? targets.map((r) => vaultOfferKey(errandId, r.kind, r.id, sent.revision)) : []],
        );
      }
      changed = targets.length;
      // What the cards show changed (a vault note's answer; with a redraft, A's card too): their version rises — at milestone 2 with the
      // push marked, with one version raise.
      await bumpCard(t, errandId);
      if (redrafted) {
        await t.query("update errands set state = 'drafting', opening_text = null, hold_until = null, requeued = false where id = $1 and state = 'holding'", [errandId]);
        await t.query("delete from errand_marks where starts_with(key, $1)", [acceptedPrefix(errandId)]);
        await owe(t, errandId, "initiator", "rewrite");
      }
      // D7, D9 (S4): 说 while open → the thread's extension at R + 1, which publishes the said notes at its post.
      if (joins && e.conversationId !== null) {
        if (kept === "none") {
          const staged = await stageExtension(t, e, { callSeqs: [], reportId: await latestReportOf(t, e.id) });
          if (staged === "staged") {
            if (!(await passExtension(t, e.id, e.revision + 1))) throw UNANSWERED;
            await setNotesRevision(t, e.id, e.revision + 1);
            queued = await takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId }, queueClamp(deps.config.errands.turnsPerSide, deps.config.errands.lifetimeHours));
          }
        } else if (kept === "restored") {
          // (The dead extension owed again above: its run queued.)
          queued = await takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId }, queueClamp(deps.config.errands.turnsPerSide, deps.config.errands.lifetimeHours));
        }
        extended = true;
      }
      return { applied: redrafted || extended };
    })
    .catch((err: unknown) => {
      if (err === UNANSWERED) return "not_found" as const;
      throw err;
    });
  if (outcome === "lapsed") return lapsed();
  if (outcome === "not_found") return outcome;
  deps.log.info({ metric: "errand_vault_card", answer: say ? "said" : "unsaid", n: changed }, "a vault card was answered");
  if (extended) deps.afterCommit?.(errandId, { queued: queued as QueuedTurn | null });
  // S6 K2: the dead extension's retry was spent — the thread ended in this commit (its lines, its finals): told after commit.
  else if (ended !== null) deps.afterCommit?.(errandId, { ended: ended as EndedRuns | null });
  if (redrafted) {
    // The rewrite owed, queued in A's own conversation in a transaction of its own (L1: never under S's row). A crash before leaves the
    // marker for the next run end there or the sweep (A12).
    const again = await deps.db.tx(async (t) => {
      await lockConversation(t, head.ownConversationId);
      return takeOwed(t, { agentId: head.initiatorId, conversationId: head.ownConversationId });
    });
    deps.conversations?.publish({ messages: [], conversations: [{ conversationId: head.ownConversationId, principalIds: [head.ownerId] }] }, deps.log);
    deps.afterCommit?.(errandId, again === null ? undefined : { queued: again });
  }
  await republishCards(deps, errandId);
  return outcome;
}

/**
 * D8 (S4): the consent a press sent, checked for its shape alone: none → null; empty, or for the one-note route anything but exactly that
 * note → `invalid`; else the notes (each once) and the card's revision.
 */
function consentOf(consent: VaultConsent | undefined, note: { kind: "owner" | "self"; id: string } | "all"): VaultConsent | null | "invalid" {
  if (consent === undefined) return null;
  const byKey = new Map(consent.notes.map((n) => [`${n.kind}:${n.id.toLowerCase()}`, { kind: n.kind, id: n.id.toLowerCase(), version: n.version }]));
  const notes = [...byKey.values()];
  if (notes.length === 0 || byKey.size !== consent.notes.length) return "invalid";
  if (note !== "all" && !(notes.length === 1 && notes[0]!.kind === note.kind && notes[0]!.id === note.id.toLowerCase())) return "invalid";
  return { notes, revision: consent.revision };
}

/**
 * D8 (S4): the vault rows of errand `e` that `sent` names, `for update` (the errand's row is held), each with the version it was listed at
 * (`listed`) and the note's version now (`now`; null when the note is gone or no longer A's or X's).
 */
async function lockConsented(
  t: Tx,
  e: ErrandRow,
  sent: VaultConsent,
): Promise<{ rows: Array<{ kind: "owner" | "self"; id: string; how: string; revision: number; listed: string; now: string | null; offer: number | null }> }> {
  // Fix round 1, #5: the card answered is one A was shown — the vault card of that revision, delivered to A (its message stored).
  const card = await t.query("select 1 from errand_deliveries where errand_id = $1 and owner_id = $2 and kind = 'vault' and n = $3 and message_id is not null", [
    e.id,
    e.ownerId,
    sent.revision,
  ]);
  if ((card.rowCount ?? 0) === 0) return { rows: [] };
  const kinds = sent.notes.map((n) => n.kind);
  const ids = sent.notes.map((n) => n.id);
  // (S5 K1: each with the vault card its 说 was answered from, when one is recorded: `vaultOfferKey`.)
  const locked = await t.query<{ kind: "owner" | "self"; id: string; how: string; revision: number; listed: string; offer: number | null }>(
    `select en.note_kind as kind, en.note_id::text as id, en.how, en.revision, en.note_version as listed,
            (select split_part(k.key, ':', 5)::int from errand_marks k
              where starts_with(k.key, $4 || en.errand_id::text || ':' || en.note_kind || ':' || en.note_id::text || ':') limit 1) as offer
       from errand_notes en join unnest($2::text[], $3::uuid[]) as x (kind, id) on en.note_kind = x.kind and en.note_id = x.id
      where en.errand_id = $1 and en.vault
      order by en.note_kind, en.note_id for update of en`,
    [e.id, kinds, ids, VAULT_OFFER],
  );
  if (locked.rows.length === 0) return { rows: [] };
  const now = await t.query<{ kind: string; id: string; now: string | null }>(
    `select x.kind, x.id::text as id,
            coalesce((select ${exactTs("o.updated_at")} from owner_notes o where x.kind = 'owner' and o.id = x.id and o.owner_id = $1),
                     (select ${exactTs("g.updated_at")} from agent_notes g where x.kind = 'self' and g.id = x.id and g.agent_id = $2)) as now
       from unnest($3::text[], $4::uuid[]) as x (kind, id)`,
    [e.ownerId, e.initiatorId, kinds, ids],
  );
  const nowOf = new Map(now.rows.map((r) => [`${r.kind}:${r.id}`, r.now]));
  return { rows: locked.rows.map((r) => ({ ...r, now: nowOf.get(`${r.kind}:${r.id}`) ?? null })) };
}

/** Of the guard's items, those `text` hits verbatim (each item alone): what the ladder's second hit offers on the vault card. */
const guardHits = (text: string, items: readonly GuardItem[]): GuardItem[] => items.filter((i) => guardHit(text, [i]));

// ---------- what an accepted opening rests on (fix round 3, ruling 1; its record's key and hash are basis.ts's `acceptedPrefix`, `basisHash`)

/**
 * `errand_marks` key: run `runId` has had its one answer (fix round 4, A3) — its first attempt refused and the rewrite owed, OR its opening
 * accepted and held. Either way the run is spent: no second call of it is ever accepted, whatever the errand's state comes back to (a post
 * that finds the basis moved returns the errand to `drafting` at attempt 2 while this run may still be running).
 */
const spentKey = (runId: string): string => `errand-rewritten:${runId}`;

/**
 * Records the basis of errand `errandId` (any older record replaced), in the caller's transaction: what `acceptOpening` writes with
 * `holding` — the record of the very snapshot its checks were taken against (`basis`) — and, with no `basis`, the state as it stands now
 * (what a test that seeds a held opening writes for it).
 */
export async function recordAccepted(t: Pick<Db, "query">, errandId: string, at: Date, basis?: string): Promise<void> {
  await t.query("delete from errand_marks where starts_with(key, $1)", [acceptedPrefix(errandId)]);
  await t.query("insert into errand_marks (key, at) values ($1, $2)", [acceptedPrefix(errandId) + (basis ?? basisHash(await guardState(t, errandId))), at]);
}

/**
 * SQL (`errands e`): the complete tuple an opening run's acceptance is conditioned on (ruling 3), in the statement that writes — this run
 * ($2: running, an `opening` run of this errand, queued for the errand's revision now, never answered once already: `spentKey`), this
 * attempt ($3), this revision ($4), state `drafting`.
 */
const TUPLE = `e.state = 'drafting' and e.opening_attempt = $3 and e.revision = $4
  and exists (select 1 from agent_runs r where r.id = $2 and r.errand_id = e.id and r.errand_step = 'opening' and r.status = 'running'
                                         and coalesce(r.errand_revision, e.revision) = e.revision)
  and not exists (select 1 from errand_marks k where k.key = 'errand-rewritten:' || $2::text)`;

/**
 * `acceptOpening(runId, cleanedText)` (the `AcceptOpening` seam; A7b; fix round 3, rulings 1–4; fix round 4, A1, A3, A4, A10): the opening
 * run's "post", which writes no message. With `ERRANDS.enabled` false it does nothing at all → `ended`.
 *  1. ONE snapshot (`guardState`, one statement at the run's revision): the guard's items, the listed notes, the errand's state, revision
 *     and attempt. The run must be an `opening` run of a `drafting` errand at the errand's revision (else `ended`: nothing more for it).
 *  2. The verbatim guard on the snapshot's items (counted `errand_guard {at: "opening"}`), then — only when it passed — `reveals` STARTING
 *     FROM THE SAME ITEMS (each batch re-read before its send drops what left and asks what changed as it is now).
 *  3. One transaction: A's own conversation's row → X's → the errand's → A's pending card row (fix round 4, A4: the last lock); then the
 *     clock (read AFTER every lock: ruling 4) and the snapshot read again (one statement). Its record must be the snapshot's (`basisHash`,
 *     fix round 4, A1 d): anything that moved since the checks read it — however it moved, an undo included — counts as a hit: the checks
 *     were not taken against the state that holds. Every write is conditioned on the complete tuple (`TUPLE`: this run, this attempt, this
 *     revision, `drafting`) in its one statement; the tuple not holding → `ended`, nothing written.
 *     - clean → `opening_text`, `drafting → holding`, `hold_until` = now + `holdSeconds` (the same owner: now), `requeued = false`; the run
 *       marked spent (`spentKey`, A3); the snapshot's record kept for the post (`acceptedPrefix`); A's card delivered in this transaction if
 *       its row is still pending (ruling 2) → after commit the card published (or drawn again), A told its own conversation changed, THEN
 *       the hold timed (`held`) → `held`;
 *     - a hit on attempt 1 → `opening_attempt = 2`, `requeued = false`, the run marked spent (`spentKey`: a second call of the same run is
 *       stale), `owe(initiator, 'rewrite')` → `rewrite`; on attempt 2 → `endErrand(private)`, the vault notes hit (a guard hit: those the
 *       text holds verbatim; else those `reveals` named) listed `related` with a vault-card delivery → `private`.
 *  `reveals` refused for the judge count (`no_count`) → `endErrand(unavailable, judge)` under the same locks, only while the tuple holds
 *  (the errand it was read for, still in the state it was read in) → `ended`.
 * Every ending hands its `EndedRuns` to `AfterCommit` after commit.
 */
export async function acceptOpening(deps: OpeningDeps, runId: string, cleanedText: string): Promise<"held" | "rewrite" | "private" | "ended"> {
  const E = deps.config.errands;
  // Errands switched off (fix round 4, A10): nothing at all — nothing read, stored, delivered or published; the run ends with nothing more.
  if (!E.enabled) return "ended";
  const run = await errandOfRun(deps.db, runId);
  if (!run || run.step !== "opening") throw new Error("errands: not an opening run");
  const errandId = run.errandId;
  const head = await readErrand(deps.db, errandId);
  if (!head) return "ended";
  const snap = await guardState(deps.db, errandId, run.revision ?? undefined);
  if (snap.state !== "drafting" || (run.revision !== null && run.revision !== snap.revision)) return "ended";
  const revision = run.revision ?? snap.revision;
  const attempt = snap.attempt;
  const tuple = [errandId, runId, attempt, revision];

  /** The transaction every write here runs in: A's own conversation → X → the errand; null when the errand is gone. */
  const locked = <T>(work: (t: Tx, e: ErrandRow) => Promise<T>): Promise<T | null> =>
    deps.db.tx(async (t) => {
      await lockConversation(t, head.ownConversationId);
      await lockAgents(t, [head.initiatorId]);
      const e = await lockErrand(t, errandId);
      return e === null ? null : work(t, e);
    });

  let hits: GuardItem[] = guardHits(cleanedText, snap.items);
  if (hits.length > 0) {
    deps.log.info({ metric: "errand_guard", at: "opening" }, "an errand's text met the verbatim guard");
  } else {
    const judged = await reveals(deps, { id: errandId, ownerId: head.ownerId }, cleanedText, revision, { items: snap.items });
    if (judged.verdict === "no_count") {
      const ended = await locked(async (t) => {
        const still = await t.query(`select 1 from errands e where e.id = $1 and ${TUPLE}`, tuple);
        return (still.rowCount ?? 0) === 0 ? null : endErrand(t, errandId, "unavailable", { cause: "judge" });
      });
      if (ended) deps.afterCommit?.(errandId, { ended });
      return "ended";
    }
    hits = judged.hits;
  }

  let ended: EndedRuns | null = null;
  let holdUntil: Date | null = null;
  const delivered: { card: Awaited<ReturnType<typeof deliverCardIn>> } = { card: null };
  const outcome = await locked(async (t, e): Promise<"held" | "rewrite" | "private" | "ended"> => {
    // The LAST lock (fix round 4, A4): A's pending card row (the outbox's lock after the conversation and its Agent), which `deliverCardIn`
    // writes below — taken before the clock, so a wait on it never eats into the window.
    await t.query(
      "select 1 from errand_deliveries where errand_id = $1 and kind = 'card' and owner_id = $2 and agent_id = $3 and message_id is null order by id for update",
      [errandId, e.ownerId, e.initiatorId],
    );
    const now = new Date((deps.now ?? Date.now)());
    // The snapshot's record (fix round 4, A1 d): the SAME record the guard and `reveals` started from (`snap`), required to be what holds now
    // (`fin`, read under the locks): anything that moved since — even and back again, an undo — counts as a hit. What is recorded for the
    // post is that one record.
    const basis = basisHash(snap);
    const fin = await guardState(t, errandId, revision);
    const moved = basisHash(fin) !== basis;
    if (moved) deps.log.info({ metric: "errand_opening_moved", at: "accept" }, "what an errand's opening was checked against changed during the checks");
    if (hits.length === 0 && !moved) {
      holdUntil = e.targetOwnerId === e.ownerId ? now : new Date(now.getTime() + E.holdSeconds * 1000);
      const held = await t.query(
        `update errands e set opening_text = $5, state = 'holding', hold_until = $6, requeued = false where e.id = $1 and ${TUPLE}`,
        [...tuple, cleanedText, holdUntil],
      );
      if ((held.rowCount ?? 0) === 0) return "ended";
      await touchErrand(t, errandId);
      // This run is spent (A3): accepted once, never again, whatever the errand comes back to.
      await t.query("insert into errand_marks (key) values ($1) on conflict (key) do nothing", [spentKey(runId)]);
      await recordAccepted(t, errandId, now, basis);
      delivered.card = await deliverCardIn(t, errandId);
      return "held";
    }
    if (attempt === 1) {
      const again = await t.query(`update errands e set opening_attempt = 2, requeued = false where e.id = $1 and ${TUPLE}`, tuple);
      if ((again.rowCount ?? 0) === 0) return "ended";
      await t.query("insert into errand_marks (key) values ($1) on conflict (key) do nothing", [spentKey(runId)]);
      await owe(t, errandId, "initiator", "rewrite");
      return "rewrite";
    }
    const still = await t.query(`select 1 from errands e where e.id = $1 and ${TUPLE}`, tuple);
    if ((still.rowCount ?? 0) === 0) return "ended";
    ended = await endErrand(t, errandId, "private");
    const notes = hits.filter((i) => i.kind !== "hearsay");
    if (notes.length > 0) {
      await t.query(
        `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
         select $1, $2, x.kind, x.id, n.version, true, 'related'
           from unnest($3::text[], $4::uuid[]) as x (kind, id)
           join lateral (
             select ${exactTs("o.updated_at")} as version from owner_notes o where x.kind = 'owner' and o.id = x.id and o.owner_id = $5
             union all
             select ${exactTs("g.updated_at")} from agent_notes g where x.kind = 'self' and g.id = x.id and g.agent_id = $6
           ) n on true
         on conflict (errand_id, note_kind, note_id) do update set how = 'related', note_version = excluded.note_version, vault = true, revision = excluded.revision
           where errand_notes.how <> 'unsaid'`,
        [errandId, e.revision, notes.map((i) => i.kind), notes.map((i) => i.id), e.ownerId, e.initiatorId],
      );
      await addDelivery(t, { errandId, ownerId: e.ownerId, agentId: e.initiatorId, kind: "vault", n: e.revision });
    }
    return "private";
  });
  if (outcome === null) return "ended";
  if (outcome === "held") {
    // A's card at `holding` reaches A's sockets BEFORE the hold is timed (ruling 2): a card delivered by this acceptance is published (its
    // first delivery, drawn as it is now); one delivered before is pushed again; and A's own conversation is announced changed (its
    // `errands` field now says `holding`), the one signal the socket carries today for a card already delivered (see the report's needs).
    const c = delivered.card;
    if (c !== null) await publishDelivered(deps, [c.message], [c.deliveryId]);
    else await republishCards(deps, errandId);
    deps.conversations?.publish({ messages: [], conversations: [{ conversationId: head.ownConversationId, principalIds: [head.ownerId] }] }, deps.log);
    deps.held?.(errandId, holdUntil!);
  } else if (outcome === "rewrite") {
    await republishCards(deps, errandId);
  } else if (outcome === "private") {
    deps.afterCommit?.(errandId, { ended });
  }
  return outcome;
}
