// THE LAUNCH BLOCK (wiring 2026-12-08 §3; review focus 1): the exact argv, env, stdin and cwd of EVERY launch of the product,
// against a FAKE `claude` that records them (tests/fixtures/fake-claude.mjs). The real binary is never run.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { after, describe, it } from "node:test";
import { ClaudeProduct } from "../src/products/claude.ts";
import { ENVELOPE_STDIN, envelope, fakeClaude, mcp, removeDir, SITE, tempDir, TOKEN } from "./helpers.ts";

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
const scrubbed = Object.fromEntries(Object.entries(PARENT).filter(([k]) => !/^(ANTHROPIC_|CLAUDE|GIT_|NODE_OPTIONS|HTTPS_PROXY|HAIYO_)/.test(k)));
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
function setup(scenario: Parameters<typeof fakeClaude>[0], o: { replyMs?: number } = {}) {
  const fake = fakeClaude(scenario);
  const root = join(tempDir("hy-root-"), "hy");
  dirs.push(fake.dir, dirname(root));
  const product = new ClaudeProduct({ binary: fake.command, root, site: SITE, model: "sonnet", env: PARENT, ...o });
  return { fake, root, product };
}
const run = (n: number) => ({ offerId: `00000000-0000-4000-8000-00000000000${n}`, runId: `10000000-0000-4000-8000-00000000000${n}`, attempt: 1, envelope: envelope(), mcp: mcp() });

describe("the launch block, every launch", () => {
  it("argv is exactly the block, env is scrubbed to the OS basics plus the fixed variables, the message goes on stdin after the init check, cwd is a fresh directory under the root — and the same on a second run", async () => {
    const { fake, root, product } = setup({ init: GOOD_INIT, text: "ANSWER-1" });
    const first = await product.start(run(1)).done;
    assert.deepEqual(first, { ok: true, text: "ANSWER-1", truncated: false });
    fake.scenario({ init: GOOD_INIT, text: "ANSWER-2" });
    const second = await product.start(run(2)).done;
    assert.deepEqual(second, { ok: true, text: "ANSWER-2", truncated: false });

    const records = fake.records();
    assert.equal(records.length, 2);
    for (const rec of records) {
      const mcpConfig = rec.argv[rec.argv.indexOf("--mcp-config") + 1]!;
      const systemPrompt = rec.argv[rec.argv.indexOf("--system-prompt-file") + 1]!;
      assert.deepEqual(rec.argv, block(mcpConfig, systemPrompt));
      assert.deepEqual(rec.env, EXPECTED_ENV);
      // The message: on stdin, written only once the init event was checked; never in argv.
      assert.equal(rec.stdinBeforeInit, false);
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
      assert.equal(basename(shim.args[0]!), "mcp-shim.ts");
      assert.equal(shim.args.length, 2);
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
    assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "run_root" });
    assert.equal(fake.records().length, 0);
  });

  it("refuses an offer whose tools are not on the paired site, or that has no envelope: nothing is started", async () => {
    const { fake, product } = setup({ init: GOOD_INIT, text: "x" });
    assert.deepEqual(await product.start({ ...run(1), mcp: mcp({ url: "https://elsewhere.example/api/mcp/run" }) }).done, { ok: false, code: "offer_incomplete" });
    assert.deepEqual(await product.start({ ...run(2), envelope: null }).done, { ok: false, code: "offer_incomplete" });
    assert.deepEqual(await product.start({ ...run(3), mcp: null }).done, { ok: false, code: "offer_incomplete" });
    assert.deepEqual(await product.start({ ...run(4), envelope: envelope({ history: null }) }).done, { ok: false, code: "offer_incomplete" });
    assert.equal(fake.records().length, 0);
  });

  it("an answer over 8 000 characters is cut there and says so (truncated), never silently", async () => {
    const long = "字".repeat(9_000);
    const { product } = setup({ init: GOOD_INIT, text: long });
    const end = await product.start(run(1)).done;
    assert.deepEqual(end, { ok: true, text: "字".repeat(8_000), truncated: true });
  });

  it("a product error is a failure (no answer is made up)", async () => {
    const { product } = setup({ init: GOOD_INIT, text: "oops", isError: true });
    assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "product_error" });
  });

  it("a missing binary is a failure of its own", async () => {
    const root = join(tempDir("hy-root-"), "hy");
    dirs.push(dirname(root));
    const product = new ClaudeProduct({ binary: { command: join(root, "no-such-claude.exe"), args: [] }, root, site: SITE, model: "sonnet", env: PARENT });
    assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "product_missing" });
    assert.equal(existsSync(root) ? readdirSync(root).length : 0, 0);
  });
});
