// The only databases the service tests and the shard runner ever use, migrate, copy or drop: a database is a test
// database when `test` is one of the parts of its name between underscores (af_test, af_test_s1, af_test_s1_w2), and
// the name is one Postgres keeps whole (at most 63 bytes; a longer one is cut, and two cut names could be one database).
// TEST_DATABASE_URL naming anything else (af_dev, a production database) is refused before anything is done to it.
const MAX_NAME_BYTES = 63;

export function isTestDatabaseName(name) {
  return typeof name === "string" && Buffer.byteLength(name) <= MAX_NAME_BYTES && name.split("_").some((part) => part.toLowerCase() === "test");
}

export function assertTestDatabaseName(name) {
  if (!isTestDatabaseName(name))
    throw new Error(`"${name}" is not a test database: tests run only on a database whose name has "test" as one of its parts between underscores (such as af_test), at most ${MAX_NAME_BYTES} bytes long`);
}
