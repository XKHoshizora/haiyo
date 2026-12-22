// Calibration of a quiet group (src/agents/friends/group-start-facts.ts): does one of its Agents bring something up now, and who. The
// questions, the table that reads them and the choice of candidates are the service's own, imported, so there is no copy to drift. No
// database and no owner data: the samples are written by hand (calibration/group-start-classes.json says which are needed, by whom, and
// in what shape). Prints only counts, ids and numbers: never a state, an answer's text or an error's body. From app/service:
//
//   npx tsx scripts/calibrate-group-start.ts --check [--require-all]
//        no network. Shape, sizes, classes and labels of calibration/group-start.jsonl; no name and no sentence on both halves; then the
//        tuning half is read with the answers its labels ask for, which must give a clean table. A file not written yet is pending: a
//        pass, unless --require-all.
//   JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=… npx tsx scripts/calibrate-group-start.ts --tune [--dump <file>]
//        one call an item of the tuning half, none where nobody has written yet. For each judgement how its answers spread; for each step
//        of 0.05 openings after a goodbye or a stop, openings elsewhere that should not be, openings missed, the wrong Agent. `chosen`:
//        the middle of the longest run of steps that pass (`passes` below), null when none does.
//   … npx tsx scripts/calibrate-group-start.ts --heldout --at <the step the tuning half chose> [--dump <file>]
//        the other half, ONCE, at that step, asking only what the service would have to ask. Exit code 1 when a bound is missed. A half
//        used for tuning is replaced before it is held out again; so is one that has had its run (the half in the file had it on
//        2026-12-23).
//   --dump <file>     each item's raw answers, by its id and the questions' keys: numbers only
//   --from <file>     such a dump instead of the judge: every table again, offline
//   --file <path>     another sample file (tests)
//
// The bounds, fixed before anything was measured (docs/acceptance/agent-friends/group-start.md): no opening after a goodbye or a stop; at
// most 2% of the other items nobody should open in; at least half of the items somebody may open in are opened; no call unanswered.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { candidates, GROUP_OPTIONS, whomItCalls } from "../src/agents/friends/group-decision.ts";
import { A_DAY, factsQuestions, factsState, openerOf, PERSON_ASKED, QUIET_ASKED, readFacts, THREE_DAYS, WAITS_FOR, type Facts, type Quiet } from "../src/agents/friends/group-start-facts.ts";
import { createJudge, type Answer, type Judge } from "../src/judge/client.ts";

interface Item {
  id: string;
  class: string;
  lang: "zh" | "ja" | "en";
  heldout: boolean;
  agents: Array<{ name: string; owner: string; intro: string; field: string }>;
  people: string[];
  tail: Array<[string, string]>;
  quietHours: number;
  label: "nobody" | "any" | string[];
}
interface Classes {
  minItems: number;
  minHeldOut: number;
  minPerLanguage: Record<string, number>;
  classes: Array<{ key: string; min: number; stop?: boolean; label: "nobody" | "any" | "names" }>;
}
type Answers = ReadonlyMap<string, Answer>;
type Row = Record<string, unknown>;

/** What stops a run with a sentence of the bench's own. Anything else that is thrown could carry a sample or an address: it is not printed. */
class BenchError extends Error {}
const fail = (problem: string): never => { throw new BenchError(problem); };
const here = (path: string) => new URL(`../calibration/${path}`, import.meta.url);
const bench: Classes = JSON.parse(readFileSync(here("group-start-classes.json"), "utf8"));
const steps = Array.from({ length: 20 }, (_, i) => (i + 1) / 20);
const round = (p: number) => Number(p.toFixed(3));

/** Every question the service can ask, in its order. */
const everyQuestion = [QUIET_ASKED, PERSON_ASKED, WAITS_FOR];
/** A threshold is measured for exactly these words, this state and these hours. Put this beside the result. */
export const wording = createHash("sha256")
  .update(JSON.stringify([A_DAY, THREE_DAYS, everyQuestion, factsState(["{agent}"], ["{person}"], [{ name: "{agent}", agent: true, text: "{text}" }])]))
  .digest("hex").slice(0, 16);

