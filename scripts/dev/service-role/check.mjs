// Development tool, half two of the smaller database role's proof (docs/design/2026-12-23-smaller-db-role.md): asks Postgres itself which
// of the statements the service sent (record.cjs wrote them down) the small account (app/service/src/db-role.ts) would be refused. For a
// machine whose test account may make no second one; where it may, the files run on a real one (TEST_SMALL_ROLE, tests/helpers/small-role.ts).
//   node ../../scripts/dev/service-role/check.mjs <record folder> [--out <file>]        (from app/service; reads TEST_DATABASE_URL as the tests do)
//
// How: a test database of its own is made and migrated, and dropped at the end. The lane's test role may not make a second role, so the
// one role gives up its own privileges there: a table's owner is held to what is granted to it like anyone else (only its right to change
// the table itself stays, so a statement of that kind is listed by its first word instead). Each statement is then planned with `explain
// (generic_plan)`, which checks every privilege and runs nothing. It is planned before the privileges are given up as well: only what was
// fine then and is refused after counts.
// Not seen this way: what a function checks only when it runs (`nextval`, the database's size), so those few are run for real among the
// controls; what trigger functions write (as whoever sent the statement) and which foreign keys take rows of a protected table (as the
// table's OWNER, whatever the service may do), both listed from the catalogue.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isTestDatabaseName } from "../test-databases.mjs";

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const out = outAt === -1 ? null : args.splice(outAt, 2)[1];
const folder = args[0];
if (!folder) {
  console.error("usage (from app/service): node ../../scripts/dev/service-role/check.mjs <record folder> [--out <file>]");
  process.exit(2);
}
const cwd = process.cwd();
const { Client } = createRequire(path.join(cwd, "package.json"))("pg");
const { runMigrations } = await import(pathToFileURL(path.join(cwd, "src/migrate.ts")).href);
const { APPEND_ONLY, NEVER_DELETED, READ_ONLY, grantSmallRole } = await import(pathToFileURL(path.join(cwd, "src/db-role.ts")).href);
const SCHEMAS = ["public", "operator_auth"];
const named = process.env.TEST_DATABASE_URL
  || readFileSync(path.join(cwd, ".env"), "utf8").split(/\r?\n/).find((l) => l.startsWith("TEST_DATABASE_URL="))?.slice("TEST_DATABASE_URL=".length);
