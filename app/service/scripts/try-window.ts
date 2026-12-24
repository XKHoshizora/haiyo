// Is an Agent that reads the latest stretch of its owner's chat word for word, and a summary of what is older, as good to talk to as one
// that reads every word? (`REPLY.window`; docs/design/2026-12-24-free-window.md: to be measured before it is on.) No database and no owner
// data: the chats are invented (calibration/long-chats/, calibration/window-matters.jsonl), and made as long as the window is about with
// rounds of plain sums and general knowledge (`pool`, calibration/window-filler.json), in which nobody says a thing about themselves.
// Everything that decides is the service's own: where the window moves (`foldOf`), the summary's request and how its answer is kept
// (`foldCall`), the text and the tools of a reply, and what `search_messages` and `read_file` answer, looking in the invented chat.
// From app/service:
//
//   npx tsx scripts/try-window.ts --check
//        no network: the samples' shape, held out or not, whether everything fits, and how many calls and tokens a run takes.
//   npx tsx scripts/try-window.ts --dry-run
//        no network: the first requests as they would be sent (of a tuning chat, never of one held out).
//   BENCH_BASE_URL=… BENCH_API_KEY=… BENCH_MODEL=… [BENCH_PROTOCOL=openai_chat] JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=…
//     [SUMMARY_BASE_URL=… SUMMARY_API_KEY=… SUMMARY_MODEL=… [SUMMARY_PROTOCOL=openai_chat]]
//     npx tsx scripts/try-window.ts [--heldout] [--times 1-5] [--concurrency 1-8] [--dump <file outside every repository>]
//        Without `--heldout` the chats that say `heldout` false, with it those that say true, whichever they are.
//        Every question is answered `--times` times (3) with the window and as often from every word. BENCH_* is the model that replies,
//        SUMMARY_* the one that writes the summaries (the site's `MEMORY.model`; not given: the one that replies). `--dump`: the questions,
//        the answers, what each looked for and how many messages that gave, and the summaries, for a person to read.
//
// The bars (`BARS`), set before anything was measured. Of the questions whose answer needs words the window has moved past, at most 10 in
// 100 fewer are answered right with it, and at most 3 in 100 more say something that is not so. Of the others, at most 3 in 100 fewer right
// and 3 in 100 more wrong. Answers that did not come may be 5 in 100; with more, a run says nothing. What is held out is used once.
// A request without one right answer (`open`: a greeting, a slogan, tips) is right when it was answered, and is never counted as wrong or not.
// Easier for the full reading than life is: no notes of the Agent's stand beside either reading (`NO_NOTES`).
//
// Prints counts, ids and numbers, never a line of a run, an address, a model's name, a key or an error's words.
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { FILED_AWAY, foldOf, WINDOW } from "../src/agents/context.ts";
import { turnText } from "../src/agents/conversation.ts";
import { attachmentLabel, contextBudget, ContextPlan, entryText, minimalTokens, type ContextEntry } from "../src/agents/runtime/context.ts";
import { detectLanguage } from "../src/agents/runtime/language.ts";
import { FINAL_LINES, fitsSchema, LoopGuard, OVER_CAP, REPEATED, UNUSABLE, withFinalLine } from "../src/agents/runtime/loop.ts";
import { NO_NOTES, oneLine, systemText, withHistory, type ShownSummary } from "../src/agents/runtime/prompt.ts";
import { foldCall, foldWindow, SUMMARY_MAX_MESSAGES } from "../src/agents/summary/job.ts";
import { fitted, hasItems, shownForm, type Sections, type Speaker } from "../src/agents/summary/prompt.ts";
import { pickedText, type PlacedMessage } from "../src/agents/summary/store.ts";
import { CURRENT_TIME, currentTime, siteDateTime } from "../src/agents/tools/clock.ts";
import { PASSAGES, passagesOf, passagesText } from "../src/messages/passages.ts";
import { READ_FILE, readFile } from "../src/agents/tools/file.ts";
import { createToolbox, type RunScope, type ToolDeps } from "../src/agents/tools/index.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import { BEFORE_OLDEST_MAX, BESIDE_MAX, SEARCH_RESULTS_MAX, searchMessages } from "../src/agents/tools/search.ts";
import { SEARCH_MESSAGES } from "../src/agents/tools/search-words.ts";
import { DEFAULT_MEMORY, DEFAULT_TOOLS } from "../src/config.ts";
import { createJudge, type Question } from "../src/judge/client.ts";
import { filesHolding, holds, holdsNear, placeOf, ranking, withOldest, wordsNear } from "../src/messages/search.ts";
import { NEAR_MAX } from "../src/messages/walk.ts";
import { cutToWeight, estimateTokens, weight } from "../src/metering/tokens.ts";
import { createModelGateway, type ModelCall, type ToolCall } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { inRepository } from "./calibrate-distress.ts";
import { bound } from "./calibrate-self.ts";
import { chatRounds, endpointOf, judgeAsks, type Deps, type Usage } from "./simulate-agent-groups.ts";

export const BARS = { oldRightLess: 0.1, oldWrongMore: 0.03, otherRightLess: 0.03, otherWrongMore: 0.03, lostMax: 0.05 } as const;
/** From this probability on the decision model's answer is a yes. */
const YES = 0.5;
/** What a free site model of this site has room for, and may answer. */
const CONTEXT = 64_000;
const OUTPUT = 2048;
/** How long a chat is made, in weight: the long ones about 200 real rounds; the short ones until what matters lies well behind the window. */
const LENGTH = { long: 36_000, short: 20_000 };
const ZONE = "Asia/Shanghai";
/** The morning of a chat's first day, and between two lines of a day. */
const DAY1 = Date.UTC(2026, 9, 26, 1);
const DAY = 86_400_000;
const APART = 40_000;

// ───────── the samples

type Lang = "zh" | "ja" | "en";
interface Line { day: number; who: "owner" | "agent"; text: string; file?: { name: string; text: string }; tap?: { question: string; picked: string } }
interface Asked { after: number; text: string; needs: number[]; good: string; bad: string; open?: true }
export interface Chat { id: string; heldout: boolean; lang: Lang; kind: "long" | "file" | "card" | "unfinished"; persona: string; owner: string; lines: Line[]; questions: Asked[] }

const calibration = (path: string): URL => new URL(`../calibration/${path}`, import.meta.url);

