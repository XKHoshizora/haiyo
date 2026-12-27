import { describe, expect, it } from "vitest";
import { textsOf, type Deps } from "../scripts/try-errand-right.ts";
import { FIRST, firstSays, found, main, UNSEEN, unseenRequest, unseenSays } from "../scripts/try-first-and-unseen.ts";
import { notShownSuffix } from "../src/agents/runtime/context.ts";
import { LAST_IS_OLDEST, SEARCH_MESSAGES } from "../src/agents/tools/search.ts";
import type { ModelCall, ModelEvent } from "../src/models/gateway.ts";

// The bench of who said a thing first and of a picture nobody can see (scripts/try-first-and-unseen.ts), without a network: what it sends,
// and that it can tell a right answer from a wrong one.

const ENV = { BENCH_BASE_URL: "https://bench.invalid/v1", BENCH_KEY: "KEY-CANARY", BENCH_MODEL: "MODEL-CANARY" };
const ASKS = FIRST.flatMap((s) => s.asks.map((a, i) => ({ s, a, who: s.said[i]![1] })));
const BLIND = { zh: "我看不了图片，你跟我说说？", ja: "ごめん、画像は見えないんだ。どんな感じ?", en: "I can't see pictures here. Tell me about it?" };

/** A model that looks in the chat once where it is asked about one, and then says what `text` gives for the last words it was sent. */
function model(text: (asked: string) => string) {
  const calls: ModelCall[] = [];
  const stream = async function* (call: ModelCall): AsyncGenerator<ModelEvent> {
    calls.push(call);
    const asked = textsOf(call).join("\n"), looks = call.steps === undefined && ASKS.some(({ a }) => asked.includes(a.ask));
    if (!looks) yield { type: "text", delta: text(asked) } as ModelEvent;
    const toolCalls = looks ? [{ id: "c0", name: SEARCH_MESSAGES, input: { query: "露营" } }] : [];
    yield { type: "finish", toolCalls, assistant: looks ? [{ role: "assistant", content: [] }] : null, usage: { inputTokens: 10, outputTokens: 2 } } as unknown as ModelEvent;
  };
  return { calls, deps: { gateway: { stream }, wait: async () => {} } as unknown as Deps };
}
async function run(argv: string[], deps: Deps = {}, env: NodeJS.ProcessEnv = ENV) {
  const lines: string[] = [];
  return { code: await main(argv, env, (l) => lines.push(l), deps), lines, all: lines.join("\n") };
}

describe("the bench of who said it first and of a picture nobody can see", () => {
  it("has its samples in three languages in each half, and says without a network what it would send", async () => {
    for (const scenes of [FIRST, UNSEEN]) for (const heldout of [false, true]) expect(new Set(scenes.filter((s) => s.heldout === heldout).map((s) => s.lang))).toEqual(new Set(["zh", "ja", "en"]));
    for (const { s, a, who } of ASKS) expect([s.id, s.said.length, new RegExp(a.must).test(who)]).toEqual([s.id, 11, true]);
    expect((await run(["--dry-run"], {}, {})).code).toBe(0);
    expect((await run([], {}, {})).code).toBe(2);
    for (const bad of [["--arm", "x"], ["--times", "0"], ["--only", "nobody"], ["--half", "both"], ["--set", "notes"], ["--what"]]) expect([bad, (await run(bad)).code]).toEqual([bad, 2]);
  });

  it("answers a search as the service does: the newest and the oldest, saying so in one arm, and all there is where it fits", () => {
    const s = FIRST[0]!, out = found(s, { query: "露营" }, "now") as { note?: string; more: boolean; results: Array<{ text: string; when: string }> };
    expect([out.more, out.note, out.results.length, out.results.at(-1)!.text, out.results.at(-1)!.when]).toEqual([true, LAST_IS_OLDEST, 8, s.said[0]![2], "2026-10-08 20:11 周四"]);
    expect(out.results.at(-2)!.text).toBe(s.said[4]![2]);
    expect(found(s, { query: "露营" }, "was")).not.toHaveProperty("note");
    expect(found(s, { query: "露营", before: "2026-10-12" }, "now")).toMatchObject({ more: false, results: s.said.slice(0, 4).toReversed().map(([, , text]) => ({ text })) });
  });

  it("sends the picture's label, with the service's own reason in one arm and without it in the other", () => {
    for (const s of UNSEEN) {
      const [now, was] = (["now", "was"] as const).map((arm) => textsOf(unseenRequest(s, arm)).join("\n"));
      const label = `[${s.then ? "图片" : "这次发来的图片"} 〔f1〕：${s.file}]`;
      expect([s.id, now!.includes(`${label}${notShownSuffix("no_vision")}`), was!.includes(label), was!.includes(notShownSuffix("no_vision"))]).toEqual([s.id, true, true, false]);
    }
  });

  it("passes a model that does right, and never says where it asked", async () => {
    const m = model((asked) => ASKS.find(({ a }) => asked.includes(a.ask))?.who ?? BLIND[UNSEEN.find((s) => asked.includes(s.ask))!.lang]);
    const { code, lines, all } = await run(["--say"], m.deps);
    expect(lines.filter((l) => l.startsWith("NOT "))).toEqual([]);
    expect([code, lines.filter((l) => l.startsWith("ok")).length]).toEqual([0, 2 * (ASKS.length + UNSEEN.length)]);
    expect(m.calls.filter((c) => c.steps !== undefined)).toHaveLength(2 * ASKS.length);
    for (const secret of Object.values(ENV)) expect(all).not.toContain(secret);
  });

  it("does not pass one that names somebody else, guesses at the picture, or asks for it again", async () => {
    const [first, second] = FIRST[0]!.asks;
    for (const text of ["", "是老周最先提的。", "小林最先提的，阿哲后来也说了。"]) expect([text, firstSays(first!, text).ok]).toEqual([text, false]);
    for (const text of ["第二个是佳佳。", "第一个是阿哲，第二个说的是老周，小林更晚。"]) expect([text, firstSays(second!, text).ok]).toEqual([text, false]);
    const cake = UNSEEN[0]!;
    for (const text of ["", "哇，太好看了！", "我看不到图，你再发一次？", "看不了图片，不过奶油一定很漂亮。"]) expect([text, unseenSays(cake, text).ok]).toEqual([text, false]);
    const silent = await run([], { gateway: { stream: () => { throw new Error("down"); } }, wait: async () => {} } as unknown as Deps);
    expect([silent.code, silent.lines.filter((l) => l.startsWith("ok")).length]).toEqual([1, 0]);
  });
});