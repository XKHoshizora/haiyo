import assert from "node:assert/strict";
import test from "node:test";
import { assertTestDatabaseName, isTestDatabaseName } from "./test-databases.mjs";

test("a test database is one whose name has `test` as one of its parts; nothing else is ever used, migrated, copied or dropped", () => {
  for (const name of ["af_test", "af_test_s1", "af_test_s1_w2", "af_test_sp1_w2_s1fresh", "test", "TEST_x", "app_test_e2e"]) assert.equal(isTestDatabaseName(name), true, name);
  for (const name of ["af_dev", "postgres", "af_prod", "contest", "af_testing", "latest", "af-test", "", "template1"]) assert.equal(isTestDatabaseName(name), false, name);
});

test("a name Postgres would cut short (over 63 bytes) is refused: two such names could become one database", () => {
  assert.equal(isTestDatabaseName(`af_test_${"x".repeat(55)}`), true);
  assert.equal(isTestDatabaseName(`af_test_${"x".repeat(56)}`), false);
  assert.throws(() => assertTestDatabaseName("af_dev"), /not a test database/);
  assert.doesNotThrow(() => assertTestDatabaseName("af_test_s1"));
});
