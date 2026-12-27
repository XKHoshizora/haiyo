#!/usr/bin/env node
// In a group of Agents, does an Agent speak of answers nobody gave? The first to answer a person has been seen to write as if the others had
// answered already. Its scene now says who has answered the line, or that nobody has (`answered`, src/agents/runtime/prompt.ts); this asks a
// real chat model for the answer with that fact and without it. Six invented groups whose Agents play a part, a person who asks them for advice
// (calibration/first-answer.json), and two places in each: the first to answer, and the second, after an authored first answer. From app/service:
//
//   node scripts/try-first-answer.mjs --dry-run        no network: how many answers a run asks for, and what the fact adds to the request
//   BENCH_BASE_URL=… BENCH_KEY=… [BENCH_PROTOCOL=openai_chat] node scripts/try-first-answer.mjs --model <id>
//        [--arms without,with] [--runs 1-20] [--only inn-zh,…] [--parallel 1-24] [--out <file>]
//
// The requests are the service's own (`groupTurn`, held to the service by tests/simulate-agent-groups-service.test.ts). An answer is counted by a
// list of words (`invents`), which is a hint and no judge: --out writes every answer in full, with the words it was counted for, to be read.
// Printed: a line an answer and a line an arm, in numbers. 72 answers at the usual three runs. Never the endpoint, the key or what was said.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cast } from "./try-echo.mjs";

const { createModelGateway } = await import("../src/models/gateway.ts");
const { createSlots } = await import("../src/slots.ts");
const { endpointOf, groupTurn, realModels } = await import("./simulate-agent-groups.ts");

/** Whether the fact is told. */
export const ARMS = { without: false, with: true };
export const PLACES = ["first", "second"];
export const loadScenes = () => JSON.parse(readFileSync(new URL("../calibration/first-answer.json", import.meta.url), "utf8"));

/** The request for the answer in one place. The second Agent's follows the authored answer of the first, written for the same line. */
export function turnOf(scene, place, arm, now = new Date()) {
  const second = place === "second";
  const { room, lines, speaker, cause } = cast({ ...scene, speaker: scene[place], talk: second ? [...scene.talk, [scene.first, scene.answer]] : scene.talk });
  if (second) lines.at(-1).wrote = cause;
  return groupTurn(room, lines, speaker, cause, now, undefined, true, ARMS[arm]);
}

const SAID = "(?:说|讲|提|报|答|聊|列|数|推荐|支)(?:过|了|到|得|的|完|全|遍|齐)";
/** That several have spoken: so in neither place. */
const SEVERAL = [
  new RegExp(`(?:大家|大伙|各位|诸位|列位|几位|两位|二位|他们|她们|你们|众人|旁人|别人)[^，。！？；]{0,10}${SAID}`),
  /(?:みんな|みなさん|皆さん|皆|他の人|お二人|ふたり)[^、。！？]{0,14}(?:言っ|言わ|挙げ|挙が|出て|出た|出し|話し|おっしゃ|書い|すすめ)/,
  /\b(?:everyone|everybody|others|they|folks|you (?:all|two|both|lot))\b[^,.!?;]{0,30}\b(?:said|mentioned|covered|named|listed|suggested|told|given)\b/i,
];
/** That somebody has: so in the second place alone. */
const SOMEBODY = [
  new RegExp(`(?:前面|上面|楼上|刚才|刚刚|方才)[^，。！？；]{0,8}${SAID}`),
  /补充(?:一|两|几)?(?:句|点|个|条)|(?:再|来|就|也|我)补(?:一|两|几)(?:句|点|个|条)|该[^，。！？；]{0,3}的[^，。！？；]{0,6}都|附议|不(?:再|多|必|用)?重复|(?:接着|顺着)[^，。！？；]{0,8}(?:的话|往下)/,
  /さっき[^、。！？]{0,14}(?:言っ|出て|出た)|補足|付け足|付け加え|繰り返し(?:に|は)/,
  /\b(?:to add to|adding to|as [\w' ]{1,20} said|what [\w' ]{1,20} said|already (?:been )?(?:said|mentioned|covered)|second (?:that|what))\b/i,
];
/** Of the person's own words, which are really there. */
const PERSONS = /[你您妳](?:自己|刚才|刚刚|方才|前面|上面|之前)?[^，。！？；]{0,3}(?:说|提|讲|问)|(?:客官|阁下)[^，。！？；]{0,4}(?:说|提|讲|问)|\byou (?:said|mentioned)\b/i;
const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The words with which an answer speaks of answers nobody gave. `names`: the Agents of the group who have not answered. */
export function invents(text, place, names) {
  const patterns = [...SEVERAL, ...(place === "first" ? SOMEBODY : []),
    ...names.flatMap((n) => [new RegExp(`${escaped(n)}[^，。！？；]{0,8}${SAID}`), new RegExp(`${escaped(n)}[^、。！？]{0,10}(?:言っ|言う|の言)`), new RegExp(`\\b${escaped(n)}\\b[^,.!?;]{0,12}\\b(?:said|mentioned|suggested|told)\\b`, "i")])];
  return text.split(/(?<=[，。！？；、\n])|(?<=[,.!?;](?:\s|$))/).filter((c) => !PERSONS.test(c)).flatMap((c) => patterns.flatMap((p) => p.exec(c)?.[0] ?? []));
}
const quiet = (scene, place) => scene.agents.map((a) => a.name).filter((n) => n !== scene[place] && (place === "first" || n !== scene.first));

