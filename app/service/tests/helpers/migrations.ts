import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDb } from "../../src/db.ts";
import { undoMigration } from "../../src/migrate.ts";
import { lockNewWords } from "../../src/words/lock.ts";
import { JSON_WORDS, LOCKED_COLUMNS } from "../../src/words/plan.ts";

/**
 * The chain of migrations as the runner sees it, read from the folder: so a test that takes back what was applied after a migration
 * never names those successors, and a new file in migrations/ needs no test edited (two branches that each added one, 082 and 083,
 * had each written the other's chain as ending at its own). A test ABOUT a migration names that one; the chain around it comes from here.
 */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

/** The leading digits of a file name (node-pg-migrate's numeric prefix). */
const prefix = (file: string): number => Number(/^\d+/.exec(file)?.[0] ?? Number.NaN);

/**
 * Every migration's name (its file name without the extension), in the order the runner applies them: node-pg-migrate's own rule
 * (`getMigrationFilePaths`) — files not starting with a dot, by numeric prefix, then by name compared numerically.
 */
export function migrationNames(dir: string = MIGRATIONS_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => (d.isFile() || d.isSymbolicLink()) && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort((a, b) => prefix(a) - prefix(b) || a.localeCompare(b, undefined, { usage: "sort", numeric: true, sensitivity: "variant", ignorePunctuation: true }))
    .map((file) => file.replace(/\.[^.]+$/, ""));
}

function indexOf(name: string, names: string[]): number {
  const at = names.indexOf(name);
  if (at < 0) throw new Error(`no migration named ${name} in the folder`);
  return at;
}

/**
 * What the migrations folder holds, as one hash: every migration's name and content, in the runner's order. The global setup
 * marks each test database it migrates with it (tests/helpers/global-setup.ts), so a database migrated from other files —
 * a migration edited since, which the runner would not apply again under the same name — is made again rather than used.
 */
export function migrationsFingerprint(dir: string = MIGRATIONS_DIR): string {
  const files = new Map(readdirSync(dir).map((file) => [file.replace(/\.[^.]+$/, ""), file]));
  const hash = createHash("sha256");
  for (const name of migrationNames(dir)) hash.update(`${name}\0`).update(readFileSync(path.join(dir, files.get(name)!))).update("\0");
  return hash.digest("hex").slice(0, 32);
}

/** The last migration: what every applied database ends at. */
export function lastMigration(dir: string = MIGRATIONS_DIR): string {
  const names = migrationNames(dir);
  if (names.length === 0) throw new Error(`no migration in ${dir}`);
  return names.at(-1)!;
}

/** The migrations applied after `name`, oldest first (none when it is the last). */
export function migrationsAfter(name: string, dir: string = MIGRATIONS_DIR): string[] {
  const names = migrationNames(dir);
  return names.slice(indexOf(name, names) + 1);
}

/** The migration right under `name` (what is the last applied once `name` is undone). */
export function migrationBefore(name: string, dir: string = MIGRATIONS_DIR): string {
  const names = migrationNames(dir);
  const at = indexOf(name, names);
  if (at === 0) throw new Error(`${name} is the first migration`);
  return names[at - 1]!;
}

/**
 * Takes back, newest first, every migration applied after `name` (each confirmed, through `undoMigration`, which refuses any but the
 * last applied): `name` is then the last one applied. `runMigrations` puts them back. Where 177 or one after it goes, what is locked is
 * opened first: 177 and the two after it refuse otherwise, and what is under them was written open.
 */
export async function undoAfter(databaseUrl: string, name: string): Promise<void> {
  const later = migrationsAfter(name).reverse();
  if (later.some((one) => prefix(one) >= 177)) await openWords(databaseUrl);
  for (const one of later) await undoMigration(databaseUrl, one, { quiet: true, confirmed: true });
}
/** As `undoAfter`, and `name` with them. */
export async function undoFrom(databaseUrl: string, name: string): Promise<void> {
  if (prefix(name) >= 177) await openWords(databaseUrl);
  await undoAfter(databaseUrl, name);
  await undoMigration(databaseUrl, name, { quiet: true, confirmed: true });
}

/** Every locked word of the database written open, and nothing locked by this process from here on, as with TEXT_SEAL=read. */
async function openWords(databaseUrl: string): Promise<void> {
  lockNewWords(false);
  const db = createDb(databaseUrl);
  try {
    for (const place of LOCKED_COLUMNS) {
      const [table, column] = place.split(".") as [string, string];
      const { rows } = await db.query<{ at: string; words: unknown }>(`select ctid::text as at, ${column} as words from ${table} where strpos(${column}::text, chr(64976)) > 0`);
      for (const { at, words } of rows) await db.query(`update ${table} set ${column} = $1 where ctid = $2::tid`, [JSON_WORDS.has(place) ? JSON.stringify(words) : words, at]);
    }
  } finally {
    await db.close();
  }
}

/** The Up and the Down of the migration called `what`, whatever its number is. */
export function sqlOf(what: string): [up: string, down: string] {
  const name = migrationNames().find((n) => n.replace(/^\d+_/, "") === what);
  if (name === undefined) throw new Error(`no migration is called ${what}`);
  return readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8").split("-- Down Migration") as [string, string];
}