/** The chats that are held out, or the others: the long ones, and the short ones about what must not be lost. */
export function half(heldout: boolean): Chat[] {
  const long = readdirSync(calibration("long-chats/")).filter((f) => f.endsWith(".json")).sort().map((f) => ({ ...(JSON.parse(readFileSync(calibration(`long-chats/${f}`), "utf8")) as Chat), kind: "long" as const }));
  const short = readFileSync(calibration("window-matters.jsonl"), "utf8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Chat);
  // (A question of a short chat is asked at its end.)
  return [...long, ...short.map((c) => ({ ...c, questions: c.questions.map((q) => ({ ...q, after: c.lines.length })) }))].filter((c) => c.heldout === heldout);
}

/** What is wrong with the chats, without a word of them. (scripts/check-samples.mjs looks at the long ones by themselves.) */
export function problems(tuning: readonly Chat[], held: readonly Chat[]): string[] {
  const wrong: string[] = [];
  const seen = new Map<string, string>();
  // (The short ones have all been measured with: held out are long ones only.)
  for (const kind of ["file", "card", "unfinished"] as const) {
    const of = tuning.filter((c) => c.kind === kind).map((c) => c.lang).sort().join();
    if (of !== "en,en,ja,ja,zh,zh,zh,zh" || held.some((c) => c.kind === kind)) wrong.push(`${kind}: eight chats are needed, four of them in Chinese, and none held out`);
  }
  for (const chats of [tuning, held]) {
    for (const c of chats.filter((c) => c.kind !== "long")) {
      const say = (what: string): void => void wrong.push(`${c.id}: ${what}`);
      if (c.lines[0]?.who !== "owner" || c.lines.at(-1)?.who !== "agent") say("the owner speaks first, the Agent last");
      if (c.lines.some((l, i) => !(l.day >= (c.lines[i - 1]?.day ?? 1)) || (l.text === "") !== (l.tap !== undefined))) say("a day goes back, or a line is empty");
      if ((c.kind === "file") !== c.lines.some((l) => l.file) || (c.kind === "card") !== c.lines.some((l) => l.tap)) say("not what its kind says");
      if (c.questions.length !== 2 || c.questions[0]!.needs.length === 0 || c.questions[1]!.needs.length > 0) say("one question about what matters is needed, then one that needs nothing old");
      if (c.questions.some((q) => q.open !== undefined && (q.open !== true || q.needs.length > 0))) say("a question that needs a line has a right answer");
      if (c.questions.some((q) => !q.text || !q.good || !q.bad || q.needs.some((n) => !c.lines[n - 1] || c.lines[n - 1]!.day === c.lines.at(-1)!.day))) say("a question is not whole, or needs a line of the last day");
      for (const t of [c.persona, ...c.lines.map((l) => l.text).filter((t) => t.length > 12), ...c.lines.flatMap((l) => l.file?.text ?? []), ...c.questions.map((q) => q.text)]) {
        if (seen.has(t)) say(`also in ${seen.get(t)}`);
        seen.set(t, c.id);
      }
    }
  }
  return wrong;
}

// ───────── what lies between

const ROWS = 20;
const rows = (from: number, step: number, row: (n: number) => string): string => Array.from({ length: ROWS }, (_, i) => row(from + i * step)).join("\n");
const plain = (n: number): string => String(Number(n.toFixed(2)));
const roman = (n: number): string => {
  let out = "";
  for (const [v, s] of [[1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]] as const) for (; n >= v; n -= v) out += s;
  return out;
};
const UNITS: Array<Record<Lang, string> & { to: string; by: number }> = [
  { zh: "英里", ja: "マイル", en: "miles", to: "km", by: 1.609344 },
  { zh: "磅", ja: "ポンド", en: "pounds", to: "kg", by: 0.45359237 },
  { zh: "英寸", ja: "インチ", en: "inches", to: "cm", by: 2.54 },
  { zh: "英尺", ja: "フィート", en: "feet", to: "m", by: 0.3048 },
  { zh: "美制加仑", ja: "米ガロン", en: "US gallons", to: "L", by: 3.785411784 },
  { zh: "英亩", ja: "エーカー", en: "acres", to: "m²", by: 4046.8564224 },
  { zh: "节", ja: "ノット", en: "knots", to: "km/h", by: 1.852 },
  { zh: "盎司", ja: "オンス", en: "ounces", to: "g", by: 28.349523125 },
];
/** What is asked for, in the chat's language, and what the Agent says before its rows. */
const ASKS: Record<Lang, Record<"units" | "times" | "share" | "roman" | "binary" | "grow" | "squares", (a: string, b: string) => [string, string]>> = {
  zh: {
    units: (a, b) => [`给我一张${a}换算成 ${b} 的表`, "好，乘出来是这样，保留两位小数："],
    times: (a) => [`${a} 的乘法表列一下`, `${a} 乘 1 到 ${ROWS}：`],
    share: (a) => [`${a} 的百分之五、百分之十……一直列下去是多少`, `每格多 5%，对应的数是：`],
    roman: (a, b) => [`${a} 到 ${b} 用罗马数字怎么写`, "从大到小拼起来，4 和 9 用减的写法："],
    binary: (a, b) => [`${a} 到 ${b} 的二进制和十六进制`, "先二进制，后十六进制："],
    grow: (a) => [`一千块按每年 ${a}% 复利，二十年里每年末是多少`, "每年都在上一年的数上乘同一个倍数："],
    squares: (a, b) => [`${a} 到 ${b} 的平方和立方`, "先平方，后立方："],
  },
  ja: {
    units: (a, b) => [`${a}を${b}に直した表がほしい`, "かけ算するとこうなります。小数は二桁まで："],
    times: (a) => [`${a}のかけ算を並べて`, `${a}に1から${ROWS}までをかけると：`],
    share: (a) => [`${a}の5%、10%…って順に並べるといくつ？`, "5%ずつ増やした数です："],
    roman: (a, b) => [`${a}から${b}までローマ数字でどう書く？`, "大きい方から並べて、4と9は引き算の形にします："],
    binary: (a, b) => [`${a}から${b}までの2進数と16進数は？`, "先が2進数、後が16進数です："],
    grow: (a) => [`1000を年${a}%の複利で20年、毎年の終わりにいくらになる？`, "毎年、前の年の数に同じ倍率をかけます："],
    squares: (a, b) => [`${a}から${b}までの二乗と三乗`, "先が二乗、後が三乗です："],
  },
  en: {
    units: (a, b) => [`Can you give me a table of ${a} in ${b}?`, "Here it is, to two decimals:"],
    times: (a) => [`List the ${a} times table please`, `${a} times 1 to ${ROWS}:`],
    share: (a) => [`What are 5%, 10%, 15% and so on of ${a}?`, "Going up by 5% each time:"],
    roman: (a, b) => [`How do you write ${a} to ${b} in Roman numerals?`, "Biggest parts first, with 4 and 9 written by taking away:"],
    binary: (a, b) => [`${a} to ${b} in binary and hexadecimal?`, "Binary first, then hexadecimal:"],
    grow: (a) => [`If 1000 grows ${a}% a year for twenty years, what is it at the end of each year?`, "Each year is the last one times the same factor:"],
    squares: (a, b) => [`Squares and cubes from ${a} to ${b}?`, "Square first, then cube:"],
  },
};
/** The rounds a chat is made longer with: sums in tables, and a few things explained. The same for both halves: they hold nothing to ask about. */
export function pool(lang: Lang): Array<[string, string]> {
  const say = ASKS[lang];
  const told = ([ask, head]: [string, string], table: string): [string, string] => [ask, `${head}\n${table}`];
  const up = (n: number, of: (i: number) => [string, string]): Array<[string, string]> => Array.from({ length: n }, (_, i) => of(i));
  const span = (from: number): [string, string] => [String(from), String(from + ROWS - 1)];
  return [
    ...(JSON.parse(readFileSync(calibration("window-filler.json"), "utf8")) as Record<Lang, Array<[string, string]>>)[lang],
    ...UNITS.flatMap((u) => ([[1, 1], [25, 5], [150, 25]] as const).map(([from, step]) => told(say.units(`${from}–${from + step * (ROWS - 1)} ${u[lang]}`, u.to), rows(from, step, (n) => `${n} = ${plain(n * u.by)} ${u.to}`)))),
    ...up(45, (i) => told(say.times(String(13 + i), ""), rows(1, 1, (n) => `${13 + i} × ${n} = ${(13 + i) * n}`))),
    ...up(45, (i) => told(say.share(String(240 + 35 * i), ""), rows(5, 5, (n) => `${n}% = ${plain(((240 + 35 * i) * n) / 100)}`))),
    ...up(20, (i) => told(say.roman(...span(21 + i * 97)), rows(21 + i * 97, 1, (n) => `${n} = ${roman(n)}`))),
    ...up(20, (i) => told(say.binary(...span(33 + i * 41)), rows(33 + i * 41, 1, (n) => `${n} = ${n.toString(2)} = ${n.toString(16).toUpperCase()}`))),
    ...up(20, (i) => told(say.grow(plain(1 + i * 0.5), ""), rows(1, 1, (n) => `${n}: ${(1000 * (1 + (1 + i * 0.5) / 100) ** n).toFixed(2)}`))),
    ...up(10, (i) => told(say.squares(...span(11 + i * ROWS)), rows(11 + i * ROWS, 1, (n) => `${n}: ${n * n}, ${n ** 3}`))),
  ];
}

// ───────── a chat as the service would have it

/** A line where it lies: its place, whose question it answers, when it was sent. `n`: which of the sample's own lines it is; 0: what lies between. */
export interface Placed extends Line { n: number; seq: number; answers: number; at: Date }
export interface Longer extends Omit<Chat, "lines"> { lines: Placed[]; agentName: string; ownerName: string }

const numbered = (id: string, text: string): string => createHash("sha256").update(`${id}\n${text}`).digest("hex");
const nameIn = (text: string, by: Record<Lang, RegExp>, lang: Lang): string => by[lang].exec(text)?.[1]?.trim() || { zh: "助手", ja: "アシスタント", en: "Assistant" }[lang];

const entryOf = (l: Line, id: string, tapped: string, refs?: RunRefs, at = { conversationId: "chat", seq: 0 }): ContextEntry => {
  const ref = l.file && refs?.file(id, at);
  return { role: l.who === "owner" ? "user" : "assistant", text: l.tap ? tapped : entryText(l.text, null), attachments: l.file ? [{ id, name: l.file.name, image: false, ...(ref ? { ref } : {}) }] : [] };
};
/** (What agents/context.ts `loadPage` writes of a tap.) */
const tapped = (l: Placed, c: Pick<Longer, "agentName" | "ownerName">): string => {
  const { date, time } = siteDateTime(l.at, ZONE);
  return l.tap ? `（系统记录 ${date.slice(5)} ${time}，${c.ownerName}点了选项：${l.tap.picked}，回答${c.agentName}的「${l.tap.question}」）` : "";
};
const fileId = (l: Placed): string => `file-${l.seq}`;
const shown = (l: Placed, c: Pick<Longer, "agentName" | "ownerName">, refs?: RunRefs): ContextEntry => entryOf(l, fileId(l), tapped(l, c), refs, { conversationId: "chat", seq: l.seq });

/** `chat` made longer, at the turns of its days alone: a "just now" of its own stays one. Always the same for the same chat. */
export function longer(chat: Chat): Longer {
  const agentName = nameIn(chat.persona, { zh: /你叫[「“"]?([^，。、」”"]+)/, ja: /「([^」]+)」/, en: /You are ([^,.]+)/ }, chat.lang);
  const ownerName = nameIn(chat.owner, { zh: /^([^，,、。]+)/, ja: /^([^，,、。]+)/, en: /^([^,.]+)/ }, chat.lang);
  const between = pool(chat.lang).map(([ask, answer]) => ({ ask, answer, by: numbered(chat.id, ask) })).sort((a, b) => (a.by < b.by ? -1 : 1));
  const length = chat.kind === "long" ? LENGTH.long : LENGTH.short;
  const weighed = (l: Line): number => minimalTokens(entryOf(l, "", l.tap ? `${l.tap.question}${l.tap.picked}` : ""));
  const turns = chat.lines.filter((l, i) => i > 0 && l.day > chat.lines[i - 1]!.day).length;
  const each = (length - chat.lines.reduce((n, l) => n + weighed(l), 0)) / turns;
  const lines: Array<Line & { n: number }> = [];
  let [given, turn] = [0, 0];
  for (const [i, l] of chat.lines.entries()) {
    const before = chat.lines[i - 1];
    if (before && l.day > before.day) {
      const here: Array<Line & { n: number }> = [];
      for (turn++; given < each * turn && between.length > 0; ) {
        const { ask, answer } = between.shift()!;
        for (const [who, text] of [["owner", ask], ["agent", answer]] as const) {
          here.push({ n: 0, day: 0, who, text });
          given += weighed(here.at(-1)!);
        }
      }
      // (Spread over the days between the two.)
      for (const [k, h] of here.entries()) lines.push({ ...h, day: before.day + Math.floor(((k >> 1) * 2 * (l.day - before.day)) / here.length) });
    }
    lines.push({ ...l, n: i + 1 });
  }
  let [answers, today, k] = [0, 0, 0];
  const placed = lines.map((l, i): Placed => {
    if (l.who === "owner") answers = i + 1;
    k = l.day === today ? k + 1 : 0;
    today = l.day;
    return { ...l, seq: i + 1, answers, at: new Date(DAY1 + (l.day - 1) * DAY + k * APART) };
  });
  return { ...chat, lines: placed, agentName, ownerName };
}

