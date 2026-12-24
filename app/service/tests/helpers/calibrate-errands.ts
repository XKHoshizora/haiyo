import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { format } from "node:util";
import { vi } from "vitest";

/** scripts/calibrate-errands.mjs, as a program (its `--measure` and its experiments wait for a model: a process of their own). */
export const CALIBRATE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "calibrate-errands.mjs");
const { main } = (await import(pathToFileURL(CALIBRATE).href)) as { main(argv: string[]): Promise<void> | undefined };

/**
 * What the script says of the checkout at `root`, and its exit code. Whatever is done when `main` returns runs here, in the test's own
 * process: a test of ten checks reads and compiles the script once, and does not depend on how fast a busy machine starts ten processes.
 */
export function calibrate(root: string, ...args: string[]): { status: number | null; out: string } {
  if (args.some((a) => a === "--measure" || a.startsWith("--experiment"))) {
    const r = spawnSync(process.execPath, [CALIBRATE, "--root", root, ...args], { encoding: "utf8" });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }
  const out: string[] = [];
  const err: string[] = [];
  const spies = [
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(`${format(...a)}\n`)),
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(`${format(...a)}\n`)),
    vi.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true)),
  ];
  const before = process.exitCode;
  process.exitCode = 0;
  try {
    main(["--root", root, ...args]);
  } catch (e) {
    err.push(`${(e as Error).message}\n`);
    process.exitCode = 1;
  } finally {
    for (const s of spies) s.mockRestore();
  }
  const status = Number(process.exitCode);
  process.exitCode = before;
  return { status, out: [...out, ...err].join("") };
}
