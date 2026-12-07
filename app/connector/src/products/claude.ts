import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchArgs, launchEnv, SHIM_SERVER, SITE_TOOL, toolName, type Binary } from "../cli/claude.ts";
import { DETACH, killTree } from "../proc.ts";
import { MAX_FRAME, type Envelope, type RenderedPart } from "../protocol/frames.ts";
import { openRelay, type Relay } from "../relay.ts";
import { makeRunDirs, prepareRoot, removeRunDirs, type RunDirs } from "../runroot.ts";
import { ANSWER_MAX_CHARS, type KillWhy, type Product, type RunEnd, type RunHandle, type RunInput } from "./product.ts";

/**
 * CLAUDE CODE AS A PRODUCT (wiring 2026-12-08 §3; design §4.5; review focus 1). One accepted run = one launch of the fixed block
 * (cli/claude.ts) in a fresh directory (runroot.ts), with:
 *  - the envelope's system text in the `--system-prompt-file`, the MCP config naming only the local shim (no token: relay.ts holds it);
 *  - THE `init` ASSERTION: unless the stream's `system/init` shows exactly the site's tools, exactly the shim and no `memory_paths`, the
 *    process tree is killed and the run fails `self_check_failed`, and NOTHING the launch produced is used. A build that shows its init
 *    first has it checked before its message is written (the message then never reaches it); one that shows it only after reading its
 *    whole stdin gets the message after `INIT_WAIT_MS` and must then show a passing init before any answer or tool call (review #10).
 *    After init, a tool call outside the site's tools is killed the same way;
 *  - the message (the envelope's history and the turns to answer, `composeMessage`) on stdin, never in argv;
 *  - the answer: the `result` event's text, at most 8 000 characters — longer is cut THERE and said (`truncated`), never silently;
 *  - THE KILL of the whole tree (proc.ts) on the reply time (300 s after acceptance, sweep.ts `DEADLINES.replySeconds`: the site's own),
 *    on the site's `run.cancel` / `run.stale`, on a lost lease; then the run's directory, files and relay are gone.
 * Nothing of a run is logged; ends are fixed codes (product.ts `RunEnd`).
 */
export interface ClaudeOptions {
  binary: Binary;
  /** The short root runs are made under (runroot.ts `defaultRoot`). */
  root: string;
  /** The paired site's origin: a run's tools are only ever called there (the token goes nowhere else). */
  site: string;
  /** `--model`: always explicit (E1 residual risk 4: omitted, the owner's plan pays the largest model). */
  model: string;
  /** The environment the launch's is scrubbed from (default the connector's own). */
  env?: Readonly<Record<string, string | undefined>>;
  /** The reply time (default the site's 300 s). */
  replyMs?: number;
  /** The tree kill (default proc.ts `killTree`; tests stand in for its verdict). */
  killTree?: (c: ChildProcess) => Promise<boolean>;
  /** How long a launch's init is awaited before the message is written anyway (default `INIT_WAIT_MS`). */
  initWaitMs?: number;
  /** The shim's script (default ../mcp-shim.ts, run by this very node). */
  shim?: string;
}

/** sweep.ts `DEADLINES.replySeconds`: the site's reply time after acceptance. */
export const REPLY_MS = 300_000;
/**
 * How long the init is awaited before the message is written (review #10). Not a limit — a wait: a build that reads its prompt first
 * pays it once per reply (small beside the 300 s reply time); a build that shows its init first but slower than this gets its message
 * before its check, and its output is still never used unless the init passes. The live check measures the real order and the init's
 * delay; this number is revisited from that measurement.
 */
export const INIT_WAIT_MS = 2_000;
const SHIM_SCRIPT = join(import.meta.dirname, "..", "mcp-shim.ts");

/** Writes the MCP config naming only the shim (started by this node, with the relay's address: no secret). */
export function writeShimConfig(ctl: string, relayAddress: string, shim: string = SHIM_SCRIPT): string {
  const file = join(ctl, "mcp.json");
  writeFileSync(file, JSON.stringify({ mcpServers: { [SHIM_SERVER]: { type: "stdio", command: process.execPath, args: [shim, relayAddress] } } }), { mode: 0o600 });
  return file;
}

const partText = (p: RenderedPart): string =>
  p.type === "text" ? p.text : p.kind === "image" ? `〔图片 ${p.ref}〕` : `〔文件 ${p.ref}：${p.name}〕`;

/**
 * The message a run sends: the plan's history oldest first (the product's own earlier turns marked as its own), then the turns to answer
 * under the heading the system text names (view.ts `ASKED_ONLY`: 「要回答的消息」). Headings only — every word of a turn is the plan's.
 */