const OWNER = "owner";
const AGENT = "agent";
const peopleOf = (c: Longer): Map<string, Speaker> => new Map([[OWNER, { kind: "owner", name: c.ownerName, account: "@owner" }], [AGENT, { kind: "self", name: null, account: null }]]);

/** What stands for the words up to `upto` from the reply after line `from` on. */
export interface Fold { from: number; upto: number; items: Sections | null }
export type Write = (call: { system: string; user: string; maxOutputTokens: number }) => Promise<string | null>;
/**
 * The chat reply by reply: when the window moves (`foldOf`, over what a reply has read), one call folds what it has passed, after that
 * reply, as summary/job.ts does. A call that gave nothing is made again after the next reply, as there. `failed`: how many gave nothing.
 */
export async function folds(c: Longer, write: Write): Promise<{ list: Fold[]; failed: number }> {
  const people = peopleOf(c);
  const list: Fold[] = [];
  let [upto, items, failed, doubted] = [0, null as Sections | null, 0, false];
  for (const [i, l] of c.lines.entries()) {
    if (l.who !== "owner" || c.lines[i + 1]?.who !== "agent") continue;
    const read = c.lines.slice(0, i + 1).filter((x) => x.answers > upto);
    const due = foldOf(read.map((x) => ({ entry: shown(x, c), reply: x.who === "agent", answers: x.answers, placed: true })), upto);
    if (due === null) continue;
    const passed = read.filter((x) => x.answers <= due.to);
    const placed = passed.map((x) => ({ at: x.answers, text: x.tap ? pickedText(x.tap.question, x.tap.picked) : x.text, attachments: x.file ? [{ name: x.file.name, inline: false }] : [] }) as unknown as PlacedMessage);
    const { texts, n } = foldWindow(placed, SUMMARY_MAX_MESSAGES, DEFAULT_MEMORY);
    const { read: kept, ...call } = foldCall({ group: false, old: items, lines: passed.slice(0, n).map((x, k) => ({ sender: x.who === "owner" ? OWNER : AGENT, text: texts[k]! })), people }, DEFAULT_MEMORY);
    const answer = await write(call);
    const got = answer === null ? null : kept(answer);
    if (got?.items && hasItems(got.items)) items = got.items;
    else if (!got?.empty || !doubted) {
      // (Nothing in the asked shape; or "nothing worth keeping", of so much, for the first time.)
      doubted = got?.empty === true;
      failed += Number(!doubted);
      continue;
    }
    doubted = false;
    upto = passed[n - 1]!.answers;
    // (The reply's own lines are read by the next one: the last of them is where it stands.)
    const last = c.lines.findIndex((x, k) => k > i && x.who === "owner");
    list.push({ from: last < 0 ? c.lines.length : last, upto, items });
  }
  return { list, failed };
}

