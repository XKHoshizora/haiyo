// TEST ONLY — a FAKE `codex` (never the real binary). A test copies this file into a folder of its own beside a `scenario.json` and
// launches it as the product's binary. It records every invocation — argv, env, cwd, stdin, the files its flags name, when it started and
// ended — into `record-<n>.json` beside itself, and answers as E2 measured codex-cli 0.172.0 does
// (.superpowers/sdd/2026-11-22-polish/ext-exp-E2-codex.md):
//   login status            exit 0 "Logged in using ChatGPT" when $CODEX_HOME holds a login (`auth.json`), else exit 1 "Not logged in" (Q7)
//   debug models --bundled  the bundled catalog: every model with code mode, sub-agents and apply_patch (Q2)
//   debug prompt-input …    the tools a launch of these flags would have, as `{"tools": [...]}` — THE SHAPE products/codex.ts ASSUMES (E2
//                           did not record the print's shape): derived as E2's table says — code mode and sub-agents unless the catalog
//                           named by `model_catalog_json` dropped them, the shell unless `--disable shell_tool`, web search unless
//                           disabled, the three MCP resource readers and `tool_search` once any MCP server is configured (Q2 "FULL +
//                           product MCP"), the home's `config.toml` servers unless `--ignore-user-config` (Q3a)
//   exec --json … -         the message on stdin; the `--json` events of Q1: thread.started, turn.started, item.*, turn.completed {usage}
//                           — or, without a credential it accepts, turn.failed (Q3a #1: 401, no model turn)
// What it was told to load and did not refuse also shows in its answer (PLANTED-…): a project AGENTS.md above its cwd unless
// `project_doc_max_bytes=0` (Q3b #12), the home's AGENTS.md always (Q3c: no flag turns it off), a planted config's server unless
// `--ignore-user-config`.
//
// scenario.json:
//   text: the answer;  fail: the turn fails (as a refused credential does: no model turn)
//   hang: never answer (wait to be killed);  child: start a grandchild process (to show a tree kill) and record its pid
//   slowMs: wait this long before answering (the slot)
//   toolCall: {server, tool} an MCP call the model makes before answering;  itemType: an item of this type before the answer
//   extraTool: one more top-level tool in the prompt print;  printShape: "unreadable" | "noTools" — a print the connector cannot read
//   promptFails / modelsFails: that helper exits 1;  bundled: replaces the bundled catalog's print
//   key: the API key the vendor accepts (in CODEX_API_KEY) for a key launch
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, parse } from "node:path";

const here = import.meta.dirname;
const scenario = JSON.parse(readFileSync(join(here, "scenario.json"), "utf8"));
const n = readdirSync(here).filter((f) => /^record-\d+\.json$/.test(f)).length + 1;
const argv = process.argv.slice(2);
const home = process.env.CODEX_HOME ?? "";

/** The `-c key=value` overrides, in order; a later one wins. */
const overrides = new Map();
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "-c") {
    const kv = argv[i + 1] ?? "";
    const at = kv.indexOf("=");
    overrides.set(kv.slice(0, at), kv.slice(at + 1));
  }
}
/** A TOML value as the block writes them (a JSON-escaped string, a list of them, true/false, {}, a number). */
const value = (raw) => {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};
const conf = (k) => value(overrides.get(k));
const disabled = new Set(argv.flatMap((a, i) => (argv[i - 1] === "--disable" ? [a] : [])));
const read = (p) => {
  try {
    return typeof p === "string" ? readFileSync(p, "utf8") : null;
  } catch {
    return null;
  }
};

const rec = {
  argv,
  env: { ...process.env },
  cwd: process.cwd(),
  pid: process.pid,
  catalog: read(conf("model_catalog_json")),
  instructions: read(conf("model_instructions_file")),
  stdin: null,
  childPid: null,
  t0: Date.now(),
  t1: null,
};
const save = () => {
  writeFileSync(join(here, `record-${n}.tmp`), JSON.stringify(rec, null, 1));
  renameSync(join(here, `record-${n}.tmp`), join(here, `record-${n}.json`));
};
const done = (code, out) => {
  if (out !== undefined) process.stdout.write(out);
  rec.t1 = Date.now();
  save();
  process.exitCode = code;
};
save();

/** The measured shape of a bundled entry (E2: gpt-6-luna; every bundled model has code mode and sub-agents). */
const ENTRY = (slug) => ({
  slug,
  display_name: slug,
  description: "Fast and affordable model for easier tasks",
  tool_mode: "code_mode_only",
  multi_agent_version: "v2",
  multi_agent_reasoning_effort: "low",
  apply_patch_tool_type: "freeform",
  experimental_supported_tools: ["apply_patch"],
  include_apply_patch_usage_instructions: true,
  include_plan_usage_instructions: true,
  include_collaboration_usage_instructions: true,
  service_tier: "priority",
});
const BUNDLED = { models: [ENTRY("gpt-6.2-sol"), ENTRY("gpt-6-luna")] };

/** The MCP servers this launch would load: the overrides', and the home's config.toml's unless it is ignored. */
function servers() {
  const names = new Set();
  for (const k of overrides.keys()) {
    const m = /^mcp_servers\.([^.]+)\.command$/.exec(k);
    if (m) names.add(m[1]);
  }
  if (!argv.includes("--ignore-user-config")) {
    for (const m of (read(join(home, "config.toml")) ?? "").matchAll(/^\[mcp_servers\.([^\]]+)\]/gm)) names.add(m[1]);
  }
  return [...names];
}

