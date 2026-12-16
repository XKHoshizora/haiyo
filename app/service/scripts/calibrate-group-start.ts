// Calibration of a quiet group's one question (src/agents/friends/group-start.ts): does one of its Agents bring something up now, and who.
// The wordings, the request, the choice of candidates and the reading are the service's own, imported, so there is no copy to drift. No
// database and no owner data: the samples are written by hand (calibration/group-start-classes.json says which are needed, by whom, and
// in what shape). Prints only counts, ids and numbers: never a state, an answer or an error's body. From app/service:
//
//   npx tsx scripts/calibrate-group-start.ts --check [--require-all]
//        no network. Shape, sizes, classes and labels of calibration/group-start.jsonl; no name and no sentence on both halves; then
//        every item is read with the answer its label asks for, which must give a clean table. A file not written yet is pending: a
//        pass, unless --require-all.
//   JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=… npx tsx scripts/calibrate-group-start.ts --tune
//        one call an item of the tuning half. For each step of 0.05: openings after a goodbye or a stop, openings elsewhere that should
//        not be, openings missed, the wrong Agent. `chosen`: the LOWEST step that meets the bounds, null when none does.
//   … npx tsx scripts/calibrate-group-start.ts --heldout --at <the step the tuning half chose>
//        the other half, ONCE, at that step. Exit code 1 when a bound is missed. A half used for tuning is replaced before it is
//        held out again.
//   [--file <path>]   another sample file (tests)
//
// The bounds, fixed before anything was measured (docs/acceptance/agent-friends/group-start.md): no opening after a goodbye or a stop; at
// most 2% of the other items nobody should open in; at least half of the items somebody may open in are opened; no call unanswered.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { candidates, GROUP_OPTIONS } from "../src/agents/friends/group-decision.ts";
import { GROUP_CARDS_HEADING, GROUP_NOTHING_SAID, GROUP_START, GROUP_START_KEY, GROUP_START_NOBODY, GROUP_TRANSCRIPT_HEADING, groupStartRequest, readOpener } from "../src/agents/friends/group-start.ts";
import { NOBODY } from "../src/agents/friends/continue.ts";
import { startOption } from "../src/agents/friends/start.ts";
import { createJudge, type Answer } from "../src/judge/client.ts";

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

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const here = (path: string) => new URL(`../calibration/${path}`, import.meta.url);
const bench: Classes = JSON.parse(readFileSync(here("group-start-classes.json"), "utf8"));
const file = value("--file") ?? here("group-start.jsonl");
const mode = flag("--check") ? "check" : flag("--tune") ? "tune" : flag("--heldout") ? "heldout" : null;
const at = Number(value("--at"));
const fail = (problem: string): never => {
  console.error(problem);
  process.exit(1);
};
if (mode === null || (mode === "heldout" && !(at >= 0.05 && at <= 1))) fail("usage: --check [--require-all] | --tune | --heldout --at <step>");

/** A threshold is measured for exactly these words. Put this beside the result. */
const wording = createHash("sha256")
  .update(JSON.stringify([GROUP_START, GROUP_START_NOBODY, startOption("{name}"), GROUP_CARDS_HEADING, GROUP_TRANSCRIPT_HEADING, GROUP_NOTHING_SAID]))
  .digest("hex").slice(0, 16);
if (!existsSync(file)) {
  console.log(JSON.stringify({ event: "group_start_check", samples: "pending", wording }));
  process.exit(mode !== "check" || flag("--require-all") ? 1 : 0);
}
const items = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((line, i): Item => {
  try {
    return JSON.parse(line);
  } catch {
    return fail(`line ${i + 1} is not JSON`);
  }
});

/** The candidates exactly as the service offers them: never the last speaker, whoever the last line names, then the longest silent, six. */
function offered(item: Item) {
  const isAgent = new Set(item.agents.map((a) => a.name));
  const roster = item.agents.map((a, i) => ({
    id: a.name, name: a.name, handle: `${i}`, unavailable: false, proactive: true,
    last: item.tail.findLastIndex(([who]) => who === a.name) < 0 ? i - item.agents.length : item.tail.findLastIndex(([who]) => who === a.name),
    card: [a.intro, a.field].filter(Boolean).join("；"),
  }));
  const openers = candidates(roster, item.tail.at(-1)?.[0] ?? "", item.tail.at(-1)?.[1] ?? "", []).slice(0, GROUP_OPTIONS).map((m, i) => ({ key: `a${i + 1}`, name: m.label, card: m.card }));
  return { openers, lines: item.tail.map(([name, text]) => ({ name, agent: isAgent.has(name), text })) };
}

