import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * THE LAUNCH BLOCK of Claude Code (wiring 2026-12-08 §3; E1 "Recommended launch", q5b), THE SAME ON EVERY RUN — there is no resume:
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

export function launchArgs(o: { model: string; mcpConfig: string; systemPromptFile: string; tools: readonly string[] }): string[] {
  return [
    "-p",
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
 * moves the traffic), `CLAUDE*` (the caller's own session), `CLAUDE_CODE_OAUTH_TOKEN`, `GIT_*`, `NODE_OPTIONS`, proxies, anything of Haiyo.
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
];
export const FIXED_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_AUTOUPDATER: "1" } as const;

export function launchEnv(parent: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const keep = new Set(platform === "win32" ? KEEP.map((k) => k.toUpperCase()) : KEEP);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined) continue;
    if (keep.has(platform === "win32" ? k.toUpperCase() : k)) env[k] = v;
  }
  return { ...env, ...FIXED_ENV };
}

/** How the product is started: a command and the arguments before the launch block (tests: node and the fake's script). */
export interface Binary {
  command: string;
  args: string[];
}

/**
 * Finds Claude Code on PATH: `claude.exe` on Windows (the native install; an npm `.cmd` shim would need a shell, which a launch never
 * uses), `claude` elsewhere. Null: not installed (the connector says so).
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
  }
  return null;
}
