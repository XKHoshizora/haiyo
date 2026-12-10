import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUTH_STATUS_ARGS, launchArgs, launchEnv, readLoggedIn, SHIM_SERVER, SITE_TOOL, toolName, type Binary, type Launch } from "../cli/claude.ts";
import { DETACH, killTree } from "../proc.ts";
import { MAX_FRAME, type Envelope, type LaunchBilling, type RenderedPart } from "../protocol/frames.ts";
import { openRelay, type Relay } from "../relay.ts";
import { makeRunDirs, prepareRoot, removeRunDirs, type RunDirs } from "../runroot.ts";
import { ANSWER_MAX_CHARS, onceMoreIfEmpty, REPLY_MS, withReminder, type FailCode, type KillWhy, type Product, type RunEnd, type RunHandle, type RunInput } from "./product.ts";

/**
 * CLAUDE CODE AS A PRODUCT (wiring 2026-12-08 §3; design §4.5; review focus 1). One accepted run = one launch of the fixed block
 * (cli/claude.ts) in a fresh directory (runroot.ts), with:
 *  - the envelope's system text in the `--system-prompt-file`, the MCP config naming only the local shim (no token: relay.ts holds it);
 *  - THE `init` ASSERTION: unless the stream's `system/init` shows exactly the site's tools, exactly the shim and no `memory_paths`, the
 *    process tree is killed and the run fails `self_check_failed`, and NOTHING the launch produced is used. The message is written AT ONCE
 *    (EXT-INITWAIT: Claude Code reads its whole stdin before it shows its init, so waiting for the init first was paid on every reply for
 *    nothing); whatever the order, a passing init must come before any answer or tool call is used (review #10). After init, a tool call
 *    outside the site's tools is killed the same way;
 *  - the message (the envelope's history and the turns to answer, `composeMessage`) on stdin, never in argv — with EVERY `@` followed by a
 *    non-space character written ＠ (S4-1: measured 2026-12-09 on Claude Code 2.1.339, an absolute `@path` and a bare relative `@name` in
 *    a `-p` prompt are both read into the prompt with no tool call; ＠ is not);
 *  - the answer: the `result` event's text, at most 8 000 characters — longer is cut THERE and said (`truncated`), never silently; an answer
 *    of no text, or white space alone, is no answer: the same launch ONCE more, its message reminded (product.ts `onceMoreIfEmpty`);
 *  - THE KILL of the whole tree (proc.ts) on the reply time (300 s after acceptance, sweep.ts `DEADLINES.replySeconds`: the site's own —
 *    ONE for the run, whatever launches it makes), on the site's `run.cancel` / `run.stale`, on a lost lease; then the run's directory,
 *    files and relay are gone.
 * Nothing of a run is logged; ends are fixed codes (product.ts `RunEnd`).
 *
 * WHO PAYS (docs/design/2026-12-08-external-key-billing.md D2, D3, D6, D7): the offer says (`RunInput.billing`). `subscription`: the block
 * above on the product's login, the key never passed. `key`: the KEY LAUNCH — the same block plus `--bare` (no login readable),
 * `--max-turns`, the offer's budget, the owner's key and a config directory of the run's own (cli/claude.ts); never launched without a key.
 * `owner` (the owner's own acts on a key Agent): the login when this computer has one (`probeLogin`, once at the window's start), else the key
 * — and when the login turns out not to be there after all (the launch ends like a refusal), the key launch ONCE, never the reverse. The
 * init must also name the payer: the key launch `apiKeySource: "ANTHROPIC_API_KEY"`; the login's anything but that (a Console login keeps
 * working for its owner). A REFUSED KEY (`key_refused`) is told by the product's own error kind, never its words: a key launch whose
 * stream carries an error notice (an assistant event with `error`, Agent SDK `SDKAssistantMessage.error`) of `authentication_failed` or
 * `billing_error` and no model turn; a MISSING LOGIN likewise by `authentication_failed` on a login launch. Any other failure (a rate or
 * usage limit, an invalid request, a server error) is `product_error` and changes neither the window's login nor the key's standing.
 * An empty answer's one more launch is of the same payer; on the key it is given what is left of the offer's budget after the first
 * launch's reported cost (`total_cost_usd`) — not made when that cost was not said or nothing is left — and its cost is added to the first's.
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
  /** The shim's script (default ../mcp-shim.ts, run by this very node). */
  shim?: string;
  /** The owner's Anthropic API key this window holds (secret.ts): only the key launch's environment ever gets it. Absent: none. */
  apiKey?: string | null;
  /** Whether this computer's product has a login, until `probeLogin` reads it (absent: yes — today's launch). */
  loggedIn?: boolean;
  /** How long `claude auth status` is given (default `PROBE_MS`). */
  probeMs?: number;
}

