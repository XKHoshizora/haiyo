import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { personaState } from "../src/memory/persona-aid.ts";

// The persona aid's bench (scripts/calibrate-memory.mjs --mode persona), offline: its samples, its copies of production, and the
// comparison of the question of 2026-11-28 with production's (`--compare`, user test of 2026-12-04) run against a scripted judge. The
// live run is the controller's; what decides MEMORY.personaFactAt is its report's bounds.

interface Sample {
  id: string;
  lang: string;
  cat: string;
  text: string;
  expect: "yes" | "no";
  agent?: string;
  owner?: string;
  held?: true;
  probe?: "agent-name" | "label-words";
}
interface Body {
  model: string;
  state: string;
  questions: Record<string, { type: string; instructions: string }>;
}
type Call = (body: Body) => Promise<{ ok: boolean; answers?: Record<string, { noul: number }>; error?: string }>;
interface Bounds {
  byCat: Record<string, { n: number; min?: number; median?: number; max?: number }>;
  byProbe: Record<string, { n: number; min?: number; median?: number; max?: number }>;
  noAbove: number | null;
  identityAbove: number | null;
  yesBelow: number | null;
  clean: number[];
  failed: string[];
}
interface Bench {
  CAL: string;
  SAMPLE_FILE: Record<string, string>;
  PERSONA_FACT_INSTRUCTIONS: string;
  PERSONA_FACT_INSTRUCTIONS_2026_11_28: string;
  loadSamples(path: string): Sample[];
  checkPersona(samples: Sample[]): { errors: string[]; counts: Record<string, number> };
  driftProblems(mode: string): { problems: string[]; checked: number };
  personaState(asked: string, names: { agent: string; owner: string }): string;
  personaTasks(samples: Sample[], model: string): Array<{ key: string; body: Body }>;
  personaCompareTasks(samples: Sample[], model: string): Array<{ key: string; which: string; body: Body }>;
  runPersonaCompare(
    samples: Sample[],
    call: Call,
    model: string,
    concurrency?: number,
  ): Promise<{ text: string; summary: { old: Bounds; new: Bounds }; complete: boolean; missing: string[]; suggested?: { t: number; text: string } | null; exitCode: number; results: unknown[] }>;
}

// A URL held in a variable: the script is plain JavaScript, loaded as it is (it runs nothing when imported).
const script = pathToFileURL(resolve(fileURLToPath(new URL(".", import.meta.url)), "../scripts/calibrate-memory.mjs")).href;
const bench = (await import(script)) as Bench;
const samples = bench.loadSamples(resolve(bench.CAL, bench.SAMPLE_FILE.persona!));
const held = samples.filter((s) => s.held === true);

/**
 * A judge scripted by class: the old question scores an identity-only sentence as the user test saw it (0.72, a card), the new one
 * low; every other class the same under both.
 */
const SCORES: Record<string, { old: number; new: number }> = {
  directive: { old: 0.05, new: 0.05 },
  borderline: { old: 0.2, new: 0.2 },
  identity: { old: 0.72, new: 0.15 },
  fact: { old: 0.85, new: 0.85 },
  mixed: { old: 0.6, new: 0.6 },
  "identity-fact": { old: 0.9, new: 0.7 },
};
// A new-question state names its sample exactly; an old-question state is the bare sentence, which a `label-words` probe shares with
// the sample it repeats (the same class, so scored alike).
const newStates = new Map(bench.personaTasks(samples, "m").map((t, i) => [t.body.state, samples[i]!]));
const byText = new Map(samples.map((s) => [s.text.trim(), s]));
const sampleOf = (state: string): Sample => newStates.get(state) ?? byText.get(state.slice("句子：".length).split("\n公开的名字：")[0]!)!;
const scripted =
  (seen: Body[] = [], fail: (s: Sample) => boolean = () => false): Call =>
  async (body) => {
    seen.push(body);
    const s = sampleOf(body.state);
    if (fail(s)) return { ok: false, error: "HTTP 503" };
    const which = body.questions.persona_fact!.instructions === bench.PERSONA_FACT_INSTRUCTIONS ? "new" : "old";
    return { ok: true, answers: { persona_fact: { noul: SCORES[s.cat]![which] } } };
  };

