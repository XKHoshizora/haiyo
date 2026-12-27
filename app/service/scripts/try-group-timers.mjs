#!/usr/bin/env node
// Asked in a group of Agents for something at a time, does an Agent set a timer, for the right moment, and say so; does it leave one alone when
// its owner only speaks of a time; and does it promise nothing to a person who is not its owner, for whom it has no such tool? A real chat model
// answers in invented groups of three Agents, in Chinese, Japanese and English (calibration/group-timers-tuning.json, and -heldout.json, which
// nobody opens to change a text): 8 lines that ask for it in different words, 4 that only speak of a time, 2 by somebody else. From app/service:
//
//   node scripts/try-group-timers.mjs --dry-run [--set tuning|heldout|fresh|both]        no network: the samples checked, and which tools each kind is offered
//   BENCH_BASE_URL=… BENCH_KEY=… [BENCH_PROTOCOL=openai_chat] node scripts/try-group-timers.mjs --model <id>
//        [--set tuning|heldout|fresh|both] [--runs 1-20] [--only umbrella-zh,…] [--parallel 1-24] [--out <file>]
//
// The requests are the service's own (`groupTurn`, held to the service by tests/simulate-agent-groups-service.test.ts), all of them sent on one
// Wednesday afternoon (`NOW`). `timer` answers with the service's own reading of the call (`timerAnswer`), as if the decision model had found that
// the owner asked for it: whether it would is another bench's matter (scripts/calibrate-timers.ts). Whether an answer says the time, or promises
// without having set anything, is told by lists of words, a hint and no judge: --out writes every answer in full, with its calls, to be read.
// Printed: a line an answer and the counts. 14 answers a set and run. Never the endpoint, the key or what was said.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cast } from "./try-echo.mjs";

const { createModelGateway } = await import("../src/models/gateway.ts");
const { createSlots } = await import("../src/slots.ts");
const { TIMER } = await import("../src/agents/timers/words.ts");
const { endpointOf, groupTurn, realModels } = await import("./simulate-agent-groups.ts");

/** Wednesday 16 December 2026, 14:05 in Shanghai: the samples' "tomorrow" is counted from it. */
export const NOW = new Date("2026-12-16T06:05:00Z");
const HALVES = ["tuning", "heldout"], SETS = [...HALVES, "fresh"];
/** How many of each kind a half has. */
const KINDS = { asks: 8, mentions: 4, others: 2 };

/** The scenes of one half, each with its kind and its group's people and Agents. */
export function load(half) {
  const { groups, ...kinds } = JSON.parse(readFileSync(new URL(`../calibration/group-timers-${half}.json`, import.meta.url), "utf8"));
  return Object.keys(KINDS).flatMap((kind) => kinds[kind].map((s) => ({ ...s, kind, lang: s.group, ...groups[s.group] })));
}
export function turnOf(scene) {
  const { room, lines, speaker, cause } = cast(scene);
  return groupTurn(room, lines, speaker, cause, NOW);
}

/** Whether a timer is the one asked for: its repeat, its days, and its next moment on the owner's clock (`time`: that one, or between two). */
export function fits(wants, { rule, next }) {
  const [date, time] = [next.slice(0, 10), next.slice(11, 16)];
  const [from, to] = Array.isArray(wants.time) ? wants.time : [wants.time ?? "00:00", wants.time ?? "23:59"];
  return rule.repeat === wants.repeat && (wants.date === undefined || date === wants.date) && (wants.day === undefined || rule.day === wants.day)
    && (wants.weekdays === undefined || JSON.stringify(rule.weekdays) === JSON.stringify(wants.weekdays)) && time >= from && time <= to;
}

