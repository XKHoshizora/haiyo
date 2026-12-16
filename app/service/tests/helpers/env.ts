import { config as loadDotenv } from "dotenv";
import { fileURLToPath } from "node:url";
import { assertTestDatabaseName } from "../../../../scripts/dev/test-databases.mjs";

const nameOf = (url: string): string => decodeURIComponent(new URL(url).pathname.replace(/^\/+/, ""));

/**
 * Loads app/service/.env and returns TEST_DATABASE_URL as given: the database the global setup migrates and copies. One
 * whose name is not a test database's (scripts/dev/test-databases.mjs: af_dev, a production database) is refused before
 * anything touches it.
 */
export function baseTestDatabaseUrl(): string {
  loadDotenv({ path: fileURLToPath(new URL("../../.env", import.meta.url)), quiet: true });
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is not set (see .env.example)");
  assertTestDatabaseName(nameOf(url));
  return url;
}

/**
 * The database of vitest worker `worker`: TEST_DATABASE_URL's database name followed by `_w<worker>`, on the same server
 * (tests/helpers/global-setup.ts makes it). Workers run test files side by side, each against its own database, so no two
 * files running at once ever share a table; one worker runs its files one after another, as the whole suite once did on
 * one database.
 */
export function workerDatabaseUrl(base: string, worker: number): string {
  const name = `${nameOf(base)}_w${worker}`;
  assertTestDatabaseName(name);
  const u = new URL(base);
  u.pathname = "/" + encodeURIComponent(name);
  return u.toString();
}

/**
 * The test database URL: inside a vitest worker its own database (`workerDatabaseUrl`, by `VITEST_POOL_ID`, which vitest
 * numbers from 1 to `maxWorkers` and never gives to two workers at once), anywhere else TEST_DATABASE_URL itself.
 */
export function testDatabaseUrl(): string {
  const base = baseTestDatabaseUrl();
  const worker = Number(process.env.VITEST_POOL_ID);
  return Number.isInteger(worker) && worker > 0 ? workerDatabaseUrl(base, worker) : base;
}
