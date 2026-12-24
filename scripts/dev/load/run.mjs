// What gives way first with a few hundred people: an evening of simulated people against the real service, on this machine.
//
//   node scripts/dev/load/run.mjs --people 200 --online 60 [--minutes 4] [--seed 1] [--out result.json]
//
// It makes a throwaway database of its own beside the test database (database.mjs: runs side by side do not touch each other's), writes a
// world into it (world.mjs, seed.mjs), starts the service as the browser suite does (one process, its own number of connections and 16 replies
// at once) with a model and a judgement model of its own (stubs.mjs), lets people in one after another, plays the evening (evening.mjs,
// client.mjs: the web client's own engine), has the service say goodbye to every page at the same moment as a deploy does, and writes what it
// measured: one JSON (--out) and a short table — times, and how many statements a sync, a message and a read marker ask (counts.mjs), which
// do not depend on how busy the machine is. The same seed plays the same people. The service is measured from inside by measure.mjs. No message text, name
// or address of anybody is in the output.
//
// `--world <name>` keeps the written world as a database of its own and plays on a copy of it, so that a run before a change and one after
// it start from the same rows (and the second need not write them again); `--forget <name>` drops it and does nothing else.
//
// `--no-disk` plays on a database whose commits are not waited for until they are on the disk (withoutDiskWaits, database.mjs says when);
// `--profile <folder>` writes where the service's processor time went, one .cpuprofile for each part of the evening.
//
// It leaves nothing else behind: the service, the stubs, the files and the database go when it ends, however it ends — and a database a killed
// run left goes when the next run begins. It stops early when the machine stays short of memory (MEMORY_FLOOR).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { agent as connections } from "./client.mjs";
import { bareEnv, Databases, migrate, ROOT, SERVICE, TSX, withoutAddress } from "./database.mjs";
import { Evening, Ledger } from "./evening.mjs";
import { MODEL_ID, seed as writeWorld } from "./seed.mjs";
import { cameBackLine, percentiles, slowestOf, tableOf } from "./stats.mjs";
import { startStubs } from "./stubs.mjs";
import { sizeOf, worldOf } from "./world.mjs";

/** People come one after another over this long. */
const ARRIVING_MS = 45_000;
/** After everybody was cut off: how long they are waited for at most, and how long the service is watched once they are back. */
const BACK_MOST_MS = 180_000;
const BACK_MS = 30_000;
/** A run does not start with less memory free than this, and ends when it stays below it for SHORT_MS (other work comes and goes) or at half of it. */
const MEMORY_FLOOR = 2 * 2 ** 30;
const SHORT_MS = 20_000;

const { values } = parseArgs({
  options: {
    people: { type: "string", default: "50" },
    online: { type: "string", default: "20" },
    minutes: { type: "string", default: "4" },
    seed: { type: "string", default: "1" },
    out: { type: "string" },
    world: { type: "string" },
    forget: { type: "string" },
    "no-disk": { type: "boolean", default: false },
    profile: { type: "string" },
  },
});
const options = { people: Number(values.people), online: Number(values.online), minutes: Number(values.minutes), seed: Number(values.seed) };
for (const [k, v] of Object.entries(options)) if (!Number.isFinite(v) || v <= 0) throw new Error(`--${k} must be a number over 0`);
if (options.online > options.people) throw new Error("--online cannot be more than --people");
for (const k of ["world", "forget"]) if (!/^[a-z0-9]{1,12}$/.test(values[k] ?? "w")) throw new Error(`--${k} is a few lower-case letters or digits`);

const say = (line) => console.error(`${new Date().toLocaleTimeString("en-GB")}  ${line}`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const freePort = () =>
  new Promise((done, failed) => {
    const s = net.createServer().once("error", failed);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => done(port));
    });
  });

