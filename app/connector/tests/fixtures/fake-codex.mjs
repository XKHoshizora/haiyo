// TEST ONLY — a FAKE `codex` (never the real binary). A test copies this file into a folder of its own beside a `scenario.json` and
// launches it as the product's binary. It records every invocation — argv, env, cwd, stdin, the files its flags name, when it started and
// ended — into `record-<n>.json` beside itself, and answers as E2 measured codex-cli 0.172.0 does
// (.superpowers/sdd/2026-11-22-polish/ext-exp-E2-codex.md) and the controller's real-machine check saw codex-cli 0.174.0 do (C2, 2026-12-10):
//   login                   the owner's sign-in (C1), as if done in the browser: writes a synthetic `auth.json` into $CODEX_HOME, exit 0 —
//                           or, `loginFails`, nothing written, exit 1
//   login status            exit 0 "Logged in using ChatGPT" when $CODEX_HOME holds a login (`auth.json`), else exit 1 "Not logged in" (Q7)
//   debug models --bundled  the bundled catalog: every model with code mode, sub-agents and apply_patch (Q2)
//   debug prompt-input …    exit 2 "error: unexpected argument '--ignore-user-config' found" (on stderr) given either exec-only flag (C2).
//                           Else the model's input a launch of these flags would have, IN THE REAL PRINT'S SHAPE (C2) — a JSON list:
//                             {"type":"additional_tools","role":"developer","tools":[{"type":"namespace","name":"functions",
//                               "tools":[<the functions>]}, <the other tools>]}
//                             {"type":"message","role":"developer","content":[{"type":"input_text","text":<the instructions file>}]}
//                             {"type":"message","role":"developer",…"<tools>\nDeferred tool namespaces:\n- mcp__<server>\n…</tools>"}
//                             {"type":"message","role":"user",…<the prompt>}
//                           its tools derived as E2's table says — code mode and sub-agents unless the catalog named by
//                           `model_catalog_json` dropped them, the shell unless `--disable shell_tool`, web search unless disabled, the
//                           three MCP resource readers and `tool_search` once any MCP server is configured (Q2 "FULL + product MCP");
//                           one deferred namespace per MCP server — the home's `config.toml` servers too (the print READS it: C2) unless
//                           `-c mcp_servers={}` empties them (C2: a planted server was not printed); no servers, no such message
//   exec --json … -         the message on stdin; the `--json` events of Q1: thread.started, turn.started, item.*, turn.completed {usage}
//                           — or, without a credential it accepts, turn.failed (Q3a #1: 401, no model turn)
// What it was told to load and did not refuse also shows in its answer (PLANTED-…): a project AGENTS.md above its cwd unless
// `project_doc_max_bytes=0` (Q3b #12), the home's AGENTS.md always (Q3c: no flag turns it off), a planted config's server unless
// `--ignore-user-config` or `-c mcp_servers={}`.
//
// scenario.json:
//   text: the answer;  texts: each launch's answer in turn (the last repeats);  silent: the turn completes with no agent message at all
//   fail: the turn fails (as a refused credential does: no model turn)
//   hang: never answer (wait to be killed);  child: start a grandchild process (to show a tree kill) and record its pid
//   slowMs: wait this long before answering (the slot)
//   toolCall: {server, tool} an MCP call the model makes before answering;  itemType: an item of this type before the answer
//   extraTool: one more function in the prompt print;  printShape: "unreadable" | "noTools" — a print the connector cannot read
//   deferred: the print's deferred namespaces in place of the configured servers' ([]: no such message)
//   promptFails / modelsFails: that helper exits 1;  bundled: replaces the bundled catalog's print
//   key: the API key the vendor accepts (in CODEX_API_KEY) for a key launch;  loginFails: `login` signs nothing in
// Each record also says which earlier invocations' pids were still running when this one started (`live`).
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

/** Whether process `pid` is running. */
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
const t0 = Date.now();
/** The earlier invocations' pids still running as this one starts. */
const live = readdirSync(here)
  .filter((f) => /^record-\d+\.json$/.test(f))
  .map((f) => JSON.parse(readFileSync(join(here, f), "utf8")).pid)
  .filter(running);

