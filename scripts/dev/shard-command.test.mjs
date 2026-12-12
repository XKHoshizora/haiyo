import assert from "node:assert/strict";
import test from "node:test";
import { shardCommand } from "./shard-command.mjs";

test("each shard gets the whole test pattern as one argument, even with spaces and shell punctuation", () => {
  const vitest = "a folder/vitest.mjs";
  const args = ["-t", "first (one|two) & second", "tests/a file.test.ts"];
  assert.deepEqual(shardCommand(vitest, 2, 3, args), [process.execPath, [vitest, "run", "--shard=2/3", ...args]]);
});