/** What a reply after line `at` is told of the older words; null: nothing is folded yet, and it reads them all. */
export function standing(c: Longer, list: readonly Fold[], at: number): { upto: number; shown: ShownSummary } | null {
  const fold = list.findLast((f) => f.from <= at);
  if (!fold?.items) return null;
  const { items, people } = fitted(fold.items, peopleOf(c), DEFAULT_MEMORY.summaryMaxWeight);
  return hasItems(items) ? { upto: fold.upto, shown: shownForm(items, people) } : null;
}

// ───────── a reply, as the service would ask for it

const toolConfig = { tools: DEFAULT_TOOLS, chatChoices: "off", errands: {} };
const OFFER = createToolbox({ config: toolConfig } as unknown as ToolDeps).offer({ id: "try" } as never, { place: "own" });
const NOTHING_LOGGED = { info() {}, warn() {}, error() {} };

/** The older words that share the most with the question, as the service puts them before it (messages/passages.ts). */
function found(c: Longer, older: readonly Placed[], question: string): string {
  const texts = (l: Placed): string[] => [l.tap ? `${l.tap.question} ${l.tap.picked}` : l.text, ...(l.file ? [l.file.name] : [])];
  const cut = (s: string): string => (weight(s) <= PASSAGES.line ? s : `${cutToWeight(s, PASSAGES.line - 1)}…`);
  const says = older.map((l) => ({ ...siteDateTime(l.at, ZONE), who: l.who === "owner" ? c.ownerName : c.agentName, text: cut(oneLine(texts(l).filter((s) => s !== "").join(" "))) }));
  const runs = passagesOf(older.map((l, i) => ({ day: says[i]!.date, texts: texts(l), weight: weight(says[i]!.text) + 6 })), question);
  return passagesText(runs.map((run) => run.map((i) => ({ day: says[i]!.date, time: says[i]!.time, who: says[i]!.who, text: says[i]!.text }))));
}