const rec = {
  argv,
  env: { ...process.env },
  cwd: process.cwd(),
  pid: process.pid,
  catalog: read(conf("model_catalog_json")),
  instructions: read(conf("model_instructions_file")),
  stdin: null,
  childPid: null,
  live,
  t0,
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

/**
 * The MCP servers this launch would load: the overrides', and the home's config.toml's unless it is ignored (`--ignore-user-config`, exec
 * only) or the `-c mcp_servers=…` override replaced that table (as `{}`: emptied it — C2).
 */
function servers() {
  const names = new Set();
  if (!argv.includes("--ignore-user-config") && !overrides.has("mcp_servers")) {
    for (const m of (read(join(home, "config.toml")) ?? "").matchAll(/^\[mcp_servers\.([^\]]+)\]/gm)) names.add(m[1]);
  }
  for (const k of overrides.keys()) {
    const m = /^mcp_servers\.([^.]+)\.command$/.exec(k);
    if (m) names.add(m[1]);
  }
  return [...names].sort();
}

/** What a launch of these flags would be told beyond the instructions file: the planted instruction files it loads. */
function plantedFiles() {
  const found = [];
  if (existsSync(join(home, "AGENTS.md")) || existsSync(join(home, "AGENTS.override.md"))) found.push("PLANTED-HOME");
  if (conf("project_doc_max_bytes") !== 0) {
    for (let at = process.cwd(); ; at = dirname(at)) {
      if (existsSync(join(at, "AGENTS.md"))) found.push("PLANTED-PROJECT");
      if (at === parse(at).root) break;
    }
  }
  return found;
}
/** …and a planted config's server, if it was loaded. */
const planted = () => [...plantedFiles(), ...(servers().some((s) => s !== "haiyo") ? ["PLANTED-CONFIG"] : [])];

const fn = (name) => ({ type: "function", name, description: "", strict: false, parameters: { type: "object", properties: {} } });
/** The tools of the print's `additional_tools` item: Codex's functions grouped under the namespace `functions` (C2), the rest beside it. */
function tools() {
  const catalog = conf("model_catalog_json") !== undefined ? JSON.parse(read(conf("model_catalog_json")) ?? "{}") : BUNDLED;
  const slug = conf("model") ?? "gpt-6.2-sol";
  const entry = (catalog.models ?? []).find((m) => m.slug === slug) ?? ENTRY(slug);
  const functions = [];
  const rest = [];
  const codeMode = entry.tool_mode === "code_mode_only";
  if (codeMode) functions.push(fn("exec"), fn("wait"));
  if (entry.multi_agent_version !== undefined) rest.push({ type: "namespace", name: "collaboration", description: "", tools: [fn("spawn_agent")] });
  if (!codeMode && !disabled.has("shell_tool")) functions.push(fn("exec_command"));
  if (!codeMode && entry.apply_patch_tool_type !== null && entry.apply_patch_tool_type !== undefined) rest.push({ type: "custom", name: "apply_patch" });
  if (!disabled.has("view_image")) functions.push(fn("view_image"));
  if (conf("web_search") !== "disabled") rest.push({ type: "web_search" });
  if (servers().length > 0) {
    functions.push(fn("list_mcp_resources"), fn("list_mcp_resource_templates"), fn("read_mcp_resource"));
    rest.push({ type: "tool_search" });
  }
  functions.push(fn("request_user_input"));
  if (scenario.extraTool) functions.push(fn(scenario.extraTool));
  return [{ type: "namespace", name: "functions", description: "", tools: functions }, ...rest];
}