/** How long the login question (`claude auth status --json`, no model call) is given before it counts as unanswered. */
export const PROBE_MS = 20_000;

/** sweep.ts `DEADLINES.replySeconds`: the site's reply time after acceptance (every product's: products/product.ts). */
export { REPLY_MS };
const SHIM_SCRIPT = join(import.meta.dirname, "..", "mcp-shim.ts");

/** Writes the MCP config naming only the shim (started by this node, with the relay's address: no secret). */
export function writeShimConfig(ctl: string, relayAddress: string, shim: string = SHIM_SCRIPT): string {
  const file = join(ctl, "mcp.json");
  writeFileSync(file, JSON.stringify({ mcpServers: { [SHIM_SERVER]: { type: "stdio", command: process.execPath, args: [shim, relayAddress] } } }), { mode: 0o600 });
  return file;
}

/**
 * SECURITY S4-1: Claude Code expands `@<path>` in a user prompt by itself — the harness reads the file and attaches it, with no tool call,
 * so neither `--tools ""` nor the init assertion stands in the way. MEASURED 2026-12-09 on Claude Code 2.1.339 (haiku, no tools): an
 * absolute `@path` AND a bare relative `@name` in the run's folder are both read and quoted; the full-width ＠ (U+FF20) is not; an
 * `@path` inside the system prompt file is not expanded. So EVERY `@` that starts a word is written ＠ — a handle too (`@helper` reads
 * `＠helper`: a name of a file in the run's folder looks exactly like a handle, and the folder holds the run's own files). Only an `@`
 * followed by white space or the end stays.
 */
const PATH_MENTION = /@(?=\S)/g;
const unmentioned = (s: string): string => s.replace(PATH_MENTION, "＠");

const partText = (p: RenderedPart): string =>
  unmentioned(p.type === "text" ? p.text : p.kind === "image" ? `〔图片 ${p.ref}〕` : `〔文件 ${p.ref}：${p.name}〕`);

/**
 * The message a run sends: the plan's history oldest first (the product's own earlier turns marked as its own), then the turns to answer
 * under the heading the system text names (view.ts `ASKED_ONLY`: 「要回答的消息」). Headings only — every word of a turn is the plan's,
 * every `@` followed by a non-space character in them written ＠ (S4-1, `unmentioned`).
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

/**
 * The init's payer (key billing D2, D7): a key launch must name the env key (`apiKeySource: "ANTHROPIC_API_KEY"`, Agent SDK `ApiKeySource`);
 * a launch on the login must not — any other source is the owner's own login (a Console login included).
 */
