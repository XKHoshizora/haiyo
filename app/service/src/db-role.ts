import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import pg from "pg";
import type { Queryable } from "./db.ts";

/**
 * The running service's own database account (docs/design/2026-12-23-smaller-db-role.md): it reads and changes rows, and cannot empty or
 * rewrite the records of what happened. Only with `MIGRATION_DATABASE_URL`, the account that owns the tables: `migrate` then makes the
 * account `DATABASE_URL` names and gives it its rights, on every deploy (migrate.ts `migrateForDeploy`). Without that variable nothing here
 * is ever called and one account does everything, as before.
 */

/** Written by migrations alone. The service reads them (`pgmigrations`: accounts/others-routes.ts, the day a notice came in). */
export const READ_ONLY = ["pgmigrations", "admin_ledger_cutover"] as const;

/**
 * Records of what happened: added to and read. No code of the service changes or removes a row of one: what operators did and each day's
 * witness of it, the points ledger, what each reply cost, who was erased and which names are nobody's again, every version of 模型与功能.
 */
export const APPEND_ONLY = ["admin_audit", "admin_checkpoints", "balance_ledger", "usage_records", "erasures", "erased_handles", "site_versions"] as const;

/** Rows the service changes and must never remove: an operator's commands and their receipts, the operators, each role's ceiling. */
export const NEVER_DELETED = ["admin_operations", "operators", "role_day_ceilings"] as const;

/** Every right the small account must not have, as [table, privilege]. */
const FORBIDDEN: ReadonlyArray<readonly [string, string]> = [
  ...READ_ONLY.flatMap((t) => (["insert", "update", "delete", "truncate"] as const).map((p) => [t, p] as const)),
  ...APPEND_ONLY.flatMap((t) => (["update", "delete", "truncate"] as const).map((p) => [t, p] as const)),
  ...NEVER_DELETED.flatMap((t) => (["delete", "truncate"] as const).map((p) => [t, p] as const)),
];

/** The start command sets it (app/deploy/Dockerfile) when it has dropped `MIGRATION_DATABASE_URL`: the server then knows which account to expect. */
export const ACCOUNT_VARIABLE = "DATABASE_ACCOUNT";
const SMALL = "small";

const quoted = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/**
 * Gives `role` exactly its rights, from whatever it had, in the caller's transaction: so an instance already serving as that account never
 * sees a moment without them. `t` is the account that owns the tables. What a later migration makes — a table, a sequence, a schema — is
 * usable the moment it exists (the default privileges), before this has run again; a table added to a list above is closed by the next run.
 */
export async function grantSmallRole(t: Queryable, role: string): Promise<void> {
  const r = quoted(role);
  // The schemas that hold tables of ours, from the catalogue: a schema a migration adds needs no line here.
  const { rows: schemas } = await t.query<{ name: string }>(
    `select n.nspname as name from pg_namespace n
      where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
        and exists (select 1 from pg_class c where c.relnamespace = n.oid and c.relkind in ('r', 'p') and c.relowner = (select oid from pg_roles where rolname = current_user))
      order by 1`,
  );
  // (A table of a list that this database does not have is passed over: tests/db-role.test.ts holds the lists to the newest schema.)
  const { rows: there } = await t.query<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public' and tablename = any($1::text[])", [
    [...READ_ONLY, ...APPEND_ONLY, ...NEVER_DELETED],
  ]);
  const only = (names: readonly string[]): string =>
    names.filter((n) => there.some((x) => x.name === n)).map((n) => `public.${quoted(n)}`).join(", ");
  const { rows: here } = await t.query<{ name: string }>("select current_database() as name");
  const statements: string[] = [`grant connect on database ${quoted(here[0]!.name)} to ${r}`];
  if (schemas.length > 0) {
    const all = schemas.map((s) => quoted(s.name)).join(", ");
    statements.push(
      `revoke create on schema ${all} from public, ${r}`,
      `revoke all on all tables in schema ${all} from ${r}`,
      `revoke all on all sequences in schema ${all} from ${r}`,
      `grant usage on schema ${all} to ${r}`,
      `grant select, insert, update, delete on all tables in schema ${all} to ${r}`,
      // `usage` is nextval; `update` would be setval, which could make the audit's ids run backwards.
      `grant usage, select on all sequences in schema ${all} to ${r}`,
    );
  }
  for (const [rights, names] of [["insert, update, delete", READ_ONLY], ["update, delete", APPEND_ONLY], ["delete", NEVER_DELETED]] as const) {
    if (only(names) !== "") statements.push(`revoke ${rights} on ${only(names)} from ${r}`);
  }
  statements.push(
    `alter default privileges grant usage on schemas to ${r}`,
    `alter default privileges grant select, insert, update, delete on tables to ${r}`,
    `alter default privileges grant usage, select on sequences to ${r}`,
  );
  for (const s of statements) await t.query(s);
}

