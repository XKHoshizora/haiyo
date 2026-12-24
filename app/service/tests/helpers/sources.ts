import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
/** Every source file's code, without its comments (what a comment tells of a table reads nothing). */
export const sources = readdirSync(SRC, { recursive: true, withFileTypes: true })
  .filter((d) => d.isFile() && d.name.endsWith(".ts"))
  .map((d) => {
    const path = join(d.parentPath, d.name);
    const code = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "").replace(/^\s*--.*$/gm, "");
    return { file: relative(SRC, path).split(sep).join("/"), code };
  });
/** The files whose code says `what`, by their path in `src/`. */
export const naming = (what: RegExp): string[] => sources.filter((s) => what.test(s.code)).map((s) => s.file).sort();
export const codeOf = (file: string): string => sources.find((s) => s.file === file)!.code;
