import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { principalDisabledSql } from "../principals/active.ts";
import { blockedEitherWay } from "./relations.ts";

// Whether one party may reach an Agent: the read-only leaf of Agent social (plan D2), in the pattern of `relations.ts`, so that
// `conversations/store.ts` can ask it without importing the mutations in `agent-contacts.ts` (which write into conversations).
//
// THE rule (design §1.2; plan A1; D3; Controller ruling 2026-11-24 (attack, I8)). P is the subject when it is a person, else the
// subject's owner; O is the Agent's owner. In order:
//   1. the Agent is deleted (or is no Agent) -> gone; disabled, its owner's account disabled (the back office's 停用账号, migration 118), or
//      (social and the switch off), with P not O -> gone;
//   2. P is O -> ok;
//   3. a block either way between P and O, P and the Agent, the subject and the Agent, or the subject and O -> blocked;
//   4. a bar between P and O (either one's: any row of `access_bars` either way) -> barred. No row passes a bar that stands (fix
//      round 3, point 8): an owner who approves a person they stopped lifts their own stop by that act (`approveContact`), which is
//      one state, not an exception here; the other person's stop is nobody else's to lift;
//   5. the subject's own row: live -> ok; in a social conversation, ended narrowed, removed or barred -> barred;
//   6. otherwise group -> ok, social -> no_access. In a GROUP only what stands now refuses (steps 1, 3 and 4): access there comes from
//      membership, so a row that ended (by a narrowing, a removal, or a stop since lifted) refuses nobody, and a co-member is answered
//      again the moment a stop is lifted, without adding again (Controller ruling, fix round 2, N2); adding again is for the social
//      conversation only. An Agent subject is judged on its own row only: a person's row never grants
//      their Agent.
// The switch off refuses only social (D3): a group runs as it always did unless the Agent is deleted or disabled.

/**
 * A new Agent's 「谁可以添加<Agent 名>」 (the owner's decision, 2026-12-05): 「我的好友可以直接添加」 — `contacts` with no picks. Every friend of
 * the owner is let in directly; anyone else asks (agent-contacts.ts `addContact`). `createAgent` writes it; migration 083 made it the
 * column's default too, so the two agree.
 */
export const DEFAULT_CONTACT_POLICY = "contacts" as const;

export type Reach = "ok" | "gone" | "blocked" | "barred" | "no_access";
export type ReachWhere = "group" | "social";

interface ReachSqlOptions {
  /** SQL expressions: the principal asking (a person, or an Agent), and the Agent asked. */
  subject: string;
  agent: string;
  where: ReachWhere;
  /** A SQL boolean: the site's Agent social switch. */
  socialOn: string;
  /**
   * Whether the subject's own row that ENDED (narrowed, removed, barred) refuses: always in a social conversation; in a group never
   * (step 6), unless the caller says so: the conversation between two Agents, which is asked in a group's sense (no row is needed
   * to begin) but is a conversation with the Agent, where a row that ended still shuts it until the Agent is added again.
   */
  endedRefuses?: boolean;
}

/**
 * SQL boolean over `agents` alias `a`: the Agent's owner is a person an operator disabled (停用账号, `principals.disabled_at`, migration
 * 118; design §3, boundary Visibility). To everyone but its owner such an Agent is not there, as a disabled Agent is (`reachSql` step 1,
 * `discoverableSql`, `lookSeenSql`). Written over the alias alone, so that every statement it is spliced into carries the same text.
 * The owner's row is found by its key first and only that row's disable read, in the select list: as a condition (`exists (… where …
 * to_jsonb(owner) …)`) the planner applied it to a scan of every person's row, once per Agent the statement looks at — a group of 255
 * proactive Agents' options read `to_jsonb` of each person 255 times (measured: that statement 235 ms instead of 27, and growing with the
 * number of people). An Agent with no owner row reads not disabled, as the `exists` did.
 */
export const ownerDisabledSql = (a: string): string =>
  `coalesce((select ${principalDisabledSql(`${a}w`)} from principals ${a}q join principals ${a}w on ${a}w.id = ${a}q.owner_id where ${a}q.id = ${a}.principal_id), false)`;

/**
 * SQL (`access_bars <alias> where …`, to follow `from`): the bars that stand between persons `p` and `o` (SQL expressions): a row
 * in either direction. A `block` row stands only while its block does (a row left behind by an unblock an older process served
 * bars nobody: the table heals on read, A-3 review m4); a `stop` row stands until its setter lifts it. The one definition: `reachSql`
 * and the add flow both read bars through it.
 */
