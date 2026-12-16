import assert from "node:assert/strict";
import test from "node:test";
import { scratchDatabases, shardCommand } from "./shard-command.mjs";

test("each shard gets the whole test pattern as one argument, even with spaces and shell punctuation", () => {
  const vitest = "a folder/vitest.mjs";
  const args = ["-t", "first (one|two) & second", "tests/a file.test.ts"];
  assert.deepEqual(shardCommand(vitest, 2, 3, args), [process.execPath, [vitest, "run", "--shard=2/3", ...args]]);
});

test("the databases a run drops are its shards' own and those made from them, never another tag's or another shard's", () => {
  const all = ["af_test", "af_test_s1", "af_test_s1_w1", "af_test_s1_w2", "af_test_s1_w2_s1fresh", "af_test_s10", "af_test_s2_w1", "af_test_sx1", "af_test_sp1", "af_dev"];
  assert.deepEqual(scratchDatabases(all, ["af_test_s1"]), ["af_test_s1", "af_test_s1_w1", "af_test_s1_w2", "af_test_s1_w2_s1fresh"]);
  assert.deepEqual(scratchDatabases(all, ["af_test_s1", "af_test_s2"]), ["af_test_s1", "af_test_s1_w1", "af_test_s1_w2", "af_test_s1_w2_s1fresh", "af_test_s2_w1"]);
});
