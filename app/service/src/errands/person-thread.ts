import type { EndedRuns } from "../agents/group-leave.ts";
import { lockActiveRuns, RUN_COLUMNS, toWireRun, type Announced, type RunRow } from "../agents/runs.ts";
import { lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import type { WriteLock } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import type { StoredMessage } from "../messages/model.ts";
import { lockPairs } from "../social/pair.ts";
import { BUILT, lockForPost, queueClamp, toPersonBuilt, type Built } from "./basis.ts";
import { bumpCard, republishCards } from "./deliver.ts";
import { pastLifetime, takeFinals } from "./engine.ts";
import type { PostDeps } from "./opening.ts";
import { personReach } from "./person-reach.ts";
import { closeSuperseded, countMessage, endErrand, isPerson, lockErrand, owe, personSql, readErrand, reopenSettled, settleErrand, takeOwed } from "./store.ts";
import type { ErrandRow, QueuedTurn } from "./types.ts";

/**
 * Errands (托办): the thread of an errand to a PERSON in S, the P–X conversation (docs/design/2026-12-04-errand-to-person.md, Revision 2:
 * R2-1, R2-2, R2-7, R2-9; build notes N3, N5, N6, N10) — who may write in S while a card is open, the tag every message of the thread
 * carries (`messages.errand_reply_of`), P's tagged reply and what it owes, and P's 不回答. Nothing here logs a name, a handle or a word.
 *
 * THE thread of a person errand is its tagged messages and nothing else (N3): X's opening (opening.ts `postToPerson`), X's later posts and
 * supplements (P4, through `tagMessage`), P's replies sent with the card's id, and A's own messages in S while the card is open (tagged by
 * the service, never by the client).
 */

/** 409 `errand_closed`: a reply to a card that is not open to its sender now — one answer for every cause (P cannot tell them apart). */
export const errandClosed = (): AppError => new AppError(409, "errand_closed");

/**
 * Whether a send reads the person thread's rules at all: errands and Agent social on, and errands to a person built (`BUILT.toPerson`).
 * Off, a send makes no statement of this module (an `errandReplyOf` is then refused `errand_closed`, still before anything is stored).
 */
export const personThreadOn = (config: { errands: { enabled: boolean }; social: { enabled: boolean } }, built?: Built): boolean =>
  config.errands.enabled && config.social.enabled && toPersonBuilt(built);

/**
 * THE tagging of a message of a person thread (N3): `messages.errand_reply_of` = the errand's id, in the caller's transaction (which wrote
 * the message under S's row). The opening's post uses it; so must every later post of X's in S (P4).
 * One life (migration 097, R-deadline): the ONE writer of `errands.person_last_at` — every message of the thread (the opening, X's answer,
 * a posted supplement, P's reply, A's word) moves the card's deadline, and nothing else can.
 */
export async function tagMessage(t: Tx, messageId: string, errandId: string): Promise<void> {
  await t.query("update messages set errand_reply_of = $2 where id = $1", [messageId, errandId]);
  await t.query("update errands set person_last_at = now() where id = $1", [errandId]);
}

/**
 * The integrated fix round, D (review 10, 11; N7's rule, in ONE place): whether person errand `e` has a tagged reply of P's in S NEWER than
 * what run `runId` was written on (`agent_runs.errand_wrote_on`, recorded from the snapshot that loaded its input; a run with no record
 * is written on nothing: any reply of P's is newer). Read by every outward post of X's on a person thread, under its locks: a step's
 * (agents/conversation.ts `errandRefusal`), a supplement's (extension.ts `acceptExtension`) and a held supplement's
 * (`postHeldSupplement`, against the run that wrote it). True → nothing is posted; the draft is written again once (port-impl.ts
 * `errandAfterEnd`). One statement.
 */
export async function personReplyNewer(q: Queryable, runId: string, e: Pick<ErrandRow, "id" | "targetId" | "conversationId">): Promise<boolean> {
  const { rows } = await q.query<{ newer: boolean }>(
    `select exists (select 1 from messages m
                     where m.conversation_id = $2 and m.errand_reply_of = $3 and m.sender_id = $4
                       and m.seq > coalesce((select r.errand_wrote_on from agent_runs r where r.id = $1), -1)) as newer`,
    [runId, e.conversationId, e.id, e.targetId],
  );
  return rows[0]?.newer === true;
}

/**
 * Task R1b: whether person card `e`, which X SETTLED (`done`: a route's `done` / `circles`, provisionally, at the turns' fuse — never an
 * ending), is still answerable by P — besides being inside its lifetime (the caller's check): it is S's newest errand (a newer card in S is
 * the one P's composer answers) and no other live card of A's to P stands (one live person card per owner and person, migration 086). One
 * statement, under the errand's row.
 */
async function answerableAfterDone(q: Queryable, e: Pick<ErrandRow, "id" | "ownerId" | "targetId" | "conversationId">): Promise<boolean> {
  const { rows } = await q.query<{ ok: boolean }>(
    `select not exists (select 1 from errands o join errands e on e.id = $1
                         where o.id <> e.id
                           and ((o.conversation_id = e.conversation_id and (o.created_at, o.id) > (e.created_at, e.id))
                                or (o.owner_id = e.owner_id and o.target_id = e.target_id and ${personSql("o")} and o.state in ('drafting', 'holding', 'open')))) as ok`,
    [e.id],
  );
  return rows[0]?.ok === true;
}

/** Whether an OPEN card is still inside its lifetime (`opened_at` + `ERRANDS.lifetimeHours`) on `now` (ms). */
const insideLifetime = (e: Pick<ErrandRow, "openedAt">, lifetimeHours: number, now: number): boolean => e.openedAt !== null && !pastLifetime(e, lifetimeHours, now);

/**
 * Task R3 A3: A's posted person cards to P that are `open` or `done` and inside their lifetime on `now` — the cards P could still be
 * answering — oldest first, each row LOCKED (in that order; `known`, a row the caller holds already, is not read again). The caller holds
 * the (A, P) pair lock, which every writer of a reply target of A's to P takes first (a post, P's reply), so two callers never lock them in
 * another order.
 */
async function liveTargets(t: Tx, o: { ownerId: string; targetId: string; lifetimeHours: number; now: number; known?: ErrandRow }): Promise<ErrandRow[]> {
  const { rows } = await t.query<{ id: string }>(
    `select o.id from errands o where o.owner_id = $1 and o.target_id = $2 and ${personSql("o")} and o.state in ('open', 'done') and o.opened_at is not null
      order by o.created_at, o.id`,
    [o.ownerId, o.targetId],
  );
  const out: ErrandRow[] = [];
  for (const r of rows) {
    const e = o.known !== undefined && r.id === o.known.id ? o.known : await lockErrand(t, r.id);
    if (e !== null && (e.state === "open" || e.state === "done") && insideLifetime(e, o.lifetimeHours, o.now)) out.push(e);
  }
  return out;
}

/**
 * Task R3 A3: THE reply target of A's to P now — of `liveTargets`, the NEWEST that is answerable (`open`, or settled and
 * `answerableAfterDone`), or null when none is. The invariant: at most one card per (owner, friend) is answerable; should two ever stand,
 * the newest wins.
 */
async function replyTarget(t: Tx, live: readonly ErrandRow[]): Promise<ErrandRow | null> {
  for (let i = live.length - 1; i >= 0; i--) {
    const e = live[i]!;
    if (e.state === "open" || (e.state === "done" && (await answerableAfterDone(t, e)))) return e;
  }
  return null;
}

/**
 * Task R3 A3, after a refused reply rolled back (`personSend`'s `superseded`): the settled cards of A's to P older than the reply target
 * closed in a transaction of their own, under the post's locks of the card P answered (pairs → S → X's row) and then the cards'. After
 * commit their cards are republished and their halted runs handed to `AfterCommit`. Returns how many were closed.
 */
export async function closeBesideTarget(deps: PostDeps, errandId: string): Promise<number> {
  const head = await readErrand(deps.db, errandId);
  if (!head || !isPerson(head)) return 0;
  const E = deps.config.errands;
  const closed = await deps.db.tx(async (t) => {
    await lockForPost(t, head);
    const at = (deps.now ?? Date.now)();
    const target = await replyTarget(t, await liveTargets(t, { ownerId: head.ownerId, targetId: head.targetId, lifetimeHours: E.lifetimeHours, now: at }));
    if (target === null) return [];
    return closeSettledBeside(t, { ownerId: head.ownerId, targetId: head.targetId, keepId: target.id, lifetimeHours: E.lifetimeHours, now: at });
  });
  await afterSuperseded(deps, closed);
  return closed.length;
}

/** Task R3 A: after the commit that closed `closed` (`closeSettledBeside`), each card republished and its halted runs handed to `AfterCommit`. */
export async function afterSuperseded(deps: Pick<PostDeps, "db" | "realtime" | "config" | "conversations" | "log" | "afterCommit">, closed: readonly Superseded[]): Promise<void> {
  for (const c of closed) {
    await republishCards(deps, c.id);
    deps.afterCommit?.(c.id, { ended: c.ended });
  }
}

/** A card closed because a newer question to the same friend took its place: its id and the runs its closing halted. */
export interface Superseded {
  id: string;
  ended: EndedRuns;
}

/**
 * Task R3 A (one reply target per friend at any moment): every SETTLED (`done`) person card of A's to P inside its lifetime made before
 * `keepId` is closed (store.ts `closeSuperseded`: no line, no report) — in the transaction that posts a newer card's opening (opening.ts
 * `postToPerson`, rule 2) and where P's reply is admitted (`personSend`, rule 3). A card still `open` is never closed here (while one is
 * open no newer card is made: the ask is its supplement, or `busy`). The caller holds the (A, P) pair lock; it republishes the cards and
 * hands the halted runs to `AfterCommit` after commit.
 */
export async function closeSettledBeside(t: Tx, o: { ownerId: string; targetId: string; keepId: string; lifetimeHours: number; now: number; known?: ErrandRow[] }): Promise<Superseded[]> {
  const out: Superseded[] = [];
  const held = new Map((o.known ?? []).map((e) => [e.id, e]));
  const { rows } = await t.query<{ id: string }>(
    `select o.id from errands o join errands k on k.id = $3
      where o.owner_id = $1 and o.target_id = $2 and ${personSql("o")} and o.state = 'done' and o.id <> k.id and o.opened_at is not null
        and (o.created_at, o.id) < (k.created_at, k.id)
      order by o.created_at, o.id`,
    [o.ownerId, o.targetId, o.keepId],
  );
  for (const r of rows) {
    const e = held.get(r.id) ?? (await lockErrand(t, r.id));
    if (e === null || e.state !== "done" || !insideLifetime(e, o.lifetimeHours, o.now)) continue;
    const ended = await closeSuperseded(t, e.id);
    if (ended !== null) out.push({ id: e.id, ended });
  }
  return out;
}

/**
 * Task R2 B: whether person card `e` (read under its row's lock) is still open to P — `open`, or settled (`done`) and still answerable — and
 * inside its lifetime on `now`: what A's 结束 and A's words in S admit, as P's reply does.
 */
export async function openToPerson(q: Queryable, e: ErrandRow, lifetimeHours: number, now: number): Promise<boolean> {
  if (!isPerson(e) || !insideLifetime(e, lifetimeHours, now)) return false;
  if (e.state === "open") return true;
  return e.state === "done" && (await answerableAfterDone(q, e));
}

/**
 * P3 fix round 1, E (review 7): the switches a person thread's admission reads UNDER its locks — errands, Agent social, and `crossOwner` (a
 * person errand is always across owners: `target_owner_id` = P ≠ A). Off: P's tagged send is `errand_closed`, A's message goes by today's
 * rule, 不回答 is `closed`.
 */
const switchesOn = (c: Pick<Config, "errands" | "social">): boolean => c.errands.enabled && c.social.enabled && c.errands.crossOwner;

/**
 * What a send of a person thread did, for the route: the errand, whether it was P's reply, the step it queued; for A's interjection the
 * runs it ended (this card's step only: `cancelled` to announce, `stopped` to abandon); and whether the card's turns changed (`changed`:
 * its version was raised and its push marked in the send's transaction — the route has it delivered after commit).
 */
export interface ThreadSent {
  errandId: string;
  reply: boolean;
  queued: QueuedTurn | null;
  cancelled: Announced[];
  stopped: string[];
  changed: boolean;
  /** Task R3 A3: the settled cards of A's to P closed at this reply because a newer card is the reply target (the route republishes them). */
  superseded: Superseded[];
}

/**
 * The person thread's part of one send (messages/send.ts `SendGate`; the route makes it before `sendMessage`):
 *  - `admit`, under the send's locks, after its duplicate check: the errand's id to tag the message with — then the message is stored
 *    WITHOUT the write rule (no contact row, no visitor policy, no others-budget: R2-1, R2-2) —, or null for today's rule; or it throws
 *    `errand_closed`, nothing stored.
 *  - `after`, once the message is stored: the tag and what the message owes (`ThreadSent`), or null for an untagged one.
 *  - `lost`, after a refused send rolled back: the errand found with P's way lost, for the route to end (`endPersonUnreachable`).
 */
export interface PersonSend {
  admit(t: Tx, lock: WriteLock): Promise<string | null>;
  after(t: Tx, message: StoredMessage): Promise<ThreadSent | null>;
  lost(): string | null;
  /**
   * Task R3 A3: after a refused reply rolled back, the card P answered when the reply target is another of A's cards in another S — the
   * settled cards older than that target are then closed by the route in a transaction of their own (`closeBesideTarget`).
   */
  superseded(): string | null;
}

export interface PersonSendDeps {
  config: Pick<Config, "errands" | "social">;
  built?: Built;
  /** The service's clock (ms) for the card's lifetime. Default `Date.now`. */
  now?: () => number;
}

/**
 * The person thread's part of a send by `senderId` in `conversationId` (N5, N6), made in the send's transaction BEFORE `sendMessage`
 * takes S's row. Null — nothing of it, no statement — when the send carries no `errandReplyOf` and the rules are off (`personThreadOn`).
 *
 * With `errandReplyOf` (P's reply, R2-1): the errand read once unlocked; when it is a person errand whose target is the sender and whose S
 * is this conversation, the pair locks (A, P) and (X, P) are taken now — the post's lock order: pairs → S (`lockForWrite`) → X's row →
 * the errand. Under them (`admit`): the errand open, inside its lifetime, `personReach` ok → the message is stored tagged; anything else
 * (closed, expired, another person's, another conversation's, an Agent errand's, no errand, the rules off) → `errand_closed`. P's way
 * lost is remembered for the route, which ends the card after the rollback (`lost`).
 * Task R3 A3: the card admitted is A's ONE reply target to P (`lockReply`): the newest answerable card; a settled card older than it that
 * P answered is closed and the reply goes to the target in the same S (or, the target in another S, refused and closed after the rollback:
 * `superseded`).
 *
 * Without it (the rules on): A's own message in S (`admit` finds the sender an observer of a social conversation, and A's OPEN person
 * card there, inside its lifetime, `personReach` ok) is stored tagged and the write rule is not asked; anyone else's, or A's with no such
 * card, goes by today's rule (no statement for anyone but an observer of a social conversation). A's pairs are not taken: P's way is read
 * under S's row, X's and the errand's, and an ending from outside that is under way waits for the errand's row and then ends the card.
 *
 * `after`:
 *  - P's reply: thread bookkeeping as an Agent thread's incoming turn has (`countMessage`: the target's count and fuse, `thread_seq`, the
 *    turn passed to X; task R1: whether or not the card is `consulting`, and on a settled card still answerable after reopening it), X owes a `step` (initiator side, beside what it
 *    owes) and it is taken (`takeOwed`: lane `own`, owner and payer A, covering S's last seq). When X already has a run in S, a queued step
 *    of this errand covers the later reply instead (its `covers_seq` moved; a running one is P4's staleness). Never the visitor path: the
 *    route runs no trigger for it.
 *  - A's message: an owner's interjection (N6) — counted on X's side and the turn passed to P (`next_side` target, so X's interrupted step
 *    is not owed again at its end), X's owed step removed; the trigger's interjection (agents/runs.ts) cancels X's queued step and
 *    interrupts a running one. X does not answer it.
 */
export async function personSend(t: Tx, deps: PersonSendDeps, o: { conversationId: string; senderId: string; errandReplyOf?: string }): Promise<PersonSend | null> {
  const on = personThreadOn(deps.config, deps.built);
  if (o.errandReplyOf === undefined && !on) return null;
  const E = deps.config.errands;
  const now = deps.now ?? Date.now;
  let admitted: ErrandRow | null = null;
  let lostId: string | null = null;
  let candidate: ErrandRow | null = null;
  const reply = o.errandReplyOf !== undefined;
  if (reply && on) {
    const head = await readErrand(t, o.errandReplyOf!);
    if (head !== null && isPerson(head) && head.targetId === o.senderId && head.conversationId === o.conversationId) {
      candidate = head;
      await lockPairs(t, [
        [head.ownerId, head.targetId],
        [head.initiatorId, head.targetId],
      ]);
    }
  }
  /**
   * The errand under its locks (X's row, then the errand's): open in this S, inside its lifetime; else null. With `settled` (P's reply,
   * task R1b) also a card X settled (`done`) that is still ANSWERABLE (`answerableAfterDone`).
   */
  const lockOpen = async (t: Tx, id: string, initiatorId: string, lock: WriteLock, settled = false): Promise<ErrandRow | null> => {
    await lockAgents(t, [initiatorId]);
    const e = await lockErrand(t, id);
    if (!e || !isPerson(e) || e.conversationId !== lock.conversation.id || !insideLifetime(e, E.lifetimeHours, now())) return null;
    if (e.state === "open") return e;
    return settled && e.state === "done" && (await answerableAfterDone(t, e)) ? e : null;
  };
  let superseded: Superseded[] = [];
  let supersededHead: string | null = null;
  /**
   * Task R3 A3 — P's reply, under its locks (X's row, then the card's): the card it is admitted to is A's ONE reply target to P
   * (`replyTarget`: the newest answerable card; should two stand, the newest wins). The card P answered (the head) still open to P → it,
   * as before. The target another card in THIS S (the head an older card, settled, still read answerable on A's side) → the reply goes to
   * the target and every settled card older than it is closed here (`closeSettledBeside`, counted by the route) — never an error to P.
   * The target in another S (another of A's Agents) → refused (the card P answered is no longer a question: 「这个问题已经结束」) and the
   * older settled cards are closed after the rollback (`superseded`). No target → refused, as before.
   */
  const lockReply = async (t: Tx, head0: ErrandRow, lock: WriteLock): Promise<ErrandRow | null> => {
    await lockAgents(t, [head0.initiatorId]);
    const head = await lockErrand(t, head0.id);
    if (!head || !isPerson(head) || head.conversationId !== lock.conversation.id) return null;
    const at = now();
    const live = await liveTargets(t, { ownerId: head.ownerId, targetId: head.targetId, lifetimeHours: E.lifetimeHours, now: at, known: head });
    // (A card really closed — ended, past its lifetime — is refused as before: only a card still standing as a question is redirected.)
    if (!live.includes(head)) return null;
    const target = await replyTarget(t, live);
    if (target === null) return null;
    if (target.conversationId !== lock.conversation.id) {
      // (`live` is oldest first: the cards before the target are older than it.)
      if (live.slice(0, live.indexOf(target)).some((o) => o.state === "done")) supersededHead = head.id;
      return null;
    }
    superseded = await closeSettledBeside(t, { ownerId: head.ownerId, targetId: head.targetId, keepId: target.id, lifetimeHours: E.lifetimeHours, now: at, known: live });
    return target;
  };
  return {
    async admit(t, lock) {
      if (reply) {
        if (candidate === null) throw errandClosed();
        const e = await lockReply(t, candidate, lock);
        // (E: the switches read under the locks, after the errand's row — a switch turned off since the send began refuses it.)
        if (e === null || e.targetId !== o.senderId || !switchesOn(deps.config)) throw errandClosed();
        if ((await personReach(t, { ownerId: e.ownerId, agentId: e.initiatorId, personId: e.targetId })) !== "ok") {
          lostId = e.id;
          throw errandClosed();
        }
        admitted = e;
        return e.id;
      }
      if (lock.conversation.type !== "agent_social" || lock.membership.role !== "observer") return null;
      const found = await t.query<{ id: string; initiator_id: string }>(
        `select e.id, e.initiator_id from errands e
          where e.conversation_id = $1 and e.owner_id = $2 and ${personSql("e")} and e.state in ('open', 'done')
          order by e.created_at desc, e.id desc limit 1`,
        [lock.conversation.id, o.senderId],
      );
      const row = found.rows[0];
      if (row === undefined) return null;
      // (Task R2 B: A may write in S whenever the card is open to P — a card X settled that P can still answer too.)
      const e = await lockOpen(t, row.id, row.initiator_id, lock, true);
      if (e === null || e.ownerId !== o.senderId || !switchesOn(deps.config)) return null;
      if ((await personReach(t, { ownerId: e.ownerId, agentId: e.initiatorId, personId: e.targetId })) !== "ok") return null;
      admitted = e;
      return e.id;
    },
    async after(t, message) {
      const e: ErrandRow | null = admitted;
      if (e === null) return null;
      const built = deps.built ?? BUILT;
      await tagMessage(t, message.id, e.id);
      // (Task R2 B: A's word on a card X settled is of the thread — tagged, what X's next run reads — and changes nothing of the card: no
      // step of X's is pending to end, no turn to pass; it stays settled, still answerable by P.)
      if (!reply && e.state === "done") return { errandId: e.id, reply: false, queued: null, cancelled: [], stopped: [], changed: false, superseded: [] };
      if (!reply) {
        // A's interjection (N6; P3 fix round 1, B): it ends THIS card's step and nothing else — X's queued step of this errand cancelled
        // (`owner_spoke`, not requeued), a running one interrupted; never an ordinary reply of X's in S, another errand's run or final, or
        // the calls waiting in S (the route runs no trigger for it). The errand's row is held (`admit`): the errand → its runs, the order.
        await countMessage(t, e.id, "initiator", "target");
        await t.query("delete from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'step'", [e.id]);
        const ids = await lockActiveRuns(t, "r.errand_id = $1 and r.agent_id = $2 and r.conversation_id = $3 and r.errand_step = 'step'", [e.id, e.initiatorId, message.conversationId]);
        const cancelled = await t.query<RunRow & { owner_id: string }>(
          `update agent_runs r set status = 'cancelled', error = 'owner_spoke', finished_at = now()
            where r.id = any($1::uuid[]) and r.status = 'queued' returning ${RUN_COLUMNS}, r.owner_id`,
          [ids],
        );
        const running = await t.query<{ id: string }>(
          "update agent_runs r set interrupted = coalesce(r.interrupted, 'owner_spoke') where r.id = any($1::uuid[]) and r.status = 'running' returning r.id",
          [ids],
        );
        // (H: the card's turns and `next_side` changed — its version raised and its push marked, delivered after commit.)
        await bumpCard(t, e.id, built);
        return {
          errandId: e.id,
          reply: false,
          queued: null,
          cancelled: cancelled.rows.map((r) => ({ ownerId: r.owner_id, conversationId: message.conversationId, run: toWireRun(r) })),
          stopped: running.rows.map((r) => r.id),
          changed: true,
          superseded: [],
        };
      }
      // Task R1a: a card that is consulting A holds nothing — P's reply gets X's step exactly as on a card that is not consulting (the mark
      // stays for A's side until A's supplement clears it; the interim X owes A stands beside the step).
      // Task R1b: a card X settled, still answerable (`lockOpen`): P's reply opens it again for X's step — `reopenSettled` (its `end_seq`
      // kept: the mark that A's side still reads it 已办完, and where a later report of it starts).
      if (e.state === "done") await reopenSettled(t, e.id);
      await countMessage(t, e.id, "target", "initiator");
      const clamp = queueClamp(E.turnsPerSide, built, E.lifetimeHours);
      // C (review 3): replies of P's before X starts are ONE step — a queued step of this errand covers the later reply, and nothing more
      // is owed. Only when none is queued is the step owed and taken (`takeOwed`; X busy in S: left owed for that run's end).
      const moved = await t.query(
        `update agent_runs set covers_seq = greatest(covers_seq, $3)
          where errand_id = $1 and agent_id = $2 and conversation_id = $4 and errand_step = 'step' and status = 'queued'`,
        [e.id, e.initiatorId, message.seq, message.conversationId],
      );
      let queued: QueuedTurn | null = null;
      if ((moved.rowCount ?? 0) === 0) {
        await owe(t, e.id, "initiator", "step", { keep: true, ...clamp });
        queued = await takeOwed(t, { agentId: e.initiatorId, conversationId: message.conversationId }, clamp);
      }
      await bumpCard(t, e.id, built);
      return { errandId: e.id, reply: true, queued, cancelled: [], stopped: [], changed: true, superseded };
    },
    lost: () => lostId,
    superseded: () => supersededHead,
  };
}

/**
 * A card found at a reply with P's way lost (`personSend`'s `lost`), ended in its own transaction once the refused send rolled back, as
 * the endings from outside end it (person-reach.ts `endUnreachable`): the post's locks (pairs → S → X's row) → the errand → still live and
 * `personReach` still not ok → `unavailable`, cause `unreachable`, side `target` (A reads 「联系不上 {P}」); nothing owed. After commit A's
 * card drawn again and the ending to `AfterCommit`.
 */
export async function endPersonUnreachable(deps: PostDeps, errandId: string): Promise<boolean> {
  const head = await readErrand(deps.db, errandId);
  if (!head || !isPerson(head)) return false;
  let ended: EndedRuns | null = null;
  await deps.db.tx(async (t) => {
    ended = null;
    await lockForPost(t, head);
    const e = await lockErrand(t, errandId);
    if (!e || !(e.state === "drafting" || e.state === "holding" || e.state === "open")) return;
    if ((await personReach(t, { ownerId: e.ownerId, agentId: e.initiatorId, personId: e.targetId })) === "ok") return;
    ended = await endErrand(t, errandId, "unavailable", { cause: "unreachable", side: "target" });
  });
  if (ended === null) return false;
  await republishCards(deps, errandId);
  deps.afterCommit?.(errandId, { ended });
  return true;
}

/**
 * 不回答 (R2-9; N10): P's one tap on the card — and P's 结束 on a person card (opening.ts `endThread`), the same function. By P only (the
 * errand's target, a person errand), while it is `open` and inside its lifetime, under the post's locks (pairs → S → X's row → the
 * errand): ended `declined`, cause `declined`, side `target`, by P — its owed rows and its runs ended with it (`endErrand`: a queued step
 * cancelled, a running one interrupted); A reads `declined_by_person` 「{P} 没有回答。」. A final is owed only when P had replied (a tagged
 * message of P's in S: something to summarise) — then X's, queued under S's row (`takeFinals`); never anything for P, and nothing is told
 * to P. Anyone else, another state, past the lifetime → `closed`, nothing changed.
 */
export async function declineErrand(deps: PostDeps, errandId: string, byId: string): Promise<"declined" | "closed"> {
  // P3 fix round 1, E (review 7): nothing of a person card is answered until errands to a person are built — not even a surviving one; no
  // statement. The switches are read again under the locks below.
  if (!toPersonBuilt(deps.built)) return "closed";
  const head = await readErrand(deps.db, errandId);
  if (!head || !isPerson(head) || head.targetId !== byId || head.conversationId === null) return "closed";
  const s = head.conversationId;
  const E = deps.config.errands;
  let ended: EndedRuns | null = null;
  let queued: QueuedTurn | null = null;
  const outcome = await deps.db.tx(async (t): Promise<"declined" | "closed"> => {
    ended = null;
    queued = null;
    await lockForPost(t, head);
    const e = await lockErrand(t, errandId);
    if (!e || e.state !== "open" || e.conversationId !== s || e.targetId !== byId || !insideLifetime(e, E.lifetimeHours, (deps.now ?? Date.now)())) return "closed";
    if (!switchesOn(deps.config)) return "closed";
    const built = deps.built ?? BUILT;
    // Task R1b: a card A was told was done and P answered again goes back to done (A told nothing new: no line; what P said since reaches
    // A as a report, store.ts `settleErrand` → `closeOpenedErrand`) — never 「{P} 没有回答」 after 已办完.
    if (e.endSeq !== null) {
      if (!(await settleErrand(t, errandId, E.lifetimeHours, { built }))) return "closed";
      queued = await takeFinals(t, errandId, queueClamp(E.turnsPerSide, built, E.lifetimeHours));
      return "declined";
    }
    const replied = await t.query("select 1 from messages where conversation_id = $1 and errand_reply_of = $2 and sender_id = $3 limit 1", [s, errandId, byId]);
    const owesFinal = (replied.rowCount ?? 0) > 0;
    ended = await endErrand(t, errandId, "declined", { by: byId, cause: "declined", side: "target", ...(owesFinal ? { built } : {}) });
    if (owesFinal) queued = await takeFinals(t, errandId, queueClamp(E.turnsPerSide, built, E.lifetimeHours));
    return "declined";
  });
  if (outcome === "declined") {
    await republishCards(deps, errandId);
    deps.afterCommit?.(errandId, { ended, queued });
  }
  return outcome;
}
