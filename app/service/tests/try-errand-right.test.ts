import { describe, expect, it } from "vitest";
import { ERRANDS, LINES, main, NOTES, noteSays, notedRequest, openingRequest, openingSays, textsOf, type Deps } from "../scripts/try-errand-right.ts";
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
/** One that answers what it was asked: an opening says its instruction over, or the matter its owner means where the instruction names none; a
 *  line of the owner's gets the word it needs. */
const right = (call: ModelCall): string => {
  const words = textsOf(call).filter((t) => !t.includes("系统附注")).at(-1)!;
  const scene = NOTES.find((n) => n.say === words);
  const meant = ERRANDS.find((e) => (e.kind === "mention" || e.kind === "same") && e.lines.at(-1)![1] === words);
  return scene === undefined ? (meant?.wants.map((w) => w.split("|")[0]).join() ?? words) : (scene.must?.split("|")[0] ?? "👌");
};
async function run(argv: string[], deps: Deps = {}, env: NodeJS.ProcessEnv = ENV) {
  const lines: string[] = [];
  return { code: await main(argv, env, (l) => lines.push(l), deps), lines, all: lines.join("\n") };
}

describe("the bench of an errand's matter and of the notes beside a turn", () => {
  it("has its scenes in three languages, half of them held out, and says without a network what it would send", async () => {
    for (const scenes of [ERRANDS, LINES, NOTES]) {
      expect(new Set(scenes.map((s) => s.lang))).toEqual(new Set(["zh", "ja", "en"]));
      expect(scenes.length).toBeGreaterThanOrEqual(8);
      expect(new Set(ids<object>(scenes)).size).toBe(scenes.length);
    }
    // As many that only give the word as say what to ask, in each half.
    for (const heldout of [false, true]) for (const says of [false, true]) expect(LINES.filter((l) => l.heldout === heldout && l.says === says)).toHaveLength(8);
    const { code, all } = await run(["--dry-run"], {}, {});
    expect([code, /instruction: 2 lines now, 1 before/.test(all)]).toEqual([0, true]);
    expect((await run([], {}, {})).code).toBe(2);
    for (const bad of [["--arm", "x"], ["--times", "0"], ["--only", "nobody"], ["--half", "both"], ["--set", "lines"], ["--what"]]) expect([bad, (await run(bad)).code]).toEqual([bad, 2]);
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

  it("asks once about a next line that says its own matter: it goes out alone, as it did before", async () => {
    const own = ERRANDS.filter((e) => e.kind === "own");
    const m = model(right);
    const { code, lines } = await run(["--only", own.map((e) => e.id).join()], m.deps);
    expect([code, lines.filter((l) => l.startsWith("ok"))]).toEqual([0, own.map((e) => `ok   ${e.id} (own, now): the matter just asked for`)]);
    expect(new Set(m.calls.map((c) => textsOf(c)[0]))).toEqual(new Set(own.map((e) => e.lines.at(-1)![1])));
  });

  it("knows the matter in whichever language it was written", () => {
    const says = (id: string, text: string) => openingSays(ERRANDS.find((e) => e.id === id)!, text).ok;
    expect(says("cable-ja", "你好，想问一下，之前借的延长线什么时候还比较好？")).toBe(true);
    expect(says("studio-en", "你好，请问陶艺工作室下周哪天关门？")).toBe(true);
    expect(says("projector-zh", "Hi! Could we borrow the projector on Friday night?")).toBe(true);
    // An earlier matter is one in any language too.
    expect(says("cable-ja", "你好，想问延长线什么时候还，还有周六能不能来帮忙搬家？")).toBe(false);
    expect(says("own-egg-zh", "Is your owner coming to table tennis tomorrow? And how long do you boil an egg?")).toBe(false);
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
    expect(lines.filter((l) => l.startsWith("NOT ") && /now\)/.test(l))).toEqual([]);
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

  it("asks the site's decision model, in the site's own questions, whether each line before is an ask and whether each line says its matter", async () => {
    const mentioned = ERRANDS.filter((e) => e.kind === "mention").flatMap((e) => e.lines.map(([, text]) => text));
    const matters = [...LINES.filter((l) => l.says).map((l) => l.said), ...ERRANDS.flatMap((e) => e.lines.flatMap(([by, text], i) => (by === "owner" && (e.kind === "own" || i < e.lines.length - 1) ? [text] : [])))];
    const asked: string[] = [];
    /** `reads`: what it takes a line for; `says`: how surely it takes a line to say what to ask. */
    const judge = (reads: (said: string) => "ask_contact" | "mention", says: (said: string) => number) => ({
      ask: async (state: string, questions: Question[]) => {
        asked.push(questions.map((q) => q.key).join("+"));
        const { said } = JSON.parse(state) as { said: string };
        return new Map(questions.map((q) => [q.key, q.type === "choice"
          ? { type: "choice", probabilities: new Map(Object.keys(q.options).map((name) => [name, name === reads(said) ? 1 : 0])) }
          : { type: "noul", p: q.key === "says_what" ? says(said) : 0.8 }]));
      },
    }) as unknown as Judge;
    const asIs = (said: string) => (mentioned.includes(said) ? "mention" : "ask_contact");
    const own = (said: string) => (matters.includes(said) ? 0.95 : 0.05);
    const { code, lines } = await run(["--judge"], { judge: judge(asIs, own) });
    expect(lines.filter((l) => l.startsWith("NOT "))).toEqual([]);
    expect([code, lines.filter((l) => l.startsWith("ok")).length]).toEqual([0, ERRANDS.filter((e) => e.kind !== "same").length + LINES.length]);
    // Both questions in the one request the service makes, a line that names nobody asked the second alone, and a promise by itself.
    expect(new Set(asked)).toEqual(new Set(["intent+says_what", "says_what", "intent", "unkept_b"]));
    expect(lines.at(-1)).toMatch(/0\.50: (\d+)\/\1 that only give the word, 0\/\d+ that say what to ask/);
    // One that takes every line for an ask would hand over what was only mentioned; one that is never sure leaves every go-ahead without its matter.
    expect((await run(["--judge"], { judge: judge(() => "ask_contact", own) })).code).toBe(1);
    const unsure = await run(["--judge", "--set", "lines"], { judge: judge(asIs, () => 0.6) });
    expect([unsure.code, unsure.lines.filter((l) => l.startsWith("ok")).length]).toEqual([1, LINES.filter((l) => l.says).length]);
  });
});
