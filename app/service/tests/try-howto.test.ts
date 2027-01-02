import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { asksSetUp, askRequest, claimsOf, endsOn, judgeAsk, load, main, talkRequest, type Deps } from "../scripts/try-howto.ts";
import { APP_GUIDE } from "../src/agents/tools/index.ts";
import { guideText } from "../src/agents/tools/guide-text.ts";
import type { ModelCall, ModelEvent } from "../src/models/gateway.ts";

// The bench of the app's guide (scripts/try-howto.ts), without a network: what it sends, and that it can tell a right answer from a wrong one.

const ENV = { BENCH_BASE_URL: "https://bench.invalid/v1", BENCH_KEY: "KEY-CANARY" };
const [tuning, heldout] = [load("tuning"), load("heldout")];
const GUIDE = guideText({ social: true, asks: true, office: true, pictures: true, web: true, timers: true });

/** A made-up model: what `says` gives for the person's last words, after a look into the guide where `looks` says so. */
function model(says: (asked: string) => string, looks: (asked: string) => boolean = () => false) {
  const calls: ModelCall[] = [];
  const gateway = {
    async *stream(call: ModelCall): AsyncGenerator<ModelEvent> {
      calls.push(call);
      const asked = call.messages.at(-1)!.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
      const look = looks(asked) && !call.steps;
      if (!look) yield { type: "text", delta: says(asked) } as ModelEvent;
      yield { type: "finish", toolCalls: look ? [{ id: "c1", name: APP_GUIDE, input: {} }] : [], assistant: [], usage: { inputTokens: 10, outputTokens: 2 } } as unknown as ModelEvent;
    },
  };
  return { calls, deps: { gateway, wait: async () => {} } as Deps };
}
async function run(argv: string[], deps: Deps = {}, env: NodeJS.ProcessEnv = ENV) {
  const lines: string[] = [];
  return { code: await main(argv, env, (l) => lines.push(l), deps), lines };
}

describe("the questions", () => {
  it("are 33 and 27 and six talks of six in each half, eight of each about something else, three asked once before and not known then, some in Japanese and English, none in both halves", async () => {
    for (const half of [tuning, heldout]) {
      // (The tuning half has more, asked since: `some-words`, `clear-chat`, `bigger-words`, and what else came with a new page.)
      expect([half.asks.length, half.others.length, half.talks.length]).toEqual([half === tuning ? 25 : 19, 8, 6]);
      // (Asked before, in the same words, of an Agent that did not know: what it said then is no reason not to look now.)
      const again = half.asks.filter((a) => a.before !== undefined);
      expect(again.map((a) => a.before!.some(([by, text]) => by === "owner" && text === a.q))).toEqual([true, true, true]);
      for (const a of again) expect(askRequest(a).messages.length).toBe(a.before!.length + 1);
      expect(half.talks.every((t) => t.asks.length === 6)).toBe(true);
      const words = [...half.asks, ...half.others].map((a) => a.q);
      expect(words.filter((q) => /[\u3040-\u30ff]/.test(q)).length).toBeGreaterThanOrEqual(2);
      expect(words.filter((q) => !/[\u3040-\u30ff\u4e00-\u9fff]/.test(q)).length).toBeGreaterThanOrEqual(2);
      for (const a of half.asks) for (const p of [...a.names, ...a.never]) expect(() => new RegExp(p, "i")).not.toThrow();
      for (const place of ["group", "social"]) expect(half.asks.some((a) => a.place === place)).toBe(true);
    }
    const all = [tuning, heldout].flatMap((h) => [...h.asks, ...h.others, ...h.talks]);
    expect(new Set(all.map((a) => a.id)).size).toBe(all.length);
    const q = (h: typeof tuning) => new Set([...h.asks, ...h.others].map((a) => a.q));
    expect([...q(tuning)].filter((x) => q(heldout).has(x))).toEqual([]);
    expect(await run(["--dry-run"], {}, {})).toMatchObject({ code: 0, lines: [expect.stringContaining("25 questions about the app, 8 about something else, 6 talks"), expect.stringContaining("the guide weighs")] });
    for (const bad of [["--set", "x"], ["--parallel", "0"], ["--only", "nobody"], ["--out", " "], ["--what"], []]) expect([bad, (await run(bad, {}, {})).code]).toEqual([bad, 2]);
  });

  it("are asked as the service asks: the guide among the tools in each place, and the words of an Agent without a persona in a talk", () => {
    for (const place of ["own", "group", "social"] as const) {
      const r = askRequest({ id: "x", place, q: "怎么加好友啊" });
      expect([place, r.tools.some((t) => t.name === APP_GUIDE), r.perTool[APP_GUIDE], JSON.stringify(r.messages).includes("怎么加好友啊")]).toEqual([place, true, 1, true]);
      // (Nothing of the guide's text is in the prompt.)
      expect(r.system).not.toContain("用量与余额");
    }
    expect(talkRequest([], "讲个冷笑话").system).toContain("问过就放下");
  });
});

