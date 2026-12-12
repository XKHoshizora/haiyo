import { describe, expect, it } from "vitest";
import { agreesToLook, firstLookTurn, type FirstLook } from "../src/agents/first-look.ts";
import { fitsSchema } from "../src/agents/runtime/loop.ts";
import { answeringLook, imageEditSpec, imageSpec } from "../src/agents/tools/image.ts";
import { scriptedJudge } from "./helpers/judge.ts";

/**
 * A look at creation (design 2026-12-13). What spends points is decided from the run, the one offer already posted and what the
 * owner actually wrote. Neither a sentence we expect the Agent to say nor the result of a previous tool call is authority.
 */
const asking: FirstLook = { status: "waiting", points: null, run_id: null, offer_seq: null };
const asked: FirstLook = { status: "offered", points: "25", run_id: null, offer_seq: "12" };
const turn = { runId: "one", greets: false, confirms: false, version: 1, points: "25", seq: 13, retry: false, redraw: false };

describe("the one question and its answer", () => {
  it("only the answer's tool can distinguish a portrait from a different picture and has to say which", () => {
    for (const spec of [imageSpec, imageEditSpec]) {
      const answer = answeringLook(spec);
      expect(fitsSchema({ prompt: "p" }, answer.parameters)).toBe(false);
      expect(fitsSchema({ prompt: "p", as_look: "true" }, answer.parameters)).toBe(false);
      for (const as_look of [true, false]) {
        expect(fitsSchema({ prompt: "p", as_look }, answer.parameters)).toBe(true);
        expect(fitsSchema({ prompt: "p", as_look }, spec.parameters)).toBe(false);
      }
      expect(fitsSchema({ prompt: "p" }, spec.parameters)).toBe(true);
    }
  });

  it("the first confirmation asks, and an ordinary reply can take its place when no confirmation was queued", () => {
    expect(firstLookTurn(asking, { ...turn, confirms: true, seq: null })).toBe("offer");
    expect(firstLookTurn(asking, turn)).toBe("offer");
    expect(firstLookTurn(asking, { ...turn, version: 2 })).toBeNull();
    expect(firstLookTurn(asking, { ...turn, greets: true })).toBeNull();
    expect(firstLookTurn(null, turn)).toBeNull();
  });

  it("only the priced greeting gets to draw without a message", () => {
    const chosen = { ...asking, status: "drawing" as const, points: "25", run_id: "one" };
    expect(firstLookTurn(chosen, { ...turn, greets: true, seq: null })).toBe("create");
    expect(firstLookTurn(chosen, { ...turn, greets: true, runId: "two" })).toBeNull();
    expect(firstLookTurn(chosen, { ...turn, greets: true, points: "26" })).toBeNull();
    expect(firstLookTurn(chosen, turn)).toBeNull();
  });

  it("only the adjacent answer can accept, never silence, a later question, a retry, a redraw or another price", () => {
    expect(firstLookTurn(asked, turn)).toBe("answer");
    for (const over of [{ seq: null }, { seq: 14 }, { confirms: true }, { greets: true }, { retry: true }, { redraw: true }, { points: "26" }, { version: 2 }]) {
      expect(firstLookTurn(asked, { ...turn, ...over })).toBeNull();
    }
  });

  it("without a judge a short yes can stand alone, a refusal, a condition or an unrelated drawing cannot", async () => {
    for (const answer of ["好呀！", "可以", "画吧", "yes please", "はい"]) expect(await agreesToLook(null, answer, AbortSignal.timeout(1000), "question")).toBe(true);
    for (const answer of ["", "先不要", "好贵", "可以不画吗", "no", "yes, but wait", "画只猫"]) expect(await agreesToLook(null, answer, AbortSignal.timeout(1000), "question")).toBe(false);
  });

  it("the independent judgement has to agree too, and a missing answer gives no permission", async () => {
    const judge = scriptedJudge();
    expect(await agreesToLook(judge, "yes", AbortSignal.timeout(1000), null)).toBe(false);
    judge.answer(() => ({ portrait: 0.97 }));
    expect(await agreesToLook(judge, "想看你画自己，穿蓝衣服吧", AbortSignal.timeout(1000), "question")).toBe(true);
    judge.answer(() => ({ portrait: 0.1 }));
    expect(await agreesToLook(judge, "先不用", AbortSignal.timeout(1000), "question")).toBe(false);
    judge.answer(() => ({}));
    expect(await agreesToLook(judge, "改天吧", AbortSignal.timeout(1000), "question")).toBe(false);
  });
});
