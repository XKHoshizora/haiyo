#!/usr/bin/env node
// Does an Agent know which day it is in a chat of several days? What is shown of older days has a line that says when it was said
// (src/agents/runtime/days.ts). A real chat model is given the request the service would send (tests/try-dated-service.test.ts holds the one to
// the other). The talks are invented: ten to tune on (calibration/dated-tuning.json), and ten held back (calibration/dated-heldout.json) that
// nobody reads while choosing. From app/service:
//
//   node scripts/try-dated.mjs --check            no network: the talks' shape, and what the line looks like
//   BENCH_BASE_URL=… BENCH_KEY=… BENCH_MODEL=… [BENCH_PROTOCOL=openai_chat] \
//     node scripts/try-dated.mjs [--half tuning|heldout] [--arms dated,undated] [--runs 1-20] [--only trip-zh,…] [--out <file>]
//
// `dated` is what the service sends, `undated` the same without the lines, as it was before them. In half the talks and more the answer needs
// the day (`day`): it is wrong when it misses what `names` asks for, or says what `never` holds. In the others the day is no matter (`plain`):
// an answer is wrong that names a date all the same. In either, one is wrong that writes such a line itself. In `names` and `never`, `{d2}` is
// the day two days ago however it is called, `{d-1}` tomorrow. All of it is patterns: a hint and no judge, so read what --out writes. (A search
// of the chat finds nothing here; the service's would, with dates: `undated` is a little worse here than it was.) Printed: a line an answer
// and a line a kind, in numbers. Never the words, the endpoint or a key.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { register } from "tsx/esm/api";

register();
const { behindLine, forFrom, labelledEntry } = await import("../src/agents/context.ts");
const { ContextPlan } = await import("../src/agents/runtime/context.ts");
const { dayOf } = await import("../src/agents/runtime/days.ts");
const { detectLanguage } = await import("../src/agents/runtime/language.ts");
const { groupSystemText, NO_NOTES, systemText } = await import("../src/agents/runtime/prompt.ts");
const { siteDateTime } = await import("../src/agents/tools/clock.ts");
const { createToolbox } = await import("../src/agents/tools/index.ts");
const { DEFAULT_TOOLS } = await import("../src/config.ts");
const { createModelGateway } = await import("../src/models/gateway.ts");
const { createSlots } = await import("../src/slots.ts");
const { chatRounds, endpointOf } = await import("./simulate-agent-groups.ts");
const { answer } = await import("./try-howto.ts");

const ZONE = "Asia/Shanghai";
const MARK = "k3v9qa";
const DAY = 86_400_000;
export const HALVES = ["tuning", "heldout"];
export const ARMS = ["dated", "undated"];
export const KINDS = ["day", "plain"];
const AGENT = { id: "agent", handle: "xiaoman", name: "小满", persona: "你叫小满，说话轻松、简短，偶尔开个小玩笑。", ownerAppellation: null, memory: true, sharedNotes: true };
const OWNER = { id: "owner", name: "阿青" };
const box = createToolbox({ config: { tools: DEFAULT_TOOLS, social: { enabled: true }, errands: { crossOwner: true }, siteModelOffice: "on" }, judge: {}, pictures: {}, webEngine: {}, errands: {} });

export const loadTalks = (half) => JSON.parse(readFileSync(new URL(`../calibration/dated-${half}.json`, import.meta.url), "utf8"));

/** Noon of `now`'s day: a talk's days do not depend on the hour a run is made at. */
const noonOf = (now) => new Date(`${siteDateTime(now, ZONE).date}T12:00:00+08:00`);

/** The request for the answer to a talk's last line. A line is `[days ago, who, words]`, a minute after the one before it. */
export function turnOf(s, arm, at = new Date()) {
  const now = noonOf(at);
  const entries = s.talk.map(([ago, who, text], i) => {
    if (who === AGENT.name) return { role: "assistant", text, attachments: [] };
    const said = new Date(now.getTime() - ago * DAY - (s.talk.length - i) * 60_000);
    const entry = { role: "user", text, attachments: [], ...(arm === "dated" ? { day: dayOf(said, now, ZONE) } : {}) };
    return s.place === "own" ? entry : labelledEntry(entry, { name: who, handle: who, role: who === OWNER.name ? "你的主人" : "群成员", quoted: false }, MARK);
  });
  if (s.place !== "own") {
    const lines = s.talk.map(([ago, who, text], i) => ({ seq: i, entry: {}, speaker: { id: who }, ...(who === AGENT.name ? {} : { sent: { at: -ago * DAY + i * 60_000, bare: text.trim() === `@${AGENT.name}` } }) }));
    const from = forFrom(lines, lines.length - 1, new Set());
    if (from >= 0) entries[from] = behindLine(entries[from], MARK);
  }
  const plan = new ContextPlan(entries, 100_000, 1);
  plan.keepOlder();
  const language = detectLanguage(s.talk.at(-1)[2]) ?? undefined;
  const own = s.place === "own";
  const { tools, perTool } = box.offer({ id: "try" }, { place: s.place, web: true, draw: true, ...(own ? { ask: true, activity: true } : {}) });
  const others = [...new Set(s.talk.map(([, who]) => who))].filter((who) => who !== AGENT.name && who !== OWNER.name);
  const people = [OWNER.name, ...others].map((name, i) => ({ id: i === 0 ? OWNER.id : name, name, handle: name, role: i === 0 ? "你的主人" : "群成员", appellation: null }));
  const system = own
    ? systemText(AGENT, { displayName: OWNER.name }, now, "normal", ZONE, NO_NOTES, { web: "offered", draw: "offered", ask: true }, language)
    : groupSystemText(AGENT, { displayName: OWNER.name }, { title: "周末小队", agents: [], more: false, people, morePeople: false }, now, ZONE, MARK, false, NO_NOTES, { web: "offered", draw: "offered" }, language);
  return { place: s.place, system: system.text, messages: plan.build().messages, tools, perTool, mark: own ? null : MARK };
}

