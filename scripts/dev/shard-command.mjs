// The local runner is a JavaScript file. Give it to the same Node that started the shards, with the arguments
// exactly as this process received them. A second shell would split a test pattern again (and interpret its
// punctuation), and a command shim would still need that shell on Windows.
export function shardCommand(vitest, i, n, args) {
  return [process.execPath, [vitest, "run", `--shard=${i}/${n}`, ...args]];
}

// The databases a run drops at its end: exactly those it made — the shards' databases the runner made itself, and the ones
// its shards' global setups wrote down as made (HAIYO_TEST_MADE: the workers' copies) — each once, and only a test
// database's name (test-databases.mjs). Nothing is chosen by a prefix: a database the run did not make is never touched.
export function databasesToDrop(made, isTestDatabaseName) {
  return [...new Set(made.map((n) => n.trim()).filter((n) => n !== "" && isTestDatabaseName(n)))];
}
