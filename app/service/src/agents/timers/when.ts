/**
 * When a timer comes (docs/design/2026-12-16-agents-that-do-work.md, step 2 as built): a closed, plain rule, and the next moment it
 * names in a person's zone. Pure: no clock, no database.
 *
 * - `once`: one instant (`at`), fixed when it is set — a change of the owner's zone later does not move "tomorrow at three" they
 *   already agreed on.
 * - `daily`, `weekly` (days 1–7, Monday first), `monthly` (day 1–31): a clock time in the zone the next moment is counted in, which
 *   is the owner's at the time of counting (a traveller's 8:00 follows them).
 *
 * A clock time that does not exist in the zone that day (a spring-forward night) moves on by the gap: 02:30 becomes 03:30. One that
 * happens twice (an autumn night) is the first. Day 31 of a month without it is that month's last day. The shortest step is a day:
 * each firing is a whole reply (the design says why).
 */

export type Rule =
  | { repeat: "once"; at: string }
  | { repeat: "daily"; time: string }
  | { repeat: "weekly"; weekdays: number[]; time: string }
  | { repeat: "monthly"; day: number; time: string };

const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** `"8:00"` / `"08:00"` as `"08:00"`; null for anything else. */
export function clockTime(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = TIME.exec(v.trim());
  return m ? `${m[1]!.padStart(2, "0")}:${m[2]}` : null;
}

/** A real calendar date `YYYY-MM-DD` as its three numbers; null for anything else (2026-02-30 included). */
export function calendarDate(v: unknown): { y: number; m: number; d: number } | null {
  if (typeof v !== "string") return null;
  const m = DATE.exec(v.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) return null;
  return { y, m: mo, d };
}

/** How many days month `m` (1–12) of year `y` has. */
export const daysIn = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** A stored rule read back (a row written by this code, or not): the rule, or null when it is none of the shapes. */
export function ruleOf(v: unknown): Rule | null {
  if (typeof v !== "object" || v === null) return null;
  const r = v as Record<string, unknown>;
  switch (r.repeat) {
    case "once":
      return typeof r.at === "string" && Number.isFinite(Date.parse(r.at)) ? { repeat: "once", at: new Date(r.at).toISOString() } : null;
    case "daily": {
      const time = clockTime(r.time);
      return time ? { repeat: "daily", time } : null;
    }
    case "weekly": {
      const time = clockTime(r.time);
      const days = weekdaysOf(r.weekdays);
      return time && days ? { repeat: "weekly", weekdays: days, time } : null;
    }
    case "monthly": {
      const time = clockTime(r.time);
      const day = typeof r.day === "number" && Number.isInteger(r.day) && r.day >= 1 && r.day <= 31 ? r.day : null;
      return time && day !== null ? { repeat: "monthly", day, time } : null;
    }
    default:
      return null;
  }
}

/** Days of the week 1–7 (Monday 1), each once, in order; null when there is none or one is not such a day. */
export function weekdaysOf(v: unknown): number[] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  if (!v.every((d) => typeof d === "number" && Number.isInteger(d) && d >= 1 && d <= 7)) return null;
  return [...new Set(v as number[])].sort((a, b) => a - b);
}

/** The wall clock of `at` in `zone`: its fields, and weekday 1–7 (Monday 1). */
export function wallOf(at: number, zone: string): { y: number; m: number; d: number; h: number; mi: number; weekday: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short", hourCycle: "h23" })
      .formatToParts(new Date(at))
      .map((p) => [p.type, p.value]),
  );
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday ?? "") + 1;
  return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day), h: Number(parts.hour) % 24, mi: Number(parts.minute), weekday };
}

/** `zone`'s offset from UTC at `at`, in ms (to the minute). */
function offsetAt(at: number, zone: string): number {
  const w = wallOf(at, zone);
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi) - Math.floor(at / MINUTE) * MINUTE;
}

/**
 * The instant whose wall clock in `zone` is `y-m-d hh:mm`. Of two (a clock time that happens twice) the first; of none (a clock time
 * skipped) the one the gap moves it on to — the offset from before the change applied to it.
 */
export function instantOf(y: number, m: number, d: number, time: string, zone: string): number {
  const [h, mi] = time.split(":").map(Number) as [number, number];
  const wall = Date.UTC(y, m - 1, d, h, mi);
  const before = offsetAt(wall - DAY, zone);
  const after = offsetAt(wall + DAY, zone);
  const fits = [wall - before, wall - after].filter((t) => {
    const w = wallOf(t, zone);
    return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi) === wall;
  });
  if (fits.length > 0) return Math.min(...fits);
  return wall - before;
}

