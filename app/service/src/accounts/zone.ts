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

const formats = new Map<string, Intl.DateTimeFormat>();

/**
 * `new Intl.DateTimeFormat(locale, options)`, made once for each zone and shape. Making one costs over ten times what using it does,
 * a few tenths of a millisecond with everybody waiting, and a reply asks for the date of every message it reads. A formatter holds nothing of
 * whom it was made for; past 200 of them (a zone has a handful of shapes) all are dropped and made again as they are asked for.
 */
export function zoneFormat(locale: string, options: Intl.DateTimeFormatOptions & { timeZone: string }): Intl.DateTimeFormat {
  const key = `${locale} ${JSON.stringify(options)}`;
  let format = formats.get(key);
  if (format === undefined) {
    if (formats.size >= 200) formats.clear();
    formats.set(key, (format = new Intl.DateTimeFormat(locale, options)));
  }
  return format;
}

/**
 * The instant `at` as the web writes a date (`M月D日 HH:MM`, app/web/src/data/errorTexts.js `resetTimeText`) on the clock of `timeZone`:
 * how a reset is written for a person to read (a whisper, metering/reminders.ts) or for an Agent to tell (agents/tools/ask.ts) — never
 * "明天", which is a different day for each person and goes stale.
 */
export function dateWords(at: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    zoneFormat("en-US", { timeZone, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return `${Number(parts.month)}月${Number(parts.day)}日 ${parts.hour}:${parts.minute}`;
}

/**
 * The stored zone of each of `ids` (people); UTC for one not known. Read on `q` (a run's transaction, a snapshot, the pool). The column is
 * read out of the row's JSON (`to_jsonb(a) ->> 'time_zone'`, as port-impl.ts `RUN_STATE` reads it): on a schema without it (090's Down
 * taken, an older migration's test) that is null — UTC — and never an error, which inside a caller's transaction would leave it aborted.
 */
export async function personZones(q: Queryable, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>(ids.map((id) => [id, UNKNOWN_ZONE]));
  if (ids.length === 0) return out;
  const { rows } = await q.query<{ principal_id: string; time_zone: string | null }>(
    "select a.principal_id, to_jsonb(a) ->> 'time_zone' as time_zone from accounts a where a.principal_id = any($1::uuid[])",
    [[...new Set(ids)]],
  );
  // A name this runtime does not know (stored by a newer one, say) is no zone either.
  for (const r of rows) out.set(r.principal_id, ianaZone(r.time_zone) ?? UNKNOWN_ZONE);
  return out;
}

/** The person's zone (`personZones` of one). */
export async function personZone(q: Queryable, id: string): Promise<string> {
  return (await personZones(q, [id])).get(id) ?? UNKNOWN_ZONE;
}

/** The zone the caller's client says it is in, when it says a real one. */
export function saidZone(req: FastifyRequest): string | null {
  const said = req.headers[TIME_ZONE_HEADER];
  return ianaZone(Array.isArray(said) ? said[0] : said);
}

/**
 * Keeps the zone the caller's client said (`X-Time-Zone`), when it is a real name and not what is stored: one statement — an update where
 * it differs, else an insert where there is no settings row yet (made as the other settings make it). The same zone again (every start)
 * writes nothing and takes no lock: an update whose condition fails locks no row, and the insert is not tried while the row exists — so a
 * start never waits on a transaction holding the account row (a settlement's). (An upsert's `on conflict do update … where` locks the row
 * even when its condition fails.) Best effort: a client that said nothing or something invalid changes nothing, a settings row made by
 * another between the read and the insert leaves the zone to the next start, and a failure here never fails the request it rides on (it is
 * not logged: nothing of it may name the zone). A caller that has read what is stored gives it (`stored`): the same again asks nothing.
 */
export async function noteTimeZone(q: Queryable, req: FastifyRequest, principalId: string, stored: string | null = null): Promise<void> {
  const zone = saidZone(req);
  if (zone === null || zone === stored) return;
  try {
    await q.query(
      `with changed as (update accounts set time_zone = $2::text where principal_id = $1::uuid and time_zone is distinct from $2::text returning 1)
       insert into accounts (principal_id, time_zone)
       select $1::uuid, $2::text where not exists (select 1 from accounts where principal_id = $1::uuid)
       on conflict (principal_id) do nothing`,
      [principalId, zone],
    );
  } catch {
    // (A schema without the column, a busy database: the next start or connection says it again.)
  }
}
