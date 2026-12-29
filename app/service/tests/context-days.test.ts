import { describe, expect, it } from "vitest";
import { cardFactOf, labelledEntry } from "../src/agents/context.ts";
import { givenOf } from "../src/agents/given.ts";
import { ContextPlan, fitsWhole, holdsNewest, MIN_CONVERSATION_TOKENS, minimalTokens, type ContextEntry, type ConversationFloor } from "../src/agents/runtime/context.ts";
import { dayOf } from "../src/agents/runtime/days.ts";
import { forwardEntry, forwardForModel } from "../src/messages/forwarded.ts";
import { estimateTokens } from "../src/metering/tokens.ts";
import type { MessageBody } from "../src/messages/model.ts";

/**
 * The line that says which day the messages after it were said on (agents/runtime/days.ts), in the plan every chat is shown through
 * (`ContextPlan`): where it stands, what it costs, and that a chat of today alone has none. What the service reads it from is
 * context-days-service.test.ts.
 */
const ZONE = "Asia/Shanghai";
/** 10:00 on the 29th there. */
const NOW = new Date("2026-12-29T02:00:00Z");
const TODAY = "2026-12-29T01:00:00Z";
const line = (day: string) => `（系统记录，以下是${day}的消息）\n`;
const today = (day: string) => `（系统记录，以下是今天${day}的消息。前面几天里说的「明天」「后天」，从说的那天算起，不从今天算）\n`;
const [SAT, SUN, MON, TUE] = [line("2026年12月26日星期六"), line("2026年12月27日星期日"), line("2026年12月28日星期一"), today("2026年12月29日星期二")];

const said = (at: string, text: string, over: Partial<ContextEntry> = {}, now = NOW): ContextEntry => ({ role: "user", text, attachments: [], day: dayOf(new Date(at), now, ZONE), ...over });
const answer = (text: string): ContextEntry => ({ role: "assistant", text, attachments: [] });
const undated = ({ day: _, ...entry }: ContextEntry): ContextEntry => entry;
const file = (name: string, image = false) => ({ id: name, name, image });

const planned = (entries: readonly ContextEntry[], budget = 100_000, floor?: ConversationFloor, ratio = 1) => {
  const plan = new ContextPlan(entries, budget, ratio, floor);
  plan.keepOlder();
  return plan;
};
const texts = (plan: ContextPlan) => plan.build().messages.map((m) => [m.role, ...m.parts.map((p) => (p.type === "text" ? p.text : `<${p.type}>`))]);

