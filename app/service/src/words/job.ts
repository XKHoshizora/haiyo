import type { BlobStore } from "../attachments/blob.ts";
import { holdBlob, referenced } from "../attachments/pending.ts";
import type { Db, Queryable } from "../db.ts";
import { AS_STORED } from "./door.ts";
import { locksFiles, type WordsFiles } from "./files.ts";
import { keyed, lockingKeyNumber, readmitBody, readmitText, seal, sealBody, UNOPENED_MARK } from "./lock.ts";
import { LOCKED_COLUMNS } from "./plan.ts";

/**
 * The job that locks what is open and never retires (docs/design/2026-12-23-sealed-at-rest.md). Migration 177 gave each locked column an
 * index of nothing but the rows with open words, so looking costs nothing when there are none. On a site from before, that is every row,
 * and the job converts them; later, a row there means that some statement writes words without locking them: the job locks it, and the
 * operators' page names the column.
 *
 * A row or a file that cannot be locked is passed over and counted, and nothing is called done while there is one. Its logs have a column's
 * name, counts and an error's code, never what was found.
 */
type Log = { info: (o: object, m: string) => void; error: (o: object, m: string) => void };

/** Rows of one transaction, and files of one look at the database. */
const BATCH = 500;
/** So many failures in one column, or among the files, are no bad rows any more (the store is away, a rule refuses them all): the next pass goes on. */
const TOO_MANY = 500;
/** (Never the error itself: the database's quotes the row it is about.) */
export const codeOf = (err: unknown): string => String((err as { code?: unknown } | null)?.code ?? (err instanceof Error ? err.name : "unknown"));

/**
 * `stop`: the service is being stopped, or the job is to end for another reason. It ends between two batches of rows, or two files, and the
 * next pass goes on from there.
 */
interface JobDeps {
  db: Db;
  blobs: WordsFiles;
  log: Log;
  stop?: AbortSignal;
}

/** All its passes, by one copy of the service at a time; null when another is at it. */
export async function lockWhatIsOpen({ blobs, ...deps }: Omit<JobDeps, "blobs"> & { blobs: BlobStore }): Promise<{ words: Record<string, number>; hashes: number; files: number } | null> {
  const lock = "hashtextextended('words_job', 0)";
  // (A lock of the connection's, not of a transaction's: a pass over a large site takes long. A connection that breaks lets it go, and what
  // two copies then do at once is still right: every row and every file has a lock of its own.)
  const connection = await deps.db.pool.connect();
  const broken = (): void => {};
  connection.on("error", broken);
  let mine = false;
  try {
    mine = (await connection.query<{ mine: boolean }>(`select pg_try_advisory_lock(${lock}) as mine`)).rows[0]!.mine;
    return mine ? { words: await lockOpenWords(deps), hashes: await keyOldHashes(deps), files: locksFiles(blobs) ? await lockOldFiles({ ...deps, blobs }) : 0 } : null;
  } finally {
    const letGo = mine ? await connection.query(`select pg_advisory_unlock(${lock})`).then(() => true, () => false) : true;
    connection.removeListener("error", broken);
    connection.release(!letGo);
  }
}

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

/** The row at `at` could not be locked, and its batch was taken back with it. */
class RowFailed extends Error {
  constructor(readonly at: string, cause: unknown) {
    super("words job: a row could not be locked", { cause });
  }
}

/** One batch of a column's open rows, but those at `passed`, locked under their row locks; how many. Rows somebody else holds are left to the next pass. */
async function lockSome(db: Db, place: string, batch: number, passed: readonly string[]): Promise<number> {
  const [table, column] = parts(place);
  return db.tx(async (t) => {
    await t.query("set local enable_seqscan = off");
    const { rows } = await t.query<{ at: string; type: string; words: unknown }>(
      { text: `select ctid::text as at, pg_typeof(${column})::text as type, ${column} as words from ${table} where public.words_open(${column}) and ctid <> all ($2::tid[]) limit $1 for update skip locked`, types: AS_STORED },
      [batch, passed],
    );
    for (const { at, type, words } of rows) {
      try {
        const { rows: after } = await t.query<{ open: boolean }>(
          `update ${table} set ${column} = $1::${type} where ctid = $2::tid returning public.words_open(${column}) as open`,
          [type === "jsonb" ? JSON.stringify(sealBody(readmitBody(bare(words)))) : lockedText(words as string), at],
        );
        // (The function and the lock would not agree on what is open: said, rather than locking the same rows for ever.)
        if (after[0]?.open !== false) throw Object.assign(new Error("open after it was locked"), { code: "still_open" });
      } catch (err) {
        throw new RowFailed(at, err);
      }
    }
    return rows.length;
  });
}

/** Every open row of a column, a batch at a time. A batch with a row that cannot be locked is done again without it. */
async function lockColumn({ db, stop }: Pick<JobDeps, "db" | "stop">, place: string, batch: number): Promise<{ locked: number; failed: number; code: string }> {
  const passed: string[] = [];
  let [locked, code] = [0, ""];
  for (let n = batch; n === batch && passed.length < TOO_MANY && !stop?.aborted; ) {
    try {
      n = await lockSome(db, place, batch, passed);
      locked += n;
    } catch (err) {
      if (!(err instanceof RowFailed)) throw err;
      passed.push(err.at);
      code = codeOf(err.cause);
    }
  }
  return { locked, failed: passed.length, code };
}

