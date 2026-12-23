import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { haveTextKeys, lockingKeyNumber, seal, textKeys, useTextKeys } from "./lock.ts";

/**
 * The service does not start without its keys, nor with ones that are not this database's (docs/design/2026-12-23-sealed-at-rest.md):
 * whatever it wrote with a wrong key would be lost for whoever holds the right one. For each key a sentence everybody may know is kept
 * locked in the database (`text_keys`, migration 175), and at each start every one of them must open.
 */
const KNOWN = "Haiyo";

/** This process's keys from its configuration. (A test process gives them once, for every app it builds.) */
export function holdTextKeys(config: Pick<Config, "textKeys">): void {
  if (config.textKeys) useTextKeys(config.textKeys);
  else if (!haveTextKeys()) {
    throw new Error(
      "Invalid configuration: TEXT_KEYS: what people write is locked with it, and the service does not start without it. A new site makes one with `openssl rand -base64 32` and sets TEXT_KEYS=1:<what it printed>; keep it somewhere else too, without it every message is lost for good",
    );
  }
}

/** Refuses a database whose words were locked with keys this process does not hold; writes the sentence for a key's first start. */
export async function checkTextKeys(db: Queryable): Promise<void> {
  const read = async () => (await db.query<{ number: number; known: string }>("select number, known from text_keys order by number")).rows;
  const wrong = (rows: Array<{ number: number; known: string }>) => rows.filter((r) => r.known !== KNOWN).map((r) => r.number);
  let rows;
  try {
    rows = await read();
  } catch (err) {
    // (A schema below 175 has no such table, and nothing in it is locked.)
    if ((err as { code?: unknown }).code === "42P01") return;
    throw err;
  }
  const refuse = (numbers: number[]) =>
    new Error(
      `TEXT_KEYS: this database holds words locked with key ${numbers.join(", ")}, and ${numbers.some((n) => textKeys().byNumber.has(n)) ? "the key given under that number is another one" : "TEXT_KEYS does not list it"}: the service does not start`,
    );
  if (wrong(rows).length > 0) throw refuse(wrong(rows));
  const locking = lockingKeyNumber();
  if (rows.some((r) => r.number === locking)) return;
  // Two instances may start at once, and only one of them writes: the other must hold the same key.
  await db.query("insert into text_keys (number, known) values ($1, $2) on conflict (number) do nothing", [locking, seal(KNOWN)]);
  const now = wrong(await read());
  if (now.length > 0) throw refuse(now);
}
