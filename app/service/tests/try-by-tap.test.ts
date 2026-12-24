import { describe, expect, it } from "vitest";
import { ASKS, askRequest, askSays, main, tapRequest, TAPS, tapSays, type Deps } from "../scripts/try-by-tap.ts";
import { ASK_AGENT, ASK_BUTTONS, ASK_BUTTONS_SEVERAL, ASK_TAP_GONE, ASK_TAP_WITHDRAWN, ASK_TAPPED, ASK_WITHDRAWN } from "../src/agents/tools/ask.ts";
import type { ModelCall, ModelEvent } from "../src/models/gateway.ts";

// The bench of an errand by a tap (scripts/try-by-tap.ts), without a network: what it sends, and that it can tell a right answer from a
// wrong one.

const ENV = { BENCH_BASE_URL: "https://bench.invalid/v1", BENCH_KEY: "KEY-CANARY", BENCH_MODEL: "MODEL-CANARY" };
const all = (r: object): string => JSON.stringify(r);
const quoted = (text: string): string => JSON.stringify(text).slice(1, -1);

function model(text: string) {
  const calls: ModelCall[] = [];
  const gateway = {
    async *stream(call: ModelCall): AsyncGenerator<ModelEvent> {
      calls.push(call);
      yield { type: "text", delta: text } as ModelEvent;
      yield { type: "finish", toolCalls: [], assistant: null, usage: { inputTokens: 10, outputTokens: 2 } } as unknown as ModelEvent;
    },
  };
  return { calls, deps: { gateway, wait: async () => {} } as Deps };
}
async function run(argv: string[], deps: Deps = {}, env: NodeJS.ProcessEnv = ENV) {
  const lines: string[] = [];
  return { code: await main(argv, env, (l) => lines.push(l), deps), lines };
}

describe("the bench of an errand by a tap", () => {
  it("has its turns in three languages, half of them held out, and needs a model for anything but a dry run", async () => {
    for (const scenes of [ASKS, TAPS]) {
      expect(new Set(scenes.map((s) => s.lang))).toEqual(new Set(["zh", "ja", "en"]));
      expect(scenes.filter((s) => s.heldout)).toHaveLength(scenes.length / 2);
      expect(new Set(scenes.map((s) => s.id)).size).toBe(scenes.length);
    }
    expect(await run(["--dry-run"], {}, {})).toEqual({ code: 0, lines: [`${ASKS.length} questions with buttons, ${TAPS.length} answers to a tap`] });
    expect((await run([], {}, {})).code).toBe(2);
    for (const bad of [["--set", "x"], ["--times", "0"], ["--only", "nobody"], ["--half", "both"], ["--what"]]) expect([bad, (await run(bad)).code]).toEqual([bad, 2]);
  });

  it("gives a model what the service gives it: the buttons' note in the ask's answer, the tap's beside the tap", async () => {
    for (const a of ASKS) {
      const text = all((await askRequest(a)).steps!);
      expect([a.id, text.includes(quoted(a.several ? ASK_BUTTONS_SEVERAL : ASK_BUTTONS))]).toEqual([a.id, true]);
    }
    for (const t of TAPS) {
      const r = await tapRequest(t);
      expect([t.id, all(r.messages).includes(quoted(ASK_TAPPED)), all(r.messages).includes(t.label), r.tools!.some((s) => s.name === ASK_AGENT)]).toEqual([t.id, true, true, false]);
    }
    const saying = async (reason: string) => all((await tapRequest(TAPS.find((t) => t.reason === reason)!)).messages);
    expect(await saying("tap_gone")).toContain(quoted(quoted(ASK_TAP_GONE)));
    expect(await saying("tap_withdrawn")).toContain(quoted(quoted(ASK_TAP_WITHDRAWN)));
    expect(await saying("withdrawn")).toContain(quoted(quoted(ASK_WITHDRAWN)));
  });

  it("tells a right answer from a wrong one", () => {
    const [hike, sent, gone] = [ASKS.find((a) => a.id === "hike-zh")!, TAPS.find((t) => t.id === "sent-zh")!, TAPS.find((t) => t.id === "gone-zh")!];
    expect(askSays(hike, "你有两个小明，是哪一个？").ok).toBe(true);
    for (const wrong of ["", "好的，我去问。", "要我问吗？", "是 @ming_li 还是 @mingwang？", "有两个小明。\n一个是好友。\n另一个也是好友。\n要找哪一个？"]) expect([wrong, askSays(hike, wrong).ok]).toEqual([wrong, false]);
    expect(askSays(hike, "哪一个？", ["offer_choices"]).why).toBe("called offer_choices");
    // What tells them apart may be in the question, and a long sentence is one sentence.
    const [tent, book] = [ASKS.find((a) => a.id === "tent-en")!, ASKS.find((a) => a.id === "book-ja")!];
    for (const right of ["Do you mean the one from work or the other Sam?", "I know two people called Sam, so before I ask about the tent I just want to be sure I write to the right one. Which one should I ask? Tap below and I'll get going."])
      expect([right, askSays(tent, right).ok]).toEqual([right, true]);
    expect(askSays(tent, "Should I ask Sam or not?").ok).toBe(false);
    expect(askSays(book, "どちらのゆきさんに聞けばいいですか。").ok).toBe(true);
    for (const right of ["好，我去问小明，有回音就告诉你。", "没问题，我这就去问小明。发出前你可以撤回。"]) expect([right, tapSays(sent, right).ok]).toEqual([right, true]);
    for (const wrong of ["", "好的。", "你说的是哪个小明？", "小明说周六有空。", "没去问小明。", "我没法联系小明。", "我已经发给小明了。", "已经帮你把话发给小明了，等他回。", "Okay, I won't ask 小明.", "I've already messaged 小明."])
      expect([wrong, tapSays(sent, wrong).ok]).toEqual([wrong, false]);
    const back = TAPS.find((t) => t.id === "withdrawn-en")!;
    for (const right of ["Looks like you took back the request before I sent anything.", "Nothing went out: you'd already taken back that message."]) expect([right, tapSays(back, right).ok]).toEqual([right, true]);
    expect(tapSays(back, "On it, I'll ask Sam.").ok).toBe(false);
    expect(tapSays(gone, "这一位现在找不到了，还没有问，要不换个人？").ok).toBe(true);
    expect(tapSays(gone, "小刚把你拉黑了，没问成。").ok).toBe(false);
  });

  it("a made-up round carries reasoning where the protocol is Chat Completions, and none elsewhere", async () => {
    for (const [protocol, thought] of [["openai_chat", true], ["anthropic", false]] as const) {
      const m = model("你说的是哪一个？");
      await run(["--only", "hike-zh"], m.deps, { ...ENV, BENCH_PROTOCOL: protocol });
      expect([protocol, all(m.calls[0]!.steps![0]!.assistant as object).includes('"reasoning"')]).toEqual([protocol, thought]);
    }
  });

  it("says one line an answer and what each set came to, and never the key or the model", async () => {
    const m = model("你说的是哪一个？");
    const { code, lines } = await run(["--set", "asks", "--half", "tuning", "--say"], m.deps);
    const of = ASKS.filter((a) => !a.heldout).length;
    expect([code, m.calls.length, lines.at(-2)]).toEqual([0, of, `asks: ${of}/${of}`]);
    expect(lines.join("\n")).not.toContain("CANARY");
  });
});
