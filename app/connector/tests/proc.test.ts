// THE TREE KILL (wiring §3; review #13): every descendant killed AND checked — the POSIX process group even after its leader exited;
// Windows `taskkill /T /F` with its exit status read and the root re-checked. Here with the system calls stood in for (the real kill of a
// real tree: tests/claude-init.test.ts "the tree kill").
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { describe, it } from "node:test";
import { killTree, type KillDeps } from "../src/proc.ts";

/** pid 4243: Windows pids are multiples of 4, so this one names no process even if a kill ever went to the real system. */
const child = (o: { exited?: boolean } = {}) => ({ pid: 4243, exitCode: o.exited ? 0 : null, signalCode: null, kill: () => true }) as unknown as ChildProcess;

function posix(groupLivesFor: number) {
  const signals: Array<[number, string | number]> = [];
  let left = groupLivesFor;
  const deps: Partial<KillDeps> = {
    platform: "linux",
    signal: (pid, sig) => {
      signals.push([pid, sig]);
      if (sig === 0) {
        if (left-- > 0) return;
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      }
    },
    settleMs: 1,
  };
  return { deps, signals };
}

/** taskkill answers `statuses` in turn; the root dies with the `diesAt`-th taskkill (0: already gone; Infinity: never). */
function windows(statuses: Array<number | null>, diesAt: number) {
  const calls: string[][] = [];
  const deps: Partial<KillDeps> = {
    platform: "win32",
    taskkill: async (args) => {
      calls.push(args);
      return statuses[calls.length - 1] ?? statuses.at(-1)!;
    },
    alive: () => calls.length < diesAt,
    settleMs: 1,
  };
  return { deps, calls };
}

describe("killTree", () => {
  it("POSIX: the group is killed even when its leader already exited (a descendant may live on), and checked gone", async () => {
    const { deps, signals } = posix(0);
    assert.equal(await killTree(child({ exited: true }), deps), true);
    assert.deepEqual(signals[0], [-4243, "SIGKILL"]);
    assert.ok(signals.some(([pid, sig]) => pid === -4243 && sig === 0), "probed");
  });

  it("POSIX: a group still there after the kill is killed again and probed until gone", async () => {
    const { deps, signals } = posix(3);
    assert.equal(await killTree(child(), deps), true);
    assert.ok(signals.filter(([, s]) => s === "SIGKILL").length >= 2);
  });

  it("POSIX: a group that never goes is reported (false), not assumed gone", async () => {
    const { deps } = posix(Number.POSITIVE_INFINITY);
    assert.equal(await killTree(child(), deps), false);
  });

  it("Windows: taskkill /PID /T /F; a failing status with the root still alive is retried, then checked", async () => {
    const { deps, calls } = windows([1, 0], 2);
    assert.equal(await killTree(child(), deps), true);
    assert.deepEqual(calls, [
      ["/PID", "4243", "/T", "/F"],
      ["/PID", "4243", "/T", "/F"],
    ]);
  });

  it("Windows: a status that keeps failing with the root alive is reported (false)", async () => {
    const { deps } = windows([1], Number.POSITIVE_INFINITY);
    assert.equal(await killTree(child(), deps), false);
  });

  it("Windows: a zero status is checked too — a root still alive is not taken on trust", async () => {
    const { deps, calls } = windows([0], Number.POSITIVE_INFINITY);
    assert.equal(await killTree(child(), deps), false);
    assert.equal(calls.length, 2);
  });

  it("Windows: 'not found' (128) with the root gone is gone", async () => {
    const { deps } = windows([128], 0);
    assert.equal(await killTree(child({ exited: true }), deps), true);
  });

  it("Windows: taskkill that could not run at all (null) with the root alive is reported", async () => {
    const { deps } = windows([null], Number.POSITIVE_INFINITY);
    assert.equal(await killTree(child(), deps), false);
  });
});

describe("the run root when the window stops", () => {
  it("is removed only when empty — and on Windows the `hy` folder above it likewise", async () => {
    const { mkdirSync, mkdtempSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { removeRootIfEmpty } = await import("../src/runroot.ts");
    const top = mkdtempSync(join(tmpdir(), "hy-root-"));
    try {
      const root = join(top, "hy", "0a1b2c3d");
      mkdirSync(join(root, "left"), { recursive: true });
      removeRootIfEmpty(root, "win32");
      assert.equal(existsSync(join(root, "left")), true, "a root with a run's folder left in it stays");
      rmSync(join(root, "left"), { recursive: true });
      removeRootIfEmpty(root, "linux");
      assert.equal(existsSync(root), false);
      assert.equal(existsSync(join(top, "hy")), true, "elsewhere only the root itself");
      mkdirSync(root);
      removeRootIfEmpty(root, "win32");
      assert.equal(existsSync(join(top, "hy")), false);
      assert.equal(existsSync(top), true);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });
});
