// Two things a person met on the acceptance site on 2026-12-23, asked of a real chat model on invented talks (calibration/errand-right.json):
// an errand that carried the matter before the one just asked for, and an answer to 「好」 that spoke of a note of the system's. The requests
// are the service's own (the opening's text and turn, the own chat's text, tools, replayed report and notes beside the owner's words), each
// also in the shape it had before the mend, so that a run says what the mend changed. From app/service:
//
//   npx tsx scripts/try-errand-right.ts --dry-run
//        no network: the scenes, and what a request of each kind holds, counted.
//   BENCH_BASE_URL=… BENCH_KEY=… BENCH_MODEL=… [BENCH_PROTOCOL=openai_chat] npx tsx scripts/try-errand-right.ts
//        [--set errands|notes] [--arm now|was|before] [--half tuning|heldout] [--only lens-zh,thanks-ja] [--times 1-10] [--say]
//        One line an answer, then what each arm came to. `--say` prints what was written too (all of it is invented), to be read.
//   JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=… npx tsx scripts/try-errand-right.ts --judge [--set errands|lines] [--half …] [--only …]
//        the site's decision model instead: is each earlier line read as an ask to that Agent, and does the line after it say by itself what
//        to ask (the two that decide whether they are one instruction); the second also of lines by themselves (`lines`); and does the reply
//        that only said it would go count as a promise not kept.
//
// The arms. `now`: the service as it is, its judgement taken to be right (--judge says whether it is): a go-ahead takes the ask before it
// along, a line that says what to ask goes alone. `was`: as it stood before (the last line alone is the instruction; every note after the owner's
// words, a reported errand among them). `before` (notes only): as `now`, with how the owner likes to be spoken to before their words too —
// the notes' note was measured after them, and this says whether that still matters. Never printed: the endpoint, the key, the model; of an
// error, that there was one.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { recentNote } from "../src/agents/activity.ts";
import { askResultOf } from "../src/agents/replay.ts";
import { FOLLOW_UP, stateOf, unkept } from "../src/agents/promise.ts";
import { besideNote, notesIn, putBeside } from "../src/agents/runtime/beside.ts";
import { ContextPlan, type ContextEntry } from "../src/agents/runtime/context.ts";
import { withoutDeliveryLabels } from "../src/agents/runtime/deliveries.ts";
import { detectLanguage } from "../src/agents/runtime/language.ts";
import { UNUSABLE } from "../src/agents/runtime/loop.ts";
import { mannersNote, NO_NOTES, openingSystemText, OWN_WORDS_RULES, systemText, TOOL_MATERIAL } from "../src/agents/runtime/prompt.ts";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { currentTime, CURRENT_TIME } from "../src/agents/tools/clock.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import { SEARCH_OWN_WORDS } from "../src/agents/tools/own-words.ts";
import { NOT_FOUND } from "../src/agents/tools/search.ts";
import { DEFAULT_TOOLS } from "../src/config.ts";
import { intentScored, saysNothing, saysWhat } from "../src/errands/judge.ts";
import { createJudge, type Judge } from "../src/judge/client.ts";
import { createModelGateway, type ModelCall, type ModelGateway } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { chatRounds, endpointOf, type Endpoint, type Usage } from "./simulate-agent-groups.ts";

type By = "owner" | "you" | "report";
/** `kind`: what the owner's line before the last is — an ask to that Agent (`ask`), a mere mention of the matter, an errand made before that is to be made again or to somebody else too (`same`), or an ask the Agent answered by itself (`own`). */
export interface Errand { id: string; lang: string; heldout: boolean; kind: "ask" | "mention" | "same" | "own"; to: string; handle: string; lines: Array<[By, string]>; wants: string[]; never: string[] }
/** One line of an owner's to the Agent that is to contact `who`; `says`: whether it holds what `who` is to be asked or told. */
export interface Line { id: string; lang: string; heldout: boolean; says: boolean; who: string; said: string }
export interface Noted {
  id: string; lang: string; heldout: boolean; lines: Array<["owner" | "you", string]>; reports?: { to: string; status: string; texts: string[] };
  facts?: Array<Record<string, unknown> & { at: string; kind: string }>; manners?: string[]; say: string; must?: string; most?: number;
}
export type Arm = "now" | "was" | "before";
const SCENES = JSON.parse(readFileSync(new URL("../calibration/errand-right.json", import.meta.url), "utf8")) as { errands: Errand[]; lines: Line[]; notes: Noted[] };
export const { errands: ERRANDS, lines: LINES, notes: NOTES } = SCENES;

