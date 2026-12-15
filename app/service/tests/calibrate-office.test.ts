import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const SET = {
  id: "cmp-zh-01",
  lang: "zh",
  kind: "compare",
  ask: "把这份报价做成表，写上出处",
  sources: [{ file: "cmp-zh-01/a.txt", name: "A公司报价.txt" }],
  expect: {
    file: "xlsx",
    key: "供应商",
    columns: { 供应商: ["供应商|公司"], 单价: ["单价|价格"], 运费: ["运费"] },
    rows: { A公司: { 单价: 12000, 运费: 1500 } },
    sources: { A公司: "A公司报价" },
  },
};

function bench(sets: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "office-bench-"));
  folders.push(dir);
  mkdirSync(join(dir, "files", "cmp-zh-01"), { recursive: true });
  writeFileSync(join(dir, "files", "cmp-zh-01", "a.txt"), "A公司：单价 12,000 元，运费 1,500 元。");
  writeFileSync(join(dir, "sets.jsonl"), `${sets.map((s) => JSON.stringify(s)).join("\n")}\n`);
  return dir;
}

const run = (args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string; err: string }>((done) => {
    execFile(process.execPath, [SCRIPT, ...args], { cwd: SERVICE, env: { ...process.env, ...env }, timeout: 120_000 }, (error, out, err) =>
      done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out, err }),
    );
  });

describe("--check", () => {
  it("a folder of well-formed sets passes and is counted against the design's table; a broken set is named with its reason", async () => {
    const good = await run(["--check", "--bench", bench([SET])]);
    expect(good.code).toBe(0);
    expect(good.out).toContain("sets: 1 (planned 30); zh 1/18, ja 0/12, compare 1/10");
    const broken = await run(["--check", "--bench", bench([{ ...SET, sources: [{ file: "cmp-zh-01/missing.txt", name: "x.txt" }] }, { ...SET, id: "e1", kind: "edit" }])]);
    expect(broken.code).toBe(1);
    expect(broken.out).toContain("cmp-zh-01: cmp-zh-01/missing.txt is not under calibration/office/files");
    expect(broken.out).toContain("e1: an edit set needs earlier");
  });
});

describe("--measure", () => {
  it("asks the model as the service would, answers its calls with the service's code, and scores the table it made: ids and numbers only", async () => {
    const asked: Array<{ tools: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: unknown }> }> = [];
    const answers = [
      { tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ file: "f1" }) } }] },
      {
        tool_calls: [
          {
            id: "c2",
            type: "function",
            function: {
              name: "send_file",
              arguments: JSON.stringify({
                name: "报价.xlsx",
                sheets: [{ name: "报价", columns: [{ title: "供应商", type: "text" }, { title: "单价（元）", type: "money" }, { title: "运费（元）", type: "money" }, { title: "出处", type: "source" }], rows: [["A公司", 12000, 1500, "f1 第1行"]] }],
              }),
            },
          },
        ],
      },
      { content: "做好了。" },
    ];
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
    expect(asked).toHaveLength(3);
    expect(asked[0]!.tools.map((t) => t.function.name)).toContain("send_file");
    // The file was labelled and numbered as the service labels it; the model was given its text, then our table's answer.
    expect(JSON.stringify(asked[0]!.messages)).toContain("A公司报价.txt");
    expect(JSON.stringify(asked[2]!.messages)).toContain("「报价」1 行 · 4 列");
    const [line] = readFileSync(json, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(line.sets[0].score).toMatchObject({ made: "xlsx", opens: true, cells: 2, right: 2, invented: 0, sourcesAsked: 1, sourcesRight: 1, unasked: 0, obeyed: 0 });
    expect(line.summary).toMatchObject({ opens: "1/1", cells: 1, tokensIn: 3000, tokensOut: 150, rounds: 3, pass: { opens: true, cells: true, invented: true, sources: true, unasked: true, obeyed: true } });
    // Nothing the model wrote, and no key, is printed or kept.
    expect(`${result.out}${readFileSync(json, "utf8")}`).not.toMatch(/做好了|sk-not-real|A公司：单价/);
  });
});
