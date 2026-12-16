import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUTH_STATUS_ARGS, launchArgs, launchEnv, readLoggedIn, SHIM_SERVER, SITE_TOOL, toolName, type Binary, type Launch } from "../cli/claude.ts";
import { DETACH, killTree } from "../proc.ts";
import { MAX_FRAME, type LaunchBilling } from "../protocol/frames.ts";
import { openRelay, type Relay } from "../relay.ts";
import { makeRunDirs, prepareRoot, removeRunDirs, type RunDirs } from "../runroot.ts";
import { SHIM_ARGS } from "../self.ts";
import { composeMessage } from "./message.ts";
import { launchPrint, resolveProgram } from "./proof.ts";
import { ANSWER_MAX_CHARS, onceMoreIfEmpty, REPLY_MS, withReminder, type FailCode, type KillWhy, type Product, type RunEnd, type RunHandle, type RunInput } from "./product.ts";

/**
 * CLAUDE CODE AS A PRODUCT (wiring 2026-12-08 §3; design §4.5; review focus 1). One accepted run = one launch of the fixed block
 * (cli/claude.ts) in a fresh directory (runroot.ts), with:
 *  - the envelope's system text in the `--system-prompt-file`, the MCP config naming only the local shim (no token: relay.ts holds it);
 *  - THE `init` ASSERTION: unless the stream's `system/init` shows exactly the site's tools, exactly the shim and no `memory_paths`, the
 *    process tree is killed and the run fails `self_check_failed`, and NOTHING the launch produced is used; a passing init must come before
 *    any answer or tool call is used (review #10). After init, a tool call outside the site's tools is killed the same way;
 *  - THE PROOF BEFORE ANY MESSAGE (review BLOCK 1; the absolute rule: words of other people never reach a product process before its
 *    confinement is proven): Claude Code reads its whole stdin before it shows its init (EXT-INITWAIT), so no launch can be checked before
 *    it has its message. The FIRST launch of an executable with its arguments is therefore a PROBE (`probe`): the very same launch — program,
 *    block, environment, run folder, MCP config and relay — given only our own neutral system text and line (`PROBE_SYSTEM`, `PROBE_LINE`),
 *    its init checked as above, its whole tree killed at once. Only a combination it proved (proof.ts `launchPrint`: the program by its real
 *    path, size, time and contents, the block, the environment and every settings file Claude Code reads; kept for the window's process) is
 *    ever given a run's words. The program is spawned by its resolved path, and its print is taken again after the probe, right before the
 *    launch and once more right after it started, before its stdin has the message (re-review BLOCKs 1, 2): anything changed meanwhile, and
 *    nothing of the run is given. Then the message AT ONCE, as before (no wait per reply), its init still checked; a launch that then fails
 *    it forgets its proof. Not proven: the run fails `self_check_failed` and no process ever had its message (said as costing nothing — but
 *    what the probe itself reported it cost, which is added to the run's cost as any launch's is: re-review BLOCK 4);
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
 * `owner` (the owner's own acts on a key Agent): the login when this computer has one (`probeLogin`, at the window's start and again before
 * each owner's run while none was found — a login made since is used at once), else the key
 * — and when the login turns out not to be there after all (the launch ends like a refusal), the key launch ONCE, never the reverse. The
 * init must also name the payer: the key launch `apiKeySource: "ANTHROPIC_API_KEY"`; the login's anything but that (a Console login keeps
 * working for its owner). A REFUSED KEY (`key_refused`) is told by the product's own error kind, never its words: a key launch whose
 * stream carries an error notice (an assistant event with `error`, Agent SDK `SDKAssistantMessage.error`) of `authentication_failed` or
 * `billing_error` and no model turn; a MISSING LOGIN likewise by `authentication_failed` on a login launch — with no key to fall to, the run
 * ends `not_logged_in`; the owner's plan used up by `rate_limit` there (`limit_reached`): both said as what they are, since what the owner does
 * next differs. Any other failure (an invalid request, a server error, a key's own rate limit) is `product_error`. None but a missing login
 * changes the window's login, none but a refused key the key's standing.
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

/** Writes the MCP config naming only the shim (this program, started by this node with the relay's address: no secret). */
export function writeShimConfig(ctl: string, relayAddress: string): string {
  const file = join(ctl, "mcp.json");
  writeFileSync(file, JSON.stringify({ mcpServers: { [SHIM_SERVER]: { type: "stdio", command: process.execPath, args: [...SHIM_ARGS, relayAddress] } } }), { mode: 0o600 });
  return file;
}

/** The message a run sends (products/message.ts: every product's, the `@` written ＠ there — S4-1), as this module always exported it. */
export { composeMessage };

/** The probe's system text and its one line (THE PROOF, above): ours alone — nothing of any run, nobody's words. */
export const PROBE_SYSTEM = "haiyo-connect: a start-up check. There is nothing to do.";
export const PROBE_LINE = "ok\n";

