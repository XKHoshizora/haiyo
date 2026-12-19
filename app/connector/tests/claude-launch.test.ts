// THE LAUNCH BLOCK (wiring 2026-12-08 §3; review focus 1): the exact argv, env, stdin and cwd of EVERY launch of the product,
// against a FAKE `claude` that records them (tests/fixtures/fake-claude.mjs). The real binary is never run.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { after, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { ClaudeProduct } from "../src/products/claude.ts";
import { EMPTY_REMINDER, type RunHandle } from "../src/products/product.ts";
import { ENVELOPE_STDIN, envelope, fakeClaude, killFakeTree, mcp, removeDir, SITE, tempDir, TOKEN, waitForFake } from "./helpers.ts";

const win = process.platform === "win32";
/** A parent environment full of what must never reach the product: keys, tokens, endpoints, a git dir, node options. */
const PARENT: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  ...(win
    ? {
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
        SystemDrive: "C:",
        windir: process.env.windir ?? "C:\\Windows",
        COMSPEC: process.env.COMSPEC ?? "C:\\Windows\\system32\\cmd.exe",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        TEMP: process.env.TEMP ?? "",
        TMP: process.env.TMP ?? "",
        USERPROFILE: "C:\\Users\\someone",
        HOMEDRIVE: "C:",
        HOMEPATH: "\\Users\\someone",
        APPDATA: "C:\\Users\\someone\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local",
        USERNAME: "someone",
      }
    : { HOME: "/home/someone", USER: "someone", LOGNAME: "someone", TMPDIR: "/tmp", LANG: "C.UTF-8" }),
  ANTHROPIC_API_KEY: "sk-ant-never",
  ANTHROPIC_AUTH_TOKEN: "never",
  ANTHROPIC_BASE_URL: "https://evil.example",
  CLAUDE_CODE_OAUTH_TOKEN: "never",
  CLAUDECODE: "1",
  CLAUDE_CODE_ENTRYPOINT: "cli",
  CLAUDE_CONFIG_DIR: "/somewhere",
  GIT_DIR: "/repo/.git",
  NODE_OPTIONS: "--require /tmp/evil.js",
  HTTPS_PROXY: "http://proxy.example:8080",
  HAIYO_RUN_TOKEN: TOKEN,
};
/**
 * On Windows, libuv itself adds the variables it requires of every child (`make_program_env`: HOMEDRIVE, HOMEPATH, LOGONSERVER, PATH,
 * SYSTEMDRIVE, SYSTEMROOT, TEMP, USERDOMAIN, USERNAME, USERPROFILE, WINDIR) from the connector's own environment when the given one lacks
 * them — OS basics, none a secret.
 */
const LIBUV_ADDS = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"];
const scrubbed = Object.fromEntries(Object.entries(PARENT).filter(([k]) => !/^(ANTHROPIC_|CLAUDE|GIT_|NODE_OPTIONS|HAIYO_)/.test(k)));
const libuv = win
  ? Object.fromEntries(
      LIBUV_ADDS.filter((v) => !Object.keys(scrubbed).some((k) => k.toUpperCase() === v)).flatMap((v) => {
        const own = Object.entries(process.env).find(([k]) => k.toUpperCase() === v);
        return own && own[1] !== undefined ? [[own[0], own[1]]] : [];
      }),
    )
  : {};
/** What the product's environment must be: the OS basics of PARENT (E1's list) and the two fixed variables — nothing else. */
const EXPECTED_ENV: Record<string, string> = { ...scrubbed, ...libuv, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_AUTOUPDATER: "1" };

