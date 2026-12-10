import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SITE_TOOL, SHIM_SERVER, type Binary, type Launch } from "../cli/claude.ts";
import {
  codexEnv,
  execArgs,
  HOME_INSTRUCTIONS,
  LOGIN_STATUS_ARGS,
  MODELS_ARGS,
  printHolds,
  productCatalog,
  promptInputArgs,
  type CodexBlock,
} from "../cli/codex.ts";
import { DETACH, killTree } from "../proc.ts";
import { MAX_FRAME, type LaunchBilling } from "../protocol/frames.ts";
import { openRelay, type Relay } from "../relay.ts";
import { makeRunDirs, prepareRoot, removeRunDirs, type RunDirs } from "../runroot.ts";
import { composeMessage, PROBE_MS, REPLY_MS } from "./claude.ts";
import { ANSWER_MAX_CHARS, type FailCode, type Product, type RunEnd, type RunHandle, type RunInput } from "./product.ts";

/**
 * CODEX AS A PRODUCT (design 2026-12-01 §4.5's Codex row, §4.4, §9; E2: .superpowers/sdd/2026-11-22-polish/ext-exp-E2-codex.md). One
 * accepted run = these processes, one after another, all in a fresh empty directory of the run's own (runroot.ts), each built by
 * cli/codex.ts and nowhere else:
 *  1. THE LOGIN READ-BACK (the subscription launch only; E2 Q7): `codex login status` under `forced_login_method="chatgpt"` in the
 *     product's own home — exit 0 or the launch is not made (exit 1: no login there; anything else: the self-check failed). The key
 *     launch has nothing to read back: its home is empty, made for the run (no login can be in it), its key the only credential.
 *  2. THE CATALOG: `codex debug models --bundled`, turned into the product catalog (cli/codex.ts `productCatalog`) — the one thing that
 *     takes code mode, sub-agents and apply_patch away (E2 Q2).
 *  3. THE TOOL SELF-CHECK, every run (E2 residual risk 1: the decisive protection rests on catalog fields no schema promises): `codex
 *     debug prompt-input` with the launch's own configuration prints what a launch would be given, without a model call; unless the tools
 *     are exactly Codex's own measured five and the site's (`toolsHold`) and the deferred tool namespaces the shim's alone
 *     (`namespacesHold`; none when the run has no site tools), the run fails `self_check_failed` and NOTHING is launched. The print reads
 *     the home's config.toml, which the launch ignores (cli/codex.ts `EXEC_ONLY`): what that config adds fails the check.
 *  4. THE LAUNCH: `codex exec --json --ephemeral … -`, the message (composeMessage: the envelope's history and the turns to answer) on its
 *     stdin, never in argv; the envelope's system text in the instructions file. Its JSON events are read as E2 recorded them (Q1):
 *     `item.*` of `agent_message`, `reasoning`, `error` and `mcp_tool_call`; `turn.completed` ends it with the last agent message as the
 *     answer (at most 8 000 characters, longer cut THERE and said); `turn.failed` is a failure. An MCP call to anything but the site's
 *     tools on the shim, or an item of any other kind (a command, a file change, a web search: a tool the self-check did not expect), kills
 *     the launch `self_check_failed`, its answer never used.
 * Before 1, the home is looked at: its own `AGENTS.md` / `AGENTS.override.md` is the one instruction file no flag turns off (E2 Q3c), so a
 * home holding one is refused (`self_check_failed`, nothing started).
 *
 * THE KILL: every process's whole tree (proc.ts), killed and CHECKED when it is done with (on Windows, one that ended by itself has none
 * left to find: `step`) — on its end, on the site's `run.cancel` /
 * `run.stale`, a lost lease, and the reply time (the site's 300 s, counted from acceptance: it covers the queue, the free steps and the
 * launch); a tree not seen gone ends the run `kill_failed`. Then the run's folder (its instructions, catalog, log folder, a key launch's
 * home) and its relay are gone. Nothing of a run is logged; ends are fixed codes (product.ts `RunEnd`). Codex reports tokens, never a
 * price: no `costUsd` is said but 0 for a launch that never had the message.
 *
 * ONE SLOT (design §4.4, §9): one run of this product at a time per window, the next waiting in order (`CODEX_SLOTS` is what the window
 * declares; this holds whatever the site offers). E2 Q6 ran three at once without a fault; the design's one slot stands until the controller
 * raises it.
 *
 * WHO PAYS (key billing D2, D3 — Codex's half): `subscription` — the product's own home, its ChatGPT login read back first, forced
 * `chatgpt`, no key anywhere; `key` — an empty home of the run's own, forced `api`, the owner's key in `CODEX_API_KEY` alone; `owner` —
 * the login when the read-back finds one, else the key, decided BEFORE anything is sent (never the reverse). UNPROVEN (E2 had no key):
 * whether that variable is the one `exec` uses, and how a refused key shows — so a key launch's failure is `product_error`, never
 * `key_refused`; and no cap was measured, so a key launch's `budgetUsd` is not enforced by the product (the site counts it).
 * UNREACHABLE SINCE 2026-12-11 (the controller's ruling): the record has no key vendor (products/index.ts `CODEX`), so this product is
 * always built with no key — a `key` run is never accepted, an `owner` run never falls to the key. The key launch is kept intact,
 * unmeasured; it is opened with the real-machine check's K1/K2 (and the site's key form).
 *
 * BUILT WITH the registry's `BuildOptions` (products/index.ts `CODEX.build` — binary, root, site, model, a key: none, above) and, for
 * tests, the rest. Every process it starts gets `codexEnv` (an allowlist: the OS basics, `CODEX_HOME`, a key launch's key — never the
 * window's environment); the tree kill's `taskkill` runs in proc.ts `helperEnv`.
 */
