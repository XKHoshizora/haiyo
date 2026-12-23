// What the test server is: its version, the settings that decide the timings and what it writes down of a statement.
import { connect } from "./lib.mjs";

const c = await connect(null);
console.log((await c.query("select version()")).rows[0].version);
for (const name of [
  "shared_buffers", "work_mem", "max_wal_size", "fsync", "synchronous_commit", "full_page_writes", "jit",
  "max_parallel_workers_per_gather", "default_toast_compression", "effective_cache_size", "random_page_cost",
  "shared_preload_libraries", "log_statement", "log_min_duration_statement", "log_min_error_statement",
  "log_parameter_max_length", "log_parameter_max_length_on_error", "track_activity_query_size", "max_connections", "autovacuum",
]) {
  const { rows } = await c.query("select current_setting($1, true) as v", [name]).catch(() => ({ rows: [{ v: "(not ours to read)" }] }));
  console.log(`${name} = ${rows[0].v}`);
}
console.log((await c.query("select rolsuper, rolcreatedb, rolcreaterole from pg_roles where rolname = current_user")).rows[0]);
console.log((await c.query("select name, default_version from pg_available_extensions where name in ('pgcrypto','pg_trgm','citext','pg_stat_statements','pg_bigm','pgroonga') order by 1")).rows);
console.log((await c.query("select count(*)::int as sessions, count(*) filter (where state = 'active')::int as active from pg_stat_activity")).rows[0]);
await c.end();
