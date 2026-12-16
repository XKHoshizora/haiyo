// THE `init` ASSERTION (wiring 2026-12-08 §3) and THE TREE KILL, against a FAKE `claude` (the real binary is never run): unless the
// stream's `system/init` shows exactly the site's tools, exactly the shim and no memory paths, the product is killed, the run fails
// `self_check_failed`, and nothing it produced is used. The message is written at once (EXT-INITWAIT: Claude Code reads its whole stdin
// before it shows its init, so a wait for the init first was paid on every reply for nothing).
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { killTree } from "../src/proc.ts";
import { FIXED_ENV, launchEnv } from "../src/cli/claude.ts";
import { proxyHosts } from "../src/proxy.ts";
import { ClaudeProduct } from "../src/products/claude.ts";
import { alive, ENVELOPE_STDIN, envelope, fakeClaude, mcp, removeDir, SITE, tempDir, until, type FakeScenario } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));
const env = { ...process.env } as Record<string, string>;
function setup(scenario: FakeScenario, o: { replyMs?: number; killTree?: typeof killTree } = {}) {
  const fake = fakeClaude(scenario);
  const root = join(tempDir("hy-root-"), "hy");
  dirs.push(fake.dir, dirname(root));
  return { fake, product: new ClaudeProduct({ binary: fake.command, root, site: SITE, model: "sonnet", env, ...o }) };
}
const run = { offerId: "00000000-0000-4000-8000-000000000001", runId: "10000000-0000-4000-8000-000000000001", attempt: 1, envelope: envelope(), mcp: mcp() };
const TOOLS = ["mcp__haiyo__read_more", "mcp__haiyo__read_attachment"];
const SHIM = [{ name: "haiyo", status: "connected" }];

/** An init that fails the assertion: the run fails `self_check_failed` (no cost said: the message was handed over), the product killed. */
async function refused(init: FakeScenario["init"]): Promise<void> {
  const { fake, product } = setup({ init, text: "must never be produced" });
  assert.deepEqual(await product.start(run).done, { ok: false, code: "self_check_failed" });
  const [rec] = fake.records();
  assert.ok(rec, "launched");
  await until(() => !alive(rec.pid), "the product killed");
}

describe("the init assertion, every launch", () => {
  it("passes exactly the site's tools (any order) with exactly the shim and no memory paths", async () => {
    const { product } = setup({ init: { tools: [...TOOLS].reverse(), mcp_servers: SHIM, memory_paths: null }, text: "ok" });
    assert.deepEqual(await product.start(run).done, { ok: true, text: "ok", truncated: false, seen: "subscription" });
  });
  it("kills on an extra tool", () => refused({ tools: [...TOOLS, "Bash"], mcp_servers: SHIM }));
  it("kills on an extra tool of another server", () => refused({ tools: [...TOOLS, "mcp__gmail__send"], mcp_servers: SHIM }));
  it("kills on a missing tool", () => refused({ tools: [TOOLS[0]!], mcp_servers: SHIM }));
  it("kills on an extra MCP server", () => refused({ tools: TOOLS, mcp_servers: [...SHIM, { name: "claude.ai Gmail", status: "connected" }] }));
  it("kills on no MCP server", () => refused({ tools: TOOLS, mcp_servers: [] }));
  it("kills on a memory path", () => refused({ tools: TOOLS, mcp_servers: SHIM, memory_paths: { auto: "C:\\Users\\someone\\.claude\\projects\\x\\memory\\" } }));
  it("kills on an init without its fields", () => refused({} as never));
  it("kills when the stream has no init at all — its answer, after the message was written, is never used", async () => {
    // A build that shows no init before its stdin closes cannot be told from one that reads its prompt first (review #10): after the
    // wait the message is written; what holds is that nothing it produces without a passing init is used.
    const { fake, product } = setup({ init: null, text: "must never be used" }, { replyMs: 10_000 });
    assert.deepEqual(await product.start(run).done, { ok: false, code: "self_check_failed" });
    assert.equal(fake.records()[0]!.stdin, ENVELOPE_STDIN);
  });
  it("a build whose init comes only after its stdin closed (Claude Code's own order): the message is written AT ONCE — no wait paid per reply — the init then checked, the answer used (EXT-INITWAIT, review #10)", async () => {
    const { fake, product } = setup({ init: { tools: TOOLS, mcp_servers: SHIM }, initAfterStdin: true, text: "ok after stdin" });
    assert.deepEqual(await product.start(run).done, { ok: true, text: "ok after stdin", truncated: false, seen: "subscription" });
    const rec = fake.records()[0]!;
    assert.equal(rec.stdin, ENVELOPE_STDIN);
    // The fake looks at its stdin 150 ms after it started: the message is already there (a wait for the init would still be running).
    assert.equal(rec.stdinBeforeInit, true);
  });
  it("a build that shows its init first gets its message at once as well; its init is still checked before anything it produces is used", async () => {
    const { fake, product } = setup({ init: { tools: TOOLS, mcp_servers: SHIM }, text: "ok init first" });
    assert.deepEqual(await product.start(run).done, { ok: true, text: "ok init first", truncated: false, seen: "subscription" });
    assert.equal(fake.records()[0]!.stdinBeforeInit, true);
  });
  it("a product that could not be started at all said nothing was spent (it never got the message)", async () => {
    const none = tempDir("hy-none-");
    const top = tempDir("hy-root-");
    dirs.push(none, top);
    const product = new ClaudeProduct({ binary: { command: join(none, "no-such-claude.exe"), args: [] }, root: join(top, "hy"), site: SITE, model: "sonnet", env });
    assert.deepEqual(await product.start(run).done, { ok: false, code: "product_missing", costUsd: 0 });
  });
  it("a build whose init comes only after its stdin closed and FAILS the assertion: killed, its answer never used (review #10)", async () => {
    for (const init of [{ tools: [...TOOLS, "Bash"], mcp_servers: SHIM }, { tools: TOOLS, mcp_servers: [...SHIM, { name: "claude.ai Gmail" }] }]) {
      const { fake, product } = setup({ init, initAfterStdin: true, text: "must never be used" });
      assert.deepEqual(await product.start(run).done, { ok: false, code: "self_check_failed" });
      const rec = fake.records()[0]!;
      await until(() => !alive(rec.pid), "the product killed");
    }
  });
  it("kills when the model calls a tool that is not the site's (defence in depth after init)", async () => {
    const { product } = setup({ init: { tools: TOOLS, mcp_servers: SHIM }, text: "x", toolUse: "Bash" });
    assert.deepEqual(await product.start(run).done, { ok: false, code: "self_check_failed" });
  });
});

