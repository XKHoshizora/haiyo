import { calledLastMinute, lockAccounts } from "../agents/runs.ts";
import { lockAgents } from "../agents/store.ts";
import { lockConversation, lockConversationKeys } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import { lockPairs, orderedPair } from "../social/pair.ts";
import { type AskDeps, lockInstruction, type StoredRow } from "./ask.ts";
import { type AskRecord, storeRecord } from "./askback.ts";
import { BUILT, extensionsBuilt } from "./basis.ts";
import { storeAskNames } from "./deliver.ts";
import { latestReportOf, stageExtension } from "./extension.ts";
import { threadsReached } from "./limits.ts";
import { type Closed, closePerson, personOpen } from "./person-close.ts";
import { personReach } from "./person-reach.ts";
import type { Decision } from "./resolve.ts";
import { addDelivery, lockErrand } from "./store.ts";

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
  /** One life (§4): with `extended` and `held`, what is true of the supplement NOW (`SupplementReason`). */
  reason?: SupplementReason;
  redecided?: Decision;
  /** A winning instruction, rendered by the tool after commit just as a retry renders it. */
  stored?: StoredRow;
  /** `started` / `extended`: the errand. */
  errandId?: string;
  /** `busy`: the Agent of A's whose errand to P is live. */
  busyAgentId?: string;
}

export type AskPerson = (deps: AskDeps, ask: PersonAsk) => Promise<PersonOutcome>;

/**
 * One life (docs/design/2026-12-08-person-card-one-life.md §4): what the ask answers beside `extended` / `held` for a person, read from the
 * state as it is when answered (a replay too). `extended`: this turn's supplement `staged` (not yet posted: being prepared, or held on the
 * card), `posted`, or `unsent` (withdrawn, or removed by a close). `held` (this turn's words NOT added): the words before them `preview`
 * (their text on A's card, the hold running — an opening's or a supplement's) or `preparing` (still being written).
 */
export type SupplementReason = "staged" | "posted" | "unsent" | "preview" | "preparing";

/**
 * One life (§4): what became of the supplement instruction `instructionId` (stored `extended`) — read now, one statement: its row (the
 * instruction's errand at its revision, staged with the instruction's own call seqs) posted → `posted`, there unposted → `staged`, gone →
 * `unsent`. (撤回 and a close delete the row and unrevision the instruction; a later supplement at the same revision has other call seqs.)
 */
export async function supplementOf(q: Queryable, instructionId: string): Promise<"staged" | "posted" | "unsent"> {
  const { rows } = await q.query<{ state: string | null }>(
    `select x.state from errand_instructions i
       left join errand_extensions x on x.errand_id = i.errand_id and x.revision = i.revision and x.call_seqs = i.call_seqs
      where i.id = $1`,
    [instructionId],
  );
  const state = rows[0]?.state ?? null;
  return state === null ? "unsent" : state === "posted" ? "posted" : "staged";
}