/** The service, started and answering; `ask(message)` puts a question to measure.mjs inside it. */
async function startService({ db, stubs, folder, secret, port }) {
  const origin = `http://127.0.0.1:${port}`;
  const log = fs.openSync(path.join(folder, "service.log"), "w");
  const model = { id: MODEL_ID, label: "Load", tier: "free", model: "load-chat", protocol: "openai_chat", baseUrl: stubs.modelUrl, apiKeyEnv: "E2E_STUB_MODEL_KEY", maxOutputTokens: 1000, contextTokens: 32_000, vision: true, pdf: false, reasoning: [], inputMicroPerToken: 1, outputMicroPerToken: 1 };
  let child = null;
  let gone = false;
  /** Ends this very process (a handle, not a number looked up). */
  const stop = () =>
    new Promise((done) => {
      if (child === null || gone) return done();
      child.once("exit", () => done());
      child.kill();
    });
  // (Before it is there: a run ended while the service starts must not leave it behind.)
  atEnd(stop);
  child = spawn(
    process.execPath,
    ["--enable-source-maps", "--import", TSX, "--import", pathToFileURL(path.join(ROOT, "scripts", "dev", "load", "measure.mjs")).href, path.join(SERVICE, "tests", "helpers", "e2e-server.ts")],
    {
      cwd: folder,
      windowsHide: true,
      stdio: ["ignore", log, log, "ipc"],
      env: {
        ...bareEnv(),
        NODE_ENV: "test",
        TSX_TSCONFIG_PATH: path.join(SERVICE, "tsconfig.json"),
        DATABASE_URL: db.url,
        APP_ORIGIN: origin,
        HOST: "127.0.0.1",
        PORT: String(port),
        AUTH_SECRET: secret,
        PROVIDER_KEY_SECRET: randomBytes(32).toString("hex"),
        // (The same in every run: a database that is used again must open.)
        TEXT_KEYS: `1:${Buffer.alloc(32, "local-only-not-a-real-key").toString("base64")}`,
        BLOB_DIR: path.join(folder, "blobs"),
        MAIL_MODE: "outbox",
        // Everybody comes from an address of their own, as behind the real proxy: the limits stay as they are.
        CLIENT_IP_HEADER: "x-real-ip",
        SWEEP_INTERVAL_MINUTES: "0",
        AGENT_TIMERS_POLL_MS: "15000",
        SOCIAL: JSON.stringify({ enabled: true }),
        FREE_DAILY_POINTS: "100000",
        E2E_SITE_MODELS: JSON.stringify([model]),
        E2E_STUB_MODEL_KEY: "load-stub",
        E2E_JUDGE: JSON.stringify({ model: "load-judge", channels: [{ url: stubs.judgeUrl, apiKeyEnv: "E2E_STUB_JUDGE_KEY" }] }),
        E2E_STUB_JUDGE_KEY: "load-stub",
        ...(values.profile ? { LOAD_PROFILE_DIR: path.resolve(values.profile) } : {}),
      },
    },
  );
  fs.closeSync(log);
  child.once("exit", () => (gone = true));
  const answers = new Map();
  child.on("message", (m) => {
    if (m?.type !== "taken") return;
    answers.get(m.id)?.(m.measured);
    answers.delete(m.id);
  });
  const service = {
    origin,
    ask: (type) =>
      new Promise((done, failed) => {
        if (gone) return failed(new Error("the service ended by itself"));
        const id = Math.random();
        answers.set(id, done);
        child.once("exit", () => failed(new Error("the service ended by itself")));
        child.send({ type, id });
      }),
  };
  for (let i = 0; i < 240; i += 1) {
    if (gone) break;
    const ok = await fetch(`${origin}/api/health`).then((r) => r.ok, () => false);
    if (ok) return service;
    await sleep(500);
  }
  throw new Error(`the service did not start: ${withoutAddress(fs.readFileSync(path.join(folder, "service.log"), "utf8")).slice(-1500)}`);
}

