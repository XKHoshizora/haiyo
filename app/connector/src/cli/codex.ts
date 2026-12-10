import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { FIXED_ENV, launchEnv, SHIM_SERVER, type Binary, type Launch } from "./claude.ts";

/**
 * THE LAUNCH BLOCK of OpenAI's Codex CLI, built from what E2 MEASURED on codex-cli 0.172.0 (.superpowers/sdd/2026-11-22-polish/
 * ext-exp-E2-codex.md, "Recommended launch lines": the FULL variant, tested as written but for its CODEX_HOME) and corrected by the
 * controller's real-machine check on codex-cli 0.174.0 (2026-12-10, C2–C4, L1–L7, A1: passed), THE SAME ON EVERY RUN — there is no resume
 * (E2 Q5: a resume re-arms the shell unless every flag is repeated; `--ephemeral` leaves nothing to resume):
 *
 *   codex exec --json --ephemeral --skip-git-repo-check -s read-only <EXEC_ONLY> <CONFIG> -     the message on stdin (E2 #34)
 *
 * <EXEC_ONLY>, the launch's alone (`debug prompt-input` refuses both: exit 2, "unexpected argument" — C2):
 *   --ignore-user-config --ignore-rules                the home's config.toml (its MCP servers, profiles, providers) and rules/ (Q3a)
 * and <CONFIG>, the same in the tool self-check (`codex debug prompt-input <CONFIG> ping`, no model call — E2 residual risk 1), whose print
 * therefore READS the home's config.toml: what it adds shows there and fails the check (`printHolds`):
 *   -c sandbox_mode="read-only" -c approval_policy="never"
 *   -c forced_login_method="chatgpt" | "api"          who pays, enforced rather than inferred (Q7)
 *   -c model=… -c model_reasoning_effort=…            only when given: else the product's own defaults
 *   -c model_catalog_json=<file>                       THE DECISIVE PROTECTION (Q2): the bundled catalog with code mode, sub-agents and
 *                                                      apply_patch taken out of every model (`productCatalog`) — nothing else closes them
 *   -c model_instructions_file=<file>                  the envelope's system text, in place of Codex's base prompt (Q3b #13)
 *   -c include_{permissions,apps,collaboration_mode}_instructions=false -c include_environment_context=false
 *   -c project_doc_max_bytes=0                         no project AGENTS.md (Q3b #12, #13)
 *   -c skills.bundled.enabled=false -c skills.include_instructions=false      no skills listing, the owner's `~/.agents/skills` included (Q2.8)
 *   -c web_search="disabled" -c history.persistence="none"
 *   -c mcp_servers={} -c mcp_servers.haiyo.{command,args,enabled_tools,default_tools_approval_mode,required}=…   the shim only (Q8;
 *                                                      C2: it empties the home config's servers in the print too — none printed)
 *   -c sqlite_home=<the home's> -c log_dir=<the run's>
 *   --disable <each of FEATURES_OFF>
 *
 * Environment: the OS basics (cli/claude.ts's list; nothing of Claude's own), `CODEX_HOME` — the product's own home under the run root,
 * where its owner ran `codex login` once (E2 Q3: the only way to keep the login without the owner's user-level AGENTS.md), or for the key
 * launch an empty home of the run's own — and for the key launch alone the owner's key. The parent's OPENAI_API_KEY, CODEX_API_KEY,
 * CODEX_ACCESS_TOKEN, OPENAI_BASE_URL and CODEX_HOME never pass (Q7). Never `--trust` (Q8: it persists even with --ephemeral). One code
 * path: every Codex process a run starts is built here and nowhere else.
 */

/** Every feature E2's launch turned off (Q1 FLAGS: "every documented switch turned off"). */
export const FEATURES_OFF = [
  "shell_tool",
  "unified_exec",
  "view_image",
  "apps",
  "plugins",
  "remote_plugin",
  "multi_agent",
  "memories",
  "hooks",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "in_app_browser",
  "image_generation",
  "tool_suggest",
  "skill_search",
  "skill_mcp_dependency_install",
  "goals",
  "sleep_tool",
] as const;