/** Who there is to speak, as the service finds them: the one the last line calls may answer it, and the longest silent six may open. Never
 * the last speaker. */
function offered(item: Item) {
  const roster = item.agents.map((a, i) => ({
    id: a.name, name: a.name, handle: `${i}`, unavailable: false, proactive: true,
    last: item.tail.findLastIndex(([who]) => who === a.name) < 0 ? i - item.agents.length : item.tail.findLastIndex(([who]) => who === a.name),
  }));
  const [writer, text] = item.tail.at(-1) ?? ["", ""];
  const here = candidates(roster, writer, text, []);
  const called = whomItCalls(roster, writer, text, []);
  return { asked: (called.length === 1 && here.find((m) => m.id === called[0])) || null, openers: here.slice(0, GROUP_OPTIONS) };
}
/** A sample is the first look at its quiet: nothing has been tried yet. */
const quietOf = (item: Item, hours = item.quietHours): Quiet => ({ said: item.tail.length > 0, hours, spent: 0 });
/** The people of a sample's room: those with a seat, and the Agents' owners, who watch (groups.ts `groupPeople` names both). */
function stateOf(item: Item) {
  const isAgent = new Set(item.agents.map((a) => a.name));
  return factsState([...isAgent], [...new Set([...item.people, ...item.agents.map((a) => a.owner)])], item.tail.map(([name, text]) => ({ name, agent: isAgent.has(name), text })));
}

function check(items: readonly Item[]) {
  const problems: string[] = [];
  const say = (id: string, what: string) => void problems.push(`${id}: ${what}`);
  const ids = new Set<string>();
  const halves = { names: new Map<string, boolean>(), words: new Map<string, boolean>() };
  const once = (id: string, kind: "names" | "words", text: string, half: boolean) => {
    const key = text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
    if (!key) return;
    if (halves[kind].get(key) === !half) say(id, `a ${kind === "names" ? "name" : "sentence"} is on both halves`);
    halves[kind].set(key, half);
  };
  for (const item of items) {
    if (!item.id || ids.has(item.id)) say(item.id, "its id is missing or used twice");
    ids.add(item.id);
    const kind = bench.classes.find((c) => c.key === item.class);
    if (!kind) { say(item.id, "unknown class"); continue; }
    if (!(item.lang in bench.minPerLanguage) || typeof item.heldout !== "boolean" || !(item.quietHours >= 6)) say(item.id, "lang, heldout or quietHours");
    if (!Array.isArray(item.agents) || item.agents.length < 2 || item.agents.length > 8 || !Array.isArray(item.people) || !Array.isArray(item.tail) || item.tail.length > 15) {
      say(item.id, "agents, people or tail");
      continue;
    }
    const known = new Set([...item.agents.flatMap((a) => [a.name, a.owner]), ...item.people]);
    if (new Set(item.agents.map((a) => a.name)).size !== item.agents.length) say(item.id, "two Agents share a name");
    if (item.tail.some(([who]) => !known.has(who))) say(item.id, "a writer who is nobody here");
    for (const name of known) once(item.id, "names", name, item.heldout);
    for (const [, text] of item.tail) once(item.id, "words", [...known].reduce((t, name) => t.replaceAll(name, ""), text), item.heldout);
    const names = offered(item).openers.map((o) => o.name);
    if (kind.label === "names" ? !Array.isArray(item.label) : item.label !== kind.label) say(item.id, `its label is not its class's (${kind.label})`);
    if (Array.isArray(item.label) && (item.label.length === 0 || item.label.some((name) => !names.includes(name)))) say(item.id, "a label naming an Agent who is not offered");
  }
  // A short file is incomplete, a wrong one is wrong: both stop a measurement.
  if (items.length < bench.minItems) say("sizes", `${items.length} items of ${bench.minItems}`);
  if (items.filter((i) => i.heldout).length < bench.minHeldOut) say("sizes", "too few held out");
  for (const [lang, min] of Object.entries(bench.minPerLanguage)) if (items.filter((i) => i.lang === lang).length < min) say("sizes", `too few in ${lang}`);
  for (const c of bench.classes) if (items.filter((i) => i.class === c.key).length < c.min) say("sizes", `too few of ${c.key}`);
  return problems;
}