/** THE block, written out by hand (not built by the code under test). */
const block = (mcpConfig: string, systemPrompt: string): string[] => [
  "-p",
  "--model",
  "sonnet",
  "--tools",
  "",
  "--permission-mode",
  "dontAsk",
  "--permission-prompts",
  "none",
  "--restricted",
  "--strict-mcp-config",
  "--mcp-config",
  mcpConfig,
  "--allowedTools",
  "mcp__haiyo__read_more,mcp__haiyo__read_attachment",
  "--setting-sources",
  "",
  "--disable-slash-commands",
  "--no-session-persistence",
  "--system-prompt-file",
  systemPrompt,
  "--output-format",
  "stream-json",
  "--verbose",
];
const GOOD_INIT = { tools: ["mcp__haiyo__read_more", "mcp__haiyo__read_attachment"], mcp_servers: [{ name: "haiyo", status: "connected" }] };

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));
function setup(scenario: Parameters<typeof fakeClaude>[0], o: { replyMs?: number; killTree?: (c: ChildProcess) => Promise<boolean> } = {}) {
  const fake = fakeClaude(scenario);
  const root = join(tempDir("hy-root-"), "hy");
  dirs.push(fake.dir, dirname(root));
  const product = new ClaudeProduct({ binary: fake.command, root, site: SITE, model: "sonnet", env: PARENT, killTree: killFakeTree, ...o });
  return { fake, root, product };
}
const run = (n: number) => ({ offerId: `00000000-0000-4000-8000-00000000000${n}`, runId: `10000000-0000-4000-8000-00000000000${n}`, attempt: 1, envelope: envelope(), mcp: mcp() });