/**
 * Codex's own tools beside a product MCP server, as E2 measured them with the product catalog (Q2, "FULL + product MCP"): the three resource
 * readers reach only that server; `request_user_input` works only in Plan mode; `tool_search` finds only the deferred tools of the servers
 * configured — none but the shim. The self-check requires exactly these, plus the site's own. (C2, 0.174.0: the same five — the four
 * functions grouped under the namespace `functions`, and `tool_search`.)
 */
export const CODEX_OWN_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", "request_user_input", "tool_search"] as const;

/** The home files no flag turns off (Q3c): the user-level instructions of the home holding the login. A home holding one is never used. */
export const HOME_INSTRUCTIONS = ["AGENTS.md", "AGENTS.override.md"] as const;

/** The variable the key launch hands the owner's key in (E2 Q7: the binary reads it; a key launch was never run — unproven, see the report). */
export const KEY_ENV = "CODEX_API_KEY";

/** A TOML value of a string: JSON's escapes are TOML basic-string escapes (a Windows path's backslashes, quotes, control characters). */
export const toml = (s: string): string => JSON.stringify(s);
const tomlList = (xs: readonly string[]): string => `[${xs.map(toml).join(",")}]`;

export interface CodexBlock {
  launch: Launch;
  /** `-c model=`: null — none, the product's own default. */
  model: string | null;
  /** `-c model_reasoning_effort=` (as E2 ran: "low"): null — none, the model's own default. */
  effort: string | null;
  catalog: string;
  instructions: string;
  /** The stdio shim as the MCP server's command (this node and its script, with the relay's address: no secret). */
  shim: { command: string; args: readonly string[] };
  /** The site's tools (the run's `mcp.tools`): the only ones the server's tools are narrowed to. */
  tools: readonly string[];
  sqliteHome: string;
  logDir: string;
}

/** <CONFIG>: everything a launch and its self-check share — what decides the tools, the instructions and who pays. */
export function configArgs(b: CodexBlock): string[] {
  const c = (kv: string): string[] => ["-c", kv];
  const server = `mcp_servers.${SHIM_SERVER}`;
  return [
    ...c('sandbox_mode="read-only"'),
    ...c('approval_policy="never"'),
    ...c(`forced_login_method=${toml(b.launch === "key" ? "api" : "chatgpt")}`),
    ...(b.model !== null ? c(`model=${toml(b.model)}`) : []),
    ...(b.effort !== null ? c(`model_reasoning_effort=${toml(b.effort)}`) : []),
    ...c(`model_catalog_json=${toml(b.catalog)}`),
    ...c(`model_instructions_file=${toml(b.instructions)}`),
    ...c("include_permissions_instructions=false"),
    ...c("include_apps_instructions=false"),
    ...c("include_environment_context=false"),
    ...c("include_collaboration_mode_instructions=false"),
    ...c("project_doc_max_bytes=0"),
    ...c("skills.bundled.enabled=false"),
    ...c("skills.include_instructions=false"),
    ...c('web_search="disabled"'),
    ...c('history.persistence="none"'),
    // (Q8, run #30) The servers emptied first, then the shim alone — E2's FULL launch plus the product server, as measured.
    ...c("mcp_servers={}"),
    ...c(`${server}.command=${toml(b.shim.command)}`),
    ...c(`${server}.args=${tomlList(b.shim.args)}`),
    ...c(`${server}.enabled_tools=${tomlList(b.tools)}`),
    ...c(`${server}.default_tools_approval_mode="approve"`),
    ...c(`${server}.required=true`),
    ...c(`sqlite_home=${toml(b.sqliteHome)}`),
    ...c(`log_dir=${toml(b.logDir)}`),
    ...FEATURES_OFF.flatMap((f) => ["--disable", f]),
  ];
}