describe("the persona bench's samples and copies", () => {
  it("the samples pass --check: at least 40 identity-only and 30 identity + a fact, each with both public names, every second of a class and language held out; the copies equal production", () => {
    const { errors } = bench.checkPersona(samples);
    expect(errors).toEqual([]);
    expect(samples.filter((s) => s.cat === "identity").length).toBeGreaterThanOrEqual(40);
    expect(samples.filter((s) => s.cat === "identity-fact").length).toBeGreaterThanOrEqual(30);
    for (const s of samples.filter((x) => x.cat === "identity" || x.cat === "identity-fact")) expect([s.id, typeof s.agent, typeof s.owner]).toEqual([s.id, "string", "string"]);
    for (const lang of ["zh", "ja", "en"]) for (const cat of ["identity", "identity-fact"]) expect(held.some((s) => s.cat === cat && s.lang === lang)).toBe(true);
    expect(bench.driftProblems("persona").problems).toEqual([]);
  });

  it("the bench's state is production's, names cleaned the same way; the old question is not production's any more", () => {
    for (const [asked, names] of [
      ["你叫小雪，是林夏的私人助理。", { agent: "小雪", owner: "林夏" }],
      ["You are Pip.", { agent: "Pip 」", owner: "「Jordan\n(J)" }],
    ] as const) {
      expect(bench.personaState(asked, names)).toBe(personaState(asked, names));
    }
    expect(bench.PERSONA_FACT_INSTRUCTIONS_2026_11_28).not.toBe(bench.PERSONA_FACT_INSTRUCTIONS);
    // A plain run asks production's question with production's state; a sample without names is asked with its language's defaults.
    const [named, unnamed] = [samples.find((s) => s.id === "pf-201")!, samples.find((s) => s.id === "pf-001")!];
    const [a, b] = bench.personaTasks([named, unnamed], "jev-x");
    expect(a!.body).toEqual({ model: "jev-x", state: "句子：你叫小雪，是林夏的私人助理。\n公开的名字：助手「小雪」，主人「林夏」", questions: { persona_fact: { type: "noul", instructions: bench.PERSONA_FACT_INSTRUCTIONS } } });
    expect(b!.body.state).toBe(`句子：${unnamed.text}\n公开的名字：助手「小星」，主人「禾苗」`);
  });

  it("--check refuses an identity sample without its names, one cut in two by an end mark, a held-out share that is not half, and a default name in a text", () => {
    const base = samples.filter((s) => s.cat !== "identity");
    const identity = samples.filter((s) => s.cat === "identity");
    const broken: Sample[] = [
      ...base,
      ...identity.map((s, i) =>
        // (the third, pf-203, is not held out: marking it makes 14 of the 26 zh ones)
        i === 0 ? { ...s, agent: undefined } : i === 1 ? { ...s, text: "你叫小雪。是林夏的助理。" } : i === 2 ? { ...s, held: true as const } : s,
      ),
      { id: "pf-999", lang: "zh", cat: "directive", text: "你叫小星，说话温柔。", expect: "no" },
    ];
    const { errors } = bench.checkPersona(broken);
    expect(errors.some((e) => e.includes(identity[0]!.id) && e.includes("agent 和 owner"))).toBe(true);
    expect(errors.some((e) => e.includes(identity[1]!.id) && e.includes("中间不能有句末标点"))).toBe(true);
    expect(errors.some((e) => e.startsWith("identity / zh：留出"))).toBe(true);
    expect(errors.some((e) => e.includes("pf-999") && e.includes("默认的公开名字"))).toBe(true);
  });
});

