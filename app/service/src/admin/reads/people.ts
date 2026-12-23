import { formatPoints, freeUsedToday, siteDay, siteDayStart } from "../../accounts/store.ts";
import { storedDiagnostics, type StoredDiagnostics } from "../../agents/diagnostics.ts";
import type { Config } from "../../config.ts";
import type { Tx } from "../../db.ts";
import { room } from "../../metering/pool.ts";
import { readParts } from "../../metering/wallet.ts";
import { finalAt } from "../../accounts/withdraw.ts";
import { operatorDisabledSql } from "../../principals/active.ts";
import { siteNumber } from "../../site-numbers.ts";
import { ceilingToday } from "../ceilings.ts";
import { refusalMessage } from "../copy.ts";
import { can, type Role } from "../permissions.ts";

/**
 * The person page's reads (docs/design/2026-12-07-admin-foundation.md §1.2 "People and accounts", §2h, §3 B; task B2): TypeScript
 * functions returning declared columns, each run by src/admin/reads/routes.ts in a read-only transaction under the search budget and
 * the admin reads' bound. Exact lookups only (an e-mail lower-cased, a handle, an id) — of people, never Agents. The e-mail and the display
 * name appear on the person page alone (`personSummary`), to answer that person's mail; lists carry ids and handles. Nothing of anyone's
 * conversations, persona, memory or notes is read here.
 */

/**
 * One person a lookup found: an id and a handle (pseudonymous), whether an operator disabled the account, and whether its person asked to
 * delete it (`deleting`: in their 14 days, accounts/deletion.ts — the back office can see it and do nothing about it).
 */
export interface FoundPerson {
  id: string;
  handle: string;
  disabled: boolean;
  deleting: boolean;
}

export type LookupBy = { email: string } | { handle: string } | { id: string };

/** The person an exact lookup names (0 or 1). Through the unique indexes: the login's e-mail, the handle, the id. */
export async function lookupPeople(t: Tx, by: LookupBy): Promise<FoundPerson[]> {
  const [where, value] =
    "email" in by
      ? [`p.auth_user_id = (select u.id from public."user" u where u.email = $1)`, by.email.trim().toLowerCase()]
      : "handle" in by
        ? ["p.handle = $1", by.handle.trim().replace(/^@/, "")]
        : ["p.id = $1::uuid", by.id];
  const { rows } = await t.query<FoundPerson>(`select p.id, p.handle::text as handle, ${operatorDisabledSql("p")} as disabled, (to_jsonb(p) ->> 'deletion_requested_at') is not null as deleting
       from principals p where ${where} and p.kind = 'human'`, [value]);
  return rows;
}

/**
 * The day so far in two counts (每日额度), from the rows there are: `came`, the people who signed in, had their sign-in extended (which it is
 * at most once a day, auth/auth.ts) or said something since the site day began — somebody who only read, within a day of the last
 * extension, is missed; and `usedUp`, those whose day's use has reached the free amount (`free_usage`), whether or not they came: what
 * others do with an Agent spends its owner's. Counts only, nobody named.
 */
export async function peopleToday(t: Tx, config: Pick<Config, "freeDailyMicro" | "siteTimezone"> & Partial<Pick<Config, "siteNumbers">>, now: Date): Promise<{ came: number; usedUp: number }> {
  const day = siteDay(now, config.siteTimezone);
  const { rows } = await t.query<{ came: number; used_up: number }>(
    `select (select count(*)::int from principals p
              where p.kind = 'human'
                and (exists (select 1 from messages m where m.sender_id = p.id and m.created_at >= $1)
                     or exists (select 1 from public."session" s where s."userId" = p.auth_user_id and (s."createdAt" >= $1 or s."updatedAt" >= $1)))) as came,
            (select count(*)::int from free_usage where day = $2::date and $3::bigint > 0 and used_micro >= $3::bigint) as used_up`,
    [siteDayStart(now, config.siteTimezone, 0), day, siteNumber(config, "freeDaily", day).toString()],
  );
  return { came: rows[0]!.came, usedUp: rows[0]!.used_up };
}