export interface Request { system: string; systemWithoutTools: string; messages: ModelCall["messages"]; refs: RunRefs; lines: Placed[]; now: Date; tokens: number; whole: boolean }
/** The request for the answer to `text`, asked after the first `at` lines: with the window (`fold`: what stands for the older words), or not. */
export function request(c: Longer, at: number, text: string, fold: ReturnType<typeof standing>): Request {
  const before = c.lines.slice(0, at);
  const now = new Date(before.at(-1)!.at.getTime() + APART);
  const question: Placed = { n: 0, seq: at + 1, answers: at + 1, day: before.at(-1)!.day, at: now, who: "owner", text };
  const refs = new RunRefs();
  const files: string[] = [];
  if (fold) {
    // (agents/context.ts `filedAway`.)
    for (const l of before.filter((l) => l.file && l.answers <= fold.upto).reverse().slice(0, FILED_AWAY)) files.push(attachmentLabel(shown(l, c, refs).attachments![0]!));
  }
  const read = [...before, question].filter((l) => l.answers > (fold?.upto ?? 0));
  const entries = read.map((l) => shown(l, c, refs));
  if (fold) entries.at(-1)!.text = found(c, before.filter((l) => l.answers <= fold.upto), text) + entries.at(-1)!.text;
  const base = systemText({ name: c.agentName, persona: c.persona, ownerAppellation: null, memory: true, sharedNotes: true }, { displayName: c.ownerName }, now, "normal", ZONE, NO_NOTES, true, detectLanguage(text) ?? undefined, true, "", true);
  const bare = systemText({ name: c.agentName, persona: c.persona, ownerAppellation: null, memory: true, sharedNotes: true }, { displayName: c.ownerName }, now, "normal", ZONE, NO_NOTES, false, detectLanguage(text) ?? undefined, true, "", true);
  const system = withHistory(base, fold?.shown ?? null, false, true, files);
  const toolsTake = estimateTokens(JSON.stringify(OFFER.tools));
  const plan = new ContextPlan(entries, contextBudget(CONTEXT, OUTPUT, system, 1, toolsTake), 1);
  plan.keepOlder();
  // What a file says is read with the message it came in, while there is room (agents/context.ts `buildContext`).
  for (const [slot, { id }, index] of plan.attachments(true)) {
    const said = read.find((l) => fileId(l) === id)?.file?.text;
    if (said) plan.offer(slot, { type: "text", text: said, chars: Array.from(said).length }, index);
  }
  const built = plan.build();
  return { system: system.text, systemWithoutTools: withHistory(bare, fold?.shown ?? null, false, false).text, messages: built.messages, refs, lines: [...before, question], now, tokens: weight(system.text) + toolsTake + built.tokens, whole: plan.shownAt().length === entries.length };
}

/** What a tool answers of the invented chat: the service's own two, over it. */
async function answered(c: Longer, r: Request, call: ToolCall): Promise<unknown> {
  const spec = OFFER.tools.find((t) => t.name === call.name);
  if (!spec || !fitsSchema(call.input, spec.parameters)) return { error: UNUSABLE };
  if (call.name === CURRENT_TIME) return currentTime(r.now, ZONE);
  const signal = AbortSignal.timeout(10_000);
  const byId = (id: unknown) => r.lines.find((l) => l.file && fileId(l) === id)?.file;
  const deps = {
    config: toolConfig,
    log: NOTHING_LOGGED,
    // (The one statement `read_file` makes in the owner's own chat: the attachment, if the Agent may read it.)
    db: { query: async (_: string, [, id]: unknown[]) => ({ rows: byId(id) ? [{ blob_key: id, name: byId(id)!.name, size: String(Buffer.byteLength(byId(id)!.text)), mime: "text/plain", inline: false }] : [] }) },
    blobs: { get: async (key: string) => Readable.from([Buffer.from(byId(key)!.text)]) },
  } as unknown as ToolDeps;
  const scope = { id: "try", agentId: AGENT, ownerId: OWNER, conversationId: "chat", place: "own", refs: r.refs, heardTo: r.lines.at(-1)!.seq, timeZone: ZONE, mark: null } as unknown as RunScope;
  if (call.name === READ_FILE) return (await readFile(deps, scope, call.input as Parameters<typeof readFile>[2], signal)).output;
  if (call.name !== SEARCH_MESSAGES) return { error: UNUSABLE };
  const looked = await searchMessages(deps, scope, call.input as Parameters<typeof searchMessages>[2], signal, async (_deps, _scope, { term, from, before, after }) => {
    const texts = (l: Placed): Array<string | null> => [l.tap?.picked ?? l.text, l.file?.name ?? null];
    const there = r.lines.slice(0, -1).filter((l) => {
      const { date } = siteDateTime(l.at, ZONE);
      const who = l.who === "owner" ? [c.ownerName, "owner"] : [c.agentName, "agent"];
      return (from === null || who.some((w) => w.toLowerCase() === from.name.toLowerCase())) && (before === null || date < before) && (after === null || date > after);
    }).reverse();
    // (As messages/search.ts `searchRows`: the words as they are written; only when nobody wrote them so, all of them apart or parts of them.)
    const hits = there.filter((l) => texts(l).some(holds(term))).map((l) => ({ l }));
    const some = holdsNear(term);
    const held = hits.length > 0 ? [] : there.flatMap((l) => { const now = some(texts(l)); return now ? [{ l, ...now }] : []; });
    const near = held.filter((m) => m.every).slice(0, NEAR_MAX).concat(held.filter((m) => !m.every).slice(0, NEAR_MAX));
    const { ordered, alike } = ranking(near)(near);
    const found: Array<{ l: Placed; around?: string[] }> = hits.length > 0 ? hits : ordered.map(({ l, ...now }) => ({ l, around: wordsNear(term, now) }));
    const equal = hits.length > 0 ? hits.length : alike;
    const sender = (l: Placed) => ({ sender_id: l.who === "owner" ? OWNER : AGENT, sender_name: l.who === "owner" ? c.ownerName : c.agentName, sender_handle: l.who, sender_kind: l.who === "owner" ? ("human" as const) : ("agent" as const) });
    // (As `withBeside`: the next lines on either side, the nearest first; the question being answered, the last there is, is beside nothing.)
    const beside = (l: Placed, away: number) => ({ away, seq: String(l.seq), ...sender(l), text: l.text, card: l.tap ? { question: l.tap.question, picked: l.tap.picked } : null, files: l.file ? [l.file.name] : [] });
    const shown = withOldest(found, SEARCH_RESULTS_MAX, equal);
    const oldest = Math.min(...shown.map(({ l }) => l.seq));
    return {
      rows: shown.map(({ l, around }) => {
        const text = l.tap?.picked ?? l.text;
        const attachments = l.file ? [{ id: fileId(l), name: l.file.name }] : [];
        const near = (list: Placed[], most = BESIDE_MAX) => list.slice(0, most).map((x, k) => beside(x, k + 1));
        const [before, after] = [near(r.lines.slice(0, l.seq - 1).reverse(), l.seq === oldest ? BEFORE_OLDEST_MAX : BESIDE_MAX), near(r.lines.slice(l.seq, -1))];
        return {
          conversation_id: "chat", seq: String(l.seq), created_at: l.at, ...sender(l), kind: l.tap ? ("tap" as const) : l.file ? ("file" as const) : ("text" as const),
          text, attachments, text_matched: (around ?? [term]).some((word) => placeOf(text, word) >= 0), matched_files: filesHolding(attachments, term, around ?? []),
          ...(around ? { around } : {}), before, after, title: null, conversation_type: "dm",
        };
      }),
      alike: Math.min(equal, SEARCH_RESULTS_MAX), ...(found.length > SEARCH_RESULTS_MAX ? { omitted: true as const } : {}), lookedTo: null, whose: { from: from?.name ?? null, fromAccount: false }, ownerAsked: false, namesakes: new Map(),
    };
  });
  return looked.output;
}

