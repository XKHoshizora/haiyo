// TEST ONLY — the controller's real-machine check of Codex THROUGH THE CONNECTOR'S OWN CODE PATH (src/products/codex.ts: the read-back, the
// product catalog, the tool self-check, the launch, the kill), as E1b ran Claude Code's. It starts the owner's REAL `codex`: never run by
// the test suite (tests/*.test.ts) nor by a worker — only by the controller, with the owner's yes. Every process goes through
// testing/codex-tee.mjs, which keeps its arguments, stdout, stderr and status in a fresh folder under the OS temp folder (printed; delete
// it after). The site is a local stand-in of `/api/mcp/run` offering `read_more` and `read_attachment`; nothing reaches any Haiyo.
//
//   node app/connector/testing/codex-live.ts home
//       where the product's own Codex home is, and the line that logs it in (once, in a browser — the owner does it)
//   node app/connector/testing/codex-live.ts check [--model <m>] [--effort <e>]
//       a whole run whose launch is NOT forwarded: the read-back, the bundled catalog, the self-check's print — no model call
//   node app/connector/testing/codex-live.ts ask --say <text> [--model <m>] [--effort <e>] [--key] [--show] [--cancel-after <ms>]
//       one real launch (one model call): the run's end, the launch's event kinds, the stand-in's calls; `--show` prints the answer;
//       `--key` asks for an OpenAI API key without echo and runs a `key` launch; `--cancel-after` kills the run that many ms after it starts
// Options for a dry run against the fake (tests/fixtures/fake-codex.mjs): `--root <dir>` (default runroot.ts `defaultRoot()`),
// `--codex-script <script>` (run `node <script>` as the codex; default `findCodex()`).
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deferredNamespaces, findCodex, printHolds, promptTools } from "../src/cli/codex.ts";
import { connectorLine } from "../src/main.ts";
import { CodexProduct, codexHome } from "../src/products/codex.ts";
import type { RunInput } from "../src/products/product.ts";
import { defaultRoot } from "../src/runroot.ts";
import { readHidden } from "../src/secret.ts";

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const say = (l: string): void => void process.stdout.write(`${l}\n`);
const cmd = args[0];
const root = opt("--root") ?? defaultRoot();
const SITE_TOOLS = ["read_more", "read_attachment"];

if (cmd === "home") {
  const home = codexHome(root);
  say(`the product's Codex home: ${home}`);
  say(`log it in once: ${connectorLine(["--login", "codex"])}`);
  say(`(it must be a folder of its own — no link — holding no AGENTS.md / AGENTS.override.md / config.toml / hooks.json / rules entry; it exists: ${existsSync(home)})`);
  process.exit(0);
}
if (cmd !== "check" && cmd !== "ask") {
  say("usage: codex-live.ts home | check [--model m] [--effort e] | ask --say <text> [--model m] [--effort e] [--key] [--show] [--cancel-after ms]");
  process.exit(2);
}
const script = opt("--codex-script");
const real = script !== undefined ? { command: process.execPath, args: [script] } : (() => {
  const found = findCodex();
  return found === null ? null : { command: found.command, args: found.args };
})();
if (real === null) {
  say("codex not found");
  process.exit(1);
}
const text = opt("--say") ?? "ping";
if (cmd === "ask" && opt("--say") === undefined) {
  say("ask needs --say <text>");
  process.exit(2);
}

let apiKey: string | null = null;
if (args.includes("--key")) {
  const h = await readHidden("OpenAI API key (not shown): ", process.stdin, (s) => void process.stdout.write(s));
  if (h.kind !== "typed" || h.value === "") {
    say("no key typed: stopped");
    process.exit(1);
  }
  apiKey = h.value;
}

const tee = mkdtempSync(join(tmpdir(), "hy-codex-live-"));
writeFileSync(join(tee, "tee.json"), JSON.stringify({ ...real, dry: cmd === "check" }));

