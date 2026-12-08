import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/db.ts";
import { runMigrations, undoMigration } from "../../src/migrate.ts";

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
 * last applied): `name` is then the last one applied. `runMigrations` puts them back.
 */
export async function undoAfter(databaseUrl: string, name: string): Promise<void> {
  for (const later of migrationsAfter(name).reverse()) await undoMigration(databaseUrl, later, { quiet: true, confirmed: true });
}

/**
 * What today's code reads on every signed-in request and every run admission, lent to a schema that a walk took back under the migration
 * that adds it (`tests/errands-m2-084.test.ts`, `tests/errands-one-life-097.test.ts` sign people up and run the start-up's code there).
 * A real start-up never meets this — migrations run before any code. Each entry: the migration, and the statement that lends its column.
 */
const LENT: ReadonlyArray<{ migration: string; lend: string; takeBack: string }> = [
  {
    // 118: an account an operator disabled (`requirePrincipal`, `admitRun`, `extend`, `reachSql` read it).
    migration: "118_admin_disable",
    lend: "alter table principals add column if not exists disabled_at timestamptz",
    takeBack: "alter table principals drop column if exists disabled_at",
  },
];

const applied = async (db: Pick<Db, "query">, name: string): Promise<boolean> =>
  ((await db.query("select 1 from pgmigrations where name = $1", [name])).rowCount ?? 0) > 0;

/** Lends every column of `LENT` whose migration is not applied now (see there). */
export async function lendTodaysColumns(db: Pick<Db, "query">): Promise<void> {
  for (const l of LENT) if (!(await applied(db, l.migration))) await db.query(l.lend);
}

/** `runMigrations`, the lent columns taken back first (their migrations then add them as they are written). */
export async function upAgain(databaseUrl: string, db: Pick<Db, "query">): Promise<void> {
  for (const l of LENT) if (!(await applied(db, l.migration))) await db.query(l.takeBack);
  await runMigrations(databaseUrl, { quiet: true });
}
