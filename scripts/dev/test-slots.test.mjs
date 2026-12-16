import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { takeSlots } from "./test-slots.mjs";

const fresh = () => mkdtempSync(path.join(os.tmpdir(), "slots-test-"));
// A process id no process has: far above what the system hands out.
const GONE = 2 ** 30 + 12345;
const held = (dir, k, pid) => {
  mkdirSync(path.join(dir, `slot-${k}`));
  if (pid !== undefined) writeFileSync(path.join(dir, `slot-${k}`, "pid"), String(pid));
};
const waiter = (dir, need, pid = process.pid, agoMs = 60_000) => {
  mkdirSync(path.join(dir, "queue"), { recursive: true });
  writeFileSync(path.join(dir, "queue", `${String(Date.now() - agoMs).padStart(15, "0")}-${pid}-${need}-early`), "");
};
const quick = { waitMs: 10, giveUpMs: 300 };

test("a run takes as many slots as it runs files at once, and gives them all back", async () => {
  const dir = fresh();
  try {
    const run = await takeSlots(dir, { need: 3, capacity: 8 });
    assert.deepEqual(run.slots, ["slot-1", "slot-2", "slot-3"]);
    run.release();
    for (const k of [1, 2, 3]) assert.ok(!existsSync(path.join(dir, `slot-${k}`)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run waits while the machine's slots are taken; an older runner's slot counts as its two shards", async () => {
  const dir = fresh();
  try {
    for (const k of [1, 2, 3]) held(dir, k); // three older runs: 6 slots of 8
    await assert.rejects(takeSlots(dir, { need: 3, capacity: 8, ...quick }), /no test slot/);
    const run = await takeSlots(dir, { need: 2, capacity: 8, ...quick });
    run.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slots whose run has ended without giving them back (its process gone), or taken before the machine last started, are free at once", async () => {
  const dir = fresh();
  try {
    for (const k of [1, 2, 3, 4]) held(dir, k, GONE);
    const before = (Date.now() - os.uptime() * 1000 - 60_000) / 1000;
    for (const k of [5, 6]) {
      held(dir, k);
      utimesSync(path.join(dir, `slot-${k}`), before, before);
    }
    const run = await takeSlots(dir, { need: 6, capacity: 6, ...quick });
    run.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs go in the order they came: a later run passes an earlier one still waiting only while that leaves the earlier one's slots free", async () => {
  const dir = fresh();
  try {
    held(dir, 1, process.pid);
    held(dir, 2, process.pid); // 2 of 6 in use: 4 free
    waiter(dir, 3); // an earlier run (alive: this process) waits for 3
    await assert.rejects(takeSlots(dir, { need: 2, capacity: 6, ...quick }), /no test slot/);
    const small = await takeSlots(dir, { need: 1, capacity: 6, ...quick });
    small.release();
    // A waiter whose process is gone holds nobody up.
    rmSync(path.join(dir, "queue"), { recursive: true });
    waiter(dir, 3, GONE);
    const run = await takeSlots(dir, { need: 4, capacity: 6, ...quick });
    run.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
