import type { FastifyRequest } from "fastify";
import type { Queryable } from "../db.ts";

/**
 * A person's time zone (task TZ; the owner's decision of 2026-12-07: "System time uses standard universal time; users are all over the
 * world; what each user sees is in their local time"). Every stored time is an instant; the accounting day is `SITE_TIMEZONE`'s (UTC by
 * default, accounts/store.ts `siteDay`); what a PERSON reads or hears — what an Agent is told "now" is when it answers them, the dates its
 * tools give, a reset time written into a whisper — is in that person's zone, `accounts.time_zone` (migration 090).
 *
 * Known without asking: the web sends its IANA zone (`Intl.DateTimeFormat().resolvedOptions().timeZone`) in `X-Time-Zone` on the calls a
 * signed-in client makes at start and at each (re)connection (`GET /api/me`, `GET /api/sync`), and the account keeps it when it is a real
 * name and differs (a traveller). Never a setting. Not known (no client said one, or a schema without the column): UTC.
 *
 * A zone is never logged, with a name, a text or anything else.
 */

/** The header the web carries the browser's zone in (app/web/src/api/http.js). */
export const TIME_ZONE_HEADER = "x-time-zone";

/** What is read for a person whose zone is not known. */
export const UNKNOWN_ZONE = "UTC";

/** The longest name kept (the IANA names are far shorter; the column's check says the same). */
const ZONE_MAX = 64;
/** The characters an IANA name is written in. */
const ZONE_CHARS = /^[A-Za-z][A-Za-z0-9_+\-/]*$/;

/** Postgres' `undefined_column`: this code on a schema before 090 (its Down taken, or an older migration's test). */
const UNDEFINED_COLUMN = "42703";

/** `v` as an IANA zone name in its canonical spelling, when it is one this runtime knows; else null. */
export function ianaZone(v: unknown): string | null {
  if (typeof v !== "string" || v.length === 0 || v.length > ZONE_MAX || !ZONE_CHARS.test(v)) return null;
  try {
    const canonical = new Intl.DateTimeFormat("en-US", { timeZone: v }).resolvedOptions().timeZone;
    return ZONE_CHARS.test(canonical) && canonical.length <= ZONE_MAX ? canonical : null;
  } catch {
    return null;
  }
}

/**
 * The instant `at` as the web writes a date (`M月D日 HH:MM`, app/web/src/data/errorTexts.js `resetTimeText`) on the clock of `timeZone`:
 * how a reset is written for a person to read (a whisper, metering/reminders.ts) or for an Agent to tell (agents/tools/ask.ts) — never
 * "明天", which is a different day for each person and goes stale.
 */
export function dateWords(at: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return `${Number(parts.month)}月${Number(parts.day)}日 ${parts.hour}:${parts.minute}`;
}

/** The stored zone of each of `ids` (people); UTC for one not known. Read on `q` (a run's transaction, a snapshot, the pool). */
export async function personZones(q: Queryable, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>(ids.map((id) => [id, UNKNOWN_ZONE]));
  if (ids.length === 0) return out;
  let rows: Array<{ principal_id: string; time_zone: string | null }>;
  try {
    rows = (await q.query<{ principal_id: string; time_zone: string | null }>("select principal_id, time_zone from accounts where principal_id = any($1::uuid[])", [[...new Set(ids)]])).rows;
  } catch (err) {
    if ((err as { code?: string }).code === UNDEFINED_COLUMN) return out;
    throw err;
  }
  // A name this runtime does not know (stored by a newer one, say) is no zone either.
  for (const r of rows) out.set(r.principal_id, ianaZone(r.time_zone) ?? UNKNOWN_ZONE);
  return out;
}

/** The person's zone (`personZones` of one). */
export async function personZone(q: Queryable, id: string): Promise<string> {
  return (await personZones(q, [id])).get(id) ?? UNKNOWN_ZONE;
}

/**
 * Keeps the zone the caller's client said (`X-Time-Zone`), when it is a real name and not what is stored: one statement, which writes
 * nothing when it is the same (the row is not touched) and makes the settings row as the other settings do. Best effort: a client that said
 * nothing or something invalid changes nothing, and a failure here never fails the request it rides on (it is not logged: nothing of it
 * may name the zone).
 */
export async function noteTimeZone(q: Queryable, req: FastifyRequest, principalId: string): Promise<void> {
  const said = req.headers[TIME_ZONE_HEADER];
  const zone = ianaZone(Array.isArray(said) ? said[0] : said);
  if (zone === null) return;
  try {
    await q.query(
      `insert into accounts (principal_id, time_zone) values ($1, $2)
       on conflict (principal_id) do update set time_zone = excluded.time_zone where accounts.time_zone is distinct from excluded.time_zone`,
      [principalId, zone],
    );
  } catch {
    // (A schema without the column, a busy database: the next start or connection says it again.)
  }
}
