import { calledLastMinute, lockAccounts } from "../agents/runs.ts";
import { lockAgents } from "../agents/store.ts";
import { lockConversation, lockConversationKeys } from "../conversations/store.ts";
import type { Tx } from "../db.ts";
import { lockPairs, orderedPair } from "../social/pair.ts";
import { type AskDeps, lockInstruction } from "./ask.ts";
import { type AskRecord, storeRecord } from "./askback.ts";
import { BUILT, extensionsBuilt } from "./basis.ts";
import { bumpCard, storeAskNames } from "./deliver.ts";
import { latestReportOf, stageExtension } from "./extension.ts";
import { threadsReached } from "./limits.ts";
import { personReach } from "./person-reach.ts";
import { openToPerson } from "./person-thread.ts";
import type { Decision } from "./resolve.ts";
import { addDelivery, lockErrand, reopenSettled } from "./store.ts";
import type { StoredOutcome } from "./types.ts";

/**
 * Errands (托办): an errand to a PERSON — one of the owner's friends (docs/design/2026-12-04-errand-to-person.md, Revision 2). P1 built the
 * reading (resolve.ts `personRow`, decide's `person`) and the ask tool's call of `askPerson`; P2 builds `askPerson` itself (the person
 * errand's row, R2-3; the reach re-read under the errand's locks, R2-8) and replaces `askPersonNotBuilt` HERE. While `BUILT.toPerson` is
 * false (basis.ts) no person is a candidate and nothing calls it. Nothing here logs a word of anyone's text.
 */

/** One ask of a person, as the tool resolved it: who asks (A, through X), whom (P, a human principal), from which instruction. */
export interface PersonAsk {
  ownerId: string;
  agentId: string;
  /** P's principal id. */
  personId: string;
  ownConversationId: string;
  runId: string;
  /** The instruction's key: the highest of the asking run's call seqs, and all of them (with an ask-back answered, every turn's). */
  maxSeq: number;
  callSeqs: readonly number[];
  /**
   * R-k, as `askAgent`'s (`Ask.redecide`): the decision made again IN askPerson's transaction from the rows as they are then (the friends
   * re-read too). When it is not `{ outcome: "person", id: personId }` nothing is written and it is answered `unreachable` (P2 fix round 1,
   * A: a person once selected is never re-selected).
   */
  redecide: (t: Tx) => Promise<Decision>;
  /** What the instruction stores beside its row (askback.ts), written with it (`storePersonInstruction`). */
  record: AskRecord;
  /**
   * The integrated fix round, B: the person errand an unnamed turn was bound to (extension.ts `continuationOf`) and the report's message it
   * answers. Under the locks only THAT errand, still A's open card to P, is extended; anything else — it closed, or another card to P opened
   * meanwhile — is an ended thread's reply (F1): a NEW errand to P answering the report (`record.answers`), never another card's extension.
   */
  bound?: { errandId: string; messageId: string };
}

/**
 * What `askPerson` answers. `started`: the person errand was written and its instruction stored `started` (`storePersonInstruction`, in
 * the same transaction); `extended`: A's open card to P was supplemented (R2-6), its instruction stored `extended`; `unreachable`: P cannot
 * be reached now (no longer a friend, a block either way, X barred — R2-8), nothing written, the tool stores it; `unavailable`: not now
 * (not stored, 重试 tries again). `redecided`: never answered by `askPerson` (P2 fix round 1, A: the decision made again no longer
 * selecting P is `unreachable`); a caller's own implementation that answers it is read by the tool as `unreachable` too.
 */
export interface PersonOutcome {
  /**
   * P2 adds: `busy` — another of A's Agents (`busyAgentId`) is asking P already (A's one live person errand to P, migration 086's index):
   * nothing written, not stored (重试 asks again); the Agent tells its owner that that Agent is already asking P and the owner can add to it
   * there. `limit` — A's daily numbers reached (`threadsReached`, P the target owner): nothing written, the tool stores it. `too_often` —
   * A's calls a minute on others reached: nothing written, not stored.
   */
  state: "started" | "extended" | "unreachable" | "unavailable" | "busy" | "limit" | "too_often" | "held";
  redecided?: Decision;
  /** `started` / `extended`: the errand. */
  errandId?: string;
  /** `busy`: the Agent of A's whose errand to P is live. */
  busyAgentId?: string;
}