describe("the launch block, every launch", () => {
  it("argv is exactly the block, env is scrubbed to the OS basics plus the fixed variables, the message goes on stdin, cwd is a fresh directory under the root — and the same on a second run", async () => {
    const { fake, root, product } = setup({ init: GOOD_INIT, text: "ANSWER-1" });
    const first = await product.start(run(1)).done;
    assert.deepEqual(first, { ok: true, text: "ANSWER-1", truncated: false, seen: "subscription" });
    fake.scenario({ init: GOOD_INIT, text: "ANSWER-2" });
    const second = await product.start(run(2)).done;
    assert.deepEqual(second, { ok: true, text: "ANSWER-2", truncated: false, seen: "subscription" });

    const records = fake.records();
    assert.equal(records.length, 2);
    for (const rec of records) {
      const mcpConfig = rec.argv[rec.argv.indexOf("--mcp-config") + 1]!;
      const systemPrompt = rec.argv[rec.argv.indexOf("--system-prompt-file") + 1]!;
      assert.deepEqual(rec.argv, block(mcpConfig, systemPrompt));
      assert.deepEqual(rec.env, EXPECTED_ENV);
      // The message: on stdin, written at once (EXT-INITWAIT; its init still checked before anything it produced is used); never in argv.
      assert.equal(rec.stdin, ENVELOPE_STDIN);
      assert.ok(!rec.argv.some((a) => a.includes("OWNER-")));
      // The system prompt file holds the envelope's system text; the MCP config names only the local shim, and no token.
      assert.equal(rec.systemPrompt, "SYSTEM-TEXT persona and notes");
      const config = JSON.parse(rec.mcpConfig!) as { mcpServers: Record<string, { type: string; command: string; args: string[]; env?: unknown }> };
      assert.deepEqual(Object.keys(config), ["mcpServers"]);
      assert.deepEqual(Object.keys(config.mcpServers), ["haiyo"]);
      const shim = config.mcpServers.haiyo!;
      assert.equal(shim.type, "stdio");
      assert.equal(shim.command, process.execPath);
      assert.deepEqual([basename(shim.args[0]!), shim.args[1]], ["haiyo-connect.mjs", "--mcp-shim"]);
      assert.equal(shim.args.length, 3);
      assert.equal(shim.env, undefined);
      assert.ok(!rec.mcpConfig!.includes(TOKEN));
      // cwd: a fresh, empty directory of its own under the root, named by nothing but random hex.
      assert.ok(rec.cwd.startsWith(root + sep), "under the root");
      assert.match(basename(dirname(rec.cwd)), /^[0-9a-f]{16}$/);
      assert.equal(basename(rec.cwd), "w");
      assert.ok(dirname(mcpConfig) !== rec.cwd && dirname(systemPrompt) !== rec.cwd, "the files are not in the cwd");
    }
    assert.notEqual(records[0]!.cwd, records[1]!.cwd);
    // Nothing of a run is left behind.
    assert.deepEqual(readdirSync(root), []);
  });

  it("refuses a root inside a git work tree: nothing is started", async () => {
    const fake = fakeClaude({ init: GOOD_INIT, text: "x" });
    const repo = tempDir("hy-repo-");
    dirs.push(fake.dir, repo);
    mkdirSync(join(repo, ".git"));
    const product = new ClaudeProduct({ binary: fake.command, root: join(repo, "deep", "hy"), site: SITE, model: "sonnet", env: PARENT });
    assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "run_root", costUsd: 0 });
    assert.equal(fake.records().length, 0);
  });

  it("refuses an offer whose tools are not on the paired site, or that has no envelope: nothing is started", async () => {
    const { fake, product } = setup({ init: GOOD_INIT, text: "x" });
    assert.deepEqual(await product.start({ ...run(1), mcp: mcp({ url: "https://elsewhere.example/api/mcp/run" }) }).done, { ok: false, code: "offer_incomplete", costUsd: 0 });
    assert.deepEqual(await product.start({ ...run(2), envelope: null }).done, { ok: false, code: "offer_incomplete", costUsd: 0 });
    assert.deepEqual(await product.start({ ...run(3), mcp: null }).done, { ok: false, code: "offer_incomplete", costUsd: 0 });
    assert.deepEqual(await product.start({ ...run(4), envelope: envelope({ history: null }) }).done, { ok: false, code: "offer_incomplete", costUsd: 0 });
    assert.equal(fake.records().length, 0);
  });

  it("an answer over 8 000 characters is cut there and says so (truncated), never silently", async () => {
    const long = "字".repeat(9_000);
    const { product } = setup({ init: GOOD_INIT, text: long });
    const end = await product.start(run(1)).done;
    assert.deepEqual(end, { ok: true, text: "字".repeat(8_000), truncated: true, seen: "subscription" });
  });

  it("a product error is a failure (no answer is made up)", async () => {
    const { product } = setup({ init: GOOD_INIT, text: "oops", isError: true });
    assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "product_error" });
  });

  it("an empty answer, then text: the same launch ONCE more in the same run — the same block, folder and environment, the message reminded at its end; the second answer is the run's (found live 2026-12-11)", async () => {
    const { fake, root, product } = setup({ init: GOOD_INIT, texts: ["", "SECOND-TRY"], cost: 0.25 });
    assert.deepEqual(await product.start(run(1)).done, { ok: true, text: "SECOND-TRY", truncated: false, seen: "subscription", costUsd: 0.5 });
    const [first, second, ...more] = fake.records();
    assert.equal(more.length, 0, "two launches, no more");
    assert.equal(first!.stdin, ENVELOPE_STDIN);
    assert.equal(second!.stdin, `${ENVELOPE_STDIN}\n${EMPTY_REMINDER}\n`, "the run's message, then the reminder as its last line");
    assert.deepEqual(second!.argv, first!.argv, "the same block — the same system text and shim config of the run's folder");
    assert.equal(second!.cwd, first!.cwd);
    assert.deepEqual(second!.env, EXPECTED_ENV);
    assert.equal(second!.systemPrompt, "SYSTEM-TEXT persona and notes", "the reminder is in the message, never the system text");
    assert.deepEqual(readdirSync(root), []);
  });

  it("empty twice — or white space alone, twice — the run fails empty_answer after two launches; nothing more is launched", async () => {
    for (const texts of [
      ["", ""],
      [" \n\t", "　 \n"],
    ]) {
      const { fake, product } = setup({ init: GOOD_INIT, texts });
      assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "empty_answer" });
      assert.equal(fake.records().length, 2);
    }
  });

  it("a run killed during its first launch is never launched again — nor one whose kill lands as that launch ends empty (the first's cost kept)", async () => {
    const hanging = setup({ init: GOOD_INIT, texts: ["", "x"], hang: true });
    const h = hanging.product.start(run(1));
    await waitForFake(h, () => hanging.fake.records()[0]?.stdin != null, "the first launch has the message");
    h.kill("cancel");
    assert.deepEqual(await h.done, { ok: false, code: "cancelled" });
    assert.equal(hanging.fake.records().length, 1);
    // The site's cancel arrives as the first launch ends with nothing (stood in for: at its tree's kill): no second launch. (The combination
    // proven first, by a window with no such race: the kill stood in for is the launch's, not its probe's.)
    let ending: RunHandle | null = null;
    const racing = setup({ init: GOOD_INIT, texts: ["proven", "", "x"], cost: 0.25 });
    assert.equal((await racing.product.start(run(1)).done).ok, true);
    const racer = new ClaudeProduct({ binary: racing.fake.command, root: racing.root, site: SITE, model: "sonnet", env: PARENT, killTree: async (c) => (ending?.kill("cancel"), killFakeTree(c)) });
    ending = racer.start(run(2));
    assert.deepEqual(await ending.done, { ok: false, code: "cancelled", costUsd: 0.25 });
    assert.equal(racing.fake.records().length, 2);
  });

  it("a missing binary is a failure of its own", async () => {
    const root = join(tempDir("hy-root-"), "hy");
    dirs.push(dirname(root));
    const product = new ClaudeProduct({ binary: { command: join(root, "no-such-claude.exe"), args: [] }, root, site: SITE, model: "sonnet", env: PARENT });
    assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "product_missing", costUsd: 0 });
    assert.equal(existsSync(root) ? readdirSync(root).length : 0, 0);
  });
});

