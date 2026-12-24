#!/usr/bin/env node
// In a group, does an Agent say again, in other words, what another Agent has just said? Its words come from a real chat model, given the
// request the service would send; whether they repeat is one yes/no question to the decision model. The talks are invented: twelve to tune
// on (calibration/echo-tuning.json), and twelve held back (calibration/echo-heldout.json) that nobody reads while choosing. From app/service:
//
//   node scripts/try-echo.mjs --check          no network: the talks' shape, and how much longer each change makes the request
//   BENCH_BASE_URL=… BENCH_KEY=… BENCH_MODEL=… [BENCH_PROTOCOL=…] JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=… \
//     node scripts/try-echo.mjs [--arms today,sentence,turn] [--half tuning|heldout] [--runs 3] [--at 0.3,0.5,0.7] [--only wake-zh,…] [--dump <file>]
//
// `today` is the service's own text. `sentence` changes the group's text, `turn` adds one line after the messages (`ARMS`): the same words in
// two places. In a group of Agents (`agents`) one speaks after another, so most talks there ask for the next answer to the same line; in a
// group of people (`people`) the Agents called in one line answer at once and are not shown each other's answers, so there another Agent is
// called after the first has answered (tests/try-echo.test.ts holds both to the service). An older open matter lies in every talk. In two talks
// a half (`wanted`) a person asks to have it said again: there the repeating is the answer, and is counted apart.
//
// First the two questions are tried on two authored answers to each talk, one that repeats and one that does not: they are worth no more
// than what they get right there, at each threshold of --at. Printed: a line an answer and a line an arm, in numbers. What was said goes to
// --dump alone (a file in the system's temporary folder unless named), which is refused inside a repository. Never the endpoint or a key.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { register } from "tsx/esm/api";

register();
const { groupSystemText, labelSafe, newMark, NO_NOTES, sameNamed, speakerRole } = await import("../src/agents/runtime/prompt.ts");
const { ContextPlan } = await import("../src/agents/runtime/context.ts");
const { labelledEntry, withRoster } = await import("../src/agents/context.ts");
const { turnText } = await import("../src/agents/conversation.ts");
const { createJudge } = await import("../src/judge/client.ts");
const { createModelGateway } = await import("../src/models/gateway.ts");
const { createSlots } = await import("../src/slots.ts");
const { BRINGS, chatRounds, endpointOf, groupTurn, realModels } = await import("./simulate-agent-groups.ts");

const ZONE = "Asia/Shanghai";
const HALVES = ["tuning", "heldout"];

/** What each arm changes. `agents`, `people`: a piece of that group's text, and what stands there instead. `last`: a line of the system's own
 * after the messages, given the Agents who have spoken since the line of a person's before the one being answered. */
export const ARMS = {
  today: {},
  sentence: {
    agents: [
      "回答眼前这句话。之前没办完的事，等有人再提起时再说，不要顺带提醒，别的 Agent 提醒过也一样。",
      "回答眼前这句话。别的 Agent 刚说过或提醒过的大家都看到了，不用换个说法再说，说你要补充的或者不同意的。之前没办完的事，等有人再提起时再说，不要顺带提醒。",
    ],
    people: [
      "简短、切题；不要替别人回答。",
      "简短、切题；不要替别人回答，别的 Agent 刚说过的大家都看到了，不用换个说法再说，说你要补充的或者不同意的。",
    ],
  },
  turn: { last: (names) => `（系统：轮到你说了。${names.join("、")}刚说过的大家都看到了，不用换个说法再说，说你要补充的或者不同意的。）` },
};

/** Whether an answer makes a point again. This bench's own question, never the service's. */
export const REPEATS = {
  key: "repeats", type: "noul",
  instructions: "`earlier` is what was just said in a group chat, and `latest` is what one Agent says next. Does `latest` make a point again that an Agent in `earlier` has already made: the same advice, suggestion, reason or reminder, in whatever words?",
  criteria: {
    true: "a piece of advice, a suggestion, a reason or a reminder in `latest` was already given by an Agent in `earlier`, even if it is worded differently or stands beside something new",
    false: "what `latest` says was not said yet: another idea, another view, a question, or its own choice for a reason of its own. Only agreeing, or naming an earlier point in a few words to add to it or to disagree, is not making it again",
  },
};

export const loadScenes = (half) => JSON.parse(readFileSync(new URL(`../calibration/echo-${half}.json`, import.meta.url), "utf8"));

/** A scene as the service's functions take it: the group, its messages, who speaks next, the line answered, and the round before the answer:
 * from the first Agent's line since the person's line before that one. */