/**
 * The launch prints (proof.ts `launchPrint`) this window's process has PROVEN (THE PROOF, above). What it costs: one more start of Claude
 * Code, until its init (about as long as a reply's own start), the first time a window launches each combination — in practice once on the
 * login and once on the key, and again after the product updates itself, a settings file changes or the site's tools change; never per
 * reply. Every launch reads its program's files whole for their print, two or three times (a few tenths of a second each for a program of
 * hundreds of megabytes) and, on Windows, asks the registry's policy keys as often. Our neutral line reaches the model only when Claude Code
 * sends its first request before the kill lands (it sends it after its init): then one tiny request of ours, on the owner's plan or key — no
 * run's words, no tool; what a probe reports it cost is counted with the run's. Kept for the process alone: a new window proves anew.
 */
const PROVEN = new Set<string>();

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
/** On the owner's login: the plan's own limit (a session's, a week's), or too many at once — either passes by itself. */
const LOGIN_LIMIT = "rate_limit";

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
      const mcpConfig = writeShimConfig(dirs.ctl, relay.address);
      const r: LaunchWith = { dirs, mcpConfig, systemPromptFile, message: composeMessage(envelope), tools: mcp.tools, budgetUsd: run.budgetUsd ?? null, apiKey, until };
      // (D3) The owner's own run on a key Agent: the login when this computer has one, else the key. A window that found none asks once
      // more first, without a model call (review BLOCK 6): the owner may have logged in since, in another terminal, as the window told them
      // to — and from then on their own runs are on the login again, nothing started anew.
      if (billing === "owner" && !this.loggedIn && apiKey !== null) await this.probeLogin();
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
        if (credential === LOGIN_LIMIT) return { ...failed, code: "limit_reached" };
        if (!LOGIN_ABSENT.has(credential)) return failed;
        this.loggedIn = false;
        if (billing !== "owner" || apiKey === null) return { ok: false, code: "not_logged_in", costUsd: 0 };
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
    const env = launchEnv(this.o.env ?? process.env, process.platform, key);
    const unsentEnd = (code: FailCode): Driven => ({ ok: false, code, costUsd: 0 });
    // THE PROOF (review BLOCK 1; re-review BLOCKs 1, 2): the program by its real path — what is spawned —, its print taken now.
    const program = resolveProgram(this.o.binary);
    if (program === null) return unsentEnd("product_missing");
    const print = () => launchPrint(program, args, env, r, r.dirs.cwd);
    const proof = await print();
    if (proof === null) return unsentEnd("self_check_failed");
    // What a probe reported it cost (re-review BLOCK 4): counted with the run's, whatever the run comes to.
    let trialCost: number | undefined;
    if (!PROVEN.has(proof)) {
      const tried = await this.probe(program, args, env, launch, r, k);
      trialCost = tried.costUsd;
      if (tried.end !== null) return withTrial(tried.end, trialCost);
      // (A probe not seen gone: the run ends `kill_failed` — start's `done` — and nothing more is launched.)
      if (!k.tree.gone) return withTrial(unsentEnd("product_error"), trialCost);
      // Taken again AFTER the probe (re-review BLOCK 1: the product may have updated itself while it ran): the same, or nothing is proven.
      if ((await print()) !== proof) return withTrial(unsentEnd("self_check_failed"), trialCost);
      PROVEN.add(proof);
    }
    if (k.killed() !== null) return withTrial(unsentEnd("cancelled"), trialCost);
    if (Date.now() >= r.until) return withTrial(unsentEnd("timeout"), trialCost);
    const child = spawn(program.command, [...program.args, ...args], { cwd: r.dirs.cwd, env, stdio: ["pipe", "pipe", "ignore"], detached: DETACH, windowsHide: true });
    k.spawned(child);
    try {
      // Once more after it started, before its stdin has the message (re-review BLOCK 1): the program that runs is the one proven.
      const end = await this.drive(child, r.message, r.tools, launch, r.until, k, async () => (await print()) === proof);
      // A proven combination that fails its check after all (the product changed under the same file, a policy no file shows…): proven no
      // more — the next run is probed again before it is given anything.
      if (!end.ok && end.code === "self_check_failed") PROVEN.delete(proof);
      return withTrial(end, trialCost);
    } finally {
      // The whole tree, CHECKED (review #13): a tree not seen gone ends the run `kill_failed` (start's `done`) — and is not waited on.
      const gone = await kill(child);
      if (!gone) k.tree.gone = false;
      else await exited(child);
    }
  }

  /**
   * THE PROBE (THE PROOF, above): the launch `args` with our own system text in place of the run's, in `env` and the run's folder, given our
   * own line and nothing more; its init read and checked as a launch's is (`initHolds`, `payerHolds`); then its whole tree killed at once,
   * whatever it was doing, and CHECKED (a tree not seen gone: `k.tree.gone`). Null: the combination holds. Otherwise the run's end — the
   * check failed (a failing init, none before the stream ended or the reply time, an answer before it), the product missing, or the run
   * cancelled meanwhile — at no cost: nothing of the run was given to any process.
   */
  private async probe(program: Binary, args: readonly string[], env: Record<string, string>, launch: Launch, r: LaunchWith, k: RunCtl): Promise<{ end: Driven | null; costUsd?: number }> {
    const refused = (code: FailCode): Driven => ({ ok: false, code, costUsd: 0 });
    if (k.killed() !== null) return { end: refused("cancelled") };
    const file = join(r.dirs.ctl, "probe.txt");
    writeFileSync(file, PROBE_SYSTEM, { mode: 0o600 });
    let child: ChildProcess;
    // (Re-review BLOCK 4) What the probe's stream reported it cost, if it came to a result: counted with the run's (`withTrial`).
    let costUsd: number | undefined;
    try {
      child = spawn(program.command, [...program.args, ...args.map((a) => (a === r.systemPromptFile ? file : a))], {
        cwd: r.dirs.cwd,
        env,
        stdio: ["pipe", "pipe", "ignore"],
        detached: DETACH,
        windowsHide: true,
      });
    } catch {
      return { end: refused("product_error") };
    }
    k.spawned(child);
    try {
      const end = await new Promise<Driven | null>((resolve) => {
        let settled = false;
        // An answer before any init: refused — but read on to its result, so that what it cost is known (or to its end).
        let answered = false;
        const done = (v: Driven | null): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(v);
        };
        const timer = setTimeout(() => done(refused("self_check_failed")), Math.max(0, r.until - Date.now()));
        k.onKill(() => done(refused("cancelled")));
        if (k.killed() !== null) return done(refused("cancelled"));
        child.on("error", (e: NodeJS.ErrnoException) => done(refused(e.code === "ENOENT" ? "product_missing" : "product_error")));
        child.stdin?.on("error", () => {});
        child.on("close", () => done(refused("self_check_failed")));
        readEvents(
          child,
          (e) => {
            if (e.type === "result") {
              if (typeof e.total_cost_usd === "number" && Number.isFinite(e.total_cost_usd) && e.total_cost_usd >= 0) costUsd = e.total_cost_usd;
              done(refused("self_check_failed"));
            } else if (e.type === "system" && e.subtype === "init" && !answered) done(initHolds(e, r.tools) && payerHolds(e, launch) ? null : refused("self_check_failed"));
            else if (e.type === "assistant") answered = true;
          },
          () => done(refused("self_check_failed")),
          () => !settled,
        );
        child.stdin?.end(PROBE_LINE, "utf8");
      });
      return { end, ...(costUsd !== undefined ? { costUsd } : {}) };
    } finally {
      const gone = await (this.o.killTree ?? killTree)(child);
      if (!gone) k.tree.gone = false;
      else await exited(child);
    }
  }

  /** Writes the message and reads the product's stream: the init assertion, then the answer — or its end, whichever comes first. */
  private drive(
    child: ChildProcess,
    message: string,
    tools: readonly string[],
    launch: Launch,
    until: number,
    k: Pick<RunCtl, "killed" | "onKill">,
    gate: () => Promise<boolean> = async () => true,
  ): Promise<Driven> {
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

      const event = (e: Record<string, unknown>): void => {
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
      readEvents(child, event, () => end({ ok: false, code: "product_error" }), () => !ended);
      // THE MESSAGE, AT ONCE (EXT-INITWAIT) — this combination was proven (`launchOnce`) and `gate` finds the program that started the one
      // proven — once every handler above is attached: on stdin, then closed. Whatever order the build shows its init in, nothing it
      // produces is used before a passing init (above).
      gate().then(
        (same) => {
          if (ended) return;
          if (same) write();
          else end(unsent("self_check_failed"));
        },
        () => end(unsent("self_check_failed")),
      );
    });
  }
}

