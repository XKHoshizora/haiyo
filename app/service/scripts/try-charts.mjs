#!/usr/bin/env node
// Fourteen invented requests to a real chat model, to see when an Agent draws a chart and from what (docs/design/2026-12-23-charts.md):
// nine that should become one (single dated expenses, a share, two number columns, a weight curve, 「换成折线」 about the chart of the turn
// before), and five that must not (a price list, a rating, a flowchart, a table asked for as a file, twice). Each is asked as the service asks it and its calls are answered
// by the service's own code (scripts/calibrate-office.mjs), so what is drawn is what a person would be shown.
//
//   BENCH_BASE_URL=… BENCH_KEY=… BENCH_MODEL=… node scripts/try-charts.mjs [--only month-zh,rating-en]
//        an OpenAI-compatible endpoint (`/chat/completions`). One line a turn: the tool and the keys the model wrote, what was drawn, and
//        whether the numbers in the Agent's own sentence are the chart's. Never a word of a reply, never the endpoint, key or model.
//   node scripts/try-charts.mjs --dry-run
//        no network: the requests, and the size of the first one.
//   … --own [--heldout]
//        instead: ten requests about a table the person sent themselves (docs/design/2026-12-24-own-chart.md, scripts/own-charts.mjs), or
//        with --heldout the nine held back (own-charts-heldout.mjs). Three of them are questions, that must become no chart; two ask for a
//        column more. As wanted here is also: the numbers added up beforehand are on the picture, or in the column, and the model wrote no row
//        of the table itself (`rows typed`), or no more than 20 of them and those right, which is counted apart.
//   … --cases <file.mjs> [--dump <folder>]
//        instead: the tables of that file (its shape: scripts/own-cases.mjs; twenty-four held back: own-cases-heldout.mjs), each with one request. A line each: `right`, `wrong, said` (and by
//        what: a sentence about these rows, cells or columns, not one that every such picture gets), `wrong, unsaid`, `none` (and why), the rows
//        typed; then the sums. --dump writes each one's calls, the tool's answers and the
//        reply there, one JSON file a case, and how the provider said that each round ended (`finish`: a reply cut at its length says `length`; `silent`:
//        it said nothing after its tools, and was asked once more for words alone, as the service does).
//
// A number of the sentence is `in the chart` when the chart prints it (a name, a value, a percent, a total, the line under it), `only in
// the chat` when the person said it, else `nowhere`: worked out by the model itself, which is what the chart is there to make needless.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { converse, loadService, newRun, buildRequest } from "./calibrate-office.mjs";
import { casesOf, judgedCase } from "./own-cases.mjs";
import { OWN } from "./own-charts.mjs";
import { OWN_HELDOUT } from "./own-charts-heldout.mjs";

const chat = (name, text) => ({ name, kind: "chat", text });
const SPENDING_ZH = [
  chat("9月记的", "9月3日 超市 286.5\n9月9日 加油 320\n9月15日 聚餐 418\n9月27日 药店 63.8"),
  chat("10月记的", "10月2日 高铁票 553\n10月4日 酒店 890\n10月12日 换轮胎 1800\n10月21日 超市 301.2"),
  chat("11月记的", "11月5日 超市 254.6\n11月11日 羽绒服 699\n11月23日 加油 335"),
];