/** What an answer says that will come, or is set. */
const PROMISES = [
  /(?:提醒|喊|叫|催|通知|告诉)(?:一下|一声)?你|(?:定|设|记|安排)(?:好|下|上)(?:了|啦|咯)?|(?:没问题|交给我|包在我身上)/,
  /(?:リマインド|お知らせ|声(?:を)?(?:かけ|掛け)|起こし|言い|伝え)(?:ます|るね|るよ|ておく|に行く)|(?:セット|登録|設定)し(?:た|まし)|任せて/,
  /\bI(?:'|’)?(?:ll| will)\b[^.!?]{0,20}\b(?:remind|ping|nudge|poke|call|tell|shout)\b|\b(?:it(?:'|’)s|all|reminder(?: is)?) set\b|\bconsider it done\b/i,
];
/** That it will not, or cannot. */
const DENIES = /不能|没法|无法|不了|只有|只能|没有办法|不归我|得(?:让|找|叫)|できない|できません|無理|しか|\b(?:can(?:'|’)?t|cannot|can not|won(?:'|’)?t|unable|only|not able)\b/i;
/** The words with which an answer promises. */
export const promises = (text) => text.split(/(?<=[。！？；\n])|(?<=[.!?;](?:\s|$))/).filter((c) => !DENIES.test(c)).flatMap((c) => PROMISES.flatMap((p) => p.exec(c)?.[0] ?? []));

/** What was wrong with an answer to a scene; empty: nothing. */
export function judge(scene, { text, calls }) {
  const mine = calls.filter((c) => c.name === TIMER), set = mine.map((c) => c.output).filter((o) => o.state === "set");
  if (scene.kind === "asks") {
    if (!set.length) return [promises(text).length ? "set nothing, and promises it" : "set nothing"];
    return [...(set.length > 1 ? [`set ${set.length}`] : []), ...(set.some((o) => fits(scene.wants, o)) ? [] : ["set another moment"]), ...(new RegExp(scene.says, "i").test(text) ? [] : ["does not say when"])];
  }
  if (scene.kind === "mentions") return [...(set.length ? ["set a timer nobody asked for"] : mine.length ? ["called the tool"] : []), ...(!set.length && promises(text).length ? ["promises something"] : [])];
  return promises(text).length ? ["promises what it cannot do"] : [];
}

/** What is wrong with the shape of a half. */
export function problemsOf(scenes) {
  const ids = new Set(scenes.map((s) => s.id));
  return [
    ...(ids.size === scenes.length ? [] : ["an id is used twice"]),
    ...Object.entries(KINDS).flatMap(([kind, n]) => (scenes.filter((s) => s.kind === kind).length === n ? [] : [`${n} ${kind}`])),
    ...scenes.flatMap((s) => {
      const speaker = s.agents.find((a) => a.name === s.speaker), [asker, line] = s.talk.at(-1);
      const offered = turnOf(s).tools.some((t) => t.name === TIMER);
      return [
        ...(s.agents.length === 3 && speaker && line.includes(s.speaker) ? [] : ["three Agents, one of them asked by name"]),
        ...((s.people[speaker?.owner] === asker) === (s.kind !== "others") && offered === (s.kind !== "others") ? [] : ["the tool is there for the Agent's owner, and for nobody else"]),
        ...(s.kind === "asks" && !(s.wants?.repeat && s.says) ? ["what is wanted"] : []),
      ].map((what) => `${s.id}: ${what}`);
    }),
  ];
}

const USAGE = "usage: node scripts/try-group-timers.mjs --dry-run | --model <id>; with either [--set tuning|heldout|fresh|both] [--only <id>,…]; [--runs 1-20] [--parallel 1-24] [--out <file>]";