export type AskPerson = (deps: AskDeps, ask: PersonAsk) => Promise<PersonOutcome>;

/** What P1 shipped behind the seam: it throws. `createErrands` passes the real one (`askPerson`); a caller that passes none gets this. */
export const askPersonNotBuilt: AskPerson = () => Promise.reject(new Error("errands: an errand to a person is not built (P2)"));

/**
 * `askPerson` (P2; design Revision 2, R2-3, R2-6, R2-8; build notes N4, N9): A's ask, through X, of person P — built beside `askAgent`
 * (ask.ts) and sharing its pieces (the instruction's lock, the pair locks, `threadsReached`, `stageExtension`, `storeAskNames`, the card).
 * ONE transaction, THE LOCK ORDER:
 *   1. the instruction's lock (`lockInstruction`: only copies of this instruction take it);
 *   2. the pair advisory locks of (A, P) and (X, P) (`lockPairs`, in their own order — what an unfriending, a block or a bar between them
 *      holds while it ends A's person errands, person-reach.ts `endUnreachable`);
 *   3. A's own conversation `for key share` (the inserts' foreign keys, as `askAgent`);
 *   4. S's row `for update`, when P and X have one (`social_pairs`);
 *   5. X's `agents` row `for update` (P has none: a person);
 *   6. an extended errand's row (`lockErrand`), after the Agent's row and before the account;
 *   7. A's account (`lockAccounts`).
 * Then:
 *  - an instruction stored already → its outcome, nothing written;
 *  - X deleted, paused or not A's → throws (as `askAgent`);
 *  - R-k: the decision made again HERE (`ask.redecide`) no longer P → `unreachable`, nothing written (fix round 1, A: P is never
 *    re-selected, and nobody else is selected in P's place);
 *  - `personReach(A, X, P)` not `ok` → `unreachable`, whatever failed (no reason leaves it; the tool stores it);
 *  - A's live person errand to P (at most one, 086): X's `open` one, extensions built → the extension (`extended`: staged at R + 1, bound to
 *    the latest report it delivered to A; one not yet posted → `unavailable`); X's before its post (`drafting`, `holding`) → `unavailable`
 *    (not stored, 重试 extends it once open); another Agent's → `busy` with that Agent;
 *  - a new errand: A's daily numbers (`threadsReached`, P as the target owner) → `limit`, read again under A's account row; A's calls a
 *    minute on others (`calledLastMinute`) → `too_often`;
 *  - the errand `drafting`, `target_kind` person, `target_id = target_owner_id = P`, `strong` (A named the friend), no S, the opening owed,
 *    its four names (`storeAskNames`: P twice), the instruction `started` (`storePersonInstruction`), A's card into the outbox.
 * No `agent_contacts` row is read as a ground or written; nothing of P's side exists until the post. After commit, `started` / `extended`
 * → `deps.started` (the notes pass; the acceptance holds it 10 s, the target owner not A — opening.ts `acceptOpening`). Nothing logged here.
 */
