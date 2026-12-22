import { execFile, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { SERVICE_SECRET_VARIABLES } from "../src/config.ts";
import { createDb } from "../src/db.ts";
import { APPEND_ONLY, NEVER_DELETED, READ_ONLY, grantSmallRole, makeSmallRole, roleState, sayDatabaseRole, scramVerifier } from "../src/db-role.ts";
import { migrateForDeploy } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";

/**
 * The running service's own small database account (src/db-role.ts; docs/design/2026-12-23-smaller-db-role.md). What it is given is asked
 * of Postgres for an account every server has and nobody signs in as (`pg_checkpoint`), in a transaction rolled back, so that these run on
 * a server whose test account may not make others. A real second account — made, signed in with, refused — needs one that may: the
 * workflow's Postgres (.github/workflows/ci.yml); elsewhere those tests are skipped.
 */
const url = testDatabaseUrl();
const db = createDb(url);
const cwd = fileURLToPath(new URL("..", import.meta.url));
const mayMakeAccounts = (await db.query<{ may: boolean }>("select rolsuper or rolcreaterole as may from pg_roles where rolname = current_user")).rows[0]!.may;
const NAME = `haiyo_small_t${process.env.VITEST_POOL_ID ?? "0"}_${process.pid}`;
const PASSWORD = "correct-horse-battery-staple";

/** `url` as another account. */
function as(name: string, password: string): string {
  const u = new URL(url);
  u.username = encodeURIComponent(name);
  u.password = encodeURIComponent(password);
  return u.toString();
}

/** Runs `fn` with the rights given to `role`, then takes everything back. */
async function given<T>(role: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.pool.connect();
  try {
    await c.query("begin");
    await grantSmallRole(c, role);
    return await fn(c);
  } finally {
    await c.query("rollback");
    c.release();
  }
}

const STAND_IN = "pg_checkpoint";
const rightsOn = async (c: pg.PoolClient, table: string): Promise<string[]> =>
  (
    await c.query<{ p: string }>("select p from unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) p where has_table_privilege($1, $2, p) order by p", [
      STAND_IN,
      table,
    ])
  ).rows.map((r) => r.p);

afterAll(async () => {
  if (mayMakeAccounts && ((await db.query("select 1 from pg_roles where rolname = $1", [NAME])).rowCount ?? 0) > 0) await db.query(`drop owned by "${NAME}"; drop role "${NAME}"`);
  await db.close();
});

describe("what the small account may do", () => {
  it("it uses every table and sequence there is; the records it may add to, and no more; what migrations write, only read", async () => {
    await given(STAND_IN, async (c) => {
      const { rows: tables } = await c.query<{ s: string; t: string }>("select schemaname as s, tablename as t from pg_tables where schemaname not in ('pg_catalog', 'information_schema') order by 1, 2");
      expect(tables.length).toBeGreaterThan(100);
      const listed = new Set<string>([...READ_ONLY, ...APPEND_ONLY, ...NEVER_DELETED]);
      // Every name of the lists is a table of the newest schema: a renamed one would silently lose its guard.
      for (const t of listed) expect(tables.some((x) => x.s === "public" && x.t === t), t).toBe(true);
      for (const { s, t } of tables) {
        const name = `"${s}"."${t}"`;
        const want =
          s === "public" && (READ_ONLY as readonly string[]).includes(t) ? ["select"]
          : s === "public" && (APPEND_ONLY as readonly string[]).includes(t) ? ["insert", "select"]
          : s === "public" && (NEVER_DELETED as readonly string[]).includes(t) ? ["insert", "select", "update"]
          : ["delete", "insert", "select", "update"];
        expect(await rightsOn(c, name), name).toEqual(want);
      }
      const { rows: sequences } = await c.query<{ use: boolean; set: boolean }>(
        "select has_sequence_privilege($1, c.oid, 'usage') as use, has_sequence_privilege($1, c.oid, 'update') as set from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'S' and n.nspname in ('public', 'operator_auth')",
        [STAND_IN],
      );
      expect(sequences.length).toBeGreaterThan(5);
      expect(sequences.every((q) => q.use && !q.set)).toBe(true);
      const { rows: schemas } = await c.query<{ use: boolean; make: boolean }>(
        "select has_schema_privilege($1, s, 'usage') as use, has_schema_privilege($1, s, 'create') as make from unnest(array['public', 'operator_auth']) s",
        [STAND_IN],
      );
      expect(schemas).toEqual([{ use: true, make: false }, { use: true, make: false }]);
    });
  });

  it("a table, a sequence and a schema a later migration makes are usable at once, with nothing run again and nobody remembering", async () => {
    await given(STAND_IN, async (c) => {
      await c.query("create table later_things (id bigserial primary key, words text); create sequence later_numbers; create schema later_place; create table later_place.kept (id bigserial primary key)");
      for (const t of ["later_things", "later_place.kept"]) expect(await rightsOn(c, t), t).toEqual(["delete", "insert", "select", "update"]);
      const { rows } = await c.query<{ use: boolean; set: boolean }>(
        "select has_sequence_privilege($1, s, 'usage') as use, has_sequence_privilege($1, s, 'update') as set from unnest(array['later_things_id_seq', 'later_numbers', 'later_place.kept_id_seq']) s",
        [STAND_IN],
      );
      expect(rows).toEqual(Array.from({ length: 3 }, () => ({ use: true, set: false })));
      expect((await c.query("select has_schema_privilege($1, 'later_place', 'usage') as use, has_schema_privilege($1, 'later_place', 'create') as make", [STAND_IN])).rows).toEqual([{ use: true, make: false }]);
    });
  });

  it("given again it is the same, whatever was given by hand in between", async () => {
    await given(STAND_IN, async (c) => {
      const rights = async () =>
        (
          await c.query(
            `select c.oid::regclass::text as name, array(select p from unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p where has_table_privilege($1, c.oid, p)) as may
               from pg_class c where c.relnamespace in ('public'::regnamespace, 'operator_auth'::regnamespace) and c.relkind = 'r' order by 1`,
            [STAND_IN],
          )
        ).rows;
      const defaults = async () => (await c.query("select defaclobjtype, defaclacl::text from pg_default_acl order by 1")).rows;
      const [before, standing] = [await rights(), await defaults()];
      await c.query(`grant all on admin_audit, balance_ledger to ${STAND_IN}; revoke all on messages from ${STAND_IN}`);
      expect(await rights()).not.toEqual(before);
      await grantSmallRole(c, STAND_IN);
      expect(await rights()).toEqual(before);
      expect(await defaults()).toEqual(standing);
    });
  });
});

describe("the password", () => {
  it("is handed to Postgres as the form it keeps (the example of RFC 7677), never as itself", () => {
    const [head, keys] = scramVerifier("pencil", Buffer.from("W22ZaJ0SNY7soEsUEjb6gQ==", "base64")).split(/\$(?=[^$]*$)/) as [string, string];
    expect(head).toBe("SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==");
    const nonce = "rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0";
    const said = `n=user,r=rOprNGfwEbeRWgbNEkqO,r=${nonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=${nonce}`;
    expect(createHmac("sha256", Buffer.from(keys.split(":")[1]!, "base64")).update(said).digest("base64")).toBe("6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=");
  });

  it("a DATABASE_URL without a name and a password, or with a password that is not plain, is refused in plain words with neither in them", async () => {
    const never = { query: async () => { throw new Error("nothing is asked of the database"); } } as unknown as pg.Client;
    for (const [address, words] of [
      ["postgresql://db.internal:5432/site", /must carry the small account's name and password/],
      ["postgresql://haiyo_service@db.internal:5432/site", /must carry the small account's name and password/],
      ["postgresql://haiyo_service:se%20cret@db.internal:5432/site", /plain letters, digits and signs/],
      ["no address at all", /not an address/],
    ] as const) {
      const err: Error = await makeSmallRole(never, address, () => {}).then(() => { throw new Error("not refused"); }, (e: Error) => e);
      expect(err.message).toMatch(words);
      expect(err.message).not.toMatch(/se.*cret|haiyo_service|db\.internal/);
    }
  });
});

describe("a deploy", () => {
  const lines = () => {
    const said: string[] = [];
    return { said, say: (l: string) => void said.push(l) };
  };
  /** Every statement `c` sends from here on, written down. */
  const listen = (c: pg.Client): string[] => {
    const sent: string[] = [];
    const query = c.query.bind(c) as (...a: unknown[]) => unknown;
    c.query = ((...a: unknown[]) => (sent.push(String(a[0])), query(...a))) as typeof c.query;
    return sent;
  };
  const owner = async <T>(fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  };

  it("both variables naming the account that owns the tables: nothing is given or taken, and it is said", async () => {
    const { said, say } = lines();
    const acl = async () => (await db.query("select relname, relacl::text from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'S') order by 1")).rows;
    const before = await acl();
    // (The address the tests have, with a password in it whether or not the server wants one.)
    await owner((c) => makeSmallRole(c, as(decodeURIComponent(new URL(url).username), "whatever"), say));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^WARNING: DATABASE_URL names an account with rights over the whole database/);
    expect(await acl()).toEqual(before);
  });

  it.skipIf(mayMakeAccounts)("an account that may make no others says that this is why the small one is not there; the password was in no statement", async () => {
    await owner(async (c) => {
      const sent = listen(c);
      await expect(makeSmallRole(c, as(NAME, PASSWORD), () => {})).rejects.toThrow(/MIGRATION_DATABASE_URL may not make or change accounts/);
      expect(sent.some((q) => q.startsWith("create role") && q.includes("SCRAM-SHA-256$"))).toBe(true);
      expect(sent.join("\n")).not.toContain(PASSWORD);
    });
  });

  it.skipIf(!mayMakeAccounts)("makes the account, which signs in, uses the tables and cannot touch the audit log or the ledger; twice at once and once more change nothing", async () => {
    // Two deploys at the same moment, then a third: they take turns on the migration lock.
    await Promise.all([migrateForDeploy(as(NAME, PASSWORD), url, { quiet: true }), migrateForDeploy(as(NAME, PASSWORD), url, { quiet: true })]);
    const { said, say } = lines();
    const sent = await owner(async (c) => {
      const all = listen(c);
      await makeSmallRole(c, as(NAME, PASSWORD), say);
      return all;
    });
    expect(said).toEqual([expect.stringMatching(/^the server's database account is ready/)]);
    // The password is in no statement and in no line: only the form Postgres keeps.
    expect(sent.some((q) => q.startsWith("alter role") && q.includes("SCRAM-SHA-256$"))).toBe(true);
    expect([...sent, ...said].join("\n")).not.toContain(PASSWORD);

    const small = createDb(as(NAME, PASSWORD));
    try {
      expect(await roleState(small)).toEqual({ owns: false, open: [] });
      const refused = async (q: string) => {
        const code = await small.query(q).then(() => "done", (e: { code?: string }) => e.code);
        expect(code, q).toBe("42501");
      };
      for (const t of [...APPEND_ONLY, ...READ_ONLY, ...NEVER_DELETED]) {
        await refused(`delete from ${t}`);
        await refused(`truncate ${t} cascade`);
        await refused(`drop table ${t} cascade`);
        await refused(`alter table ${t} disable trigger all`);
      }
      for (const t of ["admin_audit", "admin_checkpoints"]) await refused(`alter table ${t} disable trigger ${t}_insert_only`);
      await refused("update admin_audit set fields = '{}'");
      await refused("update balance_ledger set delta_micro = 0");
      await refused("update usage_records set cost_micro = 0");
      await refused("insert into pgmigrations (name, run_on) values ('x', now())");
      await refused("select setval('admin_audit_id_seq', 1)");
      await refused("create table of_its_own (id int)");
      await refused(`set role "${decodeURIComponent(new URL(url).username)}"`);
      await refused("select 1 from pg_authid");
      // And what the service does all day it may.
      await small.tx(async (t) => {
        await t.query("insert into security_log (event, code, browser) values ('auth', 'a_test', 'none')");
        await t.query("update security_log set code = 'b_test' where code = 'a_test'");
        expect((await t.query("delete from security_log where code = 'b_test'")).rowCount).toBe(1);
        await t.query("select nextval('admin_audit_id_seq'), pg_database_size(current_database())");
        await t.query("lock table blocks in share mode");
        await t.query("select 1 from operator_auth.session");
      });
      // A table a later migration makes: read, written and counted by the account as it stands.
      await db.query("create table later_things (id bigserial primary key, words text)");
      try {
        expect((await small.query("insert into later_things (words) values ('x') returning id::text")).rows).toEqual([{ id: "1" }]);
        expect((await small.query("delete from later_things")).rowCount).toBe(1);
      } finally {
        await db.query("drop table later_things");
      }
    } finally {
      await small.close();
    }

    // Another password in DATABASE_URL is the account's from the next deploy on.
    await migrateForDeploy(as(NAME, `${PASSWORD}-2`), url, { quiet: true });
    const next = createDb(as(NAME, `${PASSWORD}-2`));
    await next.query("select 1");
    await next.close();
    const old = createDb(as(NAME, PASSWORD));
    await expect(old.query("select 1")).rejects.toMatchObject({ code: "28P01" });
    await old.close();
  }, 120_000);

  it.skipIf(!mayMakeAccounts)("two addresses of two different databases serve nothing: the deploy stops and says why", async () => {
    const elsewhere = new URL(as(NAME, PASSWORD));
    elsewhere.pathname = "/postgres";
    await expect(migrateForDeploy(elsewhere.toString(), url, { quiet: true })).rejects.toThrow(/two different databases/);
  }, 60_000);
});

describe("what the server says of its account", () => {
  const log = () => ({ info: vi.fn(), warn: vi.fn() });
  const smallDb = { query: async () => ({ rows: [{ owns: false, open: [] }] }) } as never;

  it("without the second account: nothing, and nothing is asked", async () => {
    const [l, query] = [log(), vi.fn()];
    await sayDatabaseRole({ db: { query } as never, env: {}, log: l });
    await sayDatabaseRole({ db: { query } as never, env: { MIGRATION_DATABASE_URL: "" }, log: l });
    expect([query.mock.calls, l.info.mock.calls, l.warn.mock.calls]).toEqual([[], [], []]);
  });

  it("the small one: one quiet line that says so", async () => {
    const l = log();
    await sayDatabaseRole({ db: smallDb, env: { DATABASE_ACCOUNT: "small" }, log: l });
    expect(l.warn).not.toHaveBeenCalled();
    expect(l.info.mock.calls).toEqual([[{ metric: "database_account", state: "small" }, expect.stringContaining("cannot empty or rewrite the audit log and the ledger")]]);
  });

  it("the account that owns the tables where the small one was meant: a warning, with what it may do and no secret", async () => {
    const l = log();
    await sayDatabaseRole({ db, env: { DATABASE_ACCOUNT: "small" }, log: l });
    expect(l.warn).toHaveBeenCalledTimes(1);
    expect(l.warn.mock.calls[0]![0]).toMatchObject({ metric: "database_account", state: "large", owns: true, open: expect.arrayContaining(["admin_audit delete", "balance_ledger update"]) });
    expect(l.warn.mock.calls[0]![1]).toMatch(/DATABASE_URL still names the large account/);
  });

  it("both addresses in the server's own environment: a warning that never holds one", async () => {
    const l = log();
    await sayDatabaseRole({ db: smallDb, env: { MIGRATION_DATABASE_URL: "postgresql://postgres:secret@db.internal/site" }, log: l });
    expect(l.warn).toHaveBeenCalledTimes(1);
    expect(l.warn.mock.calls[0]![1]).toMatch(/started with MIGRATION_DATABASE_URL in its environment/);
    expect(JSON.stringify(l.warn.mock.calls)).not.toMatch(/secret|db\.internal/);
  });

  it("a database that does not answer: a warning, and the server is not stopped by it", async () => {
    const l = log();
    await sayDatabaseRole({ db: { query: async () => { throw Object.assign(new Error("x"), { code: "57P03" }); } } as never, env: { DATABASE_ACCOUNT: "small" }, log: l });
    expect(l.warn.mock.calls[0]![0]).toEqual({ metric: "database_account", state: "unknown", code: "57P03" });
  });
});

describe("the start command (app/deploy/Dockerfile)", () => {
  const [, , command] = JSON.parse(/^CMD (\[.*\])\s*$/m.exec(readFileSync(new URL("../../deploy/Dockerfile", import.meta.url), "utf8"))![1]!) as [string, string, string];
  const noSh = spawnSync("sh", ["-c", "env -u X true"]).status !== 0;

  it("migrates, then replaces itself with the server", () => {
    expect(command).toMatch(/^node --enable-source-maps dist\/cli\.js migrate && exec .*node --enable-source-maps dist\/server\.js$/);
  });

  it.skipIf(noSh)("migrate has both addresses; the server has not the large one and is told which account to expect; without the variable the server's environment is as it was", async () => {
    // The very command, with a stand-in for each of the two programs that prints what it was given.
    const print = `node -e "console.log(JSON.stringify([process.env.DATABASE_URL, process.env.MIGRATION_DATABASE_URL ?? null, process.env.DATABASE_ACCOUNT ?? null]))"`;
    const line = command.replace("node --enable-source-maps dist/cli.js migrate", print).replace("node --enable-source-maps dist/server.js", print);
    const run = async (extra: Record<string, string>) => {
      const { MIGRATION_DATABASE_URL: _m, DATABASE_ACCOUNT: _a, ...env } = process.env;
      const { stdout } = await promisify(execFile)("sh", ["-c", line], { env: { ...env, DATABASE_URL: "small", ...extra } });
      return stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l) as unknown);
    };
    expect(await run({ MIGRATION_DATABASE_URL: "large" })).toEqual([["small", "large", null], ["small", null, "small"]]);
    expect(await run({})).toEqual([["small", null, null], ["small", null, null]]);
    expect(await run({ MIGRATION_DATABASE_URL: "" })).toEqual([["small", "", null], ["small", null, null]]);
  });
});

describe("around it", () => {
  it("the large account's address is one of the service's secrets: no model's key may be read from it", () => {
    expect(SERVICE_SECRET_VARIABLES).toContain("MIGRATION_DATABASE_URL");
  });

  const cli = async (args: string[], env: Record<string, string>): Promise<{ code: number | undefined; out: string }> => {
    const tsx = createRequire(import.meta.url).resolve("tsx/cli");
    return promisify(execFile)(process.execPath, [tsx, "src/cli.ts", ...args], { cwd, env: { ...process.env, ...env } }).then(
      ({ stdout, stderr }) => ({ code: 0, out: `${stdout}${stderr}` }),
      (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: e.code, out: `${e.stdout ?? ""}${e.stderr ?? ""}` }),
    );
  };

  it("`database:account` tells the two apart, by Postgres's own word", async () => {
    expect(await cli(["database:account"], { DATABASE_URL: url })).toEqual({ code: 1, out: expect.stringMatching(/^LARGE: this account owns the tables/) });
    if (!mayMakeAccounts) return;
    await migrateForDeploy(as(NAME, PASSWORD), url, { quiet: true });
    expect(await cli(["database:account"], { DATABASE_URL: as(NAME, PASSWORD) })).toEqual({ code: 0, out: expect.stringMatching(/^small: .*permission denied for table balance_ledger/) });
  }, 60_000);

  it("`migrate` takes the large account's address when there is one, and `migrate:down` too; neither prints an address", async () => {
    const nowhere = "postgresql://owner_name:owner-secret@127.0.0.1:1/none";
    for (const args of [["migrate"], ["migrate:down", "--name", "170_proposal_confirmed_at"]]) {
      const r = await cli(args, { DATABASE_URL: url, MIGRATION_DATABASE_URL: nowhere });
      // (Nothing answers there: that it was tried at all is the point.)
      expect(r.code, args[0]).not.toBe(0);
      expect(r.out).toMatch(/ECONNREFUSED/);
      expect(r.out).not.toMatch(/owner-secret|owner_name/);
    }
  }, 60_000);

  it("every file the workflow runs on the small account is there: a renamed one would silently be left out", () => {
    const files = readFileSync(new URL("./small-role-files.txt", import.meta.url), "utf8").split(/\r?\n/).filter(Boolean);
    expect(files.length).toBeGreaterThan(20);
    for (const f of files) expect(existsSync(new URL(`../${f}`, import.meta.url)), f).toBe(true);
    expect(files).toContain("tests/db-role.test.ts");
  });
});