export function composeMessage(e: Envelope): string {
  const lines: string[] = [];
  const turns = e.history ?? [];
  if (turns.length > 0) lines.push("对话（从早到晚）：", "");
  for (const t of turns) {
    if (t.role === "assistant") lines.push("〔你之前的回复〕");
    lines.push(...t.parts.map(partText), "");
  }
  if (e.asked.length > 0) lines.push("「要回答的消息」", "");
  for (const a of e.asked) lines.push(...a.parts.map(partText), "");
  return lines.join("\n");
}

/** The init assertion: exactly the site's tools, exactly the shim, no memory paths. */
export function initHolds(event: Record<string, unknown>, tools: readonly string[]): boolean {
  const got = event.tools;
  const servers = event.mcp_servers;
  if (!Array.isArray(got) || !got.every((t) => typeof t === "string") || !Array.isArray(servers)) return false;
  const want = new Set(tools.map(toolName));
  if (got.length !== want.size || new Set(got).size !== got.length || !got.every((t) => want.has(t as string))) return false;
  const names = servers.map((s) => (typeof s === "string" ? s : typeof s === "object" && s !== null ? (s as { name?: unknown }).name : null));
  if (names.length !== 1 || names[0] !== SHIM_SERVER) return false;
  const memory = event.memory_paths;
  if (memory === undefined || memory === null) return true;
  if (Array.isArray(memory)) return memory.length === 0;
  return typeof memory === "object" && Object.values(memory as object).every((v) => v === null || v === undefined || v === "");
}

const cut = (text: string): { text: string; truncated: boolean } => {
  const chars = Array.from(text);
  return chars.length > ANSWER_MAX_CHARS ? { text: chars.slice(0, ANSWER_MAX_CHARS).join(""), truncated: true } : { text, truncated: false };
};

export class ClaudeProduct implements Product {
  private readonly o: ClaudeOptions;
  constructor(o: ClaudeOptions) {
    this.o = o;
  }

  start(run: RunInput): RunHandle {
    let killedFor: KillWhy | null = null;
    let child: ChildProcess | null = null;
    let wake: (() => void) | null = null;
    const tree = { gone: true };
    const kill = this.o.killTree ?? killTree;
    const done = this.execute(run, {
      killed: () => killedFor,
      spawned: (c) => (child = c),
      onKill: (fn) => (wake = fn),
      tree,
    }).then((end): RunEnd => (tree.gone ? end : { ok: false, code: "kill_failed" }));
    return {
      done,
      kill: (why) => {
        if (killedFor !== null) return;
        killedFor = why;
        if (child !== null) void kill(child);
        wake?.();
      },
    };
  }

  private async execute(
    run: RunInput,
    k: { killed(): KillWhy | null; spawned(c: ChildProcess): void; onKill(fn: () => void): void; tree: { gone: boolean } },
  ): Promise<RunEnd> {
    const kill = this.o.killTree ?? killTree;
    const { envelope, mcp } = run;
    // What the run needs, or nothing is started: an envelope with its history (no sessions: ruling W1), tools of the paired site only.
    let onSite = false;
    try {
      onSite = mcp !== null && new URL(mcp.url).origin === new URL(this.o.site).origin;
    } catch {
      onSite = false;
    }
    if (envelope === null || mcp === null || envelope.history === null || typeof envelope.system !== "string" || !onSite || !mcp.tools.every((t) => SITE_TOOL.test(t))) {
      return { ok: false, code: "offer_incomplete" };
    }
    if (prepareRoot(this.o.root) !== null) return { ok: false, code: "run_root" };
    if (k.killed() !== null) return { ok: false, code: "cancelled" };
    let dirs: RunDirs | null = null;
    let relay: Relay | null = null;
    let child: ChildProcess | null = null;
    try {
      dirs = makeRunDirs(this.o.root);
      relay = await openRelay({ dir: dirs.ctl, url: mcp.url, token: mcp.token });
      const systemPromptFile = join(dirs.ctl, "system.txt");
      writeFileSync(systemPromptFile, envelope.system, { mode: 0o600 });
      const mcpConfig = writeShimConfig(dirs.ctl, relay.address, this.o.shim);
      if (k.killed() !== null) return { ok: false, code: "cancelled" };
      const args = launchArgs({ model: this.o.model, mcpConfig, systemPromptFile, tools: mcp.tools });
      child = spawn(this.o.binary.command, [...this.o.binary.args, ...args], {
        cwd: dirs.cwd,
        env: launchEnv(this.o.env ?? process.env),
        stdio: ["pipe", "pipe", "ignore"],
        detached: DETACH,
        windowsHide: true,
      });
      k.spawned(child);
      return await this.drive(child, composeMessage(envelope), mcp.tools, k);
    } catch {
      return { ok: false, code: k.killed() !== null ? "cancelled" : "product_error" };
    } finally {
      if (child !== null) {
        // The whole tree, CHECKED (review #13): a tree not seen gone ends the run `kill_failed` (start's `done`) — and is not waited on.
        k.tree.gone = await kill(child);
        if (k.tree.gone) await exited(child);
      }
      await relay?.close();
      if (dirs !== null) {
        try {
          removeRunDirs(dirs);
        } catch {
          // A directory Windows still holds: left for the next start's root, empty of anything secret but the system text's file.
        }
      }
    }
  }