/** The person page's summary (§3 B's wireframe): who, since when, how they came in, their tier, Agents, balance and today's allowance. */
export interface PersonSummary extends FoundPerson {
  /** The person's own request to delete the account, while it waits (their 14 days): when they asked, when it becomes final; else null. */
  deletion: { requestedAt: string; finalAt: string } | null;
  /** The notice of the current disable only; null when there is no row for it. */
  disableMail: "outbox" | "queued" | "sent" | "failed" | "expired" | "capped" | null;
  displayName: string;
  email: string;
  emailVerified: boolean;
  joinedAt: string;
  /** The first 8 characters of the invite code's hash the person came in with, or null. */
  invite: string | null;
  tier: string;
  /** Live Agents (deleted ones aside). */
  agents: number;
  balance: string;
  /** What a debit may take now: the balance less what running replies and open pictures are promised of it (收回点数's bound). */
  unreserved: string;
  /** What running replies and open pictures hold of the balance now. */
  held: string;
  free: { used: string; allowance: string };
  /** Whether this is the signed-in operator's own linked account (no grant to it). */
  ownAccount: boolean;
  /** What the operator's role may still grant today (the ceiling), or null when the role may not grant. */
  grantLeft: string | null;
  /** The role may grant but no daily number was ever set for it: the refusal's own sentence, which the page shows in place of the grant. Else null. */
  grantBlocked: string | null;
}

/** The summary of person `id`, or null when no person has that id (an Agent is not a person). */
export async function personSummary(t: Tx, config: Pick<Config, "freeDailyMicro" | "siteTimezone"> & Partial<Pick<Config, "siteNumbers">>, id: string, viewer: { operatorId: string; role: Role }): Promise<PersonSummary | null> {
  // person.disable sets disabled_at and queues the notice on ONE transaction: now() (also the outbox's created_at) is the same
  // instant in both. A previous notice to this address says nothing of this one — the hourly cap may have kept it out altogether,
  // or retention swept it. As in principalDisabledSql, the timestamp reads null on 118's Down. A local outbox never sends its queue.
  const { rows } = await t.query<{ handle: string; disabled: boolean; deleting: string | null; mail: PersonSummary["disableMail"]; display_name: string; email: string; verified: boolean; joined: Date; invite: string | null; tier: string | null; balance: string | null; own: boolean }>(
    `select p.handle::text as handle, p.display_name, u.email, u."emailVerified" as verified, p.created_at as joined,
            ${operatorDisabledSql("p")} as disabled, to_jsonb(p) ->> 'deletion_requested_at' as deleting,
            (select case when not m.deliver and m.status = 'queued' then 'outbox' else m.status end from mail_outbox m
              where lower(m.recipient) = lower(u.email) and m.kind = 'account_disabled'
                and m.created_at = (to_jsonb(p) ->> 'disabled_at')::timestamptz limit 1) as mail,
            (select left(iu.code_hash, 8) from invite_uses iu where iu.principal_id = p.id order by iu.used_at limit 1) as invite,
            a.tier, a.balance_micro::text as balance,
            exists (select 1 from operators o where o.id = $2 and o.linked_principal_id = p.id and o.link_confirmed_at is not null) as own
       from principals p join "user" u on u.id = p.auth_user_id left join accounts a on a.principal_id = p.id
      where p.id = $1::uuid and p.kind = 'human'`,
    [id, viewer.operatorId],
  );
  const r = rows[0];
  if (!r) return null;
  const { rows: agents } = await t.query<{ n: number }>(
    "select count(*)::int as n from agents g join principals p on p.id = g.principal_id where p.owner_id = $1 and g.deleted_at is null",
    [id],
  );
  const now = new Date();
  const used = await freeUsedToday(t, id, now, config.siteTimezone);
  // Today's allowance as the back office may have changed it (每日额度).
  const allowance = siteNumber(config, "freeDaily", siteDay(now, config.siteTimezone));
  const left = allowance - used;
  // The pots as the wallet reads them (without its lock: this is a read-only snapshot), and what a debit may take (the take-back's bound).
  const pots = { A: left > 0n ? left : 0n, B: BigInt(r.balance ?? "0") };
  const unreserved = room(pots, await readParts(t, id, null, true), "B");
  const positive = pots.B > 0n ? pots.B : 0n;
  const ceiling = can(viewer.role, "points.grant") ? await ceilingToday(t, viewer.role) : null;
  return {
    id,
    handle: r.handle,
    disabled: r.disabled,
    deleting: r.deleting !== null,
    deletion: r.deleting === null ? null : { requestedAt: new Date(r.deleting).toISOString(), finalAt: finalAt(new Date(r.deleting)).toISOString() },
    disableMail: r.mail,
    displayName: r.display_name,
    email: r.email,
    emailVerified: r.verified,
    joinedAt: r.joined.toISOString(),
    invite: r.invite,
    // An account with no row yet is a free-tier account with nothing in it (reading never creates one).
    tier: r.tier ?? "free",
    agents: agents[0]!.n,
    balance: formatPoints(pots.B),
    unreserved: formatPoints(unreserved),
    held: formatPoints(positive - unreserved),
    free: { used: formatPoints(used), allowance: formatPoints(allowance) },
    ownAccount: r.own,
    grantLeft: ceiling === null ? null : formatPoints(ceiling.leftMicro),
    grantBlocked: ceiling?.ceilingMicro === null ? (refusalMessage("no_ceiling", { role: viewer.role }) ?? null) : null,
  };
}

