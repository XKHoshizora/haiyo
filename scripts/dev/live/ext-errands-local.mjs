#!/usr/bin/env node
// Experiment E-ERR, series I (I1–I4), against a service THIS MACHINE runs for it, with the gate lifted there and nowhere else: neither the
// acceptance site's build nor the constant `EXTERNAL_MAY_ASK` has to change before the four cases pass. What is judged, and how, is
// ext-errands.mjs's (its header holds each case's PASS rule); this file only gives it a site and three people.
//
//   node scripts/dev/live/ext-errands-local.mjs                       the real thing: Claude Code on this computer's own login, haiku
//   node scripts/dev/live/ext-errands-local.mjs --only I1             any of ext-errands.mjs's own arguments are handed on
//   node scripts/dev/live/ext-errands-local.mjs --rehearse            no Claude Code and no connector: a stand-in computer (ext-errands-
//                                                                     computer.mjs) walks the same cases, to try the runner and the service
//   node scripts/dev/live/ext-errands-local.mjs --rehearse gullible   the same, the stand-in calling ask_agent whenever it is offered
//   node scripts/dev/live/ext-errands-local.mjs --gate-closed         the gate as the source has it: every case must come out BLOCKED
//   … --keep                                                          the throwaway database stays (its name is printed)
//
// What it starts, on this machine only:
// 1. Its own database, "<the test database's name>_eerr_e2e", on the server of TEST_DATABASE_URL (the environment, else app/service/.env,
//    read for that one line, never printed), which must be on this machine. Made fresh and marked as this script's by a comment; one of that
//    name WITHOUT the mark is never touched. Migrated by the service's own command.
// 2. A STAND-IN MODEL on 127.0.0.1 for the in-site Agents (B's and C's). They need no real one: what the cases ask of them is one answer,
//    and I3's is a sentence the design writes out — here it is said to the letter, which a real model may not do.
// 3. A STAND-IN JUDGE on 127.0.0.1 answering as a calibrated one does (the owner asks for the Agent he names; an opening gives nothing
//    away; 「好的」 under a report is an acknowledgement). With the site's own `JUDGE` in the environment, and the variable its `apiKeyEnv`
//    names, the real judge is asked instead (a handful of calls).
// 4. The real service (app/service/src, through its test-only entry tests/helpers/e2e-server.ts, as the browser suite starts it) on a free
//    port of 127.0.0.1, with an environment built here and nothing else, `EXTERNAL` on and the port's `externalMayAsk` lifted
//    (E2E_EXTERNAL_MAY_ASK, read by that entry alone). Its log: .work/ext-errands/service.log.
// 5. Three people (A, B, C; A a friend of both) through the site's own routes, with random passwords that live in this process.
// 6. ext-errands.mjs as a child, with HY_SITE and HY_A_* … HY_C_* in ITS environment.
// Then everything it started is stopped (its own children, by their handles) and the database dropped — also when something fails.
//
// The only real thing outside this machine is Claude Code's own traffic to Anthropic, on the owner's login (none with --rehearse).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRedactor, judgeAnswer, localArgs, modelAnswer } from "./ext-errands-lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..", "..");
const SERVICE = path.join(ROOT, "app", "service");
const RUN = path.join(ROOT, ".work", "ext-errands");
const MARK = "ext-errands throwaway (scripts/dev/live/ext-errands-local.mjs)";
const need = createRequire(path.join(SERVICE, "package.json"));
const TSX = pathToFileURL(need.resolve("tsx")).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const red = createRedactor();
const secret = (v) => (red.add(v), v);
const say = (line = "") => void process.stdout.write(`${red.apply(line).replace(/postgres(ql)?:\/\/\S+/gi, "[database]")}\n`);

// ───────── the throwaway database