function check() {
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

type Read = { item: Item; stop: boolean; read: { opener: { name: string }; p: number } | null };
/** Everything the bounds read, at one step. */
function table(reads: readonly Read[], step: number) {
  const n = { after_stop: 0, elsewhere: 0, elsewhere_of: 0, opened: 0, open_of: 0, wrong: 0, unanswered: 0 };
  for (const { item, stop, read } of reads) {
    if (read === null) n.unanswered++;
    const opens = read !== null && read.p >= step ? read.opener.name : null;
    if (item.label === "nobody") {
      if (!stop) n.elsewhere_of++;
      if (opens !== null) n[stop ? "after_stop" : "elsewhere"]++;
    } else {
      n.open_of++;
      if (opens !== null) n.opened++;
      if (opens !== null && Array.isArray(item.label) && !item.label.includes(opens)) n.wrong++;
    }
  }
  const met = n.after_stop === 0 && n.elsewhere <= Math.max(1, Math.floor(n.elsewhere_of * 0.02)) && n.opened * 2 >= n.open_of && n.unanswered === 0;
  return { step, ...n, met };
}
const steps = Array.from({ length: 20 }, (_, i) => (i + 1) / 20);
const stopOf = (item: Item) => bench.classes.find((c) => c.key === item.class)?.stop === true;
const answered = (item: Item, answer: Answer | undefined): Read => ({ item, stop: stopOf(item), read: readOpener(offered(item).openers, answer) });

const problems = check();
if (problems.length) fail([`${problems.length} problem(s) in the samples`, ...problems.slice(0, 40)].join("\n"));
if (mode === "check") {
  // The answer each label asks for, through the same reading and the same table: only a fault in the bench itself can spoil it.
  const reads = items.map((item) => {
    const { openers } = offered(item);
    const who = item.label === "nobody" ? NOBODY : openers.find((o) => item.label === "any" || item.label.includes(o.name))!.key;
    return answered(item, { type: "choice", probabilities: new Map([...openers.map((o) => o.key), NOBODY].map((key) => [key, Number(key === who)])) } as Answer);
  });
  const perfect = table(reads, 0.5);
  if (!perfect.met || perfect.wrong || perfect.opened !== perfect.open_of) fail("the bench does not read its own labels");
  console.log(JSON.stringify({ event: "group_start_check", items: items.length, heldout: items.filter((i) => i.heldout).length, wording }));
  process.exit(0);
}

const { JUDGE_URL, JUDGE_KEY, JUDGE_MODEL } = process.env;
if (!JUDGE_URL || !JUDGE_KEY || !JUDGE_MODEL) fail("JUDGE_URL, JUDGE_KEY and JUDGE_MODEL are needed");
const judge = createJudge({ model: JUDGE_MODEL!, channels: [{ url: JUDGE_URL!, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10_000, dailyLimit: 1000 });
const reads: Read[] = [];
for (const item of items.filter((i) => i.heldout === (mode === "heldout"))) {
  const { openers, lines } = offered(item);
  const { state, questions } = groupStartRequest(openers, lines, item.quietHours);
  const answers = await judge.ask(state, questions).catch(() => null);
  const read = answered(item, answers?.get(GROUP_START_KEY));
  reads.push(read);
  // By id and number alone, so that a miss can be looked up in the file and read there.
  console.log(JSON.stringify({ id: item.id, class: item.class, p: read.read === null ? null : Number(read.read.p.toFixed(3)), named: Array.isArray(item.label) ? item.label.includes(read.read?.opener.name ?? "") : null }));
}
if (mode === "heldout") {
  const result = table(reads, at);
  console.log(JSON.stringify({ event: "group_start_heldout", model: JUDGE_MODEL, wording, ...result }));
  process.exit(result.met ? 0 : 1);
}
const rows = steps.map((step) => table(reads, step));
for (const row of rows) console.log(JSON.stringify(row));
console.log(JSON.stringify({ event: "group_start_tune", model: JUDGE_MODEL, wording, items: reads.length, chosen: rows.find((r) => r.met)?.step ?? null }));
