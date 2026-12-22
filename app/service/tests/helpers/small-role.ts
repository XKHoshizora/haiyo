import pg from "pg";
import { roleState } from "../../src/db-role.ts";
import { migrateForDeploy, runMigrations } from "../../src/migrate.ts";

/**
 * The integration files with the app on the running service's own small database account (src/db-role.ts), as a site has it: `useApp` then
 * gives the app that account, while a test's own statements — its set-up, its looks into the tables, the clean-up between tests, which
 * empties tables the service may not — stay on the account that owns them. `TEST_SMALL_ROLE` turns it on:
 *  - `1` (the workflow's job, .github/workflows/ci.yml): a real second account, made by the very `migrate` a deploy runs. Needs a test
 *    account that may make others.
 *  - `rehearse` (a machine whose test account may not): the app gets connections of its own on the SAME account. It proves nothing about
 *    rights; it shows that a file's tests hold with the two apart, and scripts/dev/service-role/ tells what the small account would refuse.
 * Unset, everything is as ever: one account, one pool.
 */
const MODE = process.env.TEST_SMALL_ROLE ?? "";
if (!["", "1", "rehearse"].includes(MODE)) throw new Error("TEST_SMALL_ROLE is 1, rehearse or unset");
export const smallRole = MODE !== "";
const real = MODE === "1";

/** On every connection made for the app, so that they can be told from a test's own. */
export const SMALL_APPLICATION = "haiyo_small_role";
const NAME = "haiyo_service_test";

/** `url`'s database as the app is to reach it. The password is a throwaway account's on a throwaway server. */
export function smallUrl(url: string): string {
  const u = new URL(url);
  u.searchParams.set("application_name", SMALL_APPLICATION);
  if (real) {
    u.username = NAME;
    u.password = "only-ever-in-a-test-database";
  }
  return u.toString();
}

/** A test database at the newest migration, with the small account's rights in it when files run on that account. */
export async function toNewest(url: string): Promise<void> {
  if (!real) return runMigrations(url, { quiet: true });
  await migrateForDeploy(smallUrl(url), url, { quiet: true });
  // Never a run that proves nothing: an account of that name left with more rights would refuse no statement at all.
  const c = new pg.Client({ connectionString: smallUrl(url) });
  await c.connect();
  try {
    const state = await roleState(c);
    if (state.owns || state.open.length > 0) throw new Error("TEST_SMALL_ROLE=1, but the account the app would run on is no small one");
  } finally {
    await c.end();
  }
}

/**
 * Every statement Postgres refuses the small account fails the file it happened in, also one whose error the service caught and only wrote
 * to its log. (Called by tests/helpers/newest-schema.ts, before the file makes a connection; `afterAll` is vitest's, handed in because the
 * global setup loads this module too, where vitest has none.)
 */
export function watchRefusals(afterAll: (check: () => void) => void): void {
  if (!real) return;
  const refused = new Set<string>();
  interface Inner {
    connection: { on(event: "errorMessage", heard: (m: { code?: string; message?: string }) => void): void };
    connectionParameters: { application_name?: string };
    _getActiveQuery?: () => { text?: string } | null;
  }
  const connect = pg.Client.prototype.connect as (this: pg.Client, ...args: unknown[]) => unknown;
  pg.Client.prototype.connect = function (this: pg.Client, ...args: unknown[]) {
    const inner = this as unknown as Inner;
    if (inner.connectionParameters.application_name === SMALL_APPLICATION) {
      inner.connection.on("errorMessage", (m) => {
        if (m.code === "42501") refused.add(`${m.message}: ${(inner._getActiveQuery?.()?.text ?? "").replace(/\s+/g, " ").slice(0, 300)}`);
      });
    }
    return connect.apply(this, args);
  } as typeof pg.Client.prototype.connect;
  afterAll(() => {
    if (refused.size > 0) throw new Error(`the small database account was refused ${refused.size} statement(s):\n${[...refused].join("\n")}`);
  });
}
