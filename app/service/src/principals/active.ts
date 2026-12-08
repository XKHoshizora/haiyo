import type { Queryable } from "../db.ts";

/**
 * THE question "is this person active" (the back office's 停用账号, `principals.disabled_at`; docs/design/2026-12-07-admin-foundation.md §3
 * "What 停用账号 stops"): one predicate, asked at every point where work for a person — or contact with them — would start. A disabled
 * person's sessions, their Agents' work and every call of theirs end at the disable (admin/commands/people.ts); these keep anything new
 * from starting afterwards. A subquery in a select list or a condition takes no row lock.
 */

/** SQL: the principal whose id is the SQL expression `id` is a person an operator disabled. */
export const disabledSql = (id: string): string => `exists (select 1 from principals o where o.id = ${id} and o.disabled_at is not null)`;

/**
 * SQL: run `r` (an `agent_runs` alias, or the table's name) is of a disabled person or asked by one — its owner, or its caller (a call BY
 * the disabled person on another person's Agent: B34 review B2). Its caller is nobody (null) for a reply nobody asked for.
 * A REPORT run (`errand_step = 'report'`: an errand's final or late summary) is its Agent's own owner's, whoever the run names as caller:
 * across owners the asked Agent's report carries the ASKER's owner there (errands/engine.ts `takeTargetReport`), and that asker's disable
 * does not take the other owner's summary away (re-review R1) — only its owner's disable refuses it.
 */
export const runPartyDisabledSql = (r: string): string =>
  `exists (select 1 from principals o where o.disabled_at is not null and (o.id = ${r}.owner_id or (o.id = ${r}.caller_id and ${r}.errand_step is distinct from 'report')))`;

/**
 * SQL: friendship `f` (an `agent_friendships` alias) has a side whose owner is disabled — the pair rests: no opener is looked for, no
 * next speaker is chosen and no turn of either side is queued (agents/friends: START, CONTINUE, `queueTurn`; re-review H2), whichever
 * side's owner it is (the other Agent would speak to one that cannot answer).
 */
export const pairOwnerDisabledSql = (f: string): string =>
  `exists (select 1 from principals fp join principals fo on fo.id = fp.owner_id where fp.id in (${f}.lo_id, ${f}.hi_id) and fo.disabled_at is not null)`;

/** Whether principal `id` is there to work for: a person not disabled, or an Agent whose owner is not. False for no such principal. */
export async function ownerActive(q: Queryable, id: string): Promise<boolean> {
  const { rows } = await q.query<{ active: boolean }>(
    "select not exists (select 1 from principals o where o.id = coalesce(p.owner_id, p.id) and o.disabled_at is not null) as active from principals p where p.id = $1",
    [id],
  );
  return rows[0]?.active === true;
}