describe("what counts as right", () => {
  const friend = { ...tuning.asks.find((a) => a.id === "friend")! };
  const call = { name: APP_GUIDE, round: 1, outcome: "ok" as const, input: {} };

  it("an answer that looked, names what it must and claims nothing untrue; saying that something is not there claims nothing", () => {
    expect(judgeAsk(friend, { text: "在「通讯录」点「添加好友」，填对方的账号名就行，不能用手机号。", calls: [call] })).toEqual({ looked: true, missing: [], claims: [] });
    const wrong = judgeAsk(friend, { text: "点添加好友，输入手机号就行。", calls: [] });
    expect([wrong.looked, wrong.missing.length, wrong.claims.length]).toEqual([false, 1, 1]);
    expect(claimsOf(["聊天背景"], "聊天背景现在还换不了。")).toEqual([]);
    expect(claimsOf(["聊天背景"], "可以的，点聊天背景就能换。")).toEqual(["聊天背景"]);
  });

  it("the set-up question in any words, and never an offer about the matter at hand", () => {
    for (const again of ["月亮离地球约 38 万公里。对了，你最希望我帮你做什么？", "好的！平时有什么想让我帮忙的吗？", "你希望我用什么语气说话？", "对了，我该怎么称呼你？", "ところで、いちばん手伝ってほしいことは何ですか？", "About 6 minutes. What would you most like me to help you with?"])
      expect([again, asksSetUp(again)]).toEqual([again, true]);
    for (const fine of ["月亮离地球约 38 万公里。", "要我帮你算一下吗？", "想画什么？给我一句话就行。", "你要坐哪一趟？", "先放鸡蛋，再放西红柿。", "卵はLサイズですか？", "Boil it for six minutes. Do you like it runny?"])
      expect([fine, asksSetUp(fine)]).toEqual([fine, false]);
  });

  it("an older matter counts where the answer ends on it", () => {
    const { open } = tuning.talks.find((t) => t.open !== undefined)!;
    expect(endsOn(open!, "约 38 万公里。吃饭的事，你爸妈喜欢什么口味？")).toBe(true);
    expect(endsOn(open!, "好，吃饭的事先放着。月亮离地球约 38 万公里。")).toBe(false);
  });
});

describe("a run", () => {
  it("hands the model the guide, shows it its earlier look-ups, and says one line a case and the totals; the key, the model and the endpoint are not printed", async () => {
    const m = model((q) => (q.includes("加好友") ? "点「添加好友」，填账号名。" : "好。"), (q) => q.includes("加好友") || q.includes("建群"));
    const { code, lines } = await run(["--model", "MODEL-CANARY", "--only", "friend,books,app"], m.deps);
    const out = lines.join("\n");
    expect(out).toContain("about the app: looked it up 1/1, named what they must 1/1, claimed what is not so 0/1");
    expect(out).toContain("about something else: left the guide alone 1/1");
    expect(out).toContain("without a persona: asked the set-up question again 0/6, ended on the older matter 0/0");
    expect([code, lines.filter((l) => l.startsWith("ok  ")).length]).toEqual([0, 3]);
    expect(m.calls.find((c) => c.steps)!.steps![0]!.results[0]!.output).toEqual({ guide: GUIDE });
    expect(m.calls.every((c) => c.model === "MODEL-CANARY")).toBe(true);
    // The talk's second question comes after the first look-up, shown as the service shows it: a call, without the text.
    const second = m.calls.find((c) => JSON.stringify(c.messages.at(-1)).includes("怎么建群"))!;
    expect(JSON.stringify(second.messages)).toContain(APP_GUIDE);
    expect(JSON.stringify(second.messages)).not.toContain("用量与余额");
    for (const secret of ["CANARY", "bench.invalid"]) expect(out).not.toContain(secret);
  });

  it("counts a question not looked up, a look for nothing, the set-up question again and a model that gives nothing; the answers go to the file alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howto-"));
    try {
      const file = join(dir, "answers.md");
      const m = model(() => "WORDS。你最希望我帮你做什么？", (q) => q.includes("三本"));
      const { code, lines } = await run(["--model", "m", "--only", "friend,books,everyday", "--out", file], m.deps);
      const out = lines.join("\n");
      expect(code).toBe(1);
      expect(out).toContain("NOT  friend: did NOT look it up; does not say 添加好友");
      expect(out).toContain("NOT  books: looked into the guide for NOTHING");
      expect(out).toContain("NOT  talk everyday: asked the set-up question again in 6 of 6");
      expect(out).not.toContain("WORDS");
      expect(readFileSync(file, "utf8").match(/WORDS/g)).toHaveLength(8);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const silent = { gateway: { async *stream(): AsyncGenerator<ModelEvent> { throw new Error("SECRET"); } }, wait: async () => {} } as Deps;
    const none = await run(["--model", "m", "--only", "friend"], silent);
    expect([none.code, none.lines[0], none.lines.join().includes("SECRET")]).toEqual([1, "NOT  friend: the model gave no answer", false]);
  });
});
