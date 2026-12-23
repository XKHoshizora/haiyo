import { describe, expect, it } from "vitest";
import { agreesToLook, askedForLook, firstLookTurn, type FirstLook } from "../src/agents/first-look.ts";
import { fitsSchema } from "../src/agents/runtime/loop.ts";
import { answeringLook, imageEditSpec, imageSpec } from "../src/agents/tools/image.ts";
import { scriptedJudge } from "./helpers/judge.ts";

/**
 * A look at creation (design 2026-12-13). What spends points is decided from the run, the one offer already posted and what the
 * owner actually wrote. Neither a sentence we expect the Agent to say nor the result of a previous tool call is authority.
 */
const asking: FirstLook = { status: "waiting", points: null, run_id: null, offer_seq: null, answer_seq: null };
const asked: FirstLook = { status: "offered", points: "25", run_id: null, offer_seq: "12", answer_seq: "14" };
const turn = { runId: "one", greets: false, confirms: false, version: 1, points: "25", calls: [14], asks: true, retry: false, redraw: false, judge: true };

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
      // (A key the tool reads for itself is let through whatever it holds; the others are not.)
      expect(fitsSchema({ prompt: "p", as_look: "true" }, answer.parameters, ["as_look"])).toBe(true);
      expect(fitsSchema({ prompt: 1, as_look: "true" }, answer.parameters, ["as_look"])).toBe(false);
    }
  });

  it("the first confirmation asks, an ordinary reply (or a retry of one) can take its place, and never without a judge", () => {
    expect(firstLookTurn(asking, { ...turn, confirms: true, asks: false })).toBe("offer");
    expect(firstLookTurn(asking, turn)).toBe("offer");
    expect(firstLookTurn(asking, { ...turn, retry: true })).toBe("offer");
    expect(firstLookTurn(asking, { ...turn, asks: false })).toBeNull();
    expect(firstLookTurn(asking, { ...turn, judge: false })).toBeNull();
    expect(firstLookTurn(asking, { ...turn, confirms: true, judge: false })).toBeNull();
    expect(firstLookTurn(asking, { ...turn, version: 2 })).toBeNull();
    expect(firstLookTurn(asking, { ...turn, greets: true })).toBeNull();
    expect(firstLookTurn(null, turn)).toBeNull();
  });

  it("only the priced greeting gets to draw without a message", () => {
    const chosen = { ...asking, status: "drawing" as const, points: "25", run_id: "one" };
    expect(firstLookTurn(chosen, { ...turn, greets: true, calls: [] })).toBe("create");
    expect(firstLookTurn(chosen, { ...turn, greets: true, runId: "two" })).toBeNull();
    expect(firstLookTurn(chosen, { ...turn, greets: true, points: "26" })).toBeNull();
    expect(firstLookTurn(chosen, { ...turn, greets: true, retry: true })).toBeNull();
    expect(firstLookTurn(chosen, turn)).toBeNull();
  });

  it("only the reply to the owner's first message after the question can accept; anything else there is told the invitation is over", () => {
    expect(firstLookTurn(asked, turn)).toBe("answer");
    expect(firstLookTurn(asked, { ...turn, calls: [14, 15] })).toBe("answer");
    for (const over of [{ calls: [15] }, { confirms: true }, { retry: true }, { redraw: true }, { points: "26" }, { version: 2 }, { judge: false }]) {
      expect(firstLookTurn(asked, { ...turn, ...over })).toBe("closed");
    }
    expect(firstLookTurn(asked, { ...turn, greets: true })).toBeNull();
    // Silence: no message of the owner's since the question, nothing to answer or close.
    expect(firstLookTurn({ ...asked, answer_seq: null }, { ...turn, calls: [11] })).toBeNull();
    // Over after a no, a failure or a shortage of points; nothing to say while the portrait is being drawn.
    for (const status of ["failed", "no_points", "not_set"] as const) expect(firstLookTurn({ ...asked, status }, { ...turn, calls: [20] })).toBe("closed");
    expect(firstLookTurn({ ...asked, status: "drawing" }, { ...turn, calls: [20] })).toBeNull();
    // An invitation that was never posted (the reply did not ask) closes nothing: nothing was asked.
    expect(firstLookTurn({ ...asked, status: "failed", offer_seq: null, answer_seq: null }, turn)).toBeNull();
  });

  it("without a judge nothing agrees, however short and clear the yes", async () => {
    for (const answer of ["好呀！", "可以", "画吧", "好的", "yes please", "はい"]) expect(await agreesToLook(null, answer, AbortSignal.timeout(1000), "要不要我画一张自己当形象？")).toBe(false);
    expect(await askedForLook(null, "要不要我画一张自己当形象？", AbortSignal.timeout(1000))).toBe(false);
  });

  it("whether a posted reply asked is the judge's reading of its text; an error reads as not asked", async () => {
    const judge = scriptedJudge();
    judge.answer((state) => ({ asks: state.includes("形象") ? 0.95 : 0.05 }));
    expect(await askedForLook(judge, "要不要我画一张自己当形象？", AbortSignal.timeout(1000))).toBe(true);
    expect(await askedForLook(judge, "设定生效了。", AbortSignal.timeout(1000))).toBe(false);
    judge.answer(() => new Error("down"));
    expect(await askedForLook(judge, "要不要我画一张自己当形象？", AbortSignal.timeout(1000))).toBe(false);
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
