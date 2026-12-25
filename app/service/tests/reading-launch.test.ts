import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BLOB_READ_TIMEOUT_MS } from "../src/agents/context.ts";
import { docx, encode, pptx, shape, xlsx } from "./fixtures/reading/make.ts";
import { KNOWN_GOOD_TEXT, notStarted, readingLauncher, startReading, type ReadingStart } from "../src/attachments/reading/gate.ts";
import {
  CHILD_DEADLINE_MS,
  CHILD_MEMORY_BYTES,
  callsWaiting,
  childCommand,
  childOptions,
  childrenStarted,
  childScript,
  extract,
  LIMIT_LINE,
  runChild,
  takeSlot,
  takePreviewSlot,
  WAITING_MAX,
  type ChildJob,
  type ChildOutcome,
  type Launcher,
} from "../src/attachments/reading/launch.ts";

/**
 * The reading child and the start-up check (design 2026-12-09 §3, T1). The OS limit itself (`ulimit -d` under `sh` in the production
 * image) cannot run on the machine these tests usually run on (Windows): the check's three steps are tested here with injected
 * answers, the launcher's command line as data, and everything else — the empty environment, the deadline, abort, the output cap, a
 * script that does not exist, the real child's start — with real child processes. On Linux the whole check also runs for real.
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
  it("a child that dies after its answer's header leaves no page to read", async () => {
    // A pipe closing gives us the bytes written so far. The first line can be complete even when the rest of the page
    // was cut short, so the very same bytes are an answer only from the child that finished writing them.
    const write = 'process.stdout.write(JSON.stringify({ ok: true }) + "\\n" + "x");';
    const whole = script("whole.mjs", write);
    const part = script("part.mjs", write + "process.exitCode = 3;");
    expect((await runChild(unbounded(whole), { kind: "limits" }, Buffer.alloc(0), never())).how).toBe("answered");
    expect(await runChild(unbounded(part), { kind: "limits" }, Buffer.alloc(0), never())).toEqual({ how: "died", why: "exit 3" });
  });

  it("under the limit: sh sets writable memory, CPU time and no file writes, then becomes node with its heap ceiling and permission flags", () => {
    // RLIMIT_DATA, not RLIMIT_AS: node reserves near 1 GiB of address space before the child's first line, so under `ulimit -v`
    // at 1 GiB it does not start (the acceptance site's "the child failed to start"). A limit the shell cannot set
    // exits 125, which Node never uses, so the start-up check can tell it apart.
    expect(LIMIT_LINE).toBe(`ulimit -d ${1024 * 1024} && ulimit -t 20 && ulimit -f 0 || exit 125; exec "$0" "$@"`);
    expect(LIMIT_LINE).not.toMatch(/ulimit -v/);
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

  it("output past 64 KB, no header, a header that is not an object, or no script: died, and how it ended is said", async () => {
    const loud = script("loud.mjs", 'process.stdout.write(JSON.stringify({ ok: true, end: true }) + "\\n" + "x".repeat(100_000), () => process.exit(0));');
    expect(await runChild(unbounded(loud), { kind: "limits" }, Buffer.alloc(0), never())).toEqual({ how: "died", why: "too much output" });
    const mute = script("mute.mjs", "process.exit(3);");
    expect(await runChild(unbounded(mute), { kind: "limits" }, Buffer.alloc(0), never())).toEqual({ how: "died", why: "exit 3" });
    const quiet = script("quiet.mjs", "process.exit(0);");
    expect(await runChild(unbounded(quiet), { kind: "limits" }, Buffer.alloc(0), never())).toEqual({ how: "died", why: "no header" });
    const list = script("list.mjs", 'process.stdout.write("[1]\\nx", () => process.exit(0));');
    expect(await runChild(unbounded(list), { kind: "limits" }, Buffer.alloc(0), never())).toEqual({ how: "died", why: "a header that is not an object" });
    const prose = script("prose.mjs", 'process.stdout.write("hello\\n", () => process.exit(0));');
    expect(await runChild(unbounded(prose), { kind: "limits" }, Buffer.alloc(0), never())).toEqual({ how: "died", why: "a header that is not JSON" });
    // A script that is not there: node's own "cannot find module" exit.
    expect(await runChild(unbounded(path.join(dir, "a", "b", "missing.mjs")), { kind: "limits" }, Buffer.alloc(64 * 1024), never())).toEqual({ how: "died", why: "exit 1" });
  });

  it("the real child, when its readers do not load, answers 'load' with the error's code alone", async () => {
    // child.ts alone, without the modules beside it: its readers cannot be found.
    const lone = script("lone-child.ts", readFileSync(childScript(), "utf8"));
    const got = await runChild(unbounded(lone), { kind: "limits" }, Buffer.alloc(0), never());
    expect(got.how).toBe("answered");
    const header = (got as { header: Record<string, unknown> }).header;
    expect({ ok: header.ok, code: header.code, error: header.error }).toEqual({ ok: false, code: "load", error: "ERR_MODULE_NOT_FOUND" });
  });
});

describe("one child at a time", () => {
  it("an Agent stops a preview, takes its place on release and leaves four places for other Agents", async () => {
    let stops = 0;
    const preview = (await takePreviewSlot(new AbortController().signal, () => stops++))!;
    // A second file sent with the first waits for it — until an Agent's read arrives.
    const second = takePreviewSlot(new AbortController().signal, () => {});
    let handed = false;
    const first = takeSlot(never()).then((s) => {
      handed = true;
      return s!;
    });
    const waiting = Array.from({ length: WAITING_MAX }, () => takeSlot(never()));
    expect(await takeSlot(never())).toBeNull();
    expect([stops, handed, callsWaiting()]).toEqual([1, false, WAITING_MAX]);
    expect(await second).toBeNull();
    expect(await takePreviewSlot(new AbortController().signal, () => {})).toBeNull();
    preview.release();
    const next = await first;
    expect(await takePreviewSlot(new AbortController().signal, () => {})).toBeNull();
    next.release();
    for (const call of waiting) (await call)!.release();
    (await takePreviewSlot(new AbortController().signal, () => {}))!.release();
  });

  it("files sent together get their previews one after another, and one that gives up while it waits leaves the line", async () => {
    const first = (await takePreviewSlot(new AbortController().signal, () => {}))!;
    const order: number[] = [];
    const leaving = new AbortController();
    const left = takePreviewSlot(leaving.signal, () => {});
    const waiting = [2, 3].map((k) => takePreviewSlot(new AbortController().signal, () => {}).then((s) => (order.push(k), s!)));
    leaving.abort("slow");
    expect(await left).toBeNull();
    first.release();
    const second = await waiting[0]!;
    expect([order, second.waited]).toEqual([[2], true]);
    second.release();
    (await waiting[1]!).release();
    expect(order).toEqual([2, 3]);
    // The slot is free again: an Agent's read takes it at once.
    const agent = (await takeSlot(never()))!;
    expect(agent.waited).toBe(false);
    expect(await takePreviewSlot(new AbortController().signal, () => {})).toBeNull();
    agent.release();
  });

  it("an upload's preview stops a person's view that is running and goes before the views that wait", async () => {
    const sig = () => new AbortController().signal;
    let stops = 0;
    const view = (await takePreviewSlot(sig(), () => stops++, true))!;
    const order: string[] = [];
    const waitingView = takePreviewSlot(sig(), () => {}, true).then((s) => (order.push("view"), s!));
    const preview = takePreviewSlot(sig(), () => {}).then((s) => (order.push("preview"), s!));
    expect(stops).toBe(1);
    // A second preview does not stop it twice, and waits behind the first one, still before the view.
    const second = takePreviewSlot(sig(), () => {}).then((s) => (order.push("preview 2"), s!));
    expect(stops).toBe(1);
    view.release();
    (await preview).release();
    (await second).release();
    (await waitingView).release();
    expect(order).toEqual(["preview", "preview 2", "view"]);
    // A view never stops a preview: it waits.
    const running = (await takePreviewSlot(sig(), () => stops++))!;
    const after = takePreviewSlot(sig(), () => {}, true);
    expect(stops).toBe(1);
    running.release();
    (await after)!.release();
  });

  it("a view waits behind an Agent's read, and five Agents are admitted exactly as when no view waits", async () => {
    /** What six Agents' calls meet, one after another, beside `views` waiting views, and the order everybody gets the reader in. */
    const played = async (views: number) => {
      const order: string[] = [];
      const running = (await takeSlot(never()))!;
      const waitingViews = Array.from({ length: views }, (_, k) => takePreviewSlot(never(), () => {}, true).then((s) => (order.push(`view ${k + 1}`), s)));
      const agents = Array.from({ length: WAITING_MAX }, (_, k) => takeSlot(never()).then((s) => (order.push(`agent ${k + 2}`), s!)));
      const counted = callsWaiting();
      const sixth = await takeSlot(never());
      running.release();
      for (const a of agents) (await a).release();
      for (const v of waitingViews) {
        const slot = await v;
        expect(slot?.waited).toBe(true);
        slot!.release();
      }
      return { first: running.waited, counted, sixth, order };
    };
    const alone = await played(0);
    expect(alone).toEqual({ first: false, counted: WAITING_MAX, sixth: null, order: ["agent 2", "agent 3", "agent 4", "agent 5"] });
    const beside = await played(3);
    expect(beside).toEqual({ ...alone, order: [...alone.order, "view 1", "view 2", "view 3"] });
  });

  it("a view that waits behind an Agent leaves at its own deadline; an upload's preview still never waits behind one", async () => {
    const agent = (await takeSlot(never()))!;
    const late = new AbortController();
    const view = takePreviewSlot(late.signal, () => {}, true);
    expect(await takePreviewSlot(never(), () => {})).toBeNull();
    late.abort("slow");
    expect(await view).toBeNull();
    // A view that waited behind an upload's preview goes on waiting when an Agent comes; the previews that waited are gone.
    agent.release();
    const preview = (await takePreviewSlot(never(), () => {}))!;
    const [upload, waiting] = [takePreviewSlot(never(), () => {}), takePreviewSlot(never(), () => {}, true)];
    const next = takeSlot(never());
    expect(await upload).toBeNull();
    preview.release();
    (await next)!.release();
    (await waiting)!.release();
    // Free again: taken at once.
    const again = (await takeSlot(never()))!;
    expect(again.waited).toBe(false);
    again.release();
  });

  it("an Agent that gives up while the preview stops leaves its place to the next one", async () => {
    const preview = (await takePreviewSlot(new AbortController().signal, () => {}))!;
    const ac = new AbortController();
    const first = takeSlot(ac.signal);
    const second = takeSlot(never());
    ac.abort(new Error("gone"));
    await expect(first).rejects.toThrow("gone");
    expect(callsWaiting()).toBe(0);
    expect(await takePreviewSlot(new AbortController().signal, () => {})).toBeNull();
    preview.release();
    (await second)!.release();
  });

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

