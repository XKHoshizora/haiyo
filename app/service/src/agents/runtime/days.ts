import { estimateTokens } from "../../metering/tokens.ts";
import { siteDateTime } from "../tools/clock.ts";
import type { ContextEntry } from "./context.ts";
import { siteDate } from "./prompt.ts";

/**
 * Which day the messages a model is shown were said on. The system text gives today alone, and a 「明天」 of three days ago counts from the
 * day it was said: where the chat crosses into another day, a line of the system's says which one, as a messenger puts the date between
 * messages.
 *
 * It stands at the head of what a person (or another speaker) sent, never in the Agent's own earlier replies, whose shape a model copies: a
 * day its own message began is named at the next line that is not its own. The date is written out and never as 「昨天」, so that an old
 * message reads the same in every later call (today's line alone is another tomorrow, as the system text's date is). A chat of today alone
 * has no such line.
 */
export interface Day {
  line: string;
  /** Of an earlier day than the reply's: without one of these among what is shown, no line is written at all. */
  past: boolean;
}

/** What today's own line adds, once and near what is asked: a model that knows the days still counted a 「后天」 of yesterday from today. */
const FROM_THEN = "。前面几天里说的「明天」「后天」，从说的那天算起，不从今天算";

/** The day of a message sent `at`, in a reply made at `now`, on the clock of `timeZone` (the one the system text gives today in). */
export function dayOf(at: Date, now: Date, timeZone: string): Day {
  const past = siteDateTime(at, timeZone).date < siteDateTime(now, timeZone).date;
  return { line: `（系统记录，以下是${past ? "" : "今天"}${siteDate(at, timeZone)}的消息${past ? "" : FROM_THEN}）\n`, past };
}

/** The line each of `entries` (what is shown, oldest first) begins with; null: none. */
export function dayLines(entries: ReadonlyArray<Pick<ContextEntry, "day">>): Array<string | null> {
  if (!entries.some((e) => e.day?.past)) return entries.map(() => null);
  let said: string | null = null;
  return entries.map(({ day }) => (day === undefined || day.line === said ? null : (said = day.line)));
}

/**
 * What those lines cost of a selection that is still being made (`ContextPlan`), an entry at a time and in any order: exactly what
 * `dayLines` would write for the entries taken so far.
 */
export class DayCost {
  /** The entries taken that have a day, newest first, by where they are in `entries`. */
  private readonly taken: number[] = [];
  private lines = 0;
  private past = 0;

  constructor(private readonly entries: ReadonlyArray<Pick<ContextEntry, "day">>, private readonly ratio: number) {}

  private total(): number {
    return this.past > 0 ? this.lines : 0;
  }

  /** The line of `at` where it follows `before`. */
  private step(before: number | undefined, at: number | undefined): number {
    if (at === undefined) return 0;
    const { line } = this.entries[at]!.day!;
    return before !== undefined && this.entries[before]!.day!.line === line ? 0 : estimateTokens(line, this.ratio);
  }

  private move(at: number, sign: 1 | -1): void {
    let i = this.taken.length;
    while (i > 0 && this.taken[i - 1]! <= at) i--;
    if (sign < 0) this.taken.splice(i, 1);
    const [after, before] = [this.taken[i - 1], this.taken[i]];
    this.lines += sign * (this.step(before, at) + this.step(at, after) - this.step(before, after));
    if (this.entries[at]!.day!.past) this.past += sign;
    if (sign > 0) this.taken.splice(i, 0, at);
  }

  /** Takes the entries at `ats`; the tokens their lines add, or null, and none of them taken, where that is more than `room`. */
  take(ats: readonly number[], room: number): number | null {
    const before = this.total();
    const added = ats.filter((at) => this.entries[at]!.day !== undefined && !this.taken.includes(at));
    for (const at of added) this.move(at, 1);
    const more = this.total() - before;
    if (more <= room) return more;
    for (const at of added) this.move(at, -1);
    return null;
  }
}
