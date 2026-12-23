import { expect, it } from "vitest";
import { TIMER_QUESTION, TIMER_YES } from "../src/agents/timers/words.ts";
import { load, main, stateOf, type Sample } from "../scripts/calibrate-timers.ts";
import { scriptedJudge } from "./helpers/judge.ts";

// The bench of the question put before a timer is saved (scripts/calibrate-timers.ts), whose real answers are taken by hand: what can go
// wrong unseen is the bench. The model is scripted here, nothing reaches a network, and it answers by the labels alone.
const exchanges = load("timer-exchanges.jsonl");
const lines = load("timer-lines.jsonl");
const byState = new Map([...exchanges, ...lines].map((s) => [JSON.stringify(stateOf(s)), s]));
const run = async (answer: (s: Sample) => number | Error, ...args: string[]) => {
  const judge = scriptedJudge().answer((state) => {
    const p = answer(byState.get(state)!);
    return typeof p === "number" ? { [TIMER_QUESTION.key]: p } : p;
  });
  const out: string[] = [];
  const code = await main(args, {}, (l) => out.push(l), judge);
  return { code, out: out.join("\n"), rows: out.map((l) => JSON.parse(l) as Record<string, any>), judge };
};

it("asks each sample as the service would, one question each, the halves apart and the single lines with the tuning half", async () => {
  const tuning = await run((s) => (s.asked ? 0.9 : 0.1));
  expect(tuning.code).toBe(0);
  expect(tuning.judge.calls.every((c) => c.questions.length === 1 && c.questions[0] === TIMER_QUESTION)).toBe(true);
  expect(tuning.rows.map((r) => r.set)).toEqual([undefined, "exchanges, tuning", "single lines"]);
  expect(tuning.rows[1]).toMatchObject({ asked_for: 24, not_asked_for: 24, unanswered: [], service_threshold: TIMER_YES, refused_though_asked_for: [], saved_though_not: [] });
  expect(tuning.rows[1]!.at.find((r: any) => r.step === 0.7)).toEqual({ step: 0.7, saved: 24, wrongly_saved: 0 });
  expect(tuning.rows[2]).toMatchObject({ asked_for: 10, not_asked_for: 10 });
  const held = await run((s) => (s.asked ? 0.9 : 0.1), "--half", "heldout");
  expect(held.rows.map((r) => r.set)).toEqual([undefined, "exchanges, held out"]);
  // No sample of one half is asked about in the other's run.
  const asked = (r: typeof held) => new Set(r.judge.calls.map((c) => byState.get(c.state)!.id));
  expect([...asked(held)].filter((id) => asked(tuning).has(id))).toEqual([]);
  expect(asked(held).size + asked(tuning).size).toBe(exchanges.length + lines.length);
});

it("reads the labels the right way round, counts an answer that did not come as none, and prints no line of any sample", async () => {
  const always = await run(() => 0.95);
  expect(always.rows[1]).toMatchObject({ refused_though_asked_for: [] });
  expect(always.rows[1]!.saved_though_not).toHaveLength(24);
  const never = await run(() => 0.05);
  expect(never.rows[1]!.refused_though_asked_for).toHaveLength(24);
  expect(never.rows[1]!.saved_though_not).toEqual([]);
  const down = await run((s) => (s.id === exchanges[0]!.id ? new Error("down") : 0.95));
  expect(down.code).toBe(1);
  expect(down.rows[1]!.unanswered).toEqual([exchanges[0]!.id]);
  for (const s of [...exchanges, ...lines]) for (const text of [...s.lines, s.what]) if (text.length > 8) expect(always.out).not.toContain(text);
  const check = await run(() => new Error("asked"), "--check");
  expect(check.code).toBe(0);
  expect(check.judge.calls).toEqual([]);
  expect(check.rows[0]).toMatchObject({ exchanges: 96, held_out: 48, asked_for: 48, single_lines: 20 });
});