export function payerHolds(event: Record<string, unknown>, launch: Launch): boolean {
  return launch === "key" ? event.apiKeySource === "ANTHROPIC_API_KEY" : event.apiKeySource !== "ANTHROPIC_API_KEY";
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

/**
 * The error kinds that say the CREDENTIAL was not accepted (key billing F2): a fixed set of the Agent SDK's `SDKAssistantMessageError` —
 * the key or login itself (`authentication_failed`), the key's account without credit (`billing_error`). A login is "absent" only on the
 * first; any other kind (`rate_limit`, `invalid_request`, `server_error`…) is the product failing, not the credential.
 */
const KEY_REFUSALS: ReadonlySet<string> = new Set(["authentication_failed", "billing_error"]);
const LOGIN_ABSENT: ReadonlySet<string> = new Set(["authentication_failed"]);

/** What one launch came to: a run's end, or — `credential` — a failure whose only assistant events were error notices of that kind. */
type Driven = RunEnd | { ok: false; code: "product_error"; costUsd?: number; credential: string };
const credentialOf = (d: Driven): string | null => (!d.ok && "credential" in d ? d.credential : null);

/** A run's hold on its launches: why it was killed, the process it is in, what ends the launch at once, whether every tree was seen gone. */
type RunCtl = { killed(): KillWhy | null; spawned(c: ChildProcess): void; onKill(fn: () => void): void; tree: { gone: boolean } };
/** What every launch of a run is made with: its folder and files, its message, its tools, the key launch's budget and key, its reply time. */
type LaunchWith = {
  dirs: RunDirs;
  mcpConfig: string;
  systemPromptFile: string;
  message: string;
  tools: readonly string[];
  budgetUsd: number | null;
  apiKey: string | null;
  /** When the run's reply time is over (`Date.now()`'s clock). */
  until: number;
};

export class ClaudeProduct implements Product {
  private readonly o: ClaudeOptions;
  private loggedIn: boolean;
  constructor(o: ClaudeOptions) {
    this.o = o;
    this.loggedIn = o.loggedIn ?? true;
  }

  /** A `key` run needs the window's key: without one it is never accepted (protocol/client.ts), so never launched. */
  canLaunch(billing: LaunchBilling): boolean {
    return billing !== "key" || (this.o.apiKey ?? null) !== null;
  }

  /**
   * Whether this computer's product has a login, asked WITHOUT a model call (key billing D3): `claude auth status --json` in the login
   * launch's environment (no key), of its answer only `loggedIn` read — nothing of it kept, printed or sent. Unanswered (an error, no JSON,
   * past `PROBE_MS`): yes, as before; a launch that then finds none falls to the key once. Kept for the window.
   */
  async probeLogin(): Promise<boolean> {
    const env = launchEnv(this.o.env ?? process.env);
    // (F7) Asked in an empty folder of the run root's own, removed after — never wherever the window was started (a checkout, a home).
    let dirs: RunDirs | null = null;
    try {
      if (prepareRoot(this.o.root) === null) dirs = makeRunDirs(this.o.root);
    } catch {
      dirs = null;
    }
    if (dirs === null) return (this.loggedIn = true);
    const cwd = dirs.cwd;
    const answer = await new Promise<boolean | null>((resolve) => {
      let out = "";
      let child: ChildProcess;
      try {
        child = spawn(this.o.binary.command, [...this.o.binary.args, ...AUTH_STATUS_ARGS], { cwd, env, stdio: ["ignore", "pipe", "ignore"], detached: DETACH, windowsHide: true });
      } catch {
        return resolve(null);
      }
      const timer = setTimeout(() => {
        void (this.o.killTree ?? killTree)(child);
        resolve(null);
      }, this.o.probeMs ?? PROBE_MS);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (c: string) => {
        if (out.length < 65_536) out += c;
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve(null);
      });
      child.on("close", () => {
        clearTimeout(timer);
        resolve(readLoggedIn(out));
      });
    });
    try {
      removeRunDirs(dirs);
    } catch {
      // left for a later start (runroot.ts `removeLeftovers`): an empty folder
    }
    this.loggedIn = answer ?? true;
    return this.loggedIn;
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

  private async execute(run: RunInput, k: RunCtl): Promise<RunEnd> {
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
      return { ok: false, code: "offer_incomplete", costUsd: 0 };
    }
    const billing = run.billing ?? "subscription";
    const apiKey = this.o.apiKey ?? null;
    // (Key billing D2) A run only the key may pay for, in a window holding none: never launched (the client does not even accept one).
    if (billing === "key" && apiKey === null) return { ok: false, code: "key_missing", costUsd: 0 };
    if (prepareRoot(this.o.root) !== null) return { ok: false, code: "run_root", costUsd: 0 };
    if (k.killed() !== null) return { ok: false, code: "cancelled", costUsd: 0 };
    // The run's reply time: one for all its launches (counted from acceptance, as the site counts it).
    const until = Date.now() + (this.o.replyMs ?? REPLY_MS);
    let dirs: RunDirs | null = null;
    let relay: Relay | null = null;
    try {
      dirs = makeRunDirs(this.o.root);
      relay = await openRelay({ dir: dirs.ctl, url: mcp.url, token: mcp.token });
      const systemPromptFile = join(dirs.ctl, "system.txt");
      writeFileSync(systemPromptFile, envelope.system, { mode: 0o600 });
      const mcpConfig = writeShimConfig(dirs.ctl, relay.address, this.o.shim);
      const r: LaunchWith = { dirs, mcpConfig, systemPromptFile, message: composeMessage(envelope), tools: mcp.tools, budgetUsd: run.budgetUsd ?? null, apiKey, until };
      // (D3) The owner's own run on a key Agent: the login when this computer has one, else the key.
      let launch: Launch = billing === "key" || (billing === "owner" && !this.loggedIn && apiKey !== null) ? "key" : "subscription";
      for (;;) {
        // (Before this launch: none yet, or only one whose credential was refused with no model turn — nothing spent either way.)
        if (k.killed() !== null) return { ok: false, code: "cancelled", costUsd: 0 };
        const end = await this.launchOnce(launch, r, k);
        const credential = credentialOf(end);
        // An answer: the run's — unless it is empty, then the one more launch (awaited here: the run's folder and relay are still its own).
        if (credential === null) return await onceMoreIfEmpty(end, () => this.again(launch, r, end, k));
        const failed: RunEnd = { ok: false, code: "product_error", ...("costUsd" in end && end.costUsd !== undefined ? { costUsd: end.costUsd } : {}) };
        if (!k.tree.gone) return failed;
        // (D6, F2) The key refused — wrong, or no credit: said so; the site turns strangers' words into a 留言 and closes the standing.
        if (launch === "key") return KEY_REFUSALS.has(credential) ? { ok: false, code: "key_refused", costUsd: 0 } : failed;
        // (D3, F2) The login was not there after all (and only that): from now on this window has none; an owner's run goes to the key ONCE.
        if (!LOGIN_ABSENT.has(credential)) return failed;
        this.loggedIn = false;
        if (billing !== "owner" || apiKey === null) return failed;
        launch = "key";
      }
    } catch {
      return { ok: false, code: k.killed() !== null ? "cancelled" : "product_error" };
    } finally {
      await relay?.close();
      if (dirs !== null) {
        try {
          removeRunDirs(dirs);
        } catch {
          // A directory Windows still holds: left for a later start to remove (runroot.ts `removeLeftovers`) — it may hold the run's system
          // text and, after a key launch, the product's own config files in `c/cfg` (no key: E1k-0 scanned them).
        }
      }
    }
  }

  /**
   * The one more launch of an empty answer `first` (product.ts `onceMoreIfEmpty`): of the same payer `launch`, in the same folder, its
   * message reminded (`withReminder`), within what is left of the run's reply time. None (null) when a process of the first was not seen
   * gone (the run ends `kill_failed`), nor on the key when the budget left cannot be told (the first's cost not said) or nothing is left. A
   * run killed or past its reply time is not launched again: its end says so, the launch it did not make costing nothing.
   */
  private again(launch: Launch, r: LaunchWith, first: RunEnd, k: RunCtl): Promise<RunEnd> | null {
    if (!k.tree.gone) return null;
    if (k.killed() !== null) return Promise.resolve({ ok: false, code: "cancelled", costUsd: 0 });
    if (Date.now() >= r.until) return Promise.resolve({ ok: false, code: "timeout", costUsd: 0 });
    let budgetUsd = r.budgetUsd;
    if (launch === "key" && budgetUsd !== null) {
      if (first.costUsd === undefined) return null;
      budgetUsd = Number((budgetUsd - first.costUsd).toFixed(6));
      if (!(budgetUsd > 0)) return null;
    }
    // (A credential refused now — it was just accepted — is the product failing: `onceMoreIfEmpty` keeps only its code, `product_error`.)
    return this.launchOnce(launch, { ...r, message: withReminder(r.message), budgetUsd }, k);
  }

  /** One launch of the product for the run, its stream driven to its end, its whole tree killed and CHECKED (review #13). */
  private async launchOnce(launch: Launch, r: LaunchWith, k: RunCtl): Promise<Driven> {
    const kill = this.o.killTree ?? killTree;
    let key: { apiKey: string; configDir: string } | undefined;
    if (launch === "key") {
      const configDir = join(r.dirs.ctl, "cfg");
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
      key = { apiKey: r.apiKey!, configDir };
    }
    const args = launchArgs({ model: this.o.model, mcpConfig: r.mcpConfig, systemPromptFile: r.systemPromptFile, tools: r.tools, launch, budgetUsd: r.budgetUsd });
    const child = spawn(this.o.binary.command, [...this.o.binary.args, ...args], {
      cwd: r.dirs.cwd,
      env: launchEnv(this.o.env ?? process.env, process.platform, key),
      stdio: ["pipe", "pipe", "ignore"],
      detached: DETACH,
      windowsHide: true,
    });
    k.spawned(child);
    try {
      return await this.drive(child, r.message, r.tools, launch, r.until, k);
    } finally {
      // The whole tree, CHECKED (review #13): a tree not seen gone ends the run `kill_failed` (start's `done`) — and is not waited on.
      const gone = await kill(child);
      if (!gone) k.tree.gone = false;
      else await exited(child);
    }
  }

  /** Writes the message and reads the product's stream: the init assertion, then the answer — or its end, whichever comes first. */
  private drive(child: ChildProcess, message: string, tools: readonly string[], launch: Launch, until: number, k: Pick<RunCtl, "killed" | "onKill">): Promise<Driven> {
    return new Promise<Driven>((resolve) => {
      let ended = false;
      let initSeen = false;
      let written = false;
      let answer: Driven | null = null;
      // (D6, F2) What tells a refused credential from an answer or another failure: the product's own error kinds on its error notices, and
      // whether the model took a turn at all (an assistant event that is not an error notice).
      let modelTurn = false;
      let errorKind: string | null = null;
      const allowed = new Set(tools.map(toolName));
      const write = (): void => {
        if (written) return;
        written = true;
        child.stdin?.end(message, "utf8");
      };
      const end = (e: Driven): void => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        resolve(e);
        void (this.o.killTree ?? killTree)(child);
      };
      // (A failure before the message reached a process — killed before it was written, or a product that never started — the model never
      // had it: the launch cost nothing, said as 0 so that the site never counts a key run's budget for it. After it: whatever was spent is
      // unknown, and nothing is said.)
      const unsent = (code: FailCode): Driven => ({ ok: false, code, ...(written && child.pid !== undefined ? {} : { costUsd: 0 }) });
      // The run's reply time (what is left of it); a product that never showed its init by then never passed the check.
      const timer = setTimeout(() => end(initSeen ? { ok: false, code: "timeout" } : unsent("self_check_failed")), Math.max(0, until - Date.now()));
      k.onKill(() => end(unsent("cancelled")));
      if (k.killed() !== null) return end(unsent("cancelled"));

      child.on("error", (e: NodeJS.ErrnoException) => end(unsent(e.code === "ENOENT" ? "product_missing" : "product_error")));
      child.stdin?.on("error", () => {});
      child.on("close", () => {
        if (answer !== null) return end(answer);
        if (k.killed() !== null) return end(unsent("cancelled"));
        end(initSeen ? { ok: false, code: "product_error" } : unsent("self_check_failed"));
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
            if (!initHolds(e, tools) || !payerHolds(e, launch)) return end(unsent("self_check_failed"));
            initSeen = true;
          } else if (e.type === "result" || e.type === "assistant") {
            end(unsent("self_check_failed"));
          }
          return;
        }
        if (e.type === "assistant") {
          // An error notice the product writes as an assistant event (Agent SDK `SDKAssistantMessage.error`) is no model turn; its kind is
          // kept (the first one: what the launch ran into).
          if (e.error === undefined) modelTurn = true;
          else if (errorKind === null && typeof e.error === "string") errorKind = e.error;
          const content = (e.message as { content?: unknown } | undefined)?.content;
          const calls = Array.isArray(content) ? content.filter((c): c is { type: string; name: unknown } => typeof c === "object" && c !== null && (c as { type?: unknown }).type === "tool_use") : [];
          if (calls.some((c) => typeof c.name !== "string" || !allowed.has(c.name))) end({ ok: false, code: "self_check_failed" });
          return;
        }
        if (e.type === "result") {
          const cost = typeof e.total_cost_usd === "number" && Number.isFinite(e.total_cost_usd) && e.total_cost_usd >= 0 ? { costUsd: e.total_cost_usd } : {};
          const failed = e.is_error === true || e.subtype !== "success" || typeof e.result !== "string";
          // A cap the key launch was given ended it (E1k-0: their own subtypes, the cost reported): its own code, the cost still counted.
          const capped = e.subtype === "error_max_turns" ? "max_turns" : e.subtype === "error_max_budget_usd" ? "budget_spent" : null;
          answer = !failed
            ? { ok: true, ...cut(e.result as string), seen: launch === "key" ? "key" : "subscription", ...cost }
            : capped !== null
              ? { ok: false, code: capped, ...cost }
              : !modelTurn && errorKind !== null
                ? { ok: false, code: "product_error", ...cost, credential: errorKind }
                : { ok: false, code: "product_error", ...cost };
          end(answer);
        }
      };
      // THE MESSAGE, AT ONCE (EXT-INITWAIT), once every handler above is attached: on stdin, then closed. Whatever order the build shows
      // its init in, nothing it produces is used before a passing init (above).
      write();
    });
  }
}

const exited = (c: ChildProcess): Promise<void> =>
  c.pid === undefined || c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise((r) => c.once("exit", () => r()));
