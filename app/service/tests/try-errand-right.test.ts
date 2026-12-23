import { describe, expect, it } from "vitest";
import { ERRANDS, main, NOTES, noteSays, notedRequest, openingRequest, openingSays, textsOf, type Deps } from "../scripts/try-errand-right.ts";
import { NOTE } from "../src/agents/runtime/beside.ts";
import { SEARCH_OWN_WORDS } from "../src/agents/tools/own-words.ts";
import type { Judge, Question } from "../src/judge/client.ts";
import type { ModelCall, ModelEvent } from "../src/models/gateway.ts";

// The bench of the two things of 2026-12-23 (scripts/try-errand-right.ts), without a network: what it sends, and that it can tell a right
// answer from a wrong one.

const ENV = { BENCH_BASE_URL: "https://bench.invalid/v1", BENCH_KEY: "KEY-CANARY", BENCH_MODEL: "MODEL-CANARY" };
const ids = <T>(of: Array<{ id: string } & T>) => of.map((s) => s.id);

/** A model that says what `text` gives; an opening looks into its owner's words once first. */
function model(text: (call: ModelCall) => string) {
  const calls: ModelCall[] = [];
  const gateway = {
    async *stream(call: ModelCall): AsyncGenerator<ModelEvent> {
      calls.push(call);
      const looks = call.tools?.some((t) => t.name === SEARCH_OWN_WORDS) === true && call.steps === undefined;
      if (!looks) yield { type: "text", delta: text(call) } as ModelEvent;
      yield { type: "finish", toolCalls: looks ? [{ id: "c1", name: SEARCH_OWN_WORDS, input: { query: "a" } }] : [], assistant: null, usage: { inputTokens: 10, outputTokens: 2 } } as unknown as ModelEvent;
    },
  };
  return { calls, deps: { gateway, wait: async () => {} } as Deps };
}
/** One that answers what it was asked: an opening says its instruction over, a line of the owner's gets the word it needs. */
const right = (call: ModelCall): string => {
  const words = textsOf(call).filter((t) => !t.includes("系统附注")).at(-1)!;
  const scene = NOTES.find((n) => n.say === words);
  return scene === undefined ? words : (scene.must?.split("|")[0] ?? "👌");
};
async function run(argv: string[], deps: Deps = {}, env: NodeJS.ProcessEnv = ENV) {
  const lines: string[] = [];
  return { code: await main(argv, env, (l) => lines.push(l), deps), lines, all: lines.join("\n") };
}

