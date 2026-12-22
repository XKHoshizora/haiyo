// Calibration of a quiet group: does one of its Agents bring something up now, and who. Two ways of deciding it, `--variant`:
//   today   (the default) the service's one question (src/agents/friends/group-start.ts), a choice over the Agents and nobody
//   facts   three plain judgements and a table in code (src/agents/friends/group-start-facts.ts), with up to three wordings of each
// The wordings, the requests, the choice of candidates and the readings are the service's own, imported, so there is no copy to drift. No
// database and no owner data: the samples are written by hand (calibration/group-start-classes.json says which are needed, by whom, and
// in what shape). Prints only counts, ids and numbers: never a state, an answer's text or an error's body. From app/service:
//
//   npx tsx scripts/calibrate-group-start.ts --check [--require-all]
//        no network. Shape, sizes, classes and labels of calibration/group-start.jsonl; no name and no sentence on both halves; then
//        every item is read, by both variants, with the answers its label asks for, which must give a clean table. A file not written yet
//        is pending: a pass, unless --require-all.
//   JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=… npx tsx scripts/calibrate-group-start.ts --tune [--variant facts] [--dump <file>]
//        one call an item of the tuning half (`facts`: none where nobody has written yet). For each step of 0.05: openings after a goodbye
//        or a stop, openings elsewhere that should not be, openings missed, the wrong Agent. `today`: `chosen` is the LOWEST step that
//        meets the bounds, null when none does. `facts`: see `sweep` below for how the wordings and the step are chosen; its last line
//        ends with the arguments of the held-out run.
//   … npx tsx scripts/calibrate-group-start.ts --heldout --at <step> [--variant facts --ask <quiet>,<person>,<agent>] [--dump <file>]
//        the other half, ONCE, at the step (and in the wordings) the tuning half chose. `facts` asks only where the service would have to.
//        Exit code 1 when a bound is missed. A half used for tuning is replaced before it is held out again.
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
import { NOBODY } from "../src/agents/friends/continue.ts";
import { candidates, GROUP_OPTIONS } from "../src/agents/friends/group-decision.ts";
import { A_DAY, AGENT, factsNeeded, factsQuestions, factsState, openerOf, PERSON, QUIET, readFacts, THREE_DAYS, type Facts, type Wordings } from "../src/agents/friends/group-start-facts.ts";
import { GROUP_CARDS_HEADING, GROUP_NOTHING_SAID, GROUP_START, GROUP_START_KEY, GROUP_START_NOBODY, GROUP_TRANSCRIPT_HEADING, groupStartRequest, readOpener } from "../src/agents/friends/group-start.ts";
import { startOption } from "../src/agents/friends/start.ts";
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
const hash = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 16);

const keys = <T extends object>(o: T) => Object.keys(o) as Array<keyof T & string>;
const everyWording: Wordings[] = keys(QUIET).flatMap((quiet) => keys(PERSON).flatMap((person) => keys(AGENT).map((agent) => ({ quiet, person, agent }))));
const nameOf = (w: Wordings) => `${w.quiet},${w.person},${w.agent}`;

/** A threshold is measured for exactly these words. Put this beside the result. */
const todaysWording = hash([GROUP_START, GROUP_START_NOBODY, startOption("{name}"), GROUP_CARDS_HEADING, GROUP_TRANSCRIPT_HEADING, GROUP_NOTHING_SAID]);
const factsWording = (w: Wordings) => hash([A_DAY, THREE_DAYS, factsQuestions([{ name: "{name}", named: true }], [w]), factsState(["{agent}"], ["{person}"], [{ name: "{agent}", agent: true, text: "{text}" }])]);

/** The candidates exactly as the service offers them: never the last speaker, whoever the last line names, then the longest silent, six. */
function offered(item: Item) {
  const isAgent = new Set(item.agents.map((a) => a.name));
  const roster = item.agents.map((a, i) => ({
    id: a.name, name: a.name, handle: `${i}`, unavailable: false, proactive: true,
    last: item.tail.findLastIndex(([who]) => who === a.name) < 0 ? i - item.agents.length : item.tail.findLastIndex(([who]) => who === a.name),
    card: [a.intro, a.field].filter(Boolean).join("；"),
  }));
  const openers = candidates(roster, item.tail.at(-1)?.[0] ?? "", item.tail.at(-1)?.[1] ?? "", []).slice(0, GROUP_OPTIONS).map((m, i) => ({ key: `a${i + 1}`, name: m.label, card: m.card, named: m.named }));
  return { openers, lines: item.tail.map(([name, text]) => ({ name, agent: isAgent.has(name), text })) };
}
/** The people of a sample's room: those with a seat, and the Agents' owners, who watch (groups.ts `groupPeople` names both). */
const peopleOf = (item: Item) => [...new Set([...item.people, ...item.agents.map((a) => a.owner)])];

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