/** The calendar day `n` days after `y-m-d`. */
function addDays(y: number, m: number, d: number, n: number): { y: number; m: number; d: number } {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** Day 1–7 (Monday 1) of a calendar date. */
const weekdayOfDate = (y: number, m: number, d: number): number => ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1;

/**
 * The first moment `rule` names strictly after `after`, counted in `zone`; null for a `once` that is not after it. A repeating rule
 * always has one: looked for over the next eight days (daily, weekly) or thirteen months (monthly).
 */
export function nextAfter(rule: Rule, zone: string, after: Date): Date | null {
  const from = after.getTime();
  if (rule.repeat === "once") {
    const at = Date.parse(rule.at);
    return at > from ? new Date(at) : null;
  }
  const today = wallOf(from, zone);
  if (rule.repeat === "monthly") {
    for (let i = 0; i <= 13; i++) {
      const month = new Date(Date.UTC(today.y, today.m - 1 + i, 1));
      const y = month.getUTCFullYear();
      const m = month.getUTCMonth() + 1;
      const t = instantOf(y, m, Math.min(rule.day, daysIn(y, m)), rule.time, zone);
      if (t > from) return new Date(t);
    }
    return null;
  }
  // (From the day before: a zone behind UTC can hold a moment of "today" that the wall date read at `after` calls yesterday's.)
  for (let i = -1; i <= 8; i++) {
    const day = addDays(today.y, today.m, today.d, i);
    if (rule.repeat === "weekly" && !rule.weekdays.includes(weekdayOfDate(day.y, day.m, day.d))) continue;
    const t = instantOf(day.y, day.m, day.d, rule.time, zone);
    if (t > from) return new Date(t);
  }
  return null;
}

/** `at` as the owner's clock reads it, in ISO 8601 with its offset: `2026-12-21T08:00+08:00` (the facts the model is told: no words). */
export function isoIn(at: Date, zone: string): string {
  const w = wallOf(at.getTime(), zone);
  const off = Math.round(offsetAt(at.getTime(), zone) / 60_000);
  const sign = off < 0 ? "-" : "+";
  const abs = Math.abs(off);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${w.y}-${pad(w.m)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** The local date of `at` in `zone`, `YYYY-MM-DD`. */
export function localDate(at: Date, zone: string): string {
  const w = wallOf(at.getTime(), zone);
  return `${w.y}-${String(w.m).padStart(2, "0")}-${String(w.d).padStart(2, "0")}`;
}

/** The last instant of `at`'s local day in `zone` (the next day's first instant, less a millisecond). */
export function endOfLocalDay(at: Date, zone: string): Date {
  const w = wallOf(at.getTime(), zone);
  const next = addDays(w.y, w.m, w.d, 1);
  return new Date(instantOf(next.y, next.m, next.d, "00:00", zone) - 1);
}

/**
 * When a repeating timer is due, read again at its moment in the zone the owner is in NOW (a traveller's next moment is the rule's, not
 * the instant counted where they were): the rule's first moment on or after the local date its stored instant falls on there — and never
 * on a local date it already fired on (`lastAt`, read in the same zone). A once is due at its instant.
 */
export function dueAt(rule: Rule, zone: string, nextAt: Date, lastAt: Date | null): Date | null {
  if (rule.repeat === "once") return new Date(rule.at);
  const w = wallOf(nextAt.getTime(), zone);
  const dayStart = new Date(instantOf(w.y, w.m, w.d, "00:00", zone) - 1);
  const floor = lastAt !== null && endOfLocalDay(lastAt, zone).getTime() > dayStart.getTime() ? endOfLocalDay(lastAt, zone) : dayStart;
  return nextAfter(rule, zone, floor);
}

/** A repeating timer's next moment once it fired at `firedAt`: on a later local date than that, in `zone`. A once has none. */
export function nextAfterFiring(rule: Rule, zone: string, firedAt: Date): Date | null {
  if (rule.repeat === "once") return null;
  return nextAfter(rule, zone, endOfLocalDay(firedAt, zone));
}

const WEEKDAY_NAMES = ["一", "二", "三", "四", "五", "六", "日"] as const;

/** `"08:00"` as a person reads it: `8:00`. */
export const timeWords = (time: string): string => time.replace(/^0(\d)/, "$1");

/** An instant in `zone` as the line and the tool say it: `12月21日 周一 8:00`. */
export function momentWords(at: Date, zone: string): string {
  const w = wallOf(at.getTime(), zone);
  return `${w.m}月${w.d}日 周${WEEKDAY_NAMES[w.weekday - 1]} ${w.h}:${String(w.mi).padStart(2, "0")}`;
}

/** What a rule is, in the words of the line under an answer: `每周一 8:00`, `每天 21:00`, `每月 1 日 9:00`, or the one moment. */
export function ruleWords(rule: Rule, zone: string): string {
  switch (rule.repeat) {
    case "once":
      return momentWords(new Date(rule.at), zone);
    case "daily":
      return `每天 ${timeWords(rule.time)}`;
    case "weekly":
      return rule.weekdays.length === 7 ? `每天 ${timeWords(rule.time)}` : `每周${rule.weekdays.map((d) => WEEKDAY_NAMES[d - 1]).join("、")} ${timeWords(rule.time)}`;
    case "monthly":
      return `每月 ${rule.day} 日 ${timeWords(rule.time)}`;
  }
}
