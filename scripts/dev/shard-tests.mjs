// Development tool: run a checkout's service tests split over several test databases at once.
// Run FROM the checkout's app/service folder:  node <this file> [-n 3] [-w 2] [--tag s] [--keep] [vitest args / test files...]
// Shard i of n runs the local `vitest run --shard=i/n <args>` against database "<that checkout's test db>_<tag><i>" (made if
// absent; --tag picks another set, 1-4 lowercase letters, default "s"). Within a shard, -w workers (default 2) run files side
// by side, each on a copy of the shard's database of its own (tests/helpers/global-setup.ts); shards split the files by
// measured time (tests/helpers/sequencer.ts). When the run is over its databases are dropped — the shards' and the workers'
// copies — unless --keep is given: exactly the databases this run made, by name (a database that was there before it,
// kept by an earlier --keep, is used and left). Only test databases are ever used (scripts/dev/test-databases.mjs).
// The machine is shared by slots, one per test file running at once (half its cores; scripts/dev/test-slots.mjs): a run
// takes as many as it runs files at once (shards × workers, fewer when it names fewer files) and waits, in the order runs
// came, until they are free. The slots are folders in <OS temp dir>/haiyo-test-slots (HAIYO_TEST_SLOTS names another
// folder), shared by every checkout on the machine.
// Reads ./.env itself and prints nothing from it. Output of each shard goes to ./.shard-<i>.log; a summary is printed.
import { createWriteStream, existsSync, readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { databasesToDrop, shardCommand } from "./shard-command.mjs";
import { isTestDatabaseName } from "./test-databases.mjs";
import { takeSlots } from "./test-slots.mjs";
const args = process.argv.slice(2);
let n = 3, workers = 2, tag = "s", keep = false;
for (;;) {
  if (args[0] === "-n") { n = Number(args[1]); args.splice(0, 2); }
  else if (args[0] === "-w") { workers = Number(args[1]); args.splice(0, 2); }
  else if (args[0] === "--tag") { tag = String(args[1] ?? ""); args.splice(0, 2); }
  else if (args[0] === "--keep") { keep = true; args.splice(0, 1); }
  else break;
}
// ("w" would name a shard's database as a plain run names its workers' copies: <db>_w1.)
if (!/^[a-z]{1,4}$/.test(tag) || tag === "w") { console.error("--tag takes 1-4 lowercase letters, not \"w\""); process.exit(2); }
if (!(n >= 2 && n <= 4) || !(workers >= 1 && workers <= 4)) { console.error("usage: shard-tests.mjs [-n 2..4] [-w 1..4] [--tag x] [--keep] [vitest args]"); process.exit(2); }
// A worker count given to vitest itself wins.
if (!args.some((a) => /^--(maxWorkers|no-file-parallelism|fileParallelism)\b/.test(a))) args.unshift(`--maxWorkers=${workers}`);
const cwd = process.cwd();
const require = createRequire(path.join(cwd, "package.json"));
const vitest = path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs");
// The environment first, else ./.env (as the browser suite: app/web/e2e/support/env.mjs).
const named = process.env.TEST_DATABASE_URL
  || readFileSync(path.join(cwd, ".env"), "utf8").split(/\r?\n/).find((l) => l.startsWith("TEST_DATABASE_URL="))?.slice("TEST_DATABASE_URL=".length);
if (!named) { console.error("TEST_DATABASE_URL is neither set nor in ./.env (run from app/service)"); process.exit(2); }
const base = new URL(named.trim().replace(/^["']|["']$/g, ""));
const baseName = decodeURIComponent(base.pathname.replace(/^\/+/, ""));
const { Client } = require("pg");
const admin = new URL(base); admin.pathname = "/postgres";
const onServer = async (fn) => { const c = new Client({ connectionString: admin.toString() }); await c.connect(); try { return await fn(c); } finally { await c.end(); } };
const q = (name) => `"${name.replace(/"/g, '""')}"`;
const names = Array.from({ length: n }, (_, k) => `${baseName}_${tag}${k + 1}`);
for (const name of [baseName, ...names]) if (!isTestDatabaseName(name)) { console.error(`"${name}" is not a test database name (it needs "test" as one of its parts between underscores, at most 63 bytes)`); process.exit(2); }
const urls = names.map((name) => { const u = new URL(base); u.pathname = "/" + encodeURIComponent(name); return u.toString(); });
// Files at once: each shard's workers, or as many files as the run names when it names fewer (vitest starts no idle worker).
const perShard = Number(args.find((a) => a.startsWith("--maxWorkers="))?.slice(13)) || 1;
const positional = args.filter((a) => !a.startsWith("-"));
const files = positional.length > 0 && positional.every((a) => existsSync(path.join(cwd, a))) ? positional.length : Infinity;
const need = Math.min(n * perShard, files);
const slot = await takeSlots(process.env.HAIYO_TEST_SLOTS?.trim() || path.join(os.tmpdir(), "haiyo-test-slots"), { need });
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { slot.release(); process.exit(130); });
if (slot.waitedMs > 6000) console.log(`(waited ${Math.round(slot.waitedMs / 1000)} s for a test slot)`);
// Made once the slot is ours: a database made while waiting would sit there, empty, for as long as the wait. What the run
// makes is written down (`made`, and each shard's file the global setup adds its workers' copies to) and dropped at its end.
const made = [];
const madeFiles = names.map((_, k) => path.join(os.tmpdir(), `haiyo-test-made-${process.pid}-${k + 1}.txt`));
await onServer(async (c) => {
  for (const name of names) {
    const has = await c.query("select 1 from pg_database where datname = $1", [name]);
    if (has.rowCount === 0) { await c.query(`create database ${q(name)}`); made.push(name); }
  }
});
const started = Date.now();
const results = await Promise.all(urls.map((url, k) => new Promise((resolve) => {
  const i = k + 1, log = createWriteStream(path.join(cwd, `.shard-${i}.log`));
  const p = spawn(...shardCommand(vitest, i, n, args), { cwd, env: { ...process.env, TEST_DATABASE_URL: url, HAIYO_TEST_MADE: madeFiles[k] } });
  let tail = "";
  const on = (d) => { log.write(d); tail = (tail + d).slice(-4000); };
  p.stdout.on("data", on); p.stderr.on("data", on);
  p.on("close", (code) => { log.end(); resolve({ i, code, tail }); });
})));
const wall = Math.round((Date.now() - started) / 1000);
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
for (const r of results) {
  const t = strip(r.tail).split(/\r?\n/).filter((l) => /Test Files|Tests |FAIL|failed/.test(l)).slice(-6).join("\n  ");
  console.log(`shard ${r.i}/${n}: exit ${r.code}\n  ${t}`);
}
console.log(`wall time ${wall} s (${n} shards, ${args.find((a) => a.startsWith("--maxWorkers="))?.slice(13) ?? "vitest's"} workers each); full logs: .shard-<i>.log`);
for (const file of madeFiles) {
  try { made.push(...readFileSync(file, "utf8").split(/\r?\n/)); } catch {}
  rmSync(file, { force: true });
}
const mine = databasesToDrop(made, isTestDatabaseName);
if (keep) console.log(`databases kept (--keep): ${names.join(", ")} and their workers' copies`);
else if (mine.length > 0) {
  // All at once: each drop asks the server for a checkpoint, and drops that ask together share one. Before the slot is
  // given back, so that no run that comes next with the same names can have its databases dropped under it.
  const t0 = Date.now();
  const failed = [];
  await Promise.all(mine.map((name) => onServer((d) => d.query(`drop database if exists ${q(name)} with (force)`)).catch(() => failed.push(name))));
  if (failed.length) console.log(`could not drop: ${failed.join(", ")}`);
  console.log(`dropped the ${mine.length - failed.length} test databases this run made in ${Math.round((Date.now() - t0) / 1000)} s (--keep keeps them)`);
}
slot.release();
process.exit(results.some((r) => r.code !== 0) ? 1 : 0);
