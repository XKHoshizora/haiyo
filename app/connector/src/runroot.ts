import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";
import { systemTool } from "./proc.ts";
import { ownerOnly, ownSid, runCommand, type CommandRunner } from "./protocol/key.ts";

/**
 * WHERE A RUN RUNS (wiring §3; E1 "Recommended launch", residual risk 1): a fresh directory per run under a SHORT root the connector makes,
 * outside any git work tree (Claude Code keys its memory and tells the model its git state by it), its path naming no person (E1: the
 * model can be made to say its cwd) — never under the owner's home:
 *  - Windows: `<system drive>\hy-<8 hex of the account's name, digested>`, owned by this account, its inheritance removed and only this
 *    account granted (icacls), READ BACK before any run (`prepareRoot`, security S4-3), so another account of the machine reads nothing of a run.
 *    ONE folder, directly under the drive (EXT-ROOT-PARENT): in a `\hy` folder shared by the machine's accounts, whichever made it first owned
 *    it, and the owner of a folder may rename or replace what is inside whatever the inside's own access says;
 *  - elsewhere: `<tmp>/hy-<uid>` (a number), 0700 and owned by this user, never a link.
 * A run: `<root>/<16 random hex>/w` (the cwd, empty) beside `…/c` (the launch's files); all of it removed when the run ends.
 */
export function defaultRoot(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "win32") {
    const account = `${env.USERDOMAIN ?? ""}\\${env.USERNAME ?? ""}`;
    return join(`${env.SystemDrive ?? "C:"}\\`, `hy-${createHash("sha256").update(account).digest("hex").slice(0, 8)}`);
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

/** This process's account's SID, read once (Windows: `whoami`) — every run's root is checked against it. */
let thisAccount: string | null = null;

/**
 * Makes `root` ready, or says why not (null: ready). Refused: inside a git work tree; not a directory of this user's alone (a link, someone
 * else's, or its rights could not be narrowed).
 *
 * WINDOWS (security S4-3): every user may make a folder in `C:\`, so another account of the machine can make this one first, with entries
 * of its own — and `/inheritance:r /grant:r` removes inherited entries only. So the folder is made THIS account's (`/setowner` to its SID:
 * an owner keeps the right to change the access whatever it says) AFTER its access is narrowed to it by that SID, then READ BACK with the key
 * store's own check (key.ts `ownerOnly`: protected, nobody but this account allowed). An entry of another account still there, or a step
 * refused: `unsafe` — no run is started there (the window says what to do: main.ts), never a folder "fixed" into looking private.
 */
export function prepareRoot(root: string, platform: NodeJS.Platform = process.platform, run: CommandRunner = runCommand): "git" | "unsafe" | null {
  if (insideGitTree(root)) return "git";
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const st = lstatSync(root);
    if (!st.isDirectory() || st.isSymbolicLink()) return "unsafe";
    if (platform === "win32") {
      const sid = run === runCommand ? (thisAccount ??= ownSid(run)) : ownSid(run);
      if (sid === null) return "unsafe";
      const icacls = systemTool("icacls.exe");
      // The access FIRST, the owner second (measured on a real machine, 2026-12-09): a folder this account has just made in `C:\` inherits
      // entries that do not carry the right to set an owner, so `/setowner` — even to the account that already owns it — is refused (5)
      // until this account holds full control; the owner's own right to change the access needs no entry.
      if (!run(icacls, [root, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`]).ok) return "unsafe";
      if (!run(icacls, [root, "/setowner", `*${sid}`]).ok) return "unsafe";
      // The reading goes to this account's own temporary folder, never beside the root (a folder another account may write in).
      if (!ownerOnly(root, sid, run, join(tmpdir(), `hy-acl-${randomBytes(6).toString("hex")}`))) return "unsafe";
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
 * When the window stops: the root is removed if nothing is left in it (a run's folder Windows still held stays for the next start). Never
 * recursive: only an empty folder goes.
 */
export function removeRootIfEmpty(root: string): void {
  try {
    rmdirSync(root);
  } catch {
    // something is left in it, or it is gone already
  }
}

/**
 * At a window's start (key billing R8): the run folders an earlier window left under `root` — killed before it could remove them, or held by
 * Windows a moment too long — are removed, each with what it may hold: a run's system text and, after a key launch, the product's own config
 * files in `c/cfg` (E1k-0 found no key in them). Only folders named as runs are (16 hex), never a link, and only those older than
 * `olderThanMs`: another window of this computer may be running one now. How many went.
 */
export function removeLeftovers(root: string, olderThanMs: number, now: number = Date.now()): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!/^[0-9a-f]{16}$/.test(name)) continue;
    const dir = join(root, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || now - st.mtimeMs < olderThanMs) continue;
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed += 1;
    } catch {
      // held still: the next start tries again
    }
  }
  return removed;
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