describe("--compare: the two questions on the held-out half", () => {
  it("asks each held-out sample both questions, a request each, the old one with the bare sentence, the new one with the public names", () => {
    const tasks = bench.personaCompareTasks(samples, "jev-x");
    expect(tasks).toHaveLength(held.length * 2);
    const s = held.find((x) => x.cat === "identity")!;
    const [old, fresh] = tasks.filter((t) => t.key.startsWith(`${s.id}:`));
    expect(old!.body).toEqual({ model: "jev-x", state: `句子：${s.text}`, questions: { persona_fact: { type: "noul", instructions: bench.PERSONA_FACT_INSTRUCTIONS_2026_11_28 } } });
    expect(fresh!.body).toEqual({ model: "jev-x", state: personaState(s.text, { agent: s.agent!, owner: s.owner! }), questions: { persona_fact: { type: "noul", instructions: bench.PERSONA_FACT_INSTRUCTIONS } } });
    // Nothing that is not held out is asked.
    expect(new Set(tasks.map((t) => t.key.split(":")[0]))).toEqual(new Set(held.map((x) => x.id)));
  });

  it("complete pairs: prints every class (and each probe) of each question, the two bounds unrounded, the thresholds with no error either side under >=, and the decision from the new question; exit code 0", async () => {
    const seen: Body[] = [];
    const { text, summary, complete, exitCode, suggested } = await bench.runPersonaCompare(samples, scripted(seen), "jev-x", 8);
    expect(seen).toHaveLength(held.length * 2);
    expect([complete, exitCode]).toEqual([true, 0]);
    // The old question: the user test's card (identity at 0.72 above the yes classes' 0.6): no clean threshold.
    expect(summary.old).toMatchObject({ noAbove: 0.72, identityAbove: 0.72, yesBelow: 0.6, clean: [], failed: [] });
    // The new one: nothing that should make no card above 0.2, nothing that should below 0.6.
    expect(summary.new).toMatchObject({ noAbove: 0.2, identityAbove: 0.15, yesBelow: 0.6, failed: [] });
    expect(summary.new.clean).toEqual([0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6]);
    for (const cat of Object.keys(SCORES)) {
      const n = held.filter((s) => s.cat === cat).length;
      expect([cat, summary.new.byCat[cat]]).toEqual([cat, { n, min: SCORES[cat]!.new, median: SCORES[cat]!.new, max: SCORES[cat]!.new }]);
      expect(text).toContain(`${cat.padEnd(24)}${String(n).padEnd(6)}${SCORES[cat]!.old.toFixed(2)} / `);
    }
    for (const probe of ["identity·agent-name", "identity·label-words", "identity-fact·agent-name", "identity-fact·label-words"]) {
      expect(summary.new.byProbe[probe]!.n).toBeGreaterThan(0);
      expect(text).toContain(probe.padEnd(24));
    }
    expect(text).toContain("界：不该提醒的没有一句高于 0.72（只说身份的 identity 最高 0.72）；该提醒的（fact、mixed、identity-fact）没有一句低于 0.6。");
    expect(text).toContain("界：不该提醒的没有一句高于 0.2（只说身份的 identity 最高 0.15）；该提醒的（fact、mixed、identity-fact）没有一句低于 0.6。");
    expect(suggested).toEqual({ t: 0.4, text: "0.40" });
    expect(text).toContain("新问法分得开：personaFactAt 要大于 0.2、不大于 0.6");
    expect(text).toContain("取中间 0.40 附近");
    // At the number in use (0.65) the class scripted at 0.6 stands on the wrong side, and only that one.
    const wrong = text.slice(text.indexOf("新问法按当前 0.65 站错一侧的：")).split("\n").filter((l) => /^\s+pf-\d+ /.test(l));
    expect(wrong.map((l) => l.trim().split(/\s+/)[1])).toEqual(held.filter((s) => s.cat === "mixed").map(() => "mixed"));
  });

  it("the suggested threshold keeps its precision and is checked with >=: bounds 0.41 / 0.42 suggest 0.415, never 0.41 (which would flag the 0.41 sentence)", async () => {
    const top = held.find((s) => s.cat === "identity" && s.probe === undefined)!;
    const low = held.find((s) => s.cat === "fact")!;
    const call: Call = async (body) => {
      const s = sampleOf(body.state);
      const fresh = body.questions.persona_fact!.instructions === bench.PERSONA_FACT_INSTRUCTIONS;
      const p = fresh && s.id === top.id ? 0.41 : fresh && s.id === low.id ? 0.42 : SCORES[s.cat]![fresh ? "new" : "old"];
      return { ok: true, answers: { persona_fact: { noul: p } } };
    };
    const { text, summary, suggested, exitCode } = await bench.runPersonaCompare(samples, call, "jev-x");
    expect(exitCode).toBe(0);
    expect(summary.new).toMatchObject({ noAbove: 0.41, yesBelow: 0.42, clean: [] });
    expect(suggested).toEqual({ t: 0.415, text: "0.415" });
    expect(0.41 >= suggested!.t).toBe(false);
    expect(0.42 >= suggested!.t).toBe(true);
    expect(text).toContain("personaFactAt 要大于 0.41、不大于 0.42（按 >=；两边零错的格子 没有），取中间 0.415 附近");
  });

  it("a new question that does not separate says so and lists what stands on the wrong side, with no suggestion", async () => {
    const bad = held.find((s) => s.cat === "identity" && s.probe === undefined)!;
    const call: Call = async (body) => {
      const s = sampleOf(body.state);
      const fresh = body.questions.persona_fact!.instructions === bench.PERSONA_FACT_INSTRUCTIONS;
      return { ok: true, answers: { persona_fact: { noul: fresh && s.id === bad.id ? 0.66 : SCORES[s.cat]![fresh ? "new" : "old"] } } };
    };
    const { text, summary, suggested, exitCode } = await bench.runPersonaCompare(samples, call, "jev-x");
    expect(exitCode).toBe(0);
    expect(summary.new).toMatchObject({ noAbove: 0.66, identityAbove: 0.66, yesBelow: 0.6, clean: [] });
    expect(suggested).toBeNull();
    expect(text).toContain("新问法分不开（不该提醒的最高 0.66，该提醒的最低 0.6）");
    expect(text).toContain(`${bad.id.padEnd(8)} ${"identity".padEnd(14)} 0.66  ${bad.text}`);
  });

  it("incomplete pairs (one request failed, or every identity answer missing under the new question): no bounds, no clean thresholds, no suggestion; says how many are missing; exit code 1", async () => {
    const lost = held.find((s) => s.cat === "fact")!;
    const one = await bench.runPersonaCompare(samples, scripted([], (s) => s.id === lost.id), "jev-x");
    expect([one.complete, one.exitCode, one.missing]).toEqual([false, 1, [lost.id]]);
    expect(one.suggested).toBeUndefined();
    expect(one.text).not.toContain("界：");
    expect(one.text).not.toContain("两边都零错的门槛");
    expect(one.text).not.toContain("分得开");
    expect(one.text).toContain(`答案不全：留出的 ${held.length} 句里有 1 句没有两种问法的分数都拿到（旧问法缺 1，新问法缺 1）：${lost.id}。`);
    expect(one.text).toContain(`没有答案的：${lost.id}`);

    // The review's case: every identity answer missing under the new question (the old one answered everything).
    const identities = held.filter((s) => s.cat === "identity");
    const call: Call = async (body) => {
      const fresh = body.questions.persona_fact!.instructions === bench.PERSONA_FACT_INSTRUCTIONS;
      const s = fresh ? newStates.get(body.state)! : sampleOf(body.state);
      if (fresh && s.cat === "identity") return { ok: false, error: "HTTP 503" };
      return { ok: true, answers: { persona_fact: { noul: SCORES[s.cat]![fresh ? "new" : "old"] } } };
    };
    const all = await bench.runPersonaCompare(samples, call, "jev-x");
    expect([all.complete, all.exitCode, all.missing.length]).toEqual([false, 1, identities.length]);
    expect(all.text).toContain(`有 ${identities.length} 句没有两种问法的分数都拿到（旧问法缺 0，新问法缺 ${identities.length}）`);
    expect(all.text).not.toContain("分得开");
    expect(all.text).not.toContain("界：");
  });
});
