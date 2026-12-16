// The local runner is a JavaScript file. Give it to the same Node that started the shards, with the arguments
// exactly as this process received them. A second shell would split a test pattern again (and interpret its
// punctuation), and a command shim would still need that shell on Windows.
export function shardCommand(vitest, i, n, args) {
  return [process.execPath, [vitest, "run", `--shard=${i}/${n}`, ...args]];
}

// The databases a run made and drops at its end: each shard's own (`bases`) and every database named after one of them
// with a `_` and more (the workers' copies, `<base>_w<k>`, and the fresh ones a migration test makes from those). A shard
// name is `<db>_<tag><i>` with i from 1 to 4, so no other tag's or shard's database starts with `<base>_`.
export function scratchDatabases(names, bases) {
  return names.filter((name) => bases.some((base) => name === base || name.startsWith(`${base}_`)));
}
