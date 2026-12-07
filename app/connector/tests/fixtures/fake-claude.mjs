// TEST ONLY — a FAKE `claude` (never the real binary). A test copies this file into a folder of its own beside a `scenario.json`
// and launches it as the product's binary. It records what it was launched with — argv, env, cwd, stdin, the files the flags
// name — into `record-<n>.json` beside itself, and plays the scenario's stream-json events on stdout.
//
// scenario.json:
//   init: the `system/init` event's fields ({tools, mcp_servers, memory_paths?}); null: no init event at all
//   text: the `result` event's text;  isError: the result is an error
//   child: start a grandchild process (to show a tree kill) and record its pid
//   hang: never answer (wait to be killed)
//   toolUse: a tool name the model "calls" before answering
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const here = import.meta.dirname;
const scenario = JSON.parse(readFileSync(join(here, "scenario.json"), "utf8"));
const n = readdirSync(here).filter((f) => f.startsWith("record-")).length + 1;
const argv = process.argv.slice(2);
const at = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
const read = (p) => {
  try {
    return p === undefined ? null : readFileSync(p, "utf8");
  } catch {
    return null;
  }
};
const rec = {
  argv,
  env: { ...process.env },
  cwd: process.cwd(),
  pid: process.pid,
  mcpConfig: read(at("--mcp-config")),
  systemPrompt: read(at("--system-prompt-file")),
  stdinBeforeInit: false,
  stdin: null,
  childPid: null,
};
const save = () => writeFileSync(join(here, `record-${n}.json`), JSON.stringify(rec, null, 1));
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
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  rec.childPid = child.pid;
  save();
}
if (scenario.init !== null) emit({ type: "system", subtype: "init", session_id: "00000000-0000-4000-8000-000000000000", ...scenario.init });

await end;
rec.stdin = Buffer.concat(chunks).toString("utf8");
save();
if (scenario.hang) {
  setInterval(() => {}, 1000);
} else {
  if (scenario.toolUse) emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: scenario.toolUse, input: {} }] } });
  emit({ type: "assistant", message: { content: [{ type: "text", text: scenario.text ?? "" }] } });
  emit({ type: "result", subtype: scenario.isError ? "error_during_execution" : "success", is_error: Boolean(scenario.isError), result: scenario.text ?? "" });
}
