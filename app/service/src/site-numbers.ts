import { z } from "zod";
import { addDays, MICRO_PER_POINT, siteDay } from "./accounts/store.ts";
import type { Config } from "./config.ts";
import type { Queryable } from "./db.ts";

/**
 * 每日额度 (docs/design/2026-12-16-free-allowance.md §4): the numbers of what is free each day and of two prices, changed in the back
 * office the way 站点模型 changes a model (src/site-models.ts) — an override in the database, else what the deployment says; 恢复 goes
 * back to the deployment's. The numbers (`SITE_NUMBER_NAMES`), each in micro-points as the service counts them:
 * - `freeDaily`: a person's free points a day (`FREE_DAILY_POINTS`, `config.freeDailyMicro`);
 * - `othersDaily`: what others may use of an owner's Agents a day unless the owner set a number of their own (`OTHERS.pointsPerDay`);
 * - `memoryDaily`: what the site pays a day for an owner's memory calls (`MEMORY.freeDailyPoints`);
 * - `searchPrice`: what one web search costs its owner (`TOOLS.web.pointsMicroPerSearch`);
 * - `picturePrice`: what one picture costs its owner (`IMAGES.model.pointsMicro`) — only while the deployment prices pictures at all.
 * (The operators' warning amount a day joins this list with its own lane: a `kind` of its own, its deployment value, its range.)
 *
 * When a change takes effect, by kind:
 * - a DAILY amount changes at the next reset of the accounting day (`SITE_TIMEZONE`'s midnight): nobody's today moves, and until then
 *   the change can be taken back (`siteNumber.clear` withdraws it). 恢复 of a daily amount waits for the next reset too;
 * - a PRICE changes at once for every reply that starts after it; a reply keeps the prices it was admitted at (`agent_runs`'s
 *   `search_price_micro` and `picture_price_micro`, migration 147; metering/admit.ts `admitRun`), as it keeps its model's.
 *
 * Kept in ONE row of `site_settings` (migration 124), `name = 'site_numbers'`: a JSON object from a number's name to its entry —
 * `{value}` (in effect, the back office's), or `{value, from, earlier}` (from the site day `from` on `value`, before it `earlier`; a null
 * value is the deployment's). A name with no entry is the deployment's. Written only by the two commands of the back office
 * (src/admin/commands/site-numbers.ts) under the setting's one lock.
 *
 * EVERY reader in the service asks `siteNumber` (no other code reads the deployment's values of these numbers: tests/site-numbers.test.ts
 * holds the source to that). It reads `config.siteNumbers`, the entries published on the app's one shared configuration (one replica, as
 * `config.siteModels`): `publishSiteNumbers` replaces them with what is COMMITTED — at start, after a command's commit, at the page's
 * read — so a running server has a change at once, and a reply pays no statement for it.
 */

/** The declared name of the setting. */
export const SITE_NUMBERS = "site_numbers";

export const SITE_NUMBER_NAMES = ["freeDaily", "othersDaily", "memoryDaily", "searchPrice", "picturePrice"] as const;
export type SiteNumberName = (typeof SITE_NUMBER_NAMES)[number];
export type DailyName = "freeDaily" | "othersDaily" | "memoryDaily";

/** What a number is: a daily amount (whole points, changed at the next reset) or a price (points with decimals, changed at once). */
export type SiteNumberKind = "daily" | "price";

/**
 * Each number's kind and what the back office may set it to, in points: outside it a typing error is refused (the design's ranges; the
 * others' part is still the number of points it is today, so its range is in points too). The deployment's own value may lie outside.
 * A person's free amount goes to twice the largest one in use (5 000 on the acceptance site), so a digit too many there is refused, and
 * one on a smaller amount is asked for twice (`TYPED_TWICE_FACTOR`).
 */
export const SITE_NUMBER_RULES: Readonly<Record<SiteNumberName, { kind: SiteNumberKind; minPoints: number; maxPoints: number }>> = {
  freeDaily: { kind: "daily", minPoints: 50, maxPoints: 10_000 },
  othersDaily: { kind: "daily", minPoints: 10, maxPoints: 2000 },
  memoryDaily: { kind: "daily", minPoints: 0, maxPoints: 200 },
  searchPrice: { kind: "price", minPoints: 0, maxPoints: 100 },
  picturePrice: { kind: "price", minPoints: 0, maxPoints: 500 },
};

