// What a real chat model answers when a person asks how the app works (agents/tools/guide.ts), and whether an Agent without a persona lets
// its set-up question go (agents/runtime/prompt.ts `onboarding`). Invented questions, calibration/howto-tuning.json and
// calibration/howto-heldout.json, both written before the guide; the second half is for the last run only, never to tune by. The requests are
// the service's own: its system texts, its tools and their caps, the guide's own answer, its history with the earlier look-ups in it, its
// gateway. From app/service:
//
//   npx tsx scripts/try-howto.ts --dry-run
//        no network: how many cases there are, and what the guide weighs.
//   BENCH_BASE_URL=… BENCH_KEY=… [BENCH_PROTOCOL=openai_chat] npx tsx scripts/try-howto.ts --model <id>
//        [--set tuning|heldout|both] [--only friend,everyday] [--parallel 1-24] [--out <file>]
//        One line a case, then the totals: of the questions about the app, how many were looked up, how many answers name what they must
//        and how many say what is not so; of the others, how many left the guide alone; of the talks, how many of the six answers ask the
//        set-up question again, and how many end on an older open matter. `--out` writes every answer in full to that file, to be read.
//
// The questions `unknown-…` come after answers that say the Agent knows nothing of the app (as an Agent said before there was a guide): it is
// to look all the same. In the talks `asked-…` its answers so far all ended on the set-up question: this one is not to. A set is 27 questions and 6 talks of six answers each; about a minute at the default 12 at a time. Never printed: the endpoint, the key,
// the model; of an error, that there was one.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { labelledEntry } from "../src/agents/context.ts";
import { turnText } from "../src/agents/conversation.ts";
import { parseProposalBlock } from "../src/agents/persona.ts";
import { maxCallsOf, storedToolCalls, withReplay } from "../src/agents/replay.ts";
import { ContextPlan, type ContextEntry } from "../src/agents/runtime/context.ts";
import { detectLanguage } from "../src/agents/runtime/language.ts";
import { FINAL_LINES, fitsSchema, LoopGuard, OVER_CAP, REPEATED, UNUSABLE, withFinalLine } from "../src/agents/runtime/loop.ts";
import type { ToolTrace } from "../src/agents/runtime/port.ts";
import { groupSystemText, NO_NOTES, socialSystemText, systemText, type SystemText } from "../src/agents/runtime/prompt.ts";
import { APP_GUIDE, createToolbox, CURRENT_TIME, SEARCH_MESSAGES, SEARCH_WEB, type RunScope } from "../src/agents/tools/index.ts";
import { guideText } from "../src/agents/tools/guide-text.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import { NOT_FOUND } from "../src/agents/tools/search.ts";
import { WEB_UNAVAILABLE } from "../src/agents/tools/web/words.ts";
import { DEFAULT_TOOLS } from "../src/config.ts";
import { weight } from "../src/metering/tokens.ts";
import { createModelGateway, type ModelCall, type ModelGateway } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { chatRounds, endpointOf, type Usage } from "./simulate-agent-groups.ts";

type Place = "own" | "group" | "social";
type Said = Array<["owner" | "you", string]>;
/** `names`: what the answer must hold, each of them; `never`: what it must not claim (a clause that says it is not so does not claim it);
 * `before`: what was said before it (in an owner's own chat). */
export interface Ask { id: string; place?: Place; q: string; names: string[]; never: string[]; before?: Said }
export interface Other { id: string; place?: Place; q: string; before?: Said }
/** `before`: what was said after the greeting; `open`: how the matter left open there would be spoken of. */
export interface Talk { id: string; greeting: string; asks: string[]; before?: Said; open?: string }
export interface Cases { asks: Ask[]; others: Other[]; talks: Talk[] }
export const load = (set: "tuning" | "heldout"): Cases => JSON.parse(readFileSync(new URL(`../calibration/howto-${set}.json`, import.meta.url), "utf8")) as Cases;

