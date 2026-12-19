import { z } from "zod";
import { formatPoints, midnightAfter, siteDay } from "../../accounts/store.ts";
import type { Tx } from "../../db.ts";
import { lockSetting } from "../../site-models.ts";
import {
  deployedNumber,
  entrySchema,
  inRange,
  isPending,
  nextDay,
  readableEntry,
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
 * 每日额度 (docs/design/2026-12-16-free-allowance.md §4; src/site-numbers.ts). Only the owner (`site.numbers`) can change what people
 * get and pay. Both commands run in the dispatcher's transaction. Each is bound to what the page
 * showed: the number's entry (`expected`, null: none) and the site day it was shown on (`day`). Under the ONE lock on the setting's name
 * the committed entry is read; one that is not `expected` any more (another tab, another operator) refuses `site_number_changed`
 * (「别人刚改过，请重新打开」), and a page of another day — a reset came meanwhile, and with it what is waiting and what is in effect —
 * refuses `site_number_day_changed`; either changes nothing.
 * - `siteNumber.set {name, expected, day, value, again?}`: `value` (micro-points) becomes the number — a daily amount from the next site
 *   day (today's stays for everybody), a price at once (a reply keeps the price it was admitted at). Today's own value typed drops a
 *   change still waiting, and is listed as taken back. Refused `site_number_out_of_range` outside the number's range (whole points for a
 *   daily amount).
 * - `siteNumber.clear {name, expected, day, action, again?}`, two intentions the page names: `withdraw` (撤回) a change still waiting —
 *   today's value stays as it is; `restore` (恢复) the deployment's value — a daily amount from the next site day, a price at once. An
 *   action the entry does not offer that day (撤回 with nothing waiting, 恢复 with a change waiting or nothing to restore) refuses
 *   `site_number_changed`.
 * A change more than threefold either way (or from or to 0) — 恢复 included — is refused `site_number_again` unless `again` is the value it
 * leads to typed a second time. Only that number's entry changes. After the commit the running app's numbers are published from what is
 * committed, tried again until it succeeds.
 *
 * The audit row names the number (`number:<name>`) and holds the value in effect today before (`before`; for 撤回, the value that was
 * waiting), the value the step leads to (`after`) and the site day that is in effect from (`from`); the receipt holds the same in points,
 * with what kind of step it was (`set`, `withdraw`, `restore`) — the page's list of changes is read from the receipts.
 */

const name = z.enum(SITE_NUMBER_NAMES);
/** A value as the commands take one: whole micro-points, 0 or more, that a JS number holds exactly (the range is the command's own check). */
const micro = z.number().refine((n) => Number.isSafeInteger(n) && n >= 0, "whole micro-points, 0 or more");
/** The site day the page showed (`GET /api/admin/site-numbers` `today`). */
const day = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);

/** The number's deployment value, or the refusal: a picture's price only while the deployment prices pictures (else they are off). */
function deployed(ctx: CommandContext, n: SiteNumberName): bigint {
  const value = deployedNumber(ctx.config, n);
  if (value === null) throw new CommandRefused(400, "site_number_unknown");
  return value;
}

/**
 * Under the setting's lock, the committed entry of `n`, held to what the page showed (see the head): the entry it opened, on the site day
 * it was opened on — the moment and the day sampled once the lock is held (`now`, `today`), so a command that waited for it across a
 * midnight is told, never acted on a day the page did not show.
 */
async function committed(
  t: Tx,
  ctx: CommandContext,
  n: SiteNumberName,
  expected: SiteNumberEntry | null,
  shownOn: string,
): Promise<{ entry: SiteNumberEntry | null; now: Date; today: string }> {
  await lockSetting(t, SITE_NUMBERS);
  const now = new Date();
  const today = siteDay(now, ctx.config.siteTimezone);
  if (shownOn !== today) throw new CommandRefused(409, "site_number_day_changed");
  // An entry this build cannot read refuses (as 站点模型's): the owner's next edit must never silently replace what is stored.
  const { rows } = await t.query<{ object: boolean; present: boolean; entry: unknown }>(
    "select jsonb_typeof(value) = 'object' as object, value ? $2::text as present, value -> $2::text as entry from site_settings where name = $1",
    [SITE_NUMBERS, n],
  );
  const row = rows[0];
  const entry = row?.present ? readableEntry(n, row.entry) : null;
  if ((row && !row.object) || (row?.present && entry === null)) throw new CommandRefused(409, "site_number_changed");
  if (canonical(entry) !== canonical(expected)) throw new CommandRefused(409, "site_number_changed");
  return { entry, now, today };
}

/** An entry in effect with `value` (null: none — the deployment's). */
const settled = (value: number | null): SiteNumberEntry | null => (value === null ? null : { value });

/** A step from `before` to `after` more than threefold must be typed twice: `again` the value it leads to (the page asks for it). */
function typedAgain(before: bigint, after: bigint, again: number | undefined): void {
  if (typedTwice(before, after) && (again === undefined || BigInt(again) !== after)) throw new CommandRefused(400, "site_number_again");
}

