// The local runner is a JavaScript file. Give it to the same Node that started the shards, with the arguments
// exactly as this process received them. A second shell would split a test pattern again (and interpret its
// punctuation), and a command shim would still need that shell on Windows.
export function shardCommand(vitest, i, n, args) {
  return [process.execPath, [vitest, "run", `--shard=${i}/${n}`, ...args]];
}
