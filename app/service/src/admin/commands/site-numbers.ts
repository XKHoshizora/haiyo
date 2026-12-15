import { z } from "zod";
import { formatPoints, nextSiteMidnight, siteDay } from "../../accounts/store.ts";
import type { Tx } from "../../db.ts";
import { lockSetting } from "../../site-models.ts";
import {
  deployedNumber,
  entrySchema,
  inRange,
  isPending,
  nextDay,
  SITE_NUMBER_NAMES,
  SITE_NUMBER_RULES,
  SITE_NUMBERS,
  storedOn,
  typedTwice,
  writeSiteNumber,
  type SiteNumberEntry,
  type SiteNumberName,
} from "../../site-numbers.ts";
import { canonical, REASON_CATEGORIES } from "../audit.ts";
import { CommandRefused, type Command, type CommandContext } from "../registry.ts";

/**
 * 每日额度 (docs/design/2026-12-16-free-allowance.md §4; src/site-numbers.ts): two commands, the owner's alone (`site.numbers`), with a
 * fresh factor proof (`money`: they change what people get and pay), on the dispatcher's transaction:
 * - `siteNumber.set {name, expected, value, again?}`: `value` (micro-points) becomes the number — a daily amount from the next site day
 *   (today's stays for everybody), a price at once (a reply keeps the price it was admitted at). Refused `site_number_out_of_range`
 *   outside the number's range (whole points for a daily amount); `site_number_again` when the change is more than threefold either way
 *   (or from or to 0) and `again` is not the same value typed a second time.
 * - `siteNumber.clear {name, expected}`: one step back toward the deployment — a daily change not in effect yet is withdrawn (today's
 *   value stays as it is); otherwise the deployment's value comes back, a daily amount from the next site day, a price at once.
 * `expected` is the number's entry as the page opened it (null: none). Under the ONE lock on the setting's name the committed entry is read;
 * one that is not `expected` any more (another tab, another operator) refuses `site_number_changed` (「别人刚改过，请重新打开」) and changes
 * nothing. Only that number's entry changes. After the commit the running app's numbers are published from what is committed.
 *
 * The audit row names the number (`number:<name>`) and holds the value in effect today before (`before`), the value the change leads to
 * (`after`) and the site day that is in effect from (`from`: today for a price, tomorrow for a daily amount); the receipt holds the same
 * in points, with what kind of step it was (`set`, `withdraw`, `restore`) — the page's list of changes is read from the receipts.
 */

const name = z.enum(SITE_NUMBER_NAMES);
/** A value as the commands take one: whole micro-points, 0 or more, that a JS number holds exactly (the range is the command's own check). */
const micro = z.number().refine((n) => Number.isSafeInteger(n) && n >= 0, "whole micro-points, 0 or more");

/** The number's deployment value, or the refusal: a picture's price only while the deployment prices pictures (else they are off). */
function deployed(ctx: CommandContext, n: SiteNumberName): bigint {
  const value = deployedNumber(ctx.config, n);
  if (value === null) throw new CommandRefused(400, "site_number_unknown");
  return value;
}

/** Under the setting's lock, the committed entry of `n`, held to what the page opened (see the head). */
async function committed(t: Tx, n: SiteNumberName, expected: SiteNumberEntry | null): Promise<SiteNumberEntry | null> {
  await lockSetting(t, SITE_NUMBERS);
  // An entry this build cannot read refuses (as 站点模型's): the owner's next edit must never silently replace what is stored.
  const { rows } = await t.query<{ object: boolean; present: boolean; entry: unknown }>(
    "select jsonb_typeof(value) = 'object' as object, value ? $2::text as present, value -> $2::text as entry from site_settings where name = $1",
    [SITE_NUMBERS, n],
  );
  const row = rows[0];
  const parsed = row?.present ? entrySchema.safeParse(row.entry) : null;
  if ((row && !row.object) || (parsed && !parsed.success)) throw new CommandRefused(409, "site_number_changed");
  const entry = parsed?.data ?? null;
  if (canonical(entry) !== canonical(expected)) throw new CommandRefused(409, "site_number_changed");
  return entry;
}

/** An entry in effect with `value` (null: none — the deployment's). */
const settled = (value: number | null): SiteNumberEntry | null => (value === null ? null : { value });

/** What a step leads to, as the receipt and the audit row hold it. */
interface Step {
  kind: "set" | "withdraw" | "restore";
  entry: SiteNumberEntry | null;
  /** In effect today, before the step (micro-points). */
  before: bigint;
  /** What the step leads to (micro-points), from `from` on. */
  after: bigint;
  /** The site day `after` is in effect from: today (at once) or tomorrow (the next reset). */
  from: string;
}