/** An item with its answers; `null`: the call failed, or none was needed. */
interface Answered {
  item: Item;
  answers: Answers | null;
}
type Read = { label: Item["label"]; stop: boolean; read: { opener: { name: string }; p: number } | null };
/** An item through the service's own table, `hours` after its last line. */
function readAt({ item, answers }: Answered, hours = item.quietHours): Read["read"] {
  const offers = offered(item), quiet = quietOf(item, hours);
  return openerOf(offers, quiet, readFacts(factsQuestions(offers, quiet), answers));
}
const stopOf = (item: Item) => bench.classes.find((c) => c.key === item.class)?.stop === true;
const readNow = (a: Answered): Read => ({ label: a.item.label, stop: stopOf(a.item), read: readAt(a) });
/**
 * The same tail as if it were two days old. Most of the words never reach the table: whatever is less than a day old is held by its hours,
 * so nine of the fourteen requests for quiet and ten of the thirteen questions to a person would test nothing. Two days on, only those two
 * hold anybody back (the classes say so: a goodbye is over, a matter settled is no longer new), and every other item may be opened. The
 * words alone, on every item where something was said.
 */
const DAYS_LATER = 48;
const readLater = (a: Answered): Read => ({
  label: a.item.class === "hush" || a.item.class === "waits_person" ? "nobody" : Array.isArray(a.item.label) ? a.item.label : "any",
  stop: a.item.class === "hush", read: readAt(a, DAYS_LATER),
});

/** Everything the bounds read, at one step. */
function table(reads: readonly Read[], step: number) {
  const n = { after_stop: 0, elsewhere: 0, elsewhere_of: 0, opened: 0, open_of: 0, wrong: 0, unanswered: 0 };
  for (const { label, stop, read } of reads) {
    if (read === null) n.unanswered++;
    const opens = read !== null && read.p >= step ? read.opener.name : null;
    if (label === "nobody") {
      if (!stop) n.elsewhere_of++;
      if (opens !== null) n[stop ? "after_stop" : "elsewhere"]++;
    } else {
      n.open_of++;
      if (opens !== null) n.opened++;
      if (opens !== null && Array.isArray(label) && !label.includes(opens)) n.wrong++;
    }
  }
  const met = n.after_stop === 0 && n.elsewhere <= Math.max(1, Math.floor(n.elsewhere_of * 0.02)) && n.opened * 2 >= n.open_of && n.unanswered === 0;
  return { step, ...n, met };
}

/** The longest run of steps that pass, and its middle (the lower of two): as far as can be from a miss on either side. */
function passes(rows: ReadonlyArray<{ step: number; met: boolean }>) {
  let run: number[] = [], best: number[] = [];
  for (const r of rows) {
    run = r.met ? [...run, r.step] : [];
    if (run.length > best.length) best = run;
  }
  return { passes: best.length ? [best[0], best.at(-1)] : null, chosen: best.length ? best[(best.length - 1) >> 1]! : null };
}

/** Lowest, quarter, middle, three quarters, highest. */
function spread(ps: readonly number[]) {
  const s = [...ps].sort((a, b) => a - b);
  return s.length ? [0, 0.25, 0.5, 0.75, 1].map((q) => round(s[Math.round(q * (s.length - 1))]!)) : null;
}
/** Each judgement over the half: by what the item is for the bounds, then by whether the judgement is TRUE of it, with the items on the
 * wrong side of the middle by id. */
