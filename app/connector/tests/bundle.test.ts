// THE ONE FILE the site hands out (build.mjs; docs/design/2026-12-16-external-agents-last-slices.md slice 1): the program somebody downloads
// and runs from wherever their browser put it — a folder with spaces and Chinese in its name here — with no checkout, no package, nothing beside it.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { nodeTooOld } from "../bin/node-check.mjs";
import { buildProgram } from "../build.mjs";
import { VERSION } from "../src/main.ts";
import { removeDir, tempDir, until } from "./helpers.ts";

const top = tempDir("hy-bundle-");
after(() => removeDir(top));
const folder = join(top, "我的 下载");
const file = join(folder, "haiyo-connect.mjs");
/** Run as the owner runs it, in an environment with nothing of ours. */
const env = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: process.env.TEMP ?? top, TMP: process.env.TMP ?? top };

before(async () => {
  mkdirSync(folder, { recursive: true });
  await buildProgram({ file });
});

describe("haiyo-connect as one file", () => {
  it("needs nothing beside it: only Node's own modules are imported, it names its version, and it can be read", () => {
    const text = readFileSync(file, "utf8");
    const imported = [...text.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]!);
    assert.ok(imported.length > 0);
    assert.deepEqual(imported.filter((m) => !m.startsWith("node:")), []);
    assert.ok(text.split("\n").slice(0, 3).join("\n").includes(VERSION));
    assert.ok(text.split("\n").length > 1_000, "not squeezed into a few lines: whoever runs it can read it");
    assert.doesNotMatch(text, /\(review |docs\/design|\.superpowers/i, "the notes we keep beside the code are ours, not the program's");
  });

  it("run with nothing: the usage, in plain words, and the exit code of a wrong line", () => {
    let code = 0;
    let out = "";
    try {
      execFileSync(process.execPath, [file], { env, encoding: "utf8", cwd: top });
    } catch (e) {
      ({ status: code, stdout: out } = e as { status: number; stdout: string });
    }
    assert.equal(code, 2);
    assert.match(out, /用法：/);
  });

  it("started by a product as its go-between (`--mcp-shim`): passes each message on to this run's relay and the answer back, and ends with it", async () => {
    const server = createServer((s) => {
      s.setEncoding("utf8");
      s.on("data", (d: string) => s.write(`ANSWER ${d}`));
    });
    const address = process.platform === "win32" ? `\\\\.\\pipe\\hy-bundle-${process.pid}` : join(top, "relay.sock");
    await new Promise<void>((r) => server.listen(address, r));
    const shim = spawn(process.execPath, [file, "--mcp-shim", address], { env, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    shim.stdout.setEncoding("utf8");
    shim.stdout.on("data", (d: string) => (out += d));
    const ended = new Promise<number | null>((r) => shim.on("exit", r));
    shim.stdin.write("{}\n");
    await until(() => out.includes("ANSWER {}"), "the relay's answer");
    shim.stdin.end();
    assert.equal(await ended, 0);
    server.close();
  });

  it("names itself — this very file — in the line that logs a product in and in the go-between a product starts", async () => {
    const own = join(folder, "entry.mjs");
    await buildProgram({ file: own, input: join(import.meta.dirname, "fixtures", "self-entry.mjs") });
    const said = JSON.parse(execFileSync(process.execPath, [own, join(top, "ctl")], { env, encoding: "utf8" })) as { line: string; args: string[] };
    assert.equal(said.line, `node '${own}' --login codex`);
    assert.deepEqual(said.args, [own, "--mcp-shim", "ADDRESS"]);
  });
});

describe("a Node too old for it", () => {
  it("is said in one sentence, with where to get a newer one; a new enough one says nothing", () => {
    for (const old of ["18.20.4", "22.12.0", "23.11.1"]) {
      assert.match(nodeTooOld(old)!, new RegExp(`Node\\.js 24[^\\n]*${old.replaceAll(".", "\\.")}[^\\n]*nodejs\\.org`));
      assert.ok(!nodeTooOld(old)!.includes("\n"));
    }
    for (const fine of ["24.0.0", "26.10.0"]) assert.equal(nodeTooOld(fine), null);
  });
});
