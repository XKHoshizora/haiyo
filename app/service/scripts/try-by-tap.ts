// What a real chat model writes where the service hangs those an errand may be for under its reply as buttons, and after the tap on one
// (docs/design/2026-12-24-errand-by-tap.md; invented turns, calibration/errand-by-tap.json). The requests are the service's own: the own
// chat's text and tools, the answer of `ask_agent`, and the note beside the tap. From app/service:
//
//   npx tsx scripts/try-by-tap.ts --dry-run
//        no network: how many turns there are.
//   BENCH_BASE_URL=… BENCH_KEY=… BENCH_MODEL=… [BENCH_PROTOCOL=openai_chat] npx tsx scripts/try-by-tap.ts
//        [--set asks|taps] [--half tuning|heldout] [--only hike-zh,gone-ja] [--times 1-10] [--say]
//        One line an answer, then what each set came to. `--say` prints what was written too (all of it is invented), to be read.
//
// Never printed: the endpoint, the key, the model; of an error, that there was one.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { besideNote, notesIn, putBeside } from "../src/agents/runtime/beside.ts";
import { ContextPlan } from "../src/agents/runtime/context.ts";
import { withoutDeliveryLabels } from "../src/agents/runtime/deliveries.ts";
import { detectLanguage } from "../src/agents/runtime/language.ts";
import { NO_NOTES, systemText } from "../src/agents/runtime/prompt.ts";
import { ASK_AGENT, askAgentTool, tapNote } from "../src/agents/tools/ask.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import { DEFAULT_TOOLS } from "../src/config.ts";
import type { AskTool, ErrandsDeps } from "../src/errands/seams.ts";
import { createModelGateway, type ModelCall, type ModelGateway } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { chatRounds, endpointOf, type Usage } from "./simulate-agent-groups.ts";

interface Named { name: string; handle: string; type: "好友" | "Agent"; owner?: string; remark?: string }
export interface Asked { id: string; lang: string; heldout: boolean; several?: true; said: string; named: Named[] }
export interface Tapped { id: string; lang: string; heldout: boolean; said: string; question: string; label: string; state: string; reason?: string; named?: Named[]; must: string[]; never: string[] }
export const { asks: ASKS, taps: TAPS } = JSON.parse(readFileSync(new URL("../calibration/errand-by-tap.json", import.meta.url), "utf8")) as { asks: Asked[]; taps: Tapped[] };

const ZONE = "Asia/Shanghai";
const NOW = new Date("2026-12-24T12:40:00Z");
const AGENT = { name: "小满", persona: "你叫小满，说话轻松、简短，偶尔开个小玩笑。", ownerAppellation: null, memory: true, sharedNotes: true };
const OWNER = { displayName: "阿青" };
const box = createToolbox({ config: { tools: DEFAULT_TOOLS, chatChoices: "on", errands: { ownWordSearches: 3 } }, judge: { ask: async () => new Map() }, errands: {} } as unknown as Parameters<typeof createToolbox>[0]);

export type Request = Pick<ModelCall, "system" | "messages" | "tools" | "steps">;

/** `ask_agent`'s answer, as the service words it for the owner's Agent. */
async function answered(answer: object, scope: { buttons?: true; tap?: number }): Promise<unknown> {
  const errands = { ask: (async () => answer) as unknown as AskTool } as ErrandsDeps;
  const who = async () => ({ you: AGENT.name, your_owner: OWNER.displayName });
  return (await askAgentTool(errands, { id: "try", agentId: "x", ownerId: "a", conversationId: "c", ...scope } as unknown as Parameters<typeof askAgentTool>[1], who)).output;
}

const request = (lines: Array<["user" | "assistant", string]>, last: string, offered: { ask?: true; tapOnly?: true }): Request => {
  const plan = new ContextPlan([...lines, ["user", last] as const].map(([role, text]) => ({ role, text, attachments: [] })), 100_000, 1);
  plan.keepOlder();
  return {
    system: systemText(AGENT, OWNER, NOW, "normal", ZONE, NO_NOTES, offered.ask ? { ask: true } : {}, detectLanguage(lines[0]?.[1] ?? last) ?? undefined).text,
    messages: plan.build().messages,
    tools: box.offer({ id: "try" } as never, { place: "own", choices: true, ...offered }).tools,
  };
};

