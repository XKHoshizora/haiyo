import { describe, expect, it } from "vitest";
import * as prompt from "../src/agents/runtime/prompt.ts";
import { NO_NOTES, OLD_MATTER } from "../src/agents/runtime/prompt.ts";
import { timedTurn } from "../src/agents/timers/words.ts";

/**
 * An older open matter is not brought up at the end of an answer to something else (prompt.ts `OLD_MATTER`): told in the owner's chat,
 * and only of answers, so that what an Agent is there to bring up is untouched.
 */
const NOW = new Date("2026-12-23T04:00:00Z");
const ZONE = "Asia/Shanghai";
const owner = { displayName: "小安" };
const to = { name: "乙", handle: "li.yi" };
const agent = (persona: string) => ({ name: "小助手", handle: "an.bot", persona, ownerAppellation: null, memory: true });
const errand = { to, opening: "你好", instructions: [], notes: [], thread: [{ from: "them", text: "好的" }] };
const times = (text: string) => text.split(OLD_MATTER).length - 1;

describe("an older open matter in the owner's chat", () => {
  it("is left until the owner speaks of it: with a persona and without one, and where the text is arranged for a cache", () => {
    for (const forCache of [false, true]) {
      expect(times(prompt.systemText(agent("说话简短。"), owner, NOW, "normal", ZONE, NO_NOTES, true, "zh", true, "", forCache).text)).toBe(1);
      expect(times(prompt.systemText(agent(""), owner, NOW, "onboarding", ZONE, NO_NOTES, true, "zh", true, "", forCache).text)).toBe(1);
    }
  });

  it("is said of an answer to the owner, so a timer's turn, which no owner's words begin, still says what it is for", () => {
    expect(OLD_MATTER.startsWith("回答主人的话时，")).toBe(true);
    const at = NOW.toISOString();
    const turn = timedTurn({ id: "t", n: 1, said: "每天提醒我把没写完的报告写完", saidSeqs: [1], what: "提醒主人写完报告", setAt: at, at, firedAt: at }, ZONE, NOW, true);
    expect(turn).toMatch(/^（系统：主人在 .*就做「提醒主人写完报告」这一件事/);
  });

  it("what must be brought up is told without it: reports to the owner, a hello, the word that a confirmed card is in effect", () => {
    const texts = [
      prompt.reportSystemText(agent("说话简短。"), owner, { kind: "interim", waiting: true, ...errand }, NOW, ZONE),
      prompt.reportSystemText(agent("说话简短。"), owner, { kind: "final", ...errand }, NOW, ZONE),
      prompt.endReportSystemText(agent("说话简短。"), owner, { kind: "final", from: { ...to, owner: "阿力" }, thread: [] }, NOW, ZONE),
      prompt.systemText(agent("说话简短。"), owner, NOW, "hello", ZONE),
      prompt.systemText(agent(""), owner, NOW, "onboarding", ZONE, NO_NOTES, false, undefined, false),
    ];
    expect(texts.map(({ text }) => times(text))).toEqual([0, 0, 0, 0, 0]);
    expect(prompt.CONFIRMED_REMINDER).toContain("再在同一条回复里用自己的话顺带告诉主人");
  });
});

describe("the set-up question is asked once", () => {
  it("in the greeting; an answer to something else ends with that answer", () => {
    const text = prompt.systemText(agent(""), owner, NOW, "onboarding", ZONE).text;
    expect(text).toContain("问过就放下");
    expect(text).toContain("答完就停，不要在后面再加上这个问题");
    expect(text).not.toContain("每条消息只问一个问题。第一个问题");
    expect(prompt.GREETING_LINE).toContain("再问上面说的那一个问题");
    // What a person says about how the Agent should be still becomes a proposal.
    expect(text).toContain("直接整理成一份完整的人格设定，写成设定提议。");
    expect(text).toContain("<af-persona>");
  });
});