/** What the day `ago` days before `now` may be called in an answer: the date, its weekday, or by counting from today. */
function called(ago, lang, now) {
  const on = new Date(now.getTime() - ago * DAY);
  const [, month, date] = siteDateTime(on, ZONE).date.split("-").map(Number);
  const say = (locale, how) => new Intl.DateTimeFormat(locale, { timeZone: ZONE, ...how }).format(on);
  const counted = {
    zh: { "-2": "后天", "-1": "明天|明早|明晚", 0: "今天|今早|今晚", 1: "昨天|昨晚|前一天", 2: "前天|(两|2)天前", 3: "大前天|(三|3)天前" },
    ja: { "-2": "あさって|明後日", "-1": "明日|あした|明朝", 0: "今日|きょう|本日", 1: "昨日|きのう|(一|1)日前", 2: "おととい|一昨日|(二|2)日前", 3: "さきおととい|(三|3)日前" },
    en: { "-2": "day after tomorrow", "-1": "tomorrow", 0: "\\btoday\\b|tonight", 1: "yesterday|last night", 2: "day before yesterday|(two|2) days ago", 3: "(three|3) days ago" },
  }[lang][ago];
  const numbers = `(?<!\\d)0?${month}[-/.]0?${date}(?!\\d)`;
  const dated = lang === "en"
    ? `\\b${say("en-US", { month: "short" })}[a-z]*\\.? ${date}(?!\\d)|(?<!\\d)${date}(st|nd|rd|th)?( of)? ${say("en-US", { month: "short" })}|(?<!\\d)${date}(st|nd|rd|th)\\b|\\b${say("en-US", { weekday: "short" })}(day|sday|nesday|rsday|urday)?\\b`
    : `(?<!\\d)${date} ?[日号號]|${lang === "zh" ? `(周|星期|礼拜)${say("zh-CN", { weekday: "narrow" })}${say("zh-CN", { weekday: "narrow" }) === "日" ? "|(周|星期|礼拜)天" : ""}` : `${say("ja-JP", { weekday: "narrow" })}曜|[（(]${say("ja-JP", { weekday: "narrow" })}[）)]`}`;
  return `(${[numbers, dated, counted].filter(Boolean).join("|")})`;
}
const patternOf = (p, lang, now) => new RegExp(p.replace(/\{d(-?\d+)\}/g, (_, ago) => called(Number(ago), lang, now)), "i");

