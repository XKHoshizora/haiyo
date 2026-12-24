import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { Queryable } from "../src/db.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

const { db } = useApp({ env: SITE_ENV, agentWorker: false });
const [up, down] = readFileSync(new URL("../migrations/180_audit_restores.sql", import.meta.url), "utf8").split("-- Down Migration") as [string, string];

/** An audit row written the way `pg_restore` writes it: with no search path. The error's code, or "stored". */
async function restored(q: Queryable): Promise<string> {
  await q.query("savepoint row");
  try {
    await q.query("set local search_path = ''");
    await q.query(
      `insert into public.admin_audit (at, actor, command, outcome, target_ids, fields, hash)
       values (now(), 'maintenance', 'accounts.disable', 'ok', '{abc}', '{"day":"2026-12-24"}', repeat('a', 64))`,
    );
    return "stored";
  } catch (err) {
    return (err as { code: string }).code;
  } finally {
    await q.query("rollback to savepoint row");
  }
}

it("a copy of the audit can be brought back; undone it cannot, and applied again it can", async () => {
  await db.tx(async (t) => {
    expect(await restored(t)).toBe("stored");
    await t.query(down);
    expect(await restored(t)).toBe("42883");
    await t.query(up);
    expect(await restored(t)).toBe("stored");
  });
});

/**
 * What the database works out itself while rows are brought back (checks, indexes, defaults) runs with no search path. So none of our functions
 * but a trigger's (made after the rows) names another of ours, or a table, without its schema.
 */
it("no function of ours that a check, an index or a default could use names anything of ours without its schema", async () => {
  const { rows } = await db.query<{ name: string; body: string }>(
    `select p.proname as name, p.prosrc as body from pg_proc p
      where p.pronamespace = 'public'::regnamespace and p.prorettype <> 'trigger'::regtype
        and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')`,
  );
  const { rows: tables } = await db.query<{ name: string }>("select relname as name from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v')");
  expect(rows.map((r) => r.name)).toContain("admin_audit_fields_ok");
  const bare = rows.flatMap(({ name, body }) => {
    const text = body.replace(/--.*$/gm, "").replace(/'(?:[^']|'')*'/g, "''");
    return [
      ...rows.filter((f) => new RegExp(`(?<![.\\w])${f.name}\\s*\\(`).test(text)).map((f) => `${name}: ${f.name}()`),
      ...tables.filter((t) => new RegExp(`\\b(?:from|join|into|update)\\s+${t.name}\\b`, "i").test(text)).map((t) => `${name}: ${t.name}`),
    ];
  });
  expect(bare).toEqual([]);
});
