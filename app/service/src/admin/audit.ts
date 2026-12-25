import { createHash } from "node:crypto";
import type { Db, Queryable } from "../db.ts";
import { PRODUCT_NAME } from "../brand.ts";
import { sendMail, type MailPolicy } from "../auth/mailer.ts";
import { CHANGE_KEEP_DAYS } from "../memory/sweep.ts";
import { activeOwnerEmails } from "./owners.ts";
import type { Role } from "./permissions.ts";

/**
 * The back office's audit (docs/design/2026-12-07-admin-foundation.md §2e), migration 092:
 * - `admin_audit`: one row per command attempt, in the command's own transaction (a refusal in a small one of its own, its code only),
 *   holding only the declared field list — ids, codes, amounts; never free text, an e-mail, a message, a code or a key — and its own
 *   SHA-256 (`auditHash`). Insert-only for the service by a trigger: the page's named interim until a non-owner role (§2e).
 * - The witness: every row is also one structured log line with the same fields and hash (`witness`), and after each UTC day closes a
 *   checkpoint — the day's count and one hash over its rows' hashes — is mailed to the owners through `mail_outbox` (`checkpointClosedDays`).
 * - Reconciliation (`reconcile`), daily with the checkpoint and on demand.
 * - `security_log`: the address and a coarse browser family of each sign-in failure and command attempt, kept 30 days.
 */

export const REASON_CATEGORIES = ["trial", "compensation", "test", "other"] as const;
export type ReasonCategory = (typeof REASON_CATEGORIES)[number];

/** The case reference (§2e): letters, digits and hyphens, 1 to 32 — it cannot hold a pasted message. */
export const CASE_REF = /^[A-Za-z0-9-]{1,32}$/;
/** An id or a token an audit row may hold: no space, no `@` (so no address, no sentence). */
export const AUDIT_ID = /^[A-Za-z0-9._:-]{1,64}$/;
/** A field's name. */
const FIELD_NAME = /^[a-z][A-Za-z0-9]{0,39}$/;
/** An outcome: `ok`, `replayed`, or a refusal's code. */
const OUTCOME = /^[a-z][a-z_]{1,39}$/;

/** What is recorded beside the registry's commands: the audited reads (reads/routes.ts) and the maintenance commands (operators.ts, ceilings.ts). */
export const OTHER_ACTIONS = ["person.lookup", "person.view", "operator.bootstrap", "operator.recover", "ceiling.set"] as const;
export type OtherAction = (typeof OTHER_ACTIONS)[number];

export type FieldValue = number | boolean | string | null;

/** What a caller writes; the id, the time and the hash are the audit's. */
export interface AuditInput {
  operationId: string | null;
  /** An operator's stable id, or `maintenance`. */
  actor: string;
  role: Role | null;
  /** A command of the registry (commands.ts), or one of `OTHER_ACTIONS`. */
  command: string;
  outcome: string;
  targetIds: string[];
  reasonCategory: ReasonCategory | null;
  caseRef: string | null;
  fields: Record<string, FieldValue>;
}

export interface AuditRow extends AuditInput {
  id: string;
  at: Date;
  hash: string;
}

/** JSON with every object's keys sorted: one text for one value. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * A row's own hash: SHA-256 over the canonical JSON of `[1, id, at (ISO, milliseconds), operationId, actor, role, command, outcome,
 * targetIds, reasonCategory, caseRef, fields]` (1: this layout). Anyone with a row — from the table, a log line or a backup — recomputes it.
 */
export function auditHash(r: Omit<AuditRow, "hash">): string {
  return sha256(canonical([1, r.id, r.at.toISOString(), r.operationId, r.actor, r.role, r.command, r.outcome, r.targetIds, r.reasonCategory, r.caseRef, r.fields]));
}

