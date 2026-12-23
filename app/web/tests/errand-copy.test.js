import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import * as copy from "../src/data/errandCopy.js";

// Errands (托办), Step 0: the web's sentences, in one place (data/errandCopy.js), against the plan's rules and the service's own lines.

const NAMES = { a: "阿梅", b: "老周", x: "小林", y: "小米", yHandle: "zhou.xiaomi" };

/** Every string the module can produce: its constants (at any depth) and what each function returns for a few sample arguments. */
function everyString() {
  const out = [];
  const walk = (v) => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  for (const value of Object.values(copy)) {
    if (typeof value === "function") {
      for (const args of [[NAMES], [10], ["小米"], [3, NAMES], ["小米", 3], ["done", NAMES]]) {
        try {
          walk(value(...args));
        } catch {
          // A function that does not take these arguments: its other samples speak for it.
        }
      }
    } else walk(value);
  }
  return out;
}

/** The service's sentences of an errand line (conversations/system.ts `ERRAND_LINES`) and its codes (errands/types.ts `LineCode`), read from its source. */
function serviceLines() {
  const system = readFileSync("../service/src/conversations/system.ts", "utf8");
  const block = /const ERRAND_LINES[^{]*\{([\s\S]*?)\n\};/.exec(system)[1];
  const lines = Object.fromEntries([...block.matchAll(/^\s*(\w+): "([^"]*)",/gm)].map((m) => [m[1], m[2]]));
  const types = readFileSync("../service/src/errands/types.ts", "utf8");
  const union = /export type LineCode =([\s\S]*?);/.exec(types)[1];
  const codes = [...union.matchAll(/"(\w+)"/g)].map((m) => m[1]);
  return { lines, codes };
}

describe("errandCopy", () => {
  test("no sentence calls an Agent 「它」 or has an exclamation mark; the vault is always 「保险箱」", () => {
    const all = everyString();
    expect(all.length).toBeGreaterThan(40);
    for (const s of all) {
      expect([s, s.includes("它")]).toEqual([s, false]);
      expect([s, /[!！]/.test(s)]).toEqual([s, false]);
      expect([s, /保险柜|金库|密室|vault/i.test(s)]).toEqual([s, false]);
      if (s.includes("保险")) expect([s, s.includes("保险箱")]).toEqual([s, true]);
    }
  });

  test("no sentence has a space beside a name: people do not write one", () => {
    const names = [NAMES.a, NAMES.b, NAMES.x, NAMES.y].join("|");
    const spaced = new RegExp(`(?:${names}) [\\u4e00-\\u9fff]|[\\u4e00-\\u9fff] (?:${names})`);
    const said = [
      ...copy.LINE_CODES.map((code) => copy.lineText(code, NAMES)),
      ...Object.values(copy).filter((f) => typeof f === "function" && f !== copy.lineText).map((f) => String(f(NAMES, 3))),
      ...[copy.sentLine, copy.bannerTurn, copy.underReplyNotes].map((f) => f(NAMES.y, 3)),
    ];
    expect(said.length).toBeGreaterThan(60);
    expect(said.filter((s) => spaced.test(s))).toEqual([]);
  });

  test("lineText says the service's sentence for every LineCode (the two lists compared)", () => {
    const { lines, codes } = serviceLines();
    // (13 since integration part 2, seam 5: `too_long`; 27 since milestone 2's S0a, its 14 new lines; 28 since the errand to a person's P2,
    // `unreachable`. P3 adds `declined_by_person`, P5 `no_reply`: the web says both already (task P6), so until the service has them they
    // are the web's only codes the service lacks — and their sentences are the build notes' own.)
    expect(codes.length).toBeGreaterThanOrEqual(28);
    for (const code of ["provisional", "provisional_b", "fuse_turns", "fuse_hours", "done_b", "ended_b", "points_self", "share_self", "privacy_spent", "peer_stopped", "stopped_b", "no_summary", "no_summary_b", "late_spent", "unreachable"]) {
      expect([code, codes.includes(code)]).toEqual([code, true]);
    }
    const ahead = { declined_by_person: "{Y}没有回答。", no_reply: "{Y}还没回复，这次已结束。" };
    const notYet = Object.keys(ahead).filter((code) => !codes.includes(code));
    expect(Object.keys(lines).sort()).toEqual([...codes].sort());
    expect([...copy.LINE_CODES].sort()).toEqual([...codes, ...notYet].sort());
    const fill = (t) => t.replace(/\{([ABXY])\}/g, (_, k) => NAMES[k.toLowerCase()]);
    for (const code of codes) expect([code, copy.lineText(code, NAMES)]).toEqual([code, fill(lines[code])]);
    for (const code of notYet) expect([code, copy.lineText(code, NAMES)]).toEqual([code, fill(ahead[code])]);
    expect(copy.lineText("unreachable", NAMES)).toBe("联系不上小米，这次已结束。");
    // What X may use of A's points is used up — the allowance and the balance, or the balance alone for a model that is paid for: never
    // "today's points" while some of A's free amount is left.
    expect(copy.lineText("points_self", NAMES)).toBe("小林能用的点数用完了，这次先停在这里。");
    expect(copy.lineText("declined_by_person", NAMES)).toBe("小米没有回答。");
    expect(copy.lineText("no_reply", NAMES)).toBe("小米还没回复，这次已结束。");
    expect(copy.lineText("surprise", NAMES)).toBe("托办有了新进展");
    // (One life §4: the line a close writes when it removed X's unsent supplement — the service's sentence, read above as well.)
    expect(copy.lineText("supplement_unsent", NAMES)).toBe("小林还没发出的补充没有发给小米。");
    // (A thread stopped with things open whose summary will not be written: nothing is said of a summary, to A or to B.)
    expect([copy.lineText("unsettled", NAMES), copy.lineText("unsettled_b", NAMES)]).toEqual(["先谈到这里，还有没定的。", "先谈到这里，还有没定的。"]);
  });

  test("one life §6: a closed card to a friend says how it closed, from the wire's `close` alone", () => {
    const n = { x: "小助", y: "小周" };
    expect(copy.personClosedText("answered", n)).toBe("已办完");
    expect(copy.personClosedText("answered", n, true)).toBe("已办完。");
    expect(copy.personClosedText("ended_other", n)).toBe("小周结束了这次提问。");
    expect(copy.personClosedText("ended_other", n, true)).toBe("小周结束了这次提问。");
    expect(copy.personEndedOther(n)).toBe("小周结束了这次提问。");
    for (const code of ["ended_self", "declined_by_person", "no_reply", "unreachable", "supplement_unsent"]) {
      expect([code, copy.personClosedText(code, n)]).toEqual([code, copy.lineText(code, n)]);
    }
    // (P's value, an unknown code, or none: the plain ended words.)
    for (const close of ["closed", "surprise", null, undefined]) expect(copy.personClosedText(close, n)).toBe("这次已结束。");
  });

  test("an errand to a person: the question card, the chip and A's card for a friend say the design's words (Revision 2)", () => {
    const n = { a: "阿梅", x: "小林", y: "小周", yHandle: "zhou" };
    expect(copy.questionHead(n)).toBe("小林替阿梅来问 · 阿梅看得到这里的对话");
    expect([copy.questionLead(n), copy.questionSees(n)]).toEqual(["小林替阿梅来问", "阿梅看得到这里的对话"]);
    expect(copy.questionHeadOwner(n)).toBe("小林替你问小周");
    expect(copy.DECLINE).toBe("不回答");
    expect(copy.QUESTION_ENDED).toBe("这个问题已经结束");
    expect(copy.replyChip(n)).toBe("回复阿梅的问题");
    expect(copy.replyChipRemove(n)).toBe("取消回复阿梅的问题");
    expect(copy.threadTag(n)).toBe("阿梅的问题");
    expect(copy.THREAD_TAG_MINE).toBe("你的问题");
    expect(copy.REPLY_TEXT_ONLY).toBe("回复问题时只能发文字，附件请去掉上面的回复再发");
    expect(copy.PERSON_WHOSE).toBe("好友");
    expect(copy.cardTitlePerson(n)).toBe("托办 · 小周 @zhou");
    expect(copy.cardTitlePerson({ ...n, yHandle: "" })).toBe("托办 · 小周");
    const H = 3600_000;
    expect(copy.answerWithin(72 * H)).toBe("3 天内可以回答");
    // (Rounded DOWN, fix round 1 item 7 — 49 hours left is 2 days; task R6: days with a slack of one hour before flooring, so a fresh card
    // a minute old still reads 3 天 and at most an hour more than is left is promised.)
    expect(copy.answerWithin(49 * H)).toBe("2 天内可以回答");
    expect(copy.answerWithin(48 * H)).toBe("2 天内可以回答");
    expect(copy.answerWithin(48 * H - 1)).toBe("2 天内可以回答");
    expect(copy.answerWithin(47 * H - 1)).toBe("46 小时内可以回答");
    expect(copy.answerWithin(H + 1)).toBe("1 小时内可以回答");
    expect(copy.answerWithin(H)).toBe("1 小时内可以回答");
    expect(copy.answerWithin(H - 1)).toBe("59 分钟内可以回答");
    expect(copy.answerWithin(1)).toBe("1 分钟内可以回答");
    expect(copy.personWhose({ yHandle: "ann" })).toBe("@ann · 好友");
    expect(copy.personWhose({ yHandle: "" })).toBe("好友");
    expect([copy.DECLINED_HERE, copy.UNDO_DECLINE, copy.REPLY_THIS]).toEqual(["已选择不回答", "撤销", "回复这个问题"]);
  });

  test("the small functions put the names where the plan's table has them", () => {
    expect(copy.holdingLine(10)).toBe("10 秒后发出");
    expect(copy.sentLine("小米")).toBe("已发给小米");
    expect(copy.cardTitle(NAMES)).toBe("托办 · 老周的小米 @zhou.xiaomi");
    expect(copy.receivedText(NAMES)).toBe("阿梅的小林替阿梅来找小米谈一件事。你可以直接在那段对话里说。");
    // Design A splits the same sentence over the card's head and body; the parts are the sentence's own words.
    expect(copy.receivedWho(NAMES)).toBe("阿梅的小林");
    expect(copy.receivedWhy(NAMES)).toBe("替阿梅来找小米谈一件事");
    expect(copy.RECEIVED_SAY_THERE).toBe("你可以直接在那段对话里说。");
    expect(copy.cardTo(NAMES)).toBe("发给小米");
    expect(copy.cardWhose(NAMES, false)).toBe("老周的 Agent");
    expect(copy.cardWhose(NAMES, true)).toBe("你的 Agent");
    expect(copy.vaultChipText(1)).toBe("用到了保险箱里的 1 条");
    expect(copy.notesChipText(3)).toBe("参考了 3 条记忆");
    expect(copy.vaultCountText(1)).toBe("用到了保险箱里的 1 条 ›");
    expect(copy.headerTwoOwners(NAMES)).toBe("这是小林和老周的小米的对话，老周也能看到。你发言时，对方会看到你是小林的主人。");
    expect(copy.contactRow(NAMES)).toBe("小林想和老周的小米对话 · 等待同意");
    expect(copy.receivedCause("others_limit", NAMES)).toBe("今天别人能用的额度用完了");
    expect(copy.receivedCause("asker_share", NAMES)).toBe("阿梅今天托办能用的份额用完了");
    expect(copy.receivedCause("paused", NAMES)).toBe("小米已暂停");
    expect(copy.receivedCause("model", NAMES)).toBe("模型用不了");
    expect(copy.receivedCause("lost", NAMES)).toBeNull();
  });
});
