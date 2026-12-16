// One machine, many lanes: the test runs share the machine by slots, one slot per test file running at a time (a shard's
// worker), `capacity` of them in all — half the machine's cores (four at least): each file's Node process and the database's
// work for it take about two. The slots are folders `slot-<k>` in one folder (mkdir is the lock: only one process can make a
// given folder); a run takes as many as it will run files at once, and writes its process id in each (`slot-<k>/pid`;
// inside, so it can never outlive its slot or be read as another run's), so a slot whose run ended without giving it back (killed, the machine restarted) is free at once rather
// than after hours. A slot made before the machine last started is free whoever made it. One with no process id was taken
// by an older copy of the runner, whose run is two shards of one file each: it counts as two, and is free after three hours.
// Runs waiting take slots in the order they came: each waits with a ticket in `queue/` (start time, process id, slots
// needed), and goes once the free slots cover its own need and that of every living run that came earlier and still
// waits; a small run may go past a large one only while that leaves the large one's slots free. Before this, whoever
// looked first after a run ended went next, and one run was seen waiting an hour while a dozen later ones went first.
import { mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const STALE_MS = 3 * 3600_000;
/** What a slot taken by an older copy of the runner stands for: its run's two shards, one file each. */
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

const exists = (p) => {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
};

/** Whether slot folder `dir` is held by no run any more. */
function stale(dir) {
  let made;
  try {
    made = statSync(dir).mtimeMs;
  } catch {
    return false; // gone meanwhile
  }
  if (made < booted()) return true;
  let pid = NaN;
  try {
    pid = Number(readFileSync(path.join(dir, "pid"), "utf8").trim());
  } catch {}
  if (Number.isInteger(pid) && pid > 0) return !alive(pid);
  return Date.now() - made > STALE_MS;
}

/** The tickets of runs still waiting, oldest first, with what each needs (a ticket whose run is gone is removed). */
function waiting(queue) {
  let names = [];
  try {
    names = readdirSync(queue);
  } catch {}
  const live = [];
  for (const name of names.sort()) {
    const [at, pid, need] = name.split("-").map(Number);
    if (!(at >= booted()) || !alive(pid)) rmSync(path.join(queue, name), { force: true });
    else live.push({ name, need: need > 0 ? need : 1 });
  }
  return live;
}

/**
 * Waits for `need` slots (at most `capacity`) in `folder` and takes them. Resolves with `{ slots, waitedMs, release() }`;
 * `release` gives them back (also called on exit). Rejects after `giveUpMs` (default: never).
 */
export async function takeSlots(folder, { need = 1, capacity = machineSlots(), waitMs = 5000, giveUpMs = Infinity } = {}) {
  need = Math.max(1, Math.min(capacity, Math.floor(need)));
  const queue = path.join(folder, "queue");
  mkdirSync(queue, { recursive: true });
  const from = Date.now();
  const ticket = `${String(from).padStart(15, "0")}-${process.pid}-${need}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(path.join(queue, ticket), "");
  const leave = () => rmSync(path.join(queue, ticket), { force: true });
  process.on("exit", leave);
  const give = (dirs) => {
    for (const dir of dirs) {
      try {
        rmSync(path.join(dir, "pid"), { force: true });
        rmdirSync(dir);
      } catch {}
    }
  };
  try {
    for (;;) {
      const all = Array.from({ length: capacity }, (_, k) => path.join(folder, `slot-${k + 1}`));
      for (const dir of all) if (exists(dir) && stale(dir)) give([dir]);
      const used = all.filter(exists).reduce((n, dir) => n + (exists(path.join(dir, "pid")) ? 1 : OLDER_RUN), 0);
      const line = waiting(queue);
      const at = line.findIndex((t) => t.name === ticket);
      const ahead = line.slice(0, Math.max(0, at)).reduce((n, t) => n + t.need, 0);
      if (at >= 0 && capacity - used >= ahead + need) {
        // The lowest free ones: an older copy of the runner, which looks only at the first few, sees them taken too.
        const taken = [];
        for (const dir of all.filter((d) => !exists(d))) {
          if (taken.length === need) break;
          try {
            mkdirSync(dir);
          } catch {
            continue;
          }
          writeFileSync(path.join(dir, "pid"), String(process.pid));
          taken.push(dir);
        }
        if (taken.length === need) {
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            give(taken);
          };
          process.on("exit", release);
          return { slots: taken.map((d) => path.basename(d)), waitedMs: Date.now() - from, release };
        }
        give(taken); // another run took some meanwhile: try again
      }
      if (Date.now() - from > giveUpMs) throw new Error(`no test slot free in ${folder} after ${Date.now() - from} ms`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  } finally {
    leave();
  }
}
