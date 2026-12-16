import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Binary } from "../products/product.ts";

/** A quoted path of a shim, from the shim's own folder: npm's `"%dp0%\…"`, and `"%~dp0\…"` (pnpm's). */
const FROM_HERE = /"%(?:dp0%|~dp0)\\([^"%]+)"/g;
/** A shim is a few hundred characters; anything much longer is no shim. */
const SHIM_MAX = 16_384;

/**
 * The program a product installed with npm on Windows is: npm puts `<name>.cmd` on PATH, never an `.exe`. A `.cmd` needs a shell to start,
 * and no launch of this connector goes through one (its arguments would be read as a command line) — but the shim's last line names what it
 * starts, `"%dp0%\node_modules\…" %*`: a native program, launched as it is, or a script, launched by this very node. `dir`: a folder of PATH.
 * Null: no shim there, or one that names nothing that can be launched so (then the product is not found here, as before).
 */
export function npmProgram(dir: string, name: string): Binary | null {
  let shim: string;
  try {
    const file = join(dir, `${name}.cmd`);
    if (statSync(file).size > SHIM_MAX) return null;
    shim = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  // The line that starts it is the one its own arguments are passed on (`%*`); the last path on it is the program.
  const line = shim.split(/\r?\n/).findLast((l) => l.includes("%*"));
  const named = line === undefined ? undefined : [...line.matchAll(FROM_HERE)].at(-1)?.[1];
  if (named === undefined) return null;
  const target = join(dir, ...named.split("\\"));
  try {
    if (!statSync(target).isFile()) return null;
  } catch {
    return null;
  }
  if (/\.exe$/i.test(target)) return { command: target, args: [] };
  return /\.[cm]?js$/i.test(target) ? { command: process.execPath, args: [target] } : null;
}
