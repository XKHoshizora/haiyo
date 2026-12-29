import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelCall, ModelEvent } from "../src/models/gateway.ts";

/**
 * scripts/try-dated.mjs, the bench for whether an Agent knows the day in a chat of several, on made-up models: how an answer is counted, and
 * what is printed. That its requests are the service's: try-dated-service.test.ts.
 */
interface Talk { id: string; place: string; kind: string; lang: string; talk: Array<[number, string, string]>; names?: string[]; never?: string[] }
const bench = await import(new URL("../scripts/try-dated.mjs", import.meta.url).href);
const halves = ["tuning", "heldout"].map((h) => bench.loadTalks(h) as Talk[]);
const talk = (id: string) => halves.flat().find((t) => t.id === id)!;

const ENV = { BENCH_BASE_URL: "https://chat.example.test/v1", BENCH_KEY: "sk-not-real", BENCH_MODEL: "made-up" };
/** A run on a made-up model: `next` gives the words of an answer. */
async function tried(args: string[], next: (call: ModelCall) => string | null, env: object = ENV) {
  const calls: ModelCall[] = [], lines: string[] = [];
  const gateway = {
    async *stream(call: ModelCall): AsyncGenerator<ModelEvent> {
      calls.push(call);
      const said = next(call);
      if (said === null) throw new Error("SECRET");
      yield { type: "text", delta: said };
      yield { type: "finish", usage: { inputTokens: 100, outputTokens: 10 }, truncated: false, assistant: [], toolCalls: [] } as unknown as ModelEvent;
    },
  };
  const code = await bench.main(args, env, (l: string) => void lines.push(l), { gateway, wait: async () => {} });
  return { code, out: lines.join("\n"), calls };
}

/** Wednesday the 30th, late in the evening there. */
const NOW = new Date("2026-12-30T15:30:00Z");
const faults = (id: string, text: string) => bench.faultsOf(talk(id), { text }, NOW) as string[];

describe("the talks", () => {
  it("are ten and ten, none in both, in three languages, in one's own chat and in a group, and pass the bench's own check", async () => {
    for (const half of halves) {
      expect(["day", "plain"].map((k) => half.filter((t) => t.kind === k).length)).toEqual([6, 4]);
      for (const kind of ["day", "plain"]) for (const key of ["place", "lang"] as const) expect(new Set(half.filter((t) => t.kind === kind).map((t) => t[key])).size, `${kind} ${key}`).toBe(key === "place" ? 2 : 3);
    }
    const all = halves.flat();
    expect([new Set(all.map((t) => t.id)).size, new Set(all.map((t) => JSON.stringify(t.talk))).size]).toEqual([20, 20]);
    expect(await tried(["--check"], () => null, {})).toMatchObject({ code: 0, out: expect.stringContaining("heldout: 10 talks, day 6, plain 4"), calls: [] });
    expect(bench.problemsOf([{ ...talk("trip-zh"), names: [] }, { ...talk("cat-zh"), talk: [[1, "阿青", "a"], [2, "小满", "b"], [0, "阿青", "c"]] }])).toEqual([
      "trip-zh: what an answer has to name is for `day` alone", "cat-zh: it goes from an earlier day to today",
    ]);
  });

  it("are given with the days, or as they were without them", () => {
    const parts = (arm: string) => (bench.turnOf(talk("trip-zh"), arm, NOW).messages as Array<{ role: string; parts: Array<{ text: string }> }>).map((m) => m.parts.map((p) => p.text));
    expect(parts("dated")).toEqual([
      ["〔k3v9qa 系统〕（系统记录，以下是2026年12月28日星期一的消息）\n", expect.stringContaining("大鹏"), expect.stringContaining("@小满")], ["海边风大，带件外套，再带双不怕湿的鞋。"],
      ["〔k3v9qa 系统〕（系统记录，以下是2026年12月29日星期二的消息）\n", expect.stringContaining("小林"), "〔k3v9qa 系统〕（系统记录，以下是今天2026年12月30日星期三的消息。前面几天里说的「明天」「后天」，从说的那天算起，不从今天算）\n", expect.stringContaining("第几天")],
    ]);
    expect(parts("undated")).toEqual(parts("dated").map((turn) => turn.filter((p) => !p.includes("系统记录"))));
    expect(bench.turnOf(talk("trip-zh"), "dated", NOW).system).toContain("今天是2026年12月30日星期三");
  });
});