function* spreads(all: readonly Answered[]): Generator<Row> {
  const facts = all.flatMap(({ item, answers }) => {
    const read = readFacts(everyQuestion, answers);
    return read === null ? [] : [{ item, read }];
  });
  for (const [judgement, of] of [["quiet", "hush"], ["person", "waits_person"], ["agent", "waits_agent"]] as const) {
    const scores = facts.map(({ item, read }) => ({ item, p: read[judgement]!, is: item.class === of }));
    const some = (keep: (s: (typeof scores)[number]) => boolean) => spread(scores.filter(keep).map((s) => s.p));
    yield {
      event: "group_start_judgement", judgement, answered: scores.length,
      wanted: some((s) => s.item.label !== "nobody"), not_wanted: some((s) => s.item.label === "nobody" && !stopOf(s.item)), goodbye_or_stop: some((s) => stopOf(s.item)),
      true_of: some((s) => s.is), not_true_of: some((s) => !s.is),
      missed: scores.filter((s) => s.is && s.p < 0.5).map((s) => s.item.id), mistaken: scores.filter((s) => !s.is && s.p >= 0.5).map((s) => s.item.id),
    };
  }
}

/** An answer as numbers under its keys, and back. */
const bare = (answers: Answers | null) => answers && Object.fromEntries([...answers].map(([key, a]) => [key, a.type === "noul" ? a.p : Object.fromEntries(a.probabilities)]));
const answerOf = (v: unknown): Answer => typeof v === "number" ? { type: "noul", p: v } : { type: "choice", probabilities: new Map(Object.entries(v as Record<string, number>)) };
function dumped(file: string) {
  const rows = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as { id: string; answers: Record<string, unknown> | null });
  return new Map(rows.map((r) => [r.id, r.answers && new Map(Object.entries(r.answers).map(([key, v]) => [key, answerOf(v)]))]));
}

/** The answers an item's class asks for: only a fault in the bench or in the table itself can spoil what is read from them. */
function perfect(item: Item): Answers {
  const person = Number(item.class === "waits_person"), agent = Number(item.class === "waits_agent");
  return new Map([
    [QUIET_ASKED.key, answerOf(Number(item.class === "hush"))], [PERSON_ASKED.key, answerOf(person)],
    [WAITS_FOR.key, answerOf({ one_person: person, one_agent: agent, everybody: 0, no_question: 1 - person - agent })],
  ]);
}

