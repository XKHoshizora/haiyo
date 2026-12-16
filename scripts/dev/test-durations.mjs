// Development tool: refresh app/service/tests/durations.json, the measured time of each service test file that the shards
// are split by (app/service/tests/helpers/sequencer.ts). Give it what a whole run wrote: vitest JSON reports
// (`--reporter=json --outputFile.json=x.json`), or text logs of vitest's default reporter — for the cloud's,
// `gh run view <run id> --job <job id> --log > shard-<i>.log` for each service shard.
//   node scripts/dev/test-durations.mjs <report or log>...
// Each file's time is rounded to 100 ms (so a refresh changes only what changed); a file found in no report keeps its old
// time, and one the folder no longer has is dropped.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const service = fileURLToPath(new URL("../../app/service/", import.meta.url));
const out = path.join(service, "tests", "durations.json");
const reports = process.argv.slice(2);
if (reports.length === 0) { console.error("usage: test-durations.mjs <vitest JSON report or log>..."); process.exit(2); }
const measured = new Map();
for (const file of reports) {
  const text = readFileSync(file, "utf8");
  if (file.endsWith(".json")) {
    for (const f of JSON.parse(text).testResults ?? []) {
      const rel = path.relative(service, f.name).split(path.sep).join("/");
      measured.set(rel, f.endTime - f.startTime);
    }
  } else {
    // "✓ tests/x.test.ts (12 tests) 3456ms", colours and the cloud's time stamps around it.
    for (const line of text.replace(/(\x1b|\^\[)\[[0-9;]*m/g, "").split(/\r?\n/)) {
      const m = /[✓×❯↓]\s+(tests\/\S+\.test\.ts)\s+\(\d+ tests?[^)]*\)\s*(\d+)ms/.exec(line);
      if (m) measured.set(m[1], Number(m[2]));
    }
  }
}
const old = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : {};
const next = {};
for (const rel of [...new Set([...Object.keys(old), ...measured.keys()])].sort()) {
  if (!existsSync(path.join(service, rel))) continue;
  const ms = measured.get(rel) ?? old[rel];
  next[rel] = Math.max(100, Math.round(ms / 100) * 100);
}
writeFileSync(out, "{\n" + Object.entries(next).map(([k, v]) => `  ${JSON.stringify(k)}: ${v}`).join(",\n") + "\n}\n");
console.log(`${Object.keys(next).length} files (${measured.size} measured now) -> ${path.relative(process.cwd(), out)}`);
