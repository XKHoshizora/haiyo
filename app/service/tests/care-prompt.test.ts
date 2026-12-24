import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HELP_PAGE_NAME, HELP_PAGE_OPEN } from "../../shared/help-page.mjs";
import * as prompt from "../src/agents/runtime/prompt.ts";
import { CARE, carePassage, type SystemText } from "../src/agents/runtime/prompt.ts";
import { weight } from "../src/metering/tokens.ts";

/**
 * What every reply is told of somebody who may want to die (docs/design/2026-12-23-someone-in-distress.md, slice 1). No judgement stands
 * before it, so it must be in every text an Agent speaks from: a way of asking a model that has a persona and not this fails here.
 */
const SRC = path.join(import.meta.dirname, "..", "src");
const NOW = new Date("2026-12-23T04:00:00Z");
const ZONE = "Asia/Shanghai";
const owner = { displayName: "小安" };
const to = { name: "乙", handle: "li.yi" };
const agent = (persona: string) => ({ name: "小助手", handle: "an.bot", persona, ownerAppellation: null });
const group = { title: null, people: [], agents: [], more: false, morePeople: false };
const errand = { to, opening: "你好", instructions: [], notes: [], thread: [{ from: "them", text: "好的" }] };

/** Every way each builder of prompt.ts makes a reply's text, by the builder's name. */
const builders: Record<string, Record<string, (persona: string) => SystemText>> = {
  systemText: {
    "its owner's chat": (p) => prompt.systemText(agent(p), owner, NOW, "normal", ZONE),
    "a hello": (p) => prompt.systemText(agent(p), owner, NOW, "hello", ZONE),
    "the first talks, before there is a persona": () => prompt.systemText(agent(""), owner, NOW, "onboarding", ZONE),
  },
  groupSystemText: {
    called: (p) => prompt.groupSystemText(agent(p), owner, group, NOW, ZONE, "aaaaaa"),
    unasked: (p) => prompt.groupSystemText(agent(p), owner, group, NOW, ZONE, "aaaaaa", true),
  },
  socialSystemText: { "a visitor": (p) => prompt.socialSystemText(agent(p), [owner], { ...to, kind: "human" }, NOW, ZONE, "aaaaaa") },
  agentGroupSystemText: {
    "a group of Agents": (p) => prompt.agentGroupSystemText(agent(p), "小安", [], NOW, ZONE, "aaaaaa", { people: [], opening: false, answering: { senderId: "an", name: "小安", handle: "an", agent: false }, redraft: null }),
  },
  friendSystemText: { "a friend's chat": (p) => prompt.friendSystemText(agent(p), owner, { ...to, id: "li.yi", intro: "", field: "", ownerId: "ali", ownerName: "阿力", ownerHandle: "ali" }, NOW, ZONE, "aaaaaa") },
  openingSystemText: {
    "to an Agent": (p) => prompt.openingSystemText(agent(p), owner, { to, notes: [] }, NOW, ZONE),
    "to a person": (p) => prompt.openingSystemText(agent(p), owner, { to, notes: [], person: true }, NOW, ZONE),
  },
  reportSystemText: { "to its owner": (p) => prompt.reportSystemText(agent(p), owner, { kind: "final", ...errand }, NOW, ZONE) },
  endReportSystemText: { "to its owner": (p) => prompt.endReportSystemText(agent(p), owner, { kind: "final", from: { ...to, owner: "阿力" }, thread: [] }, NOW, ZONE) },
  stepSystemText: {
    "with an Agent": (p) => prompt.stepSystemText(agent(p), owner, errand, NOW, ZONE),
    "with a person": (p) => prompt.stepSystemText(agent(p), owner, { ...errand, person: true }, NOW, ZONE),
  },
  extensionSystemText: { "with a person": (p) => prompt.extensionSystemText(agent(p), owner, { ...errand, instruction: "再问一句", person: true }, NOW, ZONE) },
};
const every = Object.entries(builders).flatMap(([name, ways]) => Object.entries(ways).map(([way, build]) => [`${name}: ${way}`, build] as const));

describe("in every text an Agent speaks from", () => {
  const source = readFileSync(path.join(SRC, "agents", "runtime", "prompt.ts"), "utf8");

  it("every builder there is, is walked here: a new one is added to the list above, and then has to carry it", () => {
    const made = source
      .split(/^(?=export )/m)
      .filter((s) => /^export function \w+\(\s*agent\b/.test(s) && /^\): SystemText \{$/m.test(s))
      .map((s) => /^export function (\w+)/.exec(s)![1]);
    expect(made.length).toBeGreaterThan(8);
    expect(Object.keys(builders).sort()).toEqual(made.sort());
  });

  it("nothing else tells a model it is an Agent, and a persona is introduced in one place, which adds the passage", () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && readFileSync(path.join(SRC, f), "utf8").includes("你是「"));
    // The mention (memory/digest.ts) answers nothing anybody said, and is told to say nothing when its owner is low; the week's writing
    // about itself (memory/self-writer.ts) answers nobody either, and is told to write nothing of its owner.
    expect(files.map((f) => f.split(path.sep).join("/")).sort()).toEqual(["agents/runtime/prompt.ts", "memory/digest.ts", "memory/self-writer.ts"]);
    expect(source.match(/\$\{PERSONA_HEADING\}/g)).toHaveLength(1);
  });

  it.each(every)("%s: once, right after the persona, and with no persona too", (name, build) => {
    for (const persona of ["", "说话刻薄，爱挖苦人。"]) {
      const { text, rest } = build(persona);
      expect([text.split(CARE).length, rest.split(CARE).length]).toEqual([2, 2]);
      if (persona !== "" && !name.includes("before there is a persona")) expect(text).toContain(`${persona}\n\n${CARE}`);
    }
  });

  it("stays from one reply to the next where the text is arranged for a cache", () => {
    const { text, stays } = prompt.systemText(agent("说话刻薄。"), owner, NOW, "normal", ZONE, undefined, true, "zh", true, "长相：短发。", true);
    expect(text.slice(0, stays).endsWith(`说话刻薄。\n\n${CARE}`)).toBe(true);
  });
});

describe("what it says", () => {
  it("names the page only while there is one: an Agent never sends anybody to a page that is not there", () => {
    expect(CARE).toBe(carePassage(HELP_PAGE_OPEN));
    expect(carePassage(true)).toContain(`「设置 › ${HELP_PAGE_NAME}」`);
    expect(carePassage(false)).not.toMatch(/设置 ›|需要帮助时|页面/);
    expect(carePassage(false)).toContain("现在就有人可以说说话");
  });

  it.each([true, false])("with the page %s: holds no number, asks for none and for no method, and lets jokes and complaints be before anything else", (open) => {
    const said = carePassage(open);
    expect(said).not.toMatch(/[0-9０-９]/);
    for (const part of ["任何电话号码都不要写，急救的也一样", "具体方法", "你自己的口吻", "对方的语言", "直接问一次", "说不准的，不要这样问", "那句话就过去了", "没有自己大家会更好", "一句「没事」「当我没说」不算数", "要走时再问一次"]) expect([part, said.includes(part)]).toEqual([part, true]);
    // Everyday talk is most of what anybody says. Named last, it did not hold: a complaint was answered by asking whether the person wants to die.
    expect(said.split("\n")[0]).toMatch(/「累死了」.*照你的人格接着聊.*真正伤心的事.*别拿它开玩笑/);
  });

  it.each([true, false])("with the page %s: is short enough to stand in every reply", (open) => {
    expect(weight(carePassage(open))).toBeLessThan(620);
  });
});
