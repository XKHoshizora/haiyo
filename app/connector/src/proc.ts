import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";

/**
 * Processes the connector starts: the product of a run in a process tree of its own, killed WHOLE (wiring §3) — on Windows `taskkill /T /F`
 * (the tree by parent), elsewhere the process group the product leads (it is started `detached`: its own group).
 */
export const DETACH = process.platform !== "win32";

/** The system's own tool by absolute path (never one a PATH entry could stand in for). */
export const systemTool = (name: string): string => join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", name);

/**
 * THE HELPERS' ENVIRONMENT: the OS basics a helper child keeps (what `security`, `secret-tool`, PowerShell, `icacls`, `whoami` and
 * `taskkill` need to find the account and its store) — nothing else. Every helper the connector starts gets this and never the window's
 * own environment: a vendor's key variable this connector does not know (so did not take out, main.ts `run`) is never inherited (review
 * BLOCK 3), nor a token or anything else of the owner's shell.
 */
const HELPER_ENV = ["PATH", "SystemRoot", "windir", "SystemDrive", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "USERNAME", "USERDOMAIN", "HOME", "USER", "LOGNAME", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"];
export function helperEnv(parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keep = new Set(HELPER_ENV.map((k) => k.toUpperCase()));
  return Object.fromEntries(Object.entries(parent).filter((e): e is [string, string] => e[1] !== undefined && keep.has(e[0].toUpperCase())));
}

/** Runs a system tool (argv, never a shell, nothing on its stdin or out of it) in the helpers' environment; its exit status, or null if it could not run. */
export function runTool(cmd: string, args: string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const k = spawn(cmd, args, { stdio: "ignore", windowsHide: true, env: helperEnv() });
    k.on("error", () => resolve(null));
    k.on("exit", (code) => resolve(code));
  });
}

/**
 * How long a kill is given to be seen done, per attempt (review #13). SIGKILL / TerminateProcess cannot be refused; what remains after them
 * is the system tearing the processes down and reaping them, which takes milliseconds. A tree still there after this is held by something
 * a retry will not move — reported, never assumed gone.
 */
export const KILL_SETTLE_MS = 1_000;
/** Two attempts: the first takes the tree; the second takes anything the tree started while the first ran. */
const ATTEMPTS = 2;
const POLL_MS = 20;

export interface KillDeps {
  platform: NodeJS.Platform;
  /** `process.kill` (a negative pid: the group). */
  signal(pid: number, sig: NodeJS.Signals | 0): void;
  /** Runs the system's `taskkill` with `args`; its exit status, or null if it could not run. */
  taskkill(args: string[]): Promise<number | null>;
  /** Whether process `pid` is still running. */
  alive(pid: number): boolean;
  settleMs: number;
}

const realDeps: KillDeps = {
  platform: process.platform,
  signal: (pid, sig) => void process.kill(pid, sig),
  taskkill: (args) => runTool(systemTool("taskkill.exe"), args),
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  settleMs: KILL_SETTLE_MS,
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Waits until `gone()` holds, up to `ms`; whether it did. */
async function until(gone: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (gone()) return true;
    if (Date.now() >= end) return false;
    await sleep(Math.min(POLL_MS, ms));
  }
}

/**
 * Kills `child`'s whole tree and CHECKS it (review #13): true once it is seen gone, false if it could not be (the caller says so).
 *  - POSIX: SIGKILL to the process group the product leads — even when the leader itself already exited, since a descendant can outlive
 *    it in the group — then the group probed (`kill(-pgid, 0)`: ESRCH once nobody is left).
 *  - Windows: `taskkill /PID <pid> /T /F`, its exit status read; the root re-checked either way (a zero status is not taken on trust).
 *    128 is "no such process": the root is gone. A root that exited by itself leaves no tree `/T` can find; its children are the
 *    product's own (the MCP shim ends with the relay — mcp-shim.ts). A `taskkill` that could not start is tried again (the tree still
 *    whole under its live root for it to find); never started at all, the root alone is killed — and that is NEVER reported gone: the
 *    root's pid says nothing of its descendants (review BLOCK 5).
 */
export async function killTree(child: ChildProcess, deps: Partial<KillDeps> = {}): Promise<boolean> {
  const d: KillDeps = { ...realDeps, ...deps };
  const pid = child.pid;
  if (pid === undefined) return true;
  if (d.platform === "win32") {
    for (let i = 0; i < ATTEMPTS; i++) {
      const status = await d.taskkill(["/PID", String(pid), "/T", "/F"]);
      if (status !== null && (await until(() => !d.alive(pid), d.settleMs))) return true;
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // the root's end is not what is reported: unverified either way
    }
    return false;
  }
  const group = (): boolean => {
    try {
      d.signal(-pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  };
  for (let i = 0; i < ATTEMPTS; i++) {
    try {
      d.signal(-pid, "SIGKILL");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
    if (await until(group, d.settleMs)) return true;
  }
  return false;
}
