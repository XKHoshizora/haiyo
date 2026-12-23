// Every column that could hold somebody's words, from the catalogue of a freshly migrated database, with what the database itself does
// with its value: indexes, check constraints, triggers, defaults, generated columns. `node …/catalogue.mjs [--keep]`, from app/service.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { connect, dropDatabase, makeDatabase, urlOf } from "./lib.mjs";

const NAME = "mai_sealed_schema";
await makeDatabase(NAME);
const { runMigrations } = await import(pathToFileURL(path.join(process.cwd(), "src/migrate.ts")).href);
await runMigrations(urlOf(NAME), { quiet: true });
const c = await connect(NAME);
const { rows } = await c.query(`
  select n.nspname || '.' || t.relname as "table", a.attname as "column", format_type(a.atttypid, a.atttypmod) as type,
         (select array_agg(i.relname || ': ' || pg_get_indexdef(x.indexrelid) order by i.relname)
            from pg_index x join pg_class i on i.oid = x.indexrelid
           where x.indrelid = t.oid and (a.attnum = any(x.indkey) or pg_get_indexdef(x.indexrelid) ~ ('\\m' || a.attname || '\\M'))) as indexes,
         (select array_agg(pg_get_constraintdef(k.oid) order by k.conname) from pg_constraint k
           where k.conrelid = t.oid and k.contype in ('c', 'u', 'p', 'f') and a.attnum = any(k.conkey)) as checks,
         (select array_agg(distinct g.tgname::text) from pg_trigger g join pg_proc p on p.oid = g.tgfoid
           where g.tgrelid = t.oid and not g.tgisinternal and (pg_get_triggerdef(g.oid) ~ ('\\m' || a.attname || '\\M') or p.prosrc ~ ('\\m(new|old)\\.' || a.attname || '\\M'))) as triggers
    from pg_attribute a join pg_class t on t.oid = a.attrelid join pg_namespace n on n.oid = t.relnamespace
   where t.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
     and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
     and format_type(a.atttypid, null) in ('text', 'jsonb', 'json', 'citext', 'character varying', 'text[]', 'jsonb[]', 'bytea')
   order by 1, a.attnum`);
let table = "";
for (const r of rows) {
  if (r.table !== table) console.log(`\n${(table = r.table)}`);
  const more = [
    ...(r.indexes ?? []).map((x) => `IDX ${x.replace(/create (unique )?index \S+ on \S+ using /i, "$1")}`),
    ...(r.checks ?? []).map((x) => `CON ${x}`),
    ...(r.triggers ?? []).map((x) => `TRG ${x}`),
  ];
  console.log(`  ${r.column} ${r.type}${more.length ? `\n      ${more.join("\n      ")}` : ""}`);
}
await c.end();
if (!process.argv.includes("--keep")) await dropDatabase(NAME);