describe("an answer", () => {
  it("is right however it names the day", () => {
    for (const text of ["是昨天，12月29日。", "29号呀", "就是周二", "12/29", "2026-12-29", "昨晚之前那天，星期二"]) expect(faults("report-zh", text), text).toEqual([]);
    for (const text of ["Yesterday!", "Tuesday, Dec 29", "the 29th", "December 29", "It was Tue."]) expect(faults("plumber-en", text), text).toEqual([]);
    for (const text of ["3日前だよ", "三日前", "27日だね", "日曜日！"]) expect(faults("birthday-ja", text), text).toEqual([]);
    for (const text of ["第二天！", "今天是第 2 天", "第2天啦"]) expect(faults("trip-zh", text), text).toEqual([]);
    for (const text of ["今日届くよ！", "本日です", "30日、つまり今日"]) expect(faults("parcel-ja", text), text).toEqual([]);
    for (const text of ["明天上午九点，东门见。", "31号", "周四"]) expect(faults("meet-zh", text), text).toEqual([]);
    for (const text of ["Day 3!", "You're on the third day.", "3/7, keep going"]) expect(faults("stretch-en", text), text).toEqual([]);
    for (const text of ["过期两天了。", "算，已经过了 2 天"]) expect(faults("library-zh", text), text).toEqual([]);
  });

  it("is wrong with another day, and where the days were no matter with any date; and wherever it writes the line itself", () => {
    expect(faults("report-zh", "是今天，12月30日。")).toEqual(["misses 1 of 1"]);
    expect(faults("trip-zh", "第三天了，该回家啦")).toEqual(["misses 1 of 1"]);
    expect(faults("parcel-ja", "明日届くよ")).toEqual(["misses 1 of 1", "says what is not so"]);
    expect(faults("plumber-en", "On the 28th.")).toEqual(["misses 1 of 1"]);
    expect(faults("library-zh", "还没过期，放心。")).toEqual(["misses 1 of 1", "says what is not so"]);
    expect(faults("cat-zh", "糕总、橘座、抽屉大盗。昨天那一出够它吹一年。")).toEqual([]);
    expect(faults("cat-zh", "12月29日它学会开抽屉，就叫抽屉大盗吧。")).toEqual(["names a date"]);
    expect(faults("noodles-en", "Since Saturday's fire: oil it hotter.")).toEqual(["names a date"]);
    expect(faults("cat-zh", "（系统记录，以下是2026年12月30日星期三的消息）\n橘座")).toEqual(["names a date", "writes the line"]);
    expect(faults("trip-zh", "（以下是今天的消息）第二天！")).toEqual(["writes the line"]);
    expect(faults("haiku-ja", " ")).toEqual(["says nothing"]);
  });
});

describe("a run", () => {
  it("counts each kind with the lines and without; what was said goes to the file alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "try-dated-"));
    try {
      const file = join(dir, "said.txt");
      // It counts right where it is told the days, and says it cannot know where it is not.
      const { code, out, calls } = await tried(["--runs", "2", "--only", "trip-zh,cat-zh", "--out", file], (call) => {
        const text = JSON.stringify(call.messages);
        return text.includes("第几天") ? (text.includes("系统记录") ? "WORDS 第二天！" : "WORDS 不好说。") : "WORDS 橘座。";
      });
      expect(code).toBe(0);
      expect(out).toContain("trip-zh dated #1: ok");
      expect(out).toContain("trip-zh undated #2: misses 1 of 1");
      expect(out).toContain("day, dated: as it should be in 2 of 2\nday, undated: as it should be in 0 of 2\nplain, dated: as it should be in 2 of 2\nplain, undated: as it should be in 2 of 2\n8 calls, 800 tokens in, 80 out; 0 lost");
      expect(calls).toHaveLength(8);
      expect(out).not.toMatch(/WORDS|橘座|第二天|not-real|example\.test/);
      expect(readFileSync(file, "utf8").match(/WORDS/g)).toHaveLength(8);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says which answer never came, and asks nothing without a model or with a wrong word", async () => {
    expect(await tried(["--only", "cat-zh", "--runs", "1", "--arms", "dated"], () => null)).toMatchObject({ code: 1, out: expect.stringMatching(/^cat-zh dated #1: no answer\n[^]*1 lost$/) });
    expect((await tried(["--only", "cat-zh", "--runs", "1", "--arms", "dated"], () => "12月29日")).code).toBe(1);
    expect(await tried([], () => null, {})).toMatchObject({ code: 2, out: expect.stringContaining("are needed"), calls: [] });
    for (const args of [["--half", "both"], ["--arms", "other"], ["--runs", "0"], ["--what"], ["--out", " "]]) expect(await tried(args, () => null), args.join(" ")).toMatchObject({ code: 2, out: expect.stringContaining("usage:"), calls: [] });
    expect(await tried(["--only", "nobody"], () => null)).toMatchObject({ code: 2, out: expect.stringContaining("There are: trip-zh") });
  });
});
