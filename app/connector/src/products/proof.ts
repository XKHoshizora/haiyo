import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { helperEnv, systemTool } from "../proc.ts";
import type { Binary } from "./product.ts";

/**
 * WHAT A PROOF OF CLAUDE CODE'S CONFINEMENT IS FOR (products/claude.ts, THE PROOF; review BLOCK 1 and its re-review, BLOCKs 1 and 2): the
 * program that is spawned, the launch block and environment it is spawned with, and every settings file Claude Code reads — one key, a
 * SHA-256 over all of it, never logged. Any of them different, and the proof is not that launch's.
 */

/**
 * The program as it is spawned (re-review BLOCK 1): its command and every argument that is a file (an npm install's script) by their real
 * paths — a link moved to another version afterwards changes nothing of what runs. Null: the command is no file this account can find.
 */
export function resolveProgram(binary: Binary): Binary | null {
  const real = (p: string): string | null => {
    try {
      const r = realpathSync.native(p);
      return statSync(r).isFile() ? r : null;
    } catch {
      return null;
    }
  };
  const command = real(binary.command);
  if (command === null) return null;
  return { command, args: binary.args.map((a) => real(a) ?? a) };
}

/** The SHA-256 of a file's contents (streamed: a product's program is hundreds of megabytes); null: unreadable. */
function hashFile(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    const h = createHash("sha256");
    const s = createReadStream(path);
    s.on("data", (c) => h.update(c));
    s.on("error", () => resolve(null));
    s.on("end", () => resolve(h.digest("hex")));
  });
}

/** A program file by its real path, size, time and contents (re-review BLOCK 1: an update that keeps a file's size and time is still seen). */
async function filePrint(path: string): Promise<string | null> {
  try {
    const st = statSync(path);
    const hash = await hashFile(path);
    return hash === null ? null : `${path}\n${st.size}\n${st.mtimeMs}\n${hash}`;
  } catch {
    return null;
  }
}

/** A settings file's contents as a proof reads them: `absent`, `unreadable`, or their SHA-256. */
function settingsPrint(path: string): string {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR" ? "absent" : "unreadable";
  }
}

const get = (env: Readonly<Record<string, string | undefined>>, name: string, platform: NodeJS.Platform): string | undefined =>
  Object.entries(env).find(([k]) => (platform === "win32" ? k.toUpperCase() === name.toUpperCase() : k === name))?.[1];

/**
 * EVERY SETTINGS FILE CLAUDE CODE READS (re-review BLOCK 2; Claude Code's settings documentation — "Settings files", "Managed settings" —
 * and the paths its own build names), each by a label of what it is, never its path (a key launch's own config folder is new each run):
 *  - managed: `managed-settings.json`, `managed-mcp.json` and every file of the drop-in folder `managed-settings.d` in the system's folder —
 *    `C:\Program Files\ClaudeCode` on Windows (and `%ProgramFiles%`'s, and the older `C:\ProgramData\ClaudeCode`), `/Library/Application
 *    Support/ClaudeCode` on macOS, `/etc/claude-code` on Linux; on macOS the device's and the person's managed preferences
 *    (`/Library/Managed Preferences[/<user>]/com.anthropic.claudecode.plist`);
 *  - user: `settings.json` in `$CLAUDE_CONFIG_DIR`, else in `~/.claude` (of the launch's own environment);
 *  - project and local: `.claude/settings.json` and `.claude/settings.local.json` in the folder the launch runs in.
 * `--setting-sources ""` keeps the last three from being loaded; they are read here all the same. On Windows the registry's policies
 * (`HKLM` / `HKCU\SOFTWARE\Policies\ClaudeCode`) are read with them (`policyPrint`). What no file shows — the organisation's settings a
 * signed-in launch fetches from the vendor — is outside any proof (a launch's own init is still checked).
 */