type Read = { label: Item["label"]; stop: boolean; read: { opener: { name: string }; p: number } | null };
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
const stopOf = (item: Item) => bench.classes.find((c) => c.key === item.class)?.stop === true;

/** An item with its answers; `null`: the call failed. */
interface Answered {
  item: Item;
  answers: Answers | null;
}
const readToday = ({ item, answers }: Answered): Read => ({ label: item.label, stop: stopOf(item), read: readOpener(offered(item).openers, answers?.get(GROUP_START_KEY)) });
const readTable = ({ item, answers }: Answered, w: Wordings, hours = item.quietHours): Read["read"] => {
  const { openers } = offered(item);
  return openerOf(openers, item.tail.length > 0, hours, readFacts(openers, answers, w));
};
const readFactsOf = (a: Answered, w: Wordings): Read => ({ label: a.item.label, stop: stopOf(a.item), read: readTable(a, w) });

/**
 * The same tail as if it were two days old. Most of the words never reach the table: whatever is less than a day old is held by its hours,
 * so nine of the fourteen requests for quiet and ten of the thirteen questions to a person would test nothing. Two days on, only those two
 * hold anybody back (the classes say so: a goodbye is over, a matter settled is no longer new), and every other item may be opened. The
 * words alone, on every item where something was said.
 */
const DAYS_LATER = 48;
const laterOf = (a: Answered, w: Wordings): Read => ({
  label: a.item.class === "hush" || a.item.class === "waits_person" ? "nobody" : Array.isArray(a.item.label) ? a.item.label : "any",
  stop: a.item.class === "hush", read: readTable(a, w, DAYS_LATER),
});

/**
 * Which wordings, and which step. Fixed before the first measurement: a step passes when the bounds hold in the table as it is AND in the
 * table two days later; the wordings with the longest run of passing steps are the ones the answers separate best; the step is the middle
 * of that run (the lower of two), as far as can be from a miss on either side. Equal runs: more opened there, then the order above.
 */
function sweep(all: readonly Answered[]) {
  const said = all.filter((a) => a.item.tail.length > 0);
  return everyWording.map((w) => {
    const now = all.map((a) => readFactsOf(a, w)), later = said.map((a) => laterOf(a, w));
    const rows = steps.map((step) => ({ now: table(now, step), later: table(later, step) }));
    let run: number[] = [], best: number[] = [];
    for (const [i, r] of rows.entries()) {
      run = r.now.met && r.later.met ? [...run, i] : [];
      if (run.length > best.length) best = run;
    }
    const mid = best.length ? best[(best.length - 1) >> 1]! : null;
    return { w, rows, run: best.map((i) => steps[i]!), at: mid === null ? null : steps[mid]!, opened: mid === null ? 0 : rows[mid]!.now.opened };
  }).sort((a, b) => b.run.length - a.run.length || b.opened - a.opened);
}

/** Lowest, quarter, middle, three quarters, highest. */
function spread(ps: readonly number[]) {
  const s = [...ps].sort((a, b) => a - b);
  return s.length ? [0, 0.25, 0.5, 0.75, 1].map((q) => round(s[Math.round(q * (s.length - 1))]!)) : null;
}
/** One judgement in one wording over the half: by what the item is for the bounds, then by whether the judgement is TRUE of it, with the
 * items on the wrong side of the middle by id. */
