import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DELETION_GRACE_DAYS } from "../src/accounts/withdraw.ts";
import type { RunTicket } from "../src/agents/runtime/port.ts";
import { guideText, type GuideSwitches } from "../src/agents/tools/guide-text.ts";
import { APP_GUIDE, createToolbox, CURRENT_TIME, type RunScope, type ToolDeps } from "../src/agents/tools/index.ts";
import { DEFAULT_TOOLS } from "../src/config.ts";
import { RECALL_MINUTES } from "../src/messages/recall.ts";
import { weight } from "../src/metering/tokens.ts";

/**
 * The guide to the app (tools/guide.ts, tools/guide-text.ts): what an Agent looks into when a person asks how something is done here.
 * What it says must be what the page says: every 「label」 of it is looked for in the web's source.
 */
const ON: GuideSwitches = { social: true, asks: true, office: true, pictures: true, web: true, timers: true };
const OFF: GuideSwitches = { social: false, asks: false, office: false, pictures: false, web: false, timers: false };

const WEB = path.join(import.meta.dirname, "..", "..", "web", "src");
/** The web's source without its comments: a label only spoken of there is on no page. */
const source = readdirSync(WEB, { recursive: true, encoding: "utf8" })
  .filter((f) => /\.jsx?$/.test(f))
  .map((f) => readFileSync(path.join(WEB, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, ""))
  .join("\n");
/** `label` stands there as a whole: a string of its own, or all the words between two tags. */
const onThePage = (label: string): boolean => {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`["'\`>]\\s*${escaped}\\s*["'\`<]`).test(source);
};
const labelsOf = (text: string): string[] => [...new Set([...text.matchAll(/「([^」]+)」/g)].map((m) => m[1]!))];

describe("the guide's text", () => {
  it("names nothing that is not on a page: every 「label」 stands in app/web/src as it is written here", () => {
    const labels = labelsOf(guideText(ON));
    expect(labels.length).toBeGreaterThan(50);
    expect(labels.filter((label) => !onThePage(label))).toEqual([]);
    // (The search finds what is there, and not what is not.)
    expect([onThePage("发起群聊"), onThePage("发起群"), onThePage("扫一扫")]).toEqual([true, false, false]);
  });

  it("is short: under 2200 tokens, and whole in one tool result", () => {
    expect(weight(guideText(ON))).toBeLessThan(2200);
    expect(weight(JSON.stringify({ guide: guideText(ON) }))).toBeLessThan(DEFAULT_TOOLS.resultMaxWeight);
  });

  it("speaks only of what the site has: a switch that is off takes its words out", () => {
    const said: Array<[keyof GuideSwitches, RegExp]> = [
      ["social", /别人怎么用我的 Agent/],
      ["asks", /转告/],
      ["office", /Excel/],
      ["pictures", /画图/],
      ["web", /上网|联网搜索/],
      ["timers", /到点/],
    ];
    for (const [key, words] of said) {
      expect([key, words.test(guideText({ ...OFF, [key]: true }))]).toEqual([key, true]);
      expect([key, words.test(guideText({ ...ON, [key]: false }))]).toEqual([key, false]);
    }
  });

  it("says what a chat's row offers, and who can stop an Agent", () => {
    const text = guideText(ON);
    for (const words of ["「标为未读」「不显示该聊天」（有新消息会再出现", "主人或单独聊天里问你的人能点「停止生成」", "谁都能点「让 Agent 停下」", "电脑和安卓浏览器在「通知」下点「打开」"]) expect(text).toContain(words);
    expect(text).not.toContain("没有群头像");
  });

  it("says how a part of a message is copied: from the menu anywhere, and with a mouse in the message itself", () => {
    expect(guideText(ON)).toContain("只要其中几个字，点「选择文字」，电脑上也可以直接拖选。");
  });

  it("says where a message is forwarded, and no longer that it cannot be", () => {
    const [there, missing] = guideText(ON).split(" 没有：");
    expect(there).toContain("有「回复」「复制」「转发」「撤回」「举报」；要转发几条，点「多选」选好，再点「逐条转发」或「合并转发」");
    expect(missing).not.toContain("转发");
  });

  it("says where a chat is cleared, whose side that is and that it cannot be undone, and no longer that there is no such thing", () => {
    const [there, missing] = guideText(ON).split(" 没有：");
    expect(there).toContain("「清空聊天记录」（只清自己这边，找不回来；别人那边还在，Agent 也还记得）");
    expect(missing).not.toContain("清空");
  });

  it("takes its numbers from where they are kept", () => {
    expect(guideText(ON)).toContain(`不到 ${RECALL_MINUTES} 分钟的消息`);
    expect(guideText(ON)).toContain(`申请删除后 ${DELETION_GRACE_DAYS} 天内`);
  });
});

describe("the tool", () => {
  const RUN: RunTicket = { id: "r1", conversationId: "c1", agentId: "a1", ownerId: "o1" };
  const depsWith = (over: Partial<Record<keyof ToolDeps, unknown>> = {}): ToolDeps =>
    ({ config: { tools: DEFAULT_TOOLS, errands: { ownWordSearches: 3, stepSearches: 1 } }, ...over }) as unknown as ToolDeps;
  const guideFrom = async (deps: ToolDeps) => {
    const { output } = await createToolbox(deps).run({ ...RUN, place: "own" } as RunScope, { id: "t", name: APP_GUIDE, input: {} }, new AbortController().signal);
    return (output as { guide: string }).guide;
  };

  it("is offered wherever the clock is, once a reply, but in no errand", () => {
    const box = createToolbox(depsWith());
    for (const place of ["own", "group", "social"] as const) {
      const offer = box.offer(RUN, { place });
      expect(offer.tools.filter((t) => t.name === APP_GUIDE)).toHaveLength(1);
      expect(offer.tools.some((t) => t.name === CURRENT_TIME)).toBe(true);
      expect(offer.perTool[APP_GUIDE]).toBe(1);
      expect(offer.kinds).not.toHaveProperty(APP_GUIDE);
    }
    for (const errand of ["opening", "step", "answer"] as const) {
      const offer = box.offer(RUN, { place: "social", errand });
      expect([errand, offer.tools.some((t) => t.name === APP_GUIDE), Object.hasOwn(offer.perTool, APP_GUIDE)]).toEqual([errand, false, false]);
    }
  });

  it("says when to look, takes no argument, and answers with the text for this site", async () => {
    const spec = createToolbox(depsWith()).offer(RUN, { place: "own" }).tools.find((t) => t.name === APP_GUIDE)!;
    expect(spec.description).toMatch(/怎么做、在哪里、有没有某个功能.*先看它再回答，不要凭印象说.*和这个应用无关的事不用看/s);
    expect(spec.parameters).toEqual({ type: "object", properties: {}, additionalProperties: false });
    expect(await guideFrom(depsWith())).toBe(guideText(OFF));
    expect(await guideFrom(depsWith({
      config: { tools: DEFAULT_TOOLS, social: { enabled: true }, errands: { crossOwner: true }, siteModelOffice: "on" }, pictures: {}, webEngine: {}, judge: {},
    }))).toBe(guideText(ON));
  });
});