export const askPerson: AskPerson = async (deps, ask) => {
  const { config } = deps;
  let wrote = false as boolean;
  const out = await deps.db.tx(async (t): Promise<PersonOutcome> => {
    wrote = false;
    await lockInstruction(t, ask.ownConversationId, ask.maxSeq);
    await lockPairs(t, [
      [ask.ownerId, ask.personId],
      [ask.agentId, ask.personId],
    ]);
    await lockConversationKeys(t, [ask.ownConversationId]);
    const [lo, hi] = orderedPair(ask.agentId, ask.personId);
    const social = await t.query<{ conversation_id: string }>("select conversation_id from social_pairs where a_id = $1 and b_id = $2", [lo, hi]);
    if (social.rows[0]) await lockConversation(t, social.rows[0].conversation_id);
    await lockAgents(t, [ask.agentId]);

    const stored = await t.query<{ outcome: StoredOutcome; errand_id: string | null }>(
      "select outcome, errand_id from errand_instructions where own_conversation_id = $1 and max_seq = $2",
      [ask.ownConversationId, ask.maxSeq],
    );
    const was = stored.rows[0];
    if (was) {
      if (was.outcome === "started" || was.outcome === "extended") return { state: was.outcome, ...(was.errand_id ? { errandId: was.errand_id } : {}) };
      return { state: was.outcome === "limit" ? "limit" : "unreachable" };
    }
    const x = (
      await t.query<{ owner_id: string; paused: boolean; deleted: boolean }>(
        "select p.owner_id, a.paused, a.deleted_at is not null as deleted from agents a join principals p on p.id = a.principal_id where a.principal_id = $1",
        [ask.agentId],
      )
    ).rows[0];
    if (!x || x.deleted || x.paused || x.owner_id !== ask.ownerId) throw new Error("errands: the asking Agent cannot ask now");

    // P2 fix round 1, A (review 2): a person once selected is never re-selected — the decision made again no longer P (P unfriended
    // meanwhile, a namesake come) ends the ask as a lost way does (`unreachable`), never back through recipient selection.
    const d = await ask.redecide(t);
    if (d.outcome !== "person" || d.id !== ask.personId) return { state: "unreachable" };
    if ((await personReach(t, { ownerId: ask.ownerId, agentId: ask.agentId, personId: ask.personId })) !== "ok") return { state: "unreachable" };

    const live = (
      await t.query<{ id: string; initiator_id: string; state: string }>(
        "select id, initiator_id, state from errands where owner_id = $1 and target_id = $2 and target_kind = 'person' and state in ('drafting', 'holding', 'open')",
        [ask.ownerId, ask.personId],
      )
    ).rows[0];
    if (live !== undefined && live.initiator_id !== ask.agentId) return { state: "busy", busyAgentId: live.initiator_id };
    // B: a bound turn extends only the errand it was bound to. Another live card of X's to P (opened while the turn was judged) is never
    // extended by it, and no second card can be made beside it (086's index): X is asking P already — `busy`, X named, nothing written.
    if (live !== undefined && ask.bound !== undefined && live.id !== ask.bound.errandId) return { state: "busy", busyAgentId: live.initiator_id };
    // Task R2 D: X's card to P not posted yet (`drafting`, `holding`: its words on A's card, going out by themselves) is `held` — never
    // "could not be done" (not stored, as `unavailable` is not).
    if (live !== undefined && (live.state === "drafting" || live.state === "holding")) return { state: "held" };
    if (live !== undefined && (live.state !== "open" || !extensionsBuilt(deps.built))) return { state: "unavailable" };
    const now = new Date();
    // Task R3 A1 (tester's s07): a turn bound to the report of X's card to P that X SETTLED and P can still answer (`openToPerson`: inside
    // its lifetime, A's one reply target to P — the predicate P's reply route uses) is a SUPPLEMENT on that card, never a new card: the card
    // is reopened (`reopenSettled`, as P's reply reopens it) and the supplement staged on it, held for its preview as every supplement to a
    // person. Only a card really closed (ended, past its lifetime, no longer the reply target) leads to a new card, below.
    const settled =
      live === undefined && ask.bound !== undefined && extensionsBuilt(deps.built) ? await lockErrand(t, ask.bound.errandId) : null;
    const reopen =
      settled !== null && settled.state === "done" && settled.ownerId === ask.ownerId && settled.initiatorId === ask.agentId && settled.targetId === ask.personId &&
      (await openToPerson(t, settled, config.errands.lifetimeHours, now.getTime()));
    if (live === undefined && !reopen && (await threadsReached(t, config, ask.ownerId, ask.personId, now))) return { state: "limit" };

    const thread = live === undefined ? (reopen ? settled : null) : await lockErrand(t, live.id);
    await lockAccounts(t, [ask.ownerId]);
    if (thread !== null && reopen) {
      if ((await stageExtension(t, thread, { callSeqs: ask.callSeqs, reportId: await latestReportOf(t, thread.id) })) === "pending") return { state: "held" };
      await reopenSettled(t, thread.id);
      await bumpCard(t, thread.id, deps.built ?? BUILT);
      // (The record says what it answers only for a NEW card's opening: a supplement is of the card itself.)
      const { answers: _answers, ...record } = ask.record;
      await storePersonInstruction(t, { ...ask, record }, { outcome: "extended", errandId: thread.id, revision: thread.revision + 1 });
      wrote = true;
      return { state: "extended", errandId: thread.id };
    }
    if (thread !== null) {
      if (thread.state !== "open") return { state: "unavailable" };
      // (Task R2 D: a supplement not yet posted — held for the owner's look — is `held` too.)
      if ((await stageExtension(t, thread, { callSeqs: ask.callSeqs, reportId: await latestReportOf(t, thread.id) })) === "pending") return { state: "held" };
      await storePersonInstruction(t, ask, { outcome: "extended", errandId: thread.id, revision: thread.revision + 1 });
      wrote = true;
      return { state: "extended", errandId: thread.id };
    }
    if (await threadsReached(t, config, ask.ownerId, ask.personId, now)) return { state: "limit" };
    if ((await calledLastMinute(t, ask.ownerId)) >= config.agentCallerRunsPerMinute) return { state: "too_often" };

    const inserted = await t.query<{ id: string }>(
      `with e as (insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind)
                  values ($1, $2, $3, $3, $4, true, 'drafting', 'person') returning id, revision),
            owed as (insert into errand_owed (errand_id, side, kind, revision) select id, 'initiator', 'opening', revision from e)
       select id from e`,
      [ask.ownerId, ask.agentId, ask.personId, ask.ownConversationId],
    );
    const errandId = inserted.rows[0]!.id;
    await storeAskNames(t, errandId);
    // (B: a bound turn whose errand is no longer open answers its report — the record's `answers`, the opening's `answering`.)
    const record = ask.bound !== undefined ? { ...ask.record, answers: ask.bound.messageId } : ask.record;
    await storePersonInstruction(t, { ...ask, record }, { outcome: "started", errandId, revision: 0 });
    await addDelivery(t, { errandId, ownerId: ask.ownerId, agentId: ask.agentId, kind: "card" });
    wrote = true;
    return { state: "started", errandId };
  });
  if (wrote && out.errandId !== undefined) deps.started?.(out.errandId);
  return out;
};

/**
 * The instruction of a person's ask as `askAgent` stores a selected Agent's, in the caller's transaction (P2's `askPerson`, under the
 * instruction's lock): `outcome` with `errandId` and `revision` (0 for `started`, R + 1 for `extended`), `matched_id` P's principal id
 * (079's foreign key is to `principals`: a human is allowed), and the record. A row stored already for the instruction: nothing written.
 * Returns whether this call wrote it.
 */
export async function storePersonInstruction(
  t: Tx,
  ask: Pick<PersonAsk, "ownConversationId" | "maxSeq" | "callSeqs" | "runId" | "personId" | "record">,
  o: { outcome: "started" | "extended"; errandId: string | null; revision: number | null },
): Promise<boolean> {
  const row = await t.query<{ id: string }>(
    `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id)
     values ($1, $2, $3::bigint[], $4, $5, $6, $7, $8) on conflict (own_conversation_id, max_seq) do nothing returning id`,
    [ask.ownConversationId, ask.maxSeq, ask.callSeqs, ask.runId, o.outcome, o.errandId, o.revision, ask.personId],
  );
  if (row.rows[0] === undefined) return false;
  await storeRecord(t, row.rows[0].id, ask.record);
  return true;
}