describe("the tree kill", () => {
  it("on cancel: the product and the process it started are both gone; the run ends cancelled", async () => {
    const { fake, product } = setup({ init: { tools: TOOLS, mcp_servers: SHIM }, hang: true, child: true });
    const h = product.start(run);
    await until(() => fake.records()[0]?.childPid != null && fake.records()[0]?.stdin !== null, "running, its child started");
    const rec = fake.records()[0]!;
    assert.ok(alive(rec.pid) && alive(rec.childPid!));
    h.kill("cancel");
    assert.deepEqual(await h.done, { ok: false, code: "cancelled" });
    await until(() => !alive(rec.pid) && !alive(rec.childPid!), "the whole tree gone");
  });

  it("on timeout: the same, and the run fails timeout", async () => {
    const { fake, product } = setup({ init: { tools: TOOLS, mcp_servers: SHIM }, hang: true, child: true }, { replyMs: 1_500 });
    const h = product.start(run);
    assert.deepEqual(await h.done, { ok: false, code: "timeout" });
    const rec = fake.records()[0]!;
    assert.ok(rec.childPid !== null);
    await until(() => !alive(rec.pid) && !alive(rec.childPid!), "the whole tree gone");
  });

  it("a tree that could not be seen gone ends the run kill_failed — never a quiet cancelled (review #13)", async () => {
    const { fake, product } = setup({ init: { tools: TOOLS, mcp_servers: SHIM }, hang: true, child: true }, {
      // The real kill (nothing is left behind), reported as not confirmed.
      killTree: async (c) => (await killTree(c), false),
    });
    const h = product.start(run);
    await until(() => fake.records()[0]?.childPid != null && fake.records()[0]?.stdin !== null, "running, its child started");
    const rec = fake.records()[0]!;
    h.kill("cancel");
    assert.deepEqual(await h.done, { ok: false, code: "kill_failed" });
    await until(() => !alive(rec.pid) && !alive(rec.childPid!), "the whole tree gone");
  });

  it("killing twice, or after the end, is harmless", async () => {
    const { product } = setup({ init: { tools: TOOLS, mcp_servers: SHIM }, text: "done" });
    const h = product.start(run);
    assert.deepEqual(await h.done, { ok: true, text: "done", truncated: false, seen: "subscription" });
    h.kill("cancel");
    h.kill("cancel");
  });
});

describe("the way out to the network is the owner's own", () => {
  it("a proxy the owner's window names goes with every launch (theirs works there, so this one must too), by every usual spelling — and nothing else that would send the product elsewhere", () => {
    const parent = {
      HTTPS_PROXY: "http://127.0.0.1:7890",
      HTTP_PROXY: "http://127.0.0.1:7890",
      ALL_PROXY: "socks5://127.0.0.1:7890",
      NO_PROXY: "localhost",
      ANTHROPIC_BASE_URL: "https://elsewhere.example",
      NODE_EXTRA_CA_CERTS: "/tmp/ca.pem",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
    };
    const lower = Object.fromEntries(Object.entries(parent).map(([k, v]) => [k.toLowerCase(), v]));
    const proxies = { HTTPS_PROXY: parent.HTTPS_PROXY, HTTP_PROXY: parent.HTTP_PROXY, ALL_PROXY: parent.ALL_PROXY, NO_PROXY: parent.NO_PROXY };
    for (const platform of ["win32", "darwin", "linux"] as const) {
      assert.deepEqual(launchEnv(parent, platform), { ...proxies, ...FIXED_ENV }, platform);
      assert.deepEqual(launchEnv(lower, platform), { ...Object.fromEntries(Object.entries(proxies).map(([k, v]) => [k.toLowerCase(), v])), ...FIXED_ENV }, platform);
    }
  });

  it("the window can say where that proxy is — its host and port alone, never the name or password its address carries, nor its path; an address it cannot read as such", () => {
    const parent = {
      HTTPS_PROXY: "http://someone:s3cret-pass@proxy.corp.example:3128/path?x=1",
      http_proxy: "127.0.0.1:7890",
      ALL_PROXY: "socks5://127.0.0.1:7890",
      NO_PROXY: "localhost",
      Https_Proxy: "http://[::",
    };
    assert.deepEqual(proxyHosts(parent, "win32"), ["proxy.corp.example:3128", "127.0.0.1:7890", null]);
    // Elsewhere a name counts in either of its usual spellings only (as a launch keeps it).
    assert.deepEqual(proxyHosts(parent, "linux"), ["proxy.corp.example:3128", "127.0.0.1:7890"]);
    assert.deepEqual(proxyHosts({ NO_PROXY: "localhost", PATH: "/bin" }, "linux"), []);
    assert.ok(!JSON.stringify(proxyHosts(parent, "win32")).includes("s3cret") && !JSON.stringify(proxyHosts(parent, "win32")).includes("someone"));
  });
});