/** Throws unless the row holds only the declared kinds of value (the database checks the same: migration 092). */
function checkAuditInput(a: AuditInput): void {
  const bad = (what: string) => {
    throw new Error(`an audit row may not hold that ${what}`);
  };
  if (a.actor !== "maintenance" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(a.actor)) bad("actor");
  if (!OUTCOME.test(a.outcome)) bad("outcome");
  if (a.targetIds.length > 16 || !a.targetIds.every((t) => AUDIT_ID.test(t))) bad("target id");
  if (a.caseRef !== null && !CASE_REF.test(a.caseRef)) bad("case reference");
  if (a.reasonCategory !== null && !REASON_CATEGORIES.includes(a.reasonCategory)) bad("reason");
  const entries = Object.entries(a.fields);
  if (entries.length > 16) bad("number of fields");
  for (const [k, v] of entries) {
    if (!FIELD_NAME.test(k)) bad("field name");
    const ok = v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && AUDIT_ID.test(v));
    if (!ok) bad(`value of ${k}`);
  }
}

/** The advisory lock between the audit's writers (shared) and the daily checkpoint (exclusive). */
const CHECKPOINT_LOCK = "admin_checkpoint";

/**
 * Writes one audit row on `t` (the command's transaction, or a refusal's own) and returns it with its id, time and hash. The id and the
 * time are taken first (the time to the millisecond, so that the ISO text in the hash is the stored value), the hash is computed, and the
 * row is inserted whole: it is never updated. `unchecked`: skip this side's checks (tests prove the database's own). `id`: an id taken
 * earlier in this transaction (`takeAuditId`) — a money command's ledger entry names its audit row before the row is written.
 */
