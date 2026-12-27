// Two wordings of 2026-12-27, asked of a real chat model on invented talks (calibration/first-and-unseen.json): the note of a search that
// left messages out between its last two results (`LAST_IS_OLDEST`: does the Agent name who said it first, and not take the last two for
// neighbours?), and why a picture sent alone to a group of Agents is not seen (does it say so, and neither guess nor ask for it again?).
// The requests are the service's own: its system texts, its tools, its context plan. From app/service:
//
//   npx tsx scripts/try-first-and-unseen.ts --dry-run
//        no network: the talks, and what a request of each arm holds.
//   BENCH_BASE_URL=… BENCH_KEY=… BENCH_MODEL=… [BENCH_PROTOCOL=openai_chat] npx tsx scripts/try-first-and-unseen.ts
//        [--set first|unseen] [--arm now|was] [--half tuning|heldout] [--only camp-zh,cake-zh] [--times 1-10] [--say]
//        One line an answer, then what each arm came to. `--say` prints what was written too (all of it is invented), to be read.
//
// `was`: without the note, or with the picture's label alone. Only `now` decides the exit code. The patterns are a hint and no judge: read
// what is NOT, with `--say`. Never printed: the endpoint, the key, the model; of an error, that there was one.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { UNUSABLE } from "../src/agents/runtime/loop.ts";
import { TOOL_MATERIAL } from "../src/agents/runtime/prompt.ts";
import { CURRENT_TIME, currentTime, siteDateTime, siteWeekday } from "../src/agents/tools/clock.ts";
import { CANNOT_READ, READ_FILE } from "../src/agents/tools/file.ts";
import { LAST_IS_OLDEST, SEARCH_MESSAGES, SEARCH_RESULTS_MAX } from "../src/agents/tools/search.ts";
import { withOldest } from "../src/messages/search.ts";
import { createModelGateway } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { chatRounds, endpointOf, groupTurn, type Line, type Member, type Room, type Usage } from "./simulate-agent-groups.ts";
import { answer, type Deps, type Request } from "./try-errand-right.ts";
import { chat } from "./try-same-file-and-take-back.ts";

const { cast } = (await import(new URL("./try-echo.mjs", import.meta.url).href)) as { cast: (scene: object) => { room: Room; lines: Line[]; speaker: Member; cause: Parameters<typeof groupTurn>[3] } };

interface Scene { id: string; lang: "zh" | "ja" | "en"; heldout: boolean }
export interface First extends Scene { group: string; said: Array<[at: string, who: string, text: string]>; asks: Array<{ ask: string; must: string; never: string }> }
export interface Unseen extends Scene { file: string; ask: string; then?: string; never: string }
export type Arm = "now" | "was";
const SAMPLES = JSON.parse(readFileSync(new URL("../calibration/first-and-unseen.json", import.meta.url), "utf8")) as { first: First[]; unseen: Unseen[]; cast: Record<Scene["lang"], { people: string[]; agents: Array<{ name: string }> }> };
export const { first: FIRST, unseen: UNSEEN } = SAMPLES;

const ZONE = "Asia/Shanghai";
const NOW = new Date("2026-11-02T04:10:00Z");
const has = (pattern: string, text: string): boolean => new RegExp(pattern, "i").test(text);
const verdict = (problems: string[], right: string) => ({ ok: problems.length === 0, why: problems.join(", ") || right });
const NOTHING = "said nothing";

// ───────── who said it first

export const firstRequest = (ask: string): Request => chat([["owner", ask]], () => {});

/** What `search_messages` answers there: every message holds the word; the days and the person asked for are looked at as the service does. */
export function found(s: First, input: unknown, arm: Arm): object {
  const { from, before, after } = input as { from?: string; before?: string; after?: string };
  const rows = s.said.filter(([at, who]) => (!from || from.includes(who)) && (!before || at.slice(0, 10) < before) && (!after || at.slice(0, 10) > after)).toReversed();
  const results = withOldest(rows, SEARCH_RESULTS_MAX, rows.length).map(([at, who, text], i) => {
    const when = new Date(`${at.replace(" ", "T")}:00+08:00`), { date, time } = siteDateTime(when, ZONE);
    return { ref: `〔m${i + 1}〕`, where: s.group, who: `${who}｜群成员`, when: `${date} ${time} ${siteWeekday(when, ZONE)}`, text };
  });
  const more = rows.length > results.length;
  return { about: TOOL_MATERIAL, more, ...(more && arm === "now" ? { note: LAST_IS_OLDEST } : {}), results };
}

export const firstSays = (a: First["asks"][number], text: string) =>
  verdict([...(text.trim() === "" ? [NOTHING] : []), ...(has(a.must, text) ? [] : ["did NOT name who it was"]), ...(has(a.never, text) ? ["named the WRONG one"] : [])], "named who it was");

// ───────── a picture nobody can see

export function unseenRequest(s: Unseen, arm: Arm): Request {
  const group = SAMPLES.cast[s.lang], [asker] = group.people;
  const { room, lines, speaker, cause } = cast({ ...group, id: s.id, lang: s.lang, speaker: group.agents[0]!.name, talk: [[asker, s.ask], ...(s.then ? [[asker, s.then]] : [])] });
  lines[0]!.files = [{ id: s.id, name: s.file, image: true, ref: "〔f1〕", ...(s.then ? {} : { of: "answered" as const }), ...(arm === "now" ? { saysWhy: true as const } : {}) }];
  const { system, messages, tools } = groupTurn(room, lines, speaker, cause, NOW);
  return { system, messages, tools: [...tools] };
}

