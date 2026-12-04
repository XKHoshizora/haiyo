// I3 step 7 (design §4 step 5, v3 order 7): the closing of a thread is the two base actions' alone. Read from the sources, so a new
// hand-written closing fails here before it can disagree with the others.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
const rel = (p: string) => path.relative(src, p).replaceAll("\\", "/");
/** The code of a file without its comments (a comment may name what the code must not do). */
const code = (p: string) => readFileSync(p, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("I3 step 7: one closing", () => {
  const all = files(src);

  test("only store.ts (the base actions `endErrand`, `settleErrand`) calls deliver.ts `closeOpenedErrand`", () => {
    const callers = all.filter((p) => /\bcloseOpenedErrand\s*\(/.test(code(p))).map(rel).sort();
    expect(callers).toEqual(["errands/deliver.ts", "errands/store.ts"]);
    // In store.ts: exactly the two base actions.
    expect(code(path.join(src, "errands/store.ts")).match(/\bcloseOpenedErrand\s*\(/g)).toHaveLength(2);
  });

  test("no statement outside store.ts sets an errand `done` or `ended`", () => {
    const setsState = /update\s+errands\b[\s\S]{0,200}?\bset\b[\s\S]{0,400}?\bstate\s*=\s*'(done|ended)'/i;
    expect(all.filter((p) => setsState.test(code(p))).map(rel)).toEqual(["errands/store.ts"]);
  });

});