/** One page of a person's tab, newest first, and the cursor of the next (older) page or null. */
export interface Page<T> {
  rows: T[];
  next: string | null;
}

/** 点数流水: one ledger entry as the tab shows it. */
export interface LedgerRow {
  id: string;
  at: string;
  /** Signed points (`-30`, `500`). */
  points: string;
  reason: "grant" | "adjust" | "usage" | "reverse";
  /** The back office's entries: the reason category, the case reference and the operator's name, from the audit row. */
  reasonCategory: string | null;
  caseRef: string | null;
  operator: string | null;
  /** The entry it reverses (a `reverse` entry), and the entry that reversed it. */
  reverses: string | null;
  reversedBy: string | null;
  /** Whether 撤销这笔 may be offered: a grant or take-back of the back office, not reversed yet. */
  reversible: boolean;
}

/** A person's 点数流水, newest first, `limit` a page, before entry `before` (an id) when given. Through `balance_ledger (owner_id, id)`. */
export async function personLedger(t: Tx, id: string, o: { before: string | null; limit: number }): Promise<Page<LedgerRow>> {
  const { rows } = await t.query<{ id: string; at: Date; delta: string; reason: LedgerRow["reason"]; audit_id: string | null; reverses: string | null; reversed_by: string | null; reason_category: string | null; case_ref: string | null; operator: string | null }>(
    `select l.id::text as id, l.created_at as at, l.delta_micro::text as delta, l.reason, l.audit_id::text as audit_id, l.reverses_id::text as reverses,
            (select r.id::text from balance_ledger r where r.reverses_id = l.id) as reversed_by,
            a.reason_category, a.case_ref, o.name as operator
       from balance_ledger l
       left join admin_audit a on a.id = l.audit_id
       left join operators o on o.id::text = a.actor
      where l.owner_id = $1::uuid and ($2::bigint is null or l.id < $2::bigint)
      order by l.id desc
      limit $3`,
    [id, o.before, o.limit + 1],
  );
  const page = rows.slice(0, o.limit);
  return {
    rows: page.map((r) => ({
      id: r.id,
      at: r.at.toISOString(),
      points: formatPoints(BigInt(r.delta)),
      reason: r.reason,
      reasonCategory: r.reason_category,
      caseRef: r.case_ref,
      operator: r.operator,
      reverses: r.reverses,
      reversedBy: r.reversed_by,
      reversible: (r.reason === "grant" || r.reason === "adjust") && r.audit_id !== null && r.reversed_by === null,
    })),
    next: rows.length > o.limit ? page.at(-1)!.id : null,
  };
}

/** The days the 用量 tab covers (§3 B: "用量 for 30 days"). */
export const USAGE_DAYS = 30;

/** 用量: one accounting day of a person's usage records — what was run, what failed, and what was charged and forgiven. */
export interface UsageDay {
  day: string;
  runs: number;
  failed: number;
  /** Charged to the free allowance, to the balance; forgiven by the site; paid by the site's memory allowance. */
  free: string;
  balance: string;
  forgiven: string;
  memory: string;
}

/** A person's usage per accounting day (`SITE_TIMEZONE`'s) over the last `USAGE_DAYS`, newest first; days without records are left out. */
export async function personUsage(t: Tx, config: Pick<Config, "siteTimezone">, id: string): Promise<{ since: string; days: UsageDay[] }> {
  const since = siteDayStart(new Date(), config.siteTimezone, USAGE_DAYS - 1);
  const { rows } = await t.query<{ day: string; runs: number; failed: number; free: string; balance: string; forgiven: string; memory: string }>(
    `select (created_at at time zone $3)::date::text as day, count(*)::int as runs, (count(*) filter (where outcome = 'failed'))::int as failed,
            sum(free_micro)::text as free, sum(balance_micro)::text as balance, sum(forgiven_micro)::text as forgiven, sum(memory_micro)::text as memory
       from usage_records
      where owner_id = $1::uuid and created_at >= $2
      group by 1
      order by 1 desc`,
    [id, since, config.siteTimezone],
  );
  return {
    since: since.toISOString(),
    days: rows.map((r) => ({ day: r.day, runs: r.runs, failed: r.failed, free: formatPoints(BigInt(r.free)), balance: formatPoints(BigInt(r.balance)), forgiven: formatPoints(BigInt(r.forgiven)), memory: formatPoints(BigInt(r.memory)) })),
  };
}

