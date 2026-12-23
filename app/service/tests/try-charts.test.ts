import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/try-charts.mjs, the fourteen requests a real chat model is tried with (design 2026-12-23), against a fake one on this machine:
 * that its calls are answered by the service's own code, that a turn is judged by what was drawn, and what is printed. A real model is
 * never called here.
 */
const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "..");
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
type Message = { content?: string; tool_calls?: unknown[] };
const sends = (input: unknown): Message => ({ tool_calls: [{ id: "c1", type: "function", function: { name: "send_file", arguments: JSON.stringify(input) } }] });
async function tried(only: string, answers: Message[]) {
  const asked: Body[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      asked.push(JSON.parse(body));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, ...(answers[asked.length - 1] ?? { content: "好。" }) } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const result = await run(["--only", only], { BENCH_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, BENCH_KEY: "sk-not-real", BENCH_MODEL: "made-up-model" });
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
