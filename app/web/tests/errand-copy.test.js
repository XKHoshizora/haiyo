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

  test("lineText says the service's sentence for every LineCode (the two lists compared)", () => {
    const { lines, codes } = serviceLines();
    // (13 since integration part 2, seam 5: `too_long`; 27 since milestone 2's S0a, its 14 new lines.)
    expect(codes.length).toBe(27);
    for (const code of ["provisional", "provisional_b", "fuse_turns", "fuse_hours", "done_b", "ended_b", "points_self", "share_self", "privacy_spent", "peer_stopped", "stopped_b", "no_summary", "no_summary_b", "late_spent"]) {
      expect([code, codes.includes(code)]).toEqual([code, true]);
    }
    expect(Object.keys(lines).sort()).toEqual([...codes].sort());
    expect([...copy.LINE_CODES].sort()).toEqual([...codes].sort());
    const fill = (t) => t.replace(/\{([ABXY])\}/g, (_, k) => NAMES[k.toLowerCase()]);
    for (const code of codes) expect([code, copy.lineText(code, NAMES)]).toEqual([code, fill(lines[code])]);
    expect(copy.lineText("surprise", NAMES)).toBe("托办有了新进展");
  });

  test("the small functions put the names where the plan's table has them", () => {
    expect(copy.holdingLine(10)).toBe("10 秒后发出");
    expect(copy.sentLine("小米")).toBe("已发给 小米");
    expect(copy.cardTitle(NAMES)).toBe("托办 · 老周 的 小米 @zhou.xiaomi");
    expect(copy.receivedText(NAMES)).toBe("阿梅 的 小林 替 阿梅 来找 小米 谈一件事。你可以直接在那段对话里说。");
    // Design A splits the same sentence over the card's head and body; the parts are the sentence's own words.
    expect(copy.receivedWho(NAMES)).toBe("阿梅 的 小林");
    expect(copy.receivedWhy(NAMES)).toBe("替 阿梅 来找 小米 谈一件事");
    expect(copy.RECEIVED_SAY_THERE).toBe("你可以直接在那段对话里说。");
    expect(copy.cardTo(NAMES)).toBe("发给 小米");
    expect(copy.cardWhose(NAMES, false)).toBe("老周 的 Agent");
    expect(copy.cardWhose(NAMES, true)).toBe("你的 Agent");
    expect(copy.vaultChipText(1)).toBe("用到了保险箱里的 1 条");
    expect(copy.notesChipText(3)).toBe("参考了 3 条记忆");
    expect(copy.vaultCountText(1)).toBe("用到了保险箱里的 1 条 ›");
    expect(copy.headerTwoOwners(NAMES)).toBe("这是 小林 和 老周 的 小米 的对话，老周 也能看到。你发言时，对方会看到你是 小林 的主人。");
    expect(copy.contactRow(NAMES)).toBe("小林 想和 老周 的 小米 对话 · 等待同意");
    expect(copy.receivedCause("others_limit", NAMES)).toBe("今天别人能用的额度用完了");
    expect(copy.receivedCause("asker_share", NAMES)).toBe("阿梅 今天托办能用的份额用完了");
    expect(copy.receivedCause("paused", NAMES)).toBe("小米 已暂停");
    expect(copy.receivedCause("model", NAMES)).toBe("模型用不了");
    expect(copy.receivedCause("lost", NAMES)).toBeNull();
  });
});
