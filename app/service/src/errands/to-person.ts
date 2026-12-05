import type { Tx } from "../db.ts";
import type { AskDeps } from "./ask.ts";
import { type AskRecord, storeRecord } from "./askback.ts";
import type { Decision } from "./resolve.ts";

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
   * re-read too). When it is not `{ outcome: "person", id: personId }` nothing is written and it is answered as `redecided`.
   */
  redecide: (t: Tx) => Promise<Decision>;
  /** What the instruction stores beside its row (askback.ts), written with it (`storePersonInstruction`). */
  record: AskRecord;
}

/**
 * What `askPerson` answers. `started`: the person errand was written and its instruction stored `started` (`storePersonInstruction`, in
 * the same transaction); `extended`: A's open card to P was supplemented (R2-6), its instruction stored `extended`; `unreachable`: P cannot
 * be reached now (no longer a friend, a block either way, X barred — R2-8), nothing written, the tool stores it; `unavailable`: not now
 * (not stored, 重试 tries again). `redecided`: as `askAgent`'s — the decision made again no longer selects P; nothing was written.
 */
export interface PersonOutcome {
  state: "started" | "extended" | "unreachable" | "unavailable";
  redecided?: Decision;
}

export type AskPerson = (deps: AskDeps, ask: PersonAsk) => Promise<PersonOutcome>;

/** P2 replaces this. Until then an errand to a person is not built: it throws (never reached while `BUILT.toPerson` is false). */
export const askPersonNotBuilt: AskPerson = () => Promise.reject(new Error("errands: an errand to a person is not built (P2)"));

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
