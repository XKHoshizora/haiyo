import type { Config } from "../config.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import { agentSeenSql } from "./store.ts";

// 备注名 (docs/design/2026-12-09-remark-names.md; migration 123, `contact_remarks`): a private name a person gives someone else — another
// person, or another person's Agent — shown to that person alone wherever the other's name is shown to them. Every read that names a
// principal to a viewer adds ONE optional field, `remark`, the viewer's own for that principal (absent: none), beside `displayName`, which
// stays the principal's own name: so a client shows `remark ?? displayName` and still has the real one, and nobody else's answer carries
// it. No model is told it (an Agent does not know its owner's 备注名 in this slice): only the readers' routes read it. Its text is never
// logged.

/**
 * Whether `contact_remarks` is there: asked first, in the caller's snapshot, as one cheap statement — a statement that names a missing table
 * fails and would abort the caller's transaction (images/records.ts `recentPictures` does the same). A schema before 123 (its Down taken
 * while this code runs; the older migrations' tests run this code on one) then reads every principal as before: nobody has a remark.
 */
export async function remarksThere(q: Queryable): Promise<boolean> {
  const { rows } = await q.query<{ there: boolean }>("select to_regclass('contact_remarks') is not null as there");
  return rows[0]?.there === true;
}

/** SQL: the 备注名 `viewer` (a SQL expression: an id with its cast) gave principal `p` (a `principals` alias), or null. */
export const remarkSql = (p: string, viewer: string): string =>
  `(select cr.remark from contact_remarks cr where cr.owner_id = ${viewer} and cr.target_id = ${p}.id)`;

/**
 * SQL: `, <remarkSql> as remark` for a select list when the table is there (`remarksThere`); "" when it is not — the very statement it was
 * before 123.
 */
export const remarkColumn = (there: boolean, p: string, viewer: string): string => (there ? `, ${remarkSql(p, viewer)} as remark` : "");

/** A row's `remark` as the wire carries it: `{ remark }` when the viewer gave one, else nothing at all. */
export const remarkOf = (r: { remark?: string | null }): { remark?: string } => (typeof r.remark === "string" ? { remark: r.remark } : {});

/**
 * Sets (a string) or removes (null) `ownerId`'s 备注名 for `targetId`, in the caller's transaction. Whether anything changed: the same
 * name again, or removing none, changes nothing (no push follows).
 *
 * Only for a target the owner can open the card of (as whose picture they may load by id: principals/store.ts `findAvatarSubject`) — any
 * person, and an Agent they see (`agentSeenSql`: theirs, sharing a conversation with them now, blocked by them, or discoverable to them);
 * any other id, an Agent they do not see included, is answered 404 as an id that is no principal. Never themselves nor one of their own
 * Agents (400: an Agent of theirs has the name they gave it). Removing asks nothing of the target: it touches only the owner's own row, and
 * it answers alike for any id (a remark kept for an Agent no longer seen can still be removed).
 *
 * A refusal of the database (the target deleted meanwhile, a check) is answered as such, never thrown as it came: its detail would carry
 * the row, the remark's text with it, into the log.
 */
export async function setRemark(t: Tx, ownerId: string, targetId: string, remark: string | null, config: Pick<Config, "social">): Promise<boolean> {
  if (remark === null) {
    const removed = await t.query("delete from contact_remarks where owner_id = $1 and target_id = $2", [ownerId, targetId]);
    return (removed.rowCount ?? 0) > 0;
  }
  const { rows } = await t.query<{ kind: "human" | "agent"; owner_id: string | null; seen: boolean }>(
    `select p.kind, p.owner_id, (p.kind = 'human' or ${agentSeenSql("p", "$2::uuid", config)}) as seen
       from principals p where p.id = $1`,
    [targetId, ownerId],
  );
  const target = rows[0];
  if (!target || !target.seen) throw new AppError(404, "not_found");
  if (targetId === ownerId || target.owner_id === ownerId) throw new AppError(400, "invalid_request");
  try {
    const written = await t.query(
      `insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, $3)
       on conflict (owner_id, target_id) do update set remark = excluded.remark, updated_at = now()
         where contact_remarks.remark is distinct from excluded.remark`,
      [ownerId, targetId, remark],
    );
    return (written.rowCount ?? 0) > 0;
  } catch (err) {
    // An integrity refusal (class 23) is the only one whose detail carries the row: foreign_key_violation, the target gone meanwhile;
    // any other, what the route's rule let through and the table did not. Any other failure (a timeout: busy) goes on as it came.
    const code = (err as { code?: string }).code;
    if (code === "23503") throw new AppError(404, "not_found");
    if (typeof code === "string" && code.startsWith("23")) throw new AppError(400, "invalid_request");
    throw err;
  }
}
