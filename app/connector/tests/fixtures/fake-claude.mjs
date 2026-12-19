// TEST ONLY — a FAKE `claude` (never the real binary). A test copies this file into a folder of its own beside a `scenario.json`
// and launches it as the product's binary. It records what it was launched with — argv, env, cwd, stdin, the files the flags
// name — into `record-<n>.json` beside itself, and plays the scenario's stream-json events on stdout.
//
// scenario.json:
//   init: the `system/init` event's fields ({tools, mcp_servers, memory_paths?}); null: no init event at all
//   text: the `result` event's text;  texts: each launch's text in turn (auth questions not counted; the last repeats);  isError: the result is an error
//   child: start a grandchild process (to show a tree kill) and record its pid
//   hang: never answer (wait to be killed)
//   toolUse: a tool name the model "calls" before answering
//   initAfterStdin: the init event only once stdin is closed (a build that reads its whole prompt first); otherwise it comes first
//   cost: the `result` event's total_cost_usd
//   refused: the launch ends as a refused key or a missing login does (E1k): a synthetic assistant event whose `error` is `errorKind`
//     (default authentication_failed), then a result with is_error, total_cost_usd 0 — no model turn; retry: a `system/api_retry` first
//   capped: a cap ended the launch — the result's subtype (error_max_turns / error_max_budget_usd), is_error, the cost, no text
//   bare: what replaces the fields above when the launch carries --bare (the key launch), e.g. {init: {..., apiKeySource: "ANTHROPIC_API_KEY"}}
//   loggedIn: what `claude auth status --json` answers (default true), with an account's details beside it as the real one does
//   probeSystem: (written by tests/helpers.ts) the connector's probe's system text: a launch given it is recorded `probe: true`
//   changeOnProbe: a probe rewrites this very file before it shows its init (a product that updates itself while it is tried)
// As the CLI does, print mode's stream-json output without --verbose is refused (exit 1, nothing on stdout).
import { spawn } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const here = import.meta.dirname;
const all = JSON.parse(readFileSync(join(here, "scenario.json"), "utf8"));
const n = readdirSync(here).filter((f) => /^record-\d+\.json$/.test(f)).length + 1;
const argv = process.argv.slice(2);
const scenario = argv.includes("--bare") && all.bare ? { ...all, ...all.bare } : all;
if (argv[0] === "auth") {
  writeFileSync(join(here, `record-${n}.json`), JSON.stringify({ argv, env: { ...process.env }, cwd: process.cwd(), pid: process.pid, mcpConfig: null, systemPrompt: null, stdinBeforeInit: false, stdin: null, childPid: null }));
  process.stdout.write(JSON.stringify({ loggedIn: all.loggedIn ?? true, authMethod: "claude.ai", email: "someone@example.test", orgName: "Someone's Org" }));
  process.exit(0);
}
if (argv.includes("-p") && argv[argv.indexOf("--output-format") + 1] === "stream-json" && !argv.includes("--verbose")) {
  process.stderr.write("Error: When using --print, --output-format=stream-json requires --verbose\n");
  process.exit(1);
}
const at = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
/** How many launches came before this one (auth questions and probes not counted): which of `texts` it answers. */
const before = readdirSync(here)
  .filter((f) => /^record-\d+\.json$/.test(f))
  .map((f) => JSON.parse(readFileSync(join(here, f), "utf8")))
  .filter((r) => r.argv[0] !== "auth" && r.probe !== true).length;
const text = Array.isArray(scenario.texts) ? scenario.texts[Math.min(before, scenario.texts.length - 1)] : (scenario.text ?? "");
const read = (p) => {
  try {
    return p === undefined ? null : readFileSync(p, "utf8");
  } catch {
    return null;
  }
};
const rec = {
  argv,
  // The script's path as the launch named it (a link, or the file it leads to).
  given: process.argv[1],
  env: { ...process.env },
  cwd: process.cwd(),
  pid: process.pid,
  mcpConfig: read(at("--mcp-config")),
  systemPrompt: read(at("--system-prompt-file")),
  stdinBeforeInit: false,
  stdin: null,
  childPid: null,
};
// A probe (the connector's own neutral system text, handed in with the scenario as `probeSystem`): recorded as such, counted apart.
rec.probe = typeof all.probeSystem === "string" && rec.systemPrompt === all.probeSystem;
if (rec.probe && scenario.changeOnProbe) appendFileSync(import.meta.filename, "\n// updated while it was tried\n");
// Written whole, then moved into place: a test reading records never sees half a file.
const save = () => {
  writeFileSync(join(here, `record-${n}.tmp`), JSON.stringify(rec, null, 1));
  renameSync(join(here, `record-${n}.tmp`), join(here, `record-${n}.json`));
};
save();
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

const chunks = [];
let ended = false;
const end = new Promise((resolve) => {
  process.stdin.on("data", (c) => chunks.push(c));
  process.stdin.on("end", () => {
    ended = true;
    resolve();
  });
});
// Anything written to stdin before the init event is out would be a message sent before the check.
await new Promise((r) => setTimeout(r, 150));
rec.stdinBeforeInit = chunks.length > 0 || ended;
save();

if (scenario.child) {
  // On Windows the fake owns its child through an open pipe. It cannot leave an orphan if taskkill is denied.
  const child = process.platform === "win32"
    ? spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] })
    : spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  rec.childPid = child.pid;
  save();
}
const init = () => {
  if (scenario.init !== null) emit({ type: "system", subtype: "init", session_id: "00000000-0000-4000-8000-000000000000", ...scenario.init });
};
// The connector stops a probe as soon as it sees init. Record the probe's input before publishing that event.
const initLast = rec.probe || scenario.initAfterStdin;
if (!initLast) init();
await end;
rec.stdin = Buffer.concat(chunks).toString("utf8");
save();
if (initLast) init();
if (scenario.hang) {
  setInterval(() => {}, 1000);
} else {
  const cost = typeof scenario.cost === "number" ? { total_cost_usd: scenario.cost } : {};
  if (scenario.retry) emit({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 1, error_status: null, error: "unknown" });
  if (scenario.capped) {
    emit({ type: "result", subtype: scenario.capped, is_error: true, ...cost });
    process.exit(1);
  }
  if (scenario.refused) {
    // As captured on a real machine (E1k): a synthetic assistant event carrying the error's kind, then an error result, nothing spent.
    const kind = scenario.errorKind ?? "authentication_failed";
    emit({ type: "assistant", error: kind, message: { model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: "text", text: "Invalid API key · Fix external API key" }] } });
    emit({ type: "result", subtype: "success", is_error: true, total_cost_usd: 0, terminal_reason: "api_error", api_error_status: kind === "authentication_failed" ? 401 : null, result: "Invalid API key · Fix external API key" });
    process.exit(1);
  }
  if (scenario.toolUse) emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: scenario.toolUse, input: {} }] } });
  emit({ type: "assistant", message: { content: [{ type: "text", text }] } });
  emit({ type: "result", subtype: scenario.isError ? "error_during_execution" : "success", is_error: Boolean(scenario.isError), result: text, ...cost });
}
