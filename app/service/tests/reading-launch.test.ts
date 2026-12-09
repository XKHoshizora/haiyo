import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BLOB_READ_TIMEOUT_MS } from "../src/agents/context.ts";
import { KNOWN_GOOD_TEXT, readingLauncher, startReading, type ReadingStart } from "../src/attachments/reading/gate.ts";
import {
  CHILD_DEADLINE_MS,
  CHILD_MEMORY_BYTES,
  childCommand,
  childOptions,
  childrenStarted,
  childScript,
  LIMIT_LINE,
  runChild,
  takeSlot,
  WAITING_MAX,
  type ChildJob,
  type ChildOutcome,
  type Launcher,
} from "../src/attachments/reading/launch.ts";

/**
 * The reading child and the start-up check (design 2026-12-09 §3, T1). The OS limit itself (`ulimit -v` under `sh` in the production
 * image) cannot run on the machine these tests run on (Windows): the check's three steps are tested here with injected answers,
 * the launcher's command line as data, and everything else — the empty environment, the deadline, abort, the output cap, a script
 * that does not exist, the real child's start — with real child processes.
 */

const dir = mkdtempSync(path.join(tmpdir(), "af-reading-launch-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
/** A script of the test's own, two folders down (the launcher lets a child read from two levels above its script). */
function script(name: string, code: string): string {
  const folder = path.join(dir, "a", "b");
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, name);
  writeFileSync(file, code);
  return file;
}
const unbounded = (s: string): Launcher => ({ limited: false, script: s });
const never = () => new AbortController().signal;

describe("the launcher", () => {
  it("under the limit: sh sets address space, CPU time and no file writes, then becomes node with its heap ceiling and permission flags", () => {
    expect(LIMIT_LINE).toBe(`ulimit -v ${1024 * 1024} && ulimit -t 20 && ulimit -f 0 && exec "$0" "$@"`);
    expect(CHILD_MEMORY_BYTES).toBe(1024 * 1024 * 1024);
    const s = childScript();
    const limited = childCommand({ limited: true, script: s }, "linux");
    expect(limited.file).toBe("/bin/sh");
    expect(limited.args.slice(0, 4)).toEqual(["-c", LIMIT_LINE, process.execPath, "--max-old-space-size=256"]);
    expect(limited.args[4]).toBe("--permission");
    expect(limited.args.at(-1)).toBe(s);
    const reads = limited.args.filter((a) => a.startsWith("--allow-fs-read="));
    // Its own code's tree (src here, dist in the build), the service's package.json, the node_modules folders its packages are
    // looked for in, and its own limits; nothing else is granted.
    const code = path.resolve(path.dirname(s), "..", "..");
    expect(reads).toContain(`--allow-fs-read=${code}`);
    expect(reads).toContain(`--allow-fs-read=${path.join(path.dirname(code), "package.json")}`);
    expect(reads).toContain(`--allow-fs-read=${path.join(path.dirname(code), "node_modules")}`);
    expect(reads).toContain("--allow-fs-read=/proc/self/limits");
    expect(reads.every((a) => /node_modules$|[\\/]src$|[\\/]package\.json$|^--allow-fs-read=\/proc\/self\/limits$/.test(a))).toBe(true);
    expect(limited.args.some((a) => /^--allow-(fs-write|child-process|worker|addons|wasi)/.test(a))).toBe(false);
    // Not limited (tests only): the same node and flags, no shell.
    const plain = childCommand({ limited: false, script: s }, "linux");
    expect(plain).toEqual({ file: process.execPath, args: limited.args.slice(3) });
  });

  it("the child's environment is empty and its folder the root; stderr goes nowhere", async () => {
    expect(childOptions()).toEqual({ env: {}, cwd: path.parse(process.execPath).root, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const s = script("env.mjs", 'process.stdout.write(JSON.stringify({ ok: true }) + "\\n" + JSON.stringify(process.env), () => process.exit(0));');
    const got = await runChild(unbounded(s), { kind: "limits" }, Buffer.alloc(0), never());
    expect(got.how).toBe("answered");
    const env = JSON.parse((got as { body: Buffer }).body.toString("utf8")) as Record<string, string>;
    // On Windows the OS adds its own few (libuv's required set); nothing of this process's environment reaches the child.
    const windowsOwn = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"];
    if (process.platform === "win32") expect(Object.keys(env).every((k) => windowsOwn.includes(k.toUpperCase()))).toBe(true);
    else expect(env).toEqual({});
    for (const k of ["TEST_DATABASE_URL", "DATABASE_URL", "NODE_ENV", "VITEST"]) expect(env[k]).toBeUndefined();
  });

  it("the real child starts under the permission flags and answers a job (its limits: none here)", async () => {
    const before = childrenStarted();
    const got = await runChild(unbounded(childScript()), { kind: "limits" }, Buffer.alloc(0), never());
    expect(childrenStarted()).toBe(before + 1);
    expect(got.how).toBe("answered");
    const header = (got as { header: Record<string, unknown> }).header;
    expect(header.ok).toBe(true);
    if (process.platform !== "linux") expect(header.limit).toBeNull();
  });

  it("is killed at its deadline (the blob's 15 s figure) and when the call aborts; either way it is gone before the call goes on", async () => {
    expect(CHILD_DEADLINE_MS).toBe(BLOB_READ_TIMEOUT_MS);
    expect(CHILD_DEADLINE_MS).toBe(15_000);
    const hang = script("hang.mjs", "process.stdin.resume(); setInterval(() => {}, 1000);");
    const t0 = Date.now();
    expect(await runChild(unbounded(hang), { kind: "limits" }, Buffer.alloc(0), never(), 500)).toEqual({ how: "timeout" });
    expect(Date.now() - t0).toBeLessThan(5_000);

    const ac = new AbortController();
    const reason = new Error("the reply was abandoned");
    setTimeout(() => ac.abort(reason), 300);
    await expect(runChild(unbounded(hang), { kind: "limits" }, Buffer.alloc(0), ac.signal)).rejects.toBe(reason);
    // Asked after the abort: no child at all.
    const before = childrenStarted();
    await expect(runChild(unbounded(hang), { kind: "limits" }, Buffer.alloc(0), ac.signal)).rejects.toBe(reason);
    expect(childrenStarted()).toBe(before);
  });

  it("output past 64 KB, no header, a header that is not an object, or no script: died", async () => {
    const loud = script("loud.mjs", 'process.stdout.write(JSON.stringify({ ok: true, end: true }) + "\\n" + "x".repeat(100_000), () => process.exit(0));');
    expect(await runChild(unbounded(loud), { kind: "limits" }, Buffer.alloc(0), never())).toEqual({ how: "died" });
    const mute = script("mute.mjs", "process.exit(3);");
    expect(await runChild(unbounded(mute), { kind: "limits" }, Buffer.alloc(0), never())).toEqual({ how: "died" });
    const list = script("list.mjs", 'process.stdout.write("[1]\\nx", () => process.exit(0));');
    expect(await runChild(unbounded(list), { kind: "limits" }, Buffer.alloc(0), never())).toEqual({ how: "died" });
    expect(await runChild(unbounded(path.join(dir, "a", "b", "missing.mjs")), { kind: "limits" }, Buffer.alloc(64 * 1024), never())).toEqual({ how: "died" });
  });
});

describe("one child at a time", () => {
  it("with one running and four waiting the next call is busy; a slot is handed on in order; a waiting call that aborts leaves the queue", async () => {
    expect(WAITING_MAX).toBe(4);
    const first = (await takeSlot(never()))!;
    expect(first.waited).toBe(false);
    const order: number[] = [];
    const waiting = [1, 2, 3, 4].map((k) => takeSlot(never()).then((s) => (order.push(k), s!)));
    expect(await takeSlot(never())).toBeNull();
    first.release();
    first.release(); // once only
    const second = await waiting[0]!;
    expect(second.waited).toBe(true);
    // Three wait now: one more may.
    const ac = new AbortController();
    const fifth = takeSlot(ac.signal);
    expect(await takeSlot(never())).toBeNull();
    ac.abort(new Error("gone"));
    await expect(fifth).rejects.toThrow("gone");
    const sixth = takeSlot(never());
    second.release();
    (await waiting[1]!).release();
    (await waiting[2]!).release();
    (await waiting[3]!).release();
    const last = (await sixth)!;
    expect(order).toEqual([1, 2, 3, 4]);
    last.release();
    // Free again: taken at once.
    const again = (await takeSlot(never()))!;
    expect(again.waited).toBe(false);
    again.release();
  });
});

describe("the start-up check", () => {
  const logged = () => {
    const lines: Array<{ level: string; reason?: string }> = [];
    const log: ReadingStart["log"] = {
      info: ((o: unknown) => lines.push({ level: "info", ...(typeof o === "object" ? (o as object) : {}) })) as never,
      warn: ((o: unknown) => lines.push({ level: "warn", ...(typeof o === "object" ? (o as object) : {}) })) as never,
    };
    return { log, lines };
  };
  const answered = (header: Record<string, unknown>, body = ""): ChildOutcome => ({ how: "answered", header, body: Buffer.from(body) });
  /** A child that does what a working one under the limit does, but for `change`. */
  const child = (change: Partial<Record<ChildJob["kind"], ChildOutcome>> = {}) => {
    const asked: ChildJob[] = [];
    const run = async (_l: Launcher, job: ChildJob) => {
      asked.push(job);
      const fine: Record<ChildJob["kind"], ChildOutcome> = {
        office: answered({ ok: true, end: true }, KNOWN_GOOD_TEXT),
        text: answered({ ok: false, code: "encoding" }),
        limits: answered({ ok: true, limit: CHILD_MEMORY_BYTES }),
        alloc: answered({ ok: false, code: "memory" }),
      };
      return change[job.kind] ?? fine[job.kind];
    };
    return { run, asked };
  };
  const linux = { platform: "linux" as const, env: {} };

  it("on Linux, the three steps in order: the known-good job, the limit in force, memory past it refused — then on, under the limit", async () => {
    const { log, lines } = logged();
    const { run, asked } = child();
    expect(await startReading({ ...linux, log, run })).toBe(true);
    expect(asked.map((j) => j.kind)).toEqual(["office", "limits", "alloc"]);
    expect(asked[2]).toEqual({ kind: "alloc", upTo: CHILD_MEMORY_BYTES + 128 * 1024 * 1024 });
    expect(readingLauncher()).toEqual({ limited: true, script: childScript() });
    expect(lines.at(-1)!.level).toBe("info");
  });

  it("B5: only the child's answer that the memory was refused turns reading on; a death of any kind, a spawn failure or no limits file fails closed", async () => {
    const throwing = (kind: ChildJob["kind"]) => {
      const { run } = child();
      return async (l: Launcher, job: ChildJob) => {
        if (job.kind === kind) throw Object.assign(new Error("spawn /bin/sh ENOENT"), { code: "ENOENT" });
        return run(l, job);
      };
    };
    const cases: Array<ReadingStart["run"]> = [
      // Killed — by the limit, or by the container's OOM killer (its SIGKILL is any other death): no evidence of which.
      child({ alloc: { how: "died" } }).run,
      // The child for step three could not be started at all.
      throwing("alloc"),
      // The limits file could not be read (the child reports none), or the step's child could not be started.
      child({ limits: answered({ ok: true, limit: null }) }).run,
      throwing("limits"),
    ];
    for (const run of cases) {
      const { log, lines } = logged();
      expect(await startReading({ ...linux, log, run })).toBe(false);
      expect(lines).toEqual([{ level: "warn", reason: expect.stringMatching(/^the limit does not work/) }]);
      expect(readingLauncher()).toBeNull();
    }
  });

  it("a child that does not start is 'failed to start', not 'limit works': off, and no later step runs", async () => {
    for (const office of [{ how: "died" } as const, { how: "timeout" } as const, answered({ ok: true, end: true }, "something else"), answered({ ok: false, code: "damaged" })]) {
      const { log, lines } = logged();
      const { run, asked } = child({ office });
      expect(await startReading({ ...linux, log, run })).toBe(false);
      expect(asked.map((j) => j.kind)).toEqual(["office"]);
      expect(lines).toEqual([{ level: "warn", reason: "the child failed to start" }]);
      expect(readingLauncher()).toBeNull();
    }
  });

  it("a limit not in force, or memory past it not refused: 'the limit does not work', off", async () => {
    for (const change of [
      { limits: answered({ ok: true, limit: null }) },
      { limits: answered({ ok: true, limit: CHILD_MEMORY_BYTES * 2 }) },
      { limits: { how: "died" } as const },
      { alloc: answered({ ok: true, reached: true }) },
      { alloc: { how: "timeout" } as const },
    ]) {
      const { log, lines } = logged();
      expect(await startReading({ ...linux, log, run: child(change).run })).toBe(false);
      expect(lines.length).toBe(1);
      expect(lines[0]!.reason).toMatch(/^the limit does not work/);
      expect(readingLauncher()).toBeNull();
    }
  });

  it("where there is no such limit (Windows, macOS): off, and no child is started", async () => {
    for (const platform of ["win32", "darwin"] as const) {
      const { log, lines } = logged();
      const { run, asked } = child();
      expect(await startReading({ platform, env: {}, log, run })).toBe(false);
      expect(asked).toEqual([]);
      expect(lines[0]!.reason).toMatch(/^the limit does not work/);
    }
  });

  it("READING_UNBOUNDED: refused in production (no child); elsewhere only the known-good job, then on without a limit", async () => {
    const { log, lines } = logged();
    const refused = child();
    expect(await startReading({ ...linux, env: { READING_UNBOUNDED: "1", NODE_ENV: "production" }, log, run: refused.run })).toBe(false);
    expect(refused.asked).toEqual([]);
    expect(lines).toEqual([{ level: "warn", reason: "READING_UNBOUNDED is refused in production" }]);
    const opted = child();
    expect(await startReading({ platform: "win32", env: { READING_UNBOUNDED: "1" }, log, run: opted.run })).toBe(true);
    expect(opted.asked.map((j) => j.kind)).toEqual(["office"]);
    expect(readingLauncher()).toEqual({ limited: false, script: childScript() });
  });

  it("with the real launcher, a wrong script path is 'failed to start'", async () => {
    const { log, lines } = logged();
    expect(await startReading({ env: { READING_UNBOUNDED: "1" }, script: path.join(dir, "a", "b", "nowhere.mjs"), log })).toBe(false);
    expect(lines).toEqual([{ level: "warn", reason: "the child failed to start" }]);
    expect(readingLauncher()).toBeNull();
  });
});
