import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { main, problems, requestOf, samplesOf, STEPS, wrong, type Answered, type Sample } from "../scripts/permit-probe.ts";
import { PERMIT_WORDINGS } from "../src/memory/permit-questions.ts";
import { scriptedJudge } from "./helpers/judge.ts";

// The probe of the two questions about a permission, with a stub in place of the decision model: what can go wrong here unseen is what it
// counts, what it asks and what it lets out. How well the questions are answered is what the real run is for.
const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((f) => rmSync(f, { recursive: true, force: true })));
const file = () => {
  const dir = mkdtempSync(join(tmpdir(), "permit-"));
  folders.push(dir);
  return join(dir, "answers.jsonl");
};
const halves = { tune: samplesOf("tune"), held: samplesOf("held") };
const all = [...halves.tune, ...halves.held];

/** A judge that knows every sample, and says 0.9 to a yes and 0.1 to a no but for the ids in `slips`, which it gets the wrong way round. */
const knowing = (slips: readonly string[] = []) => scriptedJudge().answer((state, questions) => {
  const seen = JSON.parse(state) as { owner_lines?: string[]; person?: string; allowed?: string; notes?: Record<string, string> };
  return Object.fromEntries(questions.map((q) => {
    const note = seen.notes?.[/`notes\.(\w+)`/.exec(q.instructions)?.[1] ?? ""];
    const s = all.find((o) => (o.question === "said" ? JSON.stringify(o.owner_lines) === JSON.stringify(seen.owner_lines) && o.person === seen.person : o.allowed === seen.allowed && o.note === note))!;
    return [q.key, (s.label === "yes") !== slips.includes(s.id) ? 0.9 : 0.1];
  }));
});
async function run(args: string[], judge = knowing()) {
  const lines: string[] = [];
  return { code: await main(args, {}, (l) => lines.push(l), { judge, wait: async () => {} }), lines, judge };
}

it("the samples are of the shape that is to be measured, and a file that is not is told apart", async () => {
  expect(problems(halves)).toEqual([]);
  const { code, judge } = await run(["--check"]);
  expect([code, judge.calls]).toEqual([0, []]);
  const [first, ...rest] = halves.tune as [Sample, ...Sample[]];
  expect(problems({ ...halves, tune: [{ ...first, why: "once" }, ...rest] })).toEqual([`${first.id}: a no says why in one word, a yes does not`]);
  expect(problems({ ...halves, held: [...halves.held, first] })).toEqual(["an id twice", "a sample twice"]);
});

it("a note is asked about among nineteen others of its language, and its question names the place it stands in", () => {
  const covered = halves.tune.filter((s) => s.question === "covered");
  const places = covered.map((s) => {
    const { state, questions } = requestOf(s, halves.tune, PERMIT_WORDINGS, 20);
    const { allowed, notes } = state as { allowed: string; notes: Record<string, string> };
    expect(allowed).toBe(s.allowed);
    expect(Object.keys(notes)).toHaveLength(20);
    const place = Object.entries(notes).find(([, text]) => text === s.note)![0];
    expect(questions.map((q) => q.key)).toEqual([...PERMIT_WORDINGS]);
    for (const q of questions) expect(q.instructions).toContain(`\`notes.${place}\``);
    return place;
  });
  expect(new Set(places).size).toBe(20);
  expect(requestOf(covered[3]!, halves.tune, ["zh"], 1).state).toEqual({ allowed: covered[3]!.allowed, notes: { n1: covered[3]!.note } });
});

it("no answer is never wrongly yes, and a yes without one is missed", () => {
  const answer = (label: "yes" | "no", p: number | null): Answered => ({ id: "x", question: "said", lang: "zh", label, wording: "zh", p });
  const answers = [answer("yes", 0.7), answer("yes", 0.69), answer("yes", null), answer("no", 0.7), answer("no", 0.1), answer("no", null)];
  expect(wrong(answers, 0.7)).toEqual({ yes: 1, no: 2 });
});

it("the run to tune on asks every sample once in every wording, and counts what is wrong at each threshold", async () => {
  const slips = [halves.tune.find((s) => s.question === "said" && s.label === "no")!.id, ...halves.tune.filter((s) => s.question === "covered" && s.label === "yes").slice(0, 2).map((s) => s.id)];
  const out = file();
  const { code, lines, judge } = await run([out], knowing(slips));
  expect(code).toBe(0);
  expect(judge.calls).toHaveLength(halves.tune.length);
  const rows = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Answered);
  expect(new Set(rows.map((r) => `${r.id} ${r.wording}`)).size).toBe(halves.tune.length * PERMIT_WORDINGS.length);
  for (const [question, yes, no] of [["said", 1, 0], ["covered", 0, 2]] as const) for (const wording of PERMIT_WORDINGS) {
    const at = lines.findIndex((l) => l.startsWith(`${question} ${wording}:`));
    expect(lines[at + 1 + STEPS.indexOf(0.5)]).toBe(`  at 0.50  wrongly yes ${yes}  wrongly no ${no}`);
    expect(lines[at + 1 + STEPS.indexOf(0.95)]).toBe(`  at 0.95  wrongly yes 0  wrongly no ${question === "said" ? 48 : 60}`);
  }
  // Neither what is printed nor the file holds a sentence.
  const told = lines.join("\n") + readFileSync(out, "utf8");
  for (const s of halves.tune) expect(told).not.toContain(s.question === "said" ? s.owner_lines[0] : s.note);
});

it("the samples held back are judged at the chosen wording and threshold alone: one wrongly yes fails, a missed yes does not", async () => {
  const pick = ["--held", "--said", "en@0.8", "--covered", "zh@0.85"];
  const no = halves.held.find((s) => s.question === "covered" && s.label === "no")!.id;
  const yes = halves.held.find((s) => s.question === "said" && s.label === "yes")!.id;
  const good = await run([file(), ...pick], knowing([yes]));
  expect([good.code, good.lines]).toEqual([0, ["said en: 48 yes, 48 no, 0 without an answer", "  at 0.80  wrongly yes 0  wrongly no 1", "covered zh: 60 yes, 60 no, 0 without an answer", "  at 0.85  wrongly yes 0  wrongly no 0", "PASS"]]);
  const bad = await run([file(), ...pick], knowing([no]));
  expect([bad.code, bad.lines.at(-1)]).toEqual([1, "FAIL"]);
  // Not without a choice, nor with a wording there is none of.
  for (const args of [["--held"], ["--held", "--said", "en@0.8"], ["--held", "--said", "fr@0.8", "--covered", "zh@0.8"], ["--said", "en@0.8"]]) expect((await run([file(), ...args])).code).toBe(2);
});

it("an error is told by its name alone, and a sample it left without an answer fails what was held back", async () => {
  const failing = scriptedJudge().answer(() => new TypeError("SECRET"));
  const { code, lines } = await run([file(), "--held", "--said", "en@0.8", "--covered", "zh@0.8"], failing);
  expect(code).toBe(1);
  expect(lines[0]).toBe(`error TypeError: ${halves.held.length * 3}`);
  expect(lines.join("\n")).not.toContain("SECRET");
});

it("the answers are not written inside a repository", async () => {
  const inside = join(import.meta.dirname, "permit-answers.jsonl");
  const { code, judge } = await run([inside]);
  expect([code, judge.calls, existsSync(inside)]).toEqual([2, [], false]);
});
