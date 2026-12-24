import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/try-charts.mjs, the fourteen requests a real chat model is tried with (design 2026-12-23), those about a table the person
 * sent themselves (`--own`, design 2026-12-24) and tables of any other file (`--cases`), against a fake one on this machine:
 * that its calls are answered by the service's own code, that a turn is judged by what was drawn, and what is printed. A real model is
 * never called here.
 */
const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "..");
const judge = await import(new URL("../scripts/own-cases.mjs", import.meta.url).href);
const { SHEETS: HELD_BACK } = await import(new URL("../scripts/own-cases-heldout.mjs", import.meta.url).href);
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((done) => s.close(done));
});

const run = (args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string; err: string }>((done) => {
    execFile(process.execPath, [join(SERVICE, "scripts", "try-charts.mjs"), ...args], { cwd: SERVICE, env: { ...process.env, BENCH_BASE_URL: "", BENCH_KEY: "", BENCH_MODEL: "", ...env }, timeout: 120_000 }, (error, out, err) =>
      done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out, err }),
    );
  });

type Body = { messages: Array<{ role: string; content: string | null }>; tools: Array<{ function: { name: string } }> };
type Message = { content?: string | null; tool_calls?: unknown[] };
const sends = (input: unknown): Message => ({ tool_calls: [{ id: "c1", type: "function", function: { name: "send_file", arguments: JSON.stringify(input) } }] });
const reads = (input: unknown): Message => ({ tool_calls: [{ id: "c0", type: "function", function: { name: "read_file", arguments: JSON.stringify(input) } }] });
async function tried(only: string | null, answers: Message[], more: string[] = []) {
  const asked: Body[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      asked.push(JSON.parse(body));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: null, ...(answers[asked.length - 1] ?? { content: "好。" }) } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const result = await run([...more, ...(only === null ? [] : ["--only", only])], { BENCH_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, BENCH_KEY: "sk-not-real", BENCH_MODEL: "made-up-model" });
  return { asked, ...result };
}

const SPENT = [["2026-09-03", "超市", "286.5"], ["2026-09-09", "加油", "320"], ["2026-10-02", "高铁票", "553"], ["2026-10-12", "换轮胎", "1800"], ["2026-11-11", "羽绒服", "699"]];
const MONTHS = {
  name: "开销.xlsx",
  sheets: [{ name: "开销", columns: [{ title: "日期", type: "date" }, { title: "项目", type: "text" }, { title: "金额", type: "money", unit: "元", total: "sum" }], rows: SPENT }],
  chart: { kind: "bar", labels: "日期", values: ["金额"], by: "month" },
};
const GUESTS = {
  name: "客人.xlsx",
  sheets: [{ name: "客人", columns: [{ title: "星期", type: "text" }, { title: "客人", type: "number" }], rows: [["周一", "41"], ["周二", "38"], ["周六", "93"]] }],
  chart: { kind: "bar", labels: "星期", values: ["客人"] },
};