/** What a step leads to, as the receipt and the audit row hold it. */
interface Step {
  kind: "set" | "withdraw" | "restore";
  entry: SiteNumberEntry | null;
  /** In effect today before the step (micro-points); for 撤回, the value that was waiting. */
  before: bigint;
  /** What the step leads to (micro-points), from `from` on. */
  after: bigint;
  /** The site day `after` is in effect from: today (at once) or tomorrow (the next reset). */
  from: string;
}

/** The receipt and the audit fields of `step` on `n`, and the after-commit publish. */
function done(ctx: CommandContext, n: SiteNumberName, step: Step, now: Date, unchanged = false) {
  ctx.afterCommit(async () => {
    await ctx.services?.siteNumbers?.publish();
  });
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
      at: pending ? midnightAfter(siteDay(now, ctx.config.siteTimezone), ctx.config.siteTimezone).toISOString() : null,
      entry: step.entry,
      ...(unchanged ? { unchanged: true } : {}),
    },
    targetIds: [ref],
    fields: { before: step.before.toString(), after: step.after.toString(), from: step.from },
  };
}

const AUDIT = { before: "micro", after: "micro", from: "day" } as const;

export const siteNumberSet: Command<{ name: SiteNumberName; expected: SiteNumberEntry | null; day: string; value: number; again?: number }> = {
  name: "siteNumber.set",
  permission: "site.numbers",
  danger: "money",
  input: z.strictObject({ name, expected: entrySchema.nullable(), day, value: micro, again: micro.optional() }),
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
    const { entry, now, today } = await committed(t, ctx, n, input.expected, input.day);
    const stored = storedOn(entry, today);
    const before = stored === null ? base : BigInt(stored);
    // A slip of a digit is caught by asking for the number again (the page asks before sending; the service holds to it).
    typedAgain(before, value, input.again);
    let step: Step;
    if (rule.kind === "price") step = { kind: "set", entry: { value: input.value }, before, after: value, from: today };
    else if (value === before) {
      // Today's own value typed: nothing changes, today or after — a change waiting for the next reset is dropped, and listed so.
      const waiting = isPending(entry, today) ? entry : null;
      step = waiting === null
        ? { kind: "set", entry: settled(stored), before, after: value, from: today }
        : { kind: "withdraw", entry: settled(stored), before: waiting.value === null ? base : BigInt(waiting.value), after: before, from: today };
    } else {
      // From the next reset; today stays what it is for everybody (`earlier`), and until then the change can be taken back.
      const from = nextDay(now, ctx.config.siteTimezone);
      step = { kind: "set", entry: { value: input.value, from, earlier: stored }, before, after: value, from };
    }
    // A second submission can schedule exactly what was already waiting, even when it differs from today.
    const unchanged = canonical(entry) === canonical(step.entry);
    await writeSiteNumber(t, n, step.entry, await ctx.auditId());
    return done(ctx, n, step, now, unchanged);
  },
};

export const siteNumberClear: Command<{ name: SiteNumberName; expected: SiteNumberEntry | null; day: string; action: "withdraw" | "restore"; again?: number }> = {
  name: "siteNumber.clear",
  permission: "site.numbers",
  danger: "money",
  input: z.strictObject({ name, expected: entrySchema.nullable(), day, action: z.enum(["withdraw", "restore"]), again: micro.optional() }),
  reasons: REASON_CATEGORIES,
  target: (input) => `number:${input.name}`,
  audit: AUDIT,
  async run(t, ctx, input) {
    const n = input.name;
    const base = deployed(ctx, n);
    const { entry, now, today } = await committed(t, ctx, n, input.expected, input.day);
    const stored = storedOn(entry, today);
    const before = stored === null ? base : BigInt(stored);
    const waiting = isPending(entry, today) ? entry : null;
    let step: Step;
    if (input.action === "withdraw") {
      // 撤回: only a change still waiting — what is in effect today stays, from today on.
      if (waiting === null) throw new CommandRefused(409, "site_number_changed");
      step = { kind: "withdraw", entry: settled(waiting.earlier), before: waiting.value === null ? base : BigInt(waiting.value), after: before, from: today };
    } else {
      // 恢复: only the back office's value in effect with nothing waiting — the deployment's, asked twice past threefold as any change.
      if (waiting !== null || stored === null) throw new CommandRefused(409, "site_number_changed");
      typedAgain(before, base, input.again);
      if (SITE_NUMBER_RULES[n].kind === "price") step = { kind: "restore", entry: null, before, after: base, from: today };
      else {
        // A daily amount: the deployment's from the next reset, which can be taken back until then.
        const from = nextDay(now, ctx.config.siteTimezone);
        step = { kind: "restore", entry: { value: null, from, earlier: stored }, before, after: base, from };
      }
    }
    await writeSiteNumber(t, n, step.entry, await ctx.auditId());
    return done(ctx, n, step, now);
  },
};
