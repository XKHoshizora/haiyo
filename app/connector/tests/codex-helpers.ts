// Test helpers for Codex: a folder of its own for a FAKE `codex` (tests/fixtures/fake-codex.mjs, never the real binary).
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const FAKE_CODEX = join(import.meta.dirname, "fixtures", "fake-codex.mjs");

export interface CodexScenario {
  text?: string;
  /** Each launch's answer in turn (the last repeats). */
  texts?: string[];
  /** The turn completes with no agent message at all. */
  silent?: boolean;
  fail?: boolean;
  hang?: boolean;
  child?: boolean;
  slowMs?: number;
  toolCall?: { server: string; tool: string };
  itemType?: string;
  extraTool?: string;
  printShape?: "unreadable" | "noTools";
  /** The print's deferred namespaces in place of the configured servers' ([]: no such message). */
  deferred?: string[];
  promptFails?: boolean;
  modelsFails?: boolean;
  bundled?: string;
  key?: string;
  /** `codex login` signs nothing in (exit 1). */
  loginFails?: boolean;
}
export interface CodexRecord {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  pid: number;
  catalog: string | null;
  instructions: string | null;
  stdin: string | null;
  childPid: number | null;
  /** The pids of the invocations recorded before this one that were still running when it started. */
  live: number[];
  t0: number;
  t1: number | null;
}

/** Which helper or launch a record is. */
export const kindOf = (r: CodexRecord): string => (r.argv[0] === "exec" ? "exec" : r.argv.slice(0, 2).join(" "));

/** (Review HARDEN) Whether `later` started only once `earlier` had ended: its end recorded, its process gone when `later` began. */
export const startedAfterExit = (earlier: CodexRecord, later: CodexRecord): boolean => earlier.t1 !== null && later.t0 >= earlier.t1 && !later.live.includes(earlier.pid);

/** A fresh folder holding a copy of the fake and its scenario; `records()` reads what each invocation recorded, in order. */
export function fakeCodex(scenario: CodexScenario): { dir: string; command: { command: string; args: string[] }; records(): CodexRecord[]; scenario(s: CodexScenario): void } {
  const dir = mkdtempSync(join(tmpdir(), "hy-fakecx-"));
  copyFileSync(FAKE_CODEX, join(dir, "fake-codex.mjs"));
  const write = (s: CodexScenario) => writeFileSync(join(dir, "scenario.json"), JSON.stringify(s));
  write(scenario);
  return {
    dir,
    command: { command: process.execPath, args: [join(dir, "fake-codex.mjs")] },
    records: () =>
      readdirSync(dir)
        .filter((f) => /^record-\d+\.json$/.test(f))
        .sort((a, b) => Number(a.slice(7, -5)) - Number(b.slice(7, -5)))
        .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as CodexRecord),
    scenario: write,
  };
}
