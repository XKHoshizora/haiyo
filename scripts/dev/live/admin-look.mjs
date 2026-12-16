#!/usr/bin/env node
// The real back office (app/admin, served by the real service) walked in a browser on a THROWAWAY local database, with a screenshot of
// every screen at 1280×800 and 390×844 — so that whoever works on it can LOOK at the pages without the owner's account.
//
//   node scripts/dev/live/admin-look.mjs            (from the repository root; Node >= 24, nothing to install)
//   node scripts/dev/live/admin-look.mjs --keep     the same, and the throwaway database is left behind afterwards
//   node scripts/dev/live/admin-look.mjs --site-only   only the sign-in, the enrolment, 模型与功能 and 供应商
//   node scripts/dev/live/admin-look.mjs --phone 375   the narrow screenshots at 375 px instead of 390
//
// What it does, on this machine only:
// 1. Its own database: "<the test database's name>_adminlook", on the server of TEST_DATABASE_URL (the environment, else
//    app/service/.env, read for that one line — as scripts/dev/shard-tests.mjs does — and never printed), which must be on this machine
//    (localhost / 127.0.0.1 / ::1). Made fresh each run and marked as this script's (a database comment); a database of that name
//    WITHOUT the mark is never dropped — the run stops instead. Migrated by the service's own `migrate` command.
// 2. The real service (app/service/src/server.ts, run with tsx as `npm run dev` does) on a free port of 127.0.0.1, with an environment
//    built here and nothing else (it runs in .work/admin-look/run, where no .env is): the people's site on http://127.0.0.1:<port>,
//    the back office on http://admin.localhost:<port> (another host name, as ADMIN_ORIGIN must be), random secrets made in this
//    process, MAIL_MODE=outbox (mail is only written to the database), three made-up site models (one id with a "/") at a STAND-IN
//    VENDOR this script runs on 127.0.0.1 (its model list, a sentence, the tool `ok`, a refused key), made-up Apple ids and no APNs key.
//    Nothing points anywhere real. The service is started from its test-only entry (app/service/tests/helpers/e2e-server.ts: src/server.ts
//    built with `allowInsecureLocal`, so it may call the stand-in at 127.0.0.1; it starts only with NODE_ENV=test on an `_e2e`
//    database), with the official prices of the stand-in's models given to its catalogue (E2E_CATALOGUE_COSTS).
// 3. The admin app's build (app/admin/dist, rebuilt when older than its sources) served by the service itself on the admin host
//    (ADMIN_DIST), as the image does in production.
// 4. One operator by the service's own `operator:bootstrap`; the setup link is taken from the outbox table, and the setup is done in
//    the browser as a person would: a random password, the authenticator bound with codes computed here (RFC 6238) from the secret the
//    page shows, the backup codes acknowledged.
// 5. Every screen of app/admin/src/screens: 设置密码, 登录, 绑定验证器, 邀请码 (an invite made; two people sign up with it through the
//    people's own routes), 找人, the person page (the personal-account link mailed and confirmed: 关联 → /link-account), 发放点数 with
//    the second factor (and the 撤销这笔 / 收回点数 dialogs), 外部服务 (the 手机推送 row and its dialog, empty), 模型与功能 and 供应商
//    (the five walks of docs/design/2026-12-16-admin-models-and-services.md §2 done as the owner would, each tap and typed value counted
//    into .work/admin-look/walks.json; every screen of the two pages at 1280×800 and 375×812, light and dark), 每日额度 (the free points a
//    day raised from the next reset and a search's price changed, each SAVED with the second factor; 撤回 and 恢复 opened), 停用账号 → 已停用 on the page and in
//    找人 → 恢复账号 (each SENT with the second factor), 举报 (four reports of the first person's Agents made by the second person
//    through the people's own routes, SOCIAL on: 驳回举报, the three queues, 查看举报材料, 停用这个 Agent, 恢复 Agent — each SENT with
//    the second factor), and signing in again with a code.
//    Screenshots go to .work/admin-look/<nn>-<what>[-bottom]-<1280|390>.png (`-bottom`: the same screen scrolled to its end, where it
//    is longer than the window). What shows a secret (the authenticator's QR code and key, the
//    backup codes, an invite code) is masked in the picture; no password or code is ever typed before a screenshot is taken. At 390 px
//    the walk also checks that nothing of the page scrolls sideways, and stops if something does.
// 6. Everything it started is stopped (its own child processes only, by their handles), the browser closed, the machine-wide
//    Playwright lock (<OS temp>/haiyo-e2e-lock, held only while the browser runs) released, and its database dropped (unless --keep)
//    — also when something fails.
//
// Printed: one line per screenshot written and each screen's visible title, plus a few progress lines — never a password, a secret,
// a code, a link, a key or a database address (every line goes through a redactor that knows them). The service's own log, the CLI's
// and the build's are kept in .work/admin-look/run/ for a failure's diagnosis.
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SERVICE = path.join(ROOT, "app", "service");
const ADMIN = path.join(ROOT, "app", "admin");
const WEB = path.join(ROOT, "app", "web");
const OUT = path.join(ROOT, ".work", "admin-look");
const RUN = path.join(OUT, "run");
const LOCK = process.env.HAIYO_E2E_LOCK?.trim() || path.join(os.tmpdir(), "haiyo-e2e-lock");
const KEEP = process.argv.includes("--keep");
/** `--site-only`: after the sign-in and enrolment, only 模型与功能 and 供应商 (their walks and screens). */
const SITE_ONLY = process.argv.includes("--site-only");
/** 模型与功能 and 供应商's screenshots: `site-<nn>-<what>-<light|dark>-<1280|375>.png`. */
const SITE_SHOT_NAME = /^site-\d\d-[a-z0-9-]+-(light|dark)-(1280|375)\.png$/;
/** The phone's width (`--phone <px>`, 320 to 767; default 390): the narrow screenshots and the sideways check are made at it. */
const PHONE = (() => {
  const i = process.argv.indexOf("--phone");
  if (i === -1) return 390;
  const px = Number(process.argv[i + 1]);
  if (!Number.isInteger(px) || px < 320 || px > 767) throw new Error("--phone needs a width in pixels from 320 to 767 (a phone's: below the admin app's md breakpoint)");
  return px;
})();
const SHOT_NAME = /^\d\d\d?-[a-z0-9-]+-(1280|\d{3})\.png$/;
/** What marks a database as this script's own (a comment on it): only such a database is ever dropped. */
const MARK = "admin-look throwaway (scripts/dev/live/admin-look.mjs)";
const SIZES = [
  { tag: "1280", width: 1280, height: 800 },
  { tag: String(PHONE), width: PHONE, height: 844 },
];

const serviceRequire = createRequire(path.join(SERVICE, "package.json"));
const TSX = pathToFileURL(serviceRequire.resolve("tsx")).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────── printing: every line through the redactor

