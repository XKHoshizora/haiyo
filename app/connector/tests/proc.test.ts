// THE TREE KILL (wiring §3; review #13): every descendant killed AND checked — the POSIX process group even after its leader exited;
// Windows `taskkill /T /F` with its exit status read and the root re-checked. Here with the system calls stood in for (the real kill of a
// real tree: tests/claude-init.test.ts "the tree kill").
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { describe, it } from "node:test";
import { killTree, runTool, type KillDeps } from "../src/proc.ts";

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
    // A group that outlives the first SIGKILL and goes with the second: told by the kills, not by a number of probes — how many probes
    // fit in an attempt's wait is a matter of the clock (the first one alone, when a millisecond ticks between the wait's start and its
    // first look), and a group living for a count of probes was sometimes still there after both attempts.
    const signals: Array<[number, string | number]> = [];
    let kills = 0;
    const deps: Partial<KillDeps> = {
      platform: "linux",
      signal: (pid, sig) => {
        signals.push([pid, sig]);
        if (sig === "SIGKILL") kills += 1;
        else if (kills >= 2) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      },
      settleMs: 1,
    };
    assert.equal(await killTree(child(), deps), true);
    const order = signals.map(([pid, sig]) => `${pid}:${sig}`);
    const second = order.lastIndexOf("-4243:SIGKILL");
    assert.equal(order[0], "-4243:SIGKILL");
    assert.equal(order.filter((s) => s === "-4243:SIGKILL").length, 2);
    // Probed after the first kill and found still there; probed after the second, until gone.
    assert.ok(order.slice(1, second).length >= 1 && order.slice(1, second).every((s) => s === "-4243:0"), order.join(" "));
    assert.ok(order.length > second + 1 && order.slice(second + 1).every((s) => s === "-4243:0"), order.join(" "));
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

  it("Windows (review BLOCK 5): taskkill that never started — the root killed alone and then gone is still NOT reported gone: its descendants were never seen", async () => {
    const kills: unknown[] = [];
    let rootKilled = false;
    const root = { pid: 4243, exitCode: null, signalCode: null, kill: (sig: unknown) => (kills.push(sig), (rootKilled = true)) } as unknown as ChildProcess;
    const calls: string[][] = [];
    const deps: Partial<KillDeps> = {
      platform: "win32",
      taskkill: async (args) => (calls.push(args), null),
      alive: () => !rootKilled,
      settleMs: 1,
    };
    assert.equal(await killTree(root, deps), false);
    assert.equal(calls.length, 2, "taskkill tried twice first");
    assert.deepEqual(kills, ["SIGKILL"], "then the root alone");
    assert.equal(rootKilled, true);
  });

  it("Windows: a taskkill that could not start the first time and ran the second is checked as ever", async () => {
    const { deps, calls } = windows([null, 0], 2);
    assert.equal(await killTree(child(), deps), true);
    assert.equal(calls.length, 2);
  });
});

describe("the helpers' environment (review BLOCK 3)", () => {
  it("the pairing key store's helpers and taskkill's spawn inherit only the allowlisted basics: a key variable of a vendor this connector does not know is not passed", async () => {
    const { spawnSync } = await import("node:child_process");
    const { runCommand } = await import("../src/protocol/key.ts");
    const FOREIGN = ["OPENAI_API_KEY", "HY_TEST_FOREIGN_TOKEN"];
    const saved = FOREIGN.map((k) => process.env[k]);
    for (const k of FOREIGN) process.env[k] = `sk-foreign-${k.length}`;
    // What the child sees: the parent's foreign variables (by name), and whether PATH reached it.
    const seen = `const e = Object.keys(process.env); process.stdout.write(JSON.stringify({ foreign: e.filter((k) => /OPENAI|HY_TEST_FOREIGN/i.test(k)), path: e.some((k) => k.toUpperCase() === "PATH") }))`;
    try {
      // (The parent holds them: a child started the ordinary way would see both.)
      assert.deepEqual(JSON.parse(spawnSync(process.execPath, ["-e", seen], { encoding: "utf8" }).stdout).foreign.sort(), [...FOREIGN].sort());
      const r = runCommand(process.execPath, ["-e", seen]);
      assert.equal(r.ok, true);
      assert.deepEqual(JSON.parse(r.stdout), { foreign: [], path: true });
      // taskkill's runner (proc.ts `runTool`): the child exits 3 if it sees either, 4 without PATH.
      const exits = `const e = Object.keys(process.env); process.exit(e.some((k) => /OPENAI|HY_TEST_FOREIGN/i.test(k)) ? 3 : e.some((k) => k.toUpperCase() === "PATH") ? 0 : 4)`;
      assert.equal(await runTool(process.execPath, ["-e", exits]), 0);
    } finally {
      FOREIGN.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
    }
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