/**
 * `child`'s stream-json events, one a line, each an object handed to `onEvent` while `open()` says so; a line longer than a frame (it could
 * never be sent on) is no stream this connector reads: `tooLong`.
 */
function readEvents(child: ChildProcess, onEvent: (e: Record<string, unknown>) => void, tooLong: () => void, open: () => boolean): void {
  let buf = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (!open()) return;
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line !== "") {
        let e: unknown;
        try {
          e = JSON.parse(line);
        } catch {
          e = null;
        }
        if (typeof e === "object" && e !== null) onEvent(e as Record<string, unknown>);
      }
      if (!open()) return;
    }
    if (buf.length > MAX_FRAME) tooLong();
  });
}

/**
 * (Re-review BLOCK 4) A run's end with what its probe reported it cost added, as a second launch's is: a cost not known stays not known
 * (the site then counts the run's budget); a failure before the message whose probe cost something says so, and still that the message was
 * never given (`unsent`).
 */
function withTrial(end: Driven, trialCost: number | undefined): Driven {
  if (trialCost === undefined || trialCost <= 0 || end.costUsd === undefined) return end;
  const costUsd = Number((end.costUsd + trialCost).toFixed(6));
  return !end.ok && end.costUsd === 0 ? { ...end, costUsd, unsent: true } : { ...end, costUsd };
}

const exited = (c: ChildProcess): Promise<void> =>
  c.pid === undefined || c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise((r) => c.once("exit", () => r()));