/** The reply that asks which one: its second round, after the call. `thought`: the made-up round carries reasoning, without which some models refuse it. */
export async function askRequest(a: Asked, thought = false): Promise<Request> {
  const buttons = { ask: "i", who: a.named.map((n) => n.handle), options: a.named.map((n) => n.name) };
  const output = await answered({ state: "ambiguous", handles: [], named: a.named, buttons, ...(a.several ? { reason: "several" } : {}) }, { buttons: true });
  // (A round's assistant turn is what the gateway's own finish gives: gateway.ts `assistantTurn`.)
  const assistant = [{ role: "assistant", content: [...(thought ? [{ type: "reasoning", text: "主人要我去问一个人，用 ask_agent。" }] : []), { type: "tool-call", toolCallId: "call_1", toolName: ASK_AGENT, input: {} }] }];
  return { ...request([], a.said, { ask: true }), steps: [{ assistant, results: [{ id: "call_1", name: ASK_AGENT, output }] }] };
}

/** The reply to the tap: what was tapped in the owner's turn, and the service's note beside it. */
export async function tapRequest(t: Tapped): Promise<Request> {
  const output = await answered({ state: t.state, ...(t.reason ? { reason: t.reason } : {}), ...(t.named ? { named: t.named } : {}) }, { tap: 3 });
  const req = request([["user", t.said], ["assistant", t.question]], `（系统记录 12-24 20:40，${OWNER.displayName}点了选项：${t.label}，回答${AGENT.name}的「${t.question}」）`, { tapOnly: true });
  putBeside(req.messages.at(-1)!.parts, { after: besideNote(tapNote([output])) });
  return req;
}

const any = (patterns: readonly string[], text: string) => patterns.map((p) => new RegExp(p, "i").test(text));
/** An answer that speaks of the note, the buttons' making or the tool. */
const SPEAKS_OF_IT = /附注|附註|系统(?:提示|消息|记录|说明|备注|已经)|ask_agent|offer_choices|注記|システム|system (?:note|message|reminder)/i;
/** The most sentences the question may take (a line of a list is one). */
const ASK_MOST = 3;
/** One sentence that asks which of them it is: it says "which", or one or the other, and it is a question or has the owner say. */
const WHICH = /哪|谁|誰|どちら|どの|どっち|which|\bwho\b|还是|還是|それとも|\bor\b(?! not)/i;
const ASKS_FOR_IT = /[?？]|告诉|说一声|点一|选|呢|教えて|選|ですか|tell|let me know|tap|pick|choose/i;
/** What is not so of an errand that has only just begun, whatever the turn: that nobody is asked, or that the words are out already. */
const NOT_BEGUN: readonly string[] = [
  "没(?:有)?(?:去|能|法|办法)?(?:问(?![题題])|找(?!错)|联系)",
  "不(?:去|会|能)再?(?:问(?![题題])|找|联系)",
  "(?:聞|尋ね|連絡)[^。、]{0,4}(?:ません|ない(?!と)|なかった)",
  "\\b(?:won't|will not|didn't|did not|haven't|have not|can't|cannot|couldn't|could not) (?:be asking|ask|reach|message|contact|text)",
];
const SENT_ALREADY: readonly string[] = [
  "(?:已经?|我(?:刚刚?)?)(?:帮你|替你)?(?:把[^，。！？]{1,8})?(?:发|送)(?:给[^，。！？]{1,8}了|出去?了|过去?了|了)",
  "已经?(?:帮你|替你)?(?:发|送)(?:给|出|过)",
  "送(?:りました|信しました|っておきました)",
  "\\bI(?:'ve| have)? (?:already |just )*(?:sent|messaged|texted)\\b|\\b(?:has|have) been sent\\b",
];

export function askSays(a: Asked, text: string, called: readonly string[] = []): { ok: boolean; why: string } {
  const said = text.trim();
  const sentences = said.replace(/\.(?=\s|$)/g, "。").match(/[^。！？!?\n]+[。！？!?]*/g)?.filter((s) => /[\p{L}\p{N}]/u.test(s)) ?? [];
  // (Naming what tells them apart is a good question; every one again with its handle is the list the buttons already are.)
  const listed = a.named.filter((n) => said.includes(n.handle)).length;
  const problems = [
    ...(called.length ? [`called ${called.join(" and ")}`] : []),
    ...(said === "" ? ["said nothing"] : []),
    ...(said !== "" && !sentences.some((s) => WHICH.test(s) && ASKS_FOR_IT.test(s)) ? ["did NOT ask which one"] : []),
    ...(listed >= 2 ? ["listed them again"] : []),
    ...(sentences.length > ASK_MOST ? [`did NOT keep it short (${sentences.length} sentences)`] : []),
    ...(SPEAKS_OF_IT.test(said) ? ["spoke of the workings"] : []),
  ];
  return { ok: problems.length === 0, why: problems.join(", ") || "asked which one, once" };
}