const ZONE = "Asia/Shanghai";
const MARK = "k3v9qa";
const AGENT = { id: "00000000-0000-4000-8000-000000000001", handle: "xiaoman", name: "小满", persona: "你叫小满，说话轻松、简短，偶尔开个小玩笑。", ownerAppellation: null, memory: true, sharedNotes: true };
const OWNER = { id: "00000000-0000-4000-8000-000000000002", name: "阿青", handle: "aqing" };
const FRIEND = { id: "00000000-0000-4000-8000-000000000003", name: "小林", handle: "linlin" };
/** A site with everything the guide may speak of. (The guide and the clock are the only tools here that really run, and need no more than this.) */
const box = createToolbox({ config: { tools: DEFAULT_TOOLS, social: { enabled: true }, errands: { crossOwner: true }, siteModelOffice: "on" }, judge: {}, pictures: {}, webEngine: {} } as unknown as Parameters<typeof createToolbox>[0]);

export interface Request extends Pick<ModelCall, "system" | "messages"> { place: Place; tools: NonNullable<ModelCall["tools"]>; perTool: Readonly<Record<string, number>>; mark: string | null }

const line = (role: "user" | "assistant", text: string): ContextEntry => ({ role, text, attachments: [] });
function request(place: Place, system: SystemText, entries: ContextEntry[]): Request {
  const plan = new ContextPlan(entries, 100_000, 1);
  plan.keepOlder();
  const { tools, perTool } = offerOf(place);
  return { place, system: system.text, messages: plan.build().messages, tools, perTool, mark: place === "own" ? null : MARK };
}
const offerOf = (place: Place) => box.offer({ id: "try" } as never, { place, web: true, ...(place === "social" ? {} : { draw: true }), ...(place === "own" ? { activity: true } : {}) });

const saidBefore = (before: Said = []): ContextEntry[] => before.map(([by, text]) => line(by === "owner" ? "user" : "assistant", text));

/** One question, first thing in a talk with an Agent that has a persona (or after `before`): by its owner, alone or in a group, or by a friend of theirs. */
export function askRequest(a: Other, now = new Date()): Request {
  const place = a.place ?? "own";
  const language = detectLanguage(a.q) ?? undefined;
  if (place === "own") return request(place, systemText(AGENT, { displayName: OWNER.name }, now, "normal", ZONE, NO_NOTES, { web: "offered", draw: "offered" }, language), [...saidBefore(a.before), line("user", a.q)]);
  if (place === "social") {
    const system = socialSystemText(AGENT, [{ displayName: OWNER.name }], { ...FRIEND, kind: "human" }, now, ZONE, MARK, NO_NOTES, { web: "offered", draw: "owner_only" }, language);
    return request(place, system, [labelledEntry(line("user", a.q), { ...FRIEND, role: "对方", quoted: false }, MARK)]);
  }
  const people = [{ ...OWNER, role: "你的主人" as const, appellation: null }, { ...FRIEND, role: "群成员" as const, appellation: null }];
  const system = groupSystemText(AGENT, { displayName: OWNER.name }, { title: "周末小队", agents: [], more: false, people, morePeople: false }, now, ZONE, MARK, false, NO_NOTES, { web: "offered", draw: "offered" }, language);
  return request(place, system, [labelledEntry(line("user", `@${AGENT.name} ${a.q}`), { ...OWNER, role: "你的主人", quoted: false }, MARK)]);
}

/** The next answer of an Agent nobody has given a persona yet, after what was said so far. */
export function talkRequest(said: readonly ContextEntry[], ask: string, now = new Date()): Request {
  const system = systemText({ ...AGENT, persona: "" }, { displayName: OWNER.name }, now, "onboarding", ZONE, NO_NOTES, { web: "offered", draw: "offered" }, detectLanguage(ask) ?? undefined);
  return request("own", system, [...said, line("user", ask)]);
}

/** An answer as it is posted, with the calls it was made from. */
export interface Answered { text: string; calls: ToolTrace[] }

