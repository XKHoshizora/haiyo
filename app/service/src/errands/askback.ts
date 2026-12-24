import { createHash } from "node:crypto";
import type { Queryable, Tx } from "../db.ts";
import type { Kind, RowKeys } from "./resolve.ts";

/**
 * Errands (托办), lane A: what an instruction's decision stores besides its `errand_instructions` row (resolver v4, A9 with R-f, R-i): the
 * reason, the strength, a hash of `said`, how many turns it joined, the stored set S — each Agent with the keys it had when the ask-back was
 * shown —, the other Agents the shown keys denoted then (`mapped`: S and they are the key-to-id mapping R-f keeps; a clarification resolves
 * the earlier keys by it, never by current names), and each judged key with `who` as the judge was shown it, its verdict, its score and ids.
 *
 * WHERE: the row `errand-ask:<instruction id>` of `errand_marks` (079's free key table), its JSON in `record` — a locked column (migration
 * 179; before it the record stood in the key, in chunks), for it holds the names the owner typed. Written in the transaction that inserts
 * the instruction, only by the copy whose insert won.
 */

export interface AskedAgent {
  id: string;
  keys: RowKeys;
}

export interface KeyVerdict {
  kind: Kind;
  key: string;
  /** The typed text the judge was shown for this key (A6, A8). */
  who: string;
  verdict: "pass" | "fail" | null;
  /** P(ask_contact) as the judge answered it (A9's score), when it answered. */
  score: number | null;
  ids: string[];
}

/** Why the instruction ended as it did: a veto, a first contact, the cap, several Agents, one outside S, a failed handle, not eligible, a judge's no. */
export type RecordReason =
  | "veto"
  | "first_contact"
  | "cap"
  | "many"
  | "outside"
  | "handle_failed"
  | "not_eligible"
  | "not_asked"
  | "none"
  | "self"
  // Fix round 4: a clarification naming a candidate no longer readable (B-iii); an ask-back whose record could not be read (B-ii).
  | "gone"
  | "unreadable"
  // User test 2026-12-04 (errands/person.ts): no Agent read, the owner's friend (a person) named. Stored as a `not_named` row (079's outcome
  // check is frozen) whose record has this reason and, as S, the friend's Agents the asking Agent could be sent to: the tool answers
  // `person` in older builds. Current readers can recognize that decision and reconsider the instruction.
  | "person"
  // An errand to a person, P1: several recipients named, a person among them (resolve.ts `several`); and a person
  // who cannot be reached now (to-person.ts `unreachable`) — stored as a `not_named` row (079's outcome check is frozen; P2's migration may
  // add the outcome) whose record has this reason, S the person, `matched_id` the person: the tool answers `unreachable`.
  | "several"
  | "unreachable"
  | null;

export interface AskRecord {
  v: 2;
  reason: RecordReason;
  strong: boolean | null;
  /** With the service's key (words/lock.ts `keyed`); plain in a record from before migration 179. */
  saidSha256: string;
  /** How many of A's turns the instruction joins (1, or 2–3 after clarifications). */
  turns: number;
  /** S, whole, in the order shown (first occurrence). */
  asked: AskedAgent[];
  /** A retry can show different names. Only the run whose question reached the owner defines the reply's choices. */
  reshown?: Record<string, AskedAgent[]>;
  /** The other Agents the judged keys denoted when this was decided, with their keys then (R-f's mapping, with S). */
  mapped: AskedAgent[];
  keys: KeyVerdict[];
  /**
   * The instruction joins an earlier turn that was meant for only some of `asked` (one named by the handle, then the name several share):
   * no button may hand that turn's words to another of them (ask.ts `buttonsFor`). Absent otherwise.
   */
  apart?: true;
  /**
   * F1: an unnamed turn answering a report of an ended thread (ask.ts `Ask.answering`) — the id of that report's message in the asking
   * owner's own conversation: what the new errand's opening is given as what its owner answers (loaders.ts `loadOpening`). Absent otherwise.
   */
  answers?: string;
}

export const saidSha256 = (said: string): string => createHash("sha256").update(said, "utf8").digest("hex");

const PREFIX = "errand-ask:";
const recordKey = (instructionId: string): string => PREFIX + instructionId;

const isRowKeys = (k: unknown): boolean => {
  const r = k as Record<string, unknown> | null;
  return (
    typeof r === "object" && r !== null && (r.name === null || typeof r.name === "string") && typeof r.handle === "string" &&
    (r.ownerName === null || typeof r.ownerName === "string") && typeof r.ownerHandle === "string" &&
    (r.remark === undefined || r.remark === null || typeof r.remark === "string")
  );
};
const isAgents = (xs: unknown): xs is AskedAgent[] => Array.isArray(xs) && xs.every((a) => typeof a?.id === "string" && isRowKeys(a.keys));