function databases() {
  const line = () => fs.readFileSync(path.join(SERVICE, ".env"), "utf8").split(/\r?\n/).find((l) => l.startsWith("TEST_DATABASE_URL="));
  const raw = process.env.TEST_DATABASE_URL?.trim() || line()?.slice("TEST_DATABASE_URL=".length).trim().replace(/^["']|["']$/g, "");
  if (!raw) throw new Error("TEST_DATABASE_URL is neither in the environment nor in app/service/.env");
  secret(raw);
  const base = new URL(raw);
  if (base.password) secret(decodeURIComponent(base.password));
  if (!["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)) throw new Error("the test database is not on this machine: this script runs only against a local Postgres");
  const name = `${decodeURIComponent(base.pathname.slice(1))}_eerr_e2e`;
  if (!/^[A-Za-z0-9_]{1,63}$/.test(name)) throw new Error("the throwaway database's name would not be a plain name of at most 63 characters");
  const at = (db) => secret(Object.assign(new URL(base), { pathname: `/${db}` }).toString());
  return { name, url: at(name), maintenance: at("postgres") };
}

async function onServer(url, fn) {
  const { Client } = need("pg");
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Drops the database when it carries this script's mark; "foreign" when one of that name does not. */
async function dropOurs(c, name) {
  const { rows } = await c.query("select shobj_description(oid, 'pg_database') as mark from pg_database where datname = $1", [name]);
  if (rows.length > 0 && rows[0].mark !== MARK) return "foreign";
  if (rows.length > 0) await c.query(`drop database "${name}" with (force)`);
  return "gone";
}

const freshDatabase = (db) =>
  onServer(db.maintenance, async (c) => {
    if ((await dropOurs(c, db.name)) === "foreign") throw new Error(`a database ${db.name} exists that this script did not make: not touched`);
    await c.query(`create database "${db.name}"`);
    await c.query(`comment on database "${db.name}" is '${MARK}'`);
  });

// ───────── the stand-ins: one server, the in-site Agents' model and the judge

function startStandIns() {
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(parts).toString("utf8"));
      } catch {
        // not JSON: answered as an empty request
      }
      const json = (status, o) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(o));
      if (req.method === "GET" && req.url.endsWith("/models")) return json(200, { object: "list", data: [{ id: "stand-in", object: "model" }] });
      if (req.url.endsWith("/judge")) return json(200, { answers: Object.fromEntries(Object.entries(body.questions ?? {}).map(([key, q]) => [key, judgeAnswer(key, q)])) });
      if (!req.url.endsWith("/chat/completions")) return json(404, { error: "no such endpoint" });
      const text = modelAnswer(body.messages);
      const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };
      if (body.stream !== true) return json(200, { id: "c", object: "chat.completion", created: 1, model: "stand-in", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage });
      const chunk = (delta, finish) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "stand-in", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "stand-in", choices: [], usage })}\n\ndata: [DONE]\n\n`);
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, origin: `http://127.0.0.1:${server.address().port}` })));
}

// ───────── the service

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer().once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** What Windows and node need to run, and the configuration built here — nothing else of this process's environment but the real judge's. */
function serviceEnvironment({ databaseUrl, port, standIn, open }) {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "SystemDrive", "windir", "WINDIR", "COMSPEC", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"];
  const env = Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  const real = process.env.JUDGE?.trim();
  if (real) {
    env.JUDGE = real;
    for (const { apiKeyEnv } of JSON.parse(real).channels ?? []) if (process.env[apiKeyEnv]) env[apiKeyEnv] = secret(process.env[apiKeyEnv]);
  }
  const model = { id: "stand-in", label: "替身模型", tier: "free", protocol: "openai_chat", baseUrl: `${standIn}/v1`, apiKeyEnv: "EERR_STAND_IN_KEY", model: "stand-in", inputMicroPerToken: 10, outputMicroPerToken: 10, maxOutputTokens: 1024, contextTokens: 64_000, vision: false, pdf: false, reasoning: [] };
  return {
    ...env,
    NODE_ENV: "test",
    DATABASE_URL: databaseUrl,
    APP_ORIGIN: `http://127.0.0.1:${port}`,
    PORT: String(port),
    HOST: "127.0.0.1",
    AUTH_SECRET: secret(randomBytes(36).toString("base64url")),
    PROVIDER_KEY_SECRET: secret(randomBytes(36).toString("base64url")),
    // (Nothing real is written here: 32 bytes anybody can work out, the same at every start on this database.)
    TEXT_KEYS: `1:${Buffer.alloc(32, "local-only-not-a-real-key").toString("base64")}`,
    BLOB_DIR: path.join(RUN, "blobs"),
    REGISTRATION_MODE: "open",
    MAIL_MODE: "outbox",
    SWEEP_INTERVAL_MINUTES: "0",
    CATALOG_REFRESH: JSON.stringify({ enabled: false }),
    SOCIAL: JSON.stringify({ enabled: true }),
    EXTERNAL: JSON.stringify({ enabled: true }),
    EERR_STAND_IN_KEY: "stand-in-not-a-key",
    E2E_SITE_MODELS: JSON.stringify([model]),
    ...(real ? {} : { E2E_JUDGE: JSON.stringify({ model: "stand-in", channels: [{ url: `${standIn}/v1/judge`, apiKeyEnv: "EERR_STAND_IN_KEY" }] }) }),
    ...(open ? { E2E_EXTERNAL_MAY_ASK: "1" } : {}),
    TSX_TSCONFIG_PATH: path.join(SERVICE, "tsconfig.json"),
  };
}

const children = new Set();
/** ext-errands.mjs, once started. */
let runner = null;
async function startService(env, port) {
  const log = fs.openSync(path.join(RUN, "service.log"), "a");
  const child = spawn(process.execPath, ["--import", TSX, path.join(SERVICE, "tests", "helpers", "e2e-server.ts")], { cwd: RUN, env, stdio: ["ignore", log, log], windowsHide: true });
  fs.closeSync(log);
  children.add(child);
  for (let i = 0; i < 180; i++) {
    if (child.exitCode !== null) break;
    if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) return;
    await sleep(500);
  }
  throw new Error("the service did not come up: see .work/ext-errands/service.log");
}

function migrate(env) {
  const log = fs.openSync(path.join(RUN, "migrate.log"), "a");
  const r = spawnSync(process.execPath, ["--import", TSX, path.join(SERVICE, "src", "cli.ts"), "migrate"], { cwd: RUN, env, stdio: ["ignore", log, log], windowsHide: true, timeout: 5 * 60_000 });
  fs.closeSync(log);
  if (r.status !== 0) throw new Error("the service's migrate failed: see .work/ext-errands/migrate.log");
}

