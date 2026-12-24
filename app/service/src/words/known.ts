import type { Config } from "../config.ts";
import type { Db, Queryable } from "../db.ts";
import { haveTextKeys, lockingKeyNumber, lockNewWords, seal, textKeys, useTextKeys } from "./lock.ts";

/**
 * The service does not start without its keys, nor with ones that are not this database's (docs/design/2026-12-23-sealed-at-rest.md):
 * whatever it wrote with a wrong key would be lost for whoever holds the right one. For each key that has locked here a sentence everybody
 * may know is kept, locked with it (`text_keys`, migration 177), and at each start every one of them must open.
 */
const KNOWN = "Haiyo";

/**
 * This process's keys from its configuration, and whether it locks new words or only opens (`TEXT_SEAL=read`, the one step back). (A test
 * process gives the keys once, for every app it builds.)
 */
export function holdTextKeys(config: Pick<Config, "textKeys" | "sealWords">): void {
  lockNewWords(config.sealWords);
  if (config.textKeys) useTextKeys(config.textKeys);
  else if (!haveTextKeys()) {
    throw new Error(
      "Invalid configuration: TEXT_KEYS: what people write is locked with it, and the service does not start without it. A new site makes one with `openssl rand -base64 32` and sets TEXT_KEYS=1:<what it printed>; keep it somewhere else too, without it every message is lost for good",
    );
  }
}

/** Refuses when a key that has locked here is not among this process's; whether the one that locks now has its record already. */
async function recordOpens(q: Queryable): Promise<boolean> {
  const { rows } = await q.query<{ number: number; known: string; since: string }>(
    "select number, known, to_char(made_at at time zone 'UTC', 'YYYY-MM-DD') as since from text_keys order by number",
  );
  const other = rows.find((r) => r.known !== KNOWN);
  if (other) {
    const n = other.number;
    throw new Error(
      `TEXT_KEYS: what is written here is locked with key ${n} since ${other.since}, and ${textKeys().byNumber.has(n) ? "the key given under that number is another one" : "TEXT_KEYS does not list it"}: the service does not start. Give key ${n} as it was then; a new key goes behind it, under a number of its own. Only when that first start was a mistake and nothing has been written since: \`delete from text_keys where number = ${n}\` in the database forgets it`,
    );
  }
  return rows.some((r) => r.number === lockingKeyNumber());
}

/**
 * Refuses a database where words were locked with a key this process does not hold, and one that could not say so. A key's record is made by
 * its first start that locks (`locks`): while nothing is locked, a mistyped key has done no harm and leaves nothing behind that would keep
 * the right one out.
 */
export async function checkTextKeys(db: Db, locks: boolean): Promise<void> {
  try {
    if ((await recordOpens(db)) || !locks) return;
  } catch (err) {
    // A schema below 177 has no such table, and nothing in it is locked. What would be from here on, nobody could tell the key of.
    if ((err as { code?: unknown }).code !== "42P01") throw err;
    if (!locks) return;
    throw new Error("this database has no text_keys (migration 177), so nothing would say which key its words are locked with: apply the migrations first (`node dist/cli.js migrate`)");
  }
  // Two instances may start for the first time at once, with different keys by mistake: the second sees the first one's record.
  await db.tx(async (t) => {
    await t.query("select pg_advisory_xact_lock(hashtextextended('text_keys', 0))");
    if (!(await recordOpens(t))) await t.query("insert into text_keys (number, known) values ($1, $2)", [lockingKeyNumber(), seal(KNOWN)]);
  });
}
