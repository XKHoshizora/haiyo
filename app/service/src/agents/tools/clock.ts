import { UNKNOWN_ZONE } from "../../accounts/zone.ts";
import type { ToolSpec } from "../../models/gateway.ts";

/**
 * The clock (README "Agents and runs", Tools in a reply): now, where the person the reply answers is (task TZ: their zone, the one the
 * reply's system text gives its date in — port-impl.ts `hearerOf`; never the site's, never a second one).
 */
export const CURRENT_TIME = "current_time";

export const clockSpec: ToolSpec = {
  name: CURRENT_TIME,
  description: "看现在的日期、星期几和时间（按你在回答的人的时区）。不需要参数。",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

/** The zone a tool gives dates in for a reply (`RunScope.timeZone`; UTC when a scope names none). */
export const zoneOf = (scope: { readonly timeZone?: string }): string => scope.timeZone ?? UNKNOWN_ZONE;

/**
 * `now` in `timeZone`: `{date: "2026-11-20", weekday: "周五", time: "14:05", zone: "UTC+08:00"}`. The zone is said as its offset from UTC,
 * never as its name: a name says where a person is (a city), which a reply in a group could repeat to everybody there.
 */
export function currentTime(now: Date, timeZone: string): { date: string; weekday: string; time: string; zone: string } {
  const { date, time } = siteDateTime(now, timeZone);
  return { date, weekday: siteWeekday(now, timeZone), time, zone: offsetName(now, timeZone) };
}

/** `timeZone`'s offset from UTC at `at`: `UTC`, `UTC+09:00`, `UTC-08:00`, `UTC+05:30`. */
export function offsetName(at: Date, timeZone: string): string {
  const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  // `GMT`, `GMT+00:00`, `GMT+09:00`, `GMT-08:00` (Intl's spellings).
  return name === "GMT" || name === "GMT+00:00" ? "UTC" : name.replace(/^GMT/, "UTC");
}

/** `at` in `timeZone`: its date (`YYYY-MM-DD`) and its time of day (`HH:mm`, 24 hours). */
export function siteDateTime(at: Date, timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  return { date: `${part("year")}-${part("month")}-${part("day")}`, time: `${part("hour")}:${part("minute")}` };
}

/** `at`'s weekday in `timeZone`, as Chinese writes it short: 周一 … 周日. */
export const siteWeekday = (at: Date, timeZone: string): string => new Intl.DateTimeFormat("zh-CN", { timeZone, weekday: "short" }).format(at);