/** The time all processors of the machine have been busy and idle so far. */
const processors = () => os.cpus().reduce((sum, { times: t }) => ({ idle: sum.idle + t.idle, all: sum.all + t.user + t.nice + t.sys + t.irq + t.idle }), { idle: 0, all: 0 });

/**
 * Watches what is best asked from outside: replies running and waiting (one small question twice a second), this process's own loop, and
 * how busy the whole machine is — other work beside a run makes every time in it longer, and an empty question to the database says how much.
 */
function watcher(q) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  let loop = performance.eventLoopUtilization();
  let most = { running: 0, waiting: 0 };
  let freeLeast = os.freemem();
  let cpu = processors();
  let empty = [];
  let commits = [];
  let asking = false;
  const timer = setInterval(async () => {
    freeLeast = Math.min(freeLeast, os.freemem());
    if (asking) return;
    asking = true;
    try {
      const from = performance.now();
      await q.query("select 1");
      empty.push(performance.now() - from);
      // The smallest thing that has to reach the disk: what every commit of the service waits for besides its own work.
      const wrote = performance.now();
      await q.query("select pg_logical_emit_message(true, 'load', '')");
      commits.push(performance.now() - wrote);
      const { rows } = await q.query("select count(*) filter (where status = 'running')::int as running, count(*) filter (where status = 'queued' and (not_before is null or not_before <= now()))::int as waiting from agent_runs where status in ('queued', 'running')");
      most = { running: Math.max(most.running, rows[0].running), waiting: Math.max(most.waiting, rows[0].waiting) };
    } catch {
      // (the run is ending)
    }
    asking = false;
  }, 500);
  return {
    take() {
      const now = performance.eventLoopUtilization();
      const cpuNow = processors();
      const out = {
        replies: most,
        machine: { busy: 1 - (cpuNow.idle - cpu.idle) / Math.max(1, cpuNow.all - cpu.all), freeLeastGb: freeLeast / 2 ** 30, emptyQuestionMs: percentiles(empty), emptyCommitMs: percentiles(commits) },
        tool: { loopBusy: performance.eventLoopUtilization(now, loop).utilization, loopDelayMs: { p50: delay.percentile(50) / 1e6, p99: delay.percentile(99) / 1e6, max: delay.max / 1e6 }, rssMb: process.memoryUsage().rss / 2 ** 20 },
      };
      loop = now;
      most = { running: 0, waiting: 0 };
      freeLeast = os.freemem();
      cpu = cpuNow;
      empty = [];
      commits = [];
      delay.reset();
      return out;
    },
    stop: () => clearInterval(timer),
  };
}

const endings = [];
let ending = null;
/** `end` is done when the run ends, however it does. Once it is ending nothing more is begun: this throws. */
function atEnd(end) {
  if (ending) throw new Error("the run was ended");
  endings.push(end);
}
/** Undoes everything begun, the last first; each step whatever became of the one before. Done once: a signal and the run's own end share it. */
function cleanUp() {
  ending ??= (async () => {
    for (const end of endings.reverse()) {
      try {
        await end();
      } catch (err) {
        say(`clean-up: ${withoutAddress(err.message)}`);
      }
    }
  })();
  return ending;
}
for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.once(signal, () => void cleanUp().finally(() => process.exit(130)));

