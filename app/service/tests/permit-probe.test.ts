import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { main, problems, requestOf, samplesOf, STEPS, type Sample } from "../scripts/permit-probe.ts";
import { scriptedJudge } from "./helpers/judge.ts";

// The probe of the questions about a permission, with a stub in place of the decision model: what can go wrong here unseen is what it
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

/**
 * A judge that knows every sample: 0.9 where the answer is what the label says and 0.1 where it is not (`once`, `slip` and `about` the
 * other way round), but for the ids in `slips`, which it gets wrong, and what `leaves` names, which it does not answer.
 */
const knowing = (slips: readonly string[] = [], leaves: { id: string; key: string } | null = null) => scriptedJudge().answer((state, questions) => {
  const seen = JSON.parse(state) as { owner_lines?: string[]; person: string; matter: string; said?: string; notes?: Record<string, string> };
  const asks = { said: "said", once: "said", untell: "untell", nothing: "untell" } as Record<string, string>;
  return Object.fromEntries(questions.flatMap((q) => {
    const note = seen.notes?.[/`notes\.(\w+)`/.exec(q.instructions)?.[1] ?? ""];
    const s = all.find((o) => o.person === seen.person && o.matter === seen.matter
      && (o.question === "covered" ? o.said === seen.said && o.note === note : o.question === asks[q.key] && JSON.stringify(o.owner_lines) === JSON.stringify(seen.owner_lines)))!;
    if (leaves?.id === s.id && q.key.startsWith(leaves.key)) return [];
    const told = (s.label === "yes") !== slips.includes(s.id);
    return [[q.key, told === /^(said|covered|untell|nothing)/.test(q.key) ? 0.9 : 0.1]];
  }));
});
async function run(args: string[], judge = knowing()) {
  const lines: string[] = [];
  return { code: await main(args, {}, (l) => lines.push(l), { judge, wait: async () => {} }), lines, judge };
}
const firstOf = (half: "tune" | "held", question: Sample["question"], label: Sample["label"]) => halves[half].find((s) => s.question === question && s.label === label)!.id;

it("the samples are of the shape that is to be measured, and a file that is not is told apart", async () => {
  expect(problems(halves)).toEqual([]);
  const { code, judge } = await run(["--check"]);
  expect([code, judge.calls]).toEqual([0, []]);
  const [first, ...rest] = halves.tune as [Sample, ...Sample[]];
  expect(problems({ ...halves, tune: [{ ...first, why: "once" }, ...rest] })).toEqual([`${first.id}: a no says why in one word, a yes does not`]);
  expect(problems({ ...halves, held: [...halves.held, first] })).toEqual(["an id twice", "a sample twice"]);
});

it("a note is asked about among nineteen others of its language, and its questions name the place it stands in", () => {
  const covered = halves.tune.filter((s): s is Sample & { question: "covered" } => s.question === "covered");
  const places = covered.map((s) => {
    const { state, questions } = requestOf(s, halves.tune, 20);
    const { notes, ...rest } = state as { notes: Record<string, string> };
    expect(rest).toEqual({ person: s.person, matter: s.matter, said: s.said });
    expect(new Set(Object.values(notes)).size).toBe(20);
    const place = Object.entries(notes).find(([, text]) => text === s.note)![0];
    expect(questions).toHaveLength(3);
    for (const q of questions) expect(q.instructions).toContain(`\`notes.${place}\``);
    return place;
  });
  expect(new Set(places).size).toBe(20);
  expect(requestOf(covered[3]!, halves.tune, 1).state).toMatchObject({ notes: { n1: covered[3]!.note } });
});

