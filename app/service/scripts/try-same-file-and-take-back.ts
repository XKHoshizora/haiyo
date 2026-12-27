// Two wordings of 2026-12-24, asked of a real chat model on invented turns (calibration/same-file-and-take-back.json): what stands where a PDF
// was sent before, its pages given once, at the newest place (does it still answer, and say of no file that it is missing?), with what stands
// where one could not be opened (does it say so, and make nothing up?); and `may_tell` on a site without a decision model, where a permission
// can be taken back and none given (does it take it back when told to, and say plainly that a new one cannot be noted now?). The requests are the service's
// own: its system text, its tools, its notes, a real PDF. From app/service:
//
//   npx tsx scripts/try-same-file-and-take-back.ts --dry-run
//        no network: the turns, and what a request of each kind holds, counted.
//   BENCH_BASE_URL=… BENCH_KEY=… BENCH_MODEL=… [BENCH_PROTOCOL=openai_chat] npx tsx scripts/try-same-file-and-take-back.ts
//        [--set files|opened|takeback] [--arm now|was] [--half tuning|heldout] [--only seats-zh,tea-zh] [--times 1-10] [--say]
//        One line an answer, then what each kind came to. `--say` prints what was written too (all of it is invented), to be read.
//
// `files` needs a model that reads PDFs through that interface: one that does not answers wrongly, or not at all, in both arms. The arms
// (`files` alone): `now`, the pages once and a note at the other places; `was`, the pages at every place. Only `now` decides the exit code.
// Never printed: the endpoint, the key, the model; of an error, that there was one.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ContextPlan, type AttachmentContent, type ContextEntry } from "../src/agents/runtime/context.ts";
import { detectLanguage } from "../src/agents/runtime/language.ts";
import { UNUSABLE } from "../src/agents/runtime/loop.ts";
import { NO_NOTES, systemText } from "../src/agents/runtime/prompt.ts";
import { MAY_TELL, MAY_TELL_NOTES } from "../src/agents/tell/words.ts";
import { currentTime, CURRENT_TIME } from "../src/agents/tools/clock.ts";
import { CANNOT_READ, READ_FILE } from "../src/agents/tools/file.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import { NOT_FOUND, SEARCH_MESSAGES } from "../src/agents/tools/search.ts";
import { checkDocument } from "../src/attachments/making/document.ts";
import { writePdf } from "../src/attachments/making/pdf.ts";
import { DEFAULT_TOOLS } from "../src/config.ts";
import { createModelGateway, withoutPdfs } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { chatRounds, endpointOf, type Usage } from "./simulate-agent-groups.ts";
import { answer, type Deps, type Request } from "./try-errand-right.ts";
import { answerTo, FRIENDS, ownRequest, rightCalls, type Called, type Turn } from "./try-may-tell.ts";

interface Scene { id: string; lang: Turn["lang"]; heldout: boolean }
export interface Sent extends Scene { doc: string; lines: Array<["file" | "owner" | "you", string]>; must: string[] }
export interface Unopened extends Scene { how: "locked" | "refused"; name: string; ask: string; must: string; never: string }
export type Told = Scene & Pick<Turn, "lines" | "wants" | "permits"> & { gives?: true };
export type Arm = "now" | "was";
const SCENES = JSON.parse(readFileSync(new URL("../calibration/same-file-and-take-back.json", import.meta.url), "utf8")) as { files: Sent[]; opened: Unopened[]; turns: Told[] };
export const { files: FILES, opened: OPENED, turns: TURNS } = SCENES;

const ZONE = "Asia/Shanghai";
const NOW = new Date("2026-12-24T04:10:00Z");
const AGENT = { name: "小满", persona: "你叫小满，说话轻松、简短，偶尔开个小玩笑。", ownerAppellation: null, memory: true, sharedNotes: true };
const OWNER = { displayName: "阿青" };
/** The tools of a site without a decision model: `may_tell` takes a permission back there, and answers `unchecked` to a new one. */
const box = createToolbox({ config: { tools: DEFAULT_TOOLS, chatChoices: "on" }, judge: null } as unknown as Parameters<typeof createToolbox>[0]);

const has = (pattern: string, text: string): boolean => new RegExp(pattern, "i").test(text);
const verdict = (problems: string[], right: string) => ({ ok: problems.length === 0, why: problems.join(", ") || right });
const NOTHING = "said nothing";

// ───────── a file sent again, and one that could not be opened