export function settingsSources(env: Readonly<Record<string, string | undefined>>, cwd: string, platform: NodeJS.Platform = process.platform): Array<[label: string, path: string]> {
  const managed =
    platform === "win32"
      ? [...new Set([join(get(env, "ProgramFiles", platform) ?? "C:\\Program Files", "ClaudeCode"), "C:\\Program Files\\ClaudeCode", "C:\\ProgramData\\ClaudeCode"])]
      : platform === "darwin"
        ? ["/Library/Application Support/ClaudeCode"]
        : ["/etc/claude-code"];
  const out: Array<[string, string]> = [];
  for (const [i, dir] of managed.entries()) {
    out.push([`managed${i}:settings`, join(dir, "managed-settings.json")], [`managed${i}:mcp`, join(dir, "managed-mcp.json")]);
    let dropIns: string[] = [];
    try {
      dropIns = readdirSync(join(dir, "managed-settings.d")).sort();
    } catch {
      dropIns = [];
    }
    for (const name of dropIns) out.push([`managed${i}:d:${name}`, join(dir, "managed-settings.d", name)]);
  }
  if (platform === "darwin") {
    out.push(["mdm:device", "/Library/Managed Preferences/com.anthropic.claudecode.plist"]);
    const user = get(env, "USER", platform);
    if (user !== undefined && user !== "") out.push(["mdm:user", join("/Library/Managed Preferences", user, "com.anthropic.claudecode.plist")]);
  }
  const home = (platform === "win32" ? get(env, "USERPROFILE", platform) : get(env, "HOME", platform)) ?? homedir();
  out.push(["user", join(get(env, "CLAUDE_CONFIG_DIR", platform) ?? join(home, ".claude"), "settings.json")]);
  out.push(["project", join(cwd, ".claude", "settings.json")], ["local", join(cwd, ".claude", "settings.local.json")]);
  return out;
}

/** Windows' policy keys for Claude Code (`reg query … /s`), each as its exit status and the SHA-256 of what it printed; none elsewhere. */
function policyPrint(platform: NodeJS.Platform): Promise<string[]> {
  if (platform !== "win32") return Promise.resolve([]);
  const one = (key: string): Promise<string> =>
    new Promise((resolve) => {
      execFile(systemTool("reg.exe"), ["query", key, "/s"], { env: helperEnv(), windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        const code: number | string = err === null ? 0 : typeof (err as { code?: unknown }).code === "number" ? (err as unknown as { code: number }).code : "failed";
        resolve(`${key}\n${code}\n${createHash("sha256").update(stdout ?? "").digest("hex")}`);
      });
    });
  return Promise.all(["HKLM\\SOFTWARE\\Policies\\ClaudeCode", "HKCU\\SOFTWARE\\Policies\\ClaudeCode"].map(one));
}

/**
 * THE KEY of one launch: `program` (resolved: `resolveProgram`) by its files' real paths, sizes, times and contents; the launch block `args`
 * and environment `env` — but for what differs on every run and decides no tool, read as placeholders: the run's own two files (`files`),
 * the key launch's budget, its own config folder and the key itself (never kept); and every settings file and policy (`settingsSources`,
 * `policyPrint`) as they are now. Null: a program file could not be read — nothing is proven for it.
 */
export async function launchPrint(
  program: Binary,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  files: { mcpConfig: string; systemPromptFile: string },
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const prints: string[] = [];
  for (const p of [program.command, ...program.args]) {
    let isFile = false;
    try {
      isFile = statSync(p).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      if (p === program.command) return null;
      prints.push(`arg:${p}`);
      continue;
    }
    const print = await filePrint(p);
    if (print === null) return null;
    prints.push(print);
  }
  const budget = args.indexOf("--max-budget-usd");
  const block = args.map((a, i) => (a === files.mcpConfig ? "<mcp-config>" : a === files.systemPromptFile ? "<system-prompt>" : budget >= 0 && i === budget + 1 ? "<budget>" : a));
  const scene = Object.entries(env)
    .map(([k, v]) => [k, k === "CLAUDE_CONFIG_DIR" ? "<config>" : k === "ANTHROPIC_API_KEY" ? "<key>" : v])
    .sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0));
  const settings = settingsSources(env, cwd, platform).map(([label, path]) => [label, settingsPrint(path)]);
  const policies = await policyPrint(platform);
  return createHash("sha256").update(JSON.stringify([prints, block, scene, settings, policies]), "utf8").digest("hex");
}