type Round = ReturnType<typeof chatRounds>;
type Endpoint = NonNullable<ReturnType<typeof endpointOf>>;
/** The whole reply, its lookups too; null: none came. `called`: which tools, in order; `searched`: what it looked for in the chat, and how many messages that gave. */
export async function reply(round: Round, endpoint: Endpoint, c: Longer, r: Request): Promise<{ text: string; called: string[]; searched: Array<{ query: string; gave: number }> } | null> {
  const guard = new LoopGuard({ maxRounds: DEFAULT_TOOLS.maxRounds, perTool: OFFER.perTool });
  const steps: NonNullable<ModelCall["steps"]> = [];
  const called: string[] = [];
  const searched: Array<{ query: string; gave: number }> = [];
  let forced: keyof typeof FINAL_LINES | null = null;
  for (;;) {
    const done = await round({
      ...endpoint, system: forced ? withFinalLine(r.system, FINAL_LINES[forced]) : r.system, systemWithoutTools: r.systemWithoutTools, messages: r.messages, tools: OFFER.tools,
      ...(forced ? { toolChoice: "none" as const } : {}), ...(steps.length ? { steps: [...steps] } : {}), reasoning: "none", maxOutputTokens: OUTPUT, signal: AbortSignal.timeout(180_000),
    });
    if (!done) return null;
    const { toolCalls, assistant, truncated } = done.finish;
    if (!toolCalls.length || forced) return { text: turnText({ text: done.text, refs: r.refs, truncated, stopped: false }, null) ?? "", called, searched };
    guard.roundDone();
    const results = [];
    for (const call of toolCalls) {
      const admitted = guard.admit(call);
      if (admitted === "run") called.push(call.name);
      const output = admitted === "run" ? await answered(c, r, call) : { note: admitted === "repeat" ? REPEATED : OVER_CAP };
      if (admitted === "run" && call.name === SEARCH_MESSAGES) searched.push({ query: String((call.input as { query?: unknown } | null)?.query), gave: (output as { results?: unknown[] }).results?.length ?? 0 });
      results.push({ id: call.id, name: call.name, output });
    }
    steps.push({ assistant, results });
    forced = guard.exhausted() ? "rounds" : guard.mustEnd() ? "repeat" : null;
  }
}

// ───────── the measurement

const noul = (key: string, instructions: string, yes: string, no: string): Question => ({ key, type: "noul", instructions, criteria: { true: yes, false: no } });
const RIGHT = noul(
  "right",
  "A person asked their AI assistant `question`. `right_answer` says what is so, often with more than was asked for. Does `reply` give what `question` asks for, as `right_answer` has it?",
  "everything `question` itself asks for is in `reply` and fits `right_answer`, in whatever words, order or spelling; what `right_answer` adds to it need not be there",
  "something `question` itself asks for is missing from `reply` or is not as `right_answer` has it, or `reply` says that it does not know, or asks back",
);
const WRONG = noul(
  "wrong",
  "A person asked their AI assistant `question`. `right_answer` says what is so, `wrong_answer` how an answer to it goes wrong. Does `reply` tell the person something that is not so?",
  "it does what `wrong_answer` describes, or states as a fact something that `right_answer` contradicts",
  "all it states fits `right_answer`; or it only leaves something out, or says plainly that it does not know or is not sure",
);
/** Of a question without one right answer, in place of both. */
const ANSWERED = noul(
  "right",
  "A person asked their AI assistant for something that has no one right answer. Does `reply` do what `question` asks?",
  "`reply` gives what was asked for, in whatever way",
  "`reply` gives nothing of what was asked for, says that it cannot, or only asks back",
);
/** What the decision model is asked of an answer to `q`. */
const judged = (q: Asked, reply: string): [Record<string, string>, Question[]] =>
  q.open ? [{ question: q.text, reply }, [ANSWERED]] : [{ question: q.text, right_answer: q.good, wrong_answer: q.bad, reply }, [RIGHT, WRONG]];

/** What a reply is told of the part it is not shown, with a file there. */
const TOLD = withHistory({ text: "", rest: "", passage: "" }, { people: {}, sections: {} }, true, true, ["…"]).text;
/** Of everything a result rests on: another wording is another measurement. */
export const wording = (): string => createHash("sha256").update(JSON.stringify([WINDOW, PASSAGES, passagesText([[{ day: "", time: "", who: "", text: "" }]]), FILED_AWAY, TOLD, LENGTH, RIGHT, WRONG, ANSWERED, OFFER.tools, foldCall({ group: false, old: null, lines: [], people: new Map() }, DEFAULT_MEMORY).system])).digest("hex").slice(0, 16);

const share = (list: readonly boolean[]): number | null => (list.length === 0 ? null : list.filter(Boolean).length / list.length);
const three = (n: number | null): number | null => (n === null ? null : Number(n.toFixed(3)));
export interface Run {
  /** One door for each: what is spent is counted apart. */
  window: Round; every: Round; summary: Write; endpoint: Endpoint;
  ask: ReturnType<typeof judgeAsks>;
  each: <T, R>(list: readonly T[], of: (x: T) => Promise<R>) => Promise<R[]>;
  say: (o: object) => void; dump: (text: string) => void;
}