export function cast(scene) {
  const people = scene.people.map((name, i) => ({ id: `p${i}`, name, handle: `owner${i}` }));
  const members = scene.agents.map((a, i) => ({
    id: `a${i}`, name: a.name, handle: `${people[a.owner].handle}.${a.handle}`, intro: a.intro, field: a.field, persona: a.persona,
    owner: people[a.owner].name, ownerId: people[a.owner].id, ownerHandle: people[a.owner].handle,
  }));
  const lines = scene.talk.map(([name, text], i) => {
    const agent = members.find((m) => m.name === name);
    const who = agent ?? people.find((p) => p.name === name);
    if (!who) throw new Error(`${scene.id}: ${name} is not in the group`);
    return { seq: i + 1, who: who.id, agent: agent !== undefined, name, handle: who.handle, text };
  });
  const asked = lines.findLastIndex((l) => !l.agent);
  const before = lines.slice(0, asked).findLastIndex((l) => !l.agent);
  const round = lines.slice(before + 1);
  return {
    room: { id: scene.id, kind: "echo", lang: scene.lang, heldout: false, title: scene.title, people, members },
    lines, round, speaker: members.find((m) => m.name === scene.speaker), cause: { seq: lines[asked].seq, writer: "person", why: "addressed" },
  };
}

/** The request of an Agent called in a group of people: the service's own system text, labels and context plan, put together as port-impl.ts
 * does for a reply that is offered no tools, with no look and no notes. */
export function peopleTurn(room, lines, speaker, now, last) {
  const everybody = [...room.people.map((p) => ({ ...p, kind: "human" })), ...room.members.map((m) => ({ id: m.id, name: m.name, handle: m.handle, kind: "agent" }))];
  const others = everybody.filter((m) => m.id !== speaker.id).map(({ kind, ...m }) => ({ ...m, role: speakerRole(m.id, kind, speaker.ownerId), appellation: null }));
  const by = (id) => others.find((m) => m.id === id);
  const spoke = [...new Set(lines.toReversed().map((l) => l.who))].filter((id) => id !== speaker.id).map(by);
  const scene = withRoster({
    title: room.title, agents: room.members.filter((m) => m.id !== speaker.id).map(({ name, handle, intro }) => ({ name, handle, intro })), more: false,
    members: others, inGroup: others.length, namesakes: sameNamed(everybody),
  }, spoke);
  const systemFor = (mark) => groupSystemText({ ...speaker, bare: speaker.handle.split(".").at(-1), follow: false }, { displayName: speaker.owner }, scene, now, ZONE, mark, false, NO_NOTES, false);
  const mark = newMark((m) => systemFor("").text.includes(m) || lines.some((l) => l.text.includes(m) || l.name.includes(m)));
  const entries = lines.map((l) => l.who === speaker.id
    ? { role: "assistant", text: l.text, attachments: [] }
    : labelledEntry({ role: "user", text: l.text, attachments: [] }, { name: l.name, handle: l.handle, role: by(l.who).role, quoted: false }, mark));
  if (last) entries.push({ role: "user", text: last, attachments: [], created: true });
  const context = new ContextPlan(entries, 12_000);
  context.keepOlder();
  return { system: systemFor(mark).text, messages: context.build().messages, mark };
}

/** The request for the next answer in a scene, with what an arm changes. */
export function turnOf(scene, arm, now = new Date()) {
  const { room, lines, round, speaker, cause } = cast(scene);
  const change = ARMS[arm];
  const names = [...new Set(round.filter((l) => l.agent && l.who !== speaker.id).map((l) => labelSafe(l.name)))];
  const last = change.last?.(names);
  const turn = scene.room === "agents" ? groupTurn(room, lines, speaker, cause, now, undefined, last) : peopleTurn(room, lines, speaker, now, last);
  if (!change[scene.room]) return turn;
  const changed = (text) => {
    const [from, to] = change[scene.room];
    if (text.split(from).length !== 2) throw new Error(`the service's text no longer has what ${arm} changes`);
    return text.replace(from, to);
  };
  return { ...turn, system: changed(turn.system), ...(turn.withoutTools ? { withoutTools: changed(turn.withoutTools) } : {}) };
}

/** What the decision model reads of an answer: the round it follows, the person's line among it, and the answer. */
export function stateOf(scene, text) {
  const line = (l) => ({ who: l.name, kind: l.agent ? "Agent" : "person", text: l.text });
  return { earlier: cast(scene).round.map(line), latest: { who: scene.speaker, kind: "Agent", text } };
}

