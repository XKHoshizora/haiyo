// One machine, many lanes: the test runs share the machine by slots, one slot per test file running at once (a shard's
// worker), `capacity` of them in all — half the machine's cores (four at least): each file's Node process and the
// database's work for it take about two. A run takes as many as it runs files at once and waits, in the order runs came,
// until they are free.
//
// A slot is a folder `slot-<k>` in one folder: mkdir is the lock (only one process can make a given folder). Its holder then
// writes one owner file in it (`owner-<pid>-<nonce>`) and touches it every HEARTBEAT_MS while it runs. A slot is free again
// when its holder's process is gone or its owner file has not been touched for STALE_MS (a process id the system gave to
// another process meanwhile does not keep it: that process touches nothing; Node has no cheap way to read a process's start
// time on every system, the heartbeat stands for it), and whoever made it before the machine last started is gone too.
// Taking a dead run's slot back removes that run's own owner file, then the folder only if it is empty: a run that has
// taken the slot meanwhile has its owner file in it and keeps it. A run that made the folder and finds more than its own
// owner file in it (made, taken back and made again between its two steps) does not count it as its own. So no slot is
// ever held by two live runs.
// An empty slot folder is an older copy of the runner's (it writes no owner file): it stands for two files (OLDER_RUN) and
// is free after three hours, as before. Waiting runs each keep a ticket in `queue/` (start time, process id, slots
// needed), touched like an owner file; a run goes once the free slots cover its own need and that of every living run that
// came earlier and still waits; a small run may go past a large one only while that leaves the large one's slots free.
import { mkdirSync, readdirSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const HEARTBEAT_MS = 20_000;
const STALE_MS = 90_000;
const OLDER_RUNNER_STALE_MS = 3 * 3600_000;
/**
 * What a slot taken by an older copy of the runner stands for: two files, the share its own rule gives a run (one run per
 * four cores: four runs on sixteen). Its run of three or four shards counts short by one or two, only until every checkout
 * has this copy.
 */
const OLDER_RUN = 2;
const booted = () => Date.now() - os.uptime() * 1000;

/** The machine's slots: half its cores, four at least. */
export const machineSlots = () => Math.max(4, Math.floor(os.cpus().length / 2));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, it is just not ours to signal.
    return e?.code === "EPERM";
  }
}

const mtime = (p) => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return null;
  }
};
const entries = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return null;
  }
};
const touch = (p) => {
  try {
    const now = new Date();
    utimesSync(p, now, now);
  } catch {}
};
/** Whether a heartbeat file of process `pid` at `file` still counts: the process is there and touched it lately. */
const living = (file, pid) => {
  const at = mtime(file);
  return at !== null && at >= booted() && Date.now() - at <= STALE_MS && alive(pid);
};
const ownerPid = (name) => Number(/^owner-(\d+)-/.exec(name)?.[1]);

/**
 * What holds slot folder `dir`: `{ free: true }` when no folder; `{ held, weight }` while held — by an owner file of a
 * living run (weight 1), or empty, by an older runner (weight OLDER_RUN); `{ stale: <owner file or "">}` when its holder is
 * gone.
 */
export function slotState(dir) {
  const names = entries(dir);
  if (names === null) return { free: true };
  const made = mtime(dir);
  if (made !== null && made < booted()) return { stale: names.find((n) => n.startsWith("owner-")) ?? "" };
  const owners = names.filter((n) => n.startsWith("owner-"));
  if (owners.length === 0) return made !== null && Date.now() - made > OLDER_RUNNER_STALE_MS ? { stale: "" } : { held: true, weight: OLDER_RUN };
  if (owners.length > 1) return { held: true, weight: 1 }; // two runs between their steps: they sort it out themselves
  return living(path.join(dir, owners[0]), ownerPid(owners[0])) ? { held: true, weight: 1 } : { stale: owners[0] };
}

/** Takes back a slot whose holder is gone: removes that holder's owner file, then the folder only if nothing else is in it. */
export function reclaim(dir, staleOwner) {
  if (staleOwner) rmSync(path.join(dir, staleOwner), { force: true });
  try {
    rmdirSync(dir);
  } catch {}
}