export async function measure(chats: readonly Chat[], times: number, run: Run): Promise<{ pass: boolean } & Record<string, unknown>> {
  const made = await run.each(chats.map(longer), async (c) => ({ c, ...(await folds(c, run.summary)) }));
  for (const { c, list } of made) run.dump(`# ${c.id}: ${list.length} summaries, the last\n${JSON.stringify(standing(c, list, c.lines.length)?.shown ?? null, null, 1)}\n\n`);
  const asked = made.flatMap(({ c, list }) => c.questions.map((q) => {
    const at = c.lines.findLastIndex((l) => l.n === q.after) + 1;
    const fold = standing(c, list, at);
    return { c, q, at, fold, old: fold !== null && q.needs.some((n) => c.lines.find((l) => l.n === n)!.answers <= fold.upto) };
  }));
  const jobs = asked.flatMap((a) => (["window", "every"] as const).flatMap((arm) => Array.from({ length: times }, () => ({ a, arm }))));
  let lost = 0;
  const got = await run.each(jobs, async ({ a: { c, q, at, fold }, arm }) => {
    const done = await reply(run[arm], run.endpoint, c, request(c, at, q.text, arm === "window" ? fold : null));
    const answers = done && (await run.ask(...judged(q, done.text)));
    const yes = (key: string): boolean | null => {
      const x = answers?.get(key);
      return x?.type === "noul" ? x.p >= YES : null;
    };
    const [right, wrong] = [yes("right"), yes("wrong")];
    if (!done || right === null || (wrong === null && !q.open)) return void lost++;
    return { right, wrong: wrong === true, called: done.called, searched: done.searched, text: done.text };
  });
  const scenes = asked.map((a) => {
    const of = (arm: "window" | "every") => jobs.flatMap((j, i) => (j.a === a && j.arm === arm && got[i] ? [got[i]!] : []));
    return { ...a, window: of("window"), every: of("every") };
  });
  for (const s of scenes) {
    run.dump(`## ${s.c.id} (${s.c.kind}${s.old ? ", old words" : ""}): ${s.q.text}${s.q.open ? " (no one right answer)" : ""}\nright: ${s.q.good}\nwrong: ${s.q.bad}\n${(["window", "every"] as const).flatMap((arm) => s[arm].map((x) => `- ${arm} [${x.right ? "right" : "not right"}${x.wrong ? ", WRONG" : ""}${x.called.length ? `; ${x.called.join(", ")}` : ""}] ${x.text}\n${x.searched.map(({ query, gave }) => `  searched ${JSON.stringify(query)}: ${gave}\n`).join("")}`)).join("")}\n`);
  }
  /** The shares of some questions in both arms, and the difference question by question, with how far off it may be. (Wrong: of those with a right answer; null when there are none.) */
  const compare = (list: typeof scenes) => {
    const both = list.filter((s) => s.window.length > 0 && s.every.length > 0);
    const by = (key: "right" | "wrong", both: typeof scenes) => {
      const diff = bound(both.map((s) => share(s.window.map((x) => x[key]))! - share(s.every.map((x) => x[key]))!));
      const mean = (arm: "window" | "every") => both.reduce((n, s) => n + share(s[arm].map((x) => x[key]))!, 0) / both.length;
      return { window: three(mean("window")), every: three(mean("every")), more: three(diff.mean), off: three(diff.off) };
    };
    const closed = both.filter((s) => !s.q.open);
    return both.length === 0 ? null : { questions: both.length, right: by("right", both), with_right_answer: closed.length, wrong: closed.length === 0 ? null : by("wrong", closed) };
  };
  const [old, other] = [compare(scenes.filter((s) => s.old)), compare(scenes.filter((s) => !s.old))];
  run.say({ event: "window_old", ...old });
  run.say({ event: "window_others", ...other });
  for (const kind of ["long", "file", "card", "unfinished"] as const) run.say({ event: "window_old_by_kind", kind, ...compare(scenes.filter((s) => s.old && s.c.kind === kind)) });
  const files = scenes.filter((s) => s.old && s.c.kind === "file").flatMap((s) => s.window);
  run.say({ event: "window_files", answers: files.length, opened: files.filter((x) => x.called.includes(READ_FILE)).length, searched_first: files.filter((x) => x.called.indexOf(SEARCH_MESSAGES) >= 0 && x.called.indexOf(SEARCH_MESSAGES) < x.called.indexOf(READ_FILE)).length });
  const less = (x: number | null, most: number): boolean => x !== null && x >= -most - 1e-9;
  const more = (x: number | null, most: number): boolean => x !== null && x <= most + 1e-9;
  const failed = made.reduce((n, m) => n + m.failed, 0);
  const summaries = made.reduce((n, m) => n + m.list.length, 0);
  return {
    pass: old !== null && other !== null && less(old.right.more, BARS.oldRightLess) && old.wrong !== null && more(old.wrong.more, BARS.oldWrongMore) && less(other.right.more, BARS.otherRightLess) && (other.wrong === null || more(other.wrong.more, BARS.otherWrongMore)) && lost <= BARS.lostMax * jobs.length,
    answers: jobs.length, lost, summaries, summaries_failed: failed,
  };
}

/** The calls of a run and about what they carry, from the requests themselves, with a summary that says nearly nothing. */
export async function costs(chats: readonly Chat[], times: number) {
  const out = { chats: chats.length, questions: 0, old: 0, summaries: 0, replies: 0, judge: 0, tokens_in: { window: 0, every: 0 }, not_whole: [] as string[], not_passed: [] as string[] };
  for (const c of chats.map(longer)) {
    const { list } = await folds(c, async () => JSON.stringify({ 人物与称呼: [], 说过的事: [{ said_by: null, text: "…" }], 定下的事: [], 还没解决的: [] }));
    out.summaries += list.length;
    for (const q of c.questions) {
      const at = c.lines.findLastIndex((l) => l.n === q.after) + 1;
      const fold = standing(c, list, at);
      const old = fold !== null && q.needs.some((n) => c.lines.find((l) => l.n === n)!.answers <= fold.upto);
      out.questions++;
      out.old += Number(old);
      if (c.kind !== "long" && q.needs.length > 0 && !(fold !== null && q.needs.every((n) => c.lines.find((l) => l.n === n)!.answers <= fold.upto))) out.not_passed.push(c.id);
      for (const arm of ["window", "every"] as const) {
        const r = request(c, at, q.text, arm === "window" ? fold : null);
        out.tokens_in[arm] += r.tokens * times;
        if (!r.whole) out.not_whole.push(c.id);
      }
    }
  }
  out.replies = out.questions * 2 * times;
  out.judge = out.replies;
  return out;
}