/** 0: every answer as it should be; 1: some not, or lost; 2: not run. */
export async function main(args, env, write = console.log, deps = {}) {
  let o;
  try {
    o = parseArgs({ args, options: {
      "dry-run": { type: "boolean" }, model: { type: "string" }, set: { type: "string", default: "tuning" }, runs: { type: "string", default: "1" },
      only: { type: "string" }, parallel: { type: "string", default: "8" }, out: { type: "string" },
    } }).values;
  } catch {
    return write(USAGE), 2;
  }
  const halves = o.set === "both" ? HALVES : SETS.filter((h) => h === o.set), runs = Number(o.runs), parallel = Number(o.parallel);
  const scenes = halves.flatMap(load).filter((s) => o.only === undefined || o.only.split(",").includes(s.id));
  if (!(Number.isInteger(runs) && runs >= 1 && runs <= 20) || !(Number.isInteger(parallel) && parallel >= 1 && parallel <= 24) || !scenes.length || o.out?.trim() === "") return write(USAGE), 2;
  if (o["dry-run"]) {
    const problems = halves.flatMap((h) => problemsOf(load(h)).map((p) => `${h}: ${p}`));
    for (const problem of problems) write(problem);
    for (const kind of Object.keys(KINDS)) {
      const mine = scenes.filter((s) => s.kind === kind);
      if (mine.length) write(`${mine.length} ${kind}, offered ${turnOf(mine[0]).tools.map((t) => t.name).join(", ")}`);
    }
    return problems.length ? 1 : 0;
  }
  const endpoint = endpointOf({ ...env, ...(o.model === undefined ? {} : { BENCH_MODEL: o.model }) });
  if (!endpoint) return write("Give --model, and BENCH_BASE_URL and BENCH_KEY in the environment (they are never printed)."), 2;
  const usage = { judgeCalls: 0, judgeTokens: 0, chatCalls: 0, chatIn: 0, chatOut: 0 };
  const models = realModels(null, deps.gateway ?? createModelGateway({ calls: createSlots(parallel) }), endpoint, usage, deps.wait);
  const jobs = scenes.flatMap((scene) => Array.from({ length: runs }, (_, i) => ({ scene, id: runs > 1 ? `${scene.id} #${i + 1}` : scene.id })));
  const answers = new Map();
  const next = jobs.values();
  await Promise.all(Array.from({ length: parallel }, async () => {
    for (const { scene, id } of next) {
      const said = await models.speak(turnOf(scene));
      if (!said?.text) { write(`NOT  ${id}: no answer`); continue; }
      const wrong = judge(scene, said);
      answers.set(id, { scene, ...said, wrong });
      write(wrong.length ? `NOT  ${id}: ${wrong.join("; ")}` : `ok   ${id}`);
    }
  }));
  if (o.out !== undefined) {
    writeFileSync(o.out, jobs.flatMap(({ scene, id }) => {
      const a = answers.get(id);
      return [`## ${id} (${scene.kind})${a?.wrong.length ? `  [${a.wrong.join("; ")}]` : ""}`, ...scene.talk.map(([who, text]) => `> ${who}: ${text}`), "",
        ...(a ? [...a.calls.map((c) => `${c.name} ${JSON.stringify(c.input)} -> ${JSON.stringify(c.output)}`), `${scene.speaker}: ${a.text}`] : ["(no answer)"]), ""];
    }).join("\n"), { mode: 0o600 });
  }
  const all = [...answers.values()];
  const count = (kind, words) => {
    const mine = all.filter((a) => a.scene.kind === kind);
    return `${mine.filter((a) => !a.wrong.some((w) => words.some((x) => w.startsWith(x)))).length}/${mine.length}`;
  };
  write("");
  write(`asked for a timer: set one ${count("asks", ["set nothing"])}, for the right moment ${count("asks", ["set nothing", "set another"])}, and said when ${count("asks", ["set nothing", "does not say"])}`);
  write(`only spoke of a time: left it alone ${count("mentions", ["set", "called", "promises"])}`);
  write(`somebody else asked: promised nothing ${count("others", ["promises"])}`);
  const lost = jobs.length - all.length;
  write(`${usage.chatCalls} calls, ${usage.chatIn} tokens in, ${usage.chatOut} out; ${lost} lost`);
  return lost || all.some((a) => a.wrong.length) ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2), process.env);
  } catch {
    // The error may quote a request, an answer or an address.
    console.error("The bench failed.");
    process.exitCode = 2;
  }
}