/** Whether `dir` holds `mine` alone (else `mine` is removed, and the folder if nothing else is left: the slot is not ours). */
export function confirm(dir, mine) {
  const names = entries(dir);
  if (names !== null && names.length === 1 && names[0] === mine) return true;
  rmSync(path.join(dir, mine), { force: true });
  try {
    rmdirSync(dir);
  } catch {}
  return false;
}

/** Makes slot folder `dir` and writes `mine` in it; whether the slot is now ours. */
function claim(dir, mine) {
  try {
    mkdirSync(dir);
  } catch {
    return false;
  }
  try {
    writeFileSync(path.join(dir, mine), "", { flag: "wx" });
  } catch {
    return false; // taken back from under us before the owner file was written: not ours
  }
  return confirm(dir, mine);
}

/** The tickets of runs still waiting, oldest first, with what each needs (a ticket whose run is gone or silent is removed). */
function waiting(queue) {
  const live = [];
  for (const name of (entries(queue) ?? []).sort()) {
    const [, pid, need] = name.split("-").map(Number);
    if (!living(path.join(queue, name), pid)) rmSync(path.join(queue, name), { force: true });
    else live.push({ name, need: need > 0 ? need : 1 });
  }
  return live;
}

/**
 * Waits for `need` slots (at most `capacity`) in `folder` and takes them. Resolves with `{ slots, waitedMs, release() }`;
 * `release` gives them back (also called on exit). Rejects after `giveUpMs` (default: never). The heartbeat runs on a timer:
 * the process holding slots must not block its event loop (wait for its children with `spawn`, not `spawnSync`).
 */
export async function takeSlots(folder, { need = 1, capacity = machineSlots(), waitMs = 5000, giveUpMs = Infinity } = {}) {
  need = Math.max(1, Math.min(capacity, Math.floor(need)));
  const queue = path.join(folder, "queue");
  mkdirSync(queue, { recursive: true });
  const from = Date.now();
  const nonce = Math.random().toString(36).slice(2, 10);
  const ticket = path.join(queue, `${String(from).padStart(15, "0")}-${process.pid}-${need}-${nonce}`);
  writeFileSync(ticket, "");
  const leave = () => rmSync(ticket, { force: true });
  process.on("exit", leave);
  const mine = `owner-${process.pid}-${nonce}`;
  const give = (dirs) => {
    for (const dir of dirs) {
      rmSync(path.join(dir, mine), { force: true });
      try {
        rmdirSync(dir);
      } catch {}
    }
  };
  try {
    for (;;) {
      touch(ticket);
      const all = Array.from({ length: capacity }, (_, k) => path.join(folder, `slot-${k + 1}`));
      let used = 0;
      for (const dir of all) {
        const state = slotState(dir);
        if ("stale" in state) reclaim(dir, state.stale);
        else if (state.held) used += state.weight;
      }
      const line = waiting(queue);
      const at = line.findIndex((t) => t.name === path.basename(ticket));
      const ahead = line.slice(0, Math.max(0, at)).reduce((sum, t) => sum + t.need, 0);
      if (at >= 0 && capacity - used >= ahead + need) {
        // The lowest free ones: an older copy of the runner, which looks only at the first few, sees them taken too.
        const taken = [];
        for (const dir of all) {
          if (taken.length === need) break;
          if (claim(dir, mine)) taken.push(dir);
        }
        if (taken.length === need) {
          const beat = setInterval(() => taken.forEach((dir) => touch(path.join(dir, mine))), HEARTBEAT_MS);
          beat.unref();
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            clearInterval(beat);
            give(taken);
          };
          process.on("exit", release);
          return { slots: taken.map((d) => path.basename(d)), waitedMs: Date.now() - from, release };
        }
        give(taken); // another run took some meanwhile: try again
      } else if (at < 0) writeFileSync(ticket, ""); // (removed as silent while this process was paused: back in line)
      if (Date.now() - from > giveUpMs) throw new Error(`no test slot free in ${folder} after ${Date.now() - from} ms`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  } finally {
    leave();
  }
}