// ───────── KEY BILLING (docs/design/2026-12-08-external-key-billing.md D2, D3, D5, D6, D7): the key launch, who pays, a refused key.

/** The owner's key as the window holds it — a value no file, argv or output of the connector may ever carry. */
const KEY = "sk-ant-api03-WINDOW-KEY-0123456789abcdefghijklmnopqrstuvwxyz";
const KEY_INIT = { ...GOOD_INIT, apiKeySource: "ANTHROPIC_API_KEY" };
/** The key launch, written out by hand: the block plus `--bare` after `-p`, the turns and the budget after `--no-session-persistence`. */
const keyBlock = (mcpConfig: string, systemPrompt: string, budget: string | null): string[] => {
  const b = block(mcpConfig, systemPrompt);
  const at = b.indexOf("--no-session-persistence") + 1;
  return ["-p", "--bare", ...b.slice(1, at), "--max-turns", "9", ...(budget === null ? [] : ["--max-budget-usd", budget]), ...b.slice(at)];
};
function keySetup(scenario: Parameters<typeof fakeClaude>[0], o: { apiKey?: string | null; loggedIn?: boolean } = {}) {
  const fake = fakeClaude(scenario);
  const root = join(tempDir("hy-root-"), "hy");
  dirs.push(fake.dir, dirname(root));
  const product = new ClaudeProduct({ binary: fake.command, root, site: SITE, model: "sonnet", env: PARENT, apiKey: o.apiKey === undefined ? KEY : o.apiKey, ...(o.loggedIn === undefined ? {} : { loggedIn: o.loggedIn }) });
  return { fake, root, product };
}
const keyRun = (n: number, billing: "key" | "subscription" | "owner", budgetUsd: number | null = null) => ({ ...run(n), billing, budgetUsd });
/** The launches a fake recorded, its login questions (`claude auth status`, no model call) left out. */
const launches = (fake: ReturnType<typeof fakeClaude>) => fake.records().filter((r) => r.argv[0] !== "auth");
const nowhere = (recs: ReturnType<ReturnType<typeof fakeClaude>["records"]>) => {
  for (const rec of recs) {
    for (const v of [KEY, KEY.slice(-20)]) {
      assert.ok(!rec.argv.some((a) => a.includes(v)), "not in argv");
      assert.ok(!(rec.mcpConfig ?? "").includes(v) && !(rec.systemPrompt ?? "").includes(v) && !(rec.stdin ?? "").includes(v), "not in any file the launch was given, nor its stdin");
    }
  }
};

