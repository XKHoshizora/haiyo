import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Binary } from "../products/product.ts";
import { npmProgram } from "./npm.ts";

/**
 * THE LAUNCH BLOCK of Claude Code (wiring 2026-12-08 §3; E1 "Recommended launch", q5b), THE SAME ON EVERY RUN — there is no resume — and
 * for the owner's own API key the same block plus `--bare`, `--max-turns` and its budget, the key and a config directory of its own
 * (docs/design/2026-12-08-external-key-billing.md §2):
 *
 *   claude -p --model <explicit> --tools "" --permission-mode dontAsk --permission-prompts none --restricted --strict-mcp-config
 *     --mcp-config <file naming only the local stdio shim> --allowedTools <each site tool by name> --setting-sources ""
 *     --disable-slash-commands --no-session-persistence --system-prompt-file <file> --output-format stream-json --verbose
 *
 * with the environment scrubbed to the OS basics plus `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` (and `DISABLE_AUTOUPDATER=1`: the connector never
 * lets the vendor update itself), the message on stdin. NEVER `--safe-mode` (it drops the MCP server and hangs — E1 q5a). One code path:
 * every launch is built here and nowhere else.
 */

/** The MCP server's name in the launch's config: the site's tools are `mcp__haiyo__<tool>`. */
export const SHIM_SERVER = "haiyo";
/** A site tool's name as the product knows it. */
export const toolName = (tool: string): string => `mcp__${SHIM_SERVER}__${tool}`;
/** A tool name the site may give (the MCP endpoint's own: `read_more`, `read_attachment`, `ask_agent`). */
export const SITE_TOOL = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * The key launch's bound on model calls (docs/design/2026-12-08-external-key-billing.md D5): the in-site reply's own — at most 8 rounds that
 * call tools (the service's `TOOLS.maxRounds` default, config.ts) and then one answering call. A stranger's message cannot make the owner's
 * key loop beyond what an in-site Agent may do for one reply.
 */
export const MAX_TURNS = 9;

/** Which launch: `key` — the owner's own API key (`--bare`: no login can be read); `subscription` — the product's own login, no key. */
export type Launch = "key" | "subscription";

/** `--max-budget-usd`'s value: dollars at micro-dollar precision, no trailing zeros (0.2, 0.000123). */
export const budgetArg = (usd: number): string => String(Number(usd.toFixed(6)));

export function launchArgs(o: { model: string; mcpConfig: string; systemPromptFile: string; tools: readonly string[]; launch?: Launch; budgetUsd?: number | null }): string[] {
  const key = o.launch === "key";
  const budget = key && typeof o.budgetUsd === "number" && Number.isFinite(o.budgetUsd) && o.budgetUsd > 0 ? ["--max-budget-usd", budgetArg(o.budgetUsd)] : [];
  return [
    "-p",
    // The key launch (key billing D2): bare mode never reads OAuth credentials or the keychain — the key in its environment is the only
    // credential it can use (E1 q2i, E1k-0: without one it is "Not logged in"). The rest of the block is identical.
    ...(key ? ["--bare"] : []),
    "--model",
    o.model,
    "--tools",
    "",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--restricted",
    "--strict-mcp-config",
    "--mcp-config",
    o.mcpConfig,
    "--allowedTools",
    o.tools.map(toolName).join(","),
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(key ? ["--max-turns", String(MAX_TURNS), ...budget] : []),
    "--system-prompt-file",
    o.systemPromptFile,
    "--output-format",
    "stream-json",
    // Print mode's stream-json needs it (review #10: builds refuse `-p --output-format stream-json` without it); every E1 run had it.
    "--verbose",
  ];
}

/**
 * The OS basics a launch keeps (E1's clean environment, the one its runs used: what a process needs to start, find its login and write its
 * temp files on Windows; the same on macOS / Linux). Everything else is dropped: `ANTHROPIC_*` (a key or a base URL beats the login and
 * moves the traffic), `CLAUDE*` (the caller's own session), `CLAUDE_CODE_OAUTH_TOKEN`, `GIT_*`, `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`,
 * anything of Haiyo.
 * A PROXY IS KEPT (2026-12-16; dropped before): somebody whose network reaches the vendor only through one has it in this very window, where
 * the product works for them — without it every reply failed with nothing to say why. It carries the same encrypted traffic to the same
 * vendor: no certificate of the proxy's own is taken with it (`NODE_EXTRA_CA_CERTS` stays out), so it can read none of it, and neither the
 * run's words nor the site can name one.
 */
const KEEP = [
  // Windows (E1)
  "PATH",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "TEMP",
  "TMP",
  "COMSPEC",
  "PATHEXT",
  "ProgramFiles",
  "ProgramData",
  "OS",
  "USERNAME",
  "COMPUTERNAME",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  // macOS / Linux
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  // The owner's own way out to the network, as programs read it: either case outside Windows (where a name has none)
  ...["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((k) => [k, k.toLowerCase()]),
];
export const FIXED_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_AUTOUPDATER: "1" } as const;

/** The kept variables whose value is a proxy a launch goes out through (`NO_PROXY` only names exceptions). */
const PROXY_VARS: ReadonlySet<string> = new Set(["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]);

/**
 * (2026-12-16, the controller's ruling on keeping the proxy) The proxies every launch goes out through, as the window says them: each proxy
 * variable `KEEP` passes on, read as `launchEnv` reads names, by its host and port alone — a user name or a password its address may carry,
 * and its path, are never taken — each once; `null` for one whose address cannot be read. Empty: no proxy.
 */
export function proxyHosts(parent: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): Array<string | null> {
  const out = new Set<string | null>();
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined || v.trim() === "") continue;
    const name = k.toUpperCase();
    if (!PROXY_VARS.has(name) || (platform !== "win32" && k !== name && k !== name.toLowerCase())) continue;
    let host: string | null;
    try {
      // An address written without its scheme (`127.0.0.1:7890`, as many tools take it) is read as one with `http://`.
      host = new URL(v.includes("://") ? v.trim() : `http://${v.trim()}`).host || null;
    } catch {
      host = null;
    }
    out.add(host);
  }
  return [...out];
}

/**
 * The launch's environment: the OS basics of `parent`, the fixed variables — and, for the key launch only (`key`), the owner's API key
 * (`ANTHROPIC_API_KEY`, the only `ANTHROPIC_*` that ever reaches the product) and its own empty config directory (`CLAUDE_CONFIG_DIR`: the
 * run's, removed with it — design §4.5's isolated directory, which ruling W1 gave up only because a login lives in the owner's; E1k-0 U3).
 */
export function launchEnv(
  parent: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  key?: { apiKey: string; configDir: string },
): Record<string, string> {
  const keep = new Set(platform === "win32" ? KEEP.map((k) => k.toUpperCase()) : KEEP);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined) continue;
    if (keep.has(platform === "win32" ? k.toUpperCase() : k)) env[k] = v;
  }
  return { ...env, ...FIXED_ENV, ...(key ? { ANTHROPIC_API_KEY: key.apiKey, CLAUDE_CONFIG_DIR: key.configDir } : {}) };
}