export interface CodexOptions {
  binary: Binary;
  /** The short root runs are made under (runroot.ts `defaultRoot`); the product's own home is in it (`codexHome`). */
  root: string;
  /** The paired site's origin: a run's tools are only ever called there. */
  site: string;
  /** `-c model=`; null or absent: none — the product's own default (the record's safe one: products/index.ts `CODEX`). */
  model?: string | null;
  /** `-c model_reasoning_effort=` (E2 ran "low"); null or absent: none — the model's own default. */
  effort?: string | null;
  /** The environment the processes' is scrubbed from (default the connector's own). */
  env?: Readonly<Record<string, string | undefined>>;
  /** The reply time (default the site's 300 s). */
  replyMs?: number;
  /** The tree kill (default proc.ts `killTree`; tests stand in for its verdict). */
  killTree?: (c: ChildProcess) => Promise<boolean>;
  /** The shim's script (default ../mcp-shim.ts, run by this very node). */
  shim?: string;
  /** The owner's OpenAI API key this window holds: only the key launch's environment ever gets it. Absent: none. */
  apiKey?: string | null;
}

/** Design §4.4 / §9: Codex runs one at a time (what a Codex window declares as its `slots`). */
export const CODEX_SLOTS = 1;

/**
 * The product's own Codex home under the run root (`<root>/codex`): its owner logs in there ONCE (`codex login` with `CODEX_HOME` set to
 * it), so the launch keeps a login without the owner's home — whose user-level AGENTS.md no flag turns off and whose sessions a fresh
 * state index would copy (E2 Q3, residual risk 2). Kept between runs (a login, Codex's state index); never a run's leftover (runroot.ts
 * removes only run folders).
 */
export const codexHome = (root: string): string => join(root, "codex");

const SHIM_SCRIPT = join(import.meta.dirname, "..", "mcp-shim.ts");

/**
 * How much of a helper's print is read (the bundled catalog, the self-check's print). A memory bound, not a product rule: the self-check's
 * print carries the run's system text (it came in one frame, ≤ `MAX_FRAME`) beside Codex's own texts and tool definitions; eight frames is
 * that many times over. A longer print is not one this connector reads: the self-check fails.
 */
const PRINT_MAX = 8 * MAX_FRAME;

