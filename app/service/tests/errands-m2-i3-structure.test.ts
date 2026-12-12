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

describe("flip review: the queue's clamp carries the configured lifetime", () => {
  // `takeOwed` holds counted work past a thread's lifetime (store.ts `fuseBlockedSql`); a clamp without `lifetimeHours` reads 72 there,
  // wrong once the operator changes `ERRANDS.lifetimeHours`. Every clamp these files build names it.
  test.each(["errands/extension.ts", "errands/notes.ts", "errands/opening.ts"])("%s: every queueClamp(turns, built, lifetimeHours)", (file) => {
    const calls = [...code(path.join(src, file)).matchAll(/\bqueueClamp\(([^()]*)\)/g)].map((m) => m[1]!.split(",").map((a) => a.trim()));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((args) => args.length !== 3 || !/lifetimeHours$/.test(args[2]!))).toEqual([]);
  });

  test("an owner interjection and an unread late report pass the caller's clamp even when reports do not go by obligation", () => {
    // Both queues can take another thread's older turn. A global pin to milestone 1 hides a missing override: check the
    // two calls themselves, just as for the lifetime above, with no assumption about the constants of the running build.
    const interjection = code(path.join(src, "agents/runs.ts")).split("async function interjection(")[1]!.split("\n}")[0]!;
    expect(interjection).toMatch(/\brequeueOnce\([^;]*queueClamp\(config\.errands\.turnsPerSide, built, config\.errands\.lifetimeHours\)/);
    const unread = code(path.join(src, "errands/engine.ts")).split("async function oweUnread(")[1]!.split("\n}")[0]!;
    expect(unread).toMatch(/\btakeOwed\(t, \{ agentId, conversationId: e\.conversationId \}, clamp\)/);
  });

  test("errands/deliver.ts: the clamp of a discharge's derivation and its queue names the configured lifetime", () => {
    const lifted = code(path.join(src, "errands/deliver.ts")).split("\n").filter((l) => /\bconst liftedClamp = /.test(l));
    expect(lifted).toHaveLength(1);
    expect(lifted[0]).toMatch(/\blifetimeHours: late\.lifetimeHours\b/);
  });
});