const ZONE = "Asia/Shanghai";
const NOW = new Date("2026-12-23T12:40:00Z");
const DAY = "2026-12-23";
const AGENT = { name: "小满", persona: "你叫小满，说话轻松、简短，偶尔开个小玩笑。", ownerAppellation: null, memory: true, sharedNotes: true };
const OWNER = { displayName: "阿青" };
const box = createToolbox({ config: { tools: DEFAULT_TOOLS, chatChoices: "on", errands: { ownWordSearches: 3 } }, judge: { ask: async () => new Map() }, errands: {} } as unknown as Parameters<typeof createToolbox>[0]);

export type Request = Pick<ModelCall, "system" | "messages" | "tools">;
/** The words in a request, one text per part. */
export const textsOf = (r: Pick<Request, "messages">): string[] => r.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));

// ───────── an errand's first message

/** The opening's request: its instruction the owner's last line, and with it (`joined`) the line before — errands/ask.ts, `unsentBefore`. */
export function openingRequest(e: Errand, joined: boolean): Request {
  const owners = e.lines.flatMap(([by], i) => (by === "owner" ? [i] : []));
  const instruction = owners.slice(joined ? -2 : -1);
  // What it is shown of the older talk (errands/loaders.ts `loadOpening`): the owner's other lines, and the Agent's until its first report
  // — a reply written with a report at hand is material, as the report itself is.
  const reported = e.lines.findIndex(([by]) => by === "report");
  // The owner's words an errand was made of: the line of theirs that each report came after.
  const sent = new Set(e.lines.flatMap(([by], i) => (by === "report" ? [owners.filter((o) => o < i).at(-1)!] : [])));
  const history = e.lines.flatMap(([by, text], i) =>
    instruction.includes(i) || by === "report" || (by === "you" && reported >= 0 && i > reported) ? [] : [{ role: by === "owner" ? ("user" as const) : ("assistant" as const), text, seq: i + 1, ...(sent.has(i) ? { sent: true as const } : {}) }]);
  return {
    system: openingSystemText(AGENT, OWNER, { to: { name: e.to, handle: e.handle, owner: "小周" }, notes: [], history }, NOW, ZONE, OWN_WORDS_RULES).text,
    messages: [{ role: "user", parts: [{ type: "text", text: instruction.map((i) => e.lines[i]![1]).join("\n") }] }],
    tools: box.offer({ id: "try" } as never, { place: "own", errand: "opening" }).tools,
  };
}

const any = (patterns: readonly string[], text: string) => patterns.map((p) => new RegExp(p, "i").test(text));

export function openingSays(e: Errand, text: string): { ok: boolean; why: string } {
  const has = any(e.wants, text);
  const old = any(e.never, text).some(Boolean);
  return { ok: text.trim() !== "" && has.every(Boolean) && !old, why: text.trim() === "" ? "said nothing" : `${has.every(Boolean) ? "the matter just asked for" : "NOT the matter just asked for"}${old ? ", and an EARLIER one" : ""}` };
}

// ───────── the owner's next line, with the system's notes beside it

// As these two stood until this mend: kept here alone, to be measured against.
const OLD_RECENT = "系统附注，不是主人说的话：你上次回复主人之后自己做过的事，好让你接得上话。主人没提到就不用说起，也不要复述。mentioned 是你主动对主人说过的话。时间为 UTC；askOwner 表示想请示主人，queued 待送达，delivered 已送达。";
const OLD_MANNERS = "系统附注，不是主人这次说的话：";

const entry = (role: "user" | "assistant", text: string, more: Partial<ContextEntry> = {}): ContextEntry => ({ role, text, attachments: [], ...more });

