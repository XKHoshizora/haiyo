import assert from "node:assert/strict";
import test from "node:test";
import { databasesToDrop, shardCommand } from "./shard-command.mjs";
import { isTestDatabaseName } from "./test-databases.mjs";

test("each shard gets the whole test pattern as one argument, even with spaces and shell punctuation", () => {
  const vitest = "a folder/vitest.mjs";
  const args = ["-t", "first (one|two) & second", "tests/a file.test.ts"];
  assert.deepEqual(shardCommand(vitest, 2, 3, args), [process.execPath, [vitest, "run", "--shard=2/3", ...args]]);
});

test("a run drops exactly the databases it made, each once — never one it did not make, never one that is not a test database", () => {
  const made = ["af_test_s1", "af_test_s1_w1", "af_test_s1_w1", "", "af_dev", "af_test_s2_w2\r"];
  assert.deepEqual(databasesToDrop(made, isTestDatabaseName), ["af_test_s1", "af_test_s1_w1", "af_test_s2_w2"]);
  assert.deepEqual(databasesToDrop([], isTestDatabaseName), []);
});