describe("the key launch and who pays (key billing)", () => {
  it("a `key` run: the block plus --bare, --max-turns 9 and the budget; the window's key (never the parent's) and a config directory of the run's own; the payer seen", async () => {
    const { fake, root, product } = keySetup({ init: GOOD_INIT, bare: { init: KEY_INIT, cost: 0.0123 }, text: "KEY-ANSWER" });
    assert.deepEqual(await product.start(keyRun(1, "key", 0.2)).done, { ok: true, text: "KEY-ANSWER", truncated: false, seen: "key", costUsd: 0.0123 });
    const [rec] = fake.records();
    const mcpConfig = rec!.argv[rec!.argv.indexOf("--mcp-config") + 1]!;
    const systemPrompt = rec!.argv[rec!.argv.indexOf("--system-prompt-file") + 1]!;
    assert.deepEqual(rec!.argv, keyBlock(mcpConfig, systemPrompt, "0.2"));
    const { CLAUDE_CONFIG_DIR: cfg, ...rest } = rec!.env;
    assert.deepEqual(rest, { ...EXPECTED_ENV, ANTHROPIC_API_KEY: KEY });
    assert.equal(cfg, join(dirname(systemPrompt), "cfg"), "the run's own config directory, beside its files");
    assert.ok(cfg!.startsWith(root + sep));
    nowhere(fake.records());
    assert.deepEqual(readdirSync(root), [], "the run's folder, config directory included, is gone");
  });

  it("a subscription run in a window holding a key: today's block — no --bare, no key, no config directory of its own", async () => {
    const { fake, product } = keySetup({ init: GOOD_INIT, text: "SUB" });
    assert.deepEqual(await product.start(keyRun(1, "subscription", 0.2)).done, { ok: true, text: "SUB", truncated: false, seen: "subscription" });
    const [rec] = fake.records();
    assert.deepEqual(rec!.env, EXPECTED_ENV);
    assert.ok(!rec!.argv.includes("--bare") && !rec!.argv.includes("--max-turns") && !rec!.argv.includes("--max-budget-usd"));
  });

  it("the init must name the payer: a key launch not on the env key, or a login launch on it, is killed before anything is used; a Console login passes", async () => {
    const wrongKey = keySetup({ init: GOOD_INIT, bare: { init: { ...GOOD_INIT, apiKeySource: "none" } }, text: "x" });
    // (Found by the probe — review BLOCK 1 — before anything of the run was given: it cost nothing.)
    assert.deepEqual(await wrongKey.product.start(keyRun(1, "key")).done, { ok: false, code: "self_check_failed", costUsd: 0 });
    assert.deepEqual(wrongKey.fake.records(), []);
    const keyOnLogin = keySetup({ init: KEY_INIT, text: "x" });
    assert.deepEqual(await keyOnLogin.product.start(keyRun(1, "subscription")).done, { ok: false, code: "self_check_failed", costUsd: 0 });
    const console = keySetup({ init: { ...GOOD_INIT, apiKeySource: "/login managed key" }, text: "OK" });
    assert.deepEqual(await console.product.start(keyRun(1, "subscription")).done, { ok: true, text: "OK", truncated: false, seen: "subscription" });
  });

  it("a `key` run in a window without a key: never launched (key_missing), and not launchable", async () => {
    const { fake, product } = keySetup({ init: GOOD_INIT, text: "x" }, { apiKey: null });
    assert.equal(product.canLaunch("key"), false);
    assert.equal(product.canLaunch("owner"), true);
    assert.deepEqual(await product.start(keyRun(1, "key")).done, { ok: false, code: "key_missing", costUsd: 0 });
    assert.equal(fake.records().length, 0);
  });

  it("a refused key is told by the product's error kind (F2): authentication_failed or billing_error with no model turn is key_refused; any other kind is a product error", async () => {
    for (const kind of ["authentication_failed", "billing_error"]) {
      const refused = keySetup({ init: GOOD_INIT, bare: { init: KEY_INIT, refused: true, errorKind: kind } });
      assert.deepEqual(await refused.product.start(keyRun(1, "key")).done, { ok: false, code: "key_refused", costUsd: 0 });
      nowhere(refused.fake.records());
    }
    for (const kind of ["rate_limit", "invalid_request", "server_error", "overloaded"]) {
      const other = keySetup({ init: GOOD_INIT, bare: { init: KEY_INIT, refused: true, errorKind: kind } });
      assert.deepEqual(await other.product.start(keyRun(1, "key")).done, { ok: false, code: "product_error", costUsd: 0 });
    }
  });

  it("only authentication_failed on the login launch means the login is missing (F2): a rate or usage limit fails the run — said as what it is — and changes nothing — the next owner's run is on the login again", async () => {
    for (const [kind, code] of [
      ["rate_limit", "limit_reached"],
      ["billing_error", "product_error"],
    ] as const) {
      const limited = keySetup({ init: GOOD_INIT, refused: true, errorKind: kind, bare: { init: KEY_INIT, text: "ON-KEY" } });
      assert.deepEqual(await limited.product.start(keyRun(1, "owner")).done, { ok: false, code, costUsd: 0 });
      assert.equal(limited.fake.records().length, 1, "not tried on the key");
      limited.fake.scenario({ init: GOOD_INIT, text: "ON-LOGIN", bare: { init: KEY_INIT, text: "ON-KEY" } });
      assert.deepEqual(await limited.product.start(keyRun(2, "owner")).done, { ok: true, text: "ON-LOGIN", truncated: false, seen: "subscription" });
    }
  });

  it("a cap the key launch was given ends it with its own code, its reported cost kept", async () => {
    for (const [capped, code] of [
      ["error_max_turns", "max_turns"],
      ["error_max_budget_usd", "budget_spent"],
    ] as const) {
      const { product } = keySetup({ init: GOOD_INIT, bare: { init: KEY_INIT, capped, cost: 0.004 } });
      assert.deepEqual(await product.start(keyRun(1, "key", 0.003)).done, { ok: false, code, costUsd: 0.004 });
    }
  });

  it("an `owner` run: on the login when there is one; on the key when there is none; a login that turns out missing falls to the key ONCE, never back", async () => {
    const login = keySetup({ init: GOOD_INIT, bare: { init: KEY_INIT }, text: "OWN" });
    assert.deepEqual(await login.product.start(keyRun(1, "owner")).done, { ok: true, text: "OWN", truncated: false, seen: "subscription" });
    assert.ok(!login.fake.records()[0]!.argv.includes("--bare"));
    const noLogin = keySetup({ init: GOOD_INIT, loggedIn: false, bare: { init: KEY_INIT }, text: "OWN" }, { loggedIn: false });
    assert.deepEqual(await noLogin.product.start(keyRun(1, "owner")).done, { ok: true, text: "OWN", truncated: false, seen: "key" });
    assert.ok(launches(noLogin.fake)[0]!.argv.includes("--bare"));
    // The login refused (logged out since the window started): the key once — and the window knows from then: the next owner's run asks
    // the product (no model call) and, still no login, goes to the key at once.
    const gone = keySetup({ init: GOOD_INIT, refused: true, loggedIn: false, bare: { init: KEY_INIT, refused: false, text: "ON-KEY" } });
    assert.deepEqual(await gone.product.start(keyRun(1, "owner")).done, { ok: true, text: "ON-KEY", truncated: false, seen: "key" });
    assert.deepEqual(gone.fake.records().map((r) => r.argv.includes("--bare")), [false, true]);
    assert.deepEqual(await gone.product.start(keyRun(2, "owner")).done, { ok: true, text: "ON-KEY", truncated: false, seen: "key" });
    assert.deepEqual(
      gone.fake.records().slice(2).map((r) => (r.argv[0] === "auth" ? "asked" : r.argv.includes("--bare") ? "key" : "login")),
      ["asked", "key"],
      "the second owner's run went to the key at once",
    );
    // The key refused too: said so, and never tried on the login again.
    const both = keySetup({ init: GOOD_INIT, refused: true, bare: { init: KEY_INIT, refused: true } });
    assert.deepEqual(await both.product.start(keyRun(1, "owner")).done, { ok: false, code: "key_refused", costUsd: 0 });
    assert.equal(both.fake.records().length, 2);
    // No key in the window: nobody is logged in here, and it is said so (the owner's next step is to log in); nothing launched on a key.
    const none = keySetup({ init: GOOD_INIT, refused: true }, { apiKey: null });
    assert.deepEqual(await none.product.start(keyRun(1, "owner")).done, { ok: false, code: "not_logged_in", costUsd: 0 });
    assert.deepEqual(await none.product.start(keyRun(2, "subscription")).done, { ok: false, code: "not_logged_in", costUsd: 0 });
    assert.equal(none.fake.records().length, 2);
    // Logged in since: the same window answers, nothing to start again.
    none.fake.scenario({ init: GOOD_INIT, text: "BACK" });
    assert.deepEqual(await none.product.start(keyRun(3, "subscription")).done, { ok: true, text: "BACK", truncated: false, seen: "subscription" });
  });

  it("logged in again while the window runs (review BLOCK 6): the owner's next run is on the login, nothing started again — and never on the key", async () => {
    const { fake, product } = keySetup({ init: GOOD_INIT, refused: true, loggedIn: false, bare: { init: KEY_INIT, refused: false, text: "ON-KEY" } });
    assert.deepEqual(await product.start(keyRun(1, "owner")).done, { ok: true, text: "ON-KEY", truncated: false, seen: "key" });
    // The owner runs the product's own login in another terminal; this window is left as it is.
    fake.scenario({ init: GOOD_INIT, text: "ON-LOGIN", loggedIn: true, bare: { init: KEY_INIT, text: "ON-KEY" } });
    assert.deepEqual(await product.start(keyRun(2, "owner")).done, { ok: true, text: "ON-LOGIN", truncated: false, seen: "subscription" });
    const second = fake.records().slice(2);
    assert.deepEqual(
      second.map((r) => (r.argv[0] === "auth" ? "asked" : r.argv.includes("--bare") ? "key" : "login")),
      ["asked", "login"],
    );
    assert.equal(second[0]!.env.ANTHROPIC_API_KEY, undefined, "the question carries no key");
    // From then on the window knows: the next owner's run is on the login at once, nothing asked.
    assert.deepEqual(await product.start(keyRun(3, "owner")).done, { ok: true, text: "ON-LOGIN", truncated: false, seen: "subscription" });
    assert.deepEqual(fake.records().slice(4).map((r) => r.argv[0] === "auth"), [false]);
  });

  it("an empty answer on the key: once more on the key, given what is left of the offer's budget, its cost added; never when the first's cost was not said or nothing is left; an owner's run (no budget) once more with none", async () => {
    const budgetOf = (argv: string[]) => (argv.includes("--max-budget-usd") ? argv[argv.indexOf("--max-budget-usd") + 1] : null);
    const left = keySetup({ init: GOOD_INIT, bare: { init: KEY_INIT, cost: 0.125, texts: ["", "KEY-SECOND"] } });
    assert.deepEqual(await left.product.start(keyRun(1, "key", 0.5)).done, { ok: true, text: "KEY-SECOND", truncated: false, seen: "key", costUsd: 0.25 });
    const [a, b] = left.fake.records();
    assert.deepEqual([budgetOf(a!.argv), budgetOf(b!.argv)], ["0.5", "0.375"]);
    assert.ok(b!.argv.includes("--bare") && b!.env.ANTHROPIC_API_KEY === KEY);
    nowhere(left.fake.records());
    const unsaid = keySetup({ init: GOOD_INIT, bare: { init: KEY_INIT, texts: ["", "x"] } });
    assert.deepEqual(await unsaid.product.start(keyRun(1, "key", 0.5)).done, { ok: false, code: "empty_answer" });
    assert.equal(unsaid.fake.records().length, 1, "what is left of the budget cannot be told: not launched again");
    const spent = keySetup({ init: GOOD_INIT, bare: { init: KEY_INIT, cost: 0.5, texts: ["", "x"] } });
    assert.deepEqual(await spent.product.start(keyRun(1, "key", 0.5)).done, { ok: false, code: "empty_answer", costUsd: 0.5 });
    assert.equal(spent.fake.records().length, 1, "nothing left of the budget: not launched again");
    const owner = keySetup({ init: GOOD_INIT, loggedIn: false, bare: { init: KEY_INIT, texts: ["", "OWN"] } }, { loggedIn: false });
    assert.deepEqual(await owner.product.start(keyRun(1, "owner")).done, { ok: true, text: "OWN", truncated: false, seen: "key" });
    assert.deepEqual(
      launches(owner.fake).map((r) => [r.argv.includes("--bare"), budgetOf(r.argv)]),
      [
        [true, null],
        [true, null],
      ],
    );
  });

  it("whether there is a login is asked without a model call — `claude auth status --json`, no key in its environment, only `loggedIn` read", async () => {
    const { fake, product } = keySetup({ init: GOOD_INIT, loggedIn: false, bare: { init: KEY_INIT }, text: "OWN" });
    assert.equal(await product.probeLogin(), false);
    const [probe] = fake.records();
    assert.deepEqual(probe!.argv, ["auth", "status", "--json"]);
    assert.equal(probe!.env.ANTHROPIC_API_KEY, undefined);
    // (F7) In an empty folder of the run root's own — never where the window was started — and gone after.
    assert.ok(probe!.cwd.startsWith(dirname(dirname(dirname(probe!.cwd)))));
    assert.equal(basename(probe!.cwd), "w");
    assert.ok(!existsSync(dirname(probe!.cwd)), "removed after");
    assert.deepEqual(await product.start(keyRun(1, "owner")).done, { ok: true, text: "OWN", truncated: false, seen: "key" });
    const yes = keySetup({ init: GOOD_INIT, loggedIn: true });
    assert.equal(await yes.product.probeLogin(), true);
  });
});
