// The load tool's own databases (run.mjs), beside the test database on the server of TEST_DATABASE_URL (the environment, else
// app/service/.env, read for that one line and never printed), which must be on this machine:
//   <the test database>_loadrun_<random>_e2e    one run's, a name of its own every time; gone when the run ends;
//   <the test database>_loadworld_<name>_e2e    a written world that is kept (--world) until it is dropped (--forget).
// (`_e2e`: the service's test-only entry, the one that may call a stub on 127.0.0.1, starts on no other database.)
//
// Runs may go on side by side. Each holds an advisory lock on the name of its database for as long as it lives, so a database whose lock is
// free belongs to nobody any more: that, or what a run has made itself, is all that is ever dropped — and only with this tool's mark, a
// comment on the database.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { BlockList } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertTestDatabaseName } from "../test-databases.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const SERVICE = path.join(ROOT, "app", "service");
export const serviceRequire = createRequire(path.join(SERVICE, "package.json"));
export const TSX = pathToFileURL(serviceRequire.resolve("tsx")).href;
const pg = serviceRequire("pg");
const MARK = "load throwaway (scripts/dev/load/run.mjs)";
/** The first key of the tool's advisory locks; the second is the database's name, hashed. All are taken in `postgres`: a lock counts in the database it is taken in. */
const LOCKS = 0x10ad;
/** The settings an address may carry. The driver takes any parameter for a setting of its own, `host` and `port` too: with those it goes elsewhere. */
const KNOWN = new Set(["sslmode", "application_name"]);
const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