/**
 * A password as Postgres keeps one (SCRAM-SHA-256, RFC 5803). It is sent in this form, so the password itself is in no statement: a server
 * that logs statements, or an error's own line there, never has it.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const key = (name: string): Buffer => createHmac("sha256", salted).update(name).digest();
  const stored = createHash("sha256").update(key("Client Key")).digest("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored}:${key("Server Key").toString("base64")}`;
}

/** The name and password a connection address carries; refused, without a word of either, when they are not both there. */
function loginOf(databaseUrl: string): { name: string; password: string } {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error("DATABASE_URL is not an address such as postgresql://name:password@host:5432/database");
  }
  const name = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (name === "" || password === "") throw new Error("with MIGRATION_DATABASE_URL set, DATABASE_URL must carry the small account's name and password: migrate makes that account from them");
  // (Postgres and the driver rewrite some characters outside ASCII before they compare: a password of plain ones is the same everywhere.)
  if (!/^[\x21-\x7e]+$/.test(password)) throw new Error("the password in DATABASE_URL must be of plain letters, digits and signs, with no space");
  return { name, password };
}

/** Two databases of one server making or changing the same account at the same moment (deploys of one database take turns: the migration lock). */
const MET_ANOTHER = new Set(["42710", "23505", "XX000", "40P01"]);
const ATTEMPTS = 8;

async function ensureLogin(c: pg.Client, name: string, password: string): Promise<"ready" | "too-powerful"> {
  const verifier = scramVerifier(password);
  for (let attempt = 1; ; attempt++) {
    const { rows } = await c.query<{ powerful: boolean }>(
      `select r.rolname = current_user or r.rolsuper or r.rolcreaterole or r.rolcreatedb or r.rolreplication or r.rolbypassrls
              or pg_has_role(r.rolname, current_user, 'member')
              or exists (select 1 from pg_class k where k.relowner = r.oid and k.relnamespace = 'public'::regnamespace) as powerful
         from pg_roles r where r.rolname = $1`,
      [name],
    );
    if (rows[0]?.powerful === true) return "too-powerful";
    try {
      await c.query(`${rows.length === 0 ? "create" : "alter"} role ${quoted(name)} login password '${verifier}'`);
      return "ready";
    } catch (err) {
      const code = (err as { code?: string }).code ?? "";
      if (code === "42501") throw new Error("the account in MIGRATION_DATABASE_URL may not make or change accounts, so the small one could not be made", { cause: err });
      if (attempt >= ATTEMPTS || !MET_ANOTHER.has(code)) throw err;
      await new Promise((done) => setTimeout(done, 20 * attempt + Math.random() * 30));
    }
  }
}

export interface RoleState {
  /** The account owns the site's tables, or may do anything: no right taken from it holds. */
  owns: boolean;
  /** What it may do to the records and must not (`admin_audit delete`). */
  open: string[];
}

/** What the account `q` is connected as may do to the records, asked of Postgres itself. */
export async function roleState(q: Queryable): Promise<RoleState> {
  const { rows } = await q.query<RoleState>(
    `select r.rolsuper or exists (select 1 from pg_class c where c.relowner = r.oid and c.relkind in ('r', 'p') and c.relnamespace = 'public'::regnamespace) as owns,
            (select coalesce(array_agg(x.t || ' ' || x.p order by x.t, x.p), '{}') from unnest($1::text[], $2::text[]) as x (t, p)
              where to_regclass('public.' || x.t) is not null and has_table_privilege(current_user, to_regclass('public.' || x.t), x.p)) as open
       from pg_roles r where r.rolname = current_user`,
    [FORBIDDEN.map(([t]) => t), FORBIDDEN.map(([, p]) => p)],
  );
  return rows[0]!;
}

