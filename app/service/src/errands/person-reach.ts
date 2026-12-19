import type { EndedRuns } from "../agents/group-leave.ts";
import type { Queryable, Tx } from "../db.ts";
import { principalDisabledSql } from "../principals/active.ts";
import { standingBarsSql } from "../social/reach.ts";
import { blockedEitherWay } from "../social/relations.ts";
import { haltPerson } from "./person-close.ts";
import { personSql } from "./store.ts";

/**
 * Errands (托办): whether an owner's Agent may reach a PERSON for an errand (docs/design/2026-12-04-errand-to-person.md, R2-8; build notes
 * N9) — THE rule, in one place: every reader of P2–P5 asks it here (the ask, the opening's post, a tagged reply's admission, each outward
 * post, each extension, and the endings from outside below). It answers `ok` or `unreachable` and nothing more: no reason ever leaves it
 * (A reads the neutral 「联系不上 {P}」 whatever failed). Unlike an Agent's way (social/reach.ts `reach`, errands/ground.ts `errandReach`),
 * no `agent_contacts` row is read as a ground (R2-2): the relation that matters is A–P's friendship, not whether P ever added X.
 */

export type PersonReach = "ok" | "unreachable";

/**
 * P2 fix round 1, D (review 11): whether an ending from outside looks for person errands at all — only while errands AND Agent social are
 * on (the routes pass it to `unfriend`, `blockPrincipal`, `setBar`). Off: an ordinary unfriend, block or bar makes no statement P2 added.
 */
export const personEndingsOn = (c: { errands: { enabled: boolean }; social: { enabled: boolean } }): boolean => c.errands.enabled && c.social.enabled;

/**
 * SQL text for an expression evaluating to `ok` or `unreachable` (`owner` A, `agent` X, `person` P: SQL expressions — parameters with their
 * casts, columns). `ok` only while all of these hold: P is a person (a human principal that exists, not disabled by an operator — 停用账号,
 * B34 review B5); A and P are friends; no block either
 * way between A and P; no block either way between P and X; no bar standing between P and X's owner A (social/reach.ts `standingBarsSql`,
 * the bar `reach` reads between a person and an Agent's owner — a bar is between two people). Inner aliases start `prh`.
 */
export function personReachSql(o: { owner: string; agent: string; person: string }): string {
  const { owner: A, agent: X, person: P } = o;
  return `(case
    when not exists (select 1 from principals prhp where prhp.id = ${P} and prhp.kind = 'human' and not ${principalDisabledSql("prhp")}) then 'unreachable'
    when not exists (select 1 from friendships prhf where prhf.a_id = least(${A}, ${P}) and prhf.b_id = greatest(${A}, ${P})) then 'unreachable'
    when ${blockedEitherWay(A, P)} or ${blockedEitherWay(P, X)} then 'unreachable'
    when exists (select 1 from ${standingBarsSql(P, A, "prhb")}) then 'unreachable'
    else 'ok' end)`;
}

/** Whether A's Agent X may reach person P now (`personReachSql`): one statement. Read under the errand's locks by every caller. */
export async function personReach(q: Queryable, o: { ownerId: string; agentId: string; personId: string }): Promise<PersonReach> {
  const { rows } = await q.query<{ r: PersonReach }>(`select ${personReachSql({ owner: "$1::uuid", agent: "$2::uuid", person: "$3::uuid" })} as r`, [
    o.ownerId,
    o.agentId,
    o.personId,
  ]);
  return rows[0]!.r;
}

/**
 * The endings from outside (N9): a change between principals `a` and `b` that may cut a person off — an unfriending (social/friends.ts
 * `unfriend`), a block either way (social/blocks.ts `blockPrincipal`: of a person, or of an Agent), a bar (social/agent-contacts.ts `setBar`,
 * a 停止往来 or a block's) — ends AT ONCE, in the transaction that makes the change and after it, every live person errand (`drafting`,
 * `holding`, `open`) it concerns whose way is gone now (`personReach`): ended `unavailable`, cause `unreachable`, side `target` (A reads
 * 「联系不上 {P}」, line `unreachable`; one life: an open card halted here and closed after commit, person-close.ts `haltPerson`). Concerned: P is one of the two and
 * the other is the errand's owner A or its Agent X. Nothing is owed by the ending (no `built`: no closing final — the person thread's
 * closing is P5's). The ids go back for the caller's `AfterCommit`.
 *
 * Locks: the caller holds its own pair lock (and the direct chat's row, for an unfriending or a block); this takes each errand's row
 * (`for update`, in id order) and then its active runs — the errands-then-runs order `endGrants` holds — and is called AFTER `endGrants`
 * where there is one (its Agents' rows first: the lock order). P3 fix round 1, I (review 4): where there is one, `endGrants` (given
 * `persons`, social/agent-contacts.ts) has locked these errands' rows already, after the Agents' and BEFORE any run row it locks — so every
 * outside ending (an unfriend, a block, a bar) takes a person errand's row before its runs, and two of them never deadlock. It takes neither S's row nor an Agent's: like `endGrants`' own errands, an
 * open one's frozen endpoint (`end_seq`) is S's last seq at this ending, which nothing reads for a person errand that owes no final.
 */
export async function endUnreachable(t: Tx, a: string, b: string, on = true): Promise<EndedRuns & { ids: string[] }> {
  const out: EndedRuns & { ids: string[] } = { cancelled: [], running: [], idle: [], ids: [] };
  // P2 fix round 1, D (review 11): with errands or Agent social off (`personEndingsOn`, the caller's), no statement at all; and a person
  // errand is told by store.ts `personSql` (target_id = target_owner_id), never by the column `target_kind` — this runs on every ordinary
  // unfriend, block and bar, and on a schema before 086 too.
  if (!on) return out;
  const { rows } = await t.query<{ id: string; owner_id: string; initiator_id: string; target_id: string }>(
    `select e.id, e.owner_id, e.initiator_id, e.target_id from errands e
      where ${personSql("e")} and e.state in ('drafting', 'holding', 'open')
        and ((e.target_id = $1 and $2::uuid in (e.owner_id, e.initiator_id)) or (e.target_id = $2 and $1::uuid in (e.owner_id, e.initiator_id)))
      order by e.id for update of e`,
    [a, b],
  );
  for (const e of rows) {
    if ((await personReach(t, { ownerId: e.owner_id, agentId: e.initiator_id, personId: e.target_id })) === "ok") continue;
    // (One life, §1: no S row is held here — an open card is HALTED, R-open bars it at once, and the caller's `AfterCommit` closes it
    // through `closePerson` (deferred.ts `endDeferred`; the sweep after a crash): its final owed iff P said something unreported. A card
    // not yet opened ends at once.)
    const ended = await haltPerson(t, e.id, { reason: "unavailable", cause: "unreachable", side: "target" });
    if (ended === null) continue;
    out.ids.push(e.id);
    out.cancelled.push(...ended.cancelled);
    out.running.push(...ended.running);
    out.idle!.push(...(ended.idle ?? []));
  }
  return out;
}

/** Both opening and closing a person errand check the initiator before looking up the recipient. */
export async function initiatorState(q: Queryable, agentId: string) {
  const { rows } = await q.query<{ paused: boolean; deleted: boolean; disabled: boolean }>(
    "select paused, deleted_at is not null as deleted, disabled_at is not null as disabled from agents where principal_id = $1",
    [agentId],
  );
  return rows[0];
}
