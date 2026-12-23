// The load tool's own throwaway database (run.mjs): "<the test database's name>_load<tag>_e2e" on the server of TEST_DATABASE_URL (the
// environment, else app/service/.env, read for that one line and never printed), which must be on this machine. It is marked as this
// tool's by a database comment, and only a database with that mark is ever dropped — the same rules as scripts/dev/live/admin-look.mjs.
// (`_e2e`: the service's test-only entry, the one that may call a stub on 127.0.0.1, starts on no other database.)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const SERVICE = path.join(ROOT, "app", "service");
export const serviceRequire = createRequire(path.join(SERVICE, "package.json"));
export const TSX = pathToFileURL(serviceRequire.resolve("tsx")).href;
const pg = serviceRequire("pg");
const MARK = "load throwaway (scripts/dev/load/run.mjs)";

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
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("the test database is not on this machine; the load tool runs only against a local Postgres");
  return url;
}

/** The names and addresses of the run's database. */
export function databaseOf(tag) {
  const base = testDatabaseUrl();
  const name = `${decodeURIComponent(base.pathname.replace(/^\/+/, ""))}_load${tag}_e2e`;
  if (!/^[a-z0-9_]{1,63}$/.test(name)) throw new Error("the load database's name would not be a plain lower-case name of at most 63 characters (choose a shorter --tag)");
  const at = (database) => {
    const url = new URL(base);
    url.pathname = `/${database}`;
    return url.toString();
  };
  return { name, url: at(name), maintenance: at("postgres") };
}

async function withMaintenance(db, fn) {
  const c = new pg.Client({ connectionString: db.maintenance });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

const markOf = async (c, name) => (await c.query("select shobj_description(oid, 'pg_database') as mark from pg_database where datname = $1", [name])).rows[0]?.mark;

async function dropOurs(c, name) {
  const mark = await markOf(c, name);
  if (mark === undefined) return;
  if (!mark?.startsWith(MARK)) throw new Error(`a database ${name} exists that this tool did not make (no mark): not touched; drop it yourself or choose another --tag`);
  await c.query(`drop database "${name}" with (force)`);
}

/** Drops the database an earlier run of the same tag left, makes it again and runs the service's own migrations on it. */
export async function makeDatabase(db) {
  await withMaintenance(db, async (c) => {
    await dropOurs(c, db.name);
    await c.query(`create database "${db.name}"`);
    await c.query(`comment on database "${db.name}" is '${MARK}'`);
  });
  // (In the temp folder: the CLI loads a .env from its working directory, and must not find one.)
  const done = spawnSync(process.execPath, ["--import", TSX, path.join(SERVICE, "src", "cli.ts"), "migrate"], {
    cwd: os.tmpdir(),
    env: { ...bareEnv(), DATABASE_URL: db.url, TSX_TSCONFIG_PATH: path.join(SERVICE, "tsconfig.json") },
    encoding: "utf8",
    windowsHide: true,
  });
  if (done.status !== 0) throw new Error(`the migrations failed (exit ${done.status}): ${(done.stderr ?? "").slice(-2000).replace(/postgres(ql)?:\/\/\S+/gi, "<database>")}`);
}

/** Whether `db` is a finished world of this tool's holding exactly `what` (`keepWorld` marks it once it is written). */
export const holdsWorld = (db, what) => withMaintenance(db, async (c) => (await markOf(c, db.name)) === `${MARK} ${what}`);
export const keepWorld = (db, what) => withMaintenance(db, (c) => c.query(`comment on database "${db.name}" is '${MARK} ${what}'`));
/** Makes `db` again as a copy of `from`: the same rows in the same places, so that two runs begin alike. */
export async function copyDatabase(from, db) {
  await withMaintenance(db, async (c) => {
    await dropOurs(c, db.name);
    await c.query(`create database "${db.name}" template "${from.name}"`);
    await c.query(`comment on database "${db.name}" is '${MARK}'`);
  });
}

/**
 * A commit in `db` is not waited for until it is on the disk (--no-disk). Beside other work on one disk that wait is most of what a run
 * measures, and says nothing about the service: without it, a run before a change and one after it can be compared.
 */
export const withoutDiskWaits = (db) => withMaintenance(db, (c) => c.query(`alter database "${db.name}" set synchronous_commit = off`));

export const dropDatabase = (db) => withMaintenance(db, (c) => dropOurs(c, db.name));

export async function connect(db) {
  const c = new pg.Client({ connectionString: db.url });
  await c.connect();
  return c;
}

/** What a child process needs of this environment to run at all, and none of the service's settings a developer's shell may carry. */
export function bareEnv() {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "NUMBER_OF_PROCESSORS", "PATHEXT", "ComSpec"];
  return Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
}