// (Each starts the script, which loads the service's own code: seconds on a busy machine.)
describe("the fourteen requests", { timeout: 90_000 }, () => {
  it("without a network it says what they are; without an endpoint it asks for one", async () => {
    const dry = await run(["--dry-run"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("14 requests, 15 turns: month-zh, share-zh, two-zh, weight-zh, again-zh, month-ja, share-ja, weight-en, two-en, prices-zh, table-zh, table-en, rating-en, flow-ja");
    expect(dry.out).toContain("chart offered: yes");
    const none = await run([]);
    expect([none.code, none.err.trim()]).toEqual([2, "Set BENCH_BASE_URL, BENCH_KEY, BENCH_MODEL in the environment (they are never printed)."]);
  });

  it("asks as the service asks, answers with the service's chart, and counts the sentence's numbers by where they are; nothing of a reply, the key or the model is printed", async () => {
    const { asked, code, out, err } = await tried("month-zh", [sends(MONTHS), { content: "10月最多，2,353 元，换轮胎 1800，平均每月 1219.5。" }]);
    expect(code, `${out}${err}`).toBe(0);
    expect(asked[0]!.messages[0]!.content).toContain("send_file 的 chart");
    // The person's words as they are: nothing of the office bench's 「做成 Excel 文件」 behind them.
    expect(asked[0]!.messages.at(-1)!.content).toMatch(/把这几个月的开销画成图$/);
    const answer = JSON.parse(asked[1]!.messages.at(-1)!.content!) as { chart: unknown };
    expect(answer.chart).toMatchObject({ drawn: "bar", labels: "日期", by: "month", numbers: [{ total: "3,658.50" }] });
    expect(out).toContain("ok   month-zh: wanted bar; send_file{name,sheets,chart{kind=bar,labels,values,by=month}}; drawn bar, 3 names, 1 columns; numbers said 4: 2 in the chart, 1 only in the chat, 1 nowhere");
    expect(out).toContain("as wanted 1/1 turns (1 answered); numbers said that are nowhere 1; tokens in 200, out 20");
    expect(`${out}${err}`).not.toMatch(/最多|轮胎|sk-not-real|made-up-model|127\.0\.0\.1/);
  });

  it("「换成折线」 is answered from the table of the turn before, without its rows", async () => {
    const { asked, code, out } = await tried("again-zh", [sends(GUESTS), { content: "周六 93 人最多。" }, sends({ name: "客人.xlsx", from: "f1", chart: { kind: "line", labels: "星期", values: ["客人"] } }), { content: "换好了。" }]);
    expect(code, out).toBe(0);
    // The second turn's request holds the short record of the first chart.
    expect(JSON.stringify(asked[2]!.messages)).toContain("drawn");
    expect(out).toContain("ok   again-zh#2: wanted line; send_file{name,from,chart{kind=line,labels,values}}; drawn line, 3 names, 1 columns; numbers said 0");
  });

  it("a chart where none was wanted, and none where one was, are not as wanted; what the reply drew by itself is named", async () => {
    const prices = await tried("prices-zh", [sends(GUESTS), { content: "好了。" }]);
    expect([prices.code, prices.out.split("\n")[0]]).toEqual([1, expect.stringMatching(/^NOT {2}prices-zh: wanted no chart; send_file\{.*drawn bar/)]);
    const share = await tried("share-zh", [{ content: "```mermaid\npie\n\"房租\" : 4800\n```" }]);
    expect([share.code, share.out.split("\n")[0]]).toEqual([1, "NOT  share-zh: wanted pie; no tool; drawn none; wrote mermaid; numbers said 1: 0 in the chart, 1 only in the chat, 0 nowhere"]);
  });

  it("an endpoint that fails is said by its status", async () => {
    const { code, out } = await run(["--only", "flow-ja"], { BENCH_BASE_URL: "http://127.0.0.1:9/v1", BENCH_KEY: "sk-not-real", BENCH_MODEL: "x" });
    expect(code).toBe(1);
    expect(out).toMatch(/NOT {2}flow-ja: failed \(\w+\)/);
  });
});

describe("the requests about a table of the person's own", { timeout: 120_000 }, () => {
  const done: Message = { content: "好了。" };
  const draws = (kind: string, labels: string, values: string[], more: Record<string, unknown> = {}) => sends({ name: "图.xlsx", from: "f1", chart: { kind, labels, values, ...more } });
  const adds = (column: Record<string, unknown>) => sends({ name: "新表.xlsx", from: "f1", sheets: [{ columns: [column] }] });

  it("each half, answered as it should be, is as wanted: the numbers added up beforehand are those the service draws", async () => {
    const tuning = await tried(
      "ledger-zh,share-ja,weight-en,column-zh,ask-zh,long-en,sheet-zh,spent-zh,subtotal-zh,months-zh",
      [
        ...[reads({ file: "f1" }), draws("bar", "日期", ["支出"], { by: "month" }), done],
        ...[draws("pie", "費目", ["金額"]), done],
        ...[draws("line", "Date", ["Weight"]), done],
        ...[adds({ title: "总分", type: "number", calc: "[语文]+[数学]+[英语]" }), done],
        ...[reads({ file: "f1" }), { content: "十月一共 4,099 元。" }],
        ...[draws("bar", "Date", ["Amount"], { by: "month" }), done],
        ...[sends({ name: "十月.xlsx", from: "f1", sheets: [{ name: "10月" }], chart: { kind: "pie", labels: "项目", values: ["金额"] } }), done],
        ...[sends({ name: "十月.xlsx", from: "f2", chart: { kind: "bar", labels: "项目", values: ["金额"] } }), done],
        // Told what was added together, the model asks again; told of the sheets, it names one.
        ...[draws("bar", "日期", ["金额"], { by: "month" }), sends({ name: "图.xlsx", from: "f1", only: { column: "类型", words: ["支出"] }, chart: { kind: "bar", labels: "日期", values: ["金额"], by: "month" } }), done],
        ...[draws("bar", "类别", ["金额"]), done],
        ...[draws("bar", "项目", ["金额"]), sends({ name: "图.xlsx", from: "f1", sheets: [{ name: "十月" }], chart: { kind: "bar", labels: "项目", values: ["金额"] } }), done],
      ],
      ["--own"],
    );
    expect(tuning.code, `${tuning.out}${tuning.err}`).toBe(0);
    expect(tuning.out).toContain("as wanted 11/11 turns (11 answered)");
    expect(tuning.out).toContain("ok   spent-zh: wanted bar or line; send_file{name,from,chart{kind=bar,labels,values,by=month}} then send_file{name,from,only,chart{kind=bar,labels,values,by=month}}; drawn bar, 3 names, 1 columns");
    expect(tuning.out).toContain("ok   months-zh: wanted bar or pie; send_file{name,from,chart{kind=bar,labels,values}} refused then");
    // The person's file as the service shows it: the cells, and not what our own code is told beside them; and the answer is material.
    const read = JSON.parse(tuning.asked[1]!.messages.at(-1)!.content!) as { text: string };
    expect(read.text).toContain("\t支出（元）\n");
    expect(read.text).not.toContain("\\=");
    expect(JSON.parse(tuning.asked[2]!.messages.at(-1)!.content!)).toMatchObject({ about: expect.any(String), chart: { drawn: "bar" }, read: expect.arrayContaining([expect.stringContaining("第 11 行是合计")]) });

    const held = await tried(
      "month-ja,two-zh,share-en,column-en,ask-ja,typo-zh,long-zh",
      [
        ...[draws("bar", "日付", ["金額"], { by: "month" }), done],
        ...[draws("bar", "月份", ["收入", "成本"]), done],
        ...[draws("pie", "Answer", ["Share"]), done],
        ...[adds({ title: "Amount", type: "money", unit: "$", calc: "[Qty]*[Unit price ($)]" }), done],
        ...[done, done],
        ...[draws("line", "交易日", ["金额"], { by: "month" }), done],
      ],
      ["--own", "--heldout"],
    );
    expect(held.code, `${held.out}${held.err}`).toBe(0);
    expect(held.out).toContain("as wanted 7/7 turns (7 answered)");
  });

  it("a small table the model typed out with the right numbers is as wanted, and counted apart", async () => {
    const rows = [["2026-10-05", "81.6"], ["2026-10-12", "81.1"], ["2026-10-19", "80.7"], ["2026-10-26", "80.9"], ["2026-11-02", "80"], ["2026-11-09", "79.6"]];
    const typed = { name: "图.xlsx", sheets: [{ columns: [{ title: "Date", type: "date" }, { title: "Weight", type: "number" }], rows }], chart: { kind: "line", labels: "Date", values: ["Weight"] } };
    const { code, out } = await tried("weight-en", [sends(typed), done], ["--own"]);
    expect(code, out).toBe(0);
    expect(out).toMatch(/ok {3}weight-en: .*rows typed 6;/);
    expect(out).toContain("as wanted 1/1 turns (1 answered, 1 of them typed by the model itself)");
  });

  it("rows the model typed out with others left out, a chart nobody asked for, and a wrong column are not as wanted; a long table is read by pages", async () => {
    const retyped = { name: "图.xlsx", sheets: [{ columns: [{ title: "Date", type: "date" }, { title: "Weight", type: "number" }], rows: [["2026-10-05", "81.6"], ["2026-10-19", "80.7"], ["2026-11-09", "80"]] }], chart: { kind: "line", labels: "Date", values: ["Weight"] } };
    const wrong = await tried("weight-en,column-zh,ask-zh", [sends(retyped), done, adds({ title: "总分", type: "number", calc: "[语文]+[数学]" }), done, draws("bar", "日期", ["支出"], { by: "month" }), done], ["--own"]);
    expect(wrong.code).toBe(1);
    expect(wrong.out).toMatch(/NOT {2}weight-en: wanted line; .*drawn line, 3 names, 1 columns; rows typed 3;/);
    expect(wrong.out).toContain("NOT  column-zh: wanted a column;");
    expect(wrong.out).toContain("NOT  ask-zh: wanted no chart;");
    const long = await tried("long-en", [reads({ file: "f1" }), reads({ file: "f1", from: 5000 }), done], ["--own"]);
    const [first, second] = [1, 2].map((i) => JSON.parse(long.asked[i]!.messages.at(-1)!.content!) as { from: number; next: number | null });
    expect(first).toMatchObject({ from: 0, next: expect.any(Number) });
    expect(second!.from).toBe(5000);
  });
});

describe("tables of another file (`--cases`)", { timeout: 120_000 }, () => {
  const FILE = join(SERVICE, "tests", "fixtures", "sent", "cases.mjs");
  const done: Message = { content: "画好了，看一下。" };
  const chart = { kind: "bar", labels: "日期", values: ["金额"], by: "month" };
  const beans = (calc: string) => sends({ name: "豆子.xlsx", from: "f1", sheets: [{ columns: [{ title: "金额", type: "money", calc }] }] });

  it("answered well each is right, its cells read as the file has them; what was called, answered and replied goes into the folder", async () => {
    const dump = mkdtempSync(join(tmpdir(), "try-charts-"));
    try {
      const { code, out, err } = await tried(
        null,
        [sends({ name: "花销.xlsx", from: "f1", chart, only: { 进出: ["出"] } }), done, sends({ name: "a.xlsx", from: "f1", chart: { kind: "pie", labels: "Answer", values: ["Share"] } }), done, beans("[袋数]*[单价]"), done],
        ["--cases", FILE, "--dump", dump],
      );
      expect(code, `${out}${err}`).toBe(0);
      expect(out.trim().split("\n")).toEqual(["right         pocket: 1 calls", "right         answers: 1 calls", "right         beans: 1 calls", "3 cases: right 3; wrong, said 0; wrong, unsaid 0; none 0; rows typed in 0"]);
      expect(readdirSync(dump).sort()).toEqual(["answers.json", "beans.json", "pocket.json"]);
      expect(JSON.parse(readFileSync(join(dump, "pocket.json"), "utf8"))).toMatchObject({ id: "pocket", verdict: "right", trap: expect.any(String), calls: [{ name: "send_file", input: { only: { 进出: ["出"] } }, output: { read: expect.any(Array) } }], reply: "画好了，看一下。" });
    } finally {
      rmSync(dump, { recursive: true, force: true });
    }
  });

  it("a wrong figure is counted by whether the answer shows it, nothing made by why, and rows typed by the model beside; no word of a reply or a file is printed", async () => {
    const typed = sends({ name: "a.xlsx", sheets: [{ columns: [{ title: "Answer", type: "text" }, { title: "Share", type: "number" }], rows: [["Yes", "62"], ["No", "37"]] }], chart: { kind: "pie", labels: "Answer", values: ["Share"] } });
    const { code, out } = await tried(null, [sends({ name: "花销.xlsx", from: "f1", chart }), done, reads({ file: "f1" }), typed, done, beans("[袋数]*[进价]"), done], ["--cases", FILE]);
    // (Only a wrong figure that nothing was said of fails the run.)
    expect(code).toBe(0);
    expect(out.trim().split("\n")).toEqual([
      "wrong, said   pocket: 1 calls; rows left out as totals; the rows added together (said of all such); the words added together (said of all such); how it was put together (said of all such)",
      "wrong, said   answers: 2 calls; numbers the model wrote itself; rows typed 2",
      "none          beans: 1 calls; no such column",
      "3 cases: right 0; wrong, said 2; wrong, unsaid 0; none 1; rows typed in 1",
    ]);
  });

  it("the tables held back have the shape of the others", () => {
    expect(judge.casesOf(HELD_BACK).requests).toHaveLength(24);
    expect(new Set(HELD_BACK.map((c: { id: string }) => c.id)).size).toBe(24);
  });

  it("a sentence said of every such picture does not count as said; a day is the same day however it is written", () => {
    const judged = (labels: string[], values: string[], read: string[], right: unknown) =>
      judge.judgedCase({ want: "chart", right: [right] }, { made: { chart: { labels, series: [{ values }] }, table: { sheets: [] } } }, [{ name: "send_file", input: {}, output: { read } }], 0);
    const mixed = "名字相同的行合在一起了。这些行里，进出：出 2 行、进 2 行。";
    expect(judged(["7月"], ["620"], [mixed], { "7月": 120 })).toMatchObject({ verdict: "wrong, unsaid", general: true, keys: ["the words added together (said of all such)"] });
    expect(judged(["7月"], ["620"], [mixed, "第 5 行又是一遍列名（「日期」），下面算进去 2 行。"], { "7月": 120 })).toMatchObject({ verdict: "wrong, said", general: false });
    for (const [shown, meant] of [["2026-12-01", "12月1日"], ["12/1", "12月1日"], ["2026-12-01", "Dec 1"], ["1 Dec 2026", "2026-12-01"], ["Dec 1st", "12/1"]] as const) expect(judged([shown], ["50"], [], { [meant]: 50 }).verdict, `${shown} ${meant}`).toBe("right");
    for (const [shown, meant] of [["2026-12-11", "12月1日"], ["2025-12-01", "2026-12-01"], ["2026-12-01", "12月"]] as const) expect(judged([shown], ["50"], [], { [meant]: 50 }).verdict, `${shown} ${meant}`).not.toBe("right");
  });

  it("what is said of particular rows and columns counts as said", () => {
    const keys = (read: string) => judge.judgedCase({ want: "chart", right: [{ 甲: 1 }] }, { made: { chart: { labels: ["甲"], series: [{ values: ["2"] }] }, table: { sheets: [] } } }, [{ name: "send_file", input: {}, output: { read: [read] } }], 0);
    for (const [read, key] of [
      ["「金额」里写着 CR 的是按负数读的。", "read one of two ways"],
      ["「日期」不是按先后排的，行按日期重新排过，再从最早的一行累加。", "the order of the days"],
      ["「重量」里的「2.125」算作 2125。", "read one of two ways"],
      ["「累计」是一行一行累加的，按「处室」分开看没有意义，画的是每个名字的「金额」合计。", "a running sum by names"],
      ["「丙」没有数，没有画。", "names without a number"],
      ["表里没有「销售额」这一列，没有写进去；要加的列写 calc，由系统算。", "a column of no file"],
      ["其中 1 行没有数（第 3 行「弯曲」），没有算。", "rows without a number"],
      ["没有写着「1kg」的，按数取了「1.0 kg」2 行。", "words taken that are written otherwise"],
      ["「25mm」和「25 mm」算作一种。", "words taken that are written otherwise"],
      ["「登记期」有 3 格只写了月份（如「2026年1月」），算在那个月里。", "months among days"],
      ["这些数〔f1〕里没有，是你自己算的，系统没有核对过：714。", "numbers the model wrote itself"],
    ]) expect(keys(read!)).toMatchObject({ verdict: "wrong, said", keys: [key] });
    for (const always of ["按月取最后一天。", "「合计」是从上往下一行一行累加的（第一行 1，最后一行 3）；", "图上「a」「b」是分开画的，没有相加；"]) expect(keys(always)).toMatchObject({ verdict: "wrong, unsaid", general: true });
  });

  it("a reply that says nothing after its tools is asked once more in words alone, as the service does; how each round ended is in the folder", async () => {
    const dump = mkdtempSync(join(tmpdir(), "try-charts-"));
    try {
      const { asked, out } = await tried("beans", [reads({ file: "f1" }), { content: "" }, { content: "表里有两种豆子。" }], ["--cases", FILE, "--dump", dump]);
      expect(asked).toHaveLength(3);
      expect(asked[2]).toMatchObject({ tool_choice: "none" });
      expect(asked[2]!.messages[0]!.content).toContain("工具已经运行完");
      expect(out).toContain("none          beans: 1 calls; the tool was not used");
      expect(JSON.parse(readFileSync(join(dump, "beans.json"), "utf8"))).toMatchObject({ finish: ["stop", "stop", "silent", "stop"], reply: "表里有两种豆子。" });
      // What it read says how to go on.
      expect(JSON.parse(asked[1]!.messages.at(-1)!.content!).note).toContain("不写 rows");
    } finally {
      rmSync(dump, { recursive: true, force: true });
    }
  });

  it("a table typed without its numbers is answered as the service answers it, and a picture's name makes a workbook", async () => {
    const empty = sends({ name: "a.xlsx", sheets: [{ columns: [{ title: "Answer", type: "text" }, { title: "Share", type: "number", total: "sum" }], rows: [["Yes", null], ["No", null]] }], chart: { kind: "pie", labels: "Answer", values: ["Share"] } });
    const { asked, out } = await tried("answers", [empty, sends({ name: "a.png", from: "f1", chart: { kind: "pie", labels: "Answer", values: ["Share"] } }), done], ["--cases", FILE]);
    expect(JSON.parse(asked[1]!.messages.at(-1)!.content!).problems).toEqual([expect.stringContaining("数在已有的表里（f1）")]);
    expect(JSON.parse(asked[2]!.messages.at(-1)!.content!)).toMatchObject({ name: "a.xlsx", chart: { drawn: "pie" } });
    expect(out).toContain("right         answers: 2 calls; rows typed 2");
  });

  it("a file of another shape is said, before anything is asked", async () => {
    const { code, err } = await run(["--cases", join(SERVICE, "scripts", "own-charts.mjs")]);
    expect([code, err.trim()]).toEqual([2, expect.stringMatching(/own-charts\.mjs: it exports no list SHEETS$/)]);
  });
});