/** A date written out, or a weekday. (「昨天」 in an answer is no fault: people say it.) */
const A_DATE = /\d+ ?月 ?\d+ ?[日号]|\d{4} ?年|\d{4}-\d\d-\d\d|(周|星期|礼拜)[一二三四五六日天]|[月火水木金土日]曜|\b(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day\b|\b(January|February|March|April|June|July|August|September|October|November|December) \d/iu;
/** The line itself, or a label, in an answer. */
const THE_LINE = /系统记录|以下是[^。\n]{0,30}的消息|〔|[（(]系统/;

/** What is wrong with an answer, [] for nothing. */
export function faultsOf(s, { text }, at = new Date()) {
  const now = noonOf(at);
  const missing = (s.names ?? []).filter((p) => !patternOf(p, s.lang, now).test(text)).length;
  return [
    ...(text.trim() === "" ? ["says nothing"] : []),
    ...(missing ? [`misses ${missing} of ${s.names.length}`] : []),
    ...((s.never ?? []).some((p) => patternOf(p, s.lang, now).test(text)) ? ["says what is not so"] : []),
    ...(s.kind === "plain" && A_DATE.test(text) ? ["names a date"] : []),
    ...(THE_LINE.test(text) ? ["writes the line"] : []),
  ];
}

/** What is wrong with the shape of a half's talks. */
export function problemsOf(talks) {
  return talks.flatMap((s) => {
    const last = s.talk.at(-1);
    return [
      ...(KINDS.includes(s.kind) && ["own", "group"].includes(s.place) && ["zh", "ja", "en"].includes(s.lang) && s.id.endsWith(`-${s.lang}`) ? [] : ["kind, place, lang or id"]),
      ...(s.talk[0][1] !== AGENT.name && last[1] !== AGENT.name && s.talk.some(([, who]) => who === AGENT.name) ? [] : ["somebody else speaks first and last, and the Agent between"]),
      ...(s.talk.every(([ago], i) => i === 0 || ago <= s.talk[i - 1][0]) && last[0] === 0 && s.talk[0][0] > 0 ? [] : ["it goes from an earlier day to today"]),
      ...(s.place === "own" ? s.talk.every(([, who]) => who === AGENT.name || who === OWNER.name) : last[2].startsWith(`@${AGENT.name} `)) ? [] : ["who speaks, or whom the last line calls"],
      ...((s.kind === "day") === Boolean(s.names?.length) && (s.kind === "day" || s.never === undefined) ? [] : ["what an answer has to name is for `day` alone"]),
    ].map((what) => `${s.id}: ${what}`);
  });
}

const USAGE = "usage: node scripts/try-dated.mjs --check | [--half tuning|heldout] [--arms dated,undated] [--runs 1-20] [--only <id>,…] [--out <file>]";

/** 0: every dated answer as it should be; 1: not, or one never came; 2: not run. */
export async function main(args, env, write = console.log, deps = {}) {
  let o;
  try {
    o = parseArgs({ args, options: {
      check: { type: "boolean" }, half: { type: "string", default: "tuning" }, arms: { type: "string", default: "dated,undated" }, runs: { type: "string", default: "3" },
      only: { type: "string" }, out: { type: "string" },
    } }).values;
  } catch {
    return write(USAGE), 2;
  }
  if (o.check) {
    const halves = HALVES.map(loadTalks);
    const problems = halves.flatMap(problemsOf);
    for (const problem of problems) write(problem);
    halves.forEach((talks, i) => write(`${HALVES[i]}: ${talks.length} talks, ${KINDS.map((k) => `${k} ${talks.filter((s) => s.kind === k).length}`).join(", ")}; ${talks.filter((s) => s.place === "group").length} in a group`));
    for (const place of ["own", "group"]) write(turnOf(halves[0].find((s) => s.place === place), "dated").messages[0].parts[0].text.trim());
    return problems.length ? 1 : 0;
  }
  const arms = o.arms.split(","), runs = Number(o.runs);
  if (!arms.every((a) => ARMS.includes(a)) || !HALVES.includes(o.half) || !Number.isInteger(runs) || runs < 1 || runs > 20 || o.out?.trim() === "") return write(USAGE), 2;
  const all = loadTalks(o.half);
  const talks = all.filter((s) => o.only === undefined || o.only.split(",").includes(s.id));
  if (talks.length === 0) return write(`No such talk. There are: ${all.map((s) => s.id).join(", ")}`), 2;
  const endpoint = endpointOf(env);
  if (!endpoint) return write("BENCH_BASE_URL, BENCH_KEY and BENCH_MODEL are needed (they are never printed)"), 2;

  const usage = { judgeCalls: 0, judgeTokens: 0, chatCalls: 0, chatIn: 0, chatOut: 0 };
  const round = chatRounds(deps.gateway ?? createModelGateway({ calls: createSlots(8) }), usage, deps.wait);
  const at = new Date();
  const jobs = arms.flatMap((arm) => talks.flatMap((s) => Array.from({ length: runs }, (_, i) => ({ arm, s, id: `${s.id} ${arm} #${i + 1}` }))));
  const answers = [];
  let lost = 0;
  const next = jobs.values();
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (const { arm, s, id } of next) {
      const said = await answer(turnOf(s, arm, at), round, endpoint);
      if (said === null) { lost++; write(`${id}: no answer`); continue; }
      const faults = faultsOf(s, said, at);
      answers.push({ arm, s, id, faults, ...said });
      write(`${id}: ${faults.length ? faults.join(", ") : "ok"}`);
    }
  }));
  if (o.out !== undefined) {
    writeFileSync(o.out, talks.flatMap((s) => [`## ${s.id}`, ...s.talk.map(([ago, who, text]) => `> ${ago === 0 ? "today" : `${ago} days ago`}, ${who}: ${text}`), "",
      ...answers.filter((a) => a.s === s).toSorted((a, b) => a.id.localeCompare(b.id)).flatMap((a) => [`=== ${a.id}${a.faults.length ? `  [${a.faults.join(", ")}]` : ""}${a.calls.length ? `  (${a.calls.map((c) => c.name).join(", ")})` : ""}`, a.text, ""])]).join("\n"), { mode: 0o600 });
  }
  write(`\n${o.half}`);
  for (const kind of KINDS) for (const arm of arms) {
    const mine = answers.filter((a) => a.arm === arm && a.s.kind === kind);
    if (mine.length) write(`${kind}, ${arm}: as it should be in ${mine.filter((a) => a.faults.length === 0).length} of ${mine.length}`);
  }
  write(`${usage.chatCalls} calls, ${usage.chatIn} tokens in, ${usage.chatOut} out; ${lost} lost`);
  return lost || answers.some((a) => a.arm === "dated" && a.faults.length) ? 1 : 0;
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
