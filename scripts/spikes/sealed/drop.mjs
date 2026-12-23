// Drops the spike's own databases (mai_sealed_*), all of them or the ones named. From app/service: node ../../scripts/spikes/sealed/drop.mjs
import { connect, dropDatabase } from "./lib.mjs";

const c = await connect(null);
const { rows } = await c.query("select datname from pg_database where datname ~ '^mai_sealed_[a-z0-9_]+$' and datdba = (select oid from pg_roles where rolname = current_user) order by 1");
await c.end();
const named = process.argv.slice(2);
for (const { datname } of rows.filter((r) => named.length === 0 || named.includes(r.datname))) {
  await dropDatabase(datname);
  console.log(`dropped ${datname}`);
}