function* spreads(all: readonly Answered[]): Generator<Row> {
  const said = all.filter((a) => a.item.tail.length > 0);
  const kinds = [
    { judgement: "quiet", wordings: keys(QUIET), of: "hush" }, { judgement: "person", wordings: keys(PERSON), of: "waits_person" }, { judgement: "agent", wordings: keys(AGENT), of: "waits_agent" },
  ] as const;
  for (const { judgement, wordings, of } of kinds) for (const wording of wordings) {
    const w: Wordings = { quiet: "zh", person: "zh", agent: "zh", [judgement]: wording };
    const scores = said.flatMap(({ item, answers }) => {
      const { openers } = offered(item);
      const read = answers === null ? null : judgement === "quiet" ? QUIET[w.quiet].read(answers) : judgement === "person" ? PERSON[w.person].read(answers) : null;
      if (judgement !== "agent") return read === null ? [] : [{ item, p: read, is: item.class === of }];
      // One score for each Agent the latest line names: the ones it asks, and the ones it only mentions.
      return openers.flatMap((o, i) => {
        const p = o.named && answers !== null ? AGENT[w.agent](o.name, i).read(answers) : null;
        return p === null ? [] : [{ item, p, is: Array.isArray(item.label) && item.label.includes(o.name) }];
      });
    });
    const some = (keep: (s: (typeof scores)[number]) => boolean) => spread(scores.filter(keep).map((s) => s.p));
    yield {
      judgement, wording, answered: scores.length,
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

/** The answers an item's label asks for: only a fault in the bench or the table itself can spoil what is read from them. */
function perfect(item: Item): { today: Answers; facts: Answers } {
  const { openers } = offered(item);
  const who = item.label === "nobody" ? NOBODY : openers.find((o) => item.label === "any" || item.label.includes(o.name))!.key;
  const quiet = Number(item.class === "hush"), person = Number(item.class === "waits_person"), agent = Number(item.class === "waits_agent");
  const facts: Record<string, unknown> = {
    quiet_zh: quiet, quiet_en: quiet, quiet_said: quiet, quiet_lifted: 0, person_zh: person, person_en: person,
    waits: { one_person: person, one_agent: agent, everybody: 0, no_question: 1 - person - agent },
  };
  for (const [i, o] of openers.entries()) facts[`agent_zh_${i}`] = facts[`agent_en_${i}`] = Number(Array.isArray(item.label) && item.label.includes(o.name));
  return {
    today: new Map([[GROUP_START_KEY, { type: "choice", probabilities: new Map([...openers.map((o) => o.key), NOBODY].map((key) => [key, Number(key === who)])) }]]),
    facts: new Map(Object.entries(facts).map(([key, v]) => [key, answerOf(v)])),
  };
}

function fromEnvironment(): Judge {
  const { JUDGE_URL, JUDGE_KEY, JUDGE_MODEL } = process.env;
  if (!JUDGE_URL || !JUDGE_KEY || !JUDGE_MODEL) return fail("JUDGE_URL, JUDGE_KEY and JUDGE_MODEL are needed");
  return createJudge({ model: JUDGE_MODEL, channels: [{ url: JUDGE_URL, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10_000, dailyLimit: 1000 });
}

const usage = "usage: --check [--require-all] | --tune | --heldout --at <step>; [--variant today|facts] [--ask <quiet>,<person>,<agent>] [--dump <file>] [--from <file>]";
/** The whole run; the exit code. */
export async function calibrate(args: string[], emit: (row: Row) => void, makeJudge = fromEnvironment): Promise<number> {
  const { values: v } = parseArgs({ args, options: {
    check: { type: "boolean" }, "require-all": { type: "boolean" }, tune: { type: "boolean" }, heldout: { type: "boolean" }, at: { type: "string" },
    variant: { type: "string", default: "today" }, ask: { type: "string" }, dump: { type: "string" }, from: { type: "string" }, file: { type: "string" },
  } });
  const at = Number(v.at), facts = v.variant === "facts";
  const chosen = everyWording.find((w) => nameOf(w) === v.ask);
  if ([v.check, v.tune, v.heldout].filter(Boolean).length !== 1 || !["today", "facts"].includes(v.variant)
    || (v.heldout && (!(at >= 0.05 && at <= 1) || (facts && chosen === undefined))) || (v.ask !== undefined && !(v.heldout && facts))) fail(usage);

  const file = v.file ?? here("group-start.jsonl");
  if (!existsSync(file)) {
    emit({ event: "group_start_check", samples: "pending", wording: todaysWording });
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
    const clean = (reads: Read[]) => {
      const t = table(reads, 0.5);
      return t.met && t.wrong === 0 && t.opened === t.open_of;
    };
    const right = items.map((item) => ({ item, ...perfect(item) }));
    // `today` alone reads the label itself. The table reads the classes AND the hours, which only the tuning half may be looked at with:
    // a held-out item whose hours are not its class's would show here, before the one run that half is kept for.
    const tuning = right.filter(({ item }) => !item.heldout).map(({ item, facts: answers }) => ({ item, answers }));
    if (!clean(right.map(({ item, today: answers }) => readToday({ item, answers })))) fail("the bench does not read its own labels");
    if (!v.file && !everyWording.every((w) => clean(tuning.map((a) => readFactsOf(a, w))))) fail("the table does not give the tuning half's labels");
    emit({ event: "group_start_check", items: items.length, heldout: items.filter((i) => i.heldout).length, wording: todaysWording });
    return 0;
  }

  const half = items.filter((i) => i.heldout === !!v.heldout);
  const known = v.from === undefined ? null : dumped(v.from);
  const judge = known ? null : makeJudge();
  // A path that cannot be written is found out now, not after the calls are paid for.
  if (v.dump !== undefined) writeFileSync(v.dump, "");
  const asked: Answered[] = [];
  let calls = 0;
  for (const item of half) {
    const { openers, lines } = offered(item);
    const request = facts
      ? { state: JSON.stringify(factsState(item.agents.map((a) => a.name), peopleOf(item), lines)), questions: factsQuestions(openers, chosen ? [chosen] : everyWording), format: "json" as const }
      : { ...groupStartRequest(openers, lines, item.quietHours), format: undefined };
    // While tuning, every question is asked wherever anything was said, needed or not: that is what its distribution is drawn from.
    const needed = !facts || (v.heldout ? factsNeeded(openers, lines.length > 0, item.quietHours) : lines.length > 0);
    if (needed && judge) calls++;
    const answers = !needed ? null : known ? known.get(item.id) ?? null : await judge!.ask(request.state, request.questions, undefined, request.format).catch(() => null);
    asked.push({ item, answers });
  }
  if (v.dump !== undefined) {
    writeFileSync(v.dump, asked.map(({ item, answers }) => `${JSON.stringify({ id: item.id, class: item.class, hours: item.quietHours, answers: bare(answers) })}\n`).join(""));
  }
  const model = known ? "from a dump" : process.env.JUDGE_MODEL ?? null;

  // By id and number alone, so that a miss can be looked up in the file and read there.
  const byId = (item: Item, read: Read["read"]) => emit({ id: item.id, class: item.class, p: read && round(read.p), named: Array.isArray(item.label) ? item.label.includes(read?.opener.name ?? "") : null });
  if (v.heldout) {
    const wording = chosen ? factsWording(chosen) : todaysWording;
    const reads = asked.map((a) => (chosen ? readFactsOf(a, chosen) : readToday(a)));
    for (const [i, { read }] of reads.entries()) byId(asked[i]!.item, read);
    const result = table(reads, at);
    emit({ event: "group_start_heldout", variant: v.variant, ...(chosen ? { ask: nameOf(chosen) } : {}), model, wording, calls, ...result });
    return result.met ? 0 : 1;
  }
  if (!facts) {
    const reads = asked.map(readToday);
    for (const [i, { read }] of reads.entries()) byId(asked[i]!.item, read);
    const rows = steps.map((step) => table(reads, step));
    for (const row of rows) emit(row);
    emit({ event: "group_start_tune", variant: "today", model, wording: todaysWording, calls, items: reads.length, chosen: rows.find((r) => r.met)?.step ?? null });
    return 0;
  }

  // Three numbers an item and wording: enough to choose with, and to see which judgement made a miss.
  const shown = (f: Facts | null) => f && { quiet: round(f.quiet), person: round(f.person), agent: round(Math.max(...f.agent)) };
  for (const { item, answers } of asked) {
    const { openers } = offered(item);
    const same = (key: "zh" | "en") => shown(readFacts(openers, answers, { quiet: key, person: key, agent: key }));
    emit({ id: item.id, class: item.class, hours: item.quietHours, zh: same("zh"), en: same("en"), third: shown(readFacts(openers, answers, { quiet: "two", person: "waits", agent: "waits" })) });
  }
  for (const row of spreads(asked)) emit({ event: "group_start_judgement", ...row });
  const ranked = sweep(asked);
  for (const s of ranked) {
    emit({ event: "group_start_wordings", ask: nameOf(s.w), passes: s.run.length ? [s.run[0], s.run.at(-1)] : null, at: s.at, opened: s.opened });
  }
  const best = ranked[0]!;
  for (const { now, later } of best.rows) emit({ ...now, two_days_later: { after_quiet: later.after_stop, waits_person: later.elsewhere, waits_person_of: later.elsewhere_of, opened: later.opened, open_of: later.open_of, wrong: later.wrong, met: later.met } });
  emit({
    event: "group_start_tune", variant: "facts", model, wording: factsWording(best.w), calls, items: asked.length, ask: nameOf(best.w), chosen: best.at,
    next: best.at === null ? null : `--heldout --variant facts --ask ${nameOf(best.w)} --at ${best.at}`,
  });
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