export const standingBarsSql = (p: string, o: string, alias: string): string =>
  `access_bars ${alias} where ((${alias}.setter_id = ${p} and ${alias}.other_id = ${o}) or (${alias}.setter_id = ${o} and ${alias}.other_id = ${p}))
     and (${alias}.kind = 'stop' or exists (select 1 from blocks ${alias}l where ${alias}l.blocker_id = ${alias}.setter_id and ${alias}l.blocked_id = ${alias}.other_id))`;

/**
 * SQL text for an expression evaluating to one of `Reach`'s values; `subject` and `agent` are SQL expressions (a parameter
 * with its cast, a column), `socialOn` a SQL boolean. THE statement of the rule: `reach` runs this one, and every query that asks
 * it of many rows at once splices it in (`refusedSql`). Its inner aliases all start `rch`, so that an expression of the caller's
 * (`s.id`) is never shadowed.
 */
export function reachSql(o: ReachSqlOptions): string {
  const S = o.subject;
  const A = o.agent;
  const O = `(select rcho.owner_id from principals rcho where rcho.id = ${A})`;
  // The person behind the subject: an Agent's owner, or the subject itself.
  const P = `coalesce((select rchs.owner_id from principals rchs where rchs.id = ${S}), ${S})`;
  const own = (cond: string): string => `exists (select 1 from agent_contacts rchc where rchc.agent_id = ${A} and rchc.subject_id = ${S} and ${cond})`;
  // Barred while any bar stands between P and O, either way: nothing passes it.
  const bar = `exists (select 1 from ${standingBarsSql(P, O, "rchb")})`;
  const off = `rcha.disabled_at is not null or ${ownerDisabledSql("rcha")}`;
  const unavailable = o.where === "social" ? `${off} or not (${o.socialOn})` : off;
  return `(case
    when coalesce((select rcha.deleted_at is not null from agents rcha where rcha.principal_id = ${A}), true) then 'gone'
    when ${P} is distinct from ${O} and coalesce((select ${unavailable} from agents rcha where rcha.principal_id = ${A}), true) then 'gone'
    when ${P} = ${O} then 'ok'
    when ${blockedEitherWay(P, `${O}, ${A}`)} or ${blockedEitherWay(S, `${A}, ${O}`)} then 'blocked'
    when ${bar} then 'barred'
    when ${own("rchc.state = 'live'")} then 'ok'
    ${!(o.endedRefuses ?? o.where === "social") ? "" : `when ${own("rchc.state = 'ended' and rchc.end_reason in ('narrowed', 'removed', 'barred')")} then 'barred'`}
    else '${o.where === "group" ? "ok" : "no_access"}' end)`;
}

/** SQL boolean: the subject is refused (`reachSql` is anything but `ok`). */
export const refusedSql = (o: Parameters<typeof reachSql>[0]): string => `((${reachSql(o)}) <> 'ok')`;

/** Whether `subjectId` may reach `agentId` in a group or in a social conversation: one query, the one `reachSql` states. */
export async function reach(q: Queryable, subjectId: string, agentId: string, where: ReachWhere, config: Pick<Config, "social">): Promise<Reach> {
  const { rows } = await q.query<{ r: Reach }>(
    `select ${reachSql({ subject: "$1::uuid", agent: "$2::uuid", where, socialOn: config.social.enabled ? "true" : "false" })} as r`,
    [subjectId, agentId],
  );
  return rows[0]!.r;
}

/**
 * Errands (integration part 3, item 2): whether the way from `subjectId` to `agentId` is closed by the SUBJECT'S OWN side — a block
 * whose blocker is the subject or the person behind it (P) against the Agent or its owner (O), or a stop P set on O. Everything else that
 * makes `reach` or the add flow refuse is the other side's setting or act (a block or a stop by O, O's policy, O's decline, an ended row
 * O narrowed or removed, the Agent disabled or deleted): the caller records that ending as the other side's. A block or a stop both ways
 * counts as the subject's own (its own act is among the causes).
 */
export async function closedBySubject(q: Queryable, subjectId: string, agentId: string): Promise<boolean> {
  const { rows } = await q.query<{ own: boolean }>(
    `select exists (select 1 from blocks b where b.blocker_id in (p.id, $1::uuid) and b.blocked_id in (o.id, $2::uuid))
         or exists (select 1 from access_bars ab where ab.setter_id = p.id and ab.other_id = o.id and ab.kind = 'stop') as own
       from (select coalesce((select owner_id from principals where id = $1::uuid), $1::uuid) as id) p,
            (select owner_id as id from principals where id = $2::uuid) o`,
    [subjectId, agentId],
  );
  return rows[0]?.own ?? false;
}

