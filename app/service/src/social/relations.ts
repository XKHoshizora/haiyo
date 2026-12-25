import type { Queryable } from "../db.ts";
import { leavingSql, operatorDisabledSql } from "../principals/active.ts";
import { orderedPair } from "./pair.ts";

// Read-only questions about a pair. A leaf module, so conversations can ask them without importing
// the social mutations (which in turn write notices into conversations).

/**
 * SQL: whether there is a block, in either direction, between `one` and any of `others` — SQL expressions spliced in
 * (column references, parameter positions; `others` a comma-separated list, where a null matches nothing). The one
 * statement of the condition for queries that ask it of many rows at once (agents/runs.ts);
 * `blockBetween` asks it of one pair and says who blocked.
 */
export const blockedEitherWay = (one: string, others: string): string =>
  `exists (select 1 from blocks blk
            where (blk.blocker_id = ${one} and blk.blocked_id in (${others})) or (blk.blocked_id = ${one} and blk.blocker_id in (${others})))`;

/**
 * SQL boolean: `reader` (a SQL expression, null for nobody) set a block on one of `parties` (SQL expressions of principal ids) or on an
 * owner of one of them — whether a social conversation's `blocked` is theirs to be told (`socialCanSendMany`, `friendChatsCanSend`).
 */
export const blockedByReader = (reader: string, parties: readonly string[]): string =>
  `(${reader} is not null and exists (select 1 from blocks rdb where rdb.blocker_id = ${reader} and rdb.blocked_id in (${parties
    .flatMap((p) => [p, `(select rdo.owner_id from principals rdo where rdo.id = ${p})`])
    .join(", ")})))`;

/** Any block between the two, either direction. If both block, `a`'s own block is reported. */
export async function blockBetween(t: Queryable, a: string, b: string): Promise<null | { blocker: string }> {
  const { rows } = await t.query<{ blocker_id: string }>(
    `select blocker_id from blocks
      where (blocker_id = $1 and blocked_id = $2) or (blocker_id = $2 and blocked_id = $1)
      order by (blocker_id = $1) desc limit 1`,
    [a, b],
  );
  return rows[0] ? { blocker: rows[0].blocker_id } : null;
}

export async function areFriends(t: Queryable, a: string, b: string): Promise<boolean> {
  const [lo, hi] = orderedPair(a, b);
  const { rowCount } = await t.query("select 1 from friendships where a_id = $1 and b_id = $2", [lo, hi]);
  return (rowCount ?? 0) > 0;
}

/**
 * Why a direct message of `a`'s is refused: no friendship, a block of their own (`blocked`), a block of the other's (`refused`), or nobody
 * would read it — the other person has deleted their account (`account_closed`: their 14 days, or erased since — accounts/deletion.ts), or
 * it is stopped (`account_unavailable`: 停用账号, until it is restored). By whom it was stopped is not told: only that it cannot be used now.
 */
export type DirectRefusal = "not_friends" | "blocked" | "refused" | "account_closed" | "account_unavailable";

/**
 * What `a` is told before they send anything: a block by the other is not announced (as between people, one learns of it from the message
 * that does not arrive), so the conversation reads as one that takes messages.
 */
export const toldRefusal = (verdict: DirectRefusal | null): Exclude<DirectRefusal, "refused"> | null => (verdict === "refused" ? null : verdict);

/** Why a direct message from `a` to `b` must be refused, or null. A block of one's own wins over missing friendship. */
export async function canDirectSend(t: Queryable, a: string, b: string): Promise<null | DirectRefusal> {
  const verdict = (await canDirectSendMany(t, a, [b])).get(b.toLowerCase());
  return verdict === undefined ? "not_friends" : verdict; // no answer is a refusal, never a permission
}

/**
 * `canDirectSend` between `a` and each of `others` in one query (keys are lower-case ids): the one place
 * the rule is written. `a`'s own block wins over a missing friendship, and that over a block by the other, which is not told (`toldRefusal`).
 */
export async function canDirectSendMany(t: Queryable, a: string, others: string[]): Promise<Map<string, null | DirectRefusal>> {
  if (others.length === 0) return new Map();
  const { rows } = await t.query<{ other: string } & DirectStanding>(
    `select o.id as other,
            ${directStandingSql("$1::uuid", "o.id")}
       from unnest($2::uuid[]) as o (id)`,
    [a, others],
  );
  return new Map(rows.map((r) => [r.other, directRefusal(r)]));
}

/** What a direct chat between two people hangs on: the columns `directStandingSql` reads, and the answer they give (`directRefusal`). */
export interface DirectStanding {
  leaving: boolean;
  stopped: boolean;
  /** `a`'s own block, and the other's. */
  blocked: boolean;
  refused: boolean;
  friends: boolean;
}

/** SQL columns: whether anybody would read what is written to `person` (a SQL expression of an id; null: neither), and the refusal they give. */
export const accountStandingSql = (person: string): string =>
  `coalesce((select ${leavingSql("lp")} from principals lp where lp.id = ${person}), false) as leaving,
            coalesce((select ${operatorDisabledSql("lp")} from principals lp where lp.id = ${person}), false) as stopped`;
export const accountRefusal = (r: Pick<DirectStanding, "leaving" | "stopped">): null | "account_closed" | "account_unavailable" =>
  r.leaving ? "account_closed" : r.stopped ? "account_unavailable" : null;

/** SQL columns: how `other` stands to `a` (both SQL expressions of ids). For `canDirectSendMany`, and for the sync, which reads them with each chat. */
export const directStandingSql = (a: string, other: string): string =>
  `${accountStandingSql(other)},
            exists (select 1 from blocks mine where mine.blocker_id = ${a} and mine.blocked_id = ${other}) as blocked,
            exists (select 1 from blocks theirs where theirs.blocker_id = ${other} and theirs.blocked_id = ${a}) as refused,
            exists (select 1 from friendships f
                     where f.a_id = least(${a}, ${other}) and f.b_id = greatest(${a}, ${other})) as friends`;

export const directRefusal = (r: DirectStanding): null | DirectRefusal =>
  accountRefusal(r) ?? (r.blocked ? "blocked" : !r.friends ? "not_friends" : r.refused ? "refused" : null);
