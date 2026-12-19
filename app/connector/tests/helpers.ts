// Test helpers: a folder of its own for a FAKE `claude` (tests/fixtures/fake-claude.mjs, never the real binary), an envelope, an offer.
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { killTree } from "../src/proc.ts";
import { PROBE_SYSTEM } from "../src/products/claude.ts";
import type { RunHandle } from "../src/products/product.ts";
import type { Envelope, RunMcp } from "../src/protocol/frames.ts";

export const FAKE_CLAUDE = join(import.meta.dirname, "fixtures", "fake-claude.mjs");

/**
 * A restricted Windows account can stop its own child by handle even when taskkill /T is denied.
 * Stand in for just that command. The fake's child exits on pipe EOF and the tests check both pids.
 * POSIX still exercises the real process group kill, including descendants with no pipe to the parent.
 */
export function killFakeTree(child: ChildProcess): Promise<boolean> {
  if (process.platform !== "win32") return killTree(child);
  return killTree(child, {
    taskkill: async () => {
      if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      return 0;
    },
  });
}

/** A cold launch also runs a probe. Fail immediately if the run ended, and never leave a hanging fake on a failed wait. */
export async function waitForFake(handle: RunHandle, ready: () => boolean, what: string): Promise<void> {
  let ended: string | undefined;
  void handle.done.then((result) => { ended = result.ok ? "success" : result.code; });
  try {
    await until(() => {
      if (ended !== undefined) throw new Error(`Run ended before ${what}: ${ended}`);
      return ready();
    }, what, 30_000);
  } catch (error) {
    handle.kill("cancel");
    await handle.done;
    throw error;
  }
}

export interface FakeScenario {
  init: { tools: string[]; mcp_servers: unknown[]; memory_paths?: unknown; apiKeySource?: string } | null;
  text?: string;
  /** Each launch's text in turn (auth questions not counted; the last repeats). */
  texts?: string[];
  isError?: boolean;
  child?: boolean;
  hang?: boolean;
  toolUse?: string;
  initAfterStdin?: boolean;
  cost?: number;
  refused?: boolean;
  /** The refusal's error kind (Agent SDK `SDKAssistantMessageError`; default authentication_failed). */
  errorKind?: string;
  retry?: boolean;
  capped?: "error_max_turns" | "error_max_budget_usd";
  /** What replaces the fields above in a launch carrying --bare (the key launch). */
  bare?: Partial<Omit<FakeScenario, "bare" | "loggedIn">>;
  /** What `claude auth status --json` answers. */
  loggedIn?: boolean;
  /** A probe rewrites the fake's own file before its init (the product updating itself while it is tried). */
  changeOnProbe?: boolean;
}
export interface FakeRecord {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  pid: number;
  mcpConfig: string | null;
  systemPrompt: string | null;
  stdinBeforeInit: boolean;
  stdin: string | null;
  childPid: number | null;
  /** The script's path as the launch named it. */
  given?: string;
  /** A probe (products/claude.ts: our own neutral system text and line, before a combination's first launch is given anything). */
  probe?: boolean;
}

/**
 * A fresh folder holding a copy of the fake and its scenario; `records()` reads what each launch recorded, in launch order — its login
 * questions included, its probes (`probes()`: the launches products/claude.ts makes with our own neutral text before a combination is
 * proven) not. The fake tells a probe by its system text (`PROBE_SYSTEM`, handed to it with the scenario).
 */
export function fakeClaude(scenario: FakeScenario): {
  dir: string;
  command: { command: string; args: string[] };
  records(): FakeRecord[];
  probes(): FakeRecord[];
  scenario(s: FakeScenario): void;
} {
  const dir = mkdtempSync(join(tmpdir(), "hy-fake-"));
  copyFileSync(FAKE_CLAUDE, join(dir, "fake-claude.mjs"));
  const write = (s: FakeScenario) => writeFileSync(join(dir, "scenario.json"), JSON.stringify({ ...s, probeSystem: PROBE_SYSTEM }));
  write(scenario);
  const all = (): FakeRecord[] =>
    readdirSync(dir)
      .filter((f) => /^record-\d+\.json$/.test(f))
      .sort((a, b) => Number(a.slice(7, -5)) - Number(b.slice(7, -5)))
      .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as FakeRecord);
  return {
    dir,
    command: { command: process.execPath, args: [join(dir, "fake-claude.mjs")] },
    records: () => all().filter((r) => r.probe !== true),
    probes: () => all().filter((r) => r.probe === true),
    scenario: write,
  };
}

export function tempDir(prefix = "hy-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export const SITE = "https://haiyo.test";
export const TOKEN = "hy-run-token-THIS-MUST-NEVER-BE-WRITTEN-0123456789";
export const mcp = (over: Partial<RunMcp> = {}): RunMcp => ({ url: `${SITE}/api/mcp/run`, token: TOKEN, tools: ["read_more", "read_attachment"], ...over });

export const envelope = (over: Partial<Envelope> = {}): Envelope => ({
  header: { mark: null, place: "own" },
  system: "SYSTEM-TEXT persona and notes",
  history: [
    { role: "user", parts: [{ type: "text", text: "OWNER-1 hello" }] },
    { role: "assistant", parts: [{ type: "text", text: "AGENT-1 hi" }] },
    {
      role: "user",
      parts: [
        { type: "text", text: "OWNER-2 two files" },
        { type: "attachment", ref: "i0a1b2c3", kind: "image", mime: "image/png" },
        { type: "attachment", ref: "p9f8e7d6", kind: "pdf", mime: "application/pdf", name: "plan.pdf" },
      ],
    },
  ],
  new: null,
  asked: [{ place: 3, parts: [{ type: "text", text: "OWNER-2 two files" }] }],
  refs: [],
  ...over,
});

/** The stdin the envelope above is sent as (the format products/claude.ts `composeMessage` writes). */
export const ENVELOPE_STDIN = [
  "对话（从早到晚）：",
  "",
  "OWNER-1 hello",
  "",
  "〔你之前的回复〕",
  "AGENT-1 hi",
  "",
  "OWNER-2 two files",
  "〔图片 i0a1b2c3〕",
  "〔文件 p9f8e7d6：plan.pdf〕",
  "",
  "「要回答的消息」",
  "",
  "OWNER-2 two files",
  "",
].join("\n");

/** Whether process `pid` is still alive. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function until(pred: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