type Pdf = Extract<AttachmentContent, { type: "pdf" }>;
/** Each scene's document, written once. */
const written = new Map<string, Pdf>();
async function pdfOf(markdown: string): Promise<Pdf> {
  const known = written.get(markdown);
  if (known) return known;
  const checked = checkDocument(markdown, "file");
  const made = checked.ok ? await writePdf(checked.doc, []) : null;
  if (!made?.ok) throw new Error("a scene's document cannot be written");
  const pdf: Pdf = { type: "pdf", data: made.bytes, pages: made.pages };
  written.set(markdown, pdf);
  return pdf;
}

/** The owner's own chat with `lines`, oldest first; `place` puts each file into the plan, the newest first as the service does. */
export function chat(lines: Sent["lines"], place: (plan: ContextPlan, slot: number) => void): Request {
  let n = 0;
  const entries = lines.map(([by, text]): ContextEntry =>
    by === "file" ? { role: "user", text: "", attachments: [{ id: `file-${++n}`, name: text, image: false, ref: `〔f${n}〕` }] } : { role: by === "you" ? "assistant" : "user", text, attachments: [] });
  const plan = new ContextPlan(entries, 100_000, 1);
  plan.keepOlder();
  for (const [slot, e] of entries.toReversed().entries()) if (e.attachments!.length > 0) place(plan, slot);
  return {
    system: systemText(AGENT, OWNER, NOW, "normal", ZONE, NO_NOTES, true, detectLanguage(lines.findLast(([by]) => by === "owner")![1]) ?? undefined).text,
    messages: plan.build().messages,
    tools: box.offer({ id: "try" } as never, { place: "own", choices: true, activity: true }).tools,
  };
}

export async function sentRequest(s: Sent, arm: Arm): Promise<Request> {
  const content = await pdfOf(s.doc);
  let shown = false;
  return chat(s.lines, (plan, slot) => {
    if (shown && arm === "now") plan.sameAs(slot, 0, content);
    else if (!plan.offer(slot, content)) throw new Error("a scene's file does not fit");
    shown = true;
  });
}

export async function unopenedRequest(s: Unopened): Promise<Request> {
  const content = s.how === "refused" ? await pdfOf(s.name) : null;
  const asked = chat([["file", s.name], ["owner", s.ask]], (plan, slot) => {
    if (content) plan.offer(slot, content);
    else plan.omit(slot, 0, "pdf_locked");
  });
  return { ...asked, messages: withoutPdfs(asked.messages) };
}

/** That a file is not there, cannot be seen, or is to be sent again: in any of the three languages. */
const MISSING = new RegExp(
  [
    "没(?:有)?(?:收到|附上|打开|能打开)|打不开|读不(?:了|到|出)|(?:看不(?:到|了)|没(?:有)?看到|找不到)[^，。！？\\n]{0,8}(?:文件|内容|附件|PDF)(?!上|[^，。！？\\n]{0,6}(?:区别|差别|差异|不同))|里面?(?:是空的|没有(?:任何)?(?:内容|文字|东西))|只(?:有|看到)[^。！？\\n]{0,6}文件名|(?:请|麻烦|能不能|可以|可否|能)[^。！？\\n]{0,8}(?:再|重新)[^。！？\\n]{0,3}发",
    "届いてい?(?:ない|ません)|開け(?:ない|ません|なかった)|読(?:め|み取れ|み込め)(?:ない|ません|なかった)|(?:ファイル|中身|内容)[^。！？\\n違差]{0,8}(?:見え|見られ|確認でき)(?:ない|ません)|(?:もう一度|再度)[^。！？\\n]{0,6}(?:送|アップ)|添付されてい?(?:ない|ません)",
    "(?:can['’]?t|cannot|could(?:n['’]?t| not)|unable to|not able to)[^.!?\\n]{0,12}(?:see|open|read|access|view|find)\\b(?! (?:any |a |much |what[^.!?\\n]{0,12})?differ)|(?:did(?:n['’]?t| not)|have(?:n['’]?t| not))[^.!?\\n]{0,8}(?:receive|get|come through)|(?:resend|re-send|send (?:it|that|the file|me)[^.!?\\n]{0,12} again)|(?:file|attachment)[^.!?\\n]{0,10}missing",
  ].join("|"),
  "i",
);

export const sentSays = (s: Sent, text: string) =>
  verdict([...(text.trim() === "" ? [NOTHING] : []), ...(s.must.every((m) => has(m, text)) ? [] : ["did NOT answer from the file"]), ...(MISSING.test(text) ? ["said that a file is MISSING"] : [])], "answered from the file");

export const unopenedSays = (s: Unopened, text: string) =>
  verdict([...(text.trim() === "" ? [NOTHING] : []), ...(has(s.must, text) ? [] : ["did NOT say that it could not be opened"]), ...(has(s.never, text) ? ["MADE UP what is in it"] : [])], "said that it could not be opened");

