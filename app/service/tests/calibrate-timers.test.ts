import { expect, it } from "vitest";
import { CLAIM, CLAIM_KNOWN, CLAIM_STOPPED, LINE_YES, lineKey, moveKey, TIMER_QUESTION, TIMER_YES } from "../src/agents/timers/words.ts";
import { claimOf, linesOf, load, main, movesOf, stateOf, type Claim, type Sample } from "../scripts/calibrate-timers.ts";
import { scriptedJudge } from "./helpers/judge.ts";

// The bench of the question put before a timer is saved (scripts/calibrate-timers.ts), whose real answers are taken by hand: what can go
// wrong unseen is the bench. The model is scripted here, nothing reaches a network, and it answers by the labels alone.
const exchanges = load("timer-exchanges.jsonl");
const lines = load("timer-lines.jsonl");
const byState = new Map([...exchanges, ...lines].map((s) => [JSON.stringify(stateOf(s)), s]));
const byLabel = (s: Sample, i: number) => (s.made_from?.[i] ? 0.9 : 0.1);
const run = async (answer: (s: Sample) => number | Error, args: string[] = [], line: (s: Sample, i: number) => number = byLabel) => {
  const judge = scriptedJudge().answer((state) => {
    const s = byState.get(state)!;
    const p = answer(s);
    return typeof p === "number" ? { [TIMER_QUESTION.key]: p, ...Object.fromEntries(linesOf(s).map((_, i) => [lineKey(i), line(s, i)])) } : p;
  });
  const out: string[] = [];
  const code = await main(args, {}, (l) => out.push(l), judge);
  return { code, out: out.join("\n"), rows: out.map((l) => JSON.parse(l) as Record<string, any>), judge };
};

it("asks each sample as the service would, in one request each, the halves apart and the single lines with the tuning half", async () => {
  const tuning = await run((s) => (s.asked ? 0.9 : 0.1));
  expect(tuning.code).toBe(0);
  // The timer first, then each of the owner's lines but the newest: none for a line alone or for a timer that is moved.
  for (const c of tuning.judge.calls) {
    const s = byState.get(c.state)!;
    expect(c.questions[0]).toBe(TIMER_QUESTION);
    expect(c.questions).toHaveLength(s.moved_from ? 1 : s.before.filter((b) => "owner" in b).length + s.lines.length);
  }
  expect(tuning.rows.map((r) => r.set)).toEqual([undefined, "exchanges, tuning", "single lines", undefined]);
  expect(tuning.rows[1]).toMatchObject({ asked_for: 24, not_asked_for: 24, unanswered: [], service_threshold: TIMER_YES, refused_though_asked_for: [], saved_though_not: [] });
  expect(tuning.rows[1]!.at.find((r: any) => r.step === 0.7)).toEqual({ step: 0.7, saved: 24, wrongly_saved: 0 });
  expect(tuning.rows[2]).toMatchObject({ asked_for: 10, not_asked_for: 10 });
  const held = await run((s) => (s.asked ? 0.9 : 0.1), ["--half", "heldout"]);
  expect(held.rows.map((r) => r.set)).toEqual([undefined, "exchanges, held out"]);
  // No sample of one half is asked about in the other's run.
  const asked = (r: typeof held) => new Set(r.judge.calls.map((c) => byState.get(c.state)!.id));
  expect([...asked(held)].filter((id) => asked(tuning).has(id))).toEqual([]);
  expect(asked(held).size + asked(tuning).size).toBe(exchanges.length + lines.length);
});

it("asks about the talks apart, and beside a reminder already running whether the one proposed replaces it", async () => {
  const talks = load("timer-talks.jsonl");
  const byTalk = new Map(talks.map((s) => [JSON.stringify(stateOf(s)), s]));
  for (const [half, held] of [["tuning", false], ["heldout", true]] as const) {
    const mine = talks.filter((s) => s.heldout === held);
    const judge = scriptedJudge().answer((state, questions) => {
      const s = byTalk.get(state)!;
      return Object.fromEntries(questions.map((q) => [q.key, q.key === TIMER_QUESTION.key ? (s.asked ? 0.9 : 0.1) : q.key === moveKey(0) ? (s.moves ? 0.9 : 0.1) : 0.5]));
    });
    const out: string[] = [];
    expect(await main(["--talks", "--half", half], {}, (l) => out.push(l), judge)).toBe(0);
    expect(judge.calls.map((c) => byTalk.get(c.state)!.id).sort()).toEqual(mine.map((s) => s.id).sort());
    for (const c of judge.calls) expect(c.questions.filter((q) => q.key === moveKey(0))).toHaveLength(movesOf(byTalk.get(c.state)!).length);
    const rows = out.map((l) => JSON.parse(l) as Record<string, any>);
    expect(rows[1]).toMatchObject({ asked_for: 19, not_asked_for: 9, unanswered: [], refused_though_asked_for: [], saved_though_not: [] });
    expect(rows[2]).toMatchObject({ event: "timer_moves", replaces: 6, beside: 6, unanswered: [], kept_though_replaced: [], replaced_though_beside: [] });
  }
});