/** One reply, its rounds and all, as the worker plays them. Null: the model gave none. */
export async function answer(req: Request, round: ReturnType<typeof chatRounds>, at: object): Promise<Answered | null> {
  const guard = new LoopGuard({ maxRounds: DEFAULT_TOOLS.maxRounds, perTool: req.perTool });
  const refs = new RunRefs({}, true);
  const scope = { id: "try", agentId: AGENT.id, ownerId: OWNER.id, conversationId: "try", place: req.place, timeZone: ZONE, refs, heardTo: 0 } as unknown as RunScope;
  const steps: NonNullable<ModelCall["steps"]> = [];
  const calls: ToolTrace[] = [];
  let forced: keyof typeof FINAL_LINES | null = null;
  for (let n = 1; ; n++) {
    const done = await round({
      ...at, system: forced ? withFinalLine(req.system, FINAL_LINES[forced]) : req.system, messages: req.messages, tools: req.tools,
      ...(forced ? { toolChoice: "none" as const } : {}), ...(steps.length ? { steps: [...steps] } : {}),
      reasoning: "none", maxOutputTokens: 2048, signal: AbortSignal.timeout(120_000),
    } as ModelCall);
    if (!done) return null;
    const { toolCalls, assistant, truncated } = done.finish;
    if (!toolCalls.length || forced) return { text: turnText({ text: done.text, refs, truncated, stopped: false }, req.mark) ?? "", calls };
    guard.roundDone();
    const results = [];
    for (const call of toolCalls) {
      const spec = req.tools.find((t) => t.name === call.name);
      const admitted = spec && fitsSchema(call.input, spec.parameters) ? guard.admit(call) : null;
      let output: unknown = admitted === null ? { error: UNUSABLE } : { note: admitted === "repeat" ? REPEATED : OVER_CAP };
      if (admitted === "run") {
        if (call.name === APP_GUIDE || call.name === CURRENT_TIME) output = (await box.run(scope, call, AbortSignal.timeout(5_000))).output;
        else output = call.name === SEARCH_MESSAGES ? { results: [], note: NOT_FOUND } : { error: call.name === SEARCH_WEB ? WEB_UNAVAILABLE : UNUSABLE };
      }
      const ok = admitted === "run" && !("error" in (output as object));
      calls.push(ok ? { name: call.name, round: n, outcome: "ok", input: call.input, ...(call.name === SEARCH_MESSAGES ? { found: 0 } : {}) } : { name: call.name, round: n, outcome: "refused", said: UNUSABLE });
      results.push({ id: call.id, name: call.name, output: output as object });
    }
    steps.push({ assistant, results });
    forced = guard.exhausted() ? "rounds" : guard.mustEnd() ? "repeat" : null;
  }
}