/** One life (§4): the unposted supplement of open errand `e` (locked by the caller) at R + 1 — `preview` when held on the card, else `preparing`. */
async function heldReason(t: Tx, e: { id: string; revision: number }): Promise<"preview" | "preparing"> {
  const { rows } = await t.query<{ held: boolean }>(
    "select held_text is not null as held from errand_extensions where errand_id = $1 and revision = $2 and state <> 'posted'",
    [e.id, e.revision + 1],
  );
  return rows[0]?.held === true ? "preview" : "preparing";
}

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
 *  - X deleted, paused, disabled by the operator or not A's → throws (as `askAgent`);
 *  - R-k: the decision made again HERE (`ask.redecide`) no longer P → `unreachable`, nothing written (fix round 1, A: P is never
 *    re-selected, and nobody else is selected in P's place);
 *  - `personReach(A, X, P)` not `ok` → `unreachable`, whatever failed (no reason leaves it; the tool stores it);
 *  - A's live person errand to P (at most one, 086): X's `open` one, extensions built → the extension (`extended`: staged at R + 1, bound to
 *    the latest report it delivered to A; one not yet posted → `unavailable`); X's before its post (`drafting`, `holding`) → `unavailable`
 *    (not stored, 重试 extends it once open); another Agent's → `busy` with that Agent; X's `open` one is first asked R-open
 *    (person-close.ts `personOpen`, under the errand's lock; one life §1, review #3): due to close → closed here (`closePerson`, told
 *    after commit through `afterCommit`) and the ask goes on as a new errand below; halted or closed → `unavailable`;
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
  // (Review #3: a card due to close, closed here — what its close ended and queued, told after commit.)
  let closed: Closed | null = null;
  let closedId: string | null = null;
  const out = await deps.db.tx(async (t): Promise<PersonOutcome> => {
    wrote = false;
    closed = null;
    closedId = null;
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

    const stored = await t.query<StoredRow & { errand_id: string | null }>(
      "select id, outcome, errand_id, matched_id from errand_instructions where own_conversation_id = $1 and max_seq = $2",
      [ask.ownConversationId, ask.maxSeq],
    );
    const was = stored.rows[0];
    if (was) {
      // (One life, §4: an `extended` answered again says what became of its supplement — read now, under these locks.)
      if (was.outcome === "extended" || was.outcome === "started") {
        return {
          state: was.outcome,
          stored: was,
          ...(was.outcome === "extended" ? { reason: await supplementOf(t, was.id) } : {}),
          ...(was.errand_id ? { errandId: was.errand_id } : {}),
        };
      }
      return { stored: was, state: was.outcome === "limit" ? "limit" : "unreachable" };
    }
    // (Review #3: X disabled by the operator cannot ask either, as paused or deleted.)
    const x = (
      await t.query<{ owner_id: string; paused: boolean; deleted: boolean; disabled: boolean }>(
        `select p.owner_id, a.paused, a.deleted_at is not null as deleted, a.disabled_at is not null as disabled
           from agents a join principals p on p.id = a.principal_id where a.principal_id = $1`,
        [ask.agentId],
      )
    ).rows[0];
    if (!x || x.deleted || x.paused || x.disabled || x.owner_id !== ask.ownerId) throw new Error("errands: the asking Agent cannot ask now");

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
    // (One life, §4: the opening's text on the card — `holding` — is a preview; one still being written — `drafting` — is preparing.)
    if (live !== undefined && (live.state === "drafting" || live.state === "holding")) return { state: "held", reason: live.state === "holding" ? "preview" : "preparing" };
    if (live !== undefined && (live.state !== "open" || !extensionsBuilt(deps.built))) return { state: "unavailable" };
    const now = new Date();
    // (One life, §5: a card is open or it is closed — a closed card is never reopened by a turn bound to its report: that turn makes a new
    // card, below. R3 A1's reopen is gone.)
    if (live === undefined && (await threadsReached(t, config, ask.ownerId, ask.personId, now))) return { state: "limit" };

    let thread = live === undefined ? null : await lockErrand(t, live.id);
    // One life (§1, review #3): staging a supplement is an act on the card — R-open asked under these locks ([pairs →] S → X → errand).
    // Due to close (its deadline, P's way, X's side, a switch) → closed HERE through the one close, and this turn goes down the new-card
    // path below (086's index admits it once the card is ended); halted or otherwise closed → `unavailable` (its close is the halt's).
    if (thread !== null && thread.state === "open") {
      const open = await personOpen(t, thread, now.getTime(), deps);
      if (open !== "ok") {
        if (!("close" in open)) return { state: "unavailable" };
        closed = await closePerson(t, thread, open.close, { built: deps.built ?? BUILT });
        if (closed === null) return { state: "unavailable" };
        closedId = thread.id;
        thread = null;
      }
    }
    await lockAccounts(t, [ask.ownerId]);
    if (thread !== null) {
      if (thread.state !== "open") return { state: "unavailable" };
      // (Task R2 D: a supplement not yet posted — held for the owner's look — is `held` too. One life, §4: this turn's words are not added;
      // whether the one before is on the card or still being prepared is read here, under the errand's lock.)
      if ((await stageExtension(t, thread, { callSeqs: ask.callSeqs, reportId: await latestReportOf(t, thread.id) })) === "pending") return { state: "held", reason: await heldReason(t, thread) };
      await storePersonInstruction(t, ask, { outcome: "extended", errandId: thread.id, revision: thread.revision + 1 });
      wrote = true;
      return { state: "extended", reason: "staged", errandId: thread.id };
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
  const c = closed as Closed | null;
  if (c !== null && closedId !== null) deps.afterCommit?.(closedId, { ended: c.ended, queued: c.queued });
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
