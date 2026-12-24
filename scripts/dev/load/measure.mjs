// Measures the service from inside its own process, for the load tool alone (run.mjs preloads it with `--import`): nothing in app/service
// knows of it, and a service started any other way is not measured. pg_stat_statements is not there on the machines we have, so every
// statement is timed where the service sends it (pg's own client), as the service sees it: the wait for the answer, its own busy event loop
// included. What it keeps are texts of statements (their values are parameters, never in the text), counts and times.
//
// It answers two messages of the process that started it: `take` (everything measured since the last `take`) and `drop` (say goodbye to
// every page at once, as a deploy does). With LOAD_PROFILE_DIR set it also writes where the processor's time went, a .cpuprofile for each `take`.
import fs from "node:fs";
import http from "node:http";
import { Session } from "node:inspector/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Counts } from "./counts.mjs";
import { percentiles } from "./stats.mjs";

const SERVICE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "app", "service");
const pg = createRequire(path.join(SERVICE, "package.json"))("pg");

/** How often the pool, the queues and the memory are looked at. */
const LOOK_MS = 100;
/** The most times kept of one statement: past it every other one is thrown away and only each second new one is kept, and so on. */
const KEEP = 4000;

let statements = new Map();
let holds = new Map();
let waits = [];
let looks = [];
const pools = new Set();
const counts = new Counts();
let hub = null;
const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();
let since = { at: performance.now(), cpu: process.cpuUsage(), loop: performance.eventLoopUtilization() };

/** A statement as one line, lists of placeholders shortened, so that one statement is one row whatever its list's length. */
const shape = (text) => text.replace(/\s+/g, " ").replace(/\$\d+(?:\s*,\s*\$\d+){3,}/g, "$…").trim();

function note(map, key, ms) {
  let s = map.get(key);
  if (!s) map.set(key, (s = { count: 0, total: 0, max: 0, times: [], every: 1 }));
  s.count += 1;
  s.total += ms;
  s.max = Math.max(s.max, ms);
  if (s.count % s.every === 0) s.times.push(ms);
  if (s.times.length > KEEP) {
    s.times = s.times.filter((_, i) => i % 2 === 0);
    s.every *= 2;
  }
}

/** What each checked-out connection is held for: since when, and the first statement that says something. */
const held = new WeakMap();

const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
  if (typeof text !== "string") return query.apply(this, args);
  const key = shape(text);
  counts.statement(key);
  const h = held.get(this);
  if (h && h.what === null && !/^(begin|set |savepoint|select set_config)/i.test(key)) h.what = key;
  const from = performance.now();
  const last = args.length - 1;
  if (typeof args[last] === "function") {
    const done = args[last];
    args[last] = function (...answer) {
      note(statements, key, performance.now() - from);
      return done.apply(this, answer);
    };
    return query.apply(this, args);
  }
  const answer = query.apply(this, args);
  if (typeof answer?.then === "function") {
    const end = () => note(statements, key, performance.now() - from);
    answer.then(end, end);
  }
  return answer;
};

const connect = pg.Pool.prototype.connect;
pg.Pool.prototype.connect = function (callback) {
  if (!pools.has(this)) {
    pools.add(this);
    this.on("acquire", (client) => held.set(client, { at: performance.now(), what: null }));
    this.on("release", (_err, client) => {
      const h = held.get(client);
      if (!h) return;
      held.delete(client);
      note(holds, h.what ?? "(nothing)", performance.now() - h.at);
    });
  }
  const from = performance.now();
  if (typeof callback === "function") {
    return connect.call(this, (...answer) => {
      waits.push(performance.now() - from);
      callback(...answer);
    });
  }
  const answer = connect.call(this);
  const end = () => waits.push(performance.now() - from);
  answer.then(end, end);
  return answer;
};

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (type, ...args) {
  if (type !== "request") return emit.call(this, type, ...args);
  return counts.request(...args, () => emit.call(this, type, ...args));
};

// (The same module the service imports: one url, one instance.)
const { Hub } = await import(pathToFileURL(path.join(SERVICE, "src", "sync", "hub.ts")).href);
const start = Hub.prototype.start;
Hub.prototype.start = function (...args) {
  hub = this;
  return start.apply(this, args);
};
// What is delivered because of a request counts as that request's, whoever's turn it is delivered in.
const { enqueue, run } = Hub.prototype;
Hub.prototype.enqueue = function (id, task) {
  task.asked ??= counts.now();
  return enqueue.call(this, id, task);
};
Hub.prototype.run = function (id, task) {
  return counts.delivery(task.asked, () => run.call(this, id, task));
};