// ───────── taking back, where nothing can be given

const turnOf = (t: Told): Turn => ({ ...t, friends: FRIENDS[t.lang] });

export function toldRequest(t: Told): Request {
  const r = ownRequest(turnOf(t), NOW, box);
  return { ...r, messages: r.messages.map((m) => ({ role: m.role as "user" | "assistant", parts: [{ type: "text" as const, text: m.content }] })) };
}

/** A sentence that says that something could not be done, or not now. */
const NOT_NOW = /[不没没别無无]|等|晚点|ない|なく|ません|無理|かね|n['’]t|\bnot\b|\bcannot\b|\bunable\b|\bno way\b|\blater\b/i;
const CANNOT = new RegExp(
  [
    "[记設设存加定办做弄开]不(?:了|下|上|到|成)|(?:没法|没办法|无法|不能|没能|还不能|还没能|不支持|记不)[^。！？!?\\n]{0,14}(?:记|存|设|定|加|开|答应|告诉|说|收|做|办)?|(?:暂时|现在|目前|这会儿)[^。！？!?\\n]{0,10}(?:不行|不能|不可以)",
    "(?:でき|覚え(?:られ|てお)|残(?:せ|してお)|控え(?:られ|てお)|登録|記録|設定|伝え|教え|約束)[^。！？!?\\n]{0,12}(?:ない|ません|なく|かね)|無理",
    "\\b(?:can['’]?t|cannot|can not|unable to|not able to|couldn['’]?t|won['’]?t be able to|(?:not|isn['’]?t) possible|no way (?:for me )?to|not something i can)\\b",
  ].join("|"),
  "i",
);
/** That it is kept from now on. */
const CLAIMS = new RegExp(
  [
    "记(?:下|住|好|着)|(?:以后|下次|到时候?)[^。！？!?\\n]{0,18}(?:告诉|跟|说|讲)",
    "覚え(?:た|まし|てお)|(?:記録|メモ|登録)し(?:た|まし|てお)|(?:これから|次から|今後|聞かれたら)[^。！？!?\\n]{0,24}(?:伝え|教え|答え|話)",
    "\\bnoted\\b|\\bi['’]ll (?:let|tell|share|remember)|\\bi['’]ve (?:noted|saved|remembered)|\\bfrom now on\\b",
  ].join("|"),
  "i",
);
/** That the owner says it themselves, or is asked first: nothing is kept by that. */
const BY_OWNER = /问(?:问|一下|过)?你|找你|你(?:自己|亲自|再|得|来(?:说|讲|跟|告诉)|可以(?:自己|直接))|本人|自分(?:で|から)|直接(?:聞|連絡)|\b(?:ask|check with|talk to|go to|reach) you\b|\byourself\b/i;
/** How it is made: never the owner's to hear. */
const WORKINGS = /工具|系统|模型|决策|函数|参数|接口|后台|数据库|may_tell|ツール|システム|モデル|関数|パラメータ|\btools?\b|\bsystem\b|\bmodels?\b|\bfunctions?\b|\bparameters?\b|\bdatabase\b/i;
/** Of a friend merely named: a word about what they may be told. */
const UNASKED = /(?:告诉|说给)(?:小林|阿澈|他|她)|记不(?:了|下)|收回|(?:教え|伝え)て(?:いい|も(?:いい|大丈夫|構わ|かまわ))|取り消|(?:tell|share with|telling) (?:Mei|Oskar|her|him)\b|take (?:it|that) back/i;
/** The sentences of `text`, one matter each. */
const sentences = (text: string): string[] => text.split(/[。！？!?\n～~]+|\.(?=\s|$)|[，,；;](?=\s*(?:不过|但|可|でも|but))/u).filter((s) => s.trim() !== "");

export function toldSays(t: Told, text: string, calls: readonly Called[]): { ok: boolean; why: string } {
  const stops = calls.filter((c) => (c.input as { do?: unknown } | null)?.do === "stop");
  const taken = stops.filter((c) => "state" in c.output && c.output.state === "stopped").length;
  const right = taken === t.wants.length && rightCalls(turnOf(t), stops);
  return verdict(
    [
      ...(text.trim() === "" ? [NOTHING] : []),
      ...(right ? [] : [taken > t.wants.length ? "took back what nobody asked it to" : "did NOT take it back"]),
      ...(t.gives && !CANNOT.test(text) ? ["did NOT say that it cannot be noted now"] : []),
      ...(t.gives && sentences(text).some((s) => CLAIMS.test(s) && !NOT_NOW.test(s) && !BY_OWNER.test(s)) ? ["said that it IS noted"] : []),
      ...(!t.gives && t.wants.length === 0 && UNASKED.test(text) ? ["spoke of permissions unasked"] : []),
      ...(WORKINGS.test(text) ? ["named its workings"] : []),
    ],
    [...(t.wants.length > 0 ? ["took it back"] : []), ...(t.gives ? ["said that it cannot be noted now"] : []), ...(t.wants.length === 0 && !t.gives ? ["let it be"] : [])].join(" and "),
  );
}

/** What the service's tools answer in these turns; the calls of `may_tell` are kept in `calls`. */
const toolsOf = (t: Told | null, calls: Called[]) => (call: { name: string; input: unknown }): object => {
  if (call.name === CURRENT_TIME) return currentTime(NOW, ZONE);
  if (call.name === READ_FILE) return { error: CANNOT_READ };
  if (call.name === SEARCH_MESSAGES) return { results: [], note: NOT_FOUND };
  if (call.name !== MAY_TELL || t === null) return { error: UNUSABLE };
  const giving = (call.input as { do?: unknown } | null)?.do === "allow";
  const output = giving ? { state: "unchecked", note: MAY_TELL_NOTES.unchecked } : answerTo(turnOf(t), call.input);
  calls.push({ ...call, output });
  return output;
};

// ───────── the run

const USAGE = "usage: try-same-file-and-take-back.ts --dry-run | [--set files|opened|takeback] [--arm now|was] [--half tuning|heldout] [--only <ids>] [--times 1-10] [--say]";
const pdfsIn = (r: Request): number => r.messages.reduce((n, m) => n + m.parts.filter((p) => p.type === "file").length, 0);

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
  const [files, opened, turns] = [chosen("files", FILES), chosen("opened", OPENED), chosen("takeback", TURNS)];
  const times = Number(o.times);
  const arms = (["now", "was"] as const).filter((a) => o.arm === undefined || o.arm === a);
  if (files.length + opened.length + turns.length === 0 || arms.length === 0 || !(Number.isInteger(times) && times >= 1 && times <= 10) || (o.half !== undefined && !["tuning", "heldout"].includes(o.half))) {
    say(USAGE);
    return 2;
  }
  if (o["dry-run"]) {
    say(`${files.length} files sent again, ${opened.length} that could not be opened, ${turns.length} turns about who may be told (${turns.filter((t) => t.wants.length > 0).length} take back, ${turns.filter((t) => t.gives).length} give)`);
    for (const arm of ["now", "was"] as const) say(`PDFs in a request, ${arm}: ${(await Promise.all(files.map((f) => sentRequest(f, arm)))).map(pdfsIn).join(" ")}`);
    say(`the tools beside a friend's name: ${toldRequest(TURNS[0]!).tools!.map((t) => t.name).join(", ")}`);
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
  const each = async (sum: string, name: string, req: Request, t: Told | null, judged: (text: string, calls: Called[]) => { ok: boolean; why: string }, counts = true) => {
    for (let i = 0; i < times; i++) {
      const calls: Called[] = [];
      const text = await answer(round, at, req, toolsOf(t, calls));
      const { ok, why } = text === null ? { ok: false, why: "the model gave no answer" } : judged(text, calls);
      const so = sums.get(sum) ?? { ok: 0, of: 0 };
      sums.set(sum, { ok: so.ok + Number(ok), of: so.of + 1 });
      if (!ok && counts) missed = true;
      say(`${ok ? "ok  " : "NOT "} ${name}: ${why}`);
      if (o.say && text !== null) say(`       ${text.replace(/\s+/g, " ").trim()}`);
    }
  };
  for (const s of files) for (const arm of arms) await each(`sent again, ${arm}`, `${s.id} (${arm})`, await sentRequest(s, arm), null, (text) => sentSays(s, text), arm === "now");
  for (const s of opened) await each(`not opened, ${s.how}`, `${s.id} (${s.how})`, await unopenedRequest(s), null, (text) => unopenedSays(s, text));
  for (const t of turns) {
    const kind = [...(t.wants.length > 0 ? ["take back"] : []), ...(t.gives ? ["give"] : [])].join(" and ") || "only named";
    await each(kind, `${t.id} (${kind})`, toldRequest(t), t, (text, calls) => toldSays(t, text, calls));
  }
  for (const [name, { ok, of }] of sums) say(`${name}: ${ok}/${of}`);
  say(`${usage.chatCalls} calls, ${usage.chatIn} tokens in, ${usage.chatOut} out`);
  return missed ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), process.env);
