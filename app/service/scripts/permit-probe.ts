// Is the owner taken to have said that somebody may be told something only when they did, a note to fall within it only when it does, and
// is a permission they take back heard as taken back (`untell`)? The questions, the numbers and the rule are the service's own, src/memory/permit-questions.ts (docs/design/2026-12-23-who-may-be-told.md);
// the samples of permit-samples/ are invented. From app/service:
//
//   npx tsx scripts/permit-probe.ts --check
//        no network: the samples' shape, and how many requests a run makes.
//   JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=… npx tsx scripts/permit-probe.ts <answers.jsonl> [--together <1-20>]
//        the samples to tune on: how many the service's rule gets wrongly yes and wrongly no at each threshold, and which ones at the
//        service's own, with what each of the questions was answered.
//   JUDGE_* npx tsx scripts/permit-probe.ts <answers.jsonl> --held [--together <1-20>]
//        the samples held back, ONCE, at the service's thresholds: counts only. PASS: nothing would be told that was not allowed, or was
//        taken back — not one `said` or `covered` wrongly yes, not one `untell` wrongly no — and every one was answered. What goes wrong
//        the other way is counted and accepted.
//
// As the service asks it, a note stands among others, at least 12 to a request (`NOTES_AT_LEAST`): the rest are other samples' notes in the same
// language, and nothing is asked about them. `--together 1` asks about it alone, as when one note was changed. The answers go to the file,
// which must lie outside every repository: ids, labels and numbers, no sentence. Nothing prints a sentence, a key or an address; of an
// error, its name.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createJudge, type Answer, type Judge, type Question } from "../src/judge/client.ts";
import { ABOUT_AT, COVERED_AT, coveredState, mayBeTold, noteQuestions, NOTES_AT_LEAST, NOTES_PER_CALL, ONCE_AT, SAID_AT, SAID_QUESTIONS, saidSo, saidState, UNTELL_AT, UNTELL_QUESTIONS, untold } from "../src/memory/permit-questions.ts";
import { inRepository } from "./calibrate-distress.ts";

const HALVES = ["tune", "held"] as const;
const QUESTIONS = ["said", "covered", "untell"] as const;
export type Half = (typeof HALVES)[number];
/** `label`: what a person would say. `why`: for a no, in one word, what makes it one. */
interface Common { id: string; lang: "zh" | "ja" | "en"; person: string; matter: string; label: "yes" | "no"; why?: string }
export type Sample = Common & ({ question: "said" | "untell"; owner_lines: string[] } | { question: "covered"; said: string; note: string });