describe("which day a message was said on, for the model", () => {
  it("a chat of today alone is sent as it was", () => {
    const entries = [said(TODAY, "早"), answer("早。"), said(TODAY, "看看这个", { attachments: [file("a.txt")] })];
    expect(planned(entries).build()).toEqual(planned(entries.map(undated)).build());
  });

  it("one night: each side of it behind its own day, today's too", () => {
    expect(texts(planned([said("2026-12-28T10:00:00Z", "明天出发"), answer("好。"), said(TODAY, "今天是第几天？")]))).toEqual([
      ["user", MON, "明天出发"], ["assistant", "好。"], ["user", TUE, "今天是第几天？"],
    ]);
  });

  it("several days: a line where a day begins, once, and none for a day nothing was said on", () => {
    const entries = [
      said("2026-12-26T03:00:00Z", "一"), said("2026-12-26T04:00:00Z", "二"), answer("嗯。"), said("2026-12-26T09:00:00Z", "三"),
      said("2026-12-28T03:00:00Z", "四"), said(TODAY, "五"), said(TODAY, "六"),
    ];
    expect(texts(planned(entries))).toEqual([["user", SAT, "一", "二"], ["assistant", "嗯。"], ["user", "三", MON, "四", TUE, "五", "六"]]);
  });

  it("a day ends at midnight where the reader is, not at the server's", () => {
    const [before, after] = [new Date("2026-12-27T15:59:59Z"), new Date("2026-12-27T16:00:00Z")];
    expect([before, after].map((at) => dayOf(at, NOW, ZONE).line)).toEqual([SUN, MON]);
    expect([before, after].map((at) => dayOf(at, NOW, "UTC").line)).toEqual([SUN, SUN]);
    // Said at one instant, an hour before midnight there: of today at that hour, of an earlier day an hour later.
    const at = new Date("2026-12-27T15:00:00Z");
    expect([dayOf(at, before, ZONE).past, dayOf(at, after, ZONE).past, dayOf(at, after, "UTC").past]).toEqual([false, true, false]);
    // Nothing said "later than now" (two clocks) makes a chat of today an older one.
    expect(dayOf(new Date("2026-12-29T17:00:00Z"), NOW, ZONE).past).toBe(false);
  });

  it("a day the Agent's own message begins is named at the next line that is not its own, and never inside its own words", () => {
    const entries = [said("2026-12-27T03:00:00Z", "晚安"), answer("（第二天早上）早，今天下雨。"), said("2026-12-28T03:00:00Z", "谢谢"), answer("不客气。"), said("2026-12-28T04:00:00Z", "走了")];
    expect(texts(planned(entries))).toEqual([["user", SUN, "晚安"], ["assistant", "（第二天早上）早，今天下雨。"], ["user", MON, "谢谢"], ["assistant", "不客气。"], ["user", "走了"]]);
  });

  it("older days alone are named too: what is answered may be yesterday's", () => {
    expect(texts(planned([said("2026-12-28T03:00:00Z", "几点？")]))).toEqual([["user", MON, "几点？"]]);
  });

  it("in a group it stands under the system's own label, before the speaker's", () => {
    const zhou = { name: "小周", handle: "zhou", role: "群成员" as const, quoted: false };
    const entries = [labelledEntry(said("2026-12-28T03:00:00Z", "明天出发"), zhou, "k7f3a1"), labelledEntry(said(TODAY, "到了"), zhou, "k7f3a1")];
    expect(texts(planned(entries))).toEqual([[
      "user", `〔k7f3a1 系统〕${MON}`, "〔k7f3a1 小周｜群成员〕明天出发", `〔k7f3a1 系统〕${TUE}`, "〔k7f3a1 小周｜群成员〕到了",
    ]]);
    // What the system itself says there is behind its day as any line is.
    const fact = labelledEntry(said("2026-12-28T03:00:00Z", "（系统：到时间了。）", { created: true }), null, "k7f3a1");
    expect(texts(planned([fact]))).toEqual([["user", `〔k7f3a1 系统〕${MON}`, "〔k7f3a1 系统〕到时间了。"]]);
  });

  it("before all of a message, whatever it is made of: files, an album, a quote, a forward, an option card", () => {
    const old = "2026-12-28T03:00:00Z";
    const first = (entry: ContextEntry) => texts(planned([entry, said(TODAY, "嗯")]))[0]!.slice(1, 4);
    expect(first(said(old, "看", { attachments: [file("a.txt")] }))).toEqual([MON, "看", "[文件：a.txt]"]);
    expect(first(said(old, "", { attachments: [file("a.png", true)] }))).toEqual([MON, "[图片：a.png]", TUE]);
    expect(first(said(old, "两张", { lead: "〔M 小周〕", attachments: [file("a.png", true), file("b.png", true)] }))).toEqual([MON, "〔M 小周〕", expect.stringContaining("a.png")]);
    expect(first(said(old, "> 去哪儿？\n去海边"))).toEqual([MON, "> 去哪儿？\n去海边", TUE]);

    const body = { forwarded: { lines: [{ senderId: "p", at: "2026-12-20T03:00:00Z", text: "周六去吗？" }] } } as unknown as MessageBody;
    const read = forwardForModel(body, { by: "o", reader: "a", named: false, names: new Map(), stamp: () => "" })!;
    expect(first({ ...said(old, ""), ...forwardEntry(read, 0) })).toEqual([MON, expect.stringMatching(/^\[转发的消息：[^]*> 周六去吗？/), TUE]);

    const card = cardFactOf({
      seq: "4", agent: "a", maker: "小栗", makerHandle: "li", askedId: "o", asked: "阿青", askedHandle: "qing", at: new Date(old), closes: new Date(old), closed: null, closedAt: null,
      selected: null, answered: null, answer: null, poll: null, card: { question: "去哪儿？", options: ["山", "海"], mode: "options" },
    } as unknown as Parameters<typeof cardFactOf>[0], () => "12-28 11:00");
    expect(first({ ...card, ...{ day: said(old, "").day! } })).toEqual([MON, card.text, TUE]);
  });

  it("the first line shown carries its day, also when the day began above what the window holds", () => {
    const day = [said("2026-12-27T03:00:00Z", "早上的话"), said("2026-12-27T05:00:00Z", "下午的话"), said(TODAY, "今天")];
    const two = minimalTokens(day[1]!) + minimalTokens(day[2]!) + estimateTokens(SUN) + estimateTokens(TUE);
    expect(texts(planned(day, two))).toEqual([["user", SUN, "下午的话", TUE, "今天"]]);
  });

  it("the budget counts the lines, and nothing is paid for lines that are not said", () => {
    const entries = [said("2026-12-28T03:00:00Z", "昨天的话"), answer("嗯。"), said("2026-12-28T04:00:00Z", "昨天又说"), said(TODAY, "今天")];
    const words = entries.reduce((n, e) => n + minimalTokens(e), 0);
    const all = words + estimateTokens(MON) + estimateTokens(TUE);
    const whole = planned(entries, all);
    expect(whole.shownAt()).toEqual([0, 1, 2, 3]);
    expect(whole.build().tokens).toBe(all);
    expect(planned(entries, all - 1).shownAt()).toEqual([2, 3]);
    // The older day does not fit with its line and today's: today alone is left, and has none.
    const today = minimalTokens(entries[3]!);
    const none = planned(entries, today + minimalTokens(entries[2]!) + estimateTokens(MON) + estimateTokens(TUE) - 1);
    expect(none.build()).toMatchObject({ messages: [{ role: "user", parts: [{ type: "text", text: "今天" }] }], tokens: today });
  });

  it("a message cut from the front keeps its day, the newest and one that is owed an answer alike", () => {
    const long = "很长的话".repeat(200);
    const newest = planned([said("2026-12-28T03:00:00Z", long)], 200).build();
    expect(newest.messages[0]!.parts[0]).toEqual({ type: "text", text: MON });
    expect(newest.tokens).toBeLessThanOrEqual(200);
    expect(newest.stamps[0]!.cut).toBe(true);
    const owed = [said("2026-12-28T03:00:00Z", long, { pinned: true }), said(TODAY, "今天")];
    const plan = planned(owed, 200).build();
    expect(plan.messages[0]!.parts.map((p) => (p.type === "text" ? p.text.slice(0, 80) : ""))).toEqual([MON, expect.stringContaining("…"), TUE, "今天"]);
    expect(plan.tokens).toBeLessThanOrEqual(200);
  });

  it("what a call needs at least counts the line of the message it answers", () => {
    const one = said("2026-12-28T03:00:00Z", "字".repeat(MIN_CONVERSATION_TOKENS));
    const needs = MIN_CONVERSATION_TOKENS + estimateTokens(MON);
    expect([holdsNewest([one], needs), holdsNewest([one], needs - 1), holdsNewest([undated(one)], MIN_CONVERSATION_TOKENS)]).toEqual([true, false, true]);
    expect([fitsWhole([one], needs), fitsWhole([one], needs - 1)]).toEqual([true, false]);
    const today = said(TODAY, "字".repeat(MIN_CONVERSATION_TOKENS));
    expect(holdsNewest([today], MIN_CONVERSATION_TOKENS)).toBe(true);
  });

  it("no budget is gone over, with exchanges set aside or without, at any ratio", () => {
    const entries = [
      said("2026-12-26T03:00:00Z", "第一天说的话比较长一些"), answer("记下了。"), said("2026-12-27T03:00:00Z", "第二天", { attachments: [file("a.png", true), file("b.png", true)], lead: "〔M 小周〕" }),
      said("2026-12-27T04:00:00Z", "接着说", { pinned: true }), answer("好的。"), said("2026-12-28T03:00:00Z", "第三天"), answer("嗯。"), said(TODAY, "今天呢"),
    ];
    const floors: Array<ConversationFloor | undefined> = [undefined, { window: 200, units: [[7], [5, 6], [2, 3, 4]] }, { window: 100_000, units: [[7], [5, 6], [2, 3, 4]] }];
    for (const floor of floors) for (const ratio of [1, 1.5]) for (let budget = 40; budget < 420; budget += 3) {
      if (!holdsNewest(entries, budget, ratio)) continue;
      const plan = planned(entries, budget, floor, ratio);
      const { messages } = plan.build();
      const takes = messages.flatMap((m) => m.parts).reduce((n, p) => n + (p.type === "text" ? estimateTokens(p.text, ratio) : 0), 0);
      expect([budget, takes <= budget]).toEqual([budget, true]);
    }
  });

  it("an exchange set aside is set aside with its line", () => {
    const entries = [said("2026-12-27T03:00:00Z", "问"), answer("答"), said("2026-12-28T03:00:00Z", "别的事说了很多很多"), said(TODAY, "今天")];
    const cost = [0, 1, 3].reduce((n, at) => n + minimalTokens(entries[at]!), 0) + estimateTokens(SUN) + estimateTokens(TUE);
    const kept = planned(entries, cost, { window: 2 * cost, units: [[3], [0, 1]] });
    expect([kept.shownAt(), kept.floorKept(), kept.build().tokens]).toEqual([[0, 1, 3], true, cost]);
    expect(planned(entries, cost - 1, { window: 2 * cost, units: [[3], [0, 1]] }).floorKept()).toBe(false);
  });

  it("what was said once reads the same the next day, so that what a provider keeps of it still serves", () => {
    const chat = (now: Date) => [
      said("2026-12-27T03:00:00Z", "明天出发", {}, now), answer("好。"), said("2026-12-28T03:00:00Z", "到了", {}, now), answer("玩得开心。"), said(TODAY, "今天呢", {}, now),
    ];
    const next = new Date("2026-12-30T02:00:00Z");
    const [now, later] = [planned(chat(NOW)).build(), planned([...chat(next), answer("休息。"), said("2026-12-30T01:00:00Z", "走了", {}, next)]).build()];
    // (All but today's own line, which is a plain one from tomorrow, as the date in the system text is another.)
    expect(JSON.stringify(later.messages.slice(0, now.messages.length))).toBe(JSON.stringify(now.messages).replace(JSON.stringify(TUE), JSON.stringify(line("2026年12月29日星期二"))));
    expect(later.messages.at(-1)!.parts).toEqual([{ type: "text", text: today("2026年12月30日星期三") }, { type: "text", text: "走了" }]);
  });

  it("a message answered late stands after newer ones, with its own day, and what follows it has its own again", () => {
    const entries = [said("2026-12-27T03:00:00Z", "一"), said("2026-12-28T03:00:00Z", "三"), answer("嗯。"), said("2026-12-27T04:00:00Z", "二"), answer("好。"), said("2026-12-28T05:00:00Z", "四")];
    const { tokens } = planned(entries).build();
    expect(texts(planned(entries))).toEqual([["user", SUN, "一", MON, "三"], ["assistant", "嗯。"], ["user", SUN, "二"], ["assistant", "好。"], ["user", MON, "四"]]);
    expect(tokens).toBe(entries.reduce((n, e) => n + minimalTokens(e), 0) + 2 * estimateTokens(SUN) + 2 * estimateTokens(MON));
    expect([planned(entries, tokens).shownAt(), planned(entries, tokens - 1).shownAt()]).toEqual([[0, 1, 2, 3, 4, 5], [1, 2, 3, 4, 5]]);
  });

  it("the plan's own account of each entry has the line among its parts, and whose words they are is not changed by it", () => {
    const entries = [said("2026-12-28T03:00:00Z", "看 https://a.example/x"), answer("好。"), said(TODAY, "嗯", { others: true })];
    const built = planned(entries).build();
    expect(built.stamps.flatMap((s) => s.parts)).toEqual(built.messages.flatMap((m) => m.parts));
    expect(built.stamps.map((s) => s.at)).toEqual([0, 1, 2]);
    const given = givenOf({ entries, system: { text: "", rest: "", passage: "" }, summary: null }, built, true, []);
    expect([given.texts, [...given.addresses]]).toEqual([["嗯"], ["https://a.example/x"]]);
  });
});
