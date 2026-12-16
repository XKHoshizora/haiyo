import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { confirm, reclaim, slotState, takeSlots } from "./test-slots.mjs";

const fresh = () => mkdtempSync(path.join(os.tmpdir(), "slots-test-"));
// A process id no process has: far above what the system hands out.
const GONE = 2 ** 30 + 12345;
const ago = (ms) => new Date(Date.now() - ms);
/** Slot k held by `pid` (an owner file), or by an older runner (an empty folder) when no pid is given. */
const held = (dir, k, pid, touchedAgoMs = 0) => {
  mkdirSync(path.join(dir, `slot-${k}`));
  if (pid === undefined) return;
  const owner = path.join(dir, `slot-${k}`, `owner-${pid}-held${k}`);
  writeFileSync(owner, "");
  utimesSync(owner, ago(touchedAgoMs), ago(touchedAgoMs));
};
const waiter = (dir, need, pid = process.pid, startedAgoMs = 60_000, touchedAgoMs = 0) => {
  mkdirSync(path.join(dir, "queue"), { recursive: true });
  const ticket = path.join(dir, "queue", `${String(Date.now() - startedAgoMs).padStart(15, "0")}-${pid}-${need}-early`);
  writeFileSync(ticket, "");
  utimesSync(ticket, ago(touchedAgoMs), ago(touchedAgoMs));
};
const quick = { waitMs: 10, giveUpMs: 300 };

test("a run takes as many slots as it runs files at once, and gives them all back", async () => {
  const dir = fresh();
  try {
    const run = await takeSlots(dir, { need: 3, capacity: 8 });
    assert.deepEqual(run.slots, ["slot-1", "slot-2", "slot-3"]);
    assert.equal(readdirSync(path.join(dir, "slot-1")).length, 1);
    run.release();
    for (const k of [1, 2, 3]) assert.ok(!existsSync(path.join(dir, `slot-${k}`)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run waits while the machine's slots are taken; an older runner's slot counts as two files", async () => {
  const dir = fresh();
  try {
    held(dir, 1);
    held(dir, 2);
    held(dir, 3); // three older runs: 6 slots of 8
    await assert.rejects(takeSlots(dir, { need: 3, capacity: 8, ...quick }), /no test slot/);
    const run = await takeSlots(dir, { need: 2, capacity: 8, ...quick });
    run.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a slot is free again when its run's process is gone, when its run stopped touching it (its process id now another's), or when it was taken before the machine last started", async () => {
  const dir = fresh();
  try {
    held(dir, 1, GONE);
    held(dir, 2, process.pid, 5 * 60_000); // alive, but silent for five minutes: another process has that id now
    const before = new Date(Date.now() - os.uptime() * 1000 - 60_000);
    held(dir, 3, process.pid);
    utimesSync(path.join(dir, "slot-3"), before, before);
    held(dir, 4);
    utimesSync(path.join(dir, "slot-4"), before, before);
    const run = await takeSlots(dir, { need: 4, capacity: 4, ...quick });
    run.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a slot taken by a living run is never given to another: taking back a dead run's slot leaves alone what a run has taken meanwhile", () => {
  const dir = fresh();
  try {
    held(dir, 1, GONE);
    const slot = path.join(dir, "slot-1");
    const state = slotState(slot);
    assert.deepEqual(state, { stale: `owner-${GONE}-held1` });
    // Meanwhile another run took the dead run's slot back and took it itself.
    rmSync(slot, { recursive: true });
    held(dir, 1, process.pid);
    reclaim(slot, state.stale);
    assert.deepEqual(readdirSync(slot), [`owner-${process.pid}-held1`]);
    assert.deepEqual(slotState(slot), { held: true, weight: 1 });
    // A run whose new folder was taken back and made again by another before it wrote its owner file finds two: not its own.
    writeFileSync(path.join(slot, "owner-1-late"), "");
    assert.equal(confirm(slot, "owner-1-late"), false);
    assert.deepEqual(readdirSync(slot), [`owner-${process.pid}-held1`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs go in the order they came: a later run passes an earlier one still waiting only while that leaves the earlier one's slots free", async () => {
  const dir = fresh();
  try {
    held(dir, 1, process.pid);
    held(dir, 2, process.pid); // 2 of 6 in use: 4 free
    waiter(dir, 3); // an earlier run (alive: this process, and touching its ticket) waits for 3
    await assert.rejects(takeSlots(dir, { need: 2, capacity: 6, ...quick }), /no test slot/);
    const small = await takeSlots(dir, { need: 1, capacity: 6, ...quick });
    small.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a ticket whose run is gone, or that nobody has touched for minutes (its process id now another's, even this run's own), holds nobody up", async () => {
  const dir = fresh();
  try {
    held(dir, 1, process.pid);
    held(dir, 2, process.pid);
    waiter(dir, 3, GONE);
    waiter(dir, 4, process.pid, 10 * 60_000, 5 * 60_000);
    const run = await takeSlots(dir, { need: 4, capacity: 6, ...quick });
    run.release();
    assert.deepEqual(readdirSync(path.join(dir, "queue")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