/**
 * What only `exec` takes (real-machine check C2, 2026-12-10, codex-cli 0.174.0: `debug prompt-input` answers 2 "unexpected argument
 * '--ignore-user-config'"): the launch ignores the home's config.toml and rules; the self-check's print cannot be told to, so it READS
 * them — what the config adds shows in the print (a tool beyond the five, a server among the deferred namespaces) and the run ends
 * `self_check_failed`. What it cannot show: a tool the config takes away that the launch, ignoring it, would have — only ever a tool beyond
 * the five, which the same print of a home without that config shows.
 */
export const EXEC_ONLY: readonly string[] = ["--ignore-user-config", "--ignore-rules"];

/** The launch: `exec` with its JSON events, nothing persisted, outside any repository, read-only, the message on stdin (`-`). */
export const execArgs = (b: CodexBlock): string[] => ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", ...EXEC_ONLY, ...configArgs(b), "-"];

/** The self-check's prompt: never sent to a model (`prompt-input` prints what WOULD be sent). */
export const PROBE_PROMPT = "ping";
/** The tool self-check: the launch's own <CONFIG>, printed instead of sent (free: no model call — E2). */
export const promptInputArgs = (b: CodexBlock): string[] => ["debug", "prompt-input", ...configArgs(b), PROBE_PROMPT];

/** The catalog compiled into this binary (free, local — E2), the product catalog is made from. */
export const MODELS_ARGS = ["debug", "models", "--bundled"] as const;

/**
 * Whether the product's home holds a ChatGPT login, read WITHOUT a model call (Q7): exit 0 — logged in, of the kind the launch is forced to;
 * exit 1 — not logged in. Only the exit status is read (its words name the login: never kept, never printed).
 */
export const LOGIN_STATUS_ARGS = ["login", "status", "-c", 'forced_login_method="chatgpt"'] as const;

/**
 * The product catalog (E2 Q2, "How catalog.json was built"): every model of the bundled catalog with `tool_mode`, `multi_agent_version`
 * and `multi_agent_reasoning_effort` deleted, `apply_patch_tool_type: null`, `experimental_supported_tools: []` and every
 * `include_*_usage_instructions` false — the rest of each entry as the binary has it. E2 built it from one model's entry; every model is
 * transformed here because the launch uses the product's own default model, whichever that is (the self-check then reads the result).
 * Null: not a catalog this connector knows how to read (the launch is refused).
 */
export function productCatalog(bundled: string): string | null {
  let v: unknown;
  try {
    v = JSON.parse(bundled);
  } catch {
    return null;
  }
  const models = Array.isArray(v) ? v : typeof v === "object" && v !== null && Array.isArray((v as { models?: unknown }).models) ? (v as { models: unknown[] }).models : null;
  if (models === null || models.length === 0 || !models.every((m) => typeof m === "object" && m !== null && !Array.isArray(m))) return null;
  return JSON.stringify({
    models: (models as Array<Record<string, unknown>>).map((m) => {
      const e: Record<string, unknown> = { ...m };
      delete e.tool_mode;
      delete e.multi_agent_version;
      delete e.multi_agent_reasoning_effort;
      e.apply_patch_tool_type = null;
      e.experimental_supported_tools = [];
      for (const k of Object.keys(e)) if (/^include_.+_usage_instructions$/.test(k)) e[k] = false;
      return e;
    }),
  });
}

/** A tool as the self-check's print lists it: its name (or its type, for a tool with none), and the tools it groups, for a namespace. */
export interface PrintedTool {
  name: string;
  tools: string[] | null;
}

/**
 * The tools of a `debug prompt-input` print, IN THE SHAPE THE REAL BINARY PRINTS (real-machine check C2, 2026-12-10, codex-cli 0.174.0):
 * a JSON LIST, the model's input, whose one item carrying tools is of type `additional_tools` —
 *   {"type":"additional_tools","id":…,"role":"developer","tools":[
 *     {"type":"namespace","name":"functions","description":"","tools":[{"type":"function","name":"list_mcp_resources",…},
 *       …"list_mcp_resource_templates", …"read_mcp_resource", …"request_user_input"]},
 *     {"type":"tool_search"}]}
 * — then the messages: the instructions file's text, the deferred namespaces (`deferredNamespaces`), the prompt. A tool is named by `name`
 * (or by `type` when it has none: `tool_search`, a web search); the namespace `functions` holds Codex's own top-level functions, listed
 * here one by one so `toolsHold` judges each by name; any other namespace is listed with the tools it groups (named, grouping nothing
 * further). Null: any other print — the launch is refused.
 */
