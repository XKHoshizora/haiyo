import type { Db, Queryable, Tx } from "../db.ts";
import { writeAudit, type AuditRow, type OtherAction } from "./audit.ts";
import type { Role } from "./permissions.ts";
import { CommandRefused } from "./registry.ts";

/**
 * The ceiling per role and UTC day (docs/design/2026-12-07-admin-foundation.md §2g "Ceiling"), table `role_day_ceilings` (migration 091):
 * one shared record per role and UTC day — the most points that role may issue that day, and what it has issued. Gross issuance (every
 * points-adding manual entry: a grant, the reversal of a take-back) is charged to it atomically in the command's transaction; a
 * reversal of a grant or a role change never refills it. The owner types the number for each granting role, the owner role included;
 * none (null) means the role cannot grant. "Nobody changes their own role or ceiling" (§2d): so the number is set by maintenance
 * (`setCeiling`, with the database owner credential), never by a command of the role it limits. A day's row takes the role's latest
 * number when it is first needed; a number set today holds from now and for the days after, until set again.
 *
 * Its lock comes after the person's account (every caller holds `lockAccount` / `lockPots` first): two commands of one role each lock
 * their person, then this row — one order, no cycle.
 */

/** The UTC day on the database's clock (the transaction's start: one day for the whole command). */
const TODAY = "(now() at time zone 'UTC')::date";

/** Today's UTC day (`YYYY-MM-DD`) on the database's clock: a money command's accounting day. */
export async function utcToday(q: Queryable): Promise<string> {
  return (await q.query<{ day: string }>(`select ${TODAY}::text as day`)).rows[0]!.day;
}

/** Makes the role's row of today if there is none, its number carried from the role's latest earlier day. */
async function ensureToday(q: Queryable, role: Role): Promise<void> {
  await q.query(
    `insert into role_day_ceilings (role, day, ceiling_micro)
     values ($1, ${TODAY}, (select ceiling_micro from role_day_ceilings where role = $1 and day < ${TODAY} order by day desc limit 1))
     on conflict (role, day) do nothing`,
    [role],
  );
}

export interface CeilingToday {
  /** The UTC day, `YYYY-MM-DD`. */
  day: string;
  issuedMicro: bigint;
  /** Null: the role cannot grant. */
  ceilingMicro: bigint | null;
  /** What may still be issued today (0 when it cannot grant). */
  leftMicro: bigint;
}

const leftOf = (issued: bigint, ceiling: bigint | null): bigint => (ceiling === null || ceiling <= issued ? 0n : ceiling - issued);

/** The role's ceiling today, as the dialog shows it (「今天还能发放 {left} 点」). Read-only: no row is made. */
export async function ceilingToday(q: Queryable, role: Role): Promise<CeilingToday> {
  const { rows } = await q.query<{ day: string; issued: string | null; ceiling: string | null }>(
    `select ${TODAY}::text as day,
            (select issued_micro::text from role_day_ceilings where role = $1 and day = ${TODAY}) as issued,
            (select ceiling_micro::text from role_day_ceilings where role = $1 and day <= ${TODAY} order by day desc limit 1) as ceiling`,
    [role],
  );
  const r = rows[0]!;
  const issued = BigInt(r.issued ?? "0");
  const ceiling = r.ceiling === null ? null : BigInt(r.ceiling);
  return { day: r.day, issuedMicro: issued, ceilingMicro: ceiling, leftMicro: leftOf(issued, ceiling) };
}

/**
 * Charges `micro` (> 0) of gross issuance to `role`'s ceiling of today on `t`, under the row's lock: refused `over_ceiling` (409, with
 * `left`, what may still be issued) when it would pass the number, and `no_ceiling` (409, with `role`) when the role has none — that is
 * no day's doing, and waiting for tomorrow would not help. Returns the day charged.
 */
export async function chargeCeiling(t: Tx, role: Role, micro: bigint, formatLeft: (micro: bigint) => string): Promise<string> {
  if (micro <= 0n) throw new Error("only issuance is charged to a ceiling");
  await ensureToday(t, role);
  const { rows } = await t.query<{ day: string; issued: string; ceiling: string | null }>(
    `select day::text, issued_micro::text as issued, ceiling_micro::text as ceiling from role_day_ceilings where role = $1 and day = ${TODAY} for update`,
    [role],
  );
  const r = rows[0]!;
  const issued = BigInt(r.issued);
  const ceiling = r.ceiling === null ? null : BigInt(r.ceiling);
  if (ceiling === null) throw new CommandRefused(409, "no_ceiling", { role });
  if (issued + micro > ceiling) throw new CommandRefused(409, "over_ceiling", { left: formatLeft(leftOf(issued, ceiling)) });
  await t.query(`update role_day_ceilings set issued_micro = issued_micro + $2 where role = $1 and day = $3::date`, [role, micro.toString(), r.day]);
  return r.day;
}

/**
 * Sets `role`'s daily number (maintenance: the database owner credential — no role sets its own, §2d), from today on: `micro` points in
 * micro-points, or null (the role cannot grant). What today has issued stays counted. ONE transaction with its audit row (actor
 * `maintenance`, command `ceiling.set`, target `role:<role>`, fields `ceilingMicro` and `day`).
 */
export async function setCeiling(db: Pick<Db, "tx">, role: Role, micro: bigint | null): Promise<{ day: string; audit: AuditRow }> {
  if (micro !== null && micro < 0n) throw new Error("a ceiling is 0 or more");
  return db.tx(async (t) => {
    await ensureToday(t, role);
    const { rows } = await t.query<{ day: string }>(`update role_day_ceilings set ceiling_micro = $2 where role = $1 and day = ${TODAY} returning day::text`, [role, micro?.toString() ?? null]);
    const day = rows[0]!.day;
    const audit = await writeAudit(t, {
      operationId: null,
      actor: "maintenance",
      role: null,
      command: "ceiling.set" satisfies OtherAction,
      outcome: "ok",
      targetIds: [`role:${role}`],
      reasonCategory: null,
      caseRef: null,
      fields: { ceilingMicro: micro === null ? null : micro.toString(), day },
    });
    return { day, audit };
  });
}