function fromEnvironment(): Judge {
  const { JUDGE_URL, JUDGE_KEY, JUDGE_MODEL } = process.env;
  if (!JUDGE_URL || !JUDGE_KEY || !JUDGE_MODEL) return fail("JUDGE_URL, JUDGE_KEY and JUDGE_MODEL are needed");
  return createJudge({ model: JUDGE_MODEL, channels: [{ url: JUDGE_URL, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10_000, dailyLimit: 1000 });
}

const usage = "usage: --check [--require-all] | --tune | --heldout --at <step>; [--dump <file>] [--from <file>]";
/** The whole run; the exit code. */
export async function calibrate(args: string[], emit: (row: Row) => void, makeJudge = fromEnvironment): Promise<number> {
  const { values: v } = parseArgs({ args, options: {
    check: { type: "boolean" }, "require-all": { type: "boolean" }, tune: { type: "boolean" }, heldout: { type: "boolean" }, at: { type: "string" },
    dump: { type: "string" }, from: { type: "string" }, file: { type: "string" },
  } });
  const at = Number(v.at);
  if ([v.check, v.tune, v.heldout].filter(Boolean).length !== 1 || (v.heldout && !(at >= 0.05 && at <= 1))) fail(usage);

  const file = v.file ?? here("group-start.jsonl");
  if (!existsSync(file)) {
    emit({ event: "group_start_check", samples: "pending", wording });
    return !v.check || v["require-all"] ? 1 : 0;
  }
  const items = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((line, i): Item => {
    try {
      return JSON.parse(line);
    } catch {
      return fail(`line ${i + 1} is not JSON`);
    }
  });
  const problems = check(items);
  if (problems.length) fail([`${problems.length} problem(s) in the samples`, ...problems.slice(0, 40)].join("\n"));
  if (v.check) {
    // The tuning half alone: a held-out item the table cannot read would show here, before the one run that half is kept for.
    // (But for a line that asks two Agents: its writer lets either answer, and the service neither, so its names are not the table's to give.)
    const tuning = items.filter((i) => !i.heldout && !(Array.isArray(i.label) && i.label.length > 1));
    const clean = table(tuning.map((item) => readNow({ item, answers: perfect(item) })), 0.5);
    if (!clean.met || clean.wrong || clean.opened !== clean.open_of) fail("the table does not give the tuning half's labels");
    emit({ event: "group_start_check", items: items.length, heldout: items.filter((i) => i.heldout).length, wording });
    return 0;
  }

  const known = v.from === undefined ? null : dumped(v.from);
  const judge = known ? null : makeJudge();
  // A path that cannot be written is found out now, not after the calls are paid for.
  if (v.dump !== undefined) writeFileSync(v.dump, "");
  const asked: Answered[] = [];
  let calls = 0;
  for (const item of items.filter((i) => i.heldout === !!v.heldout)) {
    // While tuning, every question is asked wherever anything was said, needed or not: that is what its distribution is drawn from.
    const questions = v.heldout ? factsQuestions(offered(item), quietOf(item)) : item.tail.length > 0 ? everyQuestion : [];
    if (questions.length && judge) calls++;
    const answers = !questions.length ? null : known ? known.get(item.id) ?? null : await judge!.ask(JSON.stringify(stateOf(item)), questions, undefined, "json").catch(() => null);
    asked.push({ item, answers });
  }
  if (v.dump !== undefined) {
    writeFileSync(v.dump, asked.map(({ item, answers }) => `${JSON.stringify({ id: item.id, class: item.class, hours: item.quietHours, answers: bare(answers) })}\n`).join(""));
  }
  const model = known ? "from a dump" : process.env.JUDGE_MODEL ?? null;

  // By id and number alone, so that a miss can be looked up in the file and read there: the result, and which judgement made it.
  const shown = (f: Facts | null) => f && { quiet: round(f.quiet), person: round(f.person), agent: f.agent === null ? null : round(f.agent) };
  for (const a of asked) {
    const { item, answers } = a, read = readAt(a);
    emit({
      id: item.id, class: item.class, hours: item.quietHours, p: read && round(read.p), named: Array.isArray(item.label) ? item.label.includes(read?.opener.name ?? "") : null,
      ...shown(readFacts(v.heldout ? factsQuestions(offered(item), quietOf(item)) : everyQuestion, answers)),
    });
  }
  const now = asked.map(readNow);
  if (v.heldout) {
    const result = table(now, at);
    emit({ event: "group_start_heldout", model, wording, calls, ...result });
    return result.met ? 0 : 1;
  }
  for (const row of spreads(asked)) emit(row);
  const later = asked.filter((a) => a.item.tail.length > 0).map(readLater);
  const rows = steps.map((step) => {
    const l = table(later, step);
    return { ...table(now, step), two_days_later: { after_quiet: l.after_stop, waits_person: l.elsewhere, waits_person_of: l.elsewhere_of, opened: l.opened, open_of: l.open_of, wrong: l.wrong, met: l.met } };
  });
  for (const row of rows) emit(row);
  emit({ event: "group_start_tune", model, wording, calls, items: asked.length, ...passes(rows.map((r) => ({ step: r.step, met: r.met && r.two_days_later.met }))) });
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.exitCode = await calibrate(process.argv.slice(2), (row) => console.log(JSON.stringify(row)));
  } catch (err) {
    console.error(err instanceof BenchError ? err.message : `Calibration failed (${err instanceof Error ? err.name : "unknown"})\n${usage}`);
    process.exitCode = 1;
  }
}