if (!named) throw new Error("TEST_DATABASE_URL is neither set nor in ./.env (run from app/service)");
const base = new URL(named.trim().replace(/^["']|["']$/g, ""));
const name = `${decodeURIComponent(base.pathname.slice(1))}_role${process.pid}`;
if (!isTestDatabaseName(name)) throw new Error("not a test database's name");
const at = (database) => Object.assign(new URL(base), { pathname: `/${encodeURIComponent(database)}` }).toString();

/** Statements by their text and search path, each with every place it was sent from. What migrations sent is the other account's: counted only. */
const statements = new Map();
const migrations = new Set();
for (const f of readdirSync(folder).filter((n) => n.endsWith(".jsonl"))) {
  for (const line of readFileSync(path.join(folder, f), "utf8").split("\n").filter(Boolean)) {
    const { from, operators, text } = JSON.parse(line);
    if (from === "migrations") {
      migrations.add(text);
      continue;
    }
    const key = `${operators}\0${text}`;
    if (!statements.has(key)) statements.set(key, { text, operators, from: new Set() });
    statements.get(key).from.add(from ?? "(no frame of ours: a library's)");
  }
}

const bare = (text) => text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ").trim();
const firstWord = (text) => /^\(*\s*([a-z]+)/i.exec(bare(text))?.[1].toLowerCase() ?? "";
const PLANNED = new Set(["select", "insert", "update", "delete", "with", "values", "merge"]);
const TRANSACTION = new Set(["begin", "start", "commit", "rollback", "savepoint", "release", ""]);
/** Sent to be refused: how `database:account` (src/cli.ts) shows which account the server has. Refused like the rest, but no finding. */
const MEANT_TO_BE_REFUSED = "delete from balance_ledger where false";
const RUN_WHOLE = new Set(["lock", "set", "listen", "unlisten", "notify", "show", "reset"]);

/** Null when the role may send it; else Postgres's own words. Nothing is ever changed: planned only, or run (`forReal`) and rolled back. */
async function trouble(c, s, forReal = !PLANNED.has(firstWord(s.text))) {
  await c.query("begin");
  try {
    await c.query(`set local search_path = ${s.operators ? "operator_auth, public" : "public"}`);
    await c.query(forReal ? s.text : `explain (generic_plan) ${s.text}`);
    return null;
  } catch (err) {
    return { code: err.code, message: err.message };
  } finally {
    await c.query("rollback");
  }
}

const server = new Client({ connectionString: at("postgres") });
await server.connect();
await server.query(`create database "${name}"`);
let refusals = [];
const lines = [];
const say = (text = "") => {
  lines.push(text);
  console.log(text);
};
try {
  await runMigrations(at(name), { quiet: true });
  const c = new Client({ connectionString: at(name) });
  await c.connect();
  try {
    const role = (await c.query("select current_user as r")).rows[0].r;
    const kinds = { planned: 0, run: 0, transaction: 0 };
    const owners = [];
    const unplannable = [];
    const fine = [];
    for (const s of statements.values()) {
      const word = firstWord(s.text);
      if (TRANSACTION.has(word)) kinds.transaction++;
      else if (!PLANNED.has(word) && !RUN_WHOLE.has(word)) owners.push(s);
      else {
        kinds[PLANNED.has(word) ? "planned" : "run"]++;
        const t = await trouble(c, s);
        if (t === null) fine.push(s);
        else unplannable.push({ ...s, ...t });
      }
    }

    // The database's owner holds `create` on `public` through this built-in group, not in its own name.
    await c.query("revoke create on schema public from pg_database_owner");
    await c.query("begin");
    await grantSmallRole(c, role);
    await c.query("commit");

    for (const s of fine) {
      const t = await trouble(c, s);
      if (t !== null) refusals.push({ ...s, ...t });
    }

    say(`${statements.size} different statements sent by the service's own code: ${kinds.planned} planned, ${kinds.run} run and rolled back (lock, set, listen), ${kinds.transaction} begin/commit/savepoint`);
    if (migrations.size > 0) say(`(and ${migrations.size} that migrations sent in those files: the larger account's, not looked at)`);
    const asked = refusals.length;
    refusals = refusals.filter((r) => r.text !== MEANT_TO_BE_REFUSED);
    say(`refused to the smaller role: ${refusals.length}${asked > refusals.length ? " (and the one that is sent to be refused)" : ""}`);
    for (const r of refusals) say(`  ${r.message} — ${[...r.from].join(", ")}\n      ${bare(r.text).replace(/\s+/g, " ").slice(0, 200)}`);
    say(`only a table's owner could send (by their first word): ${owners.length}`);
    for (const r of owners) say(`  ${[...r.from].join(", ")}\n      ${bare(r.text).replace(/\s+/g, " ").slice(0, 200)}`);
    say(`could not be planned even with every privilege (nothing learned): ${unplannable.length}`);
    for (const r of unplannable) say(`  ${r.code} ${r.message} — ${[...r.from].join(", ")}\n      ${bare(r.text).replace(/\s+/g, " ").slice(0, 200)}`);

    // What must be refused is, and what must not be is not: without this a check that never refuses anything would look the same.
    say("controls");
    const guarded = [...READ_ONLY, ...APPEND_ONLY];
    const wanted = [
      ...guarded.map((t) => [`delete from ${t}`, "refused"]),
      ...guarded.map((t) => [`lock table ${t} in share mode`, "refused"]),
      ...NEVER_DELETED.map((t) => [`delete from ${t}`, "refused"]),
      ["update balance_ledger set note = null", "refused"],
      ["update admin_audit set fields = '{}'", "refused"],
      ["select 1 from balance_ledger for update", "refused"],
      ["insert into pgmigrations (name, run_on) values ('x', now())", "refused"],
      ["truncate messages", "refused"],
      ["create table one_more (id int)", "refused"],
      ["create table operator_auth.one_more (id int)", "refused"],
      ["insert into erasures (principal_id) values ($1)", "allowed"],
      ["delete from security_log", "allowed"],
      ["select 1 from pgmigrations", "allowed"],
      // Run for real (and rolled back): what is checked only then.
      ["select setval('admin_audit_id_seq', 1)", "refused", true],
      ["select nextval('admin_audit_id_seq')", "allowed", true],
      ["insert into security_log (event, code, browser) values ('auth', 'a_check', 'none')", "allowed", true],
      ["select pg_database_size(current_database())", "allowed", true],
      ["select pg_notify('a_check', ''), pg_advisory_xact_lock(1), set_config('statement_timeout', '1000', true)", "allowed", true],
      ["select encode(digest('a', 'sha256'), 'hex'), 'A'::citext = 'a', similarity('a', 'b')", "allowed", true],
    ];
    let wrong = 0;
    for (const [text, want, forReal] of wanted) {
      const t = await trouble(c, { text, operators: false }, forReal);
      const got = t === null ? "allowed" : t.code === "42501" ? "refused" : `error ${t.code}`;
      if (got !== want) {
        wrong++;
        say(`  WRONG: ${text}: ${got}, wanted ${want}`);
      }
    }
    say(`  ${wanted.length - wrong} of ${wanted.length} as wanted`);

    say("foreign keys that take rows of a protected table with another row (they run as the owner)");
    const { rows: keys } = await c.query(
      `select ch.relname as child, pa.relname as parent, k.conname as key, k.confdeltype as act
         from pg_constraint k join pg_class ch on ch.oid = k.conrelid join pg_class pa on pa.oid = k.confrelid
        where k.contype = 'f' and ch.relname = any($1) and (k.confdeltype in ('c', 'n', 'd') or k.confupdtype in ('c', 'n', 'd')) order by 1, 3`,
      [[...guarded, ...NEVER_DELETED]],
    );
    for (const k of keys) say(`  ${k.child} goes or changes with ${k.parent} (${k.key}, ${k.act})`);
    if (keys.length === 0) say("  none");

    say("trigger functions: what they write, as whoever sent the statement");
    const { rows: functions } = await c.query(
      `select p.proname as name, p.prosrc as body, p.prosecdef as definer from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = any($1) and p.prorettype = 'trigger'::regtype order by 1`,
      [SCHEMAS],
    );
    let touching = 0;
    let written = 0;
    for (const f of functions) {
      const writes = [...bare(f.body).matchAll(/\b(insert\s+into|update|delete\s+from|truncate)\s+(?:public\.)?"?([a-z_]+)"?/gi)].map((m) => `${m[1].toLowerCase().replace(/\s+/g, " ")} ${m[2]}`);
      written += writes.length;
      const bad = writes.filter((w) => {
        const table = w.split(" ").at(-1);
        return (guarded.includes(table) && !(w.startsWith("insert") && APPEND_ONLY.includes(table))) || (NEVER_DELETED.includes(table) && w.startsWith("delete")) || w.startsWith("truncate");
      });
      if (bad.length > 0) {
        touching++;
        say(`  ${f.name}: ${bad.join(", ")}`);
      }
      if (f.definer) say(`  ${f.name} runs as its owner (security definer)`);
    }
    say(`  ${functions.length} trigger functions with ${written} writes in all; ${touching} write what the smaller role may not`);
  } finally {
    await c.end();
  }
} finally {
  await server.query(`drop database if exists "${name}" with (force)`);
  await server.end();
}
if (out) writeFileSync(out, `${lines.join("\n")}\n`);
process.exitCode = refusals.length === 0 ? 0 : 1;