/** A change past this factor either way (or from or to 0) is typed twice (`siteNumber.set`'s `again`). */
export const TYPED_TWICE_FACTOR = 3n;

/** A stored amount: whole micro-points, 0 or more, that a JS number holds exactly. */
const micro = z.number().refine((n) => Number.isSafeInteger(n) && n >= 0, "whole micro-points, 0 or more");
const day = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);

/**
 * One number's entry: in effect (`{value}`), or scheduled (`{value, from, earlier}`: `value` from the site day `from` on, `earlier` before
 * it; null is the deployment's value). Only a daily amount is ever scheduled.
 */
export const entrySchema = z.union([z.strictObject({ value: micro }), z.strictObject({ value: micro.nullable(), from: day, earlier: micro.nullable() })]);
export type SiteNumberEntry = z.infer<typeof entrySchema>;
/** Name → entry. */
export type SiteNumbers = Readonly<Partial<Record<SiteNumberName, SiteNumberEntry>>>;

type Log = { warn(details: Record<string, unknown>, msg: string): void };

export const isSiteNumberName = (name: unknown): name is SiteNumberName => typeof name === "string" && (SITE_NUMBER_NAMES as readonly string[]).includes(name);

/** The entry of `name`, or null. */
export const entryOf = (numbers: SiteNumbers | undefined, name: SiteNumberName): SiteNumberEntry | null => (numbers !== undefined && Object.hasOwn(numbers, name) ? numbers[name]! : null);

/** Whether `entry` waits for a site day after `today` (a change not in effect yet, which can still be taken back). */
export const isPending = (entry: SiteNumberEntry | null, today: string): entry is SiteNumberEntry & { from: string; earlier: number | null } =>
  entry !== null && "from" in entry && today < entry.from;

/** What `entry` stores for the site day `day` (null: the deployment's). A price's entry has no `from`: in effect whatever the day. */
export function storedOn(entry: SiteNumberEntry | null, day: string | undefined): number | null {
  if (entry === null) return null;
  if (!("from" in entry) || day === undefined || day >= entry.from) return entry.value;
  return entry.earlier;
}

/**
 * `entry` as one the back office could have written for `name`, or null: the schema's shape, a price never scheduled, every value in the
 * number's range (`inRange`: whole points for a daily amount), and a first day that is a day of the calendar. What is read from the
 * database (`parseSiteNumbers`) and what a command finds under its lock (src/admin/commands/site-numbers.ts) are held to it alike, so a hand
 * edit or a later code change can never put a number the page would refuse in front of people.
 */
export function readableEntry(name: SiteNumberName, entry: unknown): SiteNumberEntry | null {
  const parsed = entrySchema.safeParse(entry);
  if (!parsed.success) return null;
  const e = parsed.data;
  const fits = (v: number | null) => v === null || inRange(name, BigInt(v));
  if (!("from" in e)) return fits(e.value) ? e : null;
  if (SITE_NUMBER_RULES[name].kind === "price" || addDays(e.from, 0) !== e.from) return null;
  return fits(e.value) && fits(e.earlier) ? e : null;
}

/**
 * The stored value as entries: each one `readableEntry` takes, of a declared name. An entry it does not take is left out — that number is
 * the deployment's — and one line says which.
 */
export function parseSiteNumbers(value: unknown, log?: Log): SiteNumbers {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    log?.warn({ metric: "site_numbers_unreadable" }, "每日额度: the stored numbers are not an object; the deployment's are used");
    return {};
  }
  const kept: Array<[SiteNumberName, SiteNumberEntry]> = [];
  for (const [name, entry] of Object.entries(value)) {
    const readable = isSiteNumberName(name) ? readableEntry(name, entry) : null;
    if (isSiteNumberName(name) && readable !== null) kept.push([name, readable]);
    else log?.warn({ metric: "site_number_unreadable", name: isSiteNumberName(name) ? name : "unknown" }, "每日额度: a stored number is not readable; it is the deployment's");
  }
  return Object.fromEntries(kept);
}