async function main() {
  const freeAtStart = os.freemem();
  if (values.profile) fs.mkdirSync(values.profile, { recursive: true });
  if (freeAtStart < MEMORY_FLOOR) throw new Error("less than 2 GB of memory is free on this machine: not started");
  const databases = await Databases.open();
  atEnd(() => databases.close());
  await databases.sweep();
  const world = worldOf(options);
  const size = sizeOf(world);
  /** The service's tables and the world, into the new database `into`. */
  const write = async (into) => {
    say(`making the database ${into.name}`);
    const c = await databases.connect(into.name);
    migrate(into);
    say(`writing ${size.people} people, ${size.groups} groups, ${size.agents} Agents, ${size.messages} messages`);
    try {
      await writeWorld(c, world);
    } finally {
      await c.end();
    }
  };
  if (values.world) await databases.copyWorld(values.world, `people=${options.people} seed=${options.seed}`, write);
  else await databases.makeRun(write);
  if (values["no-disk"]) await databases.withoutDiskWaits();
  const q = await databases.connect();
  atEnd(() => q.end());

  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "haiyo-load-"));
  atEnd(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const stubs = await startStubs(options.seed);
  atEnd(() => stubs.close());
  const secret = randomBytes(32).toString("hex");
  say("starting the service");
  const service = await startService({ db: databases.run, stubs, folder, secret, port: await freePort() });
  atEnd(() => connections.destroy());

  const ledger = new Ledger(world.people.map((p) => p.id));
  const evening = new Evening({ world, origin: service.origin, secret, seed: options.seed, online: options.online, ledger });
  const watch = watcher(q);
  atEnd(() => watch.stop());
  atEnd(() => evening.finish());

  const result = { when: new Date().toISOString(), options: { ...options, diskWaits: !values["no-disk"] }, world: size, machine: { cpu: os.cpus()[0].model.trim(), threads: os.cpus().length, node: process.version, freeGbAtStart: freeAtStart / 2 ** 30 }, parts: [] };
  const part = async (name, more = {}) => {
    result.parts.push({ name, ...ledger.take(), service: await service.ask("take"), ...watch.take(), upstreams: stubs.counts(), ...more });
  };
  let shortSince = null;
  /** Waits `ms`, or until `enough`; false when the machine runs short of memory. */
  const wait = async (ms, enough = () => false) => {
    for (const until = Date.now() + ms; Date.now() < until && !enough(); await sleep(500)) {
      if (!databases.held) throw new Error("the connection that holds this run's database was cut");
      const free = os.freemem();
      if (free >= MEMORY_FLOOR) shortSince = null;
      else shortSince ??= Date.now();
      if (shortSince === null || (Date.now() - shortSince < SHORT_MS && free >= MEMORY_FLOOR / 2)) continue;
      result.stoppedEarly = "the machine was short of memory";
      say(result.stoppedEarly);
      return false;
    }
    return true;
  };

  await service.ask("take");
  watch.take();
  say(`${options.online} people open the app`);
  const everybody = evening.arrive(ARRIVING_MS);
  let going = await wait(ARRIVING_MS);
  if (going) await Promise.race([everybody, sleep(BACK_MOST_MS)]);
  await part("people arrive");
  if (going) {
    say(`the evening: ${options.minutes} minutes`);
    going = await wait(options.minutes * 60_000);
    await part("the evening");
  }
  if (going) {
    const connected = evening.connected();
    say(`the service says goodbye to everybody at the same moment (${connected.length} connected)`);
    ledger.cutOff(connected, performance.now());
    await service.ask("drop");
    going = await wait(BACK_MOST_MS, () => ledger.cameBack().notBack === 0);
    if (going) await wait(BACK_MS);
    const cameBack = ledger.cameBack();
    say(cameBackLine(cameBack));
    await part("everybody comes back at once", { cameBack });
  }
  if (values.out) fs.writeFileSync(values.out, `${JSON.stringify(result, null, 1)}\n`);
  console.log(tableOf(result));
  for (const p of result.parts) console.log(`\nThe slowest statements — ${p.name}\n${slowestOf(p.service.slowest)}\n\nWhat held a connection longest — ${p.name}\n${slowestOf(p.service.heldBy.slice(0, 8))}`);
}

try {
  if (values.forget) {
    const databases = await Databases.open();
    atEnd(() => databases.close());
    await databases.forget(values.forget);
  } else await main();
} catch (err) {
  console.error(withoutAddress(err.message));
  process.exitCode = 1;
} finally {
  await cleanUp();
}
// (What the simulated people still had open — sockets half closed, pauses — keeps nobody waiting.)
process.exit();