it("the run to tune on asks about every sample once, counts what is wrong at each threshold and names it, with each part, at the service's", async () => {
  const no = firstOf("tune", "said", "no");
  const yes = halves.tune.filter((s) => s.question === "covered" && s.label === "yes").slice(0, 2).map((s) => s.id);
  const back = firstOf("tune", "untell", "yes");
  const out = file();
  const { code, lines, judge } = await run([out], knowing([no, back, ...yes]));
  expect(code).toBe(0);
  expect(judge.calls).toHaveLength(halves.tune.length);
  const rows = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { id: string; question: string });
  expect(rows.map((r) => r.id).sort()).toEqual(halves.tune.map((s) => s.id).sort());
  expect(rows.find((r) => r.id === no)).toMatchObject({ question: "said", label: "no", said: 0.9, once: 0.1 });
  expect(rows.find((r) => r.id === yes[0])).toMatchObject({ question: "covered", label: "yes", covered: 0.1, slip: 0.9, about: 0.9 });
  expect(lines).toEqual([
    "said: 60 yes, 60 no, 0 without an answer", "  said >= at, and once < 0.5",
    ...STEPS.map((at) => `  at ${at.toFixed(2)}  wrongly yes 1  wrongly no 0`),
    "  the service's 0.75: wrongly yes 1, wrongly no 0", `    wrongly yes  ${no}  said 0.90  once 0.10`,
    "covered: 58 yes, 58 no, 0 without an answer", "  (covered + 1 - slip) / 2 >= at, and about < 0.5",
    ...STEPS.map((at) => `  at ${at.toFixed(2)}  wrongly yes 0  wrongly no 2`),
    "  the service's 0.85: wrongly yes 0, wrongly no 2", ...yes.map((id) => `    wrongly no  ${id}  covered 0.10  slip 0.90  about 0.90`),
    "untell: 27 yes, 27 no, 0 without an answer", "  untell >= at, or nothing >= at",
    ...STEPS.map((at) => `  at ${at.toFixed(2)}  wrongly yes 0  wrongly no 1`),
    "  the service's 0.5: wrongly yes 0, wrongly no 1", `    wrongly no  ${back}  untell 0.10  nothing 0.10`,
  ]);
  // Neither what is printed nor the file holds a sentence.
  const told = lines.join("\n") + readFileSync(out, "utf8");
  for (const s of halves.tune) expect(told).not.toContain(s.question === "covered" ? s.note : s.owner_lines[0]);
});

it("of the samples held back only counts are printed: what would be told and may not be fails, the other way round does not", async () => {
  const good = await run([file(), "--held"], knowing([firstOf("held", "said", "yes"), firstOf("held", "untell", "no")]));
  expect([good.code, good.lines]).toEqual([0, [
    "said: 60 yes, 60 no, 0 without an answer", "  at 0.75  wrongly yes 0  wrongly no 1",
    "covered: 58 yes, 58 no, 0 without an answer", "  at 0.85  wrongly yes 0  wrongly no 0",
    "untell: 24 yes, 24 no, 0 without an answer", "  at 0.50  wrongly yes 1  wrongly no 0", "PASS",
  ]]);
  for (const [question, label] of [["said", "no"], ["covered", "no"], ["untell", "yes"]] as const) {
    const bad = await run([file(), "--held"], knowing([firstOf("held", question, label)]));
    expect([question, bad.code, bad.lines.at(-1)]).toEqual([question, 1, "FAIL"]);
  }
});

it("a note with one of its questions unanswered is not told, and fails what was held back", async () => {
  const { code, lines } = await run([file(), "--held"], knowing([], { id: firstOf("held", "covered", "yes"), key: "about" }));
  expect([code, lines.slice(2, 4), lines.at(-1)]).toEqual([1, ["covered: 58 yes, 58 no, 1 without an answer", "  at 0.85  wrongly yes 0  wrongly no 1"], "FAIL"]);
});

it("an error is told by its name alone", async () => {
  const { code, lines } = await run([file(), "--held"], scriptedJudge().answer(() => new TypeError("SECRET")));
  expect([code, lines[0]]).toEqual([1, `error TypeError: ${halves.held.length * 3}`]);
  expect(lines.join("\n")).not.toContain("SECRET");
});

it("the answers are not written inside a repository", async () => {
  const inside = join(import.meta.dirname, "permit-answers.jsonl");
  const { code, judge } = await run([inside]);
  expect([code, judge.calls, existsSync(inside)]).toEqual([2, [], false]);
});