/** What `siteNumber` reads of the configuration for each number (its deployment value), beside the published entries. */
interface Needs {
  freeDaily: Pick<Config, "freeDailyMicro">;
  othersDaily: Pick<Config, "others">;
  memoryDaily: Pick<Config, "memory">;
  searchPrice: Pick<Config, "tools">;
  picturePrice: Partial<Pick<Config, "images">>;
}
type Published = Partial<Pick<Config, "siteNumbers">>;
type AnyNeeds = Partial<Needs[SiteNumberName]> & Partial<Pick<Config, "freeDailyMicro" | "others" | "memory" | "tools" | "images">>;

/** The deployment's value of `name` in micro-points; null for a picture while the deployment prices none (pictures are then off). */
export function deployedNumber(config: AnyNeeds, name: SiteNumberName): bigint | null {
  switch (name) {
    case "freeDaily":
      return config.freeDailyMicro!;
    case "othersDaily":
      return BigInt(config.others!.pointsPerDay) * MICRO_PER_POINT;
    case "memoryDaily":
      return BigInt(config.memory!.freeDailyPoints) * MICRO_PER_POINT;
    case "searchPrice":
      return BigInt(config.tools!.web.pointsMicroPerSearch);
    case "picturePrice": {
      const points = config.images?.model.pointsMicro ?? null;
      return points === null ? null : BigInt(points);
    }
  }
}

/**
 * THE reader of these numbers, in micro-points: a daily amount for the site day `day` (the day the caller counts in), a price as it is
 * now — the back office's entry where there is one (`config.siteNumbers`), else the deployment's. A picture's price is null while the
 * deployment prices no picture, whatever is stored.
 */
export function siteNumber<N extends DailyName>(config: Needs[N] & Published, name: N, day: string): bigint;
export function siteNumber(config: Needs["searchPrice"] & Published, name: "searchPrice"): bigint;
export function siteNumber(config: Needs["picturePrice"] & Published, name: "picturePrice"): bigint | null;
export function siteNumber(config: AnyNeeds & Published, name: SiteNumberName, day?: string): bigint | null {
  const deployed = deployedNumber(config, name);
  if (deployed === null) return null;
  const stored = storedOn(entryOf(config.siteNumbers, name), day);
  return stored === null ? deployed : BigInt(stored);
}

/**
 * The first site day a daily change made at `now` takes effect on: the next one by the calendar — never by an instant, which a zone whose
 * clock jumps over midnight would place on the same day.
 */
export const nextDay = (now: Date, timeZone: string): string => addDays(siteDay(now, timeZone), 1);

/**
 * How many web searches one reply may make (the controller's ruling of 2026-12-16): the search price never changes a ceiling. The room
 * the deployment gives a reply for searches — its bound (`TOOLS.maxPoints`) over its own price of one (`TOOLS.web.pointsMicroPerSearch`),
 * at least one — is read as a NUMBER of searches, which a reply may make whatever the back office sets the price to; each is charged at
 * the price the reply was admitted at. A deployment price of 0 sets no number (the tool's own `TOOLS.web.perReply` still does).
 */
export function searchRoom(config: Pick<Config, "tools">): number {
  const deployed = BigInt(config.tools.web.pointsMicroPerSearch);
  if (deployed === 0n) return Number.POSITIVE_INFINITY;
  const room = (BigInt(config.tools.maxPoints) * MICRO_PER_POINT) / deployed;
  return room < 1n ? 1 : Number(room);
}

/**
 * What a reply's `searches` searches, charged `chargedMicro` together, take of its bound between two rounds (agents/port-impl.ts
 * `extend`): what they were charged, at most the deployment's price each — a dearer search takes no more of the bound than the
 * deployment's would, so the price changes no ceiling; a reply without searches is untouched.
 */
export function searchesAgainstBound(config: Pick<Config, "tools">, searches: number, chargedMicro: bigint): bigint {
  const nominal = BigInt(searches) * BigInt(config.tools.web.pointsMicroPerSearch);
  return chargedMicro < nominal ? chargedMicro : nominal;
}

/** The stored entries; none when there is no row, or no table yet (a schema from before migration 124). */
export async function readSiteNumbers(q: Queryable, log?: Log): Promise<SiteNumbers> {
  try {
    const { rows } = await q.query<{ value: unknown }>("select value from site_settings where name = $1", [SITE_NUMBERS]);
    return rows[0] === undefined ? {} : parseSiteNumbers(rows[0].value, log);
  } catch (err) {
    if ((err as { code?: string }).code === "42P01") return {};
    throw err;
  }
}

