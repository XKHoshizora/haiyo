import { z } from "zod";
import type { Db, Queryable, Tx } from "../db.ts";
import { zoneFormat } from "./zone.ts";

/** Micro-points in one point. Money is `bigint` micro-points everywhere; on the wire it is a decimal string of points. */
export const MICRO_PER_POINT = 1_000_000n;

/** `5_000_000n` → `"5"`, `3_500_000n` → `"3.5"`, `-1n` → `"-0.000001"`: exact, no trailing zeros. */
export function formatPoints(micro: bigint): string {
  const abs = micro < 0n ? -micro : micro;
  const whole = abs / MICRO_PER_POINT;
  const fraction = (abs % MICRO_PER_POINT).toString().padStart(6, "0").replace(/0+$/, "");
  return `${micro < 0n ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

/**
 * About `micro` (0 or more) in points, for a person to read a price by: rounded half up to one decimal at most, no
 * trailing zero, and never "0" for a price above 0 (`770_350n` → `"0.8"`, `1_000_000n` → `"1"`, `40_000n` → `"0.1"`).
 */
export function aboutPoints(micro: bigint): string {
  const tenths = micro <= 0n ? 0n : (micro + 50_000n) / 100_000n || 1n;
  return tenths % 10n === 0n ? `${tenths / 10n}` : `${tenths / 10n}.${tenths % 10n}`;
}

/**
 * A decimal number of points (optional sign, at most 6 fraction digits, at most 12 integer digits) as exact
 * micro-points; `null` for anything else (no exponent, no spaces, no `1.` or `.5`).
 */
export function parsePoints(text: string): bigint | null {
  const m = /^([+-]?)([0-9]{1,12})(?:\.([0-9]{1,6}))?$/.exec(text);
  if (!m) return null;
  const micro = BigInt(m[2]!) * MICRO_PER_POINT + BigInt((m[3] ?? "").padEnd(6, "0"));
  return m[1] === "-" ? -micro : micro;
}

/**
 * A number of points as a request gives it: a decimal string (no sign, no exponent, at most 6 fraction digits), exact micro-points
 * once parsed, from `min` to `max` micro-points inclusive. The one schema of a points limit in a request body (an Agent's
 * `chainBudget`; the owner's one number for others' use).
 */
export const pointsBetween = (min: bigint, max: bigint) =>
  z
    .string()
    .regex(/^[0-9]{1,6}(?:\.[0-9]{1,6})?$/)
    .transform((s) => parsePoints(s)!)
    .refine((micro) => micro >= min && micro <= max);

const parts = (now: Date, timeZone: string, options: Intl.DateTimeFormatOptions): Record<string, string> =>
  Object.fromEntries(
    zoneFormat("en-US", { timeZone, hourCycle: "h23", ...options })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );

/**
 * The calendar day (`YYYY-MM-DD`) of `now` in `timezone`: what a "day" means for the free allowance and every daily count — the accounting
 * day, `SITE_TIMEZONE`'s (UTC by default). Never what a person is told the date is (accounts/zone.ts).
 */
export function siteDay(now: Date, timezone: string): string {
  const p = parts(now, timezone, { year: "numeric", month: "2-digit", day: "2-digit" });
  return `${p.year}-${p.month}-${p.day}`;
}

/** `day` (`YYYY-MM-DD`) moved by `n` calendar days. */
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** How far the wall clock of `timezone` is ahead of UTC at the instant `at`, in milliseconds. */
function offsetMs(at: number, timezone: string): number {
  const p = parts(new Date(at), timezone, {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return local - Math.floor(at / 1000) * 1000;
}

/**
 * The instant at which `day` (`YYYY-MM-DD`) begins in `timezone`: its first instant whose calendar day is `day`. Where the clock jumps
 * over midnight (a zone whose summer time starts at 00:00, Asia/Beirut on 2026-03-29), there is no 00:00 that day: the day begins when
 * the clock jumps, which the offset alone does not find (it settles on the hour before, still the previous day) — the first such instant
 * is then searched for, to the second, within the hours around it.
 */
function startOfDay(day: string, timezone: string): Date {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d);
  let at = wall;
  for (let i = 0; i < 3; i++) at = wall - offsetMs(at, timezone);
  if (siteDay(new Date(at), timezone) === day && siteDay(new Date(at - 1000), timezone) < day) return new Date(at);
  // The first instant of `day`, between three hours before and three after (no zone moves its clock by more around a midnight).
  let lo = at - 3 * 3_600_000;
  let hi = at + 3 * 3_600_000;
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (siteDay(new Date(mid), timezone) >= day) hi = mid;
    else lo = mid;
  }
  return new Date(hi);
}

/** The start of the site day `days` before today's (0: today's own start); used for "the last 7 days". */
export function siteDayStart(now: Date, timezone: string, daysBack: number): Date {
  return startOfDay(addDays(siteDay(now, timezone), -daysBack), timezone);
}

/** When the next site day begins, as an instant: what `free.resetsAt` shows. */
export function nextSiteMidnight(now: Date, timezone: string): Date {
  return midnightAfter(siteDay(now, timezone), timezone);
}

/** When the site day after `day` (`YYYY-MM-DD`) begins, as an instant. */
export function midnightAfter(day: string, timezone: string): Date {
  return startOfDay(addDays(day, 1), timezone);
}

/** Creates the owner's account (free tier, balance 0) if there is none. Idempotent. */
export async function ensureAccount(t: Tx, ownerId: string): Promise<void> {
  await t.query("insert into accounts (principal_id) values ($1) on conflict do nothing", [ownerId]);
}

/** A missing account reads as free with no balance. Viewing it must never create a row. */
export async function readAccount(q: Queryable, ownerId: string): Promise<{ tier: string; balanceMicro: bigint }> {
  const { rows } = await q.query<{ tier: string; balance_micro: string }>(
    "select tier, balance_micro::text from accounts where principal_id = $1",
    [ownerId],
  );
  return { tier: rows[0]?.tier ?? "free", balanceMicro: BigInt(rows[0]?.balance_micro ?? "0") };
}

/** Locks the owner's account row for this transaction (creating it first) and returns what it holds. */
export async function lockAccount(t: Tx, ownerId: string): Promise<{ tier: string; balanceMicro: bigint }> {
  await ensureAccount(t, ownerId);
  const { rows } = await t.query<{ tier: string; balance_micro: string }>(
    "select tier, balance_micro::text from accounts where principal_id = $1 for update",
    [ownerId],
  );
  const row = rows[0]!;
  return { tier: row.tier, balanceMicro: BigInt(row.balance_micro) };
}

/** A ledger reason: a grant, an adjustment (a negative one is a take-back), usage, or the exact reversal of a manual entry (撤销这笔). */
export type LedgerReason = "grant" | "adjust" | "usage" | "reverse";

/** A manual entry's link to the back office (migration 116): the audit row of the command that made it, and the entry it reverses. */
export interface LedgerAudit {
  auditId: string;
  reversesId?: string | null;
}

/**
 * The only code that changes `accounts.balance_micro`: appends the ledger row and moves the balance by `deltaMicro` in the caller's
 * transaction, so the ledger always sums to the balance. Returns the new entry's id and the new balance.
 */
async function postLedger(
  t: Tx,
  ownerId: string,
  deltaMicro: bigint,
  reason: LedgerReason,
  note: string | null,
  usageId: string | null,
  audit: LedgerAudit | null,
): Promise<{ ledgerId: string; balanceMicro: bigint }> {
  await ensureAccount(t, ownerId);
  const entry = await t.query<{ id: string }>(
    "insert into balance_ledger (owner_id, delta_micro, reason, note, usage_id, audit_id, reverses_id) values ($1, $2, $3, $4, $5, $6, $7) returning id::text",
    [ownerId, deltaMicro.toString(), reason, note, usageId, audit?.auditId ?? null, audit?.reversesId ?? null],
  );
  const { rows } = await t.query<{ balance_micro: string }>(
    "update accounts set balance_micro = balance_micro + $2 where principal_id = $1 returning balance_micro::text",
    [ownerId, deltaMicro.toString()],
  );
  return { ledgerId: entry.rows[0]!.id, balanceMicro: BigInt(rows[0]!.balance_micro) };
}

/**
 * Appends a ledger row and moves the balance (`postLedger`). Returns the new balance. Callers that decide on the balance first take
 * `lockAccount` before this. `audit`: a manual entry's audit row (and the entry it reverses) — the back office's entries come through
 * `applyManualLedger`, which requires it.
 */
export async function applyLedger(
  t: Tx,
  ownerId: string,
  deltaMicro: bigint,
  reason: LedgerReason,
  note: string | null,
  usageId?: string,
  audit?: LedgerAudit,
): Promise<bigint> {
  return (await postLedger(t, ownerId, deltaMicro, reason, note, usageId ?? null, audit ?? null)).balanceMicro;
}

/**
 * A manual entry of the back office (docs/design/2026-12-07-admin-foundation.md §2g: "New manual entries must carry an audit id"): a
 * grant, a take-back (`adjust`, negative) or the reversal of one manual entry, naming the audit row of the command that makes it (its id
 * taken before the row is written, in the same transaction; the reconciliation checks that the row names this entry back) — and for
 * `reverse` the entry reversed (once: the unique constraint). No note: the reason category and case reference live in the audit row, never free text here. Returns the entry's id
 * and the new balance. The caller holds the account's lock (`lockAccount` / `lockPots`) and has decided the amount under it.
 */
export async function applyManualLedger(
  t: Tx,
  ownerId: string,
  deltaMicro: bigint,
  reason: "grant" | "adjust" | "reverse",
  audit: LedgerAudit,
): Promise<{ ledgerId: string; balanceMicro: bigint }> {
  if (deltaMicro === 0n) throw new Error("a manual ledger entry moves something");
  if ((reason === "reverse") !== (audit.reversesId !== undefined && audit.reversesId !== null)) throw new Error("a reversal, and only a reversal, names the entry it reverses");
  if (reason === "grant" && deltaMicro < 0n) throw new Error("a grant adds points");
  if (reason === "adjust" && deltaMicro > 0n) throw new Error("a manual adjustment is a take-back");
  return postLedger(t, ownerId, deltaMicro, reason, null, null, audit);
}

/** What the owner's free allowance has used on the current site day (0 if nothing). */
export async function freeUsedToday(q: Queryable, ownerId: string, now: Date, timezone: string): Promise<bigint> {
  const { rows } = await q.query<{ used_micro: string }>(
    "select used_micro::text from free_usage where owner_id = $1 and day = $2::date",
    [ownerId, siteDay(now, timezone)],
  );
  return rows[0] ? BigInt(rows[0].used_micro) : 0n;
}

/**
 * The per-person daily counters, keyed by the accounting day's date: what `freshAccountingDay` starts afresh — in the order a settlement
 * writes them (metering/settle.ts: `memory_usage`, then `free_usage`), so the two never wait on each other the other way round. Left as
 * they are: the site's own fuses (`judge_usage`, `web_search_days`), and `errand_judge_usage`, whose sum is errands' share of the site's
 * judge budget (errands/judge.ts `reserve`) — erasing it would hand errands a second share of the day —, and `friend_judge_usage` (Agent
 * friends, migration 114) for the same reason: its sum is friend chats' share (agents/friends/judge.ts). `memory_judge_usage` is each
 * owner's own day first and goes with the rest: memory's share of the site's day, its sum (memory/sort.ts), starts again on that one day,
 * under the site's total, which stays.
 */
const PERSON_DAY_COUNTERS = ["memory_usage", "free_usage", "memory_judge_usage"] as const;

/**
 * The operator's fresh day (`cli.ts accounting:fresh-day`), for the day `SITE_TIMEZONE` changes — the default's change from Asia/Shanghai
 * to UTC (task TZ) above all: the day boundary moves once, and a counter keyed by a date either runs on past its 24 hours (the same date)
 * or reads a spent earlier day again (an earlier date). Deleting every person's counter of today's accounting date in `timezone` (the new
 * zone) and of any later date makes the change the generous one: each starts at nothing at `now`, and nobody waits past the new boundary
 * for an allowance. The day's allowance reminders (`warn`, `empty`) start afresh with them: one recorded and not said yet would tell a
 * refilled owner the allowance is used up, and one said would keep the fresh day's from being said. Earlier dates are history and are
 * left. What was spent stays in `usage_records` and the ledger; only the day's counters go. ONE transaction: an interruption leaves
 * everything as it was, and running it again is the first run.
 *
 * Once an accounting date (migration 117, `accounting_fresh_days`): the run's mark — that date, the zone, how many rows went — is written
 * first, in the same transaction, keyed by the date. A second run on that date (a second deploy, an operator's repeat) finds it and changes
 * nothing, so it never forgives what was spent since the first; two at once, the second waits on the first's key and then finds it.
 * Returns how many counter rows went, and `already`: when the first run of that date ran (null for the first run itself).
 */
export async function freshAccountingDay(db: Pick<Db, "tx">, now: Date, timezone: string): Promise<{ rows: number; already: Date | null }> {
  const day = siteDay(now, timezone);
  return db.tx(async (t) => {
    const marked = await t.query("insert into accounting_fresh_days (day, time_zone) values ($1::date, $2) on conflict (day) do nothing", [day, timezone]);
    if (marked.rowCount === 0) {
      const first = await t.query<{ ran_at: Date }>("select ran_at from accounting_fresh_days where day = $1::date", [day]);
      return { rows: 0, already: first.rows[0]!.ran_at };
    }
    let rows = 0;
    for (const table of PERSON_DAY_COUNTERS) rows += (await t.query(`delete from ${table} where day >= $1::date`, [day])).rowCount ?? 0;
    // The look writer's budget (agents/look-writer.ts): each owner's day is a person's counter; the site's own (`site`) is a fuse, left.
    rows += (await t.query("delete from look_days where day >= $1::date and scope <> 'site'", [day])).rowCount ?? 0;
    await t.query("delete from allowance_reminders where day >= $1::date and threshold in ('warn', 'empty')", [day]);
    await t.query("update accounting_fresh_days set removed = $2 where day = $1::date", [day, rows]);
    return { rows, already: null };
  });
}

/** What the owner's memory allowance (paid by the site, `MEMORY.freeDailyPoints`) has used on the current site day (0 if nothing). */
export async function memoryUsedToday(q: Queryable, ownerId: string, now: Date, timezone: string): Promise<bigint> {
  const { rows } = await q.query<{ used_micro: string }>(
    "select used_micro::text from memory_usage where owner_id = $1 and day = $2::date",
    [ownerId, siteDay(now, timezone)],
  );
  return rows[0] ? BigInt(rows[0].used_micro) : 0n;
}
