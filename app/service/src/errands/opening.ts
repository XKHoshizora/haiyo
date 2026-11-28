import type { FastifyBaseLogger } from "fastify";
import type { EndedRuns } from "../agents/group-leave.ts";
import { lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import { ensureSocial, lockConversation } from "../conversations/store.ts";
import type { Db, Tx } from "../db.ts";
import { exactTs } from "../memory/write.ts";
import { insertMessage, MESSAGE_COLUMNS, toStored, type MessageRow, type StoredMessage } from "../messages/model.ts";
import type { Notifier } from "../push/notify.ts";
import { addContact } from "../social/agent-contacts.ts";
import type { SocialEvents } from "../social/events.ts";
import { lockPairs, orderedPair } from "../social/pair.ts";
import { reach } from "../social/reach.ts";
import { republishCards, type DeliverDeps } from "./deliver.ts";
import { guardHit, guardItems, reveals, type GuardDeps, type GuardItem } from "./guard.ts";
import type { AfterCommit } from "./seams.ts";
import { addDelivery, countMessage, endErrand, errandOfRun, lockErrand, owe, queueTurn, readErrand, stopListening } from "./store.ts";
import type { EndCause, EndReason, ErrandRow, QueuedTurn, Side } from "./types.ts";

/**
 * Errands (托办), lane A: the opening — accepted (A7b), held, withdrawn or posted (A9) (docs/design/2026-11-28-errands-plan.md, "The opening
 * run in A's own conversation"; v2 §3.2 "Checks before anything leaves"). Nothing here logs a text: counters only.
 */

export interface OpeningDeps extends GuardDeps {
  config: GuardDeps["config"] & Pick<Config, "social">;
  /** After commit: an ending's runs, and what the errand's state change owes (the outbox): the `AfterCommit` seam. */
  afterCommit?: AfterCommit;
  /** A delivered card pushed to its owner again (X17). */
  realtime?: DeliverDeps["realtime"];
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

export type PostOutcome = "posted" | "early" | "not_holding" | "needs_approval" | "declined" | "unavailable";

/**
 * The locks the post and 撤回 begin with (X18, PA-I1): the pair locks of (A, B) and (X, Y) → S's row when the pair has one → both Agents'
 * rows in one statement (then contacts, the errand, runs). The pair's S as it stands, or null.
 */
async function lockForPost(t: Tx, e: Pick<ErrandRow, "ownerId" | "targetOwnerId" | "initiatorId" | "targetId">): Promise<string | null> {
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
 * `postOpening(errandId)` (A9; "The opening run", 4): the service's own post of a held opening, one transaction — `lockForPost` → the
 * errand, `holding` and due on the service's clock (`hold_until` ≤ now; not due → `early`, anything else → `not_holding`: nothing done) →
 *  - held past `sweepMs` + 60 s (a post the timer and the sweep both missed) → `endErrand(unavailable, lost)`;
 *  - either switch off → `endErrand(unavailable, switch)`; X or Y deleted → `unavailable (deleted)`, X paused → `unavailable (paused)`;
 *  - another owner's Y: `reach(X, Y, 'social')` — `gone`, `blocked`, `barred` → `endErrand(declined)`; `no_access` → THE add flow
 *    (`addContact(X → Y)`, which makes S when it lets X in): a request → kept, `endErrand(needs_approval)`; refused → `declined`; let in
 *    → `reach` again must be `ok`;
 *  - `ensureSocial(X, Y)` (S as it stands, or new: members and `social_opened`) → `conversation_id`, `open`, `opened_at` →
 *    `stopListening(X, Y)` (an older `done` thread of the pair stops listening now, PA2-N10) → the opening as X's message
 *    (`client_txn` `errand:<id>:opening`, no mentions) → `countMessage(initiator, next: target)` → `queueTurn(target, answer)` → B's card
 *    into the outbox (not for the same owner) → `posted`.
 * After commit (PA2-N14): S's members and messages published, A and B told to refetch their lists, A's card drawn again, and
 * `AfterCommit` with the queued turn or the ending's runs (it delivers the outbox). Nothing of S, no membership and no row exists before.
 */
export async function postOpening(deps: PostDeps, errandId: string): Promise<PostOutcome> {
  const head = await readErrand(deps.db, errandId);
  if (!head) return "not_holding";
  const now = new Date((deps.now ?? Date.now)());
  const E = deps.config.errands;
  let ended: EndedRuns | null = null;
  let queued: QueuedTurn | null = null;
  let requestMade = false as boolean;
  let published: { s: string; messages: StoredMessage[] } | null = null;
  const end = async (t: Tx, reason: EndReason, o: { cause?: EndCause; side?: Side } = {}): Promise<void> => {
    ended = await endErrand(t, errandId, reason, o);
  };
  const outcome = await deps.db.tx(async (t): Promise<PostOutcome> => {
    requestMade = false;
    published = null;
    const existing = await lockForPost(t, head);
    const e = await lockErrand(t, errandId);
    if (!e || e.state !== "holding" || e.holdUntil === null || e.openingText === null) return "not_holding";
    if (e.holdUntil.getTime() > now.getTime()) return "early";
    if (now.getTime() - e.holdUntil.getTime() > E.sweepMs + 60_000) {
      await end(t, "unavailable", { cause: "lost" });
      return "unavailable";
    }
    if (!E.enabled || !deps.config.social.enabled) {
      await end(t, "unavailable", { cause: "switch" });
      return "unavailable";
    }
    const agents = await t.query<{ id: string; paused: boolean; deleted: boolean }>(
      "select principal_id as id, paused, deleted_at is not null as deleted from agents where principal_id = any($1::uuid[])",
      [[e.initiatorId, e.targetId]],
    );
    const x = agents.rows.find((r) => r.id === e.initiatorId);
    const y = agents.rows.find((r) => r.id === e.targetId);
    if (!x || x.deleted || !y || y.deleted) {
      await end(t, "unavailable", { cause: "deleted", side: !x || x.deleted ? "initiator" : "target" });
      return "unavailable";
    }
    if (x.paused) {
      await end(t, "unavailable", { cause: "paused", side: "initiator" });
      return "unavailable";
    }
    if (e.targetOwnerId !== e.ownerId) {
      let r = await reach(t, e.initiatorId, e.targetId, "social", deps.config);
      if (r === "no_access") {
        // In a savepoint: a let-in that `reach` then refuses leaves nothing behind (no S, no row); a request is kept.
        await t.query("savepoint errand_post_add");
        const added = await addContact(t, deps.config, e.initiatorId, e.targetId);
        if ("refused" in added) {
          await t.query("rollback to savepoint errand_post_add");
          await end(t, "declined");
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
        await end(t, "declined");
        return "declined";
      }
    }
    const social = await ensureSocial(t, e.initiatorId, e.targetId);
    const s = social.conversationId;
    await t.query("update errands set conversation_id = $2, state = 'open', opened_at = now() where id = $1", [errandId, s]);
    await stopListening(t, e.initiatorId, e.targetId);
    const opening = await insertMessage(t, s, e.initiatorId, "text", { text: e.openingText }, `errand:${errandId}:opening`, null);
    await countMessage(t, errandId, "initiator", "target");
    const turn = await queueTurn(t, errandId, "target", "answer");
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
  const owners = [...new Set([head.ownerId, head.targetOwnerId])];
  if (outcome === "posted" && published !== null) {
    const p: { s: string; messages: StoredMessage[] } = published;
    deps.conversations?.publish({ messages: p.messages, conversations: [{ conversationId: p.s, principalIds: [...owners, head.initiatorId, head.targetId] }] }, deps.log);
    deps.social?.emit(owners, deps.log);
    await republishCards(deps, errandId);
    deps.afterCommit?.(errandId, { queued });
  } else if (ended !== null || outcome === "needs_approval" || outcome === "declined" || outcome === "unavailable") {
    if (requestMade) {
      deps.push?.requestWaiting({ agentId: head.targetId, subjectId: head.initiatorId });
      deps.social?.emit(owners, deps.log);
    }
    await republishCards(deps, errandId);
    deps.afterCommit?.(errandId, { ended });
  }
  return outcome;
}

/**
 * 撤回 (A9): A ends their errand while it is `drafting` or `holding` — the post's first locks (`lockForPost`), then
 * `endErrand(withdrawn, by A)`: no S, no membership, no row and no message were ever made, so B's every answer stays as it was. Any other
 * state (posted already, ended), another person, an unknown errand → `not_found`, nothing changed (the route's 404, A11). After commit
 * the ending's runs and line to `AfterCommit`, A's card drawn again.
 */
export async function withdraw(deps: PostDeps, errandId: string, byId: string): Promise<"withdrawn" | "not_found"> {
  const head = await readErrand(deps.db, errandId);
  if (!head || head.ownerId !== byId) return "not_found";
  let ended: EndedRuns | null = null;
  const outcome = await deps.db.tx(async (t): Promise<"withdrawn" | "not_found"> => {
    await lockForPost(t, head);
    const e = await lockErrand(t, errandId);
    if (!e || !(e.state === "drafting" || e.state === "holding")) return "not_found";
    ended = await endErrand(t, errandId, "withdrawn", { by: byId });
    return "withdrawn";
  });
  if (outcome === "withdrawn") {
    await republishCards(deps, errandId);
    deps.afterCommit?.(errandId, { ended });
  }
  return outcome;
}

/** Of the guard's items, those `text` hits verbatim (each item alone): what the ladder's second hit offers on the vault card. */
const guardHits = (text: string, items: readonly GuardItem[]): GuardItem[] => items.filter((i) => guardHit(text, [i]));

/**
 * `acceptOpening(runId, cleanedText)` (the `AcceptOpening` seam; A7b): the opening run's "post", which writes no message.
 *  1. the run must be an `opening` run of a `drafting` errand at the errand's revision (else `ended`: nothing more for the run);
 *  2. the verbatim guard (`guardItems` at the run's revision; counted `errand_guard {at: "opening"}`), then — only when it passed —
 *     `reveals` on the site judge; `no_count` (the judge count used up) → `endErrand(unavailable, judge)` → `ended`;
 *  3. clean → in one transaction (A's own conversation's row → X's → the errand's): `opening_text`, `drafting → holding`, `hold_until` =
 *     now + `holdSeconds` on the service's clock (the same owner: now), `requeued = false` → after commit the card drawn again and the
 *     hold timed (`held`) → `held`;
 *  4. a hit on attempt 1 → `opening_attempt = 2`, `requeued = false`, `owe(initiator, 'rewrite')` (taken at this run's own end) →
 *     `rewrite`; on attempt 2 → `endErrand(private)`, and the vault notes hit (a guard hit: those the text holds verbatim; else those
 *     `reveals` named) listed `related` at the errand's revision with a vault-card delivery → `private`.
 * Every ending hands its `EndedRuns` to `AfterCommit` after commit.
 */
export async function acceptOpening(deps: OpeningDeps, runId: string, cleanedText: string): Promise<"held" | "rewrite" | "private" | "ended"> {
  const E = deps.config.errands;
  const run = await errandOfRun(deps.db, runId);
  if (!run || run.step !== "opening") throw new Error("errands: not an opening run");
  const errandId = run.errandId;
  const before = (await deps.db.query<{ state: string; revision: number; owner_id: string; opening_attempt: 1 | 2 }>(
    "select state, revision, owner_id, opening_attempt from errands where id = $1",
    [errandId],
  )).rows[0];
  if (!before || before.state !== "drafting" || (run.revision !== null && run.revision !== before.revision)) return "ended";
  const revision = run.revision ?? before.revision;

  const items = await guardItems(deps.db, errandId, revision);
  const verbatim = guardHits(cleanedText, items);
  let hits: GuardItem[] = verbatim;
  if (verbatim.length > 0) {
    deps.log.info({ metric: "errand_guard", at: "opening" }, "an errand's text met the verbatim guard");
  } else {
    const judged = await reveals(deps, { id: errandId, ownerId: before.owner_id }, cleanedText, revision);
    if (judged.verdict === "no_count") {
      const ended = await deps.db.tx((t) => endErrand(t, errandId, "unavailable", { cause: "judge" }));
      deps.afterCommit?.(errandId, { ended });
      return "ended";
    }
    hits = judged.hits;
  }

  const now = new Date((deps.now ?? Date.now)());
  let ended: EndedRuns | null = null;
  let holdUntil: Date | null = null;
  const outcome = await deps.db.tx(async (t): Promise<"held" | "rewrite" | "private" | "ended"> => {
    const head = await t.query<{ own_conversation_id: string; initiator_id: string }>("select own_conversation_id, initiator_id from errands where id = $1", [errandId]);
    const h = head.rows[0]!;
    await lockConversation(t, h.own_conversation_id);
    await lockAgents(t, [h.initiator_id]);
    const e = await lockErrand(t, errandId);
    // Changed meanwhile (withdrawn, ended, a newer revision, a rewrite already recorded): nothing more for this run.
    if (!e || e.state !== "drafting" || e.revision !== revision || e.openingAttempt !== before.opening_attempt) return "ended";
    if (hits.length === 0) {
      holdUntil = e.targetOwnerId === e.ownerId ? now : new Date(now.getTime() + E.holdSeconds * 1000);
      await t.query("update errands set opening_text = $2, state = 'holding', hold_until = $3, requeued = false where id = $1", [errandId, cleanedText, holdUntil]);
      return "held";
    }
    if (e.openingAttempt === 1) {
      await t.query("update errands set opening_attempt = 2, requeued = false where id = $1", [errandId]);
      await owe(t, errandId, "initiator", "rewrite");
      return "rewrite";
    }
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
  if (outcome === "held") {
    await republishCards(deps, errandId);
    deps.held?.(errandId, holdUntil!);
  } else if (outcome === "rewrite") {
    await republishCards(deps, errandId);
  } else if (outcome === "private") {
    deps.afterCommit?.(errandId, { ended });
  }
  return outcome;
}