/**
 * A stored value without the signs of the lock that are nobody's: before 177 a person could have typed one, and it means nothing now.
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
export async function lockOpenWords(deps: Omit<JobDeps, "blobs">, batch = BATCH): Promise<Record<string, number>> {
  const { db, log } = deps;
  const found: Record<string, number> = {};
  const { rows } = await db.query("select 1 from text_keys where words_done_at is not null limit 1");
  const converted = rows.length > 0;
  const open = await openPlaces(db);
  for (const place of open) {
    const { locked, failed, code } = await lockColumn(deps, place, batch);
    if (failed > 0) log.error({ metric: "words_not_locked", column: place, rows: failed, code }, "words could not be locked; the next pass tries them again");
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

/** The hashes of words that are compared (lock.ts `keyed`), and whose each is. */
const HASHES = [
  { table: "messages", column: "client_fingerprint", whose: "sender_id" },
  { table: "external_desk_turns", column: "hash", whose: "agent_id" },
];

/**
 * The hashes of words from before they had a key are hashed once more, with it: plain, a short text is found by trying. Two indexes of
 * nothing but those (migration NNN) say where they are. How many there were.
 */
export async function keyOldHashes({ db, stop }: Pick<JobDeps, "db" | "stop">, batch = BATCH): Promise<number> {
  let done = 0;
  for (const { table, column, whose } of HASHES) {
    for (let n = batch; n === batch && !stop?.aborted; done += n) {
      n = await db.tx(async (t) => {
        await t.query("set local enable_seqscan = off");
        const { rows } = await t.query<{ at: string; whose: string; hash: string }>(
          `select ctid::text as at, ${whose}::text as whose, ${column} as hash from ${table} where ${column} ~ '^[0-9a-f]{64}$' limit $1 for update skip locked`,
          [batch],
        );
        await t.query(`update ${table} x set ${column} = n.hash from unnest($1::text[], $2::text[]) as n (at, hash) where x.ctid = n.at::tid`, [
          rows.map((r) => r.at),
          rows.map((r) => keyed(r.whose, r.hash)),
        ]);
        return rows.length;
      });
    }
  }
  return done;
}

/** Every file a row names, and when it was stored: null for the picture of a person, an Agent or a group, whose row does not say. */
const FILES = `select blob_key as key, created_at as at from attachments union all select original_key, created_at from attachments
  union all select full_key, updated_at from agent_looks union all select card_key, updated_at from agent_looks
  union all select avatar_key, null from principals union all select avatar_key, null from conversations`;

/** Those pictures this process has found locked, or has locked, by the key's number and theirs: each is looked at once, not in every pass. */
const pictures = new Set<string>();

/**
 * One pass over the files: each that is not locked with the key that locks now is written again in its place. Until a whole pass, from the
 * first file to the last, had none that failed, all of them, from where the last pass stopped. That one's start is noted
 * (`files_done_at`), and a later pass looks again at what was stored since an hour before it: an instance of the version before may still
 * have been writing, or have been put back for a while, and it stores open files. Each that fails at none moves the time on.
 */
export async function lockOldFiles(deps: JobDeps, batch = BATCH): Promise<number> {
  const { db, blobs, log, stop } = deps;
  const number = lockingKeyNumber();
  const { rows: [state] } = await db.query<{ after: string; since: Date | null; now: Date }>(
    "select files_after as after, files_done_at - interval '1 hour' as since, now() as now from text_keys where number = $1",
    [number],
  );
  if (!state) return 0;
  const { since } = state;
  let after = state.after;
  const whole = since !== null || after === "";
  let [locked, failed, code] = [0, 0, ""];
  while (failed < TOO_MANY) {
    const { rows } = await db.query<{ key: string; at: Date | null }>(
      `select key, at from (${FILES}) f where key > $1 and ($2::timestamptz is null or at is null or at >= $2) order by key limit $3`,
      [after, since, batch],
    );
    for (const { key, at } of rows) {
      if (stop?.aborted) return locked;
      after = key;
      const picture = at === null ? `${number} ${key}` : null;
      if (picture !== null && pictures.has(picture)) continue;
      try {
        if (await lockFile(db, blobs, key)) locked += 1;
        if (picture !== null) pictures.add(picture);
      } catch (err) {
        failed += 1;
        code = codeOf(err);
      }
    }
    const ended = rows.length < batch;
    if (since === null) await db.query("update text_keys set files_after = $2 where number = $1", [number, ended ? "" : after]);
    if (!ended) continue;
    if (whole && failed === 0) await db.query("update text_keys set files_done_at = $2 where number = $1", [number, state.now]);
    break;
  }
  if (locked > 0) log.info({ metric: "files_locked", files: locked }, "files from before were locked");
  if (failed > 0) log.error({ metric: "files_not_locked", files: failed, code }, "files could not be locked; the next pass tries them again");
  else if (whole && since === null) log.info({ metric: "files_all_locked" }, "every file is locked");
  return locked;
}

/**
 * Writes one open file again under its lock; whether it did. The file may be deleted for good at this very moment, and then must not come
 * back: its record (attachments/pending.ts) is there before the first byte, for the sweep to find if this process ends here, and its row lock,
 * which a deletion waits for, is held until the file is written. When the row that names the file is gone, the record stays for whoever took it.
 */
async function lockFile(db: Db, blobs: WordsFiles, key: string): Promise<boolean> {
  if (!(await blobs.unlocked(key))) return false;
  await holdBlob(db, key);
  return db.tx(async (t) => {
    await t.query("select 1 from pending_blobs where key = $1 for update", [key]);
    // (Asked in a statement of its own, after the lock: so it sees what a deletion did that this one waited for.)
    const { rows: [held] } = await t.query<{ named: boolean }>(`select ${referenced("p.key")} as named from pending_blobs p where key = $1`, [key]);
    if (!held) throw new Error("a file's record was taken before it was written");
    if (!held.named) return false;
    const did = await blobs.relock(key);
    await t.query(`delete from pending_blobs p where key = $1 and ${referenced("p.key")}`, [key]);
    return did;
  });
}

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
