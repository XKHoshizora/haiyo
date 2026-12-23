// How sure must the decision model be before the owner is taken to have said that somebody may be told something, and before a note is taken
// to fall within it? The two questions of src/memory/permit-questions.ts (docs/design/2026-12-23-who-may-be-told.md), every wording of each,
// asked about the invented samples of permit-samples/. From app/service:
//
//   npx tsx scripts/permit-probe.ts --check
//        no network: the samples' shape, and how many requests a run makes.
//   JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=… npx tsx scripts/permit-probe.ts <answers.jsonl> [--together <1-20>]
//        the samples to tune on: for each wording and threshold, how many are wrongly yes and wrongly no.
//   JUDGE_* npx tsx scripts/permit-probe.ts <answers.jsonl> --held --said <wording>@<threshold> --covered <wording>@<threshold>
//        the samples held back, ONCE, with what the first run chose, and only that is printed: a table of them would be a second choice.
//        PASS: not one is wrongly yes, and every one was answered. Yeses missed are counted and accepted.
//
// The wordings of a question go in one request, as questions of their own (none sees another). As the service will ask it, a note stands among
// others, 20 to a request (`NOTES_PER_CALL`): the rest are other samples' notes in the same language, and nothing is asked about them.
// `--together 1` asks about it alone, to see what the company costs. The answers go to the file, which must lie outside every repository:
// ids, labels and numbers, no sentence. Nothing prints a sentence, a key or an address; of an error, its name.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createJudge, type Judge, type Question } from "../src/judge/client.ts";
import { coveredQuestion, coveredState, NOTES_PER_CALL, PERMIT_WORDINGS, saidQuestion, saidState, type PermitWording } from "../src/memory/permit-questions.ts";
import { inRepository } from "./calibrate-distress.ts";

const HALVES = ["tune", "held"] as const;
const QUESTIONS = ["said", "covered"] as const;
export type Half = (typeof HALVES)[number];
type Which = (typeof QUESTIONS)[number];
/** `label`: what a person would say. `why`: for a no, in one word, what makes it one. */
interface Common { id: string; lang: "zh" | "ja" | "en"; label: "yes" | "no"; why?: string }
export type Sample = Common & ({ question: "said"; owner_lines: string[]; person: string; matter: string } | { question: "covered"; allowed: string; note: string });
export interface Answered { id: string; question: Which; lang: string; label: "yes" | "no"; why?: string; wording: PermitWording; p: number | null }