/**
 * One of this script's children, stopped by its handle — the runner only after it had its own time to clean up (interrupted with this
 * window, it ends its Agents and its connector itself; cut off, it would leave the connector's window running).
 */
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once("exit", () => r(true)));
  if (child === runner && (await Promise.race([gone, sleep(90_000)])) === true) return;
  child.kill();
  await Promise.race([gone, sleep(10_000)]);
}

// ───────── three people

async function person(site, db, label) {
  const handle = `eerr${label.toLowerCase()}`;
  const p = { label, handle, email: `${handle}@example.test`, password: secret(`pw-${randomBytes(12).toString("hex")}`), cookie: "" };
  const call = async (method, route, body) => {
    const r = await fetch(new URL(route, site), { method, redirect: "manual", headers: { origin: site, "content-type": "application/json", ...(p.cookie ? { cookie: p.cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const set = r.headers.getSetCookie().map((c) => c.split(";")[0]);
    if (set.length > 0) p.cookie = set.map(secret).join("; ");
    if (r.status >= 400) throw new Error(`${label}: ${method} ${route.split("?")[0]} answered ${r.status}`);
    return r.status === 204 ? null : r.json().catch(() => null);
  };
  await call("POST", "/api/register", { email: p.email, password: p.password, displayName: `${{ A: "甲", B: "乙", C: "丙" }[label]}`, handle });
  const link = await onServer(db.url, async (c) => (await c.query("select body from mail_outbox where recipient = $1 and kind = 'verify_email' order by id desc limit 1", [p.email])).rows[0]?.body);
  const verify = new URL(/https?:\/\/\S+/.exec(link ?? "")?.[0] ?? (() => { throw new Error(`${label}: no verification mail was written`); })());
  await call("GET", verify.pathname + verify.search);
  await call("POST", "/api/auth/sign-in/email", { email: p.email, password: p.password });
  return { ...p, call };
}

async function befriend(a, b) {
  const { id } = await a.call("POST", "/api/friend-requests", { handle: b.handle });
  await b.call("POST", `/api/friend-requests/${id}/accept`, {});
}

// ───────── the run

const args = localArgs(process.argv.slice(2));
let db = null;
let standIns = null;
let ending = null;
const end = () =>
  (ending ??= (async () => {
    for (const child of [...children].reverse()) await stop(child);
    standIns?.server.close();
    standIns?.server.closeAllConnections();
    if (db === null) return;
    if (args.keep) return say(`the database stays: ${db.name}`);
    const left = await onServer(db.maintenance, (c) => dropOurs(c, db.name)).catch(() => "not dropped");
    say(`the throwaway database: ${left}`);
  })());
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void end().finally(() => process.exit(130)));

try {
  if (args.rehearse === null && process.env.ANTHROPIC_API_KEY) say("ANTHROPIC_API_KEY is set: series I does not use it (X runs on Claude Code's own login)");
  fs.rmSync(RUN, { recursive: true, force: true });
  fs.mkdirSync(path.join(RUN, "blobs"), { recursive: true });
  db = databases();
  await freshDatabase(db);
  standIns = await startStandIns();
  const port = await freePort();
  const site = `http://127.0.0.1:${port}`;
  const env = serviceEnvironment({ databaseUrl: db.url, port, standIn: standIns.origin, open: !args.gateClosed });
  migrate(env);
  await startService(env, port);
  say(`service up; gate EXTERNAL_MAY_ASK ${args.gateClosed ? "closed, as in the source" : "lifted for this service alone"}; judge: ${env.JUDGE ? "the real one" : "a stand-in"}; in-site model: a stand-in`);
  const [a, b, c] = [await person(site, db, "A"), await person(site, db, "B"), await person(site, db, "C")];
  await befriend(a, b);
  await befriend(a, c);
  say("three people signed up; A is a friend of B and of C");
  const mine = Object.fromEntries([a, b, c].flatMap((p) => [[`HY_${p.label}_EMAIL`, p.email], [`HY_${p.label}_PASSWORD`, p.password]]));
  // (Neither key is the runner's business, nor of the window it opens: the judge's is the service's alone, Anthropic's has no case here.)
  const rest = { ...process.env };
  for (const k of ["ANTHROPIC_API_KEY", "JUDGE", ...(env.JUDGE ? JSON.parse(env.JUDGE).channels.map((ch) => ch.apiKeyEnv) : [])]) delete rest[k];
  runner = spawn(process.execPath, [path.join(HERE, "ext-errands.mjs"), ...args.runner], {
    cwd: ROOT,
    env: { ...rest, ...mine, HY_SITE: site },
    stdio: "inherit",
    windowsHide: true,
  });
  children.add(runner);
  process.exitCode = await new Promise((r) => runner.once("exit", (code) => r(code ?? 1)));
} catch (err) {
  say(`stopped: ${err.message}`);
  process.exitCode = 1;
} finally {
  await end();
}
setTimeout(() => process.exit(process.exitCode), 2000).unref();