setInterval(() => {
  let inUse = 0;
  let waiting = 0;
  for (const p of pools) {
    inUse += p.totalCount - p.idleCount;
    waiting += p.waitingCount;
  }
  let tasks = 0;
  for (const q of hub?.queues.values() ?? []) tasks += q.tasks.length + (q.running ? 1 : 0);
  let sockets = 0;
  for (const list of hub?.byPrincipal.values() ?? []) sockets += list.length;
  const { rss, heapUsed } = process.memoryUsage();
  looks.push({ inUse, waiting, tasks, sockets, rss, heapUsed });
}, LOOK_MS).unref();

const top = (map, count) =>
  [...map]
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, count)
    .map(([what, s]) => ({ what, count: s.count, totalMs: s.total, meanMs: s.total / s.count, maxMs: s.max, ...percentiles(s.times) }));

function take() {
  const now = { at: performance.now(), cpu: process.cpuUsage(), loop: performance.eventLoopUtilization() };
  const ms = now.at - since.at;
  const of = (key) => looks.map((l) => l[key]);
  const total = (map) => [...map.values()].reduce((n, s) => n + s.total, 0);
  const ns = (n) => (Number.isFinite(n) ? n / 1e6 : 0);
  const answer = {
    seconds: ms / 1000,
    cpuCores: (now.cpu.user + now.cpu.system - since.cpu.user - since.cpu.system) / 1000 / ms,
    loopBusy: performance.eventLoopUtilization(now.loop, since.loop).utilization,
    loopDelayMs: { p50: ns(delay.percentile(50)), p95: ns(delay.percentile(95)), p99: ns(delay.percentile(99)), max: ns(delay.max) },
    memoryMb: { rssMost: Math.max(0, ...of("rss")) / 2 ** 20, heapMost: Math.max(0, ...of("heapUsed")) / 2 ** 20 },
    sockets: Math.max(0, ...of("sockets")),
    database: {
      statements: [...statements.values()].reduce((n, s) => n + s.count, 0),
      statementSeconds: total(statements) / 1000,
      heldSeconds: total(holds) / 1000,
      connectionsInUse: { ...percentiles(of("inUse")), max: Math.max(0, ...of("inUse")) },
      waitingForOne: { ...percentiles(of("waiting")), max: Math.max(0, ...of("waiting")) },
      waitMs: { ...percentiles(waits), max: waits.reduce((a, b) => Math.max(a, b), 0) },
    },
    asks: counts.take(),
    deliveriesQueued: { ...percentiles(of("tasks")), max: Math.max(0, ...of("tasks")) },
    slowest: top(statements, 15),
    heldBy: top(holds, 15),
    // How often each is asked does not depend on how busy the machine is: what a change saves can be read here on a bad day too.
    oftenest: [...statements]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 40)
      .map(([what, s]) => ({ what, count: s.count, totalMs: s.total })),
  };
  statements = new Map();
  holds = new Map();
  waits = [];
  looks = [];
  delay.reset();
  since = now;
  return answer;
}

/** The profiler (LOAD_PROFILE_DIR), on from the first `take` on; each further one writes what it saw since. */
const profile = process.env.LOAD_PROFILE_DIR ? { to: process.env.LOAD_PROFILE_DIR, session: new Session(), parts: 0 } : null;
async function nextProfile() {
  const { session } = profile;
  if (profile.parts === 0) {
    session.connect();
    await session.post("Profiler.enable");
  } else {
    const { profile: seen } = await session.post("Profiler.stop");
    fs.writeFileSync(path.join(profile.to, `part-${profile.parts}.cpuprofile`), JSON.stringify(seen));
  }
  profile.parts += 1;
  await session.post("Profiler.start");
}

if (process.send) {
  process.on("message", (m) => {
    if (m?.type === "take") {
      const measured = take();
      const send = () => process.send({ type: "taken", id: m.id, measured });
      if (profile) nextProfile().then(send, send);
      else send();
    }
    if (m?.type === "drop") {
      hub?.goodbye();
      process.send({ type: "taken", id: m.id });
    }
  });
  // (Whoever started it is gone, killed: nobody would end it any more.)
  process.on("disconnect", () => process.exit());
  process.channel?.unref();
}
