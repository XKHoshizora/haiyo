// node scripts/dev/check-migration-order.mjs [ref]     (default: origin/master)
// Every migration this checkout has and `ref` has not must come after the last one of `ref`. The runner (node-pg-migrate) refuses a
// file that sorts before one a database has applied already, so a branch merged later with a smaller number stops the next deploy at its
// start. Two branches choose their numbers apart; whoever is merged second renames its file. Reads git's list of names, nothing else.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DIR = "app/service/migrations";
const root = fileURLToPath(new URL("../../", import.meta.url));

/** The names of `mine` that a database holding all of `theirs` would refuse. */
export function late(mine, theirs) {
  const known = new Set(theirs);
  const last = [...theirs].sort().at(-1) ?? "";
  return mine.filter((name) => !known.has(name) && name < last).sort();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const ref = process.argv[2] ?? "origin/master";
  const sql = (names) => names.filter((n) => n.endsWith(".sql"));
  const theirs = sql(execFileSync("git", ["ls-tree", "--name-only", ref, `${DIR}/`], { cwd: root, encoding: "utf8" }).split("\n").map((p) => p.slice(DIR.length + 1)));
  const wrong = late(sql(readdirSync(`${root}/${DIR}`)), theirs);
  if (theirs.length === 0) {
    console.error(`no migrations at ${ref}`);
    process.exit(1);
  }
  if (wrong.length > 0) {
    console.error(`number these after ${[...theirs].sort().at(-1)}, the last one of ${ref}:\n${wrong.map((n) => `  ${n}`).join("\n")}`);
    process.exit(1);
  }
  console.log(`the new migrations come after the ${theirs.length} of ${ref}`);
}