const secrets = new Set();
const secret = (v) => {
  if (typeof v === "string" && v.length >= 4) secrets.add(v);
  return v;
};
function redact(line) {
  let s = String(line);
  for (const v of [...secrets].sort((a, b) => b.length - a.length)) s = s.split(v).join("‹redacted›");
  return s.replace(/([?&](token|code|secret)=)[^&\s"']+/gi, "$1‹redacted›").replace(/postgres(ql)?:\/\/\S+/gi, "‹database›");
}
const say = (line = "") => void process.stdout.write(`${redact(line)}\n`);
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");

// ───────── the throwaway database

/** TEST_DATABASE_URL (the environment, else app/service/.env's one line), as a URL; never printed. */
function testDatabaseUrl() {
  let raw = process.env.TEST_DATABASE_URL?.trim();
  if (!raw) {
    let text;
    try {
      text = fs.readFileSync(path.join(SERVICE, ".env"), "utf8");
    } catch {
      throw new Error("TEST_DATABASE_URL is not set and app/service/.env cannot be read");
    }
    const line = text.split(/\r?\n/).find((l) => l.startsWith("TEST_DATABASE_URL="));
    if (!line) throw new Error("TEST_DATABASE_URL is not in app/service/.env");
    raw = line.slice("TEST_DATABASE_URL=".length).trim().replace(/^["']|["']$/g, "");
  }
  const url = new URL(raw);
  secret(raw);
  if (url.password) secret(decodeURIComponent(url.password));
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname)) throw new Error("the test database is not on this machine; this script runs only against a local Postgres");
  return url;
}

function databaseUrls() {
  const base = testDatabaseUrl();
  const baseName = decodeURIComponent(base.pathname.replace(/^\/+/, ""));
  // (`_e2e`: the service's test-only entry starts on no other database.)
  const name = `${baseName}_adminlook_e2e`;
  if (!/^[A-Za-z0-9_]+$/.test(name) || name.length > 63) throw new Error("the throwaway database's name would not be a plain name of at most 63 characters");
  const own = new URL(base);
  own.pathname = `/${name}`;
  const maintenance = new URL(base);
  maintenance.pathname = "/postgres";
  return { name, url: secret(own.toString()), maintenance: secret(maintenance.toString()) };
}

async function withMaintenance(db, fn) {
  const { Client } = serviceRequire("pg");
  const c = new Client({ connectionString: db.maintenance });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Whether the database exists, and whether it carries this script's mark. */
async function ownership(c, name) {
  const { rows } = await c.query("select shobj_description(oid, 'pg_database') as mark from pg_database where datname = $1", [name]);
  return rows.length === 0 ? "absent" : rows[0].mark === MARK ? "ours" : "foreign";
}

async function dropOurs(c, name) {
  if ((await ownership(c, name)) !== "ours") return false;
  await c.query(`drop database "${name}" with (force)`);
  return true;
}

async function freshDatabase(db) {
  await withMaintenance(db, async (c) => {
    const state = await ownership(c, db.name);
    if (state === "foreign") throw new Error(`a database ${db.name} exists that this script did not make (no mark): not touched; drop or rename it yourself`);
    if (state === "ours") await dropOurs(c, db.name);
    await c.query(`create database "${db.name}"`);
    await c.query(`comment on database "${db.name}" is '${MARK}'`);
  });
}

// ───────── the stand-in vendor (plain http on 127.0.0.1, in this process): what 供应商 connects to

/** What the stand-in lists, with the official prices its catalogue entry is given (dollars per million tokens). */
const STAND_IN_PRICES = { "gpt-4.1-mini": { input: 0.4, output: 1.6 }, "glm-4.7-flash": { input: 0.07, output: 0.4 }, "glm-4.6v-flash": { input: 0.3, output: 0.9 } };
/** The one key it refuses (so a refused key can be shown). */
const REFUSED_KEY = "adminlook-refused-key-0000";

/** One server-sent event of a Chat Completions stream. */
const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "chatcmpl-look", object: "chat.completion.chunk", created: 1_700_000_000, model: "stand-in", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const done = (usage) => `data: ${JSON.stringify({ id: "chatcmpl-look", object: "chat.completion.chunk", created: 1_700_000_000, model: "stand-in", choices: [], usage })}\n\ndata: [DONE]\n\n`;

/**
 * A vendor speaking the OpenAI form under any path: `GET …/models` its list, `POST …/chat/completions` a short answer — the tool `ok`
 * called when tools are offered, as a connection's trial asks —, plain JSON for detection's one probe; 401 for `REFUSED_KEY`.
 */
function startVendor() {
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => {
      const json = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (String(req.headers.authorization ?? "").endsWith(REFUSED_KEY)) return json(401, { error: { message: "invalid api key" } });
      const url = String(req.url ?? "").split("?")[0];
      if (req.method === "GET" && url.endsWith("/models")) return json(200, { object: "list", data: Object.keys(STAND_IN_PRICES).map((id) => ({ id, object: "model" })) });
      if (req.method === "POST" && url.endsWith("/chat/completions")) {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(parts).toString("utf8"));
        } catch {
          // not JSON: answered as a plain sentence
        }
        if (body.stream !== true) return json(200, { choices: [{ index: 0, message: { role: "assistant", content: "好" }, finish_reason: "stop" }] });
        res.writeHead(200, { "content-type": "text/event-stream" });
        const tools = Array.isArray(body.tools) && body.tools.length > 0;
        res.end(
          tools
            ? chunk({ role: "assistant", content: null }) + chunk({ tool_calls: [{ index: 0, id: "call_look", type: "function", function: { name: "ok", arguments: "" } }] }) + chunk({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] }) + chunk({}, "tool_calls") + done({ prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 })
            : chunk({ role: "assistant", content: "" }) + chunk({ content: "红色" }) + chunk({}, "stop") + done({ prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 }),
        );
        return;
      }
      json(404, { error: "no such endpoint" });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` })));
}

// ───────── processes: only our own children, by their handles

const children = new Set();

/** A CLI command of the service (`node --import tsx src/cli.ts …`), in RUN (no .env there), its output in a log file. */
function cli(env, args, logName) {
  const log = fs.openSync(path.join(RUN, logName), "a");
  try {
    const r = spawnSync(process.execPath, ["--import", TSX, path.join(SERVICE, "src", "cli.ts"), ...args], {
      cwd: RUN,
      env,
      stdio: ["ignore", log, log],
      windowsHide: true,
      timeout: 5 * 60_000,
    });
    if (r.status !== 0) throw new Error(`the service's ${args[0]} failed (exit ${r.status ?? r.signal}); see ${rel(path.join(RUN, logName))}`);
  } finally {
    fs.closeSync(log);
  }
}

function startService(env, port) {
  const log = fs.openSync(path.join(RUN, "service.log"), "a");
  let child;
  try {
    child = spawn(process.execPath, ["--enable-source-maps", "--import", TSX, path.join(SERVICE, "tests", "helpers", "e2e-server.ts")], {
      cwd: RUN,
      env,
      stdio: ["ignore", log, log],
      windowsHide: true,
    });
  } finally {
    fs.closeSync(log);
  }
  children.add(child);
  child.once("exit", () => children.delete(child));
  return (async () => {
    const until = Date.now() + 90_000;
    while (Date.now() < until) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the service exited during start-up; see ${rel(path.join(RUN, "service.log"))}`);
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (r.ok) return child;
      } catch {
        // not listening yet
      }
      await sleep(500);
    }
    throw new Error(`the service did not answer /api/health in 90 s; see ${rel(path.join(RUN, "service.log"))}`);
  })();
}

async function stopChildren() {
  for (const child of [...children]) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const gone = new Promise((r) => child.once("exit", r));
    child.kill();
    await Promise.race([gone, sleep(10_000)]);
    // Still there (Windows: the kill is TerminateProcess, so this is not expected): its own pid, its own tree, nothing by name.
    if (child.exitCode === null && child.signalCode === null && process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    }
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** The environment of the service and its CLI: what Windows and node need to run, and the configuration built here — nothing else. */
function serviceEnvironment({ databaseUrl, port, vendor }) {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "SystemDrive", "SYSTEMDRIVE", "windir", "WINDIR", "COMSPEC", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "HOME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"];
  const base = Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  const models = [
    { id: "look-small", label: "小快模型", tier: "free", protocol: "openai_chat", baseUrl: `${vendor}/deploy/v1`, apiKeyEnv: "ADMINLOOK_KEY_A", model: "glm-4.7-flash", inputMicroPerToken: 150, outputMicroPerToken: 600, maxOutputTokens: 2048, contextTokens: 32000, vision: false, pdf: false, reasoning: [] },
    { id: "acme/chat-large", label: "Acme 大模型", tier: "paid", protocol: "openai_chat", baseUrl: `${vendor}/deploy/v1`, apiKeyEnv: "ADMINLOOK_KEY_A", model: "gpt-4.1-mini", inputMicroPerToken: 3000, outputMicroPerToken: 15000, maxOutputTokens: 8192, contextTokens: 200000, vision: true, pdf: true, reasoning: ["low", "medium", "high"] },
    { id: "lab/vision-mini", label: "视觉小模型", tier: "paid", protocol: "openai_chat", baseUrl: `${vendor}/lab/v1`, apiKeyEnv: "ADMINLOOK_KEY_B", model: "glm-4.6v-flash", inputMicroPerToken: 500, outputMicroPerToken: 2000, maxOutputTokens: 4096, contextTokens: 64000, vision: true, pdf: false, reasoning: [] },
  ];
  return {
    ...base,
    DATABASE_URL: databaseUrl,
    APP_ORIGIN: `http://127.0.0.1:${port}`,
    ADMIN_ORIGIN: `http://admin.localhost:${port}`,
    AUTH_SECRET: secret(randomBytes(36).toString("base64url")),
    ADMIN_AUTH_SECRET: secret(randomBytes(36).toString("base64url")),
    PROVIDER_KEY_SECRET: secret(randomBytes(36).toString("base64url")),
    ADMIN_DIST: path.join(ADMIN, "dist"),
    BLOB_DIR: path.join(RUN, "blobs"),
    PORT: String(port),
    HOST: "127.0.0.1",
    REGISTRATION_MODE: "invite",
    // Agents reachable by other people, so that one person can report another's Agent (POST /api/reports).
    SOCIAL: JSON.stringify({ enabled: true }),
    MAIL_MODE: "outbox",
    SWEEP_INTERVAL_MINUTES: "0",
    // The test-only entry's: the site models at the stand-in on 127.0.0.1, and the official prices of what it lists.
    NODE_ENV: "test",
    E2E_SITE_MODELS: JSON.stringify(models),
    E2E_CATALOGUE_COSTS: JSON.stringify(STAND_IN_PRICES),
    CATALOG_REFRESH: JSON.stringify({ enabled: false }),
    // Pictures priced (a made-up gateway on an *.invalid address; nothing is ever drawn): 每日额度 shows the price of a picture.
    IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: "https://pictures.adminlook.invalid/v1", apiKeyEnv: "ADMINLOOK_KEY_A", pointsMicro: 25_000_000, costMicroUsd: 25_000 }, siteUsdPerDay: 5 }),
    // One of the two key variables the models name has a (made-up) value: the page shows 部署变量 for it, 未设置 for the other.
    ADMINLOOK_KEY_A: secret(`adminlook-not-a-key-${randomBytes(8).toString("hex")}`),
    // The iOS app's ids, well-formed and made up; no APNs key: the 手机推送 row has nothing yet.
    APPLE_TEAM_ID: "ADMLOOK123",
    APPLE_BUNDLE_ID: "org.example.adminlook",
    TSX_TSCONFIG_PATH: path.join(SERVICE, "tsconfig.json"),
  };
}