/**
 * Whether this computer's product has a login, asked without a model call (key billing D3): `claude auth status --json` in the subscription
 * launch's environment (no key) — of its answer only `loggedIn` is read (it also names the account: never kept, never printed).
 */
export const AUTH_STATUS_ARGS = ["auth", "status", "--json"] as const;
export function readLoggedIn(stdout: string): boolean | null {
  try {
    const v = (JSON.parse(stdout) as { loggedIn?: unknown }).loggedIn;
    return typeof v === "boolean" ? v : null;
  } catch {
    return null;
  }
}

/** How the product is started (products/product.ts `Binary`: a command and the arguments before the launch block). */
export type { Binary };

/**
 * Finds Claude Code on PATH: on Windows, folder by folder, `claude.exe` (the native install), else the program an npm `claude.cmd` names
 * (npm.ts: the shim itself would need a shell, which a launch never uses); `claude` elsewhere. Null: not installed (the connector says so).
 */
export function findClaude(env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): Binary | null {
  const path = Object.entries(env).find(([k]) => (platform === "win32" ? k.toUpperCase() === "PATH" : k === "PATH"))?.[1] ?? "";
  const name = platform === "win32" ? "claude.exe" : "claude";
  for (const dir of path.split(platform === "win32" ? ";" : delimiter)) {
    if (dir === "") continue;
    const file = join(dir, name);
    try {
      if (existsSync(file) && statSync(file).isFile()) return { command: file, args: [] };
    } catch {
      // unreadable PATH entry: next
    }
    const npm = platform === "win32" ? npmProgram(dir, "claude") : null;
    if (npm !== null) return npm;
  }
  return null;
}
