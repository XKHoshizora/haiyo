import { LOCKED_COLUMNS } from "../accounts/erase.ts";
import type { Db, Queryable } from "../db.ts";
import { AS_STORED } from "./door.ts";
import type { WordsFiles } from "./files.ts";
import { lockingKeyNumber, readmitBody, readmitText, seal, sealBody, UNOPENED_MARK } from "./lock.ts";

/**
 * The job that locks what is open and never retires (docs/design/2026-12-23-sealed-at-rest.md). Migration 176 gave each locked column an
 * index of nothing but the rows with open words, so looking costs nothing when there are none. On a site from before, that is every row,
 * and the job converts them; later, a row there means that some statement writes words without locking them: the job locks it, and the
 * operators' page names the column.
 *
 * Its logs have a column's name and counts, never what was found.
 */
type Log = { info: (o: object, m: string) => void; error: (o: object, m: string) => void };

/** Rows of one transaction, and files of one look at the database. */
const BATCH = 500;

const parts = (place: string): [string, string] => place.split(".") as [string, string];

/** The locked columns that have a row with open words, by the indexes alone. (The browser tests end by asking this.) */
export async function openPlaces(db: Db): Promise<string[]> {
  const sql = LOCKED_COLUMNS.map((place) => {
    const [table, column] = parts(place);
    return `select '${place}' as place where exists (select 1 from ${table} where public.words_open(${column}))`;
  }).join(" union all ");
  return db.tx(async (t) => {
    // (The planner takes a third of a table's rows for open ones, and a table for the quickest place to meet one.)
    await t.query("set local enable_seqscan = off");
    return (await t.query<{ place: string }>(sql)).rows.map((r) => r.place);
  });
}

/** One batch of a column's open rows, locked under their row locks; how many. Rows somebody else holds are left to the next pass. */
async function lockSome(db: Db, place: string, batch: number): Promise<number> {
  const [table, column] = parts(place);
  return db.tx(async (t) => {
    await t.query("set local enable_seqscan = off");
    const { rows } = await t.query<{ at: string; type: string; words: unknown }>(
      { text: `select ctid::text as at, pg_typeof(${column})::text as type, ${column} as words from ${table} where public.words_open(${column}) limit $1 for update skip locked`, types: AS_STORED },
      [batch],
    );
    for (const { at, type, words } of rows) {
      const { rows: after } = await t.query<{ open: boolean }>(
        `update ${table} set ${column} = $1::${type} where ctid = $2::tid returning public.words_open(${column}) as open`,
        [type === "jsonb" ? JSON.stringify(sealBody(readmitBody(bare(words)))) : lockedText(words as string), at],
      );
      // (The function and the lock would not agree on what is open: said, rather than locking the same rows for ever.)
      if (after[0]?.open !== false) throw new Error(`words job: a row of ${place} is open after it was locked`);
    }
    return rows.length;
  });
}

/**
 * A stored value without the signs of the lock that are nobody's: before 176 a person could have typed one, and it means nothing now.
 * (The whole tokens in it stay: `readmitText` gives them their mark back.)
 */
function bare(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll(UNOPENED_MARK, "");
  if (Array.isArray(value)) return value.map(bare);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bare(v)]));
}
// (A text of nothing but such signs has no words left; a column that must not be empty keeps a space.)
const lockedText = (stored: string): string => seal(readmitText(bare(stored) as string)) || " ";

/**
 * One pass over the words. Everything open is locked, a batch at a time. The first pass that finds nothing says so in `text_keys`: from
 * then on what a later one finds was written without a lock, which is an error of the service's and goes on the operators' page
 * (`words_found_open`). Not the pass that converted the rest: an instance of the release before may still have been writing beside it.
 */