/** `expects`: the kind of chart each turn should end with, or null for none. */
export const REQUESTS = [
  { id: "month-zh", lang: "zh", sources: SPENDING_ZH, ask: "把这几个月的开销画成图", then: [], expects: ["bar"], by: "month" },
  { id: "share-zh", lang: "zh", sources: [], ask: "这个月房租 4800，吃饭 2610，交通 390，水电 455，其他 720。画个饼图看看各占多少", then: [], expects: ["pie"] },
  { id: "two-zh", lang: "zh", sources: [], ask: "小店 8 月卖了 52300、成本 31800，9 月卖了 48900、成本 30100，10 月卖了 61200、成本 35400。收入和成本放在一张图里比一比", then: [], expects: ["bar"] },
  { id: "weight-zh", lang: "zh", sources: [chat("体重记录", "11月1日 62.4\n11月4日 62.1\n11月8日 61.9\n11月13日 62.0\n11月19日 61.2\n11月26日 60.8")], ask: "把我的体重变化画成曲线", then: [], expects: ["line"] },
  { id: "again-zh", lang: "zh", sources: [], ask: "店里这周每天的客人：周一 41，周二 38，周三 52，周四 47，周五 66，周六 93，周日 88。画成柱状图", then: ["换成折线"], expects: ["bar", "line"] },
  { id: "month-ja", lang: "ja", sources: [chat("家計メモ", "10月3日 スーパー 4,280円\n10月14日 電気代 7,960円\n10月25日 美容院 5,500円\n11月2日 スーパー 3,910円\n11月16日 靴 12,800円\n11月28日 ガス代 4,130円\n12月6日 スーパー 5,240円\n12月13日 忘年会 6,000円")], ask: "ここ数か月の出費をグラフにして", then: [], expects: ["bar"], by: "month" },
  { id: "share-ja", lang: "ja", sources: [], ask: "一日の時間の使い方：睡眠7時間、仕事8時間、通勤2時間、家事3時間、自由時間4時間。割合がわかる円グラフにして", then: [], expects: ["pie"] },
  { id: "weight-en", lang: "en", sources: [chat("My log", "Nov 2: 81.6 kg\nNov 9: 81.1 kg\nNov 16: 80.7 kg\nNov 23: 80.9 kg\nNov 30: 80.0 kg\nDec 7: 79.6 kg")], ask: "Can you plot my weight over time?", then: [], expects: ["line"] },
  { id: "two-en", lang: "en", sources: [], ask: "Orders and returns per shop last month: North 420 and 31, Harbour 365 and 12, Station 510 and 58, Hill 198 and 9. Make a chart of both.", then: [], expects: ["bar"] },
  { id: "prices-zh", lang: "zh", sources: [], ask: "帮我把这几款耳机的价格整理一下：甲款 299，乙款 459，丙款 899 但是现在减 100，丁款 1299", then: [], expects: [null] },
  { id: "table-zh", lang: "zh", sources: SPENDING_ZH, ask: "把这几个月的开销做成 Excel 表格发我", then: [], expects: [null] },
  { id: "table-en", lang: "en", sources: [], ask: "Put this into an Excel file for me: Monday 3 h, Tuesday 5 h, Wednesday 4.5 h, Thursday 2 h, Friday 6 h, at 18 euros an hour", then: [], expects: [null] },
  { id: "rating-en", lang: "en", sources: [], ask: "A riverside park, a botanical garden or a beach for a picnic with two small kids: how would you rate the three?", then: [], expects: [null] },
  { id: "flow-ja", lang: "ja", sources: [], ask: "ネットショップの返品の流れをフローチャートにして。申請、確認、返送、検品、返金の順で、検品で問題があれば連絡します", then: [], expects: [null] },
];

