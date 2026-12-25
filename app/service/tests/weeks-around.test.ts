import { describe, expect, it } from "vitest";
import * as prompt from "../src/agents/runtime/prompt.ts";
import { weeksAround } from "../src/agents/runtime/prompt.ts";

/** The dates of the weekdays people name (prompt.ts `weeksAround`): right in every text an Agent talks from, and only there. */
describe("this week and the next by their weekdays", () => {
  it("over a year's end: a Friday, 2026-12-25 (下周六 is 1月2日)", () => {
    expect(weeksAround(new Date("2026-12-25T04:00:00Z"), "Asia/Shanghai")).toBe(
      "这周：周一12月21日、周二12月22日、周三12月23日、周四12月24日、周五12月25日、周六12月26日、周日12月27日。" +
        "下周：周一12月28日、周二12月29日、周三12月30日、周四12月31日、周五1月1日、周六1月2日、周日1月3日。" +
        "后天是12月27日，大后天是12月28日，下下周一是1月4日。",
    );
  });

  it("over a month's end, a 29th of February among it", () => {
    const said = weeksAround(new Date("2028-02-28T12:00:00Z"), "UTC");
    expect(said).toMatch(/^这周：周一2月28日、周二2月29日、周三3月1日、.*周日3月5日。下周：周一3月6日/);
    expect(said).toMatch(/后天是3月1日，大后天是3月2日，下下周一是3月13日。$/);
  });

  it("a week begins on Monday: Sunday is its last day, and the next day is another week", () => {
    const sunday = weeksAround(new Date("2026-12-27T12:00:00Z"), "UTC");
    expect(sunday).toMatch(/^这周：周一12月21日、.*周日12月27日。下周：周一12月28日/);
    expect(sunday).toMatch(/后天是12月29日，大后天是12月30日，下下周一是1月4日。$/);
    const monday = weeksAround(new Date("2026-12-28T12:00:00Z"), "UTC");
    expect(monday).toMatch(/^这周：周一12月28日、.*周日1月3日。下周：周一1月4日/);
    expect(monday).toMatch(/后天是12月30日，大后天是12月31日，下下周一是1月11日。$/);
  });

  it("in the zone asked for: one instant is Sunday in one and Monday in another", () => {
    const at = new Date("2026-12-27T15:30:00Z");
    expect(weeksAround(at, "UTC")).toMatch(/^这周：周一12月21日/);
    expect(weeksAround(at, "Asia/Tokyo")).toMatch(/^这周：周一12月28日/);
  });

  it("a day of 23 hours and one of 25 move nothing", () => {
    // Los Angeles, Saturday 2027-03-13 23:30: 48 hours on it is Tuesday there.
    const short = weeksAround(new Date("2027-03-14T07:30:00Z"), "America/Los_Angeles");
    expect(short).toMatch(/^这周：周一3月8日、.*周六3月13日、周日3月14日。下周：周一3月15日/);
    expect(short).toMatch(/后天是3月15日，大后天是3月16日，下下周一是3月22日。$/);
    // Sunday 2026-11-01 00:30: 24 hours on it is still Sunday.
    const long = weeksAround(new Date("2026-11-01T07:30:00Z"), "America/Los_Angeles");
    expect(long).toMatch(/^这周：周一10月26日、.*周日11月1日。下周：周一11月2日/);
    expect(long).toMatch(/后天是11月3日，大后天是11月4日，下下周一是11月9日。$/);
  });
});

const NOW = new Date("2026-12-23T04:00:00Z");
const ZONE = "Asia/Shanghai";
const LINE = `今天是${prompt.siteDate(NOW, ZONE)}。\n${weeksAround(NOW, ZONE)}\n`;
const agent = { name: "小助手", handle: "an.bot", persona: "说话简短。", ownerAppellation: null };
const owner = { displayName: "小安" };
const to = { name: "乙", handle: "li.yi" };
const group = { title: null, people: [], agents: [], more: false, morePeople: false };
const errand = { to, opening: "你好", instructions: [], notes: [], thread: [{ from: "them", text: "好的" }] };
const today = { at: [NOW], timeZone: ZONE };
const yesterday = { at: [new Date("2026-12-22T04:00:00Z")], timeZone: ZONE };

describe("where it stands: right after the date, in its zone", () => {
  it.each([
    ["the owner's chat", prompt.systemText(agent, owner, NOW, "normal", ZONE)],
    ["the first talks", prompt.systemText({ ...agent, persona: "" }, owner, NOW, "onboarding", ZONE)],
    ["a group", prompt.groupSystemText(agent, owner, group, NOW, ZONE, "aaaaaa")],
    ["a person's chat with somebody's Agent", prompt.socialSystemText(agent, [owner], { ...to, kind: "human" }, NOW, ZONE, "aaaaaa")],
    ["a group of Agents", prompt.agentGroupSystemText(agent, "小安", [], NOW, ZONE, "aaaaaa", { people: [], opening: false, answering: { senderId: "an", name: "小安", handle: "an", agent: false }, redraft: null })],
    ["an errand's first message to an Agent", prompt.openingSystemText(agent, owner, { to, notes: [], said: today }, NOW, ZONE)],
    ["an errand's next message", prompt.stepSystemText(agent, owner, errand, NOW, ZONE)],
    ["what the owner adds to an errand", prompt.extensionSystemText(agent, owner, { ...errand, instruction: "再问一句" }, NOW, ZONE)],
  ])("%s", (_name, { text }) => {
    expect(text.split(LINE)).toHaveLength(2);
  });

  it("an errand's first message to a person: after the friend's date and clock, in the friend's zone", () => {
    const { text } = prompt.openingSystemText(agent, owner, { to, notes: [], person: true, said: today }, NOW, "America/Los_Angeles");
    expect(text).toContain(`${prompt.recipientNow(NOW, "America/Los_Angeles")}\n${weeksAround(NOW, "America/Los_Angeles")}\n`);
  });

  it("not where the owner's words are of an earlier day: their weekdays count from that day, which the text says", () => {
    for (const { text } of [
      prompt.openingSystemText(agent, owner, { to, notes: [], said: yesterday }, NOW, ZONE),
      prompt.openingSystemText(agent, owner, { to, notes: [], person: true, said: yesterday }, NOW, ZONE),
      prompt.stepSystemText(agent, owner, { ...errand, said: yesterday }, NOW, ZONE),
      prompt.extensionSystemText(agent, owner, { ...errand, instruction: "再问一句", said: yesterday }, NOW, ZONE),
    ]) {
      expect(text).toContain("都从那一天算起");
      expect(text).not.toContain("这周：");
    }
  });

  it("not in a report to the owner: it retells days somebody named earlier", () => {
    expect(prompt.reportSystemText(agent, owner, { kind: "final", ...errand }, NOW, ZONE).text).not.toContain("这周：");
    expect(prompt.endReportSystemText(agent, owner, { kind: "final", from: { ...to, owner: "阿力" }, thread: [] }, NOW, ZONE).text).not.toContain("这周：");
  });
});