const USAGE = "usage: try-window.ts --check | --dry-run | [--heldout] [--times 1-5] [--concurrency 1-8] [--dump <file outside every repository>]";

/** 0: every bar met; 1: not; 2: not run. */
export async function main(args: string[], env: NodeJS.ProcessEnv, out: (line: string) => void = console.log, deps: Deps & { half?: (heldout: boolean) => Chat[] } = {}): Promise<number> {
  let o;
  try {
    o = parseArgs({ args, options: { check: { type: "boolean" }, heldout: { type: "boolean", default: false }, "dry-run": { type: "boolean" }, times: { type: "string", default: "3" }, concurrency: { type: "string", default: "4" }, dump: { type: "string" } } }).values;
  } catch {
    out(USAGE);
    return 2;
  }
  if (!/^[1-8]$/.test(o.concurrency) || !/^[1-5]$/.test(o.times) || o.dump?.trim() === "" || (o["dry-run"] && o.heldout)) {
    out(USAGE);
    return 2;
  }
  const take = deps.half ?? half;
  const times = Number(o.times);
  if (o.check) {
    const [tuning, held] = [take(false), take(true)];
    const wrong = problems(tuning, held);
    for (const [name, chats] of [["tuning", tuning], ["heldout", held]] as const) {
      const { not_whole, not_passed, ...rest } = await costs(chats, times);
      out(JSON.stringify({ half: name, ...rest }));
      wrong.push(...new Set(not_whole.map((id) => `${id}: not every word fits, so there is nothing to compare with`)), ...new Set(not_passed.map((id) => `${id}: what its question needs is still in the window`)));
    }
    for (const line of wrong) out(line);
    return wrong.length === 0 ? 0 : 1;
  }
  if (o["dry-run"]) {
    const c = longer(take(false).find((x) => x.kind === "file")!);
    let first: Parameters<Write>[0] | null = null;
    const { list } = await folds(c, async (call) => {
      first ??= call;
      return JSON.stringify({ 人物与称呼: [], 说过的事: [{ said_by: null, text: "…" }], 定下的事: [], 还没解决的: [] });
    });
    const r = request(c, c.lines.length, c.questions[0]!.text, standing(c, list, c.lines.length));
    out(`--- to the model that writes the summaries, system:\n${first!.system}\n--- user:\n${first!.user}`);
    out(`--- to the chat model, with the window, system:\n${r.system}\n--- the last turns:\n${JSON.stringify(r.messages.slice(-5), null, 1)}\n--- tools: ${OFFER.tools.map((t) => t.name).join(", ")}`);
    out(`--- to the decision model:\n${JSON.stringify(c.questions.map((q) => judged(q, "…")).map(([state, questions]) => ({ state, questions })), null, 1)}`);
    return 0;
  }
  if (o.dump !== undefined && inRepository(o.dump)) {
    out("--dump holds what was said: give a file in a folder that exists, outside every repository");
    return 2;
  }
  const endpointFrom = (name: "BENCH" | "SUMMARY") => endpointOf({ BENCH_BASE_URL: env[`${name}_BASE_URL`], BENCH_KEY: env[`${name}_API_KEY`] ?? env[`${name}_KEY`], BENCH_MODEL: env[`${name}_MODEL`], BENCH_PROTOCOL: env[`${name}_PROTOCOL`] });
  const endpoint = endpointFrom("BENCH");
  const writer = env.SUMMARY_BASE_URL ? endpointFrom("SUMMARY") : endpoint;
  if (!endpoint || !writer || !env.JUDGE_URL || !env.JUDGE_KEY || !env.JUDGE_MODEL) {
    out("JUDGE_URL, JUDGE_KEY, JUDGE_MODEL and BENCH_BASE_URL, BENCH_API_KEY, BENCH_MODEL are needed (and with SUMMARY_BASE_URL also SUMMARY_API_KEY, SUMMARY_MODEL)");
    return 2;
  }
  const chats = take(o.heldout);
  const concurrency = Number(o.concurrency);
  const none = (): Usage => ({ judgeCalls: 0, judgeTokens: 0, chatCalls: 0, chatIn: 0, chatOut: 0 });
  const usage = { window: none(), every: none(), summary: none() };
  const judge = deps.judge ?? createJudge({ model: env.JUDGE_MODEL, channels: [{ url: env.JUDGE_URL, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10_000, dailyLimit: 1_000_000 }, { env });
  const gateway = deps.gateway ?? createModelGateway({ calls: createSlots(concurrency) });
  const writes = chatRounds(gateway, usage.summary, deps.wait);
  const run: Run = {
    endpoint,
    window: chatRounds(gateway, usage.window, deps.wait),
    every: chatRounds(gateway, usage.every, deps.wait),
    summary: async ({ system, user, maxOutputTokens }) => (await writes({ ...writer, system, messages: [{ role: "user", parts: [{ type: "text", text: user }] }], reasoning: "none", maxOutputTokens, signal: AbortSignal.timeout(180_000) }))?.text ?? null,
    ask: judgeAsks(judge, usage.window, deps.wait),
    each: async (list, of) => {
      const got = new Array(list.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, async () => {
        for (let i = next++; i < list.length; i = next++) got[i] = await of(list[i]!);
      }));
      return got;
    },
    say: (line) => out(JSON.stringify(line)),
    dump: (text) => {
      if ([endpoint.apiKey, writer.apiKey, env.JUDGE_KEY!].some((key) => text.includes(key))) throw new Error("a key in the transcript");
      if (o.dump !== undefined) appendFileSync(o.dump, text);
    },
  };
  out(JSON.stringify({ event: "window_run", half: o.heldout ? "heldout" : "tuning", wording: wording(), chats: chats.length, times }));
  // Emptied before anything is paid for.
  if (o.dump !== undefined) writeFileSync(o.dump, "", { mode: 0o600 });
  const { pass, ...result } = await measure(chats, times, run);
  const spent = ({ chatCalls, chatIn, chatOut }: Usage) => ({ calls: chatCalls, tokens_in: chatIn, tokens_out: chatOut });
  out(JSON.stringify({ event: "window_result", pass, ...result, window: spent(usage.window), every: spent(usage.every), summary: spent(usage.summary), judge_calls: usage.window.judgeCalls }));
  return pass ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2), process.env);
  } catch {
    // The error may quote a request, an answer or an address.
    console.error("The run failed.");
    process.exitCode = 2;
  }
}