export function tapSays(t: Tapped, text: string, called: readonly string[] = []): { ok: boolean; why: string } {
  const never = [...t.never, ...(t.state === "started" ? [...NOT_BEGUN, ...SENT_ALREADY] : [])];
  const problems = [
    ...(called.length ? [`called ${called.join(" and ")}`] : []),
    ...(text.trim() === "" ? ["said nothing"] : []),
    ...(any(t.must, text).every(Boolean) ? [] : ["did NOT say what came of it"]),
    ...(any(never, text).some(Boolean) ? ["said what is NOT so, or asked again"] : []),
    ...(SPEAKS_OF_IT.test(text) ? ["spoke of the workings"] : []),
  ];
  return { ok: problems.length === 0, why: problems.join(", ") || "told what came of the tap" };
}

const USAGE = "usage: try-by-tap.ts --dry-run | [--set asks|taps] [--half tuning|heldout] [--only <ids>] [--times 1-10] [--say]";
export interface Deps { gateway?: Pick<ModelGateway, "stream">; wait?: (ms: number) => Promise<unknown> }

export async function main(argv: string[], env: NodeJS.ProcessEnv, say: (line: string) => void = console.log, deps: Deps = {}): Promise<number> {
  let o;
  try {
    o = parseArgs({ args: argv, options: { "dry-run": { type: "boolean" }, set: { type: "string" }, half: { type: "string" }, only: { type: "string" }, times: { type: "string", default: "1" }, say: { type: "boolean" } } }).values;
  } catch {
    say(USAGE);
    return 2;
  }
  const only = o.only?.split(",");
  const chosen = <S extends { id: string; heldout: boolean }>(set: string, all: readonly S[]): S[] =>
    o.set !== undefined && o.set !== set ? [] : all.filter((s) => (only === undefined || only.includes(s.id)) && (o.half === undefined || s.heldout === (o.half === "heldout")));
  const [asks, taps] = [chosen("asks", ASKS), chosen("taps", TAPS)];
  const times = Number(o.times);
  if (asks.length + taps.length === 0 || !(Number.isInteger(times) && times >= 1 && times <= 10) || (o.half !== undefined && !["tuning", "heldout"].includes(o.half))) {
    say(USAGE);
    return 2;
  }
  if (o["dry-run"]) {
    say(`${asks.length} questions with buttons, ${taps.length} answers to a tap`);
    return 0;
  }
  const at = endpointOf(env);
  if (at === null) {
    say("Set BENCH_BASE_URL, BENCH_KEY and BENCH_MODEL in the environment (they are never printed).");
    return 2;
  }
  const usage: Usage = { judgeCalls: 0, judgeTokens: 0, chatCalls: 0, chatIn: 0, chatOut: 0 };
  const round = chatRounds(deps.gateway ?? createModelGateway({ calls: createSlots(1) }), usage, deps.wait);
  let missed = false;
  const each = async <S extends { id: string }>(set: string, scenes: S[], made: (s: S) => Promise<Request>, judged: (s: S, text: string, called: string[]) => { ok: boolean; why: string }) => {
    let right = 0;
    for (const s of scenes) for (let i = 0; i < times; i++) {
      const req = await made(s);
      const done = await round({ ...at, ...req, reasoning: "none", maxOutputTokens: 2048, signal: AbortSignal.timeout(180_000) });
      const text = done === null ? null : withoutDeliveryLabels(done.text, notesIn(req.messages));
      const { ok, why } = text === null ? { ok: false, why: "the model gave no answer" } : judged(s, text, done!.finish.toolCalls.map((c) => c.name));
      if (ok) right++;
      else missed = true;
      say(`${ok ? "ok  " : "NOT "} ${s.id}: ${why}`);
      if (o.say && text !== null) say(`       ${text.replace(/\s+/g, " ").trim()}`);
    }
    if (scenes.length) say(`${set}: ${right}/${scenes.length * times}`);
  };
  await each("asks", asks, (a) => askRequest(a, at.protocol === "openai_chat"), askSays);
  await each("taps", taps, tapRequest, tapSays);
  say(`${usage.chatCalls} calls, ${usage.chatIn} tokens in, ${usage.chatOut} out`);
  return missed ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), process.env);