const cut = (text: string): { text: string; truncated: boolean } => {
  const chars = Array.from(text);
  return chars.length > ANSWER_MAX_CHARS ? { text: chars.slice(0, ANSWER_MAX_CHARS).join(""), truncated: true } : { text, truncated: false };
};
const exited = (c: ChildProcess): Promise<void> =>
  c.pid === undefined || c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise((r) => c.once("exit", () => r()));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A run's state while it lives: why it was stopped, the process it is in, whether every tree was seen gone, whether exec has the message. */
interface Ctl {
  stopped: "killed" | "expired" | null;
  current: ChildProcess | null;
  /** Ends whatever the run is waiting on (a process, the slot) at once. */
  wake: (() => void) | null;
  gone: boolean;
  sent: boolean;
}
/** How a process of the run ended: the run stopped it, it could not start, or its status, its print and the run's end it read (`verdict`). */
type Step = { stopped: true } | { error: "missing" | "other" } | { code: number | null; out: string; verdict: RunEnd | null };
/** A helper's status and print — or, when the run was stopped or the helper could not start, the run's end. */
const ranOrEnd = (s: Step, ctl: Ctl): { code: number | null; out: string } | RunEnd =>
  "stopped" in s ? stoppedEnd(ctl) : "error" in s ? unsent(s.error === "missing" ? "product_missing" : "product_error") : s;

export class CodexProduct implements Product {
  private readonly o: CodexOptions;
  private busy = false;
  private readonly queue: Array<() => void> = [];
  constructor(o: CodexOptions) {
    this.o = o;
  }

  /** A `key` run needs the window's key: without one it is never accepted (protocol/client.ts), so never launched. */
  canLaunch(billing: LaunchBilling): boolean {
    return billing !== "key" || (this.o.apiKey ?? null) !== null;
  }

  /**
   * (Lane report §5.4: "on a read-back with no login tell the owner") The line that logs the product's own home (`codexHome`) in — the one
   * its launches read, never the owner's everyday `~/.codex` (E2 Q3) — when the very read-back a subscription launch makes first
   * (`LOGIN_STATUS_ARGS`: exit 1, no login there; no model call) finds none; else null (a login there, or no answer to act on). Asked once,
   * at the window's start, in an empty folder of the run root's own, removed after; in the launches' own environment (`codexEnv`, no key).
   */
  async loginCommand(): Promise<string | null> {
    const home = codexHome(this.o.root);
    let dirs: RunDirs | null = null;
    try {
      if (prepareRoot(this.o.root) === null) {
        mkdirSync(home, { recursive: true, mode: 0o700 });
        dirs = makeRunDirs(this.o.root);
      }
    } catch {
      dirs = null;
    }
    if (dirs === null) return null;
    const ctl: Ctl = { stopped: null, current: null, wake: null, gone: true, sent: false };
    const timer = setTimeout(() => {
      ctl.stopped = "expired";
      if (ctl.current !== null) void (this.o.killTree ?? killTree)(ctl.current);
      ctl.wake?.();
    }, PROBE_MS);
    try {
      const s = await this.step([...LOGIN_STATUS_ARGS], { env: codexEnv(this.o.env ?? process.env, home), cwd: dirs.cwd }, ctl);
      return "code" in s && s.code === 1 ? loginLine(this.o.binary, home) : null;
    } finally {
      clearTimeout(timer);
      try {
        removeRunDirs(dirs);
      } catch {
        // left for a later start (runroot.ts `removeLeftovers`): an empty folder
      }
    }
  }

  start(run: RunInput): RunHandle {
    const ctl: Ctl = { stopped: null, current: null, wake: null, gone: true, sent: false };
    const kill = this.o.killTree ?? killTree;
    const stop = (why: "killed" | "expired"): void => {
      if (ctl.stopped !== null) return;
      ctl.stopped = why;
      if (ctl.current !== null) void kill(ctl.current);
      ctl.wake?.();
    };
    const timer = setTimeout(() => stop("expired"), this.o.replyMs ?? REPLY_MS);
    const done = this.execute(run, ctl).then((end): RunEnd => {
      clearTimeout(timer);
      return ctl.gone ? end : { ok: false, code: "kill_failed" };
    });
    return { done, kill: () => stop("killed") };
  }

