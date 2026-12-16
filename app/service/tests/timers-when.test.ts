import { describe, expect, it } from "vitest";
import { calendarDate, clockTime, instantOf, isoIn, localDate, momentAfter, momentWords, nextAfter, ruleOf, ruleWords, type Rule } from "../src/agents/timers/when.ts";

/**
 * When a timer comes (agents/timers/when.ts; design 2026-12-16 step 2 as built): the next moment a rule names in the OWNER's zone,
 * with daylight saving and month ends, and the words the line and the tool say it in. Every clock here is given.
 */
const at = (iso: string) => new Date(iso);
const next = (rule: Rule, zone: string, after: string) => nextAfter(rule, zone, at(after))?.toISOString() ?? null;

describe("the next moment", () => {
  it("every Monday at 8:00 in Shanghai, asked on a Wednesday afternoon, is next Monday 8:00 there (00:00 UTC)", () => {
    expect(next({ repeat: "weekly", weekdays: [1], time: "08:00" }, "Asia/Shanghai", "2026-12-16T06:05:00Z")).toBe("2026-12-21T00:00:00.000Z");
  });

  it("asked at the very moment it comes, it is the next one, never the same one again", () => {
    expect(next({ repeat: "weekly", weekdays: [1], time: "08:00" }, "Asia/Shanghai", "2026-12-21T00:00:00Z")).toBe("2026-12-28T00:00:00.000Z");
    expect(next({ repeat: "daily", time: "21:00" }, "Asia/Tokyo", "2026-12-16T12:00:00Z")).toBe("2026-12-17T12:00:00.000Z");
  });

  it("every day at 21:00 asked at 20:59 is a minute later; in a zone behind UTC the evening that is already tomorrow in UTC counts", () => {
    expect(next({ repeat: "daily", time: "21:00" }, "Asia/Tokyo", "2026-12-16T11:59:00Z")).toBe("2026-12-16T12:00:00.000Z");
    // 2026-12-16 23:00 in Los Angeles is 07:00 UTC on the 17th.
    expect(next({ repeat: "daily", time: "23:00" }, "America/Los_Angeles", "2026-12-17T06:30:00Z")).toBe("2026-12-17T07:00:00.000Z");
  });

  it("several days of the week: the first of them that has not come", () => {
    const rule: Rule = { repeat: "weekly", weekdays: [1, 3, 5], time: "07:30" };
    // Wednesday 2026-12-16 08:00 in Shanghai: Wednesday's has passed, Friday's is next.
    expect(next(rule, "Asia/Shanghai", "2026-12-16T00:00:00Z")).toBe("2026-12-17T23:30:00.000Z");
  });

  it("on the 31st of every month: the last day of a month without one, and the 31st again after it", () => {
    const rule: Rule = { repeat: "monthly", day: 31, time: "09:00" };
    expect(next(rule, "UTC", "2026-01-31T09:00:00Z")).toBe("2026-02-28T09:00:00.000Z");
    expect(next(rule, "UTC", "2026-02-28T09:00:00Z")).toBe("2026-03-31T09:00:00.000Z");
    expect(next(rule, "UTC", "2028-01-31T10:00:00Z")).toBe("2028-02-29T09:00:00.000Z");
    expect(next({ repeat: "monthly", day: 1, time: "00:00" }, "UTC", "2026-12-16T00:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
  });

  it("a clock time skipped by a spring-forward night moves on by the gap; one that happens twice in the autumn is the first", () => {
    // Berlin, 2026-03-29: 02:00 becomes 03:00 (UTC+1 to UTC+2). 02:30 does not exist: it is 03:30 local, 01:30 UTC.
    expect(new Date(instantOf(2026, 3, 29, "02:30", "Europe/Berlin")).toISOString()).toBe("2026-03-29T01:30:00.000Z");
    // Berlin, 2026-10-25: 03:00 becomes 02:00 again. 02:30 happens at 00:30 UTC and at 01:30 UTC: the first.
    expect(new Date(instantOf(2026, 10, 25, "02:30", "Europe/Berlin")).toISOString()).toBe("2026-10-25T00:30:00.000Z");
    // New York, every day at 8:00 across the change of 2026-03-08: 13:00 UTC before, 12:00 UTC after.
    const daily: Rule = { repeat: "daily", time: "08:00" };
    expect(next(daily, "America/New_York", "2026-03-07T13:00:00Z")).toBe("2026-03-08T12:00:00.000Z");
    expect(next(daily, "America/New_York", "2026-03-06T13:00:00Z")).toBe("2026-03-07T13:00:00.000Z");
  });

  it("once: its instant while it is ahead, then none", () => {
    const once: Rule = { repeat: "once", at: "2026-12-17T07:00:00.000Z" };
    expect(next(once, "Asia/Shanghai", "2026-12-16T07:00:00Z")).toBe("2026-12-17T07:00:00.000Z");
    expect(next(once, "Asia/Shanghai", "2026-12-17T07:00:00Z")).toBeNull();
  });
});

describe("the next moment: from the rule, the owner's zone now, when it was set or last came, and the local date it last came", () => {
  const daily: Rule = { repeat: "daily", time: "08:00" };
  const iso = (d: Date | null) => d?.toISOString() ?? null;
  it("Shanghai → Tokyo: 08:00 where the owner is now — never Shanghai's 08:00 instant, which is 09:00 in Tokyo", () => {
    // Set in Shanghai on the 16th at 14:05 (06:05 UTC); the owner is in Tokyo now: Tokyo 2026-12-17 08:00 = 2026-12-16 23:00 UTC.
    expect(iso(momentAfter(daily, "Asia/Tokyo", at("2026-12-16T06:05:00Z"), null))).toBe("2026-12-16T23:00:00.000Z");
    // It came on the 17th in Shanghai (00:00 UTC); in Tokyo now, the next is the 18th's 08:00 there.
    expect(iso(momentAfter(daily, "Asia/Tokyo", at("2026-12-17T00:00:05Z"), "2026-12-17"))).toBe("2026-12-17T23:00:00.000Z");
  });

  it("a Monday 23:30 rule across a zone change keeps its Monday — never the week after", () => {
    const monday: Rule = { repeat: "weekly", weekdays: [1], time: "23:30" };
    // It came on Monday the 14th in Shanghai (15:30 UTC); in Tokyo now: Monday the 21st 23:30 Tokyo (14:30 UTC).
    expect(iso(momentAfter(monday, "Asia/Tokyo", at("2026-12-14T15:30:05Z"), "2026-12-14"))).toBe("2026-12-21T14:30:00.000Z");
    // Tokyo → Shanghai: Monday the 21st 23:30 Shanghai (15:30 UTC).
    expect(iso(momentAfter(monday, "Asia/Shanghai", at("2026-12-14T14:30:05Z"), "2026-12-14"))).toBe("2026-12-21T15:30:00.000Z");
  });

  it("never on a local date it already came on: flown west, the same date's moment still ahead there is passed over", () => {
    // Came at Tokyo 2026-12-17 08:00 (2026-12-16 23:00 UTC); in Los Angeles the 17th's 08:00 is still ahead — the 18th's is next.
    expect(iso(momentAfter(daily, "America/Los_Angeles", at("2026-12-16T23:00:05Z"), "2026-12-17"))).toBe("2026-12-18T16:00:00.000Z");
  });

  it("a moment that came late, after midnight, leaves the next day's moment as it is", () => {
    const late: Rule = { repeat: "daily", time: "23:30" };
    // Monday the 21st's 23:30 (15:30 UTC) came at Tuesday 00:10 (16:10 UTC): Tuesday's 23:30 is next.
    expect(iso(momentAfter(late, "Asia/Shanghai", at("2026-12-21T16:10:00Z"), "2026-12-21"))).toBe("2026-12-22T15:30:00.000Z");
  });

  it("a once is its instant while that is after when it was set; after it came, none", () => {
    const once: Rule = { repeat: "once", at: "2026-12-17T07:00:00.000Z" };
    expect(iso(momentAfter(once, "Asia/Tokyo", at("2026-12-16T06:05:00Z"), null))).toBe("2026-12-17T07:00:00.000Z");
    expect(momentAfter(once, "Asia/Shanghai", at("2026-12-17T07:00:05Z"), "2026-12-17")).toBeNull();
  });

  it("the date in a zone, and an instant as the model is told it (ISO with the owner's offset)", () => {
    expect(localDate(at("2026-12-16T23:30:00Z"), "Asia/Shanghai")).toBe("2026-12-17");
    expect(isoIn(at("2026-12-21T00:00:00Z"), "Asia/Shanghai")).toBe("2026-12-21T08:00+08:00");
    expect(isoIn(at("2026-12-21T00:00:00Z"), "America/New_York")).toBe("2026-12-20T19:00-05:00");
    expect(isoIn(at("2026-12-21T00:00:00Z"), "UTC")).toBe("2026-12-21T00:00+00:00");
  });
});

describe("the words", () => {
  it("say the rule as the line shows it, in the owner's clock", () => {
    expect(ruleWords({ repeat: "weekly", weekdays: [1], time: "08:00" }, "Asia/Shanghai")).toBe("每周一 8:00");
    expect(ruleWords({ repeat: "weekly", weekdays: [1, 3, 5], time: "07:30" }, "UTC")).toBe("每周一、三、五 7:30");
    expect(ruleWords({ repeat: "weekly", weekdays: [1, 2, 3, 4, 5, 6, 7], time: "21:00" }, "UTC")).toBe("每天 21:00");
    expect(ruleWords({ repeat: "daily", time: "21:00" }, "UTC")).toBe("每天 21:00");
    expect(ruleWords({ repeat: "monthly", day: 1, time: "09:05" }, "UTC")).toBe("每月 1 日 9:05");
    expect(ruleWords({ repeat: "once", at: "2026-12-17T07:00:00.000Z" }, "Asia/Shanghai")).toBe("12月17日 周四 15:00");
  });

  it("say a moment with its weekday", () => {
    expect(momentWords(at("2026-12-21T00:00:00Z"), "Asia/Shanghai")).toBe("12月21日 周一 8:00");
    expect(momentWords(at("2026-12-21T00:00:00Z"), "America/Los_Angeles")).toBe("12月20日 周日 16:00");
  });
});

describe("what is read", () => {
  it("a clock time with or without its leading zero; nothing else", () => {
    expect(clockTime("8:00")).toBe("08:00");
    expect(clockTime(" 21:05 ")).toBe("21:05");
    for (const no of ["24:00", "8", "8:0", "08:60", "早上", 8, null]) expect([no, clockTime(no)]).toEqual([no, null]);
  });

  it("a real calendar date only", () => {
    expect(calendarDate("2026-12-17")).toEqual({ y: 2026, m: 12, d: 17 });
    for (const no of ["2026-02-30", "2026-13-01", "明天", "2026/12/17"]) expect([no, calendarDate(no)]).toEqual([no, null]);
  });

  it("a stored rule back, or none: days sorted and once each, a time with its zero", () => {
    expect(ruleOf({ repeat: "weekly", weekdays: [5, 1, 5], time: "7:30" })).toEqual({ repeat: "weekly", weekdays: [1, 5], time: "07:30" });
    expect(ruleOf({ repeat: "monthly", day: 31, time: "09:00" })).toEqual({ repeat: "monthly", day: 31, time: "09:00" });
    for (const no of [{ repeat: "hourly", time: "08:00" }, { repeat: "weekly", weekdays: [], time: "08:00" }, { repeat: "weekly", weekdays: [8], time: "08:00" }, { repeat: "monthly", day: 0, time: "09:00" }, { repeat: "once", at: "soon" }, null]) {
      expect([no, ruleOf(no)]).toEqual([no, null]);
    }
  });
});