function testDatabaseUrl() {
  const set = process.env.TEST_DATABASE_URL?.trim();
  if (set) return set;
  let text;
  try {
    text = fs.readFileSync(path.join(SERVICE, ".env"), "utf8");
  } catch {
    throw new Error("TEST_DATABASE_URL is not set and app/service/.env cannot be read");
  }
  const line = text.split(/\r?\n/).find((l) => l.startsWith("TEST_DATABASE_URL="));
  if (!line) throw new Error("TEST_DATABASE_URL is not in app/service/.env");
  return line.slice("TEST_DATABASE_URL=".length).trim().replace(/^["']|["']$/g, "");
}

/** `raw` as a URL, when nothing in it leads away from this machine. */
export function checkedAddress(raw) {
  const url = new URL(raw);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("the test database is not on this machine; the load tool runs only against a local Postgres");
  const unknown = [...url.searchParams.keys()].filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) throw new Error(`the test database's address has connection parameters the load tool does not know: ${unknown.join(", ")}`);
  return url;
}

/** What the server itself says of a connection (`{address, name}`) must be: this machine, and the database that was meant. */
export function assertWhere({ address, name }, meant) {
  if (address === null || !LOOPBACK.check(address, address.includes(":") ? "ipv6" : "ipv4")) throw new Error("the database server the driver reached is not on this machine");
  if (name !== meant) throw new Error(`the driver reached another database than ${meant}`);
}

/** The server as one run sees it: the run's own database, the kept worlds, and the locks that say who is at which. */
export class Databases {
  /** Opens the one connection this run keeps for as long as it lasts: its locks live on it. */
  static async open() {
    const databases = new Databases(checkedAddress(testDatabaseUrl()));
    databases.server = await databases.connect("postgres");
    databases.server.on("end", () => (databases.held = false));
    databases.held = true;
    return databases;
  }

  constructor(address) {
    this.address = address;
    this.server = null;
    /** Whether that connection still stands: without it another run may take this one's database for a leftover. */
    this.held = false;
    /** This run's database: `{name, url}`. */
    this.run = this.named("loadrun", randomBytes(5).toString("hex"));
    /** What this run has made and must drop: its database, and a world it has not finished. */
    this.mine = new Set();
  }

  named(kind, rest) {
    const name = `${this.prefix(kind)}${rest}_e2e`;
    if (!/^[a-z0-9_]+$/.test(name)) throw new Error("the load tool needs a test database with a plain lower-case name");
    assertTestDatabaseName(name);
    return { name, url: this.urlOf(name) };
  }
  prefix(kind) {
    return `${decodeURIComponent(this.address.pathname.replace(/^\/+/, ""))}_${kind}_`;
  }
  urlOf(name) {
    const url = new URL(this.address);
    url.pathname = `/${name}`;
    return url.toString();
  }

  /** A connection to database `name`; every one of the tool's is made here, and asks the server where it is before anything else. */
  async connect(name = this.run.name) {
    const c = new pg.Client({ connectionString: this.urlOf(name) });
    // (A connection that was cut is told by whatever is asked on it next.)
    c.on("error", () => {});
    await c.connect();
    try {
      assertWhere((await c.query("select host(inet_server_addr()) as address, current_database() as name")).rows[0], name);
      return c;
    } catch (err) {
      await c.end();
      throw err;
    }
  }

  /** Whether `name` is free, and from now on this run's. */
  async take(name) {
    return (await this.server.query("select pg_try_advisory_lock($1, hashtext($2)) as taken", [LOCKS, name])).rows[0].taken;
  }
  leave(name) {
    return this.server.query("select pg_advisory_unlock($1, hashtext($2))", [LOCKS, name]);
  }

  async markOf(name) {
    return (await this.server.query("select shobj_description(oid, 'pg_database') as mark from pg_database where datname = $1", [name])).rows[0]?.mark;
  }
  drop(name) {
    return this.server.query(`drop database if exists "${name}" with (force)`);
  }
  /** Drops `name`, whose lock this run holds, if it is there. */
  async dropMarked(name) {
    const mark = await this.markOf(name);
    if (mark === undefined) return;
    if (!mark?.startsWith(MARK)) throw new Error(`a database ${name} exists that this tool did not make (no mark): not touched`);
    await this.drop(name);
  }
  /** Makes `name`, whose lock this run holds: empty, or a copy of `from` — the same rows in the same places, so that two runs begin alike. */
  async make(name, from) {
    this.mine.add(name);
    try {
      await this.server.query(`create database "${name}"${from ? ` template "${from}"` : ""}`);
    } catch (err) {
      this.mine.delete(name);
      throw err;
    }
    await this.server.query(`comment on database "${name}" is '${MARK}'`);
  }

  /** Drops what killed runs left: a run takes its lock before it makes its database, so one whose lock is free has nobody at it. */
  async sweep() {
    const { rows } = await this.server.query("select datname as name from pg_database where starts_with(datname, $1) and starts_with(shobj_description(oid, 'pg_database'), $2)", [this.prefix("loadrun"), MARK]);
    for (const { name } of rows) {
      if (this.mine.has(name) || !(await this.take(name))) continue;
      await this.drop(name);
      await this.leave(name);
    }
  }

  /** Makes this run's database, written by `write(database)`. */
  async makeRun(write) {
    await this.take(this.run.name);
    await this.make(this.run.name);
    await write(this.run);
  }

  /** Makes this run's database as a copy of the kept world `name`, which `write(database)` writes first unless it is there and holds `what`. */
  async copyWorld(name, what, write) {
    const world = this.named("loadworld", name);
    await this.take(this.run.name);
    if (!(await this.take(world.name))) throw new Error(`another run is writing or copying the world "${name}"; try again in a while`);
    if ((await this.markOf(world.name)) !== `${MARK} ${what}`) {
      await this.dropMarked(world.name);
      await this.make(world.name);
      await write(world);
      await this.server.query(`comment on database "${world.name}" is '${MARK} ${what}'`);
      this.mine.delete(world.name);
    }
    await this.make(this.run.name, world.name);
    await this.leave(world.name);
  }

  async forget(name) {
    const world = this.named("loadworld", name);
    if (!(await this.take(world.name))) throw new Error(`another run is writing or copying the world "${name}": not dropped`);
    await this.dropMarked(world.name);
  }

  /**
   * A commit in this run's database is not waited for until it is on the disk (--no-disk). Beside other work on one disk that wait is most of
   * what a run measures, and says nothing about the service: without it, a run before a change and one after it can be compared.
   */
  withoutDiskWaits() {
    return this.server.query(`alter database "${this.run.name}" set synchronous_commit = off`);
  }

  /** Drops what this run made; its locks go with its connection. */
  async close() {
    try {
      for (const name of this.mine) await this.drop(name);
    } finally {
      await this.server.end();
    }
  }
}

/** Runs the service's own migrations on `db`. */
export function migrate(db) {
  // (In the temp folder: the CLI loads a .env from its working directory, and must not find one.)
  const done = spawnSync(process.execPath, ["--import", TSX, path.join(SERVICE, "src", "cli.ts"), "migrate"], {
    cwd: os.tmpdir(),
    env: { ...bareEnv(), DATABASE_URL: db.url, TSX_TSCONFIG_PATH: path.join(SERVICE, "tsconfig.json") },
    encoding: "utf8",
    windowsHide: true,
  });
  if (done.status !== 0) throw new Error(`the migrations failed (exit ${done.status}): ${withoutAddress(done.stderr ?? "").slice(-2000)}`);
}

/** `text` without the address of any database (it holds the password). */
export const withoutAddress = (text) => text.replace(/postgres(ql)?:\/\/\S+/gi, "<database>");

/** What a child process needs of this environment to run at all, and none of the service's settings a developer's shell may carry. */
export function bareEnv() {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "NUMBER_OF_PROCESSORS", "PATHEXT", "ComSpec"];
  return Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
}