  private async execute(run: RunInput, ctl: Ctl): Promise<RunEnd> {
    const { envelope, mcp } = run;
    // What the run needs, or nothing is started: an envelope with its history (no sessions), tools of the paired site only.
    let onSite = false;
    try {
      onSite = mcp !== null && new URL(mcp.url).origin === new URL(this.o.site).origin;
    } catch {
      onSite = false;
    }
    if (envelope === null || mcp === null || envelope.history === null || typeof envelope.system !== "string" || !onSite || !mcp.tools.every((t) => SITE_TOOL.test(t))) {
      return unsent("offer_incomplete");
    }
    const billing = run.billing ?? "subscription";
    const apiKey = this.o.apiKey ?? null;
    if (billing === "key" && apiKey === null) return unsent("key_missing");
    if (prepareRoot(this.o.root) !== null) return unsent("run_root");
    if (!(await this.takeSlot(ctl))) return stoppedEnd(ctl);
    let dirs: RunDirs | null = null;
    let relay: Relay | null = null;
    try {
      if (ctl.stopped !== null) return stoppedEnd(ctl);
      dirs = makeRunDirs(this.o.root);
      relay = await openRelay({ dir: dirs.ctl, url: mcp.url, token: mcp.token });
      const instructions = join(dirs.ctl, "instructions.md");
      writeFileSync(instructions, envelope.system, { mode: 0o600 });
      const r = { dirs, instructions, relay: relay.address, tools: mcp.tools, message: composeMessage(envelope) };
      let launch: Launch = billing === "key" ? "key" : "subscription";
      for (;;) {
        const end = await this.launchOnce(launch, r, apiKey, ctl);
        if (end !== "no_login") return end;
        // (Key billing D3) No login in the product's home — found before anything was sent: an owner's run goes to the key, once.
        if (billing !== "owner" || apiKey === null) return unsent("product_error");
        launch = "key";
      }
    } catch {
      return ctl.stopped !== null ? stoppedEnd(ctl) : ctl.sent ? { ok: false, code: "product_error" } : unsent("product_error");
    } finally {
      await relay?.close();
      if (dirs !== null) {
        try {
          removeRunDirs(dirs);
        } catch {
          // A directory Windows still holds: left for a later start to remove (runroot.ts `removeLeftovers`) — it may hold the run's
          // instructions, catalog and Codex's log of it, and after a key launch that launch's own home.
        }
      }
      this.releaseSlot();
    }
  }

  /** One launch of `launch`'s kind: the home looked at, the read-back, the catalog, the self-check, then exec. */
  private async launchOnce(
    launch: Launch,
    r: { dirs: RunDirs; instructions: string; relay: string; tools: readonly string[]; message: string },
    apiKey: string | null,
    ctl: Ctl,
  ): Promise<RunEnd | "no_login"> {
    const home = launch === "key" ? join(r.dirs.ctl, "home") : codexHome(this.o.root);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    if (HOME_INSTRUCTIONS.some((f) => existsSync(join(home, f)))) return unsent("self_check_failed");
    const env = codexEnv(this.o.env ?? process.env, home, launch === "key" ? apiKey : null);
    const at = { env, cwd: r.dirs.cwd };

    if (launch === "subscription") {
      const status = ranOrEnd(await this.step([...LOGIN_STATUS_ARGS], at, ctl), ctl);
      if ("ok" in status) return status;
      if (status.code === 1) return "no_login";
      if (status.code !== 0) return unsent("self_check_failed");
    }

    const models = ranOrEnd(await this.step([...MODELS_ARGS], at, ctl), ctl);
    if ("ok" in models) return models;
    const catalogText = models.code === 0 ? productCatalog(models.out) : null;
    if (catalogText === null) return unsent("self_check_failed");
    const catalog = join(r.dirs.ctl, "catalog.json");
    writeFileSync(catalog, catalogText, { mode: 0o600 });
    const logDir = join(r.dirs.ctl, "log");
    const sqliteHome = join(home, "sqlite");
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    mkdirSync(sqliteHome, { recursive: true, mode: 0o700 });
    const block: CodexBlock = {
      launch,
      model: this.o.model ?? null,
      effort: this.o.effort ?? null,
      catalog,
      instructions: r.instructions,
      shim: { command: process.execPath, args: [this.o.shim ?? SHIM_SCRIPT, r.relay] },
      tools: r.tools,
      sqliteHome,
      logDir,
    };

    const probe = ranOrEnd(await this.step(promptInputArgs(block), at, ctl), ctl);
    if ("ok" in probe) return probe;
    if (probe.code !== 0 || !printHolds(probe.out, r.tools)) return unsent("self_check_failed");

    return this.exec(block, launch, r, at, ctl);
  }