/**
 * A run id alone also names a queued reply. Start both reads at the settlement, which gives the owner,
 * source and accounting day of the line the operator can open. A retained run whose owner changed can
 * no longer be opened from either person's usage. Only the list needs a cursor.
 */
const REPLY_USAGE = `from usage_records u join agent_runs r on r.id = u.run_id and r.owner_id = u.owner_id
      where u.purpose = 'reply' and r.purpose = u.purpose and u.source in ('site', 'provider') and u.created_at >= $2
        and not exists (select 1 from erasures where principal_id = u.owner_id)`;

/**
 * The reply lines under 用量. The accounting rows already have both the owner and a stable order. Page by that
 * order even when two settlements have the same timestamp. The id the operator opens is the run's. Keep a line
 * even when no record arrived: an absent observation is unknown, never a count of zero.
 */
export async function personReplies(t: Tx, config: Pick<Config, "siteTimezone">, id: string, o: { before: string | null; limit: number }): Promise<Page<{ id: string; at: string }>> {
  const since = siteDayStart(new Date(), config.siteTimezone, USAGE_DAYS - 1);
  const { rows } = await t.query<{ cursor: string; id: string; at: Date }>(
    `select u.id::text as cursor, u.run_id as id, u.created_at as at
       ${REPLY_USAGE}
        and u.owner_id = $1 and ($3::bigint is null or u.id < $3)
      order by u.id desc limit $4`,
    [id, since, o.before, o.limit + 1],
  );
  const page = rows.slice(0, o.limit);
  return { rows: page.map((r) => ({ id: r.id, at: r.at.toISOString() })), next: rows.length > o.limit ? page.at(-1)!.cursor : null };
}

/** A record past its thirty days is already unknown, even if the sweep has yet to run. Never return unchecked jsonb. */
export async function replyDiagnostics(t: Tx, config: Pick<Config, "siteTimezone">, id: string): Promise<{ diagnostics: StoredDiagnostics | null } | null> {
  const since = siteDayStart(new Date(), config.siteTimezone, USAGE_DAYS - 1);
  const { rows } = await t.query<{ diagnostics: unknown }>(
    `select case when r.finished_at > now() - interval '30 days' then r.diagnostics end as diagnostics
       ${REPLY_USAGE}
        and r.id = $1`,
    [id, since],
  );
  if (!rows[0]) return null;
  const record = storedDiagnostics.safeParse(rows[0].diagnostics);
  return { diagnostics: record.success ? record.data : null };
}

/** 操作记录: one audit row about a person (its target ids name them) — ids, codes and the declared fields, never free text. */
export interface AuditTabRow {
  id: string;
  at: string;
  command: string;
  outcome: string;
  /** The operator's name, or null for maintenance. */
  operator: string | null;
  reasonCategory: string | null;
  caseRef: string | null;
  fields: Record<string, unknown>;
}

/** The audit rows naming person `id` (`principal:<id>` among the target ids: migration 116's index), newest first. */
export async function personAudit(t: Tx, id: string, o: { before: string | null; limit: number }): Promise<Page<AuditTabRow>> {
  const { rows } = await t.query<{ id: string; at: Date; command: string; outcome: string; operator: string | null; reason_category: string | null; case_ref: string | null; fields: Record<string, unknown> }>(
    `select a.id::text as id, a.at, a.command, a.outcome, o.name as operator, a.reason_category, a.case_ref, a.fields
       from admin_audit a left join operators o on o.id::text = a.actor
      where a.target_ids @> array[$1]::text[] and ($2::bigint is null or a.id < $2::bigint)
      order by a.id desc
      limit $3`,
    [`principal:${id}`, o.before, o.limit + 1],
  );
  const page = rows.slice(0, o.limit);
  return {
    rows: page.map((r) => ({ id: r.id, at: r.at.toISOString(), command: r.command, outcome: r.outcome, operator: r.operator, reasonCategory: r.reason_category, caseRef: r.case_ref, fields: r.fields })),
    next: rows.length > o.limit ? page.at(-1)!.id : null,
  };
}
