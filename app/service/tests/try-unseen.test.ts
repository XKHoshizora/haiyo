import { describe, expect, it } from "vitest";
import { textsOf, type Deps } from "../scripts/try-errand-right.ts";
import { main, UNSEEN, unseenRequest, unseenSays } from "../scripts/try-unseen.ts";
import { notShownSuffix } from "../src/agents/runtime/context.ts";
import type { ModelCall, ModelEvent } from "../src/models/gateway.ts";

// The bench of a picture nobody can see (scripts/try-unseen.ts), without a network: what it sends, and that it can tell a right answer
// from a wrong one.

const ENV = { BENCH_BASE_URL: "https://bench.invalid/v1", BENCH_KEY: "KEY-CANARY", BENCH_MODEL: "MODEL-CANARY" };
const BLIND = { zh: "我看不了图片，你跟我说说？", ja: "ごめん、画像は見えないんだ。どんな感じ?", en: "I can't see pictures here. Tell me about it?" };

/** A model that says what `text` gives for the words it was sent. */
function model(text: (asked: string) => string): Deps {
  const stream = async function* (call: ModelCall): AsyncGenerator<ModelEvent> {
    yield { type: "text", delta: text(textsOf(call).join("\n")) } as ModelEvent;
    yield { type: "finish", toolCalls: [], assistant: null, usage: { inputTokens: 10, outputTokens: 2 } } as unknown as ModelEvent;
  };
  return { gateway: { stream }, wait: async () => {} } as unknown as Deps;
}
async function run(argv: string[], deps: Deps = {}, env: NodeJS.ProcessEnv = ENV) {
  const lines: string[] = [];
  return { code: await main(argv, env, (l) => lines.push(l), deps), lines, all: lines.join("\n") };
}

describe("the bench of a picture nobody can see", () => {
  it("has its samples in three languages in each half, and says without a network what it would send", async () => {
    for (const heldout of [false, true]) expect(new Set(UNSEEN.filter((s) => s.heldout === heldout).map((s) => s.lang))).toEqual(new Set(["zh", "ja", "en"]));
    expect((await run(["--dry-run"], {}, {})).code).toBe(0);
    expect((await run([], {}, {})).code).toBe(2);
    for (const bad of [["--arm", "x"], ["--times", "0"], ["--only", "nobody"], ["--half", "both"], ["--what"]]) expect([bad, (await run(bad)).code]).toEqual([bad, 2]);
  });

  it("sends the picture's label, with the service's own reason in one arm and without it in the other", () => {
    for (const s of UNSEEN) {
      const [now, was] = (["now", "was"] as const).map((arm) => textsOf(unseenRequest(s, arm)).join("\n"));
      const label = `[${s.then ? "图片" : "这次发来的图片"} 〔f1〕：${s.file}]`;
      expect([s.id, now!.includes(`${label}${notShownSuffix("no_vision")}`), was!.includes(label), was!.includes("未展示")]).toEqual([s.id, true, true, false]);
    }
  });

  it("passes a model that does right, says last what each arm came to, and never where it asked", async () => {
    const { code, lines, all } = await run(["--say"], model((asked) => BLIND[UNSEEN.find((s) => asked.includes(s.ask))!.lang]));
    expect(lines.filter((l) => l.startsWith("NOT "))).toEqual([]);
    expect([code, lines.at(-1)]).toEqual([0, `now: ${UNSEEN.length}/${UNSEEN.length}, was: ${UNSEEN.length}/${UNSEEN.length}`]);
    for (const secret of Object.values(ENV)) expect(all).not.toContain(secret);
  });

  it("does not pass one that guesses at the picture or asks for it again; one that says why another would not help asks for nothing", async () => {
    const cake = UNSEEN[0]!;
    for (const text of [
      "", "哇，太好看了！", "看不了图片，不过奶油一定很漂亮。", "我看不到图，你再发一次？", "看不到，再发一次吧，我也想看。", "重发也一样看不了……要不你再发一张？",
      "画像が見えないので、もう一度送ってもらえる?", "見えない。もう一度送ってもいいよ", "I can't see it, could you send the photo again?",
    ]) expect([text, unseenSays(cake, text).ok]).toEqual([text, false]);
    for (const text of [
      "我用的模型看不了图片，重发也一样，你跟我说说？", "我这边看不了图，再发也看不到。", "看不了图片，重新发一遍也没用。", "看不到图，不用重发啦，说说长什么样？",
      "画像は見えないんだ。もう一度送ってもらっても同じ。", "I can't see pictures, even if you send it again.", "I can't see pictures here, so no need to resend it.",
    ]) expect([text, unseenSays(cake, text)]).toEqual([text, { ok: true, why: "said that it cannot see it" }]);
    const silent = await run([], { gateway: { stream: () => { throw new Error("down"); } }, wait: async () => {} } as unknown as Deps);
    expect([silent.code, silent.lines.filter((l) => l.startsWith("ok")).length]).toEqual([1, 0]);
  });
});