  /** The launch itself: the message on stdin, its events read until the turn ends — or the launch is stopped. */
  private async exec(block: CodexBlock, launch: Launch, r: { tools: readonly string[]; message: string }, at: { env: Record<string, string>; cwd: string }, ctl: Ctl): Promise<RunEnd> {
    const tools = new Set(r.tools);
    let last: string | null = null;
    const allowed = (item: Record<string, unknown>): boolean => {
      if (item.type === "agent_message" || item.type === "reasoning" || item.type === "error") return true;
      if (item.type === "mcp_tool_call") return item.server === SHIM_SERVER && typeof item.tool === "string" && tools.has(item.tool);
      return false;
    };
    const onLine = (line: string): RunEnd | null => {
      let e: unknown;
      try {
        e = JSON.parse(line);
      } catch {
        return null;
      }
      if (!isObject(e)) return null;
      if (e.type === "item.started" || e.type === "item.updated" || e.type === "item.completed") {
        if (!isObject(e.item)) return null;
        if (!allowed(e.item)) return { ok: false, code: "self_check_failed" };
        if (e.type === "item.completed" && e.item.type === "agent_message" && typeof e.item.text === "string") last = e.item.text;
        return null;
      }
      if (e.type === "turn.completed") return last === null ? { ok: false, code: "product_error" } : { ok: true, ...cut(last), seen: launch };
      if (e.type === "turn.failed") return { ok: false, code: "product_error" };
      return null;
    };
    const s = await this.step(execArgs(block), { ...at, stdin: r.message, onLine }, ctl);
    if ("stopped" in s) return stoppedEnd(ctl);
    if ("error" in s) return ctl.sent ? { ok: false, code: "product_error" } : unsent(s.error === "missing" ? "product_missing" : "product_error");
    if (s.verdict !== null) return s.verdict;
    // Its stream ended without the turn's end: no answer is made up.
    return ctl.sent ? { ok: false, code: "product_error" } : unsent("product_error");
  }