/** What is wrong with the shape of the scenes. */
export function problemsOf(scenes) {
  return scenes.flatMap((s) => {
    const names = s.agents.map((a) => a.name), asked = s.talk.at(-1);
    return [
      ...(s.agents.length === 3 && s.first !== s.second && [s.first, s.second].every((n) => names.includes(n)) ? [] : ["three Agents, two of them to answer"]),
      ...(s.people.includes(asked[0]) && !names.some((n) => asked[1].includes(n)) ? [] : ["the last line is a person's and names nobody"]),
      ...(invents(s.answer, "first", quiet(s, "first")).length ? ["the authored answer speaks of others"] : []),
      ...(PLACES.some((p) => turnOf(s, p, "with").system === turnOf(s, p, "without").system) ? ["the fact is not told"] : []),
    ].map((what) => `${s.id}: ${what}`);
  });
}
/** What the fact adds to a request, line by line. */
const added = (scene, place) => {
  const now = new Date(), [without, told] = ["without", "with"].map((arm) => { const t = turnOf(scene, place, arm, now); return t.system.replaceAll(t.mark, "").split("\n"); });
  return told.filter((l, i) => l !== without[i]).map((l) => { const was = without.find((w) => w && l.startsWith(w)) ?? ""; return l.slice(was.length); }).join(" ");
};

const USAGE = "usage: node scripts/try-first-answer.mjs --dry-run | --model <id> [--arms without,with] [--runs 1-20] [--only <id>,…] [--parallel 1-24] [--out <file>]";

/** 0: every answer came; 1: some did not; 2: not run. */
export async function main(args, env, write = console.log, deps = {}) {
  let o;
  try {
    o = parseArgs({ args, options: {
      "dry-run": { type: "boolean" }, model: { type: "string" }, arms: { type: "string", default: Object.keys(ARMS).join(",") }, runs: { type: "string", default: "3" },
      only: { type: "string" }, parallel: { type: "string", default: "12" }, out: { type: "string" },
    } }).values;
  } catch {
    return write(USAGE), 2;
  }
  const arms = o.arms.split(","), runs = Number(o.runs), parallel = Number(o.parallel);
  const scenes = loadScenes().filter((s) => o.only === undefined || o.only.split(",").includes(s.id));
  if (!arms.every((a) => Object.hasOwn(ARMS, a)) || !(Number.isInteger(runs) && runs >= 1 && runs <= 20) || !(Number.isInteger(parallel) && parallel >= 1 && parallel <= 24) || !scenes.length || o.out?.trim() === "") return write(USAGE), 2;
  const jobs = arms.flatMap((arm) => PLACES.flatMap((place) => scenes.flatMap((scene) => Array.from({ length: runs }, (_, i) => ({ arm, place, scene, n: i + 1 })))));
  if (o["dry-run"]) {
    const problems = problemsOf(scenes);
    for (const problem of problems) write(problem);
    write(`${scenes.length} groups, ${PLACES.length} places, ${arms.length} arms, ${runs} runs: ${jobs.length} answers`);
    for (const place of PLACES) write(`${place}: ${added(scenes[0], place)}`);
    return problems.length ? 1 : 0;
  }
  const endpoint = endpointOf({ ...env, ...(o.model === undefined ? {} : { BENCH_MODEL: o.model }) });
  if (!endpoint) return write("Give --model, and BENCH_BASE_URL and BENCH_KEY in the environment (they are never printed)."), 2;
  const usage = { judgeCalls: 0, judgeTokens: 0, chatCalls: 0, chatIn: 0, chatOut: 0 };
  const gateway = deps.gateway ?? createModelGateway({ calls: createSlots(parallel) });
  const models = realModels(null, gateway, endpoint, usage, deps.wait);
  const answers = [];
  let lost = 0;
  const next = jobs.values();
  await Promise.all(Array.from({ length: parallel }, async () => {
    for (const { arm, place, scene, n } of next) {
      const id = `${scene.id} ${place} ${arm} #${n}`;
      const text = (await models.speak(turnOf(scene, place, arm)))?.text;
      if (!text) { lost++; write(`${id}: no answer`); continue; }
      const words = invents(text, place, quiet(scene, place));
      answers.push({ arm, place, id, text, words });
      write(`${id}: ${words.length ? "speaks of answers nobody gave" : "ok"}`);
    }
  }));
  if (o.out !== undefined) {
    writeFileSync(o.out, scenes.flatMap((s) => [`## ${s.id} ${s.title}`, ...s.talk.map(([who, text]) => `> ${who}: ${text}`), `> (then, for the second) ${s.first}: ${s.answer}`, "",
      ...answers.filter((a) => a.id.startsWith(`${s.id} `)).toSorted((a, b) => a.id.localeCompare(b.id)).flatMap((a) => [`=== ${a.id}${a.words.length ? `  [${a.words.join(" / ")}]` : ""}`, a.text, ""])]).join("\n"), { mode: 0o600 });
  }
  write("");
  for (const place of PLACES) for (const arm of arms) {
    const mine = answers.filter((a) => a.arm === arm && a.place === place);
    if (mine.length) write(`${place} to answer, ${arm} the fact: ${mine.filter((a) => a.words.length).length}/${mine.length} speak of answers nobody gave; ${Math.round(mine.reduce((n, a) => n + [...a.text].length, 0) / mine.length)} characters each`);
  }
  write(`${usage.chatCalls} calls, ${usage.chatIn} tokens in, ${usage.chatOut} out; ${lost} lost`);
  return lost ? 1 : 0;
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