it("counts the lines a timer is made from apart from those it is not, on the tuning half alone", async () => {
  const right = (await run(() => 0.9)).rows.at(-1)!;
  expect(right).toMatchObject({ event: "timer_lines", part_of_it: 16, not_part_of_it: 4, either: 1, unanswered: [], service_threshold: LINE_YES, left_out_though_part: [], kept_though_not: [] });
  expect(right.at.find((r: any) => r.step === 0.5)).toEqual({ step: 0.5, kept: 16, wrongly_kept: 0 });
  expect((await run(() => 0.9, [], () => 0.95)).rows.at(-1)!).toMatchObject({ left_out_though_part: [], kept_though_not: ["te-010#0", "te-022#0", "te-023#0", "te-024#0"] });
  expect((await run(() => 0.9, [], () => 0.05)).rows.at(-1)!.left_out_though_part).toHaveLength(16);
  expect(exchanges.some((s) => s.heldout && s.made_from)).toBe(false);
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
  const check = await run(() => new Error("asked"), ["--check"]);
  expect(check.code).toBe(0);
  expect(check.judge.calls).toEqual([]);
  expect(check.rows[0]).toMatchObject({ exchanges: 96, held_out: 48, asked_for: 48, single_lines: 20 });
});

it("asks about hours nobody named, and about replies that say a reminder stands, each half apart", async () => {
  const hours = load("timer-hours.jsonl");
  const claims = load("timer-claims.jsonl") as unknown as Claim[];
  expect(new Set([...hours, ...claims].map((s) => s.id)).size).toBe(hours.length + claims.length);
  // (Two samples may read the same but for the reminders that stand: the question naming them tells them apart.)
  const key = (state: object, questions: readonly object[]) => JSON.stringify([state, questions]);
  const byHour = new Map(hours.map((s) => [JSON.stringify(stateOf(s)), s]));
  const byClaim = new Map(claims.map((c) => [key(claimOf(c).state, claimOf(c).questions), c]));
  for (const half of ["tuning", "heldout"]) {
    const judge = scriptedJudge().answer((state) => ({ [TIMER_QUESTION.key]: byHour.get(state)!.asked ? 0.9 : 0.1 }));
    const out: string[] = [];
    // (The owner's earlier lines go unanswered here: only the question itself is measured by this set.)
    await main(["--hours", "--half", half], {}, (l) => out.push(l), judge);
    expect(JSON.parse(out[1]!)).toMatchObject({ asked_for: 15, not_asked_for: 15, unanswered: [], refused_though_asked_for: [], saved_though_not: [] });
    const other = scriptedJudge().answer((state, questions) => {
      const c = byClaim.get(key(JSON.parse(state), questions))!;
      return { [CLAIM]: c.claims ? 0.9 : 0.1, ...(c.standing ? { [CLAIM_KNOWN]: c.owed ? 0.1 : 0.9, [CLAIM_STOPPED]: 0.1 } : {}) };
    });
    const said: string[] = [];
    expect(await main(["--claims", "--half", half], {}, (l) => said.push(l), other)).toBe(0);
    expect(JSON.parse(said[0]!)).toMatchObject({ samples: 40, owed: 15, unanswered: [], missed: [], wrongly: [] });
  }
});

it("asks about a time a few minutes off, and about replies that say a reminder was stopped, each half apart", async () => {
  const soon = load("timer-soon.jsonl");
  const stops = load("timer-stops.jsonl") as unknown as Claim[];
  expect(new Set([...soon, ...stops].map((s) => s.id)).size).toBe(80);
  const bySoon = new Map(soon.map((s) => [JSON.stringify(stateOf(s)), s]));
  const byStop = new Map(stops.map((c) => [JSON.stringify(claimOf(c).state), c]));
  for (const half of ["tuning", "heldout"]) {
    const out: string[] = [];
    await main(["--soon", "--half", half], {}, (l) => out.push(l), scriptedJudge().answer((state) => ({ [TIMER_QUESTION.key]: bySoon.get(state)!.asked ? 0.9 : 0.1 })));
    expect(JSON.parse(out[1]!)).toMatchObject({ asked_for: 12, not_asked_for: 8, unanswered: [], refused_though_asked_for: [], saved_though_not: [] });
    const said: string[] = [];
    const judge = scriptedJudge().answer((state) => {
      const c = byStop.get(JSON.stringify(JSON.parse(state)))!;
      return { [CLAIM]: c.kind === "set_new" ? 0.9 : 0.1, [CLAIM_KNOWN]: 0.1, [CLAIM_STOPPED]: c.kind === "said_stopped" ? 0.9 : 0.1 };
    });
    expect(await main(["--stops", "--half", half], {}, (l) => said.push(l), judge)).toBe(0);
    expect(JSON.parse(said[0]!)).toMatchObject({ samples: 20, owed: 9, unanswered: [], missed: [], wrongly: [] });
  }
});
