// The suite's own way into its database (docs/design/2026-12-23-sealed-at-rest.md): through the service's door, with the service's key, so
// what a spec writes there is locked as the service would lock it, and what it reads is opened. And the look at the end of a run: no column
// that is locked may hold open words. Local mode only.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { E2E_DATABASE, E2E_TEXT_KEYS, REMOTE, SERVICE_DIR, e2eDatabaseUrl } from "./env.mjs";

/** A module of the service as the suite built it (system.mjs). */
const built = (file) => import(pathToFileURL(path.join(SERVICE_DIR, "dist", file)).href);

async function door() {
  const [{ WordsClient }, { parseTextKeys, useTextKeys }] = await Promise.all([built("words/door.js"), built("words/lock.js")]);
  useTextKeys(parseTextKeys(E2E_TEXT_KEYS));
  return WordsClient;
}

/** Runs `work(client)` on a connection to the suite's database; resolves with what it returns. Refused unless it really is that database. */
export async function withDatabase(work) {
  if (REMOTE) throw new Error("the database is reachable only in the local suite");
  const client = new (await door())({ connectionString: e2eDatabaseUrl() });
  await client.connect();
  try {
    const { rows } = await client.query("select current_database() as name");
    if (rows[0].name !== E2E_DATABASE) throw new Error(`refusing to change database ${rows[0].name}`);
    return await work(client);
  } finally {
    await client.end();
  }
}

/** The same, in one transaction. */
export const inTransaction = (work) =>
  withDatabase(async (client) => {
    await client.query("begin");
    try {
      const out = await work(client);
      await client.query("commit");
      return out;
    } catch (err) {
      await client.query("rollback");
      throw err;
    }
  });

/**
 * Right after the service's first start, on the emptied database: there is nothing from before to convert, so whatever its job finds open
 * during the run was written without its lock, and it notes where (`words_found_open`).
 */
export const nothingToConvert = () =>
  withDatabase(async (client) => {
    const { rowCount } = await client.query("update text_keys set words_done_at = now()");
    if (rowCount !== 1) throw new Error("the service has no record of its key: does it lock what is written?");
  });

/** The end of a run, once the service has stopped: throws with the columns that hold open words, or held some that the job has locked since. */
export async function nothingLeftOpen() {
  const { LOCKED_COLUMNS } = await built("words/plan.js");
  const places = await withDatabase(async (client) => {
    const open = LOCKED_COLUMNS.map((place) => {
      const [table, column] = place.split(".");
      return `select '${place}' as place where exists (select 1 from ${table} where public.words_open(${column}))`;
    });
    const { rows } = await client.query(`select place from (${open.join(" union all ")}) o union select place from words_found_open order by place`);
    return rows.map((r) => r.place);
  });
  if (places.length > 0) throw new Error(`words were written without their lock, in ${places.join(", ")}: every one goes in as a parameter of a statement that names its column (app/service/src/words/door.ts)`);
}