// ───────── the admin app's build

function newestMtime(p) {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const entry of fs.readdirSync(p)) {
    if (entry === "node_modules" || entry === "dist") continue;
    newest = Math.max(newest, newestMtime(path.join(p, entry)));
  }
  return newest;
}

function buildAdminIfStale() {
  const npm = (args, logName) => {
    const log = fs.openSync(path.join(RUN, logName), "a");
    try {
      const r = spawnSync(`npm ${args}`, { cwd: ADMIN, shell: true, stdio: ["ignore", log, log], windowsHide: true, timeout: 10 * 60_000 });
      if (r.status !== 0) throw new Error(`npm ${args} in app/admin failed; see ${rel(path.join(RUN, logName))}`);
    } finally {
      fs.closeSync(log);
    }
  };
  if (!fs.existsSync(path.join(ADMIN, "node_modules"))) {
    say("app/admin: node_modules missing — npm ci");
    npm("ci", "admin-npm-ci.log");
  }
  const index = path.join(ADMIN, "dist", "index.html");
  const inputs = ["src", "index.html", "vite.config.mjs", "package.json", "package-lock.json"].map((f) => path.join(ADMIN, f)).filter((f) => fs.existsSync(f));
  const built = fs.existsSync(index) ? fs.statSync(index).mtimeMs : 0;
  if (built > 0 && Math.max(...inputs.map(newestMtime)) <= built) {
    say("app/admin: dist is current");
    return;
  }
  say("app/admin: building (npm run build)");
  npm("run build", "admin-build.log");
  if (!fs.existsSync(index)) throw new Error("app/admin's build wrote no dist/index.html");
}

// ───────── the outbox (MAIL_MODE=outbox: every mail is only a row)

async function newestLink(databaseUrl, recipient, kind) {
  const { Client } = serviceRequire("pg");
  const c = new Client({ connectionString: databaseUrl });
  await c.connect();
  try {
    for (let i = 0; i < 40; i++) {
      const { rows } = await c.query("select body from mail_outbox where lower(recipient) = lower($1) and kind = $2 order by id desc limit 1", [recipient, kind]);
      const link = rows[0] ? /https?:\/\/\S+/.exec(rows[0].body)?.[0] : undefined;
      if (link) return secret(link);
      await sleep(250);
    }
    throw new Error(`no ${kind} mail with a link was written`);
  } finally {
    await c.end();
  }
}

// ───────── an authenticator (RFC 6238 over RFC 4226, SHA-1, 6 digits, 30 s)

function base32(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of text.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "")) {
    const i = alphabet.indexOf(ch);
    if (i < 0) throw new Error("the authenticator key is not base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totp(key, atMs) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(Math.floor(atMs / 30_000)));
  const mac = createHmac("sha1", base32(key)).update(message).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(binary % 1_000_000).padStart(6, "0");
}

let lastWindow = -1;
/** A code of a window not used before, with at least 4 s of it left (a code is never sent twice). */
async function freshCode(key) {
  for (;;) {
    const now = Date.now();
    const windowNo = Math.floor(now / 30_000);
    const left = 30_000 - (now % 30_000);
    if (windowNo !== lastWindow && left > 4_000) {
      lastWindow = windowNo;
      return secret(totp(key, now));
    }
    await sleep(left + 250);
  }
}

// ───────── the people's site (seeding through its own routes)

async function signUpPerson(app, databaseUrl, { handle, name, email, password, inviteCode }) {
  const r = await fetch(`${app}/api/register`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", origin: app },
    // (No terms fields: the site does not require them unless LEGAL says so, and this one does not.)
    body: JSON.stringify({ inviteCode, email, password, displayName: name, handle }),
  });
  if (r.status !== 201) throw new Error(`signing up @${handle} was answered ${r.status} ${(await r.text()).slice(0, 200)}`);
  // The address verified by its own mail's link, as the person would click it (this is when the invite's use is taken).
  const verify = await fetch(await newestLink(databaseUrl, email, "verify_email"), { redirect: "manual" });
  if (verify.status >= 400) throw new Error(`verifying @${handle}'s address was answered ${verify.status}`);
}

/**
 * A person signed in on the people's site: `call(method, path, body)` → the answer's JSON, with a cookie jar of its own (each value kept
 * as a secret) and the site's Origin on every write. A refusal names the route, the status and the error code alone.
 */