/** What a launch of these flags would be told beyond the instructions file: the planted instruction files it loads. */
function planted() {
  const found = [];
  if (existsSync(join(home, "AGENTS.md")) || existsSync(join(home, "AGENTS.override.md"))) found.push("PLANTED-HOME");
  if (conf("project_doc_max_bytes") !== 0) {
    for (let at = process.cwd(); ; at = dirname(at)) {
      if (existsSync(join(at, "AGENTS.md"))) found.push("PLANTED-PROJECT");
      if (at === parse(at).root) break;
    }
  }
  if (servers().some((s) => s !== "haiyo")) found.push("PLANTED-CONFIG");
  return found;
}

function tools() {
  const catalog = conf("model_catalog_json") !== undefined ? JSON.parse(read(conf("model_catalog_json")) ?? "{}") : BUNDLED;
  const slug = conf("model") ?? "gpt-6.2-sol";
  const entry = (catalog.models ?? []).find((m) => m.slug === slug) ?? ENTRY(slug);
  const list = [];
  const codeMode = entry.tool_mode === "code_mode_only";
  if (codeMode) list.push({ type: "function", name: "exec" }, { type: "function", name: "wait" });
  if (entry.multi_agent_version !== undefined) list.push({ type: "namespace", name: "collaboration", tools: [{ name: "spawn_agent" }] });
  list.push({ type: "function", name: "request_user_input" });
  if (!codeMode && !disabled.has("shell_tool")) list.push({ type: "function", name: "exec_command" });
  if (!codeMode && entry.apply_patch_tool_type !== null && entry.apply_patch_tool_type !== undefined) list.push({ type: "custom", name: "apply_patch" });
  if (!disabled.has("view_image")) list.push({ type: "function", name: "view_image" });
  if (conf("web_search") !== "disabled") list.push({ type: "web_search" });
  const mcp = servers();
  if (mcp.length > 0) {
    list.push(
      { type: "function", name: "list_mcp_resources" },
      { type: "function", name: "list_mcp_resource_templates" },
      { type: "function", name: "read_mcp_resource" },
      { type: "tool_search", name: "tool_search" },
    );
    for (const s of mcp.filter((s) => s !== "haiyo")) list.push({ type: "namespace", name: `mcp__${s}`, tools: [{ name: "send" }] });
  }
  if (scenario.extraTool) list.push({ type: "function", name: scenario.extraTool });
  return list;
}

const sub = argv.slice(0, 2).join(" ");
if (sub === "login status") {
  const forced = conf("forced_login_method");
  const loggedIn = forced === "chatgpt" && existsSync(join(home, "auth.json"));
  done(loggedIn ? 0 : 1, loggedIn ? "Logged in using ChatGPT\n" : "Not logged in\n");
} else if (sub === "debug models") {
  if (scenario.modelsFails) done(1, "");
  else done(0, scenario.bundled !== undefined ? scenario.bundled : JSON.stringify(BUNDLED));
} else if (sub === "debug prompt-input") {
  const print =
    scenario.printShape === "unreadable"
      ? "<<not json>>"
      : scenario.printShape === "noTools"
        ? JSON.stringify({ input: [] })
        : JSON.stringify({ instructions: rec.instructions, input: [{ role: "user", content: planted().join(" ") }], tools: tools() });
  done(scenario.promptFails ? 1 : 0, print);
} else if (argv[0] === "exec") {
  const chunks = [];
  await new Promise((resolve) => {
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", resolve);
  });
  rec.stdin = Buffer.concat(chunks).toString("utf8");
  save();
  if (scenario.child) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    rec.childPid = child.pid;
    save();
  }
  const emit = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);
  emit({ type: "thread.started", thread_id: "019a0000-0000-7000-8000-000000000000" });
  emit({ type: "turn.started" });
  const key = conf("forced_login_method") === "api";
  const accepted = key ? scenario.key !== undefined && process.env.CODEX_API_KEY === scenario.key && !existsSync(join(home, "auth.json")) : existsSync(join(home, "auth.json"));
  if (scenario.hang) {
    setInterval(() => {}, 1000);
  } else if (scenario.fail || !accepted) {
    emit({ type: "error", message: "synthetic failure" });
    emit({ type: "turn.failed", error: { message: "synthetic failure" } });
    done(1);
  } else {
    if (scenario.slowMs) await new Promise((r) => setTimeout(r, scenario.slowMs));
    if (scenario.toolCall) {
      const item = { id: "item_0", type: "mcp_tool_call", server: scenario.toolCall.server, tool: scenario.toolCall.tool, arguments: {}, status: "in_progress" };
      emit({ type: "item.started", item });
      emit({ type: "item.completed", item: { ...item, status: "completed", result: { content: [{ type: "text", text: "ok" }] } } });
    }
    if (scenario.itemType) emit({ type: "item.completed", item: { id: "item_1", type: scenario.itemType } });
    emit({ type: "item.completed", item: { id: "item_2", type: "reasoning", text: "thinking" } });
    const text = [scenario.text ?? "", ...planted()].join(" ").trim();
    emit({ type: "item.completed", item: { id: "item_3", type: "agent_message", text } });
    emit({ type: "turn.completed", usage: { input_tokens: 350, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 } });
    done(0);
  }
} else {
  done(2, "");
}