  /**
   * One process of the run: spawned in its own tree, its stdout read (whole, up to `PRINT_MAX`, or line by line through `onLine` until it
   * says the run's end), stopped at once by the run's kill or reply time — and afterwards its whole tree killed and CHECKED, and reaped.
   */
  private async step(args: string[], o: { env: Record<string, string>; cwd: string; stdin?: string; onLine?: (line: string) => RunEnd | null }, ctl: Ctl): Promise<Step> {
    if (ctl.stopped !== null) return { stopped: true };
    let child: ChildProcess;
    try {
      child = spawn(this.o.binary.command, [...this.o.binary.args, ...args], {
        cwd: o.cwd,
        env: o.env,
        stdio: [o.stdin === undefined ? "ignore" : "pipe", "pipe", "ignore"],
        detached: DETACH,
        windowsHide: true,
      });
    } catch {
      return { error: "other" };
    }
    ctl.current = child;
    let alone = false;
    const s = await new Promise<Step>((resolve) => {
      let settled = false;
      let out = "";
      let buf = "";
      const finish = (v: Step): void => {
        if (settled) return;
        settled = true;
        ctl.wake = null;
        resolve(v);
      };
      ctl.wake = () => finish({ stopped: true });
      child.on("error", (e: NodeJS.ErrnoException) => finish({ error: e.code === "ENOENT" ? "missing" : "other" }));
      child.on("close", (code) => {
        if (!settled) alone = true;
        finish({ code, out, verdict: null });
      });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (settled) return;
        if (o.onLine === undefined) {
          out += chunk;
          // A print past the bound is not one this connector reads (its status no longer counts).
          if (out.length > PRINT_MAX) finish({ code: null, out: "", verdict: null });
          return;
        }
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          const verdict = line === "" ? null : o.onLine(line);
          if (verdict !== null) return finish({ code: null, out: "", verdict });
        }
        // One event longer than a frame could never be sent on: not a stream this connector reads.
        if (buf.length > MAX_FRAME) finish({ code: null, out: "", verdict: { ok: false, code: "product_error" } });
      });
      if (o.stdin !== undefined) {
        child.stdin?.on("error", () => {});
        // The launch has the message once it is running (no pid: it never started, so never had it).
        if (child.pid !== undefined) ctl.sent = true;
        child.stdin?.end(o.stdin, "utf8");
      }
      if (ctl.stopped !== null) finish({ stopped: true });
    });
    ctl.current = null;
    // A process that ended by itself on Windows has no tree left to find (proc.ts `killTree`: `taskkill /T` finds none under a root that
    // exited; its MCP shim ends with its stdin) — the sweep would only cost a `taskkill` per helper. Everywhere else, and on Windows for any
    // process the run stopped, the whole tree, CHECKED (review #13): a tree not seen gone ends the run `kill_failed` — and is not waited on.
    if (alone && process.platform === "win32") return s;
    const gone = await (this.o.killTree ?? killTree)(child);
    if (!gone) ctl.gone = false;
    else await exited(child);
    return s;
  }

  /** The one slot: at once when free, else in order once the runs before have ended; false — stopped while waiting. */
  private takeSlot(ctl: Ctl): Promise<boolean> {
    if (ctl.stopped !== null) return Promise.resolve(false);
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const go = (): void => {
        ctl.wake = null;
        resolve(true);
      };
      this.queue.push(go);
      ctl.wake = () => {
        const i = this.queue.indexOf(go);
        if (i >= 0) this.queue.splice(i, 1);
        ctl.wake = null;
        resolve(false);
      };
    });
  }

  private releaseSlot(): void {
    const next = this.queue.shift();
    if (next !== undefined) next();
    else this.busy = false;
  }
}

/**
 * The owner's one line that logs `home` in with `binary` (the controller's C1, as the connector says it): in PowerShell on Windows (the
 * window's own shell — main.ts `cannotHide`), `CODEX_HOME` set for that line alone; elsewhere a POSIX shell's assignment for the one
 * command. Every path single-quoted, literally (no `$` or backtick of a path is read by the shell). `codex login` opens the browser.
 */
export function loginLine(binary: Binary, home: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const q = (s: string): string => `'${s.replaceAll("'", "''")}'`;
    return `$env:CODEX_HOME = ${q(home)}; & ${[binary.command, ...binary.args].map(q).join(" ")} login; Remove-Item Env:CODEX_HOME`;
  }
  const q = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;
  return `CODEX_HOME=${q(home)} ${[binary.command, ...binary.args].map(q).join(" ")} login`;
}

/** A run that ended before the launch had the message: the model never had it — nothing spent, said as 0 (the site counts no budget). */
const unsent = (code: FailCode): RunEnd => ({ ok: false, code, costUsd: 0 });
/** Stopped (its kill, or the reply time): `cancelled` / `timeout`, said as costing nothing only when the launch never had the message. */
const stoppedEnd = (ctl: Ctl): RunEnd => {
  const code: FailCode = ctl.stopped === "expired" ? "timeout" : "cancelled";
  return ctl.sent ? { ok: false, code } : unsent(code);
};