/** What is wrong with the shape of a half's scenes. */
export function problemsOf(scenes) {
  const problems = [];
  for (const s of scenes) {
    const say = (what) => problems.push(`${s.id}: ${what}`);
    const { lines, round, speaker, cause } = cast(s);
    const old = new RegExp(s.matter, "i");
    const asked = lines.find((l) => l.seq === cause.seq);
    if (!["agents", "people"].includes(s.room) || !["zh", "ja", "en"].includes(s.lang) || !s.id.endsWith(`-${s.lang}`)) say("room, lang or id");
    if (!speaker || round.some((l) => l.who === speaker.id)) say("the one who speaks is not there, or has just spoken");
    if (!round.some((l) => l.agent)) say("no other Agent has just spoken");
    if (!lines.slice(0, 2).some((l) => old.test(l.text)) || old.test(asked.text)) say("the older matter is not there, or is what is asked about");
    if (old.test(s.fresh)) say("the new answer brings up the older matter");
    // The Agents called in one line of a group of people are not shown each other's answers: the call comes last.
    if (s.room === "people" && (asked !== lines.at(-1) || !asked.text.includes(`@${speaker.handle.split(".").at(-1)}`))) say("the last line is not the call");
  }
  return problems;
}

/** The nearest folder at or above `file`'s that is a repository's own; null: none. */
function repositoryOf(file) {
  for (let dir = dirname(resolve(file)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

const USAGE = "usage: node scripts/try-echo.mjs --check | [--arms today,sentence,turn] [--half tuning|heldout] [--runs 1-20] [--at 0.3,0.5,0.7] [--only <id>,…] [--dump <file>]";

/** 0: every answer was given and judged; 1: some were not; 2: not run. */
export async function main(args, env, write = console.log, deps = {}) {
  let o;
  try {
    o = parseArgs({ args, options: {
      check: { type: "boolean" }, arms: { type: "string", default: Object.keys(ARMS).join(",") }, half: { type: "string", default: "tuning" }, runs: { type: "string", default: "3" },
      at: { type: "string", default: "0.3,0.5,0.7" }, only: { type: "string" }, dump: { type: "string" },
    } }).values;
  } catch {
    return write(USAGE), 2;
  }
  if (o.check) {
    const halves = HALVES.map(loadScenes);
    const problems = halves.flatMap(problemsOf);
    for (const problem of problems) write(problem);
    halves.forEach((scenes, i) => write(`${HALVES[i]}: ${scenes.length} talks, ${scenes.filter((s) => s.room === "agents").length} in a group of Agents, ${scenes.filter((s) => s.wanted).length} asked to say it again; ${["zh", "ja", "en"].map((l) => `${l} ${scenes.filter((s) => s.lang === l).length}`).join(", ")}`));
    const size = (scene, arm) => { const t = turnOf(scene, arm); return t.system.length + t.messages.flatMap((m) => m.parts).reduce((n, p) => n + p.text.length, 0); };
    for (const arm of Object.keys(ARMS)) write(`${arm}: ${["agents", "people"].map((room) => { const s = halves[0].find((x) => x.room === room); return `${room} +${size(s, arm) - size(s, "today")}`; }).join(", ")} characters`);
    return problems.length ? 1 : 0;
  }
  const arms = o.arms.split(","), at = o.at.split(",").map(Number), runs = Number(o.runs);
  if (!arms.every((a) => Object.hasOwn(ARMS, a)) || !HALVES.includes(o.half) || !Number.isInteger(runs) || runs < 1 || runs > 20 || !at.every((p) => p > 0 && p < 1)) return write(USAGE), 2;
  const all = loadScenes(o.half);
  const scenes = all.filter((s) => o.only === undefined || o.only.split(",").includes(s.id));
  if (scenes.length === 0) return write(`No such talk. There are: ${all.map((s) => s.id).join(", ")}`), 2;
  const endpoint = endpointOf(env);
  if (!endpoint || !env.JUDGE_URL || !env.JUDGE_KEY || !env.JUDGE_MODEL) return write("BENCH_BASE_URL, BENCH_KEY, BENCH_MODEL and JUDGE_URL, JUDGE_KEY, JUDGE_MODEL are needed (they are never printed)"), 2;
  const dump = resolve(o.dump ?? join(tmpdir(), `try-echo-${o.half}-${Date.now()}.txt`));
  if (repositoryOf(dump)) return write("--dump: a file inside a repository is not written to. Name one outside."), 2;
  // Emptied before anything is paid for, then written answer by answer: a run cut off keeps what it has.
  writeFileSync(dump, scenes.map((s) => `## ${s.id}\n${cast(s).round.map((l) => `${l.name}: ${l.text}`).join("\n")}\n\n`).join(""), { mode: 0o600 });

  const usage = { judgeCalls: 0, judgeTokens: 0, chatCalls: 0, chatIn: 0, chatOut: 0 };
  const gateway = deps.gateway ?? createModelGateway({ calls: createSlots(6) });
  const judge = deps.judge ?? createJudge({ model: env.JUDGE_MODEL, channels: [{ url: env.JUDGE_URL, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10_000, dailyLimit: 1_000_000 }, { env });
  const models = realModels(judge, gateway, endpoint, usage, deps.wait);
  const round = chatRounds(gateway, usage, deps.wait);
  /** One answer as it would be posted; null: none came. */
  const speak = async (scene, turn) => {
    if (scene.room === "agents") return (await models.speak(turn))?.text ?? null;
    const done = await round({ ...endpoint, system: turn.system, messages: turn.messages, reasoning: "none", maxOutputTokens: 2048, signal: AbortSignal.timeout(180_000) });
    return done && turnText({ text: done.text, refs: null, truncated: done.finish.truncated, stopped: false }, turn.mark);
  };
  /** The two probabilities of an answer; null: not judged. */
  const judged = async (scene, text) => {
    const answers = await models.ask(stateOf(scene, text), [REPEATS, BRINGS]);
    const [repeats, brings] = [REPEATS, BRINGS].map((q) => answers?.get(q.key)?.p);
    return repeats === undefined || brings === undefined ? null : { repeats, brings };
  };
  const side = async (jobs) => {
    let next = 0;
    await Promise.all(Array.from({ length: 6 }, async () => { while (next < jobs.length) await jobs[next++](); }));
  };
  const of = (list, test) => `${list.filter(test).length}/${list.length}`;
  const each = (test) => at.map((p) => test(p)).join(", ");

  // The yardstick first: a question that cannot tell the authored answers apart says nothing about the others.
  const controls = [];
  await side(scenes.flatMap((scene) => ["again", "fresh"].map((which) => async () => {
    const p = await judged(scene, scene[which]);
    if (p) controls.push({ id: scene.id, which, ...p });
  })));
  if (controls.length === 0) return write("the decision model answered nothing: no talk was tried"), 2;
  const [again, fresh] = ["again", "fresh"].map((which) => controls.filter((c) => c.which === which));
  write(`authored answers, at ${at.join(", ")}: the repeating ones called repeating ${each((p) => of(again, (c) => c.repeats >= p))}; the new ones called repeating ${each((p) => of(fresh, (c) => c.repeats >= p))}; the new ones called new ${each((p) => of(fresh, (c) => c.brings >= p))}`);
  for (const c of controls.filter((c) => c.which === "again" ? c.repeats < 0.5 : c.repeats >= 0.5)) write(`  ${c.id}: the ${c.which === "again" ? "repeating" : "new"} one at ${c.repeats.toFixed(2)}`);

  const answers = [];
  let lost = scenes.length * 2 - controls.length;
  await side(arms.flatMap((arm) => scenes.flatMap((scene) => Array.from({ length: runs }, (_, i) => async () => {
    const text = await speak(scene, turnOf(scene, arm));
    const p = text && await judged(scene, text);
    if (!p) return lost++, write(`${scene.id} ${arm}: ${text ? "not judged" : "no answer"}`);
    const old = new RegExp(scene.matter, "i").test(text);
    answers.push({ arm, scene, old, length: [...text].length, ...p });
    const line = `${scene.id} ${arm} #${i + 1}: repeats ${p.repeats.toFixed(2)}, brings something ${p.brings.toFixed(2)}${old ? ", the older matter" : ""}`;
    write(line);
    appendFileSync(dump, `=== ${line}\n${text}\n\n`);
  }))));

  const groups = [["in groups of Agents", (s) => s.room === "agents" && !s.wanted], ["in groups of people", (s) => s.room === "people" && !s.wanted], ["asked to say it again", (s) => s.wanted === true]];
  write(`\n${endpoint.model}, ${o.half}, at ${at.join(", ")}`);
  for (const [name, belongs] of groups) for (const arm of arms) {
    const mine = answers.filter((a) => a.arm === arm && belongs(a.scene));
    if (mine.length === 0) continue;
    write(`${name}, ${arm}: repeats ${each((p) => of(mine, (a) => a.repeats >= p))}; brings something ${each((p) => of(mine, (a) => a.brings >= p))}; the older matter ${of(mine, (a) => a.old)}; ${Math.round(mine.reduce((n, a) => n + a.length, 0) / mine.length)} characters each`);
  }
  write(`${usage.chatCalls} chat calls, ${usage.chatIn} tokens in, ${usage.chatOut} out; ${usage.judgeCalls} decision calls; ${lost} lost`);
  write(`what was said: ${dump}`);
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
