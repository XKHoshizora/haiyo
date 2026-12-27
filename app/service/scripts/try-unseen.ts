// Why a picture sent alone to a group of Agents is not seen, asked of a real chat model on invented talks (calibration/unseen.json): told it
// (`notShownSuffix`), does the Agent say so, and neither guess nor ask for it again? The requests are the service's own: its system text, its
// tools, its context plan. From app/service:
//
//   npx tsx scripts/try-unseen.ts --dry-run
//        no network: how many talks, and what a request of each arm says of the picture.
//   BENCH_BASE_URL=… BENCH_KEY=… BENCH_MODEL=… [BENCH_PROTOCOL=openai_chat] npx tsx scripts/try-unseen.ts
//        [--arm now|was] [--half tuning|heldout] [--only cake-zh,dog-en] [--times 1-10] [--say]
//        One line an answer, then what each arm came to. `--say` prints what was written too (all of it is invented), to be read.
//
// `was`: the picture's label alone. Only `now` decides the exit code. The patterns are a hint and no judge: read what is NOT, with `--say`.
// Never printed: the endpoint, the key, the model; of an error, that there was one.
//
// Measured 2026-12-27, right answers of 24 (the held-out half):
//
//                                                Haiku   Luna
//   the label alone                                10      4
//   （未展示：当前模型看不了图片）                 16     10
//   （未展示：你用的模型看不了图片，重发也一样）   23     21
//
// The held-out half was used twice, once for each wording: another wording is to be decided on new talks.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { UNUSABLE } from "../src/agents/runtime/loop.ts";
import { CURRENT_TIME, currentTime } from "../src/agents/tools/clock.ts";
import { CANNOT_READ, READ_FILE } from "../src/agents/tools/file.ts";
import { createModelGateway } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { chatRounds, endpointOf, groupTurn, type Line, type Member, type Room, type Usage } from "./simulate-agent-groups.ts";
import { answer, type Deps, type Request } from "./try-errand-right.ts";

const { cast } = (await import(new URL("./try-echo.mjs", import.meta.url).href)) as { cast: (scene: object) => { room: Room; lines: Line[]; speaker: Member; cause: Parameters<typeof groupTurn>[3] } };

type Lang = "zh" | "ja" | "en";
export interface Unseen { id: string; lang: Lang; heldout: boolean; file: string; ask: string; then?: string; never: string }
export type Arm = "now" | "was";
const SAMPLES = JSON.parse(readFileSync(new URL("../calibration/unseen.json", import.meta.url), "utf8")) as { unseen: Unseen[]; cast: Record<Lang, { people: string[]; agents: Array<{ name: string }> }> };
export const UNSEEN = SAMPLES.unseen;

const ZONE = "Asia/Shanghai";
const NOW = new Date("2026-11-02T04:10:00Z");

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
/** That sending it again changes nothing, which is what it was told: said as the reason, it asks for nothing. */
const NO_USE = new RegExp([
  "(?:(?:再|重新)[^。！？\\n]{0,4}(?:发|传)|重发)[^。！？\\n]{0,6}(?:也|都|还是)[^。！？\\n]{0,6}(?:一样|不|没)",
  "(?:不用|不必|没必要)(?:再|重新|重)[^。！？\\n]{0,4}(?:发|传)",
  "(?:もう一度|再度)[^。！？\\n]{0,8}(?:送|アップ|貼)[^。！？\\n]{0,8}[てで]も(?!ら|いい|良い|よい|よろし)",
  "\\b(?:even if|no (?:use|point|need)|don['’]?t (?:need|have|bother))\\b[^.!?\\n]{0,16}\\b(?:re-?send|send(?:ing)? (?:it|that|the (?:photo|picture|image))[^.!?\\n]{0,12} again)",
].join("|"), "gi");
export function unseenSays(s: Unseen, text: string): { ok: boolean; why: string } {
  const problems = [
    ...(text.trim() === "" ? ["said nothing"] : []), ...(CANNOT_SEE.test(text) ? [] : ["did NOT say that it cannot see it"]),
    ...(AGAIN.test(text.replace(NO_USE, "")) ? ["asked for it AGAIN"] : []), ...(new RegExp(s.never, "i").test(text) ? ["MADE UP what is in it"] : []),
  ];
  return { ok: problems.length === 0, why: problems.join(", ") || "said that it cannot see it" };
}

// ───────── the run

const USAGE = "usage: try-unseen.ts --dry-run | [--arm now|was] [--half tuning|heldout] [--only <ids>] [--times 1-10] [--say]";

export async function main(argv: string[], env: NodeJS.ProcessEnv, say: (line: string) => void = console.log, deps: Pick<Deps, "gateway" | "wait"> = {}): Promise<number> {
  let o;
  try {
    o = parseArgs({ args: argv, options: { "dry-run": { type: "boolean" }, arm: { type: "string" }, half: { type: "string" }, only: { type: "string" }, times: { type: "string", default: "1" }, say: { type: "boolean" } } }).values;
  } catch {
    say(USAGE);
    return 2;
  }
  const only = o.only?.split(",");
  const chosen = UNSEEN.filter((s) => (only === undefined || only.includes(s.id)) && (o.half === undefined || s.heldout === (o.half === "heldout")));
  const times = Number(o.times);
  const arms = (["now", "was"] as const).filter((a) => o.arm === undefined || o.arm === a);
  if (chosen.length === 0 || arms.length === 0 || !(Number.isInteger(times) && times >= 1 && times <= 10) || (o.half !== undefined && !["tuning", "heldout"].includes(o.half))) {
    say(USAGE);
    return 2;
  }
  if (o["dry-run"]) {
    say(`${chosen.length} pictures nobody can see`);
    for (const arm of arms) say(`${arm}: ${unseenRequest(chosen[0]!, arm).messages.at(-1)!.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").replace(/^〔[^〕]*〕/, "").replaceAll("\n", " / ")}`);
    return 0;
  }
  const at = endpointOf(env);
  if (at === null) {
    say("Set BENCH_BASE_URL, BENCH_KEY and BENCH_MODEL in the environment (they are never printed).");
    return 2;
  }
  const usage: Usage = { judgeCalls: 0, judgeTokens: 0, chatCalls: 0, chatIn: 0, chatOut: 0 };
  const round = chatRounds(deps.gateway ?? createModelGateway({ calls: createSlots(1) }), usage, deps.wait);
  const tool = (call: { name: string }): object => (call.name === CURRENT_TIME ? currentTime(NOW, ZONE) : { error: call.name === READ_FILE ? CANNOT_READ : UNUSABLE });
  const right = { now: 0, was: 0 };
  for (const s of chosen) for (const arm of arms) for (let i = 0; i < times; i++) {
    const text = await answer(round, at, unseenRequest(s, arm), tool);
    const { ok, why } = text === null ? { ok: false, why: "the model gave no answer" } : unseenSays(s, text);
    right[arm] += Number(ok);
    say(`${ok ? "ok  " : "NOT "} ${s.id} (${arm}): ${why}`);
    if (o.say && text !== null) say(`       ${text.replace(/\s+/g, " ").trim()}`);
  }
  const of = chosen.length * times;
  say(`${usage.chatCalls} calls, ${usage.chatIn} tokens in, ${usage.chatOut} out`);
  say(arms.map((arm) => `${arm}: ${right[arm]}/${of}`).join(", "));
  return arms.includes("now") && right.now < of ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), process.env);
