import { createHash } from "node:crypto";
import type { Tx } from "../db.ts";
import { canonical } from "./audit.ts";

/**
 * Operation ids and receipts (docs/design/2026-12-07-admin-foundation.md §2g), table `admin_operations` (migration 092). The admin app
 * makes an operation id when a dialog first submits and keeps it until a receipt is shown; the CLI makes one per run. The id is bound
 * atomically — inside the command's transaction, before its effect — to the operator, the command, the target and the hash of the
 * validated input (reason category and case reference included). A second use of the id:
 * - with the same binding, after the first committed: the stored receipt (the dispatcher rechecks the permission first);
 * - with another binding: refused (`operation_mismatch`);
 * - while the first is still running: it waits on the first's row (the primary key), then is one of the two above, or — if the first
 *   rolled back — binds and runs itself.
 */

export interface Binding {
  operationId: string;
  operatorId: string;
  command: string;
  target: string | null;
  inputHash: string;
}

/** The hash of what a command was asked: its validated input with the reason category and case reference. */
export function inputHash(input: unknown, reasonCategory: string, caseRef: string | null): string {
  return createHash("sha256").update(canonical({ input, reasonCategory, caseRef }), "utf8").digest("hex");
}

export interface Receipt {
  operationId: string;
  command: string;
  /** When its transaction wrote it (ISO). */
  at: string;
  /** The audit row of the effect (its id, a decimal string). */
  auditId: string;
  /** What the command reports: ids, counts, states — never a code or a key (those are answered once, beside the receipt). */
  result: Record<string, unknown>;
}

export type Bound = { kind: "new" } | { kind: "replay"; receipt: Receipt } | { kind: "mismatch" };

/** Binds `b.operationId` on `t` (see above). A bound id without a receipt cannot be seen: its binding and receipt commit together. */
export async function bindOperation(t: Tx, b: Binding): Promise<Bound> {
  const inserted = await t.query(
    `insert into admin_operations (id, operator_id, command, target, input_hash) values ($1, $2, $3, $4, $5) on conflict (id) do nothing`,
    [b.operationId, b.operatorId, b.command, b.target, b.inputHash],
  );
  if (inserted.rowCount === 1) return { kind: "new" };
  const { rows } = await t.query<{ operator_id: string; command: string; target: string | null; input_hash: string; receipt: Receipt | null }>(
    "select operator_id, command, target, input_hash, receipt from admin_operations where id = $1",
    [b.operationId],
  );
  const r = rows[0];
  if (!r || r.operator_id !== b.operatorId || r.command !== b.command || r.target !== b.target || r.input_hash !== b.inputHash) return { kind: "mismatch" };
  if (r.receipt === null) return { kind: "mismatch" };
  return { kind: "replay", receipt: r.receipt };
}

/** Stores the receipt of a bound operation, with its audit row's id (the same transaction as the effect). */
export async function storeReceipt(t: Tx, operationId: string, auditId: string, receipt: Receipt): Promise<void> {
  await t.query("update admin_operations set audit_id = $2, receipt = $3 where id = $1", [operationId, auditId, JSON.stringify(receipt)]);
}