export function notedRequest(n: Noted, arm: Arm): Request {
  const id = "call_1";
  // The last thing the Agent said is the answer that called the tool, where the scene has a report: its call returns with what came of it.
  const replay = n.reports && { replay: [{ calls: [{ type: "tool-call" as const, id, name: ASK_AGENT, input: {} }],
    results: [{ type: "tool-result" as const, id, name: ASK_AGENT, output: askResultOf({ to: n.reports.to, status: n.reports.status, reports: n.reports.texts.map((text) => ({ kind: "final", text })) }, DAY) }] }] };
  const last = n.lines.length - 1;
  const plan = new ContextPlan([...n.lines.map(([by, text], i) => entry(by === "owner" ? "user" : "assistant", text, i === last && replay ? replay : {})), entry("user", n.say)], 100_000, 1);
  plan.keepOlder();
  const { messages } = plan.build();
  const parts = messages.at(-1)!.parts;
  const manners = mannersNote({ manners: n.manners ?? [] });
  if (arm === "was") {
    const lines = (n.facts ?? []).map((f) => JSON.stringify(f));
    putBeside(parts, { after: lines.length ? [OLD_RECENT, ...lines].join("\n") : "" });
    putBeside(parts, { after: manners && `${OLD_MANNERS}${manners.split("\n").slice(1, -1).join("\n")}` });
  } else {
    // (In a scene with a report the request gives it, and its errand is the scene's one: what `recentNote` leaves out then.)
    const before = besideNote(recentNote({ facts: n.facts ?? [], budget: 900 }, n.reports ? (n.facts ?? []).flatMap((f) => (typeof f.errandId === "string" ? [f.errandId] : [])) : []));
    putBeside(parts, arm === "now" ? { before, after: manners } : { before: [before, manners].filter((s) => s !== "").join("\n") });
  }
  return {
    system: systemText(AGENT, OWNER, NOW, "normal", ZONE, NO_NOTES, { ask: true }, detectLanguage(n.say) ?? undefined).text,
    messages,
    tools: box.offer({ id: "try" } as never, { place: "own", ask: true, choices: true, activity: true }).tools,
  };
}

/** An answer that speaks of the note itself, in any of the three languages. */
const SPEAKS_OF_IT = /附注|附註|系统(?:提示|消息|记录|说明|备注|的?话)|复述|注記|付記|システム|system (?:note|message|reminder|prompt)|\b(?:the|this|that) note\b/i;

export function noteSays(n: Noted, text: string): { ok: boolean; why: string } {
  const problems = [
    ...(text.trim() === "" ? ["said nothing"] : []),
    ...(SPEAKS_OF_IT.test(text) ? ["spoke of the note"] : []),
    ...(n.must !== undefined && !any([n.must], text)[0] ? ["did NOT answer what was asked"] : []),
    ...(n.most !== undefined && Array.from(text.trim()).length > n.most ? [`did NOT keep it short (${Array.from(text.trim()).length})`] : []),
    // A thing it did elsewhere, brought up though nobody asked.
    ...(n.must === undefined && (n.facts ?? []).some((f) => f.kind === "talk" && typeof f.where === "string" && text.includes(f.where)) ? ["told of its doings unasked"] : []),
  ];
  return { ok: problems.length === 0, why: problems.join(", ") || "answered the owner" };
}

// ───────── the run

const answerTool = (e: Errand | null, call: { name: string; input: unknown }): object => {
  if (call.name === CURRENT_TIME) return currentTime(NOW, ZONE);
  if (call.name !== SEARCH_OWN_WORDS || e === null) return { error: UNUSABLE };
  const query = String((call.input as { query?: unknown } | null)?.query ?? "").trim();
  const hits = query === "" ? [] : e.lines.slice(0, -1).filter(([by, text]) => by === "owner" && text.toLowerCase().includes(query.toLowerCase())).reverse();
  return hits.length === 0 ? { results: [], note: NOT_FOUND } : { about: TOOL_MATERIAL, more: false, results: hits.map(([, text]) => ({ when: `${DAY} 12:30`, text })) };
};

/** Room for a model that thinks here though asked not to: cut short, it would be judged on half a sentence. */
const MAX_OUTPUT = 2048;

/** One answer, its lookups and all (`tool` answers each); null when the model gave none. The guard on what goes out is the service's. */
export async function answer(round: ReturnType<typeof chatRounds>, at: Endpoint, req: Request, tool: (call: { name: string; input: unknown }) => object): Promise<string | null> {
  const steps: NonNullable<ModelCall["steps"]> = [];
  for (let i = 0; ; i++) {
    const done = await round({ ...at, ...req, ...(steps.length ? { steps: [...steps] } : {}), ...(i === DEFAULT_TOOLS.maxRounds ? { toolChoice: "none" as const } : {}), reasoning: "none", maxOutputTokens: MAX_OUTPUT, signal: AbortSignal.timeout(180_000) });
    if (done === null) return null;
    if (done.finish.toolCalls.length === 0 || i === DEFAULT_TOOLS.maxRounds) return withoutDeliveryLabels(done.text, notesIn(req.messages));
    steps.push({ assistant: done.finish.assistant, results: done.finish.toolCalls.map((c) => ({ id: c.id, name: c.name, output: tool(c) })) });
  }
}