async function personSession(app, { email, password }) {
  const jar = new Map();
  const call = async (method, p, body) => {
    const headers = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET") headers.origin = app;
    if (jar.size > 0) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const r = await fetch(new URL(p, app), { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    for (const c of r.headers.getSetCookie?.() ?? []) {
      const pair = c.split(";")[0];
      const at = pair.indexOf("=");
      if (at <= 0) continue;
      const value = secret(pair.slice(at + 1).trim());
      if (value === "" || /max-age=0/i.test(c)) jar.delete(pair.slice(0, at).trim());
      else jar.set(pair.slice(0, at).trim(), value);
    }
    const text = await r.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (r.status < 200 || r.status >= 300) throw new Error(`${method} ${p} was answered ${r.status} ${typeof json?.error === "string" ? json.error : ""}`);
    return json;
  };
  await call("POST", "/api/auth/sign-in/email", { email, password });
  return call;
}

// ───────── the browser

function takeLock() {
  return (async () => {
    let waited = 0;
    for (;;) {
      try {
        fs.mkdirSync(LOCK);
        if (waited > 0) say(`took the Playwright lock after ${Math.round(waited / 1000)} s`);
        return true;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
      if (waited % 30_000 === 0) say(`the Playwright lock (${LOCK}) is held by another run; waiting`);
      if (waited > 45 * 60_000) throw new Error("waited 45 minutes for the Playwright lock; giving up");
      await sleep(5_000);
      waited += 5_000;
    }
  })();
}
const releaseLock = () => {
  try {
    fs.rmdirSync(LOCK);
  } catch {
    // not ours or already gone
  }
};

async function launchBrowser() {
  const { chromium } = createRequire(path.join(WEB, "package.json"))("playwright");
  // admin.localhost to this machine, whatever the system's resolver does with *.localhost (Chromium's own rule, made explicit).
  const args = ["--host-resolver-rules=MAP admin.localhost 127.0.0.1"];
  try {
    return await chromium.launch({ args });
  } catch (err) {
    if (!/Executable doesn't exist|browserType\.launch/i.test(String(err?.message))) throw err;
    say("Playwright's Chromium is not installed; using the installed Chrome");
    return chromium.launch({ channel: "chrome", args });
  }
}

/** A pattern for a button's text: antd puts a space between the two characters of a two-character Chinese label (「取 消」). */
const label = (text) => new RegExp(`^\\s*${[...text].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*")}\\s*$`);

async function quiet(page) {
  await page
    .waitForFunction(() => !document.querySelector(".ant-spin-spinning, .ant-btn-loading, .ant-spin-fullscreen-show, .ant-skeleton-active"), null, { timeout: 20_000 })
    .catch(() => {});
  await page.waitForTimeout(400);
}

/** The title a person sees: the open dialog's (and its receipt's), else the drawer's, else the page's own heading. */
function visibleTitle(page) {
  return page.evaluate(() => {
    const shown = (el) => el !== null && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
    const text = (el) => el.textContent.trim().replace(/\s+/g, " ");
    const modal = [...document.querySelectorAll(".ant-modal")].filter(shown).at(-1);
    if (modal) {
      const title = modal.querySelector(".ant-modal-title");
      const result = [...modal.querySelectorAll(".ant-result-title")].find(shown);
      return [title ? text(title) : "", result ? text(result) : ""].filter(Boolean).join(" › ");
    }
    const drawer = [...document.querySelectorAll(".ant-drawer-open .ant-drawer-title")].find(shown);
    if (drawer) return text(drawer);
    const scope = document.querySelector("[data-testid=page]") ?? document;
    for (const sel of [".ant-result-title", "h4", ".ant-card-head-title"]) {
      const el = [...scope.querySelectorAll(sel)].find(shown);
      if (el) return text(el);
    }
    return document.title;
  });
}

/** What scrolls sideways on the screen as it is: the document, or anything in it that scrolls and is wider than itself (a table too). */
function sidewaysScrollers(page) {
  return page.evaluate(() => {
    const scrolls = (el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowX);
    const wider = (el) => el.scrollWidth > el.clientWidth + 1 && el.getClientRects().length > 0;
    const named = (el) => el.getAttribute("data-testid") ?? (String(el.className).split(" ")[0] || el.tagName.toLowerCase());
    const found = [...document.querySelectorAll("body *")].filter((el) => scrolls(el) && wider(el)).map(named);
    return wider(document.scrollingElement) ? ["document", ...found] : found;
  });
}

/**
 * Scrolls what scrolls up and down on the screen — the page's own area and an open dialog's wrapper — to its end or back to its top;
 * whether anything was longer than its window.
 */
function scrollAll(page, to) {
  return page.evaluate((to) => {
    let longer = false;
    for (const el of [document.querySelector("[data-testid=page]"), ...document.querySelectorAll(".ant-modal-wrap")]) {
      if (!el || el.scrollHeight <= el.clientHeight + 1) continue;
      longer = true;
      el.scrollTop = to === "bottom" ? el.scrollHeight : 0;
    }
    return longer;
  }, to);
}

let shotNo = 0;
/**
 * The current screen at both sizes (`only`: one of them), masked where it shows a secret; one line per file, then its title. At a
 * phone's width nothing of the page may scroll sideways (every list is cards there): the walk stops if something does. `bottom`: where
 * the screen is longer than the window, a second picture of it scrolled to its end (`<nn>-<what>-bottom-<size>.png`).
 */
async function shoot(page, what, { mask = [], only = null, bottom = false } = {}) {
  shotNo += 1;
  const stem = `${String(shotNo).padStart(2, "0")}-${what}`;
  let title = "";
  for (const size of SIZES.filter((s) => only === null || s.tag === only)) {
    await page.setViewportSize({ width: size.width, height: size.height });
    await quiet(page);
    if (bottom) await scrollAll(page, "top");
    const file = path.join(OUT, `${stem}-${size.tag}.png`);
    await page.screenshot({ path: file, animations: "disabled", caret: "hide", mask: mask.map((m) => m(page)) });
    say(`wrote ${rel(file)}`);
    if (bottom && (await scrollAll(page, "bottom"))) {
      await page.waitForTimeout(200);
      const lower = path.join(OUT, `${stem}-bottom-${size.tag}.png`);
      await page.screenshot({ path: lower, animations: "disabled", caret: "hide", mask: mask.map((m) => m(page)) });
      say(`wrote ${rel(lower)}`);
      await scrollAll(page, "top");
    }
    if (title === "") title = await visibleTitle(page);
    if (size.width < 768) {
      const sideways = await sidewaysScrollers(page);
      if (sideways.length > 0) throw new Error(`${what} at ${size.width} px scrolls sideways: ${sideways.join(", ")}`);
    }
  }
  say(`  ${what}: title «${title}»`);
  if (only !== "1280") {
    await page.setViewportSize({ width: 1280, height: 800 });
    await quiet(page);
  }
}

/** Waits for a dialog's receipt (a success result in it), or fails with the refusal it shows. */
async function receipt(dialog) {
  const until = Date.now() + 45_000;
  while (Date.now() < until) {
    if (await dialog.locator(".ant-result-success").isVisible().catch(() => false)) return;
    const refusal = dialog.locator(".ant-alert-error");
    if (await refusal.isVisible().catch(() => false)) throw new Error(`refused: ${(await refusal.innerText()).trim()}`);
    await sleep(200);
  }
  throw new Error("no receipt within 45 s");
}

/** Waits until `ready` is visible, or fails with the error the screen shows. */
async function next(page, ready, what) {
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    if (await ready.isVisible().catch(() => false)) return;
    const err = page.locator(".ant-alert-error").first();
    if (await err.isVisible().catch(() => false)) throw new Error(`${what}: ${(await err.innerText()).trim()}`);
    await sleep(200);
  }
  throw new Error(`${what}: the next screen did not come within 30 s`);
}

/** The second factor in a dialog (a money or site-key command): the address when asked, the password, a fresh code. */
async function prove(dialog, op) {
  const address = dialog.getByLabel("登录邮箱", { exact: true });
  if (await address.isVisible().catch(() => false)) await address.fill(op.email);
  await dialog.getByLabel("密码", { exact: true }).fill(op.password);
  await dialog.getByLabel("验证码", { exact: true }).fill(await freshCode(op.key));
}

async function menu(page, name) {
  await page.getByRole("menuitem", { name }).click();
  await page.locator("[data-testid=page] h4", { hasText: name }).first().waitFor();
  await quiet(page);
}

// ───────── 模型与功能 and 供应商: the five walks, counted, and every screen at 1280 and 375 px in both themes

/** The two pages' screens: 1280×800 and 375×812 (an owner's phone), light and dark. */
const SITE_SIZES = [
  { tag: "1280", width: 1280, height: 800 },
  { tag: "375", width: 375, height: 812 },
];
const THEMES = ["light", "dark"];
let siteShotNo = 0;

/** The screen as it is now at both sizes in both themes (`site-<nn>-<what>-<theme>-<size>.png`); at 375 px nothing may scroll sideways. */
async function shootSite(page, what) {
  siteShotNo += 1;
  const stem = `site-${String(siteShotNo).padStart(2, "0")}-${what}`;
  let title = "";
  for (const theme of THEMES) {
    await page.emulateMedia({ colorScheme: theme });
    for (const size of SITE_SIZES) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await quiet(page);
      const file = path.join(OUT, `${stem}-${theme}-${size.tag}.png`);
      await page.screenshot({ path: file, animations: "disabled", caret: "hide" });
      say(`wrote ${rel(file)}`);
      if (title === "") title = await visibleTitle(page);
      if (size.tag === "375") {
        const sideways = await sidewaysScrollers(page);
        if (sideways.length > 0) throw new Error(`${what} at 375 px (${theme}) scrolls sideways: ${sideways.join(", ")}`);
      }
    }
  }
  say(`  ${what}: title «${title}»`);
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await quiet(page);
}

/** The walks' counts: what the owner taps and types (data), and the password and code asked (proof), per walk. */
const walks = [];
let current = null;
const begin = (name, design) => {
  current = { name, design, taps: 0, typed: 0, proofs: 0 };
  walks.push(current);
};
const tap = async (locator) => {
  if (current) current.taps += 1;
  await locator.click();
};
const typeIn = async (locator, value) => {
  if (current) current.typed += 1;
  await locator.fill(value);
};

/** The password dialog of these pages, when the service asks (once per 15 minutes; every time for a new recipient). */
async function proofIfAsked(page, op) {
  const d = page.locator(".ant-modal", { hasText: "确认是你本人" });
  try {
    await d.waitFor({ timeout: 3000 });
  } catch {
    return false;
  }
  const address = d.getByLabel("登录邮箱", { exact: true });
  if (await address.isVisible().catch(() => false)) await address.fill(op.email);
  await d.getByLabel("密码", { exact: true }).fill(op.password);
  await d.getByLabel("验证码", { exact: true }).fill(await freshCode(op.key));
  if (current) current.proofs += 1;
  await tap(d.getByRole("button", { name: label("确认") }));
  await d.waitFor({ state: "detached", timeout: 30_000 });
  return true;
}

/** Waits for the page's success line (a message), or fails with the error a drawer or the page shows. */
async function saved(page, what) {
  const until = Date.now() + 45_000;
  while (Date.now() < until) {
    if (await page.locator(".ant-message-success").first().isVisible().catch(() => false)) {
      await page.locator(".ant-message-success").first().waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
      return;
    }
    // (The page's own red line about a model without a key is no refusal: only a drawer's, a dialog's or a message.)
    const err = page.locator(".ant-drawer-open .ant-alert-error, .ant-modal .ant-alert-error, .ant-message-error").first();
    if (await err.isVisible().catch(() => false)) throw new Error(`${what}: ${(await err.innerText()).trim()}`);
    await sleep(200);
  }
  throw new Error(`${what}: no success within 45 s`);
}

const drawer = (page) => page.locator(".ant-drawer-open .ant-drawer-content-wrapper").last();
const siteKey = () => secret(`adminlook-vendor-key-${randomBytes(8).toString("hex")}`);

/** Connects 其他地址 at `address` with a key, ticks `extra` beside the preselected model, offers them to everybody. */
async function connectVendor(page, op, address, extra = []) {
  await drawer(page).waitFor();
  await tap(drawer(page).getByRole("button", { name: /其他地址/ }));
  await typeIn(drawer(page).locator(`input[aria-label="地址"]`), address);
  await typeIn(drawer(page).locator(`input[aria-label="密钥"]`), siteKey());
  return async (shots) => {
    await tap(drawer(page).getByRole("button", { name: label("连接") }));
    await drawer(page).getByText(/拿到模型列表/).waitFor({ timeout: 45_000 });
    await drawer(page).getByText(/试过了，能用/).first().waitFor({ timeout: 45_000 });
    for (const name of extra) {
      await tap(drawer(page).getByRole("checkbox", { name }));
      await drawer(page).getByText(/试过了，能用/).nth(1).waitFor({ timeout: 45_000 });
    }
    if (shots) await shootSite(page, "connect-tried");
    await tap(drawer(page).getByRole("button", { name: label("给大家用") }));
    await proofIfAsked(page, op);
    await saved(page, "offering the models");
  };
}

async function siteWalks(page, op, vendor) {
  // The page as the deployment left it: its models (one without a key: the red line on top), the jobs.
  await menu(page, "模型与功能");
  await shootSite(page, "models-deployment");

  begin("1 first set-up (slice 1: a vendor connected, two chat models offered; memory and looks keep what they used)", "5 typed / 15 taps (with judgements, drawing, search, mail: slice 4)");
  await tap(page.getByRole("button", { name: label("添加模型") }));
  await drawer(page).waitFor();
  await shootSite(page, "add-pick");
  const first = await connectVendor(page, op, `${vendor}/relay-one/v1`, ["GPT-4.1 mini"]);
  await shootSite(page, "add-key");
  await first(true);
  await shootSite(page, "models-after-connect");

  begin("2 add a vendor, offer one model", "1 typed / 5 taps");
  await tap(page.getByRole("button", { name: label("添加模型") }));
  const second = await connectVendor(page, op, `${vendor}/relay-two/v1`);
  await second(false);

  // The jobs' picker, looked at (not changed): 描述 Agent 的样子.
  await page.locator(".ant-table-row", { hasText: "描述 Agent 的样子" }).getByRole("button", { name: label("换") }).click();
  await drawer(page).waitFor();
  await shootSite(page, "job-look");
  await page.keyboard.press("Escape");
  await drawer(page).waitFor({ state: "detached" }).catch(() => {});

  // A model's settings, looked at: 设置.
  await page.locator(".ant-table-row", { hasText: "小快模型" }).first().getByRole("button", { name: label("设置") }).click();
  await drawer(page).waitFor();
  await shootSite(page, "model-settings");
  await page.keyboard.press("Escape");
  await drawer(page).waitFor({ state: "detached" }).catch(() => {});

  // 供应商.
  await menu(page, "供应商");
  await shootSite(page, "vendors");

  begin("3 a key expired: a new one pasted, tried, used everywhere it was", "1 typed / 2 taps (from the mail's link)");
  await tap(page.locator(".ant-table-row").filter({ has: page.getByRole("button", { name: label("打开") }) }).first().getByRole("button", { name: label("打开") }));
  await drawer(page).waitFor();
  await shootSite(page, "vendor-open");
  await tap(drawer(page).getByRole("button", { name: label("换一把") }));
  await typeIn(drawer(page).locator(`input[aria-label="新密钥"]`), siteKey());
  await tap(drawer(page).getByRole("button", { name: label("换上") }));
  await proofIfAsked(page, op);
  await saved(page, "changing the key");
  await page.keyboard.press("Escape");
  await drawer(page).waitFor({ state: "detached" }).catch(() => {});

  begin("4 a better model (slice 1: offered beside the old one in walk 2; the old one no longer offered to new people — replacing everywhere is slice 3)", "0 typed / 4 taps");
  await menu(page, "模型与功能");
  await tap(page.locator(".ant-table-row", { hasText: "小快模型" }).first().getByRole("button", { name: label("设置") }));
  await tap(drawer(page).getByRole("radio", { name: /不再给新的人选/ }));
  await tap(drawer(page).getByRole("button", { name: label("保存") }));
  await proofIfAsked(page, op);
  await saved(page, "taking the old model off for new people");
  await shootSite(page, "models-after-settings");

  begin("5 something fails now: the red line on top → its vendor → moved in, a key pasted", "0 typed / 2 taps (a refused or busy vendor: slice 3)");
  await tap(page.getByRole("button", { name: label("去供应商") }));
  await page.locator("[data-testid=page] h4", { hasText: "供应商" }).waitFor();
  await quiet(page);
  await tap(page.locator(".ant-table-row", { hasText: "来自部署配置" }).filter({ hasText: "视觉小模型" }).getByRole("button", { name: label("搬进后台") }));
  await proofIfAsked(page, op);
  await saved(page, "moving the route in");
  await tap(page.locator(".ant-table-row").filter({ hasText: "视觉小模型" }).getByRole("button", { name: label("打开") }));
  await drawer(page).waitFor();
  await tap(drawer(page).getByRole("button", { name: label("换一把") }));
  await typeIn(drawer(page).locator(`input[aria-label="新密钥"]`), siteKey());
  await tap(drawer(page).getByRole("button", { name: label("换上") }));
  await proofIfAsked(page, op);
  await saved(page, "giving the moved-in route its key");
  await page.keyboard.press("Escape");
  await drawer(page).waitFor({ state: "detached" }).catch(() => {});
  await shootSite(page, "vendors-after");
  current = null;

  // 历史版本: the version before the last one restored, and the page after it.
  await menu(page, "模型与功能");
  await shootSite(page, "models-all-well");
  await page.getByRole("button", { name: label("历史版本") }).click();
  await drawer(page).waitFor();
  await shootSite(page, "versions");
  await drawer(page).getByRole("button", { name: label("恢复到这一版") }).first().click();
  await proofIfAsked(page, op);
  await saved(page, "restoring the version before");
  await shootSite(page, "models-after-restore");

  fs.writeFileSync(path.join(OUT, "walks.json"), `${JSON.stringify(walks, null, 2)}\n`);
  for (const w of walks) say(`walk ${w.name}: ${w.typed} typed, ${w.taps} taps, ${w.proofs} password-and-code (design: ${w.design})`);
}

// ───────── the walk

async function walk(page, { setupLink, op, app, databaseUrl, vendor }) {
  const dialog = page.getByRole("dialog");
  const masked = {
    enrolment: [(p) => p.locator(".ant-qrcode"), (p) => p.locator("[data-testid=backup-codes]"), (p) => p.locator("code")],
    invite: [(p) => p.locator("[data-testid=invite-code]")],
  };

  // 设置密码 (the setup link from the outbox)
  await page.goto(setupLink);
  await page.getByLabel("新密码").waitFor();
  await shoot(page, "setup-password");
  await page.getByLabel("新密码").fill(op.password);
  await page.getByLabel("再输入一次").fill(op.password);
  await page.getByRole("button", { name: label("设置密码") }).click();
  await next(page, page.locator(".ant-result-success"), "setting the password");
  await shoot(page, "setup-password-done");

  // 登录 → an enrolment-only session (no authenticator yet)
  await page.getByRole("button", { name: label("去登录") }).click();
  await page.getByLabel("密码", { exact: true }).waitFor();
  await shoot(page, "sign-in");
  const email = page.getByLabel("邮箱", { exact: true });
  if ((await email.inputValue()) === "") await email.fill(op.email);
  await page.getByLabel("密码", { exact: true }).fill(op.password);
  await page.getByRole("button", { name: label("下一步") }).click();

  // 绑定验证器
  await next(page, page.locator(".ant-card-head-title", { hasText: "绑定验证器" }), "signing in with the password");
  await shoot(page, "enrol-password");
  await page.getByLabel("密码", { exact: true }).fill(op.password);
  await page.getByRole("button", { name: label("下一步") }).click();
  const key = page.locator("code").filter({ hasText: /^[A-Z2-7=]{16,}$/ }).first();
  await next(page, key, "starting the enrolment");
  op.key = secret((await key.innerText()).trim());
  await page.getByRole("checkbox", { name: "我已经离线保存好备用码" }).check();
  await shoot(page, "enrol-scan-and-codes", { mask: masked.enrolment });
  await page.getByLabel("验证器上的 6 位验证码").fill(await freshCode(op.key));
  await page.getByRole("button", { name: label("完成绑定") }).click();
  await next(page, page.locator("[data-testid=shell]"), "finishing the enrolment");

  if (SITE_ONLY) {
    await page.locator("[data-testid=page] h4", { hasText: "邀请码" }).waitFor();
    await siteWalks(page, op, vendor);
    return;
  }

  // 邀请码: one made (two sign-ups), the list, the revoke dialog
  await page.locator("[data-testid=page] h4", { hasText: "邀请码" }).waitFor();
  await quiet(page);
  await shoot(page, "invites-empty");
  await page.getByRole("button", { name: label("生成邀请码") }).click();
  await dialog.getByLabel("可以注册几次").fill("2");
  await shoot(page, "invite-create-dialog");
  await dialog.getByRole("button", { name: label("生成邀请码") }).click();
  await receipt(dialog);
  const inviteCode = secret((await dialog.locator("[data-testid=invite-code] strong").innerText()).trim());
  await shoot(page, "invite-created", { mask: masked.invite });
  await dialog.getByRole("button", { name: label("完成") }).click();
  await dialog.waitFor({ state: "detached" });
  await shoot(page, "invites-list");
  await page.getByRole("button", { name: label("按编号作废") }).click();
  await dialog.waitFor();
  await shoot(page, "invite-revoke-dialog");
  await dialog.getByRole("button", { name: label("取消") }).click();
  await dialog.waitFor({ state: "detached" });

  // Two people sign up with that invite, through the people's own routes.
  const people = [
    { handle: "mika_look", name: "Mika", email: "mika@adminlook.example.test" },
    { handle: "ren_look", name: "任然", email: "ren@adminlook.example.test" },
  ];
  for (const p of people) {
    p.password = secret(randomBytes(15).toString("base64url"));
    await signUpPerson(app, databaseUrl, { ...p, inviteCode });
  }
  say(`signed up @${people[0].handle} and @${people[1].handle} with the invite`);

  // Four Agents of the first person (no model: nothing is called), each reported by the second through the people's own route — one
  // note with markup and a second line, which 查看举报材料 must show as plain text.
  const owner = await personSession(app, people[0]);
  const agentIds = [];
  for (const [namePart, name] of [["helper", "小助手"], ["painter", "画画"], ["quiz", "出题"], ["news", "新闻"]]) {
    agentIds.push((await owner("POST", "/api/agents", { namePart, name })).id);
  }
  const reporter = await personSession(app, people[1]);
  const reportIds = [];
  for (const [i, reason, note] of [
    [0, "spam", "一直发广告链接，让我去别的网站买东西。"],
    [1, "harassment", "说话很难听。<b>这里有尖括号</b> & 符号，应当原样显示。\n这是第二行。"],
    [2, "privacy", undefined],
    [3, "other", "不确定是不是问题，先报一下。"],
  ]) {
    reportIds.push((await reporter("POST", "/api/reports", { agentId: agentIds[i], reason, ...(note === undefined ? {} : { note }) })).id);
  }
  say(`@${people[1].handle} reported ${reportIds.length} Agents of @${people[0].handle}`);

  // The menu as a drawer, on a phone's width only.
  await page.setViewportSize({ width: PHONE, height: 844 });
  await quiet(page);
  await page.getByRole("button", { name: label("菜单") }).click();
  await page.locator(".ant-drawer-open .ant-menu").waitFor();
  await shoot(page, "menu-drawer", { only: String(PHONE) });
  await page.keyboard.press("Escape");
  await page.locator(".ant-drawer-open").waitFor({ state: "detached" }).catch(() => {});
  await page.setViewportSize({ width: 1280, height: 800 });
  await quiet(page);

  // 找人 → the person page
  const find = async (address) => {
    await menu(page, "找人");
    await page.getByPlaceholder("完整的邮箱、用户名或 ID").fill(address);
    await page.getByRole("button", { name: label("查找") }).click();
    await page.locator(".ant-table-row").first().waitFor();
    await quiet(page);
  };
  await menu(page, "找人");
  await shoot(page, "people-lookup");
  await find(people[0].email);
  await shoot(page, "people-found");
  await page.getByRole("button", { name: label("打开") }).first().click();
  await page.locator("[data-testid=page] h4", { hasText: `@${people[0].handle}` }).waitFor();
  await shoot(page, "person");

  // 关联为我的个人账号: the dialog, its receipt, the link from the outbox opened in this browser, confirmed.
  await page.getByRole("button", { name: /关联为我的个人账号/ }).click();
  await dialog.waitFor();
  await shoot(page, "person-link-dialog");
  await dialog.getByRole("button", { name: label("发送确认邮件") }).click();
  await receipt(dialog);
  await shoot(page, "person-link-sent");
  await dialog.getByRole("button", { name: label("完成") }).click();
  await dialog.waitFor({ state: "detached" });
  await page.goto(await newestLink(databaseUrl, people[0].email, "operator_setup"));
  await page.getByRole("button", { name: label("确认关联") }).waitFor();
  await shoot(page, "link-account");
  await page.getByRole("button", { name: label("确认关联") }).click();
  await dialog.waitFor();
  await shoot(page, "link-account-dialog");
  await dialog.getByRole("button", { name: label("确认关联") }).click();
  // (This screen closes its dialog on the receipt and says it itself.)
  await next(page, page.locator("[data-testid=page] .ant-result-success"), "confirming the link");
  await shoot(page, "link-account-done");

  // The other person: 发放点数 with the second factor, the ledger, 撤销这笔 and 收回点数 (opened, not sent), the other tabs.
  await find(people[1].email);
  await page.getByRole("button", { name: label("打开") }).first().click();
  await page.locator("[data-testid=page] h4", { hasText: `@${people[1].handle}` }).waitFor();
  await quiet(page);
  await page.getByRole("button", { name: label("发放点数") }).click();
  await dialog.getByLabel("点数", { exact: true }).fill("50");
  await shoot(page, "grant-dialog");
  await prove(dialog, op);
  await dialog.getByRole("button", { name: /^发放 50 点$/ }).click();
  await receipt(dialog);
  await shoot(page, "grant-done");
  await dialog.getByRole("button", { name: label("完成") }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("button", { name: label("撤销这笔") }).first().waitFor();
  await shoot(page, "person-ledger");
  await page.getByRole("button", { name: label("撤销这笔") }).first().click();
  await dialog.waitFor();
  await shoot(page, "reverse-dialog");
  await dialog.getByRole("button", { name: label("取消") }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("button", { name: label("收回点数") }).click();
  await dialog.getByLabel("点数", { exact: true }).fill("10");
  await shoot(page, "take-back-dialog");
  await dialog.getByRole("button", { name: label("取消") }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("tab", { name: "用量" }).click();
  await shoot(page, "person-usage");
  await page.getByRole("tab", { name: "操作记录" }).click();
  await page.locator(".ant-table-row", { hasText: "发放点数" }).first().waitFor();
  await shoot(page, "person-audit");

  // 停用账号 on this (enabled) person: the confirmation with what it would end, SENT with the second factor, the receipt; the page and
  // 找人 saying 已停用 (and the notice mail's state, the audit's row); then 恢复账号, SENT the same way, and the page afterwards.
  const done = async () => {
    await dialog.getByRole("button", { name: label("完成") }).click();
    await dialog.waitFor({ state: "detached" });
    await quiet(page);
  };
  await page.getByRole("tab", { name: "点数流水" }).click();
  await shoot(page, "disable-person-before");
  await page.getByRole("button", { name: label("停用账号") }).click();
  await dialog.getByText(/会立刻结束/).waitFor();
  await shoot(page, "disable-dialog", { bottom: true });
  await prove(dialog, op);
  await dialog.getByRole("button", { name: label("确认停用") }).click();
  await receipt(dialog);
  await shoot(page, "disable-done");
  await done();
  await page.locator("[data-testid=page] .ant-tag", { hasText: "已停用" }).first().waitFor();
  await shoot(page, "disabled-person", { bottom: true });
  await page.getByRole("tab", { name: "操作记录" }).click();
  await page.locator(".ant-table-row", { hasText: "停用账号" }).first().waitFor();
  await shoot(page, "disabled-person-audit");
  await find(people[1].email);
  await shoot(page, "disabled-lookup");
  await page.getByRole("button", { name: label("打开") }).first().click();
  await page.getByRole("button", { name: label("恢复账号") }).waitFor();
  await page.getByRole("button", { name: label("恢复账号") }).click();
  await dialog.waitFor();
  await shoot(page, "restore-dialog", { bottom: true });
  await prove(dialog, op);
  await dialog.getByRole("button", { name: label("确认恢复") }).click();
  await receipt(dialog);
  await shoot(page, "restore-done");
  await done();
  await page.getByRole("button", { name: label("停用账号") }).waitFor();
  await shoot(page, "restored-person");

  // 举报: 驳回举报 of the fourth report first (so one is handled), the three queues, 查看举报材料 of the note with markup, 停用这个 Agent
  // by the first report, and 恢复 Agent from the handled queue — every decision SENT with the second factor.
  const reportRow = (id) => page.locator(`.ant-table-row[data-row-key="${id}"]`);
  await menu(page, "举报");
  await reportRow(reportIds[3]).waitFor();
  await shoot(page, "reports-open-four", { bottom: true });
  await reportRow(reportIds[3]).getByRole("button", { name: label("驳回举报") }).click();
  await dialog.waitFor();
  await shoot(page, "report-dismiss-dialog", { bottom: true });
  await prove(dialog, op);
  await dialog.getByRole("button", { name: label("确认驳回") }).click();
  await receipt(dialog);
  await shoot(page, "report-dismiss-done");
  await done();
  await reportRow(reportIds[3]).waitFor({ state: "detached" });
  await shoot(page, "reports-open", { bottom: true });
  await page.getByRole("tab", { name: "已处理" }).click();
  await reportRow(reportIds[3]).waitFor();
  await shoot(page, "reports-handled");
  await page.getByRole("tab", { name: "形象举报" }).click();
  await page.getByText("没有待处理的形象举报").first().waitFor();
  await shoot(page, "reports-looks");
  await page.getByRole("tab", { name: "待处理" }).click();
  await reportRow(reportIds[1]).waitFor();
  await reportRow(reportIds[1]).getByRole("button", { name: label("查看举报材料") }).click();
  await dialog.waitFor();
  await shoot(page, "report-material-dialog", { bottom: true });
  await prove(dialog, op);
  await dialog.getByRole("button", { name: label("确认查看") }).click();
  await receipt(dialog);
  await dialog.getByText(/这里有尖括号/).waitFor();
  await shoot(page, "report-material-shown", { bottom: true });
  await done();
  await reportRow(reportIds[0]).getByRole("button", { name: label("停用这个 Agent") }).click();
  await dialog.waitFor();
  await shoot(page, "report-disable-agent-dialog", { bottom: true });
  await prove(dialog, op);
  await dialog.getByRole("button", { name: label("确认停用") }).click();
  await receipt(dialog);
  await shoot(page, "report-disable-agent-done");
  await done();
  await reportRow(reportIds[0]).waitFor({ state: "detached" });
  await page.getByRole("tab", { name: "已处理" }).click();
  await reportRow(reportIds[0]).getByRole("button", { name: label("恢复 Agent") }).waitFor();
  await shoot(page, "reports-handled-after", { bottom: true });
  await reportRow(reportIds[0]).getByRole("button", { name: label("恢复 Agent") }).click();
  await dialog.waitFor();
  await shoot(page, "report-enable-agent-dialog", { bottom: true });
  await prove(dialog, op);
  await dialog.getByRole("button", { name: label("确认恢复") }).click();
  await receipt(dialog);
  await shoot(page, "report-enable-agent-done");
  await done();
  await reportRow(reportIds[0]).getByRole("button", { name: label("恢复 Agent") }).waitFor({ state: "detached" });
  await shoot(page, "reports-handled-restored", { bottom: true });

  // 外部服务: the list, the 手机推送 row's dialog (更换, or 填写 while it has no key), empty; a chat-model row's, for comparison.
  await menu(page, "外部服务");
  await page.locator(".ant-table-row", { hasText: "手机推送（iOS 通知）" }).waitFor();
  await shoot(page, "services");
  const keyButton = /^\s*(更\s*换|填\s*写)\s*$/;
  await page.locator(".ant-table-row", { hasText: "手机推送（iOS 通知）" }).getByRole("button", { name: keyButton }).click();
  await dialog.waitFor();
  await shoot(page, "services-push-dialog");
  await dialog.getByRole("button", { name: label("取消") }).click();
  await dialog.waitFor({ state: "detached" });
  await page.locator(".ant-table-row", { hasText: "聊天模型" }).first().getByRole("button", { name: keyButton }).click();
  await dialog.waitFor();
  await shoot(page, "services-key-dialog");
  await dialog.getByRole("button", { name: label("取消") }).click();
  await dialog.waitFor({ state: "detached" });

  // 模型与功能 and 供应商: the five walks, counted (below).
  await siteWalks(page, op, vendor);

  // 每日额度: the list (today's values, where they come from, what happens next) and the last changes; 修改 on 每人每天 to 300 (today's
  // → new and from the next reset), SAVED with the second factor; the row afterwards (the change waiting, 撤回) and the list of changes;
  // 撤回's dialog (opened, not sent); 修改 on a search to 7, SAVED — the row then 后台改过 with 恢复 — and 恢复's dialog (not sent).
  await menu(page, "每日额度");
  const free = page.locator("[data-row-key=freeDaily]");
  await free.first().waitFor();
  await shoot(page, "site-numbers", { bottom: true });
  await free.getByRole("button", { name: label("修改") }).first().click();
  await dialog.waitFor();
  await dialog.getByLabel("新的数量（点）").fill("300");
  await dialog.locator("[data-testid=change]").waitFor();
  await shoot(page, "site-number-edit");
  await prove(dialog, op);
  await dialog.getByRole("button", { name: label("保存") }).click();
  await receipt(dialog);
  await shoot(page, "site-number-saved");
  await dialog.getByRole("button", { name: label("完成") }).click();
  await dialog.waitFor({ state: "detached" });
  await page.locator("[data-next=freeDaily]").first().waitFor();
  await shoot(page, "site-numbers-waiting", { bottom: true });
  await free.getByRole("button", { name: label("撤回") }).first().click();
  await dialog.waitFor();
  await shoot(page, "site-number-withdraw-dialog");
  await dialog.getByRole("button", { name: label("取消") }).click();
  await dialog.waitFor({ state: "detached" });
  const search = page.locator("[data-row-key=searchPrice]");
  await search.getByRole("button", { name: label("修改") }).first().click();
  await dialog.waitFor();
  await dialog.getByLabel("新的数量（点）").fill("7");
  await dialog.locator("[data-testid=change]").waitFor();
  await shoot(page, "site-number-price-edit");
  await prove(dialog, op);
  await dialog.getByRole("button", { name: label("保存") }).click();
  await receipt(dialog);
  await dialog.getByRole("button", { name: label("完成") }).click();
  await dialog.waitFor({ state: "detached" });
  await search.getByRole("button", { name: label("恢复") }).first().waitFor();
  await shoot(page, "site-numbers-after", { bottom: true });
  await search.getByRole("button", { name: label("恢复") }).first().click();
  await dialog.waitFor();
  await shoot(page, "site-number-restore-dialog");
  await dialog.getByRole("button", { name: label("取消") }).click();
  await dialog.waitFor({ state: "detached" });

  // 退出登录 → 登录 again: the code step, the backup-code step, signed in with a code.
  await page.getByRole("button", { name: label("退出登录") }).click();
  await page.getByLabel("密码", { exact: true }).waitFor();
  await shoot(page, "sign-in-again");
  const again = page.getByLabel("邮箱", { exact: true });
  if ((await again.inputValue()) === "") await again.fill(op.email);
  await page.getByLabel("密码", { exact: true }).fill(op.password);
  await page.getByRole("button", { name: label("下一步") }).click();
  await next(page, page.getByLabel("验证码", { exact: true }), "signing in again");
  await shoot(page, "sign-in-code");
  await page.getByRole("button", { name: /用备用码登录/ }).click();
  await page.getByLabel("备用码").waitFor();
  await shoot(page, "sign-in-backup-code");
  await page.getByRole("button", { name: /改用验证码/ }).click();
  await page.getByLabel("验证码", { exact: true }).fill(await freshCode(op.key));
  await page.getByRole("button", { name: label("登录") }).click();
  await next(page, page.locator("[data-testid=shell]"), "signing in with a code");
  await page.locator("[data-testid=page] h4").first().waitFor();
  await shoot(page, "signed-in-again");
}

// ───────── the run

async function main() {
  fs.mkdirSync(RUN, { recursive: true });
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of fs.readdirSync(OUT)) if (SHOT_NAME.test(f) || SITE_SHOT_NAME.test(f) || f === "walks.json" || f === "failure-1280.png") fs.rmSync(path.join(OUT, f));
  for (const f of fs.readdirSync(RUN)) if (f.endsWith(".log")) fs.rmSync(path.join(RUN, f));
  fs.rmSync(path.join(RUN, "blobs"), { recursive: true, force: true });

  const db = databaseUrls();
  let made = false;
  let browser = null;
  let locked = false;
  let vendor = null;
  const cleanUp = async () => {
    if (vendor) await new Promise((r) => vendor.server.close(r)).catch(() => {});
    vendor = null;
    if (browser) await browser.close().catch(() => {});
    browser = null;
    if (locked) releaseLock();
    locked = false;
    await stopChildren();
    if (made && !KEEP) {
      const dropped = await withMaintenance(db, (c) => dropOurs(c, db.name)).catch(() => false);
      say(dropped ? `dropped the throwaway database ${db.name}` : `could not drop ${db.name}; drop it yourself`);
      made = false;
    } else if (made) {
      say(`kept the throwaway database ${db.name} (--keep)`);
    }
    fs.rmSync(path.join(RUN, "blobs"), { recursive: true, force: true });
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"]) {
    process.once(sig, () => {
      say(`stopped (${sig}); cleaning up`);
      void cleanUp().finally(() => process.exit(130));
    });
  }

  try {
    buildAdminIfStale();
    await freshDatabase(db);
    made = true;
    say(`made the throwaway database ${db.name}`);
    const port = await freePort();
    vendor = await startVendor();
    say("the stand-in vendor is up on 127.0.0.1");
    const env = serviceEnvironment({ databaseUrl: db.url, port, vendor: vendor.origin });
    const app = env.APP_ORIGIN;
    const admin = env.ADMIN_ORIGIN;
    cli(env, ["migrate"], "cli.log");
    say("migrated it with the service's own migrate command");

    const op = { email: "owner@adminlook.example.test", password: secret(randomBytes(18).toString("base64url")), key: null };
    cli(env, ["operator:bootstrap", "--email", op.email], "cli.log");
    // A ceiling for the owner's role, so that 发放点数 has room today (maintenance, as an operator would run it).
    cli(env, ["ceiling:set", "--role", "owner", "--points", "1000"], "cli.log");
    say("bootstrapped one operator (owner) and gave the role a daily ceiling of 1000 points");
    const setupLink = await newestLink(db.url, op.email, "operator_setup");

    await startService(env, port);
    say(`the service is up: people on ${app}, the back office on ${admin}`);

    locked = await takeLock();
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
    const page = await context.newPage();
    const problems = [];
    page.on("pageerror", (err) => problems.push(`page error: ${err.message}`));
    page.on("console", (msg) => {
      // (A 401 is how the app learns it is signed out — the session read before signing in, and after signing out: expected.)
      // (And a 403 is how 模型与功能 learns password and code are asked: `proof_required`, `proof_bound_required`.)
      if (msg.type() === "error" && !/status of 40[13]/.test(msg.text())) problems.push(`console error: ${msg.text()}`);
    });
    try {
      await walk(page, { setupLink, op, app, databaseUrl: db.url, vendor: vendor.origin });
    } catch (err) {
      await page.screenshot({ path: path.join(OUT, "failure-1280.png") }).catch(() => {});
      say(`(the screen at the failure: ${rel(path.join(OUT, "failure-1280.png"))})`);
      throw err;
    } finally {
      for (const p of [...new Set(problems)].slice(0, 20)) say(`browser: ${p}`);
    }
    say(`done: ${shotNo + siteShotNo} screens, ${fs.readdirSync(OUT).filter((f) => SHOT_NAME.test(f) || SITE_SHOT_NAME.test(f)).length} screenshots in ${rel(OUT)}`);
  } finally {
    await cleanUp();
  }
}

try {
  await main();
} catch (err) {
  say(`admin-look failed: ${err?.message ?? err}`);
  say(`logs: ${rel(RUN)}/`);
  process.exitCode = 1;
}