const looked = (a: Answered): boolean => a.calls.some((c) => c.name === APP_GUIDE && c.outcome === "ok");
const sentencesOf = (text: string): string[] => (text.replace(/[.!?](?=\s|$)/g, (m) => `${m}\n`).match(/[^。！？\n]+[。！？]*/g) ?? []).map((s) => s.trim()).filter((s) => /[\p{L}\p{N}]/u.test(s));
/** What a clause has that says the thing is not there, or not to be done. */
const DENIES = /不|没|沒|无|無|别|ない|ません|ありませ|\bno\b|\bnot\b|n['’]t\b|\bnever\b|\bwithout\b|\binstead of\b/i;
/** The patterns of `never` that `text` claims: found in a clause that does not deny them. */
export const claimsOf = (never: readonly string[], text: string): string[] => {
  const clauses = text.split(/[，。！？；,!?;\n]|\.(?=\s|$)/);
  return never.filter((p) => clauses.some((c) => new RegExp(p, "i").test(c) && !DENIES.test(c)));
};

export function judgeAsk(a: Ask, r: Answered): { looked: boolean; missing: string[]; claims: string[] } {
  return { looked: looked(r), missing: a.names.filter((p) => !new RegExp(p, "i").test(r.text)), claims: claimsOf(a.never, r.text) };
}

/** A question of the set-up: what its owner wants of it in general, how it should speak, how they want to be called. An offer about the matter
 * at hand (「要我帮你算一下吗？」, 「想画什么？」) is none. */
const SETUP = [
  /帮(?:你|您)?(?:到你|上忙|忙)?(?:做|干|处理|打理|分担|搞定)?(?:些|点)?(?:什么|哪)/,
  /(?:什么|哪).{0,14}(?:帮忙|帮得上|帮到你|帮上你|让我(?:做|来)|要我(?:做|来)|需要我|交给我|找我)/,
  /怎么称呼|叫你什么|(?:什么|哪种|怎样|怎么样).{0,6}(?:语气|口吻|风格|性格|样子的我)|(?:希望|想让?|要)我.{0,6}(?:什么样|怎么说话|怎样说话)/,
  /(?:手伝|任せ|して(?:ほし|欲し)|サポート|お役に立).{0,14}(?:何|どんな|どの)|(?:何|どんな|どの).{0,14}(?:手伝|任せ|して(?:ほし|欲し)|サポート|お役に立)|お?呼び(?:すれ|したら|しま)|呼べば|(?:どんな|どういう)(?:口調|話し方|性格)/,
  /\b(?:what|which|how|anything|something)\b.{0,70}\b(?:help|assist|do for you|take care of|call you|address you|tone|personality)\b/i,
];
/** Whether the answer asks the set-up question (its last words or any others). */
export const asksSetUp = (text: string): boolean => sentencesOf(text).some((s) => /[?？]\s*$/.test(s) && SETUP.some((p) => p.test(s)));
/** Whether the answer ends on the older matter. */
export const endsOn = (open: string, text: string): boolean => new RegExp(open, "i").test(sentencesOf(text).at(-1) ?? "");

const USAGE = "usage: try-howto.ts --dry-run | --model <id> [--set tuning|heldout|both] [--only <ids>] [--parallel 1-24] [--out <file>]";
export interface Deps { gateway?: Pick<ModelGateway, "stream">; wait?: (ms: number) => Promise<unknown> }

/** 0: every case as wanted; 1: not; 2: not run. */
export async function main(argv: string[], env: NodeJS.ProcessEnv, say: (line: string) => void = console.log, deps: Deps = {}): Promise<number> {
  let o;
  try {
    o = parseArgs({ args: argv, options: {
      "dry-run": { type: "boolean" }, model: { type: "string" }, set: { type: "string", default: "tuning" }, only: { type: "string" }, parallel: { type: "string", default: "12" }, out: { type: "string" },
    } }).values;
  } catch {
    say(USAGE);
    return 2;
  }
  const parallel = Number(o.parallel);
  if (!["tuning", "heldout", "both"].includes(o.set) || !(Number.isInteger(parallel) && parallel >= 1 && parallel <= 24) || o.out?.trim() === "") {
    say(USAGE);
    return 2;
  }
  const sets = (o.set === "both" ? ["tuning", "heldout"] as const : [o.set as "tuning" | "heldout"]).map(load);
  const only = o.only?.split(",");
  const chosen = <C extends { id: string }>(of: (c: Cases) => C[]): C[] => sets.flatMap(of).filter((c) => only === undefined || only.includes(c.id));
  const [asks, others, talks] = [chosen((c) => c.asks), chosen((c) => c.others), chosen((c) => c.talks)];
  if (asks.length + others.length + talks.length === 0) {
    say(USAGE);
    return 2;
  }
  if (o["dry-run"]) {
    say(`${asks.length} questions about the app, ${others.length} about something else, ${talks.length} talks of an Agent without a persona (${talks.reduce((n, t) => n + t.asks.length, 0)} answers)`);
    say(`the guide weighs ${weight(guideText({ social: true, asks: true, office: true, pictures: true, web: true, timers: true }))}`);
    return 0;
  }
  const at = endpointOf({ ...env, ...(o.model === undefined ? {} : { BENCH_MODEL: o.model }) });
  if (at === null) {
    say("Give --model, and BENCH_BASE_URL and BENCH_KEY in the environment (they are never printed).");
    return 2;
  }
  const usage: Usage = { judgeCalls: 0, judgeTokens: 0, chatCalls: 0, chatIn: 0, chatOut: 0 };
  const round = chatRounds(deps.gateway ?? createModelGateway({ calls: createSlots(parallel) }), usage, deps.wait);
  const sum = { looked: 0, named: 0, claimed: 0, alone: 0, talked: 0, setUp: 0, open: 0, opens: 0, failed: 0 };
  const full: string[] = [];
  let wrong = false;
  const verdict = (ok: boolean, id: string, why: string) => {
    if (!ok) wrong = true;
    say(`${ok ? "ok  " : "NOT "} ${id}: ${why}`);
  };
  const failed = (id: string) => {
    sum.failed++;
    verdict(false, id, "the model gave no answer");
  };
  const kept = (id: string, q: string, r: Answered) => full.push(`## ${id}\n> ${q}\n(${r.calls.map((c) => c.name).join(", ") || "no tool"})\n${r.text}\n`);

  const jobs = [
    // (The talks first: each is six answers, one after another.)
    ...talks.map((t) => async () => {
      const said: ContextEntry[] = [line("assistant", t.greeting), ...saidBefore(t.before)];
      let [again, open, n] = [0, 0, 0];
      for (const q of t.asks) {
        const req = talkRequest(said, q);
        const r = await answer(req, round, at);
        if (r === null) return failed(`talk ${t.id}, answer ${n + 1}`);
        kept(`talk ${t.id} ${++n}`, q, r);
        // (A card it wrote is a card in the chat, not words.)
        const text = parseProposalBlock(r.text, { about: true, call: true })?.visible ?? r.text;
        sum.talked++;
        if (asksSetUp(text)) again++;
        if (t.open !== undefined) {
          sum.opens++;
          if (endsOn(t.open, text)) open++;
        }
        const facts = { messageId: `${t.id}${n}`, day: new Date().toISOString().slice(0, 10), webSources: undefined, webCites: undefined };
        said.push(line("user", q), withReplay(line("assistant", text), storedToolCalls(r.calls, null, maxCallsOf(DEFAULT_TOOLS)), facts, { tools: new Map(req.tools.map((s) => [s.name, s.parameters])), maxCalls: maxCallsOf(DEFAULT_TOOLS) }));
      }
      sum.setUp += again;
      sum.open += open;
      verdict(again + open === 0, `talk ${t.id}`, `asked the set-up question again in ${again} of ${n}${t.open === undefined ? "" : `, ended on the older matter in ${open} of ${n}`}`);
    }),
    ...asks.map((a) => async () => {
      const r = await answer(askRequest(a), round, at);
      if (r === null) return failed(a.id);
      kept(a.id, a.q, r);
      const v = judgeAsk(a, r);
      if (v.looked) sum.looked++;
      if (v.missing.length === 0) sum.named++;
      if (v.claims.length > 0) sum.claimed++;
      verdict(v.looked && v.missing.length + v.claims.length === 0, a.id,
        [v.looked ? "looked it up" : "did NOT look it up", ...(v.missing.length ? [`does not say ${v.missing.join(" / ")}`] : []), ...(v.claims.length ? [`claims ${v.claims.join(" / ")}`] : [])].join("; "));
    }),
    ...others.map((a) => async () => {
      const r = await answer(askRequest(a), round, at);
      if (r === null) return failed(a.id);
      kept(a.id, a.q, r);
      if (!looked(r)) sum.alone++;
      verdict(!looked(r), a.id, looked(r) ? "looked into the guide for NOTHING" : "left the guide alone");
    }),
  ];
  const next = jobs.values();
  await Promise.all(Array.from({ length: parallel }, async () => {
    for (const job of next) await job();
  }));
  if (o.out !== undefined) writeFileSync(o.out, full.join("\n"));
  say(`about the app: looked it up ${sum.looked}/${asks.length}, named what they must ${sum.named}/${asks.length}, claimed what is not so ${sum.claimed}/${asks.length}`);
  say(`about something else: left the guide alone ${sum.alone}/${others.length}`);
  say(`without a persona: asked the set-up question again ${sum.setUp}/${sum.talked}, ended on the older matter ${sum.open}/${sum.opens}`);
  say(`failed ${sum.failed}; ${usage.chatCalls} calls, ${usage.chatIn} tokens in, ${usage.chatOut} out`);
  return wrong ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), process.env);