/**
 * SQL boolean: the Agent `agent` may be found by `viewer` (a lookup, an avatar): it is not deleted or disabled (nor its owner's account:
 * `ownerDisabledSql`), it takes contacts
 * (`contact_policy` is not `none`), no block lies either way between the viewer and its owner or between the viewer and the Agent,
 * the switch is on, and the viewer is not its owner. Never a word of why not: every caller answers a "no" as it answers an
 * unknown handle.
 */
export function discoverableSql(o: { agent: string; viewer: string; socialOn: string }): string {
  return `(${o.socialOn} and exists (select 1 from agents rchd join principals rchp on rchp.id = rchd.principal_id
            where rchd.principal_id = ${o.agent} and rchd.deleted_at is null and rchd.disabled_at is null and not ${ownerDisabledSql("rchd")} and rchd.contact_policy <> 'none'
              and rchp.owner_id <> ${o.viewer}
              and not ${blockedEitherWay(o.viewer, "rchp.owner_id, rchp.id")}))`;
}

/**
 * THE look-visibility rule (the Agent's look, design 2026-12-07 §5): SQL boolean over `look`, an `agent_looks` alias, and `viewer`, a SQL
 * expression. The profile data (`lookRevisionSql`), the pushes and GET/HEAD of every size all ask it. A viewer may see the look when it
 * is there (`state` not `none`) and
 *  - they are the Agent's owner (who also sees a `private` look), or
 *  - it is `shown`, the Agent is neither deleted nor disabled (nor its owner's account), no block lies either way between the viewer and the Agent or its owner
 *    (`blockedEitherWay`), and the viewer shares a conversation with it now (both current members) or it is discoverable to them
 *    (`discoverableSql`, the switch on).
 * Unlike `agentSeenSql` (the avatar's), a co-member blocked either way does not pass, nor does the viewer's own block. Its inner
 * aliases all start `lk`.
 */
export function lookSeenSql(o: { look: string; viewer: string; socialOn: string }): string {
  const L = o.look;
  const owner = `(select lko.owner_id from principals lko where lko.id = ${L}.agent_id)`;
  return `(${L}.state <> 'none' and (
    ${owner} = ${o.viewer}
    or (${L}.state = 'shown'
        and exists (select 1 from agents lka where lka.principal_id = ${L}.agent_id and lka.deleted_at is null and lka.disabled_at is null and not ${ownerDisabledSql("lka")})
        and not ${blockedEitherWay(o.viewer, `${L}.agent_id, ${owner}`)}
        and (exists (select 1 from memberships lkt
                       join memberships lkm on lkm.conversation_id = lkt.conversation_id and lkm.principal_id = ${o.viewer} and lkm.left_seq is null
                      where lkt.principal_id = ${L}.agent_id and lkt.left_seq is null)
             or ${discoverableSql({ agent: `${L}.agent_id`, viewer: o.viewer, socialOn: o.socialOn })}))))`;
}

/**
 * Every person currently reading the run's conversation may see the look. Ask the very same question when preparing
 * the passage and under the conversation lock at the post. Outer rows: `agent_runs` and its Agent's look `lk`.
 */
export const lookReadersSql = (socialOn: string): string =>
  `not exists (
     select 1 from memberships lkh join principals lkp on lkp.id = lkh.principal_id and lkp.kind = 'human'
      where lkh.conversation_id = agent_runs.conversation_id and lkh.left_seq is null
        and not ${lookSeenSql({ look: "lk", viewer: "lkh.principal_id", socialOn })})`;

/**
 * SQL integer: the revision of Agent `agent`'s look that `viewer` may see (`lookSeenSql`), 0 when there is none for them — no look, or
 * not theirs to see. What `lookRevision` says on the wire, decided per recipient. Inner alias `lkr`.
 */
export const lookRevisionSql = (o: { agent: string; viewer: string; socialOn: string }): string =>
  `coalesce((select lkr.revision from agent_looks lkr where lkr.agent_id = ${o.agent} and ${lookSeenSql({ look: "lkr", viewer: o.viewer, socialOn: o.socialOn })}), 0)`;

/** The SQL boolean of the social switch, as `discoverableSql` and `lookSeenSql` take it. */
export const socialOnSql = (config: Partial<Pick<Config, "social">>): string => (config.social?.enabled ? "true" : "false");

/** Whether one Agent may be found by one viewer: what `discoverableSql` says of them. */
export async function discoverable(q: Queryable, agentId: string, viewerId: string, config: Pick<Config, "social">): Promise<boolean> {
  const { rows } = await q.query<{ d: boolean }>(
    `select ${discoverableSql({ agent: "$1::uuid", viewer: "$2::uuid", socialOn: config.social.enabled ? "true" : "false" })} as d`,
    [agentId, viewerId],
  );
  return rows[0]!.d;
}