/** The receipt and the audit fields of `step` on `n`, and the after-commit publish. */
function done(ctx: CommandContext, n: SiteNumberName, step: Step, wrote: boolean, now: Date) {
  if (wrote) {
    ctx.afterCommit(async () => {
      await ctx.services?.siteNumbers?.publish();
    });
  }
  const ref = `number:${n}`;
  const pending = step.from !== siteDay(now, ctx.config.siteTimezone);
  return {
    result: {
      name: n,
      kind: step.kind,
      before: formatPoints(step.before),
      after: formatPoints(step.after),
      from: step.from,
      // When it takes effect, as an instant: the next reset for a daily amount; null at once.
      at: pending ? nextSiteMidnight(now, ctx.config.siteTimezone).toISOString() : null,
      entry: step.entry,
    },
    targetIds: [ref],
    fields: { before: step.before.toString(), after: step.after.toString(), from: step.from },
  };
}

const AUDIT = { before: "micro", after: "micro", from: "day" } as const;

export const siteNumberSet: Command<{ name: SiteNumberName; expected: SiteNumberEntry | null; value: number; again?: number }> = {
  name: "siteNumber.set",
  permission: "site.numbers",
  danger: "money",
  input: z.strictObject({ name, expected: entrySchema.nullable(), value: micro, again: micro.optional() }),
  reasons: REASON_CATEGORIES,
  target: (input) => `number:${input.name}`,
  audit: AUDIT,
  async run(t, ctx, input) {
    const n = input.name;
    const rule = SITE_NUMBER_RULES[n];
    const base = deployed(ctx, n);
    const value = BigInt(input.value);
    if (!inRange(n, value)) {
      throw new CommandRefused(400, "site_number_out_of_range", { min: String(rule.minPoints), max: String(rule.maxPoints), whole: String(rule.kind === "daily") });
    }
    const entry = await committed(t, n, input.expected);
    const now = new Date();
    const today = siteDay(now, ctx.config.siteTimezone);
    const stored = storedOn(entry, today);
    const before = stored === null ? base : BigInt(stored);
    // A slip of a digit is caught by asking for the number again (the page asks before sending; the service holds to it).
    if (typedTwice(before, value) && input.again !== input.value) throw new CommandRefused(400, "site_number_again");
    let next: SiteNumberEntry | null;
    let from = today;
    if (rule.kind === "price") next = { value: input.value };
    // Today's own value typed: nothing changes, today or after — a change waiting for the next reset is dropped.
    else if (value === before) next = settled(stored);
    else {
      // From the next reset; today stays what it is for everybody (`earlier`), and until then the change can be taken back.
      from = nextDay(now, ctx.config.siteTimezone);
      next = { value: input.value, from, earlier: stored };
    }
    await writeSiteNumber(t, n, next, await ctx.auditId());
    return done(ctx, n, { kind: "set", entry: next, before, after: value, from }, true, now);
  },
};

export const siteNumberClear: Command<{ name: SiteNumberName; expected: SiteNumberEntry | null }> = {
  name: "siteNumber.clear",
  permission: "site.numbers",
  danger: "money",
  input: z.strictObject({ name, expected: entrySchema.nullable() }),
  reasons: REASON_CATEGORIES,
  target: (input) => `number:${input.name}`,
  audit: AUDIT,
  async run(t, ctx, input) {
    const n = input.name;
    const base = deployed(ctx, n);
    const entry = await committed(t, n, input.expected);
    const now = new Date();
    const today = siteDay(now, ctx.config.siteTimezone);
    const stored = storedOn(entry, today);
    const before = stored === null ? base : BigInt(stored);
    const of = (v: number | null): bigint => (v === null ? base : BigInt(v));
    let step: Step;
    if (entry === null) step = { kind: "restore", entry: null, before, after: base, from: today };
    else if (isPending(entry, today)) {
      // A change not in effect yet: withdrawn — what is in effect today stays, from today on.
      step = { kind: "withdraw", entry: settled(entry.earlier), before: of(entry.value), after: before, from: today };
    } else if (SITE_NUMBER_RULES[n].kind === "price" || stored === null) {
      step = { kind: "restore", entry: null, before, after: base, from: today };
    } else {
      // A daily amount in effect: the deployment's from the next reset, which can be taken back until then.
      const from = nextDay(now, ctx.config.siteTimezone);
      step = { kind: "restore", entry: { value: null, from, earlier: stored }, before, after: base, from };
    }
    const wrote = entry !== null;
    if (wrote) await writeSiteNumber(t, n, step.entry, await ctx.auditId());
    return done(ctx, n, step, wrote, now);
  },
};