const WHERE = "app/deploy/README.md, A smaller database account";

/**
 * After the migrations, on the connection that made them and holds the migration lock: the account `databaseUrl` names exists, has that
 * password and exactly its rights, and signs in to this very database. Says what it did in one line, never the password or an address.
 * An account that is not a small one (the owner itself, say) is left as it is and the site runs as before: said here, and by the server.
 */
export async function makeSmallRole(owner: pg.Client, databaseUrl: string, say: (line: string) => void): Promise<void> {
  const { name, password } = loginOf(databaseUrl);
  if ((await ensureLogin(owner, name, password)) === "too-powerful") {
    say(`WARNING: DATABASE_URL names an account with rights over the whole database, so nothing was given or taken: the server could still empty the audit log and the ledger. Name a new account there (${WHERE}).`);
    return;
  }
  await owner.query("begin");
  try {
    await grantSmallRole(owner, name);
    await owner.query("commit");
  } catch (err) {
    await owner.query("rollback").catch(() => {});
    throw err;
  }

  const same = "select current_database() as name, pg_postmaster_start_time()::text as since";
  const mine = (await owner.query<{ name: string; since: string }>(same)).rows[0]!;
  const c = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  try {
    await c.connect().catch((err: unknown) => {
      throw new Error("the small account was made, but it cannot sign in where DATABASE_URL points", { cause: err });
    });
    const its = (await c.query<{ name: string; since: string }>(same)).rows[0]!;
    if (its.name !== mine.name || its.since !== mine.since) throw new Error("DATABASE_URL and MIGRATION_DATABASE_URL point at two different databases: the first must be the same database with the small account's name and password");
    const state = await roleState(c);
    if (state.owns || state.open.length > 0) throw new Error(`the small account may still change records it must not: ${state.open.join(", ")}`);
  } finally {
    await c.end().catch(() => {});
  }
  say("the server's database account is ready: it can use every table, and cannot empty or rewrite the audit log and the ledger");
}

/**
 * The server's one line about its account, at its start (server.ts): only where a small one is meant to be used, and never a reason not to
 * start. `DATABASE_ACCOUNT=small` comes from the start command, which has dropped the large credential; that credential still being here is
 * said first, for then the start command is not the image's.
 */
export async function sayDatabaseRole(o: {
  db: Queryable;
  env: NodeJS.ProcessEnv;
  log: { info(details: Record<string, unknown>, msg: string): void; warn(details: Record<string, unknown>, msg: string): void };
}): Promise<void> {
  const leaked = (o.env.MIGRATION_DATABASE_URL ?? "") !== "";
  if (!leaked && o.env[ACCOUNT_VARIABLE] !== SMALL) return;
  const metric = "database_account";
  try {
    const state = await roleState(o.db);
    const large = state.owns || state.open.length > 0;
    if (leaked) {
      o.log.warn(
        { metric, state: large ? "large" : "small", credential: "present" },
        `the server was started with MIGRATION_DATABASE_URL in its environment, so whoever reads that environment holds the account that owns the database. Start it with the image's own start command, which drops it first (${WHERE})`,
      );
    }
    if (large) {
      o.log.warn(
        { metric, state: "large", owns: state.owns, open: state.open },
        `the server runs as a database account that can empty the audit log and the ledger, although MIGRATION_DATABASE_URL is set: DATABASE_URL still names the large account (${WHERE})`,
      );
    } else if (!leaked) {
      o.log.info({ metric, state: "small" }, "the server runs as the small database account: it cannot empty or rewrite the audit log and the ledger");
    }
  } catch (err) {
    o.log.warn({ metric, state: "unknown", code: (err as { code?: string } | null)?.code }, "which database account the server runs as could not be read");
  }
}