/** Each configuration's republish in progress: the next one waits for it. */
const publishing = new WeakMap<object, Promise<unknown>>();

/**
 * Replaces `config.siteNumbers` with what is committed and returns it: at start, after a command's commit, at the page's read. One after
 * another per configuration, so a read that began before a commit never lands after the one that read it (as site-config.ts `publishSite`).
 */
export function publishSiteNumbers(q: Queryable, config: Pick<Config, "siteNumbers">, log?: Log): Promise<SiteNumbers> {
  const before = publishing.get(config) ?? Promise.resolve();
  const next = before
    .catch(() => {})
    .then(async () => {
      const numbers = await readSiteNumbers(q, log);
      config.siteNumbers = numbers;
      return numbers;
    });
  publishing.set(config, next);
  return next;
}

/** How long after a failed publication the next attempt is made, doubling up to the last; then every last. */
export const REPUBLISH_DELAYS_MS = [1000, 2000, 5000, 15_000, 60_000] as const;

/**
 * `publishSiteNumbers` after a command's commit: should it fail (the database busy a moment), it is tried again after
 * `REPUBLISH_DELAYS_MS`, until one succeeds — the committed change reaches this running process without a restart or a page read.
 * Resolves with the first attempt's outcome (a failure is logged once, not thrown: the change itself is committed).
 */
export async function republishSiteNumbers(
  q: Queryable,
  config: Pick<Config, "siteNumbers">,
  log: Log & { error(details: Record<string, unknown>, msg: string): void },
  delays: readonly number[] = REPUBLISH_DELAYS_MS,
): Promise<void> {
  const attempt = async (n: number): Promise<void> => {
    try {
      await publishSiteNumbers(q, config, log);
      if (n > 0) log.warn({ metric: "site_numbers_republished", attempts: n + 1 }, "每日额度: the numbers were published on a later attempt");
    } catch (err) {
      if (n === 0) log.error({ metric: "site_numbers_publish_failed", code: (err as { code?: string } | null)?.code ?? null }, "每日额度: the committed numbers could not be published yet; trying again");
      const timer = setTimeout(() => void attempt(n + 1), delays[Math.min(n, delays.length - 1)]);
      timer.unref?.();
    }
  };
  await attempt(0);
}

/**
 * Under the setting's lock (src/site-models.ts `lockSetting`), the entry of `name` replaced by `entry` (null: removed) in the stored object,
 * touching no other name — an entry this build cannot read stays as it is. The row goes with its last name.
 */
export async function writeSiteNumber(q: Queryable, name: SiteNumberName, entry: SiteNumberEntry | null, auditId: string): Promise<void> {
  if (entry === null) {
    const removed = await q.query("delete from site_settings where name = $1 and value - $2::text = '{}'::jsonb", [SITE_NUMBERS, name]);
    if (!removed.rowCount) await q.query("update site_settings set value = value - $2::text, updated_at = now(), audit_id = $3 where name = $1", [SITE_NUMBERS, name, auditId]);
    return;
  }
  await q.query(
    `insert into site_settings (name, value, updated_at, audit_id) values ($1, $2::jsonb, now(), $3)
     on conflict (name) do update set value = site_settings.value || excluded.value, updated_at = excluded.updated_at, audit_id = excluded.audit_id`,
    [SITE_NUMBERS, JSON.stringify({ [name]: entry }), auditId],
  );
}

/** Whether going from `before` to `after` is more than threefold either way, or from or to 0 (a change that is typed twice). */
export function typedTwice(before: bigint, after: bigint): boolean {
  if (before === after) return false;
  if (before === 0n || after === 0n) return true;
  return after > before * TYPED_TWICE_FACTOR || before > after * TYPED_TWICE_FACTOR;
}

/** Whether `value` (micro-points) is one the back office may set `name` to: within its range, and whole points for a daily amount. */
export function inRange(name: SiteNumberName, value: bigint): boolean {
  const rule = SITE_NUMBER_RULES[name];
  if (value < BigInt(rule.minPoints) * MICRO_PER_POINT || value > BigInt(rule.maxPoints) * MICRO_PER_POINT) return false;
  return rule.kind === "price" || value % MICRO_PER_POINT === 0n;
}
