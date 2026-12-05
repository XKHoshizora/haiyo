// The web's job installs app/web alone (its lockfile has no zod): no web source or test may import the service's code or zod, or it
// cannot load there. Album fixtures are T0's stored → wire pairs, checked in (tests/album-pairs.generated.json, tests/albums.js).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The files the repository holds (so a stray local file does not count), every .js/.jsx/.mjs/.ts under src/ and tests/.
const files = execFileSync("git", ["ls-files", "--", "src", "tests"], { cwd: web, encoding: "utf8" })
  .split("\n")
  .filter((f) => /\.(m?js|jsx|ts)$/.test(f));
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*(?:\/\*.*?\*\/\s*)?|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;

describe("the web imports nothing of the service", () => {
  it("finds the files", () => {
    expect(files).toContain("tests/albums.js");
    expect(files.length).toBeGreaterThan(50);
  });

  it("no import of app/service or zod", () => {
    const bad = [];
    for (const f of files) {
      for (const [, spec] of readFileSync(path.join(web, f), "utf8").matchAll(SPEC)) {
        const target = spec.startsWith(".") ? path.resolve(web, path.dirname(f), spec) : spec;
        if (spec === "zod" || spec.startsWith("zod/") || target.startsWith(path.resolve(web, "..", "service"))) bad.push(`${f}: ${spec}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("no zod among the web's dependencies", () => {
    const pkg = JSON.parse(readFileSync(path.join(web, "package.json"), "utf8"));
    expect({ ...pkg.dependencies, ...pkg.devDependencies }).not.toHaveProperty("zod");
  });
});
