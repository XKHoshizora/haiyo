import { createHash } from "node:crypto";
import type { Queryable } from "../db.ts";
import type { Kind, RowKeys } from "./resolve.ts";

/**
 * Errands (托办), lane A: what an instruction's decision stores besides its `errand_instructions` row (resolver v4, A9 with R-f, R-i): the
 * reason, the strength, a hash of `said`, how many turns it joined, the stored set S — each Agent with the keys it had when the ask-back was
 * shown (R-f: a clarification resolves the earlier keys by them, never by current names) — and each judged key's verdict and ids.
 *
 * WHERE: A9 wants these as columns of `errand_instructions` (`strong`, `asked_ids uuid[]`, `said_sha256`, `keys jsonb`, `reason`, and the
 * turn count); migration 079 is Step 0's and frozen, so until those columns exist the record is kept in `errand_marks` (079's free key
 * table): base64url of its JSON, cut into chunks, under keys `errand-ask:<instruction id>:<nnn>:<chunk>`, written in the transaction that
 * inserts the instruction (only by the copy whose insert won). The lane report lists the migration this stands in for. No typed text is
 * stored: `who` is not kept (the judge's input is rebuilt from the messages), only the folded keys of display names and handles.
 */

export interface AskedAgent {
  id: string;
  keys: RowKeys;
}

export interface KeyVerdict {
  kind: Kind;
  key: string;
  verdict: "pass" | "fail" | null;
  ids: string[];
}

/** Why the instruction ended as it did: a veto, a first contact, the cap, several Agents, one outside S, a failed handle, not eligible, a judge's no. */
export type RecordReason = "veto" | "first_contact" | "cap" | "many" | "outside" | "handle_failed" | "not_eligible" | "not_asked" | "none" | "self" | null;

export interface AskRecord {
  v: 1;
  reason: RecordReason;
  strong: boolean | null;
  saidSha256: string;
  /** How many of A's turns the instruction joins (1, or 2–3 after clarifications). */
  turns: number;
  /** S, whole, in the order shown (first occurrence). */
  asked: AskedAgent[];
  keys: KeyVerdict[];
}

export const saidSha256 = (said: string): string => createHash("sha256").update(said, "utf8").digest("hex");

const PREFIX = "errand-ask:";
/** Characters of base64url a mark's key holds (well under a b-tree entry's limit). */
const CHUNK = 1500;

/** Stores `record` for instruction `instructionId`, in the caller's transaction. */
export async function storeRecord(q: Queryable, instructionId: string, record: AskRecord): Promise<void> {
  const encoded = Buffer.from(JSON.stringify(record), "utf8").toString("base64url");
  const keys: string[] = [];
  for (let i = 0, n = 0; i < encoded.length || n === 0; i += CHUNK, n++) keys.push(`${PREFIX}${instructionId}:${String(n).padStart(3, "0")}:${encoded.slice(i, i + CHUNK)}`);
  await q.query("insert into errand_marks (key) select unnest($1::text[]) on conflict (key) do nothing", [keys]);
}

/** The record of instruction `instructionId`, or null (none, or not readable: a stored set that cannot be read is no stored set). */
export async function readRecord(q: Queryable, instructionId: string): Promise<AskRecord | null> {
  const { rows } = await q.query<{ key: string }>("select key from errand_marks where key like $1 order by key", [`${PREFIX}${instructionId}:%`]);
  if (rows.length === 0) return null;
  const head = `${PREFIX}${instructionId}:`;
  try {
    const encoded = rows.map((r) => r.key.slice(head.length + 4)).join("");
    const got = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as AskRecord;
    return got.v === 1 && Array.isArray(got.asked) ? got : null;
  } catch {
    return null;
  }
}