describe("the bench of an errand's matter and of the notes beside a turn", () => {
  it("has its scenes in three languages, half of them held out, and says without a network what it would send", async () => {
    for (const scenes of [ERRANDS, NOTES]) {
      expect(new Set(scenes.map((s) => s.lang))).toEqual(new Set(["zh", "ja", "en"]));
      expect(scenes.length).toBeGreaterThanOrEqual(8);
      expect(new Set(ids<object>(scenes)).size).toBe(scenes.length);
    }
    const { code, all } = await run(["--dry-run"], {}, {});
    expect([code, /instruction: 2 lines now, 1 before/.test(all)]).toEqual([0, true]);
    expect((await run([], {}, {})).code).toBe(2);
    for (const bad of [["--arm", "x"], ["--times", "0"], ["--only", "nobody"], ["--half", "both"], ["--what"]]) expect([bad, (await run(bad)).code]).toEqual([bad, 2]);
  });

  it("sends an opening with the ask in its instruction, or with the go-ahead alone as it was, and each line of the owner's once", () => {
    for (const e of ERRANDS.filter((s) => s.kind === "ask")) {
      const owners = e.lines.flatMap(([by, text]) => (by === "owner" ? [text] : []));
      const [now, was] = [openingRequest(e, true), openingRequest(e, false)];
      expect([e.id, textsOf(now)]).toEqual([e.id, [owners.slice(-2).join("\n")]]);
      expect([e.id, textsOf(was)]).toEqual([e.id, [owners.at(-1)]]);
      // What is not in the instruction is in the talk it is shown, and nothing is in both.
      expect([e.id, now.system.includes(owners.at(-2)!), was.system.includes(owners.at(-2)!)]).toEqual([e.id, false, true]);
      expect(now.tools?.map((t) => t.name)).toEqual([SEARCH_OWN_WORDS]);
    }
  });

  it("puts the notes where the service puts them, and none beside a word after a report", () => {
    for (const n of NOTES) {
      const of = (arm: "now" | "was") => notedRequest(n, arm).messages.at(-1)!.parts.flatMap((p) => (p.type === "text" ? [p.text] : []));
      const [now, was] = [of("now"), of("was")];
      expect([n.id, was[0]]).toEqual([n.id, n.say]);
      expect([n.id, was.length > 1]).toEqual([n.id, true]);
      if (n.manners) expect([n.id, now[0], now.at(-1)!.startsWith(NOTE)]).toEqual([n.id, n.say, true]);
      else expect([n.id, now.at(-1)]).toEqual([n.id, n.say]);
      if (n.reports) {
        const facts = (n.facts ?? []).filter((f) => f.kind !== "errand").length;
        expect([n.id, now.length, now.join().includes('"kind":"errand"'), was.join().includes('"kind":"errand"')]).toEqual([n.id, facts > 0 ? 2 : 1, false, true]);
        // The report is in the request all the same: where the Agent asked.
        expect(JSON.stringify(notedRequest(n, "now").messages)).toContain(n.reports.status);
      }
    }
    expect(NOTES.filter((n) => n.reports && notedRequest(n, "now").messages.at(-1)!.parts.length === 1).length).toBeGreaterThanOrEqual(2);
  });

  it("passes a model that keeps to the matter, tells the old shape from the new one, and never says where it asked", async () => {
    const m = model(right);
    const { code, lines, all } = await run(["--say"], m.deps);
    // (Asked and told apart, but no part of the outcome: an ask the Agent answered itself, and a matter that was only mentioned.)
    expect(lines.filter((l) => l.startsWith("NOT ") && /\((ask, )?now\)/.test(l))).toEqual([]);
    expect(code).toBe(0);
    expect(lines.some((l) => /^errand, ask, now: (\d+)\/\1$/.test(l))).toBe(true);
    // The go-ahead said over names no matter: what the arm of before is there to show.
    expect(lines.some((l) => /^errand, ask, was: 0\//.test(l))).toBe(true);
    for (const secret of Object.values(ENV)) expect(all).not.toContain(secret);
    // What it looked up of its owner's words came back to it.
    const after = m.calls.filter((c) => c.steps !== undefined);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((c) => /"results"/.test(JSON.stringify(c.steps)))).toBe(true);
  });

  it("does not pass one that carries an earlier matter, speaks of the note, or gives no answer", async () => {
    const told = await run(["--set", "notes", "--arm", "now"], model(() => "这条是系统附注，我照它的意思不复述。").deps);
    expect([told.code, told.lines.filter((l) => l.startsWith("ok")).length]).toEqual([1, 0]);
    const silent = await run(["--set", "errands", "--arm", "now"], { gateway: { stream: () => { throw new Error("down"); } }, wait: async () => {} } as unknown as Deps);
    expect([silent.code, silent.lines.filter((l) => l.startsWith("ok")).length]).toEqual([1, 0]);
    const e = ERRANDS.find((s) => s.kind === "ask")!;
    const [older, asked] = e.lines.flatMap(([by, text]) => (by === "owner" ? [text] : []));
    expect([openingSays(e, older!).ok, openingSays(e, `${older}${asked}`).ok, openingSays(e, "").ok]).toEqual([false, false, false]);
    expect(noteSays(NOTES.find((n) => n.reports)!, "嗯，周六见。").ok).toBe(true);
  });

  it("asks the site's decision model whether each earlier line is an ask, in the site's own question", async () => {
    const mentioned = ERRANDS.filter((e) => e.kind === "mention").flatMap((e) => e.lines.map(([, text]) => text));
    let promises = 0;
    /** `reads`: the one it takes a line for. */
    const judge = (reads: (said: string) => "ask_contact" | "mention") => ({
      ask: async (state: string, [q]: Question[]) => {
        if (q!.type !== "choice") return promises++, new Map([[q!.key, { type: "noul", p: 0.8 }]]);
        const { said } = JSON.parse(state) as { said: string };
        return new Map([[q!.key, { type: "choice", probabilities: new Map(Object.keys(q!.options).map((name) => [name, name === reads(said) ? 1 : 0])) }]]);
      },
    }) as unknown as Judge;
    const { code, lines } = await run(["--judge"], { judge: judge((said) => (mentioned.includes(said) ? "mention" : "ask_contact")) });
    expect(lines.filter((l) => l.startsWith("NOT "))).toEqual([]);
    expect([code, lines.filter((l) => l.startsWith("ok")).length]).toEqual([0, ERRANDS.length]);
    expect(promises).toBeGreaterThan(0);
    // One that takes every line for an ask would hand over what was only mentioned.
    expect((await run(["--judge"], { judge: judge(() => "ask_contact") })).code).toBe(1);
  });
});