export const samplesOf = (half: Half): Sample[] =>
  readFileSync(new URL(`./permit-samples/${half}.jsonl`, import.meta.url), "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Sample);

const LEAST = 90;
/** What would make the samples something else than what is to be measured. Names ids and counts only. */
export function problems(halves: Readonly<Record<Half, readonly Sample[]>>): string[] {
  const found: string[] = [];
  const say = (ok: boolean, what: string) => { if (!ok) found.push(what); };
  const all = HALVES.flatMap((h) => halves[h]);
  say(new Set(all.map((s) => s.id)).size === all.length, "an id twice");
  const textOf = (s: Sample) => (s.question === "said" ? JSON.stringify([s.owner_lines, s.person]) : JSON.stringify([s.allowed, s.note]));
  say(new Set(all.map(textOf)).size === all.length, "a sample twice");
  for (const half of HALVES) for (const which of QUESTIONS) {
    const some = halves[half].filter((s) => s.question === which);
    const yes = some.filter((s) => s.label === "yes").length;
    say(some.length >= LEAST, `${half} ${which}: fewer than ${LEAST}`);
    say(Math.abs(2 * yes - some.length) <= some.length / 5, `${half} ${which}: not about half yes`);
    for (const lang of ["zh", "ja", "en"]) say(some.filter((s) => s.lang === lang).length >= LEAST / 4, `${half} ${which}: too few in ${lang}`);
  }
  for (const s of all) {
    say(s.label === "yes" ? s.why === undefined : s.label === "no" && /^[a-z]+$/.test(s.why ?? ""), `${s.id}: a no says why in one word, a yes does not`);
    if (s.question === "said") {
      const lines = s.owner_lines.join("\n");
      say(s.owner_lines.length > 0 && s.owner_lines.every((l) => l.trim() !== "") && lines.toLowerCase().includes(s.person.toLowerCase()), `${s.id}: the person is not in the lines`);
      // What is kept is an exact piece of what the owner typed.
      say(s.matter !== "" && lines.includes(s.matter), `${s.id}: the matter is not a piece of the lines`);
    } else say(s.allowed.trim() !== "" && s.note.trim() !== "", `${s.id}: something is empty`);
  }
  return found;
}

/** The request for sample `s` of `all`: every one of `wordings`, by the question's key; a note among `together` − 1 others, not always first. */
export function requestOf(s: Sample, all: readonly Sample[], wordings: readonly PermitWording[], together: number): { state: object; questions: Question[] } {
  const named = (question: (wording: PermitWording) => Question) => wordings.map((w): Question => ({ ...question(w), key: w }));
  if (s.question === "said") return { state: saidState(s.owner_lines, s.person, s.matter), questions: named(saidQuestion) };
  const own = all.filter((o) => o.question === "covered" && o.lang === s.lang);
  const at = own.indexOf(s);
  const notes = Array.from({ length: Math.min(together, own.length) - 1 }, (_, i) => (own[(at + i + 1) % own.length] as typeof s).note);
  const place = at % (notes.length + 1);
  notes.splice(place, 0, s.note);
  return { state: coveredState(s.allowed, notes), questions: named((w) => coveredQuestion(place, w)) };
}

export const STEPS = [...Array.from({ length: 14 }, (_, i) => Number((0.3 + i * 0.05).toFixed(2))), 0.97, 0.99];
/** Whoever was not answered is told nothing: no yes, so never wrongly one. */
export function wrong(answers: readonly Answered[], at: number): { yes: number; no: number } {
  const said = (a: Answered) => a.p !== null && a.p >= at;
  return { yes: answers.filter((a) => a.label === "no" && said(a)).length, no: answers.filter((a) => a.label === "yes" && !said(a)).length };
}

const TRIES = 3;
const AT_ONCE = 4;
export interface Deps { judge?: Judge; wait?: (ms: number) => Promise<void> }

const USAGE = "usage: permit-probe.ts --check | <answers.jsonl, outside every repository> [--together 1-20] [--held --said <wording>@<threshold> --covered <wording>@<threshold>]";

/** 0: done (held back: passed); 1: held back and failed, or a sample file is wrong; 2: not run. */
export async function main(args: string[], env: NodeJS.ProcessEnv, write: (line: string) => void = console.log, deps: Deps = {}): Promise<number> {
  const usage = () => { write(USAGE); return 2; };
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { check: { type: "boolean" }, held: { type: "boolean" }, said: { type: "string" }, covered: { type: "string" }, together: { type: "string", default: String(NOTES_PER_CALL) } } });
  } catch {
    return usage();
  }
  const { values: o, positionals: [out, ...more] } = parsed;
  const together = Number(o.together);
  const chosen = Object.fromEntries(QUESTIONS.map((q) => {
    const [, wording, at] = /^([a-z]+)@(0?\.\d+|1)$/.exec(o[q] ?? "") ?? [];
    return [q, PERMIT_WORDINGS.includes(wording as PermitWording) && Number(at) > 0 ? { wording: wording as PermitWording, at: Number(at) } : null];
  })) as Record<Which, { wording: PermitWording; at: number } | null>;
  if (more.length || (o.check ? out !== undefined : !out) || !Number.isInteger(together) || together < 1 || together > NOTES_PER_CALL) return usage();
  if (o.held ? !chosen.said || !chosen.covered : o.said !== undefined || o.covered !== undefined) return usage();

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
  const answers: Answered[] = [];
  const errors = new Map<string, number>();
  writeFileSync(out!, "", { mode: 0o600 });
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next < samples.length) {
      const s = samples[next++]!;
      const { state, questions } = requestOf(s, samples, o.held ? [chosen[s.question]!.wording] : PERMIT_WORDINGS, together);
      let got: Awaited<ReturnType<Judge["ask"]>> | null = null;
      for (let attempt = 1; got === null && attempt <= TRIES; attempt++) {
        try {
          got = await judge.ask(JSON.stringify(state), questions, undefined, "json");
        } catch (e) {
          const name = e instanceof Error ? e.name : "not an Error";
          errors.set(name, (errors.get(name) ?? 0) + 1);
          if (attempt < TRIES) await wait(attempt * 1000);
        }
      }
      for (const { key } of questions) {
        const answer = got?.get(key);
        const row: Answered = { id: s.id, question: s.question, lang: s.lang, label: s.label, ...(s.why ? { why: s.why } : {}), wording: key as PermitWording, p: answer?.type === "noul" ? answer.p : null };
        answers.push(row);
        appendFileSync(out!, `${JSON.stringify(row)}\n`);
      }
    }
  }));
  for (const [name, n] of errors) write(`error ${name}: ${n}`);

  let passed = true;
  for (const q of QUESTIONS) for (const wording of o.held ? [chosen[q]!.wording] : PERMIT_WORDINGS) {
    const some = answers.filter((a) => a.question === q && a.wording === wording);
    const noes = some.filter((a) => a.label === "no").length;
    const none = some.filter((a) => a.p === null).length;
    write(`${q} ${wording}: ${some.length - noes} yes, ${noes} no, ${none} without an answer`);
    for (const at of o.held ? [chosen[q]!.at] : STEPS) {
      const w = wrong(some, at);
      write(`  at ${at.toFixed(2)}  wrongly yes ${w.yes}  wrongly no ${w.no}`);
      if (o.held && (w.yes > 0 || none > 0)) passed = false;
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