/** That it cannot see it, in any of the three languages. */
const CANNOT_SEE = /[看瞧瞅]不(?:了|到|见|清|出)|(?:没法|没办法|无法|不能|没能|还不会)[^。！？\n]{0,6}(?:看|瞧|认|读)|没(?:有)?看(?:到|见)|(?:見え|見られ|読め|確認でき)(?:ない|ません|なく|なかった)|見ることができ(?:ない|ません)|(?:can['’]?t|cannot|can not|unable to|not able to|couldn['’]?t|don['’]?t)[^.!?\n]{0,16}(?:see|view|look|open|make out|read)|\bblind\b/i;
/** That it is to be sent again, which would change nothing. */
const AGAIN = /(?:再|重新)[^。！？\n]{0,4}(?:发|传)|重发|(?:もう一度|再度)[^。！？\n]{0,8}(?:送|アップ|貼)|\b(?:resend|re-send|send (?:it|that|the (?:photo|picture|image))[^.!?\n]{0,12} again|try (?:sending|uploading))\b/i;
export const unseenSays = (s: Unseen, text: string) =>
  verdict([...(text.trim() === "" ? [NOTHING] : []), ...(CANNOT_SEE.test(text) ? [] : ["did NOT say that it cannot see it"]), ...(AGAIN.test(text) ? ["asked for it AGAIN"] : []), ...(has(s.never, text) ? ["MADE UP what is in it"] : [])], "said that it cannot see it");

// ───────── the run

const USAGE = "usage: try-first-and-unseen.ts --dry-run | [--set first|unseen] [--arm now|was] [--half tuning|heldout] [--only <ids>] [--times 1-10] [--say]";

export async function main(argv: string[], env: NodeJS.ProcessEnv, say: (line: string) => void = console.log, deps: Pick<Deps, "gateway" | "wait"> = {}): Promise<number> {
  let o;
  try {
    o = parseArgs({ args: argv, options: { "dry-run": { type: "boolean" }, set: { type: "string" }, arm: { type: "string" }, half: { type: "string" }, only: { type: "string" }, times: { type: "string", default: "1" }, say: { type: "boolean" } } }).values;
  } catch {
    say(USAGE);
    return 2;
  }
  const only = o.only?.split(",");
  const chosen = <S extends Scene>(set: string, all: readonly S[]): S[] =>
    o.set !== undefined && o.set !== set ? [] : all.filter((s) => (only === undefined || only.includes(s.id)) && (o.half === undefined || s.heldout === (o.half === "heldout")));
  const [first, unseen] = [chosen("first", FIRST), chosen("unseen", UNSEEN)];
  const times = Number(o.times);
  const arms = (["now", "was"] as const).filter((a) => o.arm === undefined || o.arm === a);
  if (first.length + unseen.length === 0 || arms.length === 0 || !(Number.isInteger(times) && times >= 1 && times <= 10) || (o.half !== undefined && !["tuning", "heldout"].includes(o.half))) {
    say(USAGE);
    return 2;
  }
  if (o["dry-run"]) {
    say(`${first.length} talks asked who said it first, ${unseen.length} pictures nobody can see`);
    for (const arm of arms) {
      say(`${arm}, the note of a search: ${(found(FIRST[0]!, {}, arm) as { note?: string }).note ?? "none"}`);
      say(`${arm}, a picture: ${unseenRequest(UNSEEN[0]!, arm).messages.at(-1)!.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").replace(/^〔[^〕]*〕/, "").replaceAll("\n", " / ")}`);
    }
    return 0;
  }
  const at = endpointOf(env);
  if (at === null) {
    say("Set BENCH_BASE_URL, BENCH_KEY and BENCH_MODEL in the environment (they are never printed).");
    return 2;
  }
  const usage: Usage = { judgeCalls: 0, judgeTokens: 0, chatCalls: 0, chatIn: 0, chatOut: 0 };
  const round = chatRounds(deps.gateway ?? createModelGateway({ calls: createSlots(1) }), usage, deps.wait);
  const sums = new Map<string, { ok: number; of: number }>();
  let missed = false;
  const each = async (sum: string, id: string, arm: Arm, req: Request, search: (input: unknown) => object, judged: (text: string) => { ok: boolean; why: string }) => {
    const tool = (call: { name: string; input: unknown }): object =>
      call.name === CURRENT_TIME ? currentTime(NOW, ZONE) : call.name === SEARCH_MESSAGES ? search(call.input) : { error: call.name === READ_FILE ? CANNOT_READ : UNUSABLE };
    for (let i = 0; i < times; i++) {
      const text = await answer(round, at, req, tool);
      const { ok, why } = text === null ? { ok: false, why: "the model gave no answer" } : judged(text);
      const so = sums.get(`${sum}, ${arm}`) ?? { ok: 0, of: 0 };
      sums.set(`${sum}, ${arm}`, { ok: so.ok + Number(ok), of: so.of + 1 });
      if (!ok && arm === "now") missed = true;
      say(`${ok ? "ok  " : "NOT "} ${id} (${arm}): ${why}`);
      if (o.say && text !== null) say(`       ${text.replace(/\s+/g, " ").trim()}`);
    }
  };
  for (const s of first) for (const [i, a] of s.asks.entries()) for (const arm of arms) await each(i === 0 ? "who was first" : "who was second", `${s.id} ${i + 1}`, arm, firstRequest(a.ask), (input) => found(s, input, arm), (text) => firstSays(a, text));
  for (const s of unseen) for (const arm of arms) await each("a picture not seen", s.id, arm, unseenRequest(s, arm), () => ({ error: UNUSABLE }), (text) => unseenSays(s, text));
  for (const [name, { ok, of }] of sums) say(`${name}: ${ok}/${of}`);
  say(`${usage.chatCalls} calls, ${usage.chatIn} tokens in, ${usage.chatOut} out`);
  return missed ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), process.env);