describe("the format the child read", () => {
  it("the real child names each format even when the first page ends early", async () => {
    const files = {
      docx: docx("<w:p><w:r><w:t>标题</w:t></w:r></w:p>"),
      xlsx: xlsx({ sheets: [{ name: "表", xml: '<sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData>' }] }),
      pptx: pptx([shape(["标题", "正文"])]),
      text: encode("春节期间，很多人会回家和家人团聚。这个问题我们下周再讨论，先把方案写清楚。图书馆周末开放时间延长到晚上九点。", "gb18030"),
    };
    for (const [kind, bytes] of Object.entries(files)) {
      const job: ChildJob = kind === "text" ? { kind: "text", from: 0, chars: 1, complete: true } : { kind: "office", from: 0, chars: 1 };
      expect(await extract(unbounded(childScript()), job, bytes, never())).toMatchObject({ ok: true, kind, end: false });
    }
  });

  it("says that an Office file holds pictures or charts, wherever its page ends; one without them, and a text, say nothing of it", async () => {
    const one = (name: string) => ({ name, data: "x" });
    const read = async (bytes: Buffer) => {
      const got = await extract(unbounded(childScript()), { kind: "office", from: 0, chars: 1 }, bytes, never());
      return got.ok ? got.pictures : got.code;
    };
    const body = "<w:p><w:r><w:t>标题</w:t></w:r></w:p>";
    expect(await read(docx(body))).toBeUndefined();
    // (A part named like a picture's folder elsewhere is none of the document's.)
    expect(await read(docx(body, [one("docProps/thumbnail.jpeg"), one("custom/media/a.png")]))).toBeUndefined();
    expect(await read(docx(body, [one("word/media/image1.png")]))).toBe(true);
    expect(await read(docx(body, [one("word/charts/chart1.xml")]))).toBe(true);
    expect(await read(pptx([shape(["标题"])], [one("ppt/media/image1.jpeg")]))).toBe(true);
    expect(await read(xlsx({ sheets: [{ name: "表", xml: "<sheetData/>" }], extra: [one("xl/charts/chart1.xml")] }))).toBe(true);
  });

  it("a missing, unknown or mismatched format cannot pass for a page", async () => {
    for (const kind of [undefined, "zip", "text"]) {
      const header = JSON.stringify({ ok: true, kind, end: true });
      const file = script("kind.mjs", `process.stdout.write(${JSON.stringify(header + "\nhello")});`);
      expect(await extract(unbounded(file), { kind: "office", from: 0, chars: 10 }, Buffer.alloc(0), never())).toEqual({ ok: false, code: "failed" });
    }
  });

  it("Markdown is only what a person's view asked for: a read of an Agent's never gets it", async () => {
    const bytes = docx("<w:p><w:r><w:t>标题</w:t></w:r></w:p>");
    const job = { kind: "office", from: 0, chars: 10 } as const;
    expect(await extract(unbounded(childScript()), { ...job, view: true }, bytes, never())).toMatchObject({ ok: true, kind: "markdown" });
    expect(await extract(unbounded(childScript()), job, bytes, never())).toMatchObject({ ok: true, kind: "docx" });
    const file = script("markdown.mjs", `process.stdout.write(${JSON.stringify(`${JSON.stringify({ ok: true, kind: "markdown", end: true })}\nhello`)});`);
    expect(await extract(unbounded(file), { ...job, view: true }, Buffer.alloc(0), never())).toMatchObject({ ok: true, kind: "markdown" });
    for (const other of [job, { kind: "text", from: 0, chars: 10, complete: true }] as ChildJob[]) {
      expect(await extract(unbounded(file), other, Buffer.alloc(0), never())).toEqual({ ok: false, code: "failed" });
    }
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
      child({ alloc: { how: "died", why: "signal SIGKILL" } }).run,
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

  it("a child that does not start is 'failed to start', not 'limit works' — and the log says which part failed: off, no later step runs", async () => {
    const cases: Array<[ChildOutcome, string]> = [
      [{ how: "died", why: "spawn ENOENT" }, "sh could not be started (ENOENT)"],
      [{ how: "died", why: "exit 125" }, "sh could not set the limits (exit 125)"],
      [{ how: "died", why: "exit 127" }, "sh could not run node (exit 127)"],
      [{ how: "died", why: "exit 9" }, "node refused its flags (exit 9)"],
      // V8 aborts when it cannot reserve its memory (what `ulimit -v` at 1 GiB did); a kill from outside is a signal too.
      [{ how: "died", why: "signal SIGABRT" }, "node ended on SIGABRT before it answered"],
      [{ how: "died", why: "exit 1" }, "it ended before it answered (exit 1)"],
      [answered({ ok: false, code: "load", error: "ERR_ACCESS_DENIED" }), "its code did not load (ERR_ACCESS_DENIED)"],
      [answered({ ok: false, code: "load", error: "/app/x is not allowed" }), "its code did not load (error)"],
      [{ how: "timeout" }, "it did not answer in time"],
      [answered({ ok: true, end: true }, "something else"), "it answered, but not the known-good file's text"],
      [answered({ ok: false, code: "damaged" }), "it answered, but not the known-good file's text"],
    ];
    for (const [office, why] of cases) {
      const { log, lines } = logged();
      const { run, asked } = child({ office });
      expect(await startReading({ ...linux, log, run })).toBe(false);
      expect(asked.map((j) => j.kind)).toEqual(["office"]);
      expect(lines).toEqual([{ level: "warn", reason: `the child failed to start: ${why}` }]);
      expect(readingLauncher()).toBeNull();
    }
    // Not limited (READING_UNBOUNDED), the program that could not start is node itself, and 125–127 are only statuses.
    expect(notStarted({ how: "died", why: "spawn EACCES" }, false)).toBe("node could not be started (EACCES)");
    expect(notStarted({ how: "died", why: "exit 125" }, false)).toBe("it ended before it answered (exit 125)");
  });

  it.skipIf(process.platform === "linux")("with the real launcher where there is no /bin/sh: 'sh could not be started (ENOENT)'", async () => {
    const { log, lines } = logged();
    expect(await startReading({ platform: "linux", env: {}, log })).toBe(false);
    expect(lines).toEqual([{ level: "warn", reason: "the child failed to start: sh could not be started (ENOENT)" }]);
  });

  it.runIf(process.platform === "linux")("on Linux, the real check passes: the child starts under the data limit, reports it, and is refused memory past it", async () => {
    const { log, lines } = logged();
    // (The line says which step failed, if one did.)
    expect({ on: await startReading({ platform: "linux", env: {}, log }), lines }).toEqual({ on: true, lines: [expect.objectContaining({ level: "info" })] });
    expect(readingLauncher()).toEqual({ limited: true, script: childScript() });
  }, 60_000);

  it("a limit not in force, or memory past it not refused: 'the limit does not work', off", async () => {
    for (const change of [
      { limits: answered({ ok: true, limit: null }) },
      { limits: answered({ ok: true, limit: CHILD_MEMORY_BYTES * 2 }) },
      { limits: { how: "died", why: "exit 1" } as const },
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

  it("with the real launcher, a wrong script path is 'failed to start', named by the entry's file name alone (no child)", async () => {
    const { log, lines } = logged();
    const before = childrenStarted();
    expect(await startReading({ env: { READING_UNBOUNDED: "1" }, script: path.join(dir, "a", "b", "nowhere.mjs"), log })).toBe(false);
    expect(childrenStarted()).toBe(before);
    expect(lines).toEqual([{ level: "warn", reason: "the child failed to start: its entry file is not there (nowhere.mjs)" }]);
    expect(readingLauncher()).toBeNull();
  });
});