  /** Reads the product's stream: the init assertion, then the message, then the answer — or its end, whichever comes first. */
  private drive(child: ChildProcess, message: string, tools: readonly string[], k: { killed(): KillWhy | null; onKill(fn: () => void): void }): Promise<RunEnd> {
    return new Promise<RunEnd>((resolve) => {
      let ended = false;
      let initSeen = false;
      let written = false;
      let answer: RunEnd | null = null;
      const allowed = new Set(tools.map(toolName));
      const write = (): void => {
        if (written) return;
        written = true;
        child.stdin?.end(message, "utf8");
      };
      const end = (e: RunEnd): void => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        clearTimeout(initWait);
        resolve(e);
        void (this.o.killTree ?? killTree)(child);
      };
      // BOTH ORDERS (review #10): a build that shows its init before reading stdin has it checked before the message is written; a build
      // that reads its whole prompt first shows nothing until stdin is closed — after this wait the message is written, and its init must
      // still come, and pass, before anything it produces is used (an answer or a tool call before a passing init: self_check_failed).
      const initWait = setTimeout(write, this.o.initWaitMs ?? INIT_WAIT_MS);
      // The reply time; a product that never showed its init by then never passed the check.
      const timer = setTimeout(() => end({ ok: false, code: initSeen ? "timeout" : "self_check_failed" }), this.o.replyMs ?? REPLY_MS);
      k.onKill(() => end({ ok: false, code: "cancelled" }));
      if (k.killed() !== null) return end({ ok: false, code: "cancelled" });

      child.on("error", (e: NodeJS.ErrnoException) => end({ ok: false, code: e.code === "ENOENT" ? "product_missing" : "product_error" }));
      child.stdin?.on("error", () => {});
      child.on("close", () => {
        if (answer !== null) return end(answer);
        if (k.killed() !== null) return end({ ok: false, code: "cancelled" });
        end({ ok: false, code: initSeen ? "product_error" : "self_check_failed" });
      });

      let buf = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (ended) return;
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line !== "") event(line);
          if (ended) return;
        }
        // One event longer than a frame could never be sent on: not a stream this connector reads.
        if (buf.length > MAX_FRAME) end({ ok: false, code: "product_error" });
      });

      const event = (line: string): void => {
        let e: Record<string, unknown>;
        try {
          e = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (typeof e !== "object" || e === null) return;
        if (!initSeen) {
          if (e.type === "system" && e.subtype === "init") {
            if (!initHolds(e, tools)) return end({ ok: false, code: "self_check_failed" });
            initSeen = true;
            clearTimeout(initWait);
            // The message (unless already written: the build that reads stdin first), on stdin, then closed.
            write();
          } else if (e.type === "result" || e.type === "assistant") {
            end({ ok: false, code: "self_check_failed" });
          }
          return;
        }
        if (e.type === "assistant") {
          const content = (e.message as { content?: unknown } | undefined)?.content;
          const calls = Array.isArray(content) ? content.filter((c): c is { type: string; name: unknown } => typeof c === "object" && c !== null && (c as { type?: unknown }).type === "tool_use") : [];
          if (calls.some((c) => typeof c.name !== "string" || !allowed.has(c.name))) end({ ok: false, code: "self_check_failed" });
          return;
        }
        if (e.type === "result") {
          answer = e.is_error === true || e.subtype !== "success" || typeof e.result !== "string" ? { ok: false, code: "product_error" } : { ok: true, ...cut(e.result) };
          end(answer);
        }
      };
    });
  }
}

const exited = (c: ChildProcess): Promise<void> =>
  c.pid === undefined || c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise((r) => c.once("exit", () => r()));