export function promptTools(print: string): PrintedTool[] | null {
  let v: unknown;
  try {
    v = JSON.parse(print);
  } catch {
    return null;
  }
  if (!Array.isArray(v)) return null;
  const withTools = v.filter((it) => typeof it === "object" && it !== null && (it as { tools?: unknown }).tools !== undefined);
  if (withTools.length !== 1 || (withTools[0] as { type?: unknown }).type !== "additional_tools") return null;
  const tools = (withTools[0] as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return null;
  const out: PrintedTool[] = [];
  for (const t of tools) {
    if (typeof t !== "object" || t === null || Array.isArray(t)) return null;
    const o = t as { name?: unknown; type?: unknown; tools?: unknown };
    const name = typeof o.name === "string" ? o.name : typeof o.type === "string" ? o.type : null;
    if (name === null) return null;
    let inner: string[] | null = null;
    if (o.tools !== undefined) {
      if (!Array.isArray(o.tools)) return null;
      inner = [];
      for (const x of o.tools) {
        if (typeof x !== "object" || x === null || (x as { tools?: unknown }).tools !== undefined) return null;
        const n = (x as { name?: unknown }).name;
        if (typeof n !== "string") return null;
        inner.push(n);
      }
    }
    if (o.type === "namespace" && name === "functions" && inner !== null) out.push(...inner.map((n) => ({ name: n, tools: null })));
    else out.push({ name, tools: inner });
  }
  return out;
}

/** How the message naming the deferred tool namespaces begins (C2: its whole text "<tools>\nDeferred tool namespaces:\n- mcp__haiyo\n</tools>"). */
export const DEFERRED_HEAD = "<tools>\nDeferred tool namespaces:";

/**
 * The deferred tool namespaces of a `debug prompt-input` print (real-machine check C2, 2026-12-10, codex-cli 0.174.0): the MCP servers whose
 * tools `tool_search` finds — not in the tool list (`promptTools`) but named, one `- <namespace>` line each, in a developer message of it:
 *   {"type":"message","role":"developer","content":[{"type":"input_text","text":"<tools>\nDeferred tool namespaces:\n- mcp__haiyo\n</tools>"}]}
 * [] — no text of the print begins so. Null — not read: not a list, a message whose content is not text, more than one text beginning so,
 * one in a message not the developer's, or a line of it not of that form — the launch is refused.
 */
export function deferredNamespaces(print: string): string[] | null {
  let v: unknown;
  try {
    v = JSON.parse(print);
  } catch {
    return null;
  }
  if (!Array.isArray(v)) return null;
  const found: Array<{ role: unknown; text: string }> = [];
  for (const it of v) {
    if (typeof it !== "object" || it === null || (it as { type?: unknown }).type !== "message") continue;
    const { role, content } = it as { role?: unknown; content?: unknown };
    const parts: unknown[] | null = typeof content === "string" ? [{ text: content }] : Array.isArray(content) ? content : null;
    if (parts === null) return null;
    for (const p of parts) {
      const text = typeof p === "object" && p !== null ? (p as { text?: unknown }).text : undefined;
      if (typeof text === "string" && text.startsWith(DEFERRED_HEAD)) found.push({ role, text });
    }
  }
  if (found.length === 0) return [];
  if (found.length > 1 || found[0]!.role !== "developer") return null;
  const lines = found[0]!.text.split("\n");
  if (lines.length < 4 || lines[1] !== "Deferred tool namespaces:" || lines.at(-1) !== "</tools>") return null;
  const names: string[] = [];
  for (const line of lines.slice(2, -1)) {
    const m = /^- (\S+)$/.exec(line);
    if (m === null) return null;
    names.push(m[1]!);
  }
  return names;
}

/**
 * THE TOOL ASSERTION (the Codex counterpart of Claude Code's `init` check): exactly Codex's own five of `CODEX_OWN_TOOLS`, each once, and
 * otherwise only the site's tools — listed as `mcp__haiyo__<tool>` or grouped under the namespace `mcp__haiyo` (bare or prefixed names).
 * Anything else — a shell, apply_patch, code mode, sub-agents, a web search, another server's namespace — fails it.
 */
export function toolsHold(printed: PrintedTool[] | null, siteTools: readonly string[]): boolean {
  if (printed === null) return false;
  const site = new Set(siteTools);
  const prefix = `mcp__${SHIM_SERVER}__`;
  const own = new Set<string>(CODEX_OWN_TOOLS);
  const seen = new Set<string>();
  for (const t of printed) {
    if (seen.has(t.name)) return false;
    seen.add(t.name);
    if (t.tools !== null) {
      if (t.name !== `mcp__${SHIM_SERVER}`) return false;
      if (!t.tools.every((n) => site.has(n.startsWith(prefix) ? n.slice(prefix.length) : n))) return false;
    } else if (!own.has(t.name) && !(t.name.startsWith(prefix) && site.has(t.name.slice(prefix.length)))) {
      return false;
    }
  }
  return CODEX_OWN_TOOLS.every((n) => seen.has(n));
}

/**
 * THE DEFERRED NAMESPACE ASSERTION: the print's deferred namespaces are exactly the shim's `mcp__haiyo` — or, for a run with no site tools
 * (its `mcp.tools` empty: the shim is still configured, its tools narrowed to none), none at all. Any other namespace — another MCP server,
 * the home config's included (the print reads it: `EXEC_ONLY`) — fails it; so does a print it cannot read.
 */
export function namespacesHold(namespaces: string[] | null, siteTools: readonly string[]): boolean {
  if (namespaces === null) return false;
  if (namespaces.length === 0) return siteTools.length === 0;
  return namespaces.length === 1 && namespaces[0] === `mcp__${SHIM_SERVER}`;
}

/** THE SELF-CHECK on a `debug prompt-input` print: its tools (`toolsHold`) and its deferred namespaces (`namespacesHold`) both hold. */
export const printHolds = (print: string, siteTools: readonly string[]): boolean =>
  toolsHold(promptTools(print), siteTools) && namespacesHold(deferredNamespaces(print), siteTools);

/**
 * The environment of every Codex process of a run: the OS basics (cli/claude.ts `launchEnv`, without Claude's own fixed variables), the home
 * it runs in, and — the key launch only — the owner's key. Nothing else of `parent` passes.
 */
export function codexEnv(parent: Readonly<Record<string, string | undefined>>, home: string, apiKey: string | null = null, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const env = launchEnv(parent, platform);
  for (const k of Object.keys(FIXED_ENV)) delete env[k];
  return { ...env, CODEX_HOME: home, ...(apiKey !== null ? { [KEY_ENV]: apiKey } : {}) };
}

/**
 * Finds Codex: `codex.exe` on PATH on Windows (the native binary; an npm `.cmd` shim would need a shell, which no launch uses), `codex`
 * elsewhere; on Windows then where E2 found the desktop app's own (`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`), which need not be on PATH.
 * Null: not installed.
 */
export function findCodex(env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): Binary | null {
  const get = (name: string): string | undefined => Object.entries(env).find(([k]) => (platform === "win32" ? k.toUpperCase() === name : k === name))?.[1];
  const exe = platform === "win32" ? "codex.exe" : "codex";
  const dirs = (get("PATH") ?? "").split(platform === "win32" ? ";" : delimiter);
  const local = platform === "win32" ? get("LOCALAPPDATA") : undefined;
  if (local !== undefined && local !== "") dirs.push(join(local, "Programs", "OpenAI", "Codex", "bin"));
  for (const dir of dirs) {
    if (dir === "") continue;
    const file = join(dir, exe);
    try {
      if (existsSync(file) && statSync(file).isFile()) return { command: file, args: [] };
    } catch {
      // unreadable entry: next
    }
  }
  return null;
}