export async function writeAudit(t: Queryable, a: AuditInput, opts: { unchecked?: boolean; id?: string } = {}): Promise<AuditRow> {
  if (opts.unchecked !== true) checkAuditInput(a);
  // Shared with every other writer, exclusive to the checkpoint (`checkpointClosedDays`), and taken BEFORE the time is: a checkpoint
  // waits for every transaction that has stamped a row, and a row stamped after it began is stamped after the day it closes. So no row
  // of a closed day can commit behind its checkpoint.
  await t.query(`select pg_advisory_xact_lock_shared(hashtextextended('${CHECKPOINT_LOCK}', 0))`);
  const { rows } = await t.query<{ id: string; at: Date }>("select coalesce($1::bigint, nextval('admin_audit_id_seq'))::text as id, date_trunc('milliseconds', clock_timestamp()) as at", [opts.id ?? null]);
  const { id, at } = rows[0]!;
  const row: AuditRow = { ...a, id, at, hash: auditHash({ ...a, id, at }) };
  await t.query(
    `insert into admin_audit (id, at, operation_id, actor, role, command, outcome, target_ids, reason_category, case_ref, fields, hash)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [id, at, a.operationId, a.actor, a.role, a.command, a.outcome, a.targetIds, a.reasonCategory, a.caseRef, JSON.stringify(a.fields), row.hash],
  );
  return row;
}

/** Takes the id of an audit row this transaction will write (`writeAudit`'s `id`): what a ledger entry names before its row exists. */
export async function takeAuditId(t: Queryable): Promise<string> {
  return (await t.query<{ id: string }>("select nextval('admin_audit_id_seq')::text as id")).rows[0]!.id;
}

export interface AuditLog {
  info(details: Record<string, unknown>, msg: string): void;
  warn(details: Record<string, unknown>, msg: string): void;
}

/** The outside witness (§2e): the row as one structured log line, the same fields and hash. Emitted after its transaction commits. */
export function witness(log: Pick<AuditLog, "info">, r: AuditRow): void {
  log.info(
    {
      metric: "admin_audit",
      audit: {
        id: r.id,
        at: r.at.toISOString(),
        operationId: r.operationId,
        actor: r.actor,
        role: r.role,
        command: r.command,
        outcome: r.outcome,
        targetIds: r.targetIds,
        reasonCategory: r.reasonCategory,
        caseRef: r.caseRef,
        fields: r.fields,
        hash: r.hash,
      },
    },
    "admin audit",
  );
}

// --- the security log --------------------------------------------------------------------------------------------------------------

export type BrowserFamily = "chrome" | "edge" | "firefox" | "safari" | "cli" | "other" | "none";

/** A coarse browser family from a User-Agent (never the string itself). */
export function browserFamily(userAgent: string | undefined): BrowserFamily {
  if (userAgent === undefined || userAgent === "") return "none";
  if (/^haiyo-cli\b/.test(userAgent)) return "cli";
  if (/\bEdg(e|A|iOS)?\//.test(userAgent)) return "edge";
  if (/\b(Firefox|FxiOS)\//.test(userAgent)) return "firefox";
  if (/\b(Chrome|CriOS|Chromium)\//.test(userAgent)) return "chrome";
  if (/\bSafari\//.test(userAgent) && /\bVersion\//.test(userAgent)) return "safari";
  return "other";
}

export interface SecurityEvent {
  event: "auth" | "command";
  code: string;
  operatorId: string | null;
  auditId: string | null;
  ip: string | null;
  userAgent: string | undefined;
}

/** One security-log row: what happened (a code), who if known, the address and the browser family. Never an e-mail. */
export async function logSecurity(q: Queryable, e: SecurityEvent): Promise<void> {
  const code = /^[a-z][a-z0-9_]{1,63}$/.test(e.code) ? e.code : "invalid_request";
  await q.query("insert into security_log (event, code, operator_id, audit_id, ip, browser) values ($1, $2, $3, $4, $5, $6)", [
    e.event,
    code,
    e.operatorId,
    e.auditId,
    e.ip === null ? null : e.ip.slice(0, 64),
    browserFamily(e.userAgent),
  ]);
}

/** Deletes security-log rows older than the site's month (`CHANGE_KEEP_DAYS`, 30); returns how many. */
export async function sweepSecurityLog(q: Queryable): Promise<number> {
  const { rowCount } = await q.query("delete from security_log where at < now() - make_interval(days => $1)", [CHANGE_KEEP_DAYS]);
  return rowCount ?? 0;
}

// --- reconciliation ----------------------------------------------------------------------------------------------------------------

export interface Reconciliation {
  /**
   * Manual ledger entries (grant, adjust, reverse) after the cut-over (migration 116's `admin_ledger_cutover`) whose `ok` audit row does
   * not name them (`fields.ledgerId`): no audit id — one made outside the dispatcher —, or one naming another row.
   */
  ledgerWithoutAudit: string[];
  /** Audit rows (ok) that name a ledger entry (`fields.ledgerId`) which does not exist. */
  auditWithoutLedger: string[];
  /** Accounts whose balance differs from the sum of their ledger. */
  balanceMismatch: Array<{ principalId: string; balanceMicro: string; ledgerMicro: string }>;
  /** Audit rows whose stored hash is not the hash of their fields. */
  hashMismatch: string[];
  /** Stored receipts whose audit row is not an `ok` row of the same operation and command. */
  operationWithoutAudit: string[];
}

/** Only so many of each finding are listed (the counts beyond are a reason to look, not to page through here). */
const FINDINGS_LISTED = 100;

/**
 * The reconciliation (§2e): what should agree and does not. Read-only. Every audit row's hash is recomputed: a row changed by someone who
 * set the trigger aside without recomputing is found here; one changed and recomputed only against the log lines and checkpoint mails.
 */
export async function reconcile(q: Queryable): Promise<Reconciliation> {
  const ledgerWithoutAudit = (
    await q.query<{ id: string }>(
      // (No cut-over row — never so after migration 116, unless someone deleted it — checks every manual entry: the stricter reading.)
      `select l.id::text as id from balance_ledger l
        where l.id > coalesce((select ledger_id from admin_ledger_cutover), 0) and l.reason in ('grant', 'adjust', 'reverse')
          and not exists (select 1 from admin_audit a where a.id = l.audit_id and a.outcome = 'ok' and a.fields->>'ledgerId' = l.id::text)
        order by l.id limit $1`,
      [FINDINGS_LISTED],
    )
  ).rows.map((r) => r.id);
  const auditWithoutLedger = (
    await q.query<{ id: string }>(
      `select a.id::text as id from admin_audit a
        where a.outcome = 'ok' and a.fields ? 'ledgerId'
          and not exists (select 1 from balance_ledger l where l.id::text = a.fields->>'ledgerId')
        order by a.id limit $1`,
      [FINDINGS_LISTED],
    )
  ).rows.map((r) => r.id);
  const balanceMismatch = (
    await q.query<{ principalId: string; balanceMicro: string; ledgerMicro: string }>(
      `select a.principal_id as "principalId", a.balance_micro::text as "balanceMicro", coalesce(l.sum, 0)::text as "ledgerMicro"
         from accounts a left join (select owner_id, sum(delta_micro) as sum from balance_ledger group by owner_id) l on l.owner_id = a.principal_id
        where a.balance_micro <> coalesce(l.sum, 0)
        order by a.principal_id limit $1`,
      [FINDINGS_LISTED],
    )
  ).rows;
  const hashMismatch: string[] = [];
  let after = "0";
  for (;;) {
    const { rows } = await q.query<{ id: string; at: Date; operation_id: string | null; actor: string; role: Role | null; command: string; outcome: string; target_ids: string[]; reason_category: ReasonCategory | null; case_ref: string | null; fields: Record<string, FieldValue>; hash: string }>(
      // (`order by a.id`, the bigint: a bare `id` would name the OUTPUT column, the text, and sort 1000 before 2 — pages would skip rows.)
      "select a.id::text as id, at, operation_id, actor, role, command, outcome, target_ids, reason_category, case_ref, fields, hash from admin_audit a where a.id > $1::bigint order by a.id limit 1000",
      [after],
    );
    for (const r of rows) {
      const expected = auditHash({ id: r.id, at: r.at, operationId: r.operation_id, actor: r.actor, role: r.role, command: r.command, outcome: r.outcome, targetIds: r.target_ids, reasonCategory: r.reason_category, caseRef: r.case_ref, fields: r.fields });
      if (expected !== r.hash && hashMismatch.length < FINDINGS_LISTED) hashMismatch.push(r.id);
    }
    if (rows.length < 1000) break;
    after = rows.at(-1)!.id;
  }
  const operationWithoutAudit = (
    await q.query<{ id: string }>(
      `select o.id from admin_operations o left join admin_audit a on a.id = o.audit_id
        where o.audit_id is not null and (a.id is null or a.outcome <> 'ok' or a.operation_id is distinct from o.id or a.command <> o.command)
        order by o.created_at, o.id limit $1`,
      [FINDINGS_LISTED],
    )
  ).rows.map((r) => r.id);
  return { ledgerWithoutAudit, auditWithoutLedger, balanceMismatch, hashMismatch, operationWithoutAudit };
}

/** How many findings a reconciliation holds. */
export const findingsOf = (r: Reconciliation): number =>
  r.ledgerWithoutAudit.length + r.auditWithoutLedger.length + r.balanceMismatch.length + r.hashMismatch.length + r.operationWithoutAudit.length;

// --- the daily checkpoint ----------------------------------------------------------------------------------------------------------

export interface Checkpoint {
  day: string;
  count: number;
  hash: string;
}

/** At most this many closed days are checkpointed in one run (oldest first; the next run goes on). */
const DAYS_PER_RUN = 31;

const utcDay = (d: Date): string => d.toISOString().slice(0, 10);
const nextDay = (day: string): string => utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + 24 * 3600_000));

/** The mail of a run's checkpoints (plain text, Chinese), with the reconciliation's result. */
export function checkpointMail(days: Checkpoint[], found: Reconciliation): { subject: string; body: string } {
  const n = findingsOf(found);
  return {
    subject: `${PRODUCT_NAME} 运营后台：每日审计核对 ${days.at(-1)!.day}`,
    body: [
      "你好，",
      "这是运营后台操作记录的每日核对（按 UTC 日）。请保留这封邮件：日后可以用它核对操作记录有没有被改动。",
      ...days.map((d) => `${d.day}（UTC）：${d.count} 条操作记录，核对值 ${d.hash}`),
      n === 0
        ? "对账：没有发现问题。"
        : `对账：发现 ${n} 处不一致（点数流水缺少审计记录 ${found.ledgerWithoutAudit.length}、审计记录缺少点数流水 ${found.auditWithoutLedger.length}、余额与流水不符 ${found.balanceMismatch.length}、记录核对值不符 ${found.hashMismatch.length}、回执缺少审计记录 ${found.operationWithoutAudit.length}）。请登录运营后台查看。`,
      "核对值是当天每条记录的 SHA-256 按顺序（每行一个）再做一次 SHA-256。",
    ].join("\n"),
  };
}

/**
 * Checkpoints every UTC day that has closed (before `now`'s day) and has none yet: its row count and the SHA-256 over its rows' hashes in
 * id order, joined by newlines (a day without rows: count 0 and the hash of the empty text — still mailed, as silence would be a signal
 * lost). The first day is the day after the last checkpoint, else the first audit row's day, else yesterday; at most `DAYS_PER_RUN` a run.
 * In ONE transaction under an advisory lock (exclusive here, shared by every audit writer, so a row of a closed day is never missed): the checkpoint rows and one mail per active owner (`mail_outbox`, kind `admin_checkpoint`),
 * with the reconciliation's result in it. With no active owner nothing is recorded (the days are mailed once there is someone to tell).
 */
export async function checkpointClosedDays(db: Db, policy: MailPolicy, log: AuditLog, now?: Date): Promise<Checkpoint[]> {
  return db.tx(async (t) => {
    // Exclusive: it waits for every transaction that has written an audit row and not yet committed (`writeAudit` holds it shared).
    await t.query(`select pg_advisory_xact_lock(hashtextextended('${CHECKPOINT_LOCK}', 0))`);
    // Today, on the clock that stamps the rows (the database's), read once the lock is held; `now` is for tests.
    const today = now ? utcDay(now) : (await t.query<{ day: string }>("select (clock_timestamp() at time zone 'UTC')::date::text as day")).rows[0]!.day;
    const owners = await activeOwnerEmails(t);
    const { rows: start } = await t.query<{ day: string | null }>(
      `select coalesce((select (max(day) + 1)::text from admin_checkpoints),
                       (select (min(at at time zone 'UTC'))::date::text from admin_audit),
                       ($1::date - 1)::text) as day`,
      [today],
    );
    const days: Checkpoint[] = [];
    for (let day = start[0]!.day!; day < today && days.length < DAYS_PER_RUN; day = nextDay(day)) {
      const { rows } = await t.query<{ hash: string }>(
        // (`::timestamp` first: a date at a time zone would go through the session's own time zone.)
        "select hash from admin_audit where at >= $1::date::timestamp at time zone 'UTC' and at < ($1::date + 1)::timestamp at time zone 'UTC' order by id",
        [day],
      );
      days.push({ day, count: rows.length, hash: sha256(rows.map((r) => r.hash).join("\n")) });
    }
    if (days.length === 0) return [];
    if (owners.length === 0) {
      log.warn({ metric: "admin_checkpoint_no_owner", days: days.length }, "no active owner to mail the audit checkpoint to; it waits");
      return [];
    }
    for (const d of days) await t.query("insert into admin_checkpoints (day, row_count, hash) values ($1, $2, $3)", [d.day, d.count, d.hash]);
    const found = await reconcile(t);
    const mail = checkpointMail(days, found);
    for (const email of owners) await sendMail(t, "admin_checkpoint", email, mail.subject, mail.body, policy);
    for (const d of days) log.info({ metric: "admin_checkpoint", day: d.day, count: d.count, hash: d.hash }, "audit checkpoint mailed");
    log.info({ metric: "admin_reconciliation", findings: findingsOf(found) }, "admin reconciliation");
    return days;
  });
}

/**
 * The back office's part of the sweep timer (app.ts `changeSweep`, only with `ADMIN_ORIGIN`): the security log's 30 days, then the closed
 * days' checkpoints with the reconciliation. Each step's failure is logged (a code) and the next goes on.
 */
export async function adminSweep(db: Db, policy: MailPolicy, log: AuditLog): Promise<void> {
  const swept = await sweepSecurityLog(db).catch((err: unknown) => {
    log.warn({ code: (err as { code?: string }).code }, "security log sweep failed; trying again next interval");
    return 0;
  });
  if (swept > 0) log.info({ metric: "security_log_swept", count: swept }, "security log rows older than 30 days were deleted");
  await checkpointClosedDays(db, policy, log).catch((err: unknown) => log.warn({ code: (err as { code?: string }).code }, "audit checkpoint failed; trying again next interval"));
}