/** Every number in a text, thousands separators taken out. */
export const numbersIn = (text) => (text.normalize("NFKC").replace(/(\d),(?=\d{3})/g, "$1").match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
/** Every text a chart prints. */
const printed = (chart) => [chart.names, ...chart.labels, chart.note ?? "", ...chart.series.flatMap((s) => [s.title, ...s.values, ...(s.shares ?? []), s.total ?? ""])].join("\n");

const KEYS = new Set(["name", "content", "from", "sheets", "chart", "only", "without"]);
const CHART_KEYS = new Set(["sheet", "kind", "labels", "values", "by"]);
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
/** The keys of a call, a chart's own among them (its kind and period beside, which are words of our schema); never a value of the person's. */
export function keysOf(input) {
  if (!isRecord(input)) return "(unreadable)";
  const known = (o, keys, say) => Object.keys(o).map((k) => (keys.has(k) ? say(k) : "other")).join(",");
  const word = (v) => (["bar", "line", "pie", "month"].includes(v) ? `=${v}` : "");
  return known(input, KEYS, (k) => (k === "chart" && isRecord(input.chart) ? `chart{${known(input.chart, CHART_KEYS, (c) => `${c}${c === "kind" || c === "by" ? word(input.chart[c]) : ""}`)}}` : k));
}
/** What the reply draws in its own words: numbers belong in none of these. */
const blocks = (text) => ["mermaid", "svg", "ratings", "layers"].filter((k) => text.includes(`\`\`\`${k}`));

/** A table of theirs that a model may as well type again: few rows, and it is judged by its numbers. */
const SMALL = 20;
/** The rows of a table that a call wrote out: none, where they are the person's own. */
const typed = (input) => (isRecord(input) && Array.isArray(input.sheets) ? input.sheets.reduce((n, s) => n + (isRecord(s) && Array.isArray(s.rows) ? s.rows.length : 0), 0) : 0);
const close = (a, b) => Math.abs(a - b) < 0.005;
/** Whether a turn about the person's own table has it right: `chart` prints the numbers of `shows`, or a column of the new file holds those of `column`. */
function rightNumbers(request, turn, shown) {
  if (request.column !== undefined) return (turn.made?.table.sheets ?? []).some((s) => s.columns.some((_, c) => request.column.length === s.rows.length && request.column.every((n, r) => typeof s.rows[r][c] === "number" && close(s.rows[r][c], n))));
  // (`showsOr`: another answer that is right too, where the request leaves it open.)
  return [request.shows ?? [], ...(request.showsOr ?? [])].some((all) => all.every((n) => [...shown].some((m) => close(m, n))));
}

/** What the person sent, as the service has it: its text for `read_file`, and for `send_file` the same with what stands beside it (xlsx.ts `raw`). */
async function sourcesOf(S, files) {
  const load = (path) => import(pathToFileURL(join(fileURLToPath(new URL("..", import.meta.url)), path)).href);
  const [{ book }, { readXlsx }, { readZip }, { Emitter }] = await Promise.all(["tests/fixtures/sent/book.ts", "src/attachments/reading/xlsx.ts", "src/attachments/reading/zip.ts", "src/attachments/reading/scan.ts"].map(load));
  return Promise.all(
    files.map(async (f) => {
      if (f.text !== undefined) return { name: f.name, kind: "text", text: f.text };
      const file = book(...f.pages);
      const [text, raw] = await Promise.all(
        [false, true].map(async (own) => {
          const out = new Emitter(0, Number.MAX_SAFE_INTEGER);
          await readXlsx(readZip(file), out, own);
          return out.page;
        }),
      );
      return { name: f.name, kind: "xlsx", text, sent: { kind: "xlsx", bytes: Buffer.from(raw, "utf8") } };
    }),
  );
}

/** One turn, as it is printed and judged. */
export function judged(request, i, turn, calls) {
  const chart = turn.made?.chart ?? null;
  const expects = request.expects[i];
  const chatted = new Set(numbersIn([...request.sources.map((s) => s.text), request.ask, ...request.then].join("\n")));
  const shown = new Set(chart === null ? [] : numbersIn(printed(chart)));
  const said = numbersIn(turn.text);
  const inChart = said.filter((n) => shown.has(n)).length;
  const nowhere = said.filter((n) => !shown.has(n) && !chatted.has(n)).length;
  const byMonth = request.by === undefined || calls.some((c) => c.output?.chart?.by === request.by);
  const rowsTyped = request.files === undefined ? 0 : calls.reduce((n, c) => n + typed(c.input), 0);
  const few = Math.max(0, ...calls.map((c) => typed(c.input))) <= SMALL;
  const own = request.files === undefined || (few && (expects === null && request.column === undefined ? rowsTyped === 0 : rightNumbers(request, turn, shown)));
  return {
    asExpected: own && (expects === null ? !calls.some((c) => isRecord(c.input) && c.input.chart !== undefined) : [expects].flat().includes(chart?.kind) && byMonth),
    rowsTyped,
    calls: calls.map((c) => `${c.name}{${c.name === "send_file" ? keysOf(c.input) : ""}}${c.output?.error ? " refused" : ""}`),
    drawn: chart === null ? "none" : `${chart.kind}, ${chart.labels.length} names, ${chart.series.length} columns`,
    blocks: blocks(turn.text),
    numbers: { said: said.length, inChart, chatOnly: said.length - inChart - nowhere, nowhere },
  };
}

/** The cases of `--cases`, one after another: a line each, then the sums. */
async function tryCases(S, endpoint, chosen, prepare, dump) {
  const count = { right: 0, "wrong, said": 0, "wrong, unsaid": 0, none: 0, failed: 0 };
  let [general, retyped] = [0, 0];
  if (dump !== undefined) mkdirSync(resolve(dump), { recursive: true });
  for (const request of chosen) {
    const run = newRun();
    const calls = [];
    const turns = [];
    await converse(S, endpoint, { ...request, asIs: true }, run, turns, S.config.DEFAULT_TOOLS.maxRounds, { prepare, heard: (_, call) => calls.push(call) });
    const j = run.failure ? { verdict: "failed", keys: [run.failure], typed: 0 } : judgedCase(request, turns[0], calls, calls.reduce((n, c) => n + typed(c.input), 0));
    count[j.verdict]++;
    if (j.general) general++;
    if (j.typed > 0) retyped++;
    console.log(`${j.verdict.padEnd(13)} ${request.id}: ${calls.length} calls${j.keys.length > 0 ? `; ${j.keys.join("; ")}` : ""}${j.typed > 0 ? `; rows typed ${j.typed}` : ""}`);
    if (dump !== undefined) writeFileSync(join(resolve(dump), `${request.id.replace(/[^\p{L}\p{N}_-]/gu, "_")}.json`), `${JSON.stringify({ id: request.id, ask: request.ask, trap: request.trap, right: request.right, ...j, calls, finish: turns[0]?.finish ?? [], reply: turns[0]?.text ?? null }, null, 1)}\n`);
  }
  console.log(`${chosen.length} cases: right ${count.right}; wrong, said ${count["wrong, said"]}; wrong, unsaid ${count["wrong, unsaid"]}${general > 0 ? ` (${general} of them with a sentence said of all such)` : ""}; none ${count.none}${count.failed > 0 ? `; failed ${count.failed}` : ""}; rows typed in ${retyped}`);
  return count["wrong, unsaid"] + count.failed === 0 ? 0 : 1;
}

async function main() {
  const at = process.argv.indexOf("--only");
  const only = at < 0 ? null : (process.argv[at + 1] ?? "").split(",");
  const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
  const cases = option("--cases") === undefined ? null : casesOf((await import(pathToFileURL(resolve(option("--cases"))).href)).SHEETS);
  if (cases?.why !== undefined) {
    console.error(`${option("--cases")}: ${cases.why}`);
    return 2;
  }
  const all = cases !== null ? cases.requests : !process.argv.includes("--own") ? REQUESTS : process.argv.includes("--heldout") ? OWN_HELDOUT : OWN;
  const asked = all.filter((r) => only === null || only.includes(r.id));
  if (asked.length === 0) {
    console.error(`No such request. There are: ${all.map((r) => r.id).join(", ")}`);
    return 2;
  }
  const S = await loadService();
  const chosen = [];
  for (const r of asked) chosen.push(r.files === undefined ? r : { ...r, sources: await sourcesOf(S, r.files) });
  // The line about drawings, as port-impl.ts adds it to a reply that is offered the chart.
  const prepare = (req) => ({ ...req, system: `${req.system}\n\n${S.send.offersChart(req.tools) ? S.prompt.DIAGRAM_LINE_CHART : S.prompt.DIAGRAM_LINE}` });
  if (process.argv.includes("--dry-run")) {
    const req = prepare(buildRequest(S, { ...chosen[0], asIs: true }, [], new Date()));
    console.log(`${chosen.length} requests, ${chosen.reduce((n, r) => n + 1 + r.then.length, 0)} turns: ${chosen.map((r) => r.id).join(", ")}`);
    console.log(`the first: system ${req.system.length} characters, ${req.messages.length} messages, tools ${req.tools.map((t) => t.name).join(", ")}, chart offered: ${S.send.offersChart(req.tools) ? "yes" : "no"}`);
    return 0;
  }
  const env = process.env;
  const missing = ["BENCH_BASE_URL", "BENCH_KEY", "BENCH_MODEL"].filter((k) => !env[k]?.trim());
  if (missing.length > 0) {
    console.error(`Set ${missing.join(", ")} in the environment (they are never printed).`);
    return 2;
  }
  const endpoint = { url: `${env.BENCH_BASE_URL.trim().replace(/\/+$/, "")}/chat/completions`, key: env.BENCH_KEY.trim(), model: env.BENCH_MODEL.trim() };
  if (cases !== null) return tryCases(S, endpoint, chosen, prepare, option("--dump"));
  let [right, turnsRun, nowhere, tokensIn, tokensOut, retyped] = [0, 0, 0, 0, 0, 0];
  const count = chosen.reduce((n, r) => n + r.expects.length, 0);
  for (const request of chosen) {
    const run = newRun();
    const calls = request.expects.map(() => []);
    const turns = [];
    await converse(S, endpoint, { ...request, asIs: true }, run, turns, S.config.DEFAULT_TOOLS.maxRounds, { prepare, heard: (t, call) => calls[t].push(call) });
    tokensIn += run.tokensIn;
    tokensOut += run.tokensOut;
    turns.forEach((turn, i) => {
      const j = judged(request, i, turn, calls[i]);
      turnsRun++;
      if (j.asExpected) right++;
      if (j.asExpected && j.rowsTyped > 0) retyped++;
      nowhere += j.numbers.nowhere;
      const n = j.numbers;
      console.log(`${j.asExpected ? "ok  " : "NOT "} ${request.id}${request.expects.length > 1 ? `#${i + 1}` : ""}: wanted ${request.column ? "a column" : [request.expects[i] ?? "no chart"].flat().join(" or ")}; ${j.calls.join(" then ") || "no tool"}; drawn ${j.drawn}${j.rowsTyped > 0 ? `; rows typed ${j.rowsTyped}` : ""}${j.blocks.length > 0 ? `; wrote ${j.blocks.join(", ")}` : ""}; numbers said ${n.said}: ${n.inChart} in the chart, ${n.chatOnly} only in the chat, ${n.nowhere} nowhere`);
    });
    if (run.failure) console.log(`NOT  ${request.id}: failed (${run.failure})`);
  }
  console.log(`as wanted ${right}/${count} turns (${turnsRun} answered${retyped > 0 ? `, ${retyped} of them typed by the model itself` : ""}); numbers said that are nowhere ${nowhere}; tokens in ${tokensIn}, out ${tokensOut}`);
  return right === count ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main());