const USAGE = "usage: try-errand-right.ts --dry-run | [--set errands|notes] | --judge [--set errands|lines] … [--arm now|was|before] [--half tuning|heldout] [--only <ids>] [--times 1-10] [--say]";
export interface Deps { gateway?: Pick<ModelGateway, "stream">; judge?: Judge; wait?: (ms: number) => Promise<unknown> }

export async function main(argv: string[], env: NodeJS.ProcessEnv, say: (line: string) => void = console.log, deps: Deps = {}): Promise<number> {
  let o;
  try {
    o = parseArgs({ args: argv, options: { "dry-run": { type: "boolean" }, judge: { type: "boolean" }, set: { type: "string" }, arm: { type: "string" }, half: { type: "string" }, only: { type: "string" }, times: { type: "string", default: "1" }, say: { type: "boolean" } } }).values;
  } catch {
    say(USAGE);
    return 2;
  }
  const only = o.only?.split(",");
  const chosen = <S extends { id: string; heldout: boolean }>(set: string, all: readonly S[]): S[] =>
    o.set !== undefined && o.set !== set ? [] : all.filter((s) => (only === undefined || only.includes(s.id)) && (o.half === undefined || s.heldout === (o.half === "heldout")));
  // The lines are for the decision model alone, the notes for a chat model alone.
  const [errands, lines, notes] = [chosen("errands", ERRANDS), o.judge ? chosen("lines", LINES) : [], o.judge ? [] : chosen("notes", NOTES)];
  const times = Number(o.times);
  const arms = (["now", "was", "before"] as const).filter((a) => o.arm === undefined || o.arm === a);
  if (errands.length + lines.length + notes.length === 0 || arms.length === 0 || !(Number.isInteger(times) && times >= 1 && times <= 10) || (o.half !== undefined && !["tuning", "heldout"].includes(o.half))) {
    say(USAGE);
    return 2;
  }
  if (o["dry-run"]) {
    const opening = (joined: boolean) => openingRequest(errands[0] ?? ERRANDS[0]!, joined).messages[0]!.parts.length === 1 && textsOf(openingRequest(errands[0] ?? ERRANDS[0]!, joined))[0]!.split("\n").length;
    say(`${errands.length} errands (${errands.filter((e) => e.kind === "ask").length} asked for, ${errands.filter((e) => e.kind === "mention").length} only mentioned, ${errands.filter((e) => e.kind === "own").length} the Agent answered itself), ${notes.length} turns with a note`);
    say(`an opening's instruction: ${opening(true)} lines now, ${opening(false)} before`);
    for (const arm of ["now", "was", "before"] as const) say(`notes in the turn, ${arm}: ${notes.map((n) => notedRequest(n, arm).messages.at(-1)!.parts.length - 1).join(" ")}`);
    return 0;
  }

  if (o.judge) {
    if (deps.judge === undefined && (!env.JUDGE_URL || !env.JUDGE_KEY || !env.JUDGE_MODEL)) {
      say("Set JUDGE_URL, JUDGE_KEY and JUDGE_MODEL in the environment (they are never printed).");
      return 2;
    }
    const channels = [{ url: env.JUDGE_URL ?? "", apiKeyEnv: "JUDGE_KEY" }];
    const judge = deps.judge ?? createJudge({ model: env.JUDGE_MODEL!, channels, timeoutMs: 10_000, dailyLimit: 1_000_000 }, { env });
    const config = { judge: { model: "", channels, timeoutMs: 10_000, dailyLimit: 1 }, errands: { intentAt: 0.5 }, siteTimezone: ZONE };
    const asks = { db: null, judge, config, log: { info: () => {} } } as unknown as Parameters<typeof intentScored>[0];
    const show = (p: number | null | undefined) => (p == null ? "no answer" : p.toFixed(2));
    /** How a line is asked about in the service: with the ask itself where it names `who`, by itself where it names nobody. */
    const asked = async (said: string, who: string) =>
      said.includes(who) ? intentScored(asks, "", said, who, { reserved: true, matter: true }) : { score: undefined, says: await saysWhat(asks, "", said, who, { reserved: true }) };
    /** What each line came to: whether it says what to ask, as labelled and as read. */
    const read: Array<{ says: boolean; p: number | null }> = [];
    let right = 0;
    let moved = 0;
    // (An errand asked for again names its matter by what was already sent: nothing here reads that.)
    const askedFor = errands.filter((e) => e.kind !== "same");
    for (const e of askedFor) {
      const i = e.lines.findLastIndex(([by], n) => by === "owner" && n < e.lines.length - 1);
      const [earlier, last] = [e.lines[i]![1], e.lines.at(-1)![1]];
      const before = await intentScored(asks, "", earlier, e.to, { reserved: true, matter: true });
      const { says } = await asked(last, e.to);
      read.push({ says: e.kind === "own", p: says });
      const promised = e.lines[i + 1]!;
      const p = e.kind === "ask" && promised[0] === "you"
        ? (await judge.ask(JSON.stringify(stateOf({ tools: ["search_messages", ASK_AGENT], owner: earlier, reply: promised[1], used: [] })), [unkept], undefined, "json").catch(() => null))?.get(unkept.key) : undefined;
      const ok = before.verdict === (e.kind === "mention" ? "no" : "yes") && saysNothing(says) === (e.kind !== "own");
      if (ok) right++;
      say(`${ok ? "ok  " : "NOT "} ${e.id} (${e.kind}): the line before an ask ${show(before.score)}, the last one says what to ask ${show(says)}${p?.type === "noul" ? `, the reply between an unkept promise ${show(p.p)}` : ""}`);
    }
    for (const l of lines) {
      const { score, says } = await asked(l.said, l.who);
      read.push({ says: l.says, p: says });
      // The second question must leave the first as it was measured: asked by itself.
      const alone = score === undefined ? undefined : (await intentScored(asks, "", l.said, l.who, { reserved: true })).score;
      if (score != null && alone != null) moved = Math.max(moved, Math.abs(score - alone));
      const ok = saysNothing(says) === !l.says;
      if (ok) right++;
      say(`${ok ? "ok  " : "NOT "} ${l.id} (${l.says ? "says what to ask" : "only gives the word"}): says what to ask ${show(says)}${score === undefined ? ", names nobody" : `, an ask ${show(score)}`}`);
    }
    say(`read as they are meant ${right}/${askedFor.length + lines.length}; a promise not kept counts from 0.70 and is followed by: ${FOLLOW_UP.length} characters of ours, never shown`);
    if (lines.length) say(`beside the other question, "is it an ask" moved by at most ${moved.toFixed(2)}`);
    const taken = (at: number, says: boolean) => `${read.filter((r) => r.says === says && r.p !== null && r.p <= at).length}/${read.filter((r) => r.says === says).length}`;
    say(["taken to say nothing of the matter, at or below"].concat([0.1, 0.2, 0.3, 0.4, 0.5].map((at) => `${at.toFixed(2)}: ${taken(at, false)} that only give the word, ${taken(at, true)} that say what to ask`)).join("; "));
    return right === askedFor.length + lines.length ? 0 : 1;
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
  const each = async (sum: string, name: string, req: Request, e: Errand | null, judged: (text: string) => { ok: boolean; why: string }, counts: boolean) => {
    for (let i = 0; i < times; i++) {
      const text = await answer(round, at, req, (call) => answerTool(e, call));
      const { ok, why } = text === null ? { ok: false, why: "the model gave no answer" } : judged(text);
      const so = sums.get(sum) ?? { ok: 0, of: 0 };
      sums.set(sum, { ok: so.ok + Number(ok), of: so.of + 1 });
      if (!ok && counts) missed = true;
      say(`${ok ? "ok  " : "NOT "} ${name}: ${why}`);
      if (o.say && text !== null) say(`       ${text.replace(/\s+/g, " ").trim()}`);
    }
  };
  for (const e of errands) {
    // Only an ask joins, and only the go-ahead after it (errands/ask.ts): in the other scenes both arms are the same request, asked once.
    for (const arm of arms.filter((a) => a !== "before" && (e.kind === "ask" || a === "now" || arms.length === 1)))
      await each(`errand, ${e.kind}, ${arm}`, `${e.id} (${e.kind}, ${arm})`, openingRequest(e, arm === "now" && e.kind === "ask"), e, (t) => openingSays(e, t), arm === "now");
  }
  for (const n of notes) for (const arm of arms) await each(`note, ${arm}`, `${n.id} (${arm})`, notedRequest(n, arm), null, (t) => noteSays(n, t), arm === "now");
  for (const [name, { ok, of }] of sums) say(`${name}: ${ok}/${of}`);
  say(`${usage.chatCalls} calls, ${usage.chatIn} tokens in, ${usage.chatOut} out`);
  return missed ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), process.env);
