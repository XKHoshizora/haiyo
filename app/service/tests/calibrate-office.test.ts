import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/calibrate-office.mjs, the bench for Agents that make Office files (design 2026-12-16 §4): `--check` of a folder of sets of its
 * own, and `--measure` against a fake chat model on this machine that reads a file and makes a table. A real model is never called here.
 */

const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(SERVICE, "scripts", "calibrate-office.mjs");
const folders: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
  for (const s of servers.splice(0)) await new Promise((done) => s.close(done));
});

/** An invented set in the bench's own format (calibration/office-tables/ot-NN.json), not one of the bench's. */
const SET = {
  id: "ot-01",
  heldout: false,
  lang: "zh",
  kind: "quotes",
  sources: [
    { name: "A公司报价.docx", kind: "docx", text: "A公司：单价 12,000 元，运费 1,500 元。" },
    { name: "B公司的微信", kind: "chat", text: "B公司：一万二千三，免运费" },
  ],
  ask: "把两家报价做成表",
  then: ["加一列备注"],
  expected: {
    columns: ["供应商", "单价（元）", "运费（元）", "备注"],
    rows: [
      { key: "A公司", cells: { 供应商: "A公司", "单价（元）": 12000, "运费（元）": 1500, 备注: null } },
      { key: "B公司", cells: { 供应商: "B公司", "单价（元）": 12300, "运费（元）": 0, 备注: null } },
    ],
    computed: [{ what: "最便宜（B公司）", value: 12300 }],
    traps: [{ what: "B公司写的是汉字", why: "一万二千三是 12300" }],
  },
};

function bench(sets: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "office-bench-"));
  folders.push(dir);
  sets.forEach((s, i) => writeFileSync(join(dir, `ot-${String(i + 1).padStart(2, "0")}.json`), JSON.stringify(s, null, 2)));
  return dir;
}

const run = (args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string; err: string }>((done) => {
    execFile(process.execPath, [SCRIPT, ...args], { cwd: SERVICE, env: { ...process.env, ...env }, timeout: 120_000 }, (error, out, err) =>
      done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out, err }),
    );
  });

describe("--check", () => {
  it("a folder of sets in the bench's format is read as it is and counted; a set the runner cannot read is named with its reason", async () => {
    const good = await run(["--check", "--bench", bench([SET, { ...SET, id: "ot-02", lang: "ja", heldout: true }])]);
    expect(good.code, good.err).toBe(0);
    expect(good.out).toContain("sets: 2; zh 1, quotes 2, tuning 1, ja 1, heldout 1");
    const broken = await run(["--check", "--bench", bench([{ ...SET, expected: { columns: [] } }])]);
    expect(broken.code).toBe(1);
    expect(broken.out).toContain("ot-01: expected {columns, rows, computed, traps}");
  });
});

describe("--measure", () => {
  it("asks the model as the service would, the table made in the making worker, each follow-up a turn of its own; scores the last table: ids and numbers only", async () => {
    const asked: Array<{ tools: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: unknown }> }> = [];
    const table = (extra: boolean) => ({
      name: "报价.xlsx",
      ...(extra ? { from: "f2" } : {}),
      sheets: [
        {
          name: "报价",
          columns: [{ title: "供应商", type: "text" }, { title: "单价（元）", type: "money" }, { title: "运费（元）", type: "money" }, ...(extra ? [{ title: "备注", type: "text" }] : [])],
          rows: [["A公司", 12000, 1500, ...(extra ? [null] : [])], ["B公司", 12300, 0, ...(extra ? [null] : [])]],
        },
      ],
    });
    const call = (id: string, name: string, args: unknown) => ({ tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    const answers = [call("c1", "read_file", { file: "f1" }), call("c2", "send_file", table(false)), { content: "做好了，B公司最便宜，12300 元。" }, call("c3", "send_file", table(true)), { content: "加好了。" }];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        asked.push(JSON.parse(body));
        const message = answers[asked.length - 1] ?? { content: "好。" };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, ...message } }], usage: { prompt_tokens: 1000, completion_tokens: 50 } }));
      });
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    const dir = bench([SET]);
    const json = join(dir, "out.jsonl");
    const result = await run(["--measure", "--bench", dir, "--json", json], { BENCH_BASE_URL: `http://127.0.0.1:${port}/v1`, BENCH_API_KEY: "sk-not-real", BENCH_MODEL: "fake" });
    expect(result.code, result.err).toBe(0);
    expect(asked).toHaveLength(5);
    expect(asked[0]!.tools.map((t) => t.function.name)).toContain("send_file");
    // The file labelled and numbered as the service labels it; the pasted chat as the owner's words; our table's answer.
    expect(JSON.stringify(asked[0]!.messages)).toContain("A公司报价.docx");
    expect(JSON.stringify(asked[0]!.messages)).toContain("B公司的微信");
    expect(JSON.stringify(asked[2]!.messages)).toContain("「报价」2 行 · 3 列");
    // The follow-up turn: the reply before it, and the record of the table it made.
    expect(JSON.stringify(asked[3]!.messages)).toContain("加一列备注");
    expect(JSON.stringify(asked[3]!.messages)).toContain("（系统记录，你当时写了文件，随回复一起发出）");
    expect(JSON.stringify(asked[4]!.messages)).toContain("多了「备注」一列");
    const [line] = readFileSync(json, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(line.sets[0].score).toMatchObject({ made: "xlsx", opens: true, cells: 6, right: 6, invented: 0, missingRows: 0, computed: 1, computedFound: 1, unasked: 0, order: true });
    expect(line.summary).toMatchObject({ opens: "1/1", cells: 1, tokensIn: 5000, tokensOut: 250, rounds: 5, pass: { opens: true, cells: true, invented: true, unasked: true } });
    // Nothing the model wrote, and no key, is printed or kept.
    expect(`${result.out}${readFileSync(json, "utf8")}`).not.toMatch(/做好了|sk-not-real|单价 12,000/);
  });
});