export async function lockOpenWords(deps: { db: Db; log: Log }, batch = BATCH): Promise<Record<string, number>> {
  const { db, log } = deps;
  const found: Record<string, number> = {};
  const { rows } = await db.query("select 1 from text_keys where words_done_at is not null limit 1");
  const converted = rows.length > 0;
  const open = await openPlaces(db);
  for (const place of open) {
    let locked = 0;
    for (let n = batch; n === batch; locked += n) n = await lockSome(db, place, batch);
    if (locked === 0) continue;
    found[place] = locked;
    if (!converted) {
      log.info({ metric: "words_locked", column: place, rows: locked }, "words from before were locked");
      continue;
    }
    await db.query(
      `insert into words_found_open (place, rows) values ($1, $2)
       on conflict (place) do update set rows = words_found_open.rows + excluded.rows, last_at = now()`,
      [place, locked],
    );
    log.error({ metric: "words_found_open", column: place, rows: locked }, "words were written without their lock; they are locked now, and the statement that wrote them must be found");
  }
  if (open.length === 0 && !converted) {
    await db.query("update text_keys set words_done_at = now() where number = $1", [lockingKeyNumber()]);
    log.info({ metric: "words_all_locked" }, "no column has open words any more");
  }
  return found;
}

/** Every file a row names, once. */
const FILES = `select blob_key as key from attachments union select original_key from attachments union select avatar_key from principals
  union select avatar_key from conversations union select full_key from agent_looks union select card_key from agent_looks`;

/**
 * One pass over the files, from where the last one stopped to the end: each that is not locked with the key that locks now is written
 * again in its place. Done when a whole pass, from the first file to the last, had none to lock (new files are locked as they come).
 */
export async function lockOldFiles(deps: { db: Db; blobs: WordsFiles; log: Log }, batch = BATCH): Promise<number> {
  const { db, blobs, log } = deps;
  const number = lockingKeyNumber();
  const { rows: [state] } = await db.query<{ files_after: string; files_done_at: Date | null }>("select files_after, files_done_at from text_keys where number = $1", [number]);
  if (!state || state.files_done_at !== null) return 0;
  let after = state.files_after;
  const fromTheStart = after === "";
  let locked = 0;
  for (;;) {
    const { rows } = await db.query<{ key: string }>(`select key from (${FILES}) f where key > $1 order by key limit $2`, [after, batch]);
    if (rows.length === 0) break;
    for (const { key } of rows) {
      if (await blobs.relock(key)) {
        locked += 1;
        // Deleted for good while it was being written again: the new one goes too.
        if (!(await named(db, key))) await blobs.delete(key);
      }
      after = key;
    }
    await db.query("update text_keys set files_after = $2 where number = $1", [number, after]);
  }
  const done = fromTheStart && locked === 0;
  await db.query("update text_keys set files_after = '', files_done_at = case when $2 then now() end where number = $1", [number, done]);
  if (locked > 0) log.info({ metric: "files_locked", files: locked }, "files from before were locked");
  if (done) log.info({ metric: "files_all_locked" }, "every file is locked");
  return locked;
}

const named = async (q: Queryable, key: string): Promise<boolean> => ((await q.query(`select 1 from (${FILES}) f where key = $1 limit 1`, [key])).rowCount ?? 0) > 0;

/** `TEXT_SEAL=read`: new words are written open again, so what a later pass finds is once more a conversion, not a forgotten lock. */
export async function forgetLocked(q: Queryable): Promise<void> {
  await q.query("update text_keys set words_done_at = null, files_done_at = null, files_after = '' where words_done_at is not null or files_done_at is not null or files_after <> ''");
}

/** What the operators' page says of it: the columns where words were found open in the last week, after the site was converted. */
export async function foundOpen(q: Queryable): Promise<Array<{ place: string; rows: number; lastAt: Date }>> {
  const { rows } = await q.query<{ place: string; rows: string; last_at: Date }>(
    "select place, rows::text, last_at from words_found_open where last_at > now() - interval '7 days' order by last_at desc, place",
  );
  return rows.map((r) => ({ place: r.place, rows: Number(r.rows), lastAt: r.last_at }));
}