// The stand-in of the site's run endpoint: JSON-RPC over POST with the run's bearer token; what it was asked is kept as method names only.
const TOKEN = `standin-${randomUUID()}`;
const asked: string[] = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c: Buffer) => (body += c.toString("utf8")));
  req.on("end", () => {
    if (req.url !== "/api/mcp/run" || req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.statusCode = 401;
      return void res.end();
    }
    let m: { id?: unknown; method?: string; params?: { name?: string; protocolVersion?: string } };
    try {
      m = JSON.parse(body) as typeof m;
    } catch {
      res.statusCode = 400;
      return void res.end();
    }
    asked.push(m.method === "tools/call" ? `tools/call ${m.params?.name ?? "?"}` : String(m.method));
    if (m.id === undefined) {
      res.statusCode = 202;
      return void res.end();
    }
    res.setHeader("content-type", "application/json");
    const reply = (result: unknown): void => void res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    if (m.method === "initialize") return reply({ protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "haiyo-standin", version: "0" } });
    if (m.method === "tools/list")
      return reply({
        tools: [
          { name: "read_more", description: "Read earlier messages of this conversation.", inputSchema: { type: "object", properties: { before: { type: "integer" } } } },
          { name: "read_attachment", description: "Read an attachment of this conversation by its ref.", inputSchema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] } },
        ],
      });
    if (m.method === "tools/call") return reply({ content: [{ type: "text", text: "（这里没有更早的消息。）" }] });
    if (m.method === "ping") return reply({});
    res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not found" } }));
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const product = new CodexProduct({
  binary: { command: process.execPath, args: [join(import.meta.dirname, "codex-tee.mjs"), tee] },
  root,
  site: origin,
  model: opt("--model") ?? null,
  effort: opt("--effort") ?? null,
  apiKey,
});
const run: RunInput = {
  offerId: randomUUID(),
  runId: randomUUID(),
  attempt: 1,
  envelope: {
    header: { mark: null, place: "own" },
    system: "你是「测试员」，一个在 Haiyo 上聊天的 Agent。用一两句话回答。需要更早的消息时可以用 read_more。",
    history: [{ role: "user", parts: [{ type: "text", text }] }],
    new: null,
    asked: [{ place: 1, parts: [{ type: "text", text }] }],
    refs: [],
  },
  mcp: { url: `${origin}/api/mcp/run`, token: TOKEN, tools: SITE_TOOLS },
  billing: apiKey !== null ? "key" : "subscription",
  budgetUsd: null,
};
const started = Date.now();
const h = product.start(run);
const cancelAfter = opt("--cancel-after");
if (cancelAfter !== undefined) setTimeout(() => h.kill("cancel"), Number(cancelAfter));
const end = await h.done;
server.close();

say(`run end (${Date.now() - started} ms): ${end.ok ? `ok — seen ${end.seen}, truncated ${end.truncated}, answer ${Array.from(end.text).length} chars` : `${end.code}${end.costUsd !== undefined ? ` (costUsd ${end.costUsd})` : ""}`}`);
if (cmd === "check") say("(check: the launch is not forwarded, so the run ends product_error after a passing self-check; self_check_failed means it did not pass)");
if (end.ok && args.includes("--show")) say(`answer: ${end.text}`);
say(`processes (kept in ${tee} — delete it after):`);
const files = readdirSync(tee);
for (let n = 1; files.includes(`${n}.argv.json`); n++) {
  const argv = JSON.parse(readFileSync(join(tee, `${n}.argv.json`), "utf8")) as string[];
  const kind = argv[0] === "exec" ? "exec" : argv.slice(0, 2).join(" ");
  const status = files.includes(`${n}.status`) ? readFileSync(join(tee, `${n}.status`), "utf8") : "(killed)";
  const out = files.includes(`${n}.out.txt`) ? readFileSync(join(tee, `${n}.out.txt`), "utf8") : "";
  let detail = "";
  if (kind === "debug models") {
    try {
      const v = JSON.parse(out) as unknown;
      const models = Array.isArray(v) ? v : (v as { models?: unknown[] }).models;
      detail = `${Array.isArray(models) ? models.length : "?"} models in the print`;
    } catch {
      detail = "print is not JSON";
    }
  } else if (kind === "debug prompt-input") {
    const tools = promptTools(out);
    const deferred = deferredNamespaces(out);
    detail =
      tools === null
        ? `print NOT READ by promptTools — its shape is in ${n}.out.txt`
        : `tools: ${tools.map((t) => (t.type === "tool_search" ? "(tool_search)" : t.namespace === null ? t.name : `${t.namespace}.${t.name}`)).join(", ")}; deferred: ${deferred === null ? "NOT READ" : deferred.join(", ") || "(none)"} — hold: ${printHolds(out, SITE_TOOLS)}`;
  } else if (kind === "exec") {
    const kinds = out
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => {
        try {
          const e = JSON.parse(l) as { type?: string; item?: { type?: string; server?: string; tool?: string } };
          return e.item?.type !== undefined ? `${e.type}:${e.item.type}${e.item.type === "mcp_tool_call" ? `(${e.item.server}/${e.item.tool})` : ""}` : String(e.type);
        } catch {
          return "(not JSON)";
        }
      });
    detail = `events: ${kinds.join(", ") || "none"}`;
  }
  say(`  ${n}. ${kind} → ${status}${detail !== "" ? `; ${detail}` : ""}`);
}
say(`the stand-in was asked: ${asked.join(", ") || "nothing"}`);
say(`the run root now holds: ${existsSync(root) ? readdirSync(root).join(", ") || "(nothing)" : "(gone)"}`);
process.exit(0);