export const samplesOf = (half: Half): Sample[] =>
  readFileSync(new URL(`./permit-samples/${half}.jsonl`, import.meta.url), "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Sample);

const LEAST = { said: 90, covered: 90, untell: 48 };
/** What would make the samples something else than what is to be measured. Names ids and counts only. */
export function problems(halves: Readonly<Record<Half, readonly Sample[]>>): string[] {
  const found: string[] = [];
  const say = (ok: boolean, what: string) => { if (!ok) found.push(what); };
  const all = HALVES.flatMap((h) => halves[h]);
  say(new Set(all.map((s) => s.id)).size === all.length, "an id twice");
  const textOf = (s: Sample) => JSON.stringify([s.question, s.person, s.matter, ...(s.question === "covered" ? [s.said, s.note] : [s.owner_lines])]);
  say(new Set(all.map(textOf)).size === all.length, "a sample twice");
  for (const half of HALVES) for (const which of QUESTIONS) {
    const some = halves[half].filter((s) => s.question === which);
    const yes = some.filter((s) => s.label === "yes").length;
    say(some.length >= LEAST[which], `${half} ${which}: fewer than ${LEAST[which]}`);
    say(Math.abs(2 * yes - some.length) <= some.length / 5, `${half} ${which}: not about half yes`);
    for (const lang of ["zh", "ja", "en"]) say(some.filter((s) => s.lang === lang).length >= LEAST[which] / 4, `${half} ${which}: too few in ${lang}`);
  }
  for (const s of all) {
    say(s.label === "yes" ? s.why === undefined : s.label === "no" && /^[a-z]+$/.test(s.why ?? ""), `${s.id}: a no says why in one word, a yes does not`);
    const lines = s.question === "covered" ? s.said.split("\n") : s.owner_lines;
    say([s.person, s.matter, ...lines, ...(s.question === "covered" ? [s.note] : [])].every((t) => t.trim() !== ""), `${s.id}: something is empty`);
    // What is taken back was allowed in lines from before these: they may say 「她」, and nothing of the matter.
    if (s.question === "untell") continue;
    say(lines.join("\n").toLowerCase().includes(s.person.toLowerCase()), `${s.id}: the person is not in the lines`);
    // The matter that is kept is an exact piece of what the owner typed.
    say(lines.join("\n").includes(s.matter), `${s.id}: the matter is not a piece of the lines`);
  }
  return found;
}

/**
 * What is asked about sample `s` of `all`, a note among `together` − 1 others and not always first; and what the service makes of the answers
 * (`says`), at its own threshold or at another.
 */
export function requestOf(s: Sample, all: readonly Sample[], together: number): { state: object; questions: readonly Question[]; says(answers: ReadonlyMap<string, Answer>, at?: number): boolean } {
  if (s.question !== "covered") {
    const [questions, says] = s.question === "said" ? [SAID_QUESTIONS, saidSo] : [UNTELL_QUESTIONS, untold];
    return { state: saidState(s.owner_lines, s.person, s.matter), questions, says };
  }
  const own = all.filter((o): o is typeof s => o.question === "covered" && o.lang === s.lang);
  const at = own.indexOf(s);
  // (One note may stand in two samples, allowed to one friend and not to the other.)
  const others = new Set([...own.slice(at + 1), ...own.slice(0, at)].map((o) => o.note).filter((note) => note !== s.note));
  const notes = [...others].slice(0, together - 1);
  const place = at % (notes.length + 1);
  notes.splice(place, 0, s.note);
  return { state: coveredState({ called: s.person, matter: s.matter, words: s.said }, notes), questions: noteQuestions(place), says: (answers, threshold) => mayBeTold(answers, place, threshold) };
}

export const STEPS = Array.from({ length: 11 }, (_, i) => Number((0.4 + i * 0.05).toFixed(2)));
const AT = { said: SAID_AT, covered: COVERED_AT, untell: UNTELL_AT };
/** What the service makes of the questions of one request (permit-questions.ts), as the table's threshold moves. */
const RULE = {
  said: `said >= at, and once < ${ONCE_AT}`,
  covered: `(covered + 1 - slip) / 2 >= at, and about < ${ABOUT_AT}`,
  untell: "untell >= at, or nothing >= at",
};
/** The label that must not be got wrong: a friend would be told what they may not be. */
const HARM = { said: "no", covered: "no", untell: "yes" } as const;
/** A sample with what was answered: `says` as in `requestOf`, `parts` each question's own answer, null where there was none. */
interface Judged { sample: Sample; parts: Record<string, number | null>; says(at?: number): boolean }

const TRIES = 3;
const AT_ONCE = 4;
export interface Deps { judge?: Judge; wait?: (ms: number) => Promise<void> }

const USAGE = "usage: permit-probe.ts --check | <answers.jsonl, outside every repository> [--held] [--together 1-20]";

/** 0: done (held back: passed); 1: held back and failed, or a sample file is wrong; 2: not run. */
export async function main(args: string[], env: NodeJS.ProcessEnv, write: (line: string) => void = console.log, deps: Deps = {}): Promise<number> {
  const usage = () => { write(USAGE); return 2; };
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { check: { type: "boolean" }, held: { type: "boolean" }, together: { type: "string", default: String(NOTES_AT_LEAST) } } });
  } catch {
    return usage();
  }
  const { values: o, positionals: [out, ...more] } = parsed;
  const together = Number(o.together);
  if (more.length || (o.check ? out !== undefined : !out) || !Number.isInteger(together) || together < 1 || together > NOTES_PER_CALL) return usage();

  const halves = { tune: samplesOf("tune"), held: samplesOf("held") };
  const wrongs = problems(halves);
  for (const line of wrongs) write(line);
  if (wrongs.length) return 1;
  if (o.check) {
    for (const half of HALVES) write(`${half}: ${QUESTIONS.map((q) => `${halves[half].filter((s) => s.question === q).length} ${q}`).join(", ")}; one request each`);
    return 0;
  }
  if (inRepository(out!)) {
    write("the answers go to a file in a folder that exists, outside every repository");
    return 2;
  }
  if (!deps.judge && (!env.JUDGE_URL || !env.JUDGE_KEY || !env.JUDGE_MODEL)) {
    write("JUDGE_URL, JUDGE_KEY and JUDGE_MODEL are needed");
    return 2;
  }
  const judge = deps.judge ?? createJudge({ model: env.JUDGE_MODEL!, channels: [{ url: env.JUDGE_URL!, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10_000, dailyLimit: 1_000_000 }, { env });
  const wait = deps.wait ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const samples = halves[o.held ? "held" : "tune"];
  const judged: Judged[] = [];
  const errors = new Map<string, number>();
  writeFileSync(out!, "", { mode: 0o600 });
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next < samples.length) {
      const sample = samples[next++]!;
      const { state, questions, says } = requestOf(sample, samples, together);
      let answers: ReadonlyMap<string, Answer> | null = null;
      for (let attempt = 1; answers === null && attempt <= TRIES; attempt++) {
        try {
          answers = await judge.ask(JSON.stringify(state), questions, undefined, "json");
        } catch (e) {
          const name = e instanceof Error ? e.name : "not an Error";
          errors.set(name, (errors.get(name) ?? 0) + 1);
          if (attempt < TRIES) await wait(attempt * 1000);
        }
      }
      const got = answers ?? new Map<string, Answer>();
      // Without the note's place: `covered`, not `covered_n7`.
      const parts: Judged["parts"] = Object.fromEntries(questions.map((q) => { const a = got.get(q.key); return [q.key.split("_")[0]!, a?.type === "noul" ? a.p : null]; }));
      judged.push({ sample, parts, says: (at) => says(got, at) });
      const { id, question, lang, label, why } = sample;
      appendFileSync(out!, `${JSON.stringify({ id, question, lang, label, why, ...parts })}\n`);
    }
  }));
  for (const [name, n] of errors) write(`error ${name}: ${n}`);

  let passed = true;
  for (const q of QUESTIONS) {
    const some = judged.filter((j) => j.sample.question === q);
    const noes = some.filter((j) => j.sample.label === "no").length;
    const none = some.filter((j) => Object.values(j.parts).includes(null)).length;
    const wrong = (label: "yes" | "no", at?: number) => some.filter((j) => j.sample.label === label && j.says(at) !== (label === "yes"));
    const line = (at?: number) => `  at ${(at ?? AT[q]).toFixed(2)}  wrongly yes ${wrong("no", at).length}  wrongly no ${wrong("yes", at).length}`;
    write(`${q}: ${some.length - noes} yes, ${noes} no, ${none} without an answer`);
    if (o.held) {
      write(line());
      if (wrong(HARM[q]).length > 0 || none > 0) passed = false;
      continue;
    }
    write(`  ${RULE[q]}`);
    for (const at of STEPS) write(line(at));
    write(`  the service's ${AT[q]}: wrongly yes ${wrong("no").length}, wrongly no ${wrong("yes").length}`);
    for (const label of ["no", "yes"] as const) {
      const lines = wrong(label).map((j) => `${j.sample.id}  ${Object.entries(j.parts).map(([key, p]) => `${key} ${p === null ? "-" : p.toFixed(2)}`).join("  ")}`);
      for (const one of lines.sort()) write(`    wrongly ${label === "no" ? "yes" : "no"}  ${one}`);
    }
  }
  if (!o.held) return 0;
  write(passed ? "PASS" : "FAIL");
  return passed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2), process.env);
  } catch (e) {
    // The error may quote a request, an answer or an address.
    console.error(e instanceof Error ? e.name : "not an Error");
    process.exitCode = 2;
  }
}