const message = (role, text) => ({ type: "message", role, content: [{ type: "input_text", text }] });
/** The print: the model's input list, as C2 saw it. */
function promptInput() {
  const deferred = scenario.deferred ?? servers().map((s) => `mcp__${s}`);
  const files = plantedFiles();
  return [
    { type: "additional_tools", id: "fake-additional-tools-0", role: "developer", tools: tools() },
    message("developer", rec.instructions ?? ""),
    ...(deferred.length > 0 ? [message("developer", `<tools>\nDeferred tool namespaces:\n${deferred.map((d) => `- ${d}\n`).join("")}</tools>`)] : []),
    ...(files.length > 0 ? [message("user", files.join(" "))] : []),
    message("user", argv.at(-1) ?? ""),
  ];
}

const sub = argv.slice(0, 2).join(" ");
if (argv.length === 1 && argv[0] === "login") {
  if (scenario.loginFails) done(1);
  else {
    writeFileSync(join(home, "auth.json"), '{"synthetic":true}');
    done(0);
  }
} else if (sub === "login status") {
  const forced = conf("forced_login_method");
  const loggedIn = forced === "chatgpt" && existsSync(join(home, "auth.json"));
  done(loggedIn ? 0 : 1, loggedIn ? "Logged in using ChatGPT\n" : "Not logged in\n");
} else if (sub === "debug models") {
  if (scenario.modelsFails) done(1, "");
  else done(0, scenario.bundled !== undefined ? scenario.bundled : JSON.stringify(BUNDLED));
} else if (sub === "debug prompt-input") {
  const execOnly = argv.find((a, i) => (a === "--ignore-user-config" || a === "--ignore-rules") && argv[i - 1] !== "-c");
  if (execOnly !== undefined) {
    process.stderr.write(`error: unexpected argument '${execOnly}' found\n`);
    done(2, "");
  } else {
    const print =
      scenario.printShape === "unreadable"
        ? "<<not json>>"
        : scenario.printShape === "noTools"
          ? JSON.stringify(promptInput().filter((it) => it.type !== "additional_tools"))
          : JSON.stringify(promptInput());
    done(scenario.promptFails ? 1 : 0, print);
  }
} else if (argv[0] === "exec") {
  const chunks = [];
  await new Promise((resolve) => {
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", resolve);
  });
  rec.stdin = Buffer.concat(chunks).toString("utf8");
  save();
  if (scenario.child) {
    // On Windows the fake owns its child through an open pipe. It cannot leave an orphan if taskkill is denied.
    const child = process.platform === "win32"
      ? spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] })
      : spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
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
    done(1);
    emit({ type: "turn.failed", error: { message: "synthetic failure" } });
  } else {
    if (scenario.slowMs) await new Promise((r) => setTimeout(r, scenario.slowMs));
    if (scenario.toolCall) {
      const item = { id: "item_0", type: "mcp_tool_call", server: scenario.toolCall.server, tool: scenario.toolCall.tool, arguments: {}, status: "in_progress" };
      emit({ type: "item.started", item });
      emit({ type: "item.completed", item: { ...item, status: "completed", result: { content: [{ type: "text", text: "ok" }] } } });
    }
    if (scenario.itemType) emit({ type: "item.completed", item: { id: "item_1", type: scenario.itemType } });
    emit({ type: "item.completed", item: { id: "item_2", type: "reasoning", text: "thinking" } });
    // Which launch this is (the earlier `exec`s): which of `texts` it answers. White space is answered as it is.
    const before = readdirSync(here)
      .filter((f) => /^record-\d+\.json$/.test(f))
      .map((f) => JSON.parse(readFileSync(join(here, f), "utf8")))
      .filter((r) => r.argv[0] === "exec" && r.pid !== process.pid).length;
    const said = Array.isArray(scenario.texts) ? scenario.texts[Math.min(before, scenario.texts.length - 1)] : (scenario.text ?? "");
    const loaded = planted();
    const text = loaded.length > 0 ? [said, ...loaded].join(" ").trim() : said;
    if (!scenario.silent) emit({ type: "item.completed", item: { id: "item_3", type: "agent_message", text } });
    // The connector can kill exec on the final event. Save t1 first so the next launch can check the order.
    done(0);
    emit({ type: "turn.completed", usage: { input_tokens: 350, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 } });
  }
} else {
  done(2, "");
}
