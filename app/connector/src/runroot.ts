import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";
import { systemTool } from "./proc.ts";

/**
 * WHERE A RUN RUNS (wiring §3; E1 "Recommended launch", residual risk 1): a fresh directory per run under a SHORT root the connector makes,
 * outside any git work tree (Claude Code keys its memory and tells the model its git state by it), its path naming no person (E1: the
 * model can be made to say its cwd) — never under the owner's home:
 *  - Windows: `<system drive>\hy\<8 hex of the account's name, digested>`, its inheritance removed and only this account granted (icacls),
 *    so another account of the machine reads nothing of a run;
 *  - elsewhere: `<tmp>/hy-<uid>` (a number), 0700 and owned by this user, never a link.
 * A run: `<root>/<16 random hex>/w` (the cwd, empty) beside `…/c` (the launch's files); all of it removed when the run ends.
 */
export function defaultRoot(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "win32") {
    const account = `${env.USERDOMAIN ?? ""}\\${env.USERNAME ?? ""}`;
    return join(`${env.SystemDrive ?? "C:"}\\`, "hy", createHash("sha256").update(account).digest("hex").slice(0, 8));
  }
  const tmp = tmpdir();
  const base = tmp.startsWith(homedir() + sep) ? "/tmp" : tmp;
  return join(base, `hy-${process.getuid?.() ?? 0}`);
}

/** Whether `dir` or any folder above it holds a `.git` (a work tree, a worktree's link file, a submodule). */
export function insideGitTree(dir: string): boolean {
  let at = resolve(dir);
  const top = parse(at).root;
  for (;;) {
    if (existsSync(join(at, ".git"))) return true;
    if (at === top) return false;
    at = dirname(at);
  }
}

/**
 * Makes `root` ready, or says why not (null: ready). Refused: inside a git work tree; not a directory of this user's alone (a link, someone
 * else's, or its rights could not be narrowed).
 */
export function prepareRoot(root: string, platform: NodeJS.Platform = process.platform): "git" | "unsafe" | null {
  if (insideGitTree(root)) return "git";
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const st = lstatSync(root);
    if (!st.isDirectory() || st.isSymbolicLink()) return "unsafe";
    if (platform === "win32") {
      const account = `${process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\` : ""}${process.env.USERNAME ?? ""}`;
      const r = spawnSync(systemTool("icacls.exe"), [root, "/inheritance:r", "/grant:r", `${account}:(OI)(CI)F`], { stdio: "ignore", windowsHide: true });
      if (r.status !== 0) return "unsafe";
    } else {
      if (st.uid !== process.getuid?.()) return "unsafe";
      if ((st.mode & 0o077) !== 0) chmodSync(root, 0o700);
    }
    return null;
  } catch {
    return "unsafe";
  }
}

/**
 * When the window stops: the root is removed if nothing is left in it (a run's folder Windows still held stays for the next start), and on
 * Windows the `hy` folder above it likewise. Never recursive: only empty folders go.
 */
export function removeRootIfEmpty(root: string, platform: NodeJS.Platform = process.platform): void {
  for (const dir of platform === "win32" ? [root, dirname(root)] : [root]) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}

export interface RunDirs {
  base: string;
  /** The product's cwd: empty. */
  cwd: string;
  /** The launch's own files (system prompt, MCP config, the relay's socket). */
  ctl: string;
}
export function makeRunDirs(root: string): RunDirs {
  const base = join(root, randomBytes(8).toString("hex"));
  const cwd = join(base, "w");
  const ctl = join(base, "c");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  mkdirSync(ctl, { recursive: true, mode: 0o700 });
  return { base, cwd, ctl };
}
export function removeRunDirs(d: RunDirs): void {
  // A just-killed process may hold its cwd for a moment on Windows: retried (Node's own retry).
  rmSync(d.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