/**
 * A decoded record of ANY version this branch ever stored, as version 2 (fix round 4, B-ii), or null when it is not one of them or not well
 * formed — never a guess:
 *  - v2 (6acd2491 on): as is;
 *  - v1 (123d53e1, the first stored record): no `mapped` — its mapping was S alone
 *    (the v1 record's text: "the stored set S — each Agent with the keys it had when the ask-back was shown"), so `mapped: []`; its keys
 *    had no `who` and no `score`: `""` and null (neither is read to decide anything).
 * S's keys are folded strings as they were stored; a clarification reads the earlier turns by them alone (R-f).
 */
function upgraded(got: unknown): AskRecord | null {
  const r = got as Record<string, unknown> | null;
  if (typeof r !== "object" || r === null || !isAgents(r.asked) || !Array.isArray(r.keys) || typeof r.turns !== "number") return null;
  if (r.v === 2) {
    if (r.reshown !== undefined && (!r.reshown || typeof r.reshown !== "object" || !Object.values(r.reshown).every(isAgents))) return null;
    return isAgents(r.mapped) ? (r as unknown as AskRecord) : null;
  }
  if (r.v === 1) {
    const keys = (r.keys as Array<Record<string, unknown>>).map((k) => ({ kind: k.kind, key: k.key, who: "", verdict: k.verdict, score: null, ids: k.ids }));
    return { v: 2, reason: r.reason as RecordReason, strong: r.strong as boolean | null, saidSha256: r.saidSha256 as string, turns: r.turns, asked: r.asked, mapped: [], keys: keys as KeyVerdict[] };
  }
  return null;
}

/** The record as it is stored, or null: none, words that did not open, or not readable (no version this branch stored, B-ii). */
export function recordOf(stored: string | null | undefined): AskRecord | null {
  if (!stored) return null;
  try {
    return upgraded(JSON.parse(stored));
  } catch {
    return null;
  }
}

/** Stores `record` for instruction `instructionId`, in the caller's transaction. */
export async function storeRecord(q: Queryable, instructionId: string, record: AskRecord): Promise<void> {
  await q.query("insert into errand_marks (key, record) values ($1, $2) on conflict (key) do nothing", [recordKey(instructionId), JSON.stringify(record)]);
}

/** What a retry's question showed, added to the record. */
export async function storeRetryChoices(t: Tx, instructionId: string, runId: string, asked: AskedAgent[]): Promise<void> {
  await t.query("select id from errand_instructions where id = $1 for update", [instructionId]);
  const record = await readRecord(t, instructionId);
  if (!record) return;
  await t.query("update errand_marks set record = $2 where key = $1", [recordKey(instructionId), JSON.stringify({ ...record, reshown: { ...record.reshown, [runId]: asked } })]);
}

/** The record of instruction `instructionId` goes, in the caller's transaction. */
export async function forgetRecord(t: Tx, instructionId: string): Promise<void> {
  await t.query("delete from errand_marks where key = $1", [recordKey(instructionId)]);
}

/**
 * An erased account (accounts/erase.ts; `ids`: the person and their Agents): the records of what they asked in `conversations` (the names as
 * they typed them), and anyone's record that has one of them among its Agents or people, go. Nobody is ever shown a record: a clarification
 * that finds none asks again (`unreadable`), and an ask that started an errand has the errand.
 */
export async function forgetAsked(t: Tx, conversations: readonly string[], ids: readonly string[]): Promise<void> {
  const { rows } = await t.query<{ key: string; record: string | null; own: boolean }>(
    `select k.key, k.record,
            exists (select 1 from errand_instructions i where i.id::text = substr(k.key, length($1) + 1) and i.own_conversation_id = any($2::uuid[])) as own
       from errand_marks k where starts_with(k.key, $1)`,
    [PREFIX, conversations],
  );
  // (One that does not open may name them: it goes too.)
  const gone = rows.filter((r) => r.own || recordOf(r.record) === null || ids.some((id) => r.record!.includes(id))).map((r) => r.key);
  if (gone.length > 0) await t.query("delete from errand_marks where key = any($1::text[])", [gone]);
}

/** The message at `seq` of `conversationId` is gone (messages/removed.ts): the records of the asks it was part of, which hold the names typed in it. */
export async function forgetAskedFrom(t: Tx, conversationId: string, seq: number): Promise<void> {
  const { rows } = await t.query<{ id: string }>("select id from errand_instructions where own_conversation_id = $1 and $2::bigint = any(call_seqs)", [conversationId, seq]);
  for (const { id } of rows) await forgetRecord(t, id);
}

/** The record of instruction `instructionId`, or null (none, or not readable: a stored set that cannot be read is no stored set). */
export async function readRecord(q: Queryable, instructionId: string): Promise<AskRecord | null> {
  const { rows } = await q.query<{ record: string | null }>("select record from errand_marks where key = $1", [recordKey(instructionId)]);
  return recordOf(rows[0]?.record);
}
