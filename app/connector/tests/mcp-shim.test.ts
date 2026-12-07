// THE MCP SHIM (wiring 2026-12-08 §3): the product starts it from the MCP config the launch wrote; it forwards each MCP message to the
// site's `/api/mcp/run` with the run token — which is held in the connector's memory only: never in a file, an argv or an environment.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openRelay } from "../src/relay.ts";
import { writeShimConfig } from "../src/products/claude.ts";
import { removeDir, tempDir, TOKEN, until } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));

/** Every file under `dir`, recursively, with its content. */
function files(dir: string): Array<{ path: string; text: string }> {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath, d.name))
    .map((p) => ({ path: p, text: readFileSync(p, "latin1") }));
}

describe("the MCP shim", () => {
  it("forwards each request to the site with the run token, answers on stdout, and the token is in no file, argv or env", async () => {
    const seen: Array<{ auth: string | undefined; body: unknown; accept: string | undefined }> = [];
    const site = createServer((req: IncomingMessage, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const msg = JSON.parse(body) as { id?: number; method: string };
        seen.push({ auth: req.headers.authorization, body: msg, accept: req.headers.accept });
        if (msg.id === undefined) return void res.writeHead(202).end();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: msg.method === "tools/call" ? { content: [{ type: "text", text: "{\"text\":\"PAGE\"}" }] } : { ok: true } }));
      });
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/api/mcp/run`;
    const ctl = tempDir("hy-ctl-");
    dirs.push(ctl);
    const relay = await openRelay({ dir: ctl, url, token: TOKEN });
    const configPath = writeShimConfig(ctl, relay.address);
    const config = JSON.parse(readFileSync(configPath, "utf8")) as { mcpServers: { haiyo: { command: string; args: string[] } } };
    // Started as the product starts it: the command and args of the config, the product's (scrubbed) environment.
    const childEnv = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
    const shim = spawn(config.mcpServers.haiyo.command, config.mcpServers.haiyo.args, { env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    shim.stdin.on("error", () => {});
    const out: string[] = [];
    let buf = "";
    shim.stdout.on("data", (c: Buffer) => {
      buf += c.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop()!;
      out.push(...lines.filter((l) => l !== ""));
    });
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_more", arguments: {} } })}\n`);
    await until(() => out.length === 2 && seen.length === 3, "two answers, three requests");
    assert.deepEqual(
      seen.map((s) => s.auth),
      [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`],
    );
    assert.deepEqual(
      seen.map((s) => (s.body as { method: string }).method),
      ["initialize", "notifications/initialized", "tools/call"],
    );
    assert.ok(seen.every((s) => s.accept?.includes("application/json")));
    const answers = out.map((l) => JSON.parse(l) as { id: number });
    assert.deepEqual(answers.map((a) => a.id).sort(), [1, 2]);
    // The token: in no file the launch wrote, not in the shim's argv, not in its environment.
    for (const f of files(ctl)) assert.ok(!f.text.includes(TOKEN), `not in ${f.path}`);
    assert.ok(!config.mcpServers.haiyo.args.join(" ").includes(TOKEN));
    assert.ok(!Object.values(childEnv).join(" ").includes(TOKEN));
    assert.ok(statSync(configPath).isFile());

    // Closed with its run: the shim's next request is answered as an error, the site sees nothing more.
    await relay.close();
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_more", arguments: {} } })}\n`);
    await until(() => shim.exitCode !== null || out.length === 3, "the shim ends or answers an error");
    if (out.length === 3) assert.ok("error" in (JSON.parse(out[2]!) as object));
    assert.equal(seen.length, 3);
    shim.kill();
    site.close();
  });

  it("a site the connector cannot reach is an MCP error for the request, not a hang", async () => {
    const ctl = tempDir("hy-ctl-");
    dirs.push(ctl);
    const relay = await openRelay({ dir: ctl, url: "http://127.0.0.1:9/api/mcp/run", token: TOKEN });
    const config = JSON.parse(readFileSync(writeShimConfig(ctl, relay.address), "utf8")) as { mcpServers: { haiyo: { command: string; args: string[] } } };
    const shim = spawn(config.mcpServers.haiyo.command, config.mcpServers.haiyo.args, { env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" } });
    let text = "";
    shim.stdout.on("data", (c: Buffer) => (text += c.toString("utf8")));
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" })}\n`);
    await until(() => text.includes("\n"), "an answer");
    const a = JSON.parse(text) as { id: number; error?: { code: number } };
    assert.equal(a.id, 7);
    assert.ok(a.error);
    shim.kill();
    await relay.close();
  });
});
