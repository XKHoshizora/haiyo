// A conversation's time lines (version B, as WeChat, the owner's choice 2026-12-16): which messages get one, and what it says.
import { describe, expect, it } from "vitest";
import { formatTimeLine } from "../src/data/viewmodel.js";
import { PAUSE_MS, tailTimeLine, timeLinesFor } from "../src/ui/timeLines.js";

// Wednesday 16 December 2026, 14:30 local.
const NOW = new Date(2026, 11, 16, 14, 30).getTime();
const atLocal = (y, mo, d, h, mi) => new Date(y, mo, d, h, mi).getTime();
const msg = (id, ms, extra = {}) => ({ id, createdAt: ms === null ? null : new Date(ms).toISOString(), atLine: ms === null ? "" : formatTimeLine(ms, NOW), ...extra });

describe("what a time line says", () => {
  it("today the time alone; yesterday 昨天 and the time; the five days before the weekday; earlier this year the date; an earlier year the year too", () => {
    expect(formatTimeLine(atLocal(2026, 11, 16, 9, 5), NOW)).toBe("09:05");
    expect(formatTimeLine(atLocal(2026, 11, 15, 23, 40), NOW)).toBe("昨天 23:40");
    expect(formatTimeLine(atLocal(2026, 11, 14, 8, 0), NOW)).toBe("星期一 08:00");
    expect(formatTimeLine(atLocal(2026, 11, 10, 20, 15), NOW)).toBe("星期四 20:15");
    expect(formatTimeLine(atLocal(2026, 11, 9, 20, 15), NOW)).toBe("12月9日 20:15");
    expect(formatTimeLine(atLocal(2025, 10, 3, 7, 1), NOW)).toBe("2025年11月3日 07:01");
    expect(formatTimeLine(Number.NaN, NOW)).toBe("");
  });
});

describe("which messages a time line stands before", () => {
  const t0 = atLocal(2026, 11, 16, 9, 0);

  it("the first message shown, and each after a pause of five minutes or more; none between messages close together", () => {
    const messages = [msg("m1", t0), msg("m2", t0 + 60_000), msg("m3", t0 + 60_000 + PAUSE_MS - 1), msg("m4", t0 + 60_000 + PAUSE_MS - 1 + PAUSE_MS)];
    expect([...timeLinesFor(messages).keys()]).toEqual(["m1", "m4"]);
    expect(timeLinesFor(messages).get("m1")).toBe("09:00");
  });

  it("measures a pause from the message drawn before, skipping what draws nothing (a hidden notice) and what has no time yet", () => {
    const drawn = (m) => !m.hidden;
    const messages = [msg("m1", t0), msg("m2", t0 + 4 * 60_000, { hidden: true }), msg("m3", t0 + 6 * 60_000), msg("tx", null), msg("m4", t0 + 7 * 60_000)];
    expect([...timeLinesFor(messages, { drawn }).keys()]).toEqual(["m1", "m3"]);
    // (A first message that draws nothing passes its line on to the first one that does.)
    expect([...timeLinesFor([msg("h", t0, { hidden: true }), msg("m", t0 + 60_000)], { drawn }).keys()]).toEqual(["m"]);
  });

  it("before a reply still being written at the end: the line its message will take, when the last message shown is a pause ago or there is none", () => {
    expect(tailTimeLine([], { now: NOW })).toBe("14:30");
    expect(tailTimeLine([msg("m1", NOW - 60_000)], { now: NOW })).toBeNull();
    expect(tailTimeLine([msg("m1", NOW - PAUSE_MS)], { now: NOW })).toBe("14:30");
  });
});
