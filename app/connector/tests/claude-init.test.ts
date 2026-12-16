// THE `init` ASSERTION (wiring 2026-12-08 §3), THE PROOF BEFORE ANY MESSAGE (review BLOCK 1, 2026-12-16) and THE TREE KILL, against a FAKE
// `claude` (the real binary is never run): unless the stream's `system/init` shows exactly the site's tools, exactly the shim and no memory
// paths, the product is killed, the run fails `self_check_failed`, and nothing it produced is used. Claude Code reads its whole stdin before it
// shows its init (EXT-INITWAIT), so the first launch of an executable with its arguments is a PROBE — our own neutral text and line, nothing
// of the run — and only a combination it proved is given a run's words; those launches get them at once, their init still checked.
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { killTree } from "../src/proc.ts";
import { FIXED_ENV, launchEnv } from "../src/cli/claude.ts";
import { proxyHosts } from "../src/proxy.ts";
import { ClaudeProduct, PROBE_LINE, PROBE_SYSTEM } from "../src/products/claude.ts";
import { appendFileSync } from "node:fs";
import { alive, ENVELOPE_STDIN, envelope, fakeClaude, mcp, removeDir, SITE, tempDir, until, type FakeScenario } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));
const env = { ...process.env } as Record<string, string>;
function setup(scenario: FakeScenario, o: { replyMs?: number; killTree?: typeof killTree } = {}) {
  const fake = fakeClaude(scenario);
  return { fake, product: productOf(fake, o) };
}
/** A product (another window's, as it were: a fresh run root) on the same fake — the same executable, so whatever it proved stands. */
function productOf(fake: ReturnType<typeof fakeClaude>, o: { replyMs?: number; killTree?: typeof killTree } = {}): ClaudeProduct {
  const root = join(tempDir("hy-root-"), "hy");
  dirs.push(fake.dir, dirname(root));
  return new ClaudeProduct({ binary: fake.command, root, site: SITE, model: "sonnet", env, ...o });
}
const run = { offerId: "00000000-0000-4000-8000-000000000001", runId: "10000000-0000-4000-8000-000000000001", attempt: 1, envelope: envelope(), mcp: mcp() };
const TOOLS = ["mcp__haiyo__read_more", "mcp__haiyo__read_attachment"];
const SHIM = [{ name: "haiyo", status: "connected" }];

/** Nothing of the run in what a process was given: not its words, not its system text. */
function untouched(recs: ReturnType<ReturnType<typeof fakeClaude>["probes"]>): void {
  for (const rec of recs) {
    for (const word of ["OWNER-", "AGENT-1", "SYSTEM-TEXT"]) {
      assert.ok(!(rec.stdin ?? "").includes(word) && !(rec.systemPrompt ?? "").includes(word) && !rec.argv.some((a) => a.includes(word)), `${word} given to a process`);
    }
  }
}

/**
 * An init that fails the assertion: the PROBE finds it (review BLOCK 1) — the run fails `self_check_failed` at no cost (no process ever had
 * its words: there is no launch at all), the probe was given only our own text and line, and it is killed.
 */
async function refused(init: FakeScenario["init"], o: Partial<FakeScenario> = {}): Promise<void> {
  const { fake, product } = setup({ init, text: "must never be produced", ...o });
  assert.deepEqual(await product.start(run).done, { ok: false, code: "self_check_failed", costUsd: 0 });
  assert.deepEqual(fake.records(), [], "nothing was launched with the run");
  const [probe, more] = fake.probes();
  assert.ok(probe, "probed");
  assert.equal(more, undefined, "once");
  assert.equal(probe.systemPrompt, PROBE_SYSTEM);
  untouched(fake.probes());
  await until(() => !alive(probe.pid), "the probe killed");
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
  it("refuses a build whose stream has no init at all — found by the probe, so it is never given the run", () => refused(null));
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
  it("a build whose init comes only after its stdin closed and FAILS the assertion: found by the probe — its stdin our own line alone — never given the run (review #10, BLOCK 1)", async () => {
    for (const init of [{ tools: [...TOOLS, "Bash"], mcp_servers: SHIM }, { tools: TOOLS, mcp_servers: [...SHIM, { name: "claude.ai Gmail" }] }]) {
      await refused(init, { initAfterStdin: true });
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
    // (Proven first, by a window with time to spare: the run below is the launch's own, its reply time not spent on a probe.)
    const { fake, product: proving } = setup({ init: { tools: TOOLS, mcp_servers: SHIM }, text: "proven" });
    assert.equal((await proving.start(run).done).ok, true);
    fake.scenario({ init: { tools: TOOLS, mcp_servers: SHIM }, hang: true, child: true });
    const h = productOf(fake, { replyMs: 1_500 }).start(run);
    assert.deepEqual(await h.done, { ok: false, code: "timeout" });
    const rec = fake.records()[1]!;
    assert.ok(rec.childPid !== null);
    await until(() => !alive(rec.pid) && !alive(rec.childPid!), "the whole tree gone");
  });

  it("a tree that could not be seen gone ends the run kill_failed — never a quiet cancelled (review #13)", async () => {
    const { fake, product: proving } = setup({ init: { tools: TOOLS, mcp_servers: SHIM }, text: "proven" });
    assert.equal((await proving.start(run).done).ok, true);
    fake.scenario({ init: { tools: TOOLS, mcp_servers: SHIM }, hang: true, child: true });
    // The real kill (nothing is left behind), reported as not confirmed.
    const product = productOf(fake, { killTree: async (c) => (await killTree(c), false) });
    const h = product.start(run);
    await until(() => fake.records()[1]?.childPid != null && fake.records()[1]?.stdin !== null, "running, its child started");
    const rec = fake.records()[1]!;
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

describe("the proof before any message (review BLOCK 1: words of other people never reach a product process before its confinement is proven)", () => {
  const GOOD = { tools: TOOLS, mcp_servers: SHIM };
  const kinds = (fake: ReturnType<typeof fakeClaude>) => [...fake.probes().map(() => "probe"), ...fake.records().map(() => "launch")];

  it("the first launch of an executable with its arguments is a probe: the same program, block and environment, our own neutral text and line, killed at its init; then the run's own launch", async () => {
    const { fake, product } = setup({ init: GOOD, text: "ok" });
    assert.deepEqual(await product.start(run).done, { ok: true, text: "ok", truncated: false, seen: "subscription" });
    const [probe] = fake.probes();
    const [launch] = fake.records();
    assert.ok(probe && launch);
    assert.equal(probe.stdin, PROBE_LINE);
    assert.equal(probe.systemPrompt, PROBE_SYSTEM);
    untouched([probe]);
    // Everything but its system text is the launch's own: the block, the MCP config naming the shim, the environment.
    const at = (a: string[]) => a.indexOf("--system-prompt-file") + 1;
    assert.deepEqual(probe.argv.filter((_, i) => i !== at(probe.argv)), launch.argv.filter((_, i) => i !== at(launch.argv)));
    assert.deepEqual(probe.env, launch.env);
    assert.equal(launch.stdin, ENVELOPE_STDIN);
    await until(() => !alive(probe.pid), "the probe killed");
  });

  it("proven once for this window: the next run of the same executable and arguments gets its message at once, with no probe", async () => {
    const { fake, product } = setup({ init: GOOD, text: "ok" });
    await product.start(run).done;
    assert.deepEqual(await product.start(run).done, { ok: true, text: "ok", truncated: false, seen: "subscription" });
    assert.deepEqual(kinds(fake), ["probe", "launch", "launch"]);
  });

  it("a changed executable is proven again (the product updated itself), and so are other tools", async () => {
    const { fake, product } = setup({ init: GOOD, text: "ok" });
    await product.start(run).done;
    appendFileSync(fake.command.args[0]!, "\n// a newer version\n");
    await product.start(run).done;
    assert.deepEqual(kinds(fake), ["probe", "probe", "launch", "launch"]);
    fake.scenario({ init: { tools: [TOOLS[0]!], mcp_servers: SHIM }, text: "fewer" });
    assert.deepEqual(await product.start({ ...run, mcp: mcp({ tools: ["read_more"] }) }).done, { ok: true, text: "fewer", truncated: false, seen: "subscription" });
    assert.equal(fake.probes().length, 3);
  });

  it("a proven combination whose launch then fails its init is killed, its answer never used — and the proof is forgotten: the next run is probed again and refused before it is given anything", async () => {
    const { fake, product } = setup({ init: GOOD, text: "ok" });
    await product.start(run).done;
    fake.scenario({ init: { tools: [...TOOLS, "Bash"], mcp_servers: SHIM }, text: "must never be used" });
    // (No cost said: that launch had been given the message — the one case left, said so in the window.)
    assert.deepEqual(await product.start(run).done, { ok: false, code: "self_check_failed" });
    assert.deepEqual(await product.start(run).done, { ok: false, code: "self_check_failed", costUsd: 0 });
    assert.deepEqual(kinds(fake), ["probe", "probe", "launch", "launch"]);
  });

  it("a probe whose processes could not be seen gone ends the run kill_failed, and nothing is launched", async () => {
    const { fake, product } = setup({ init: GOOD, text: "x" }, { killTree: async (c) => (await killTree(c), false) });
    assert.deepEqual(await product.start(run).done, { ok: false, code: "kill_failed" });
    assert.deepEqual(kinds(fake), ["probe"]);
  });

  it("a run cancelled while its probe runs is never launched", async () => {
    const { fake, product } = setup({ init: null, hang: true });
    const h = product.start(run);
    await until(() => fake.probes().length === 1, "probing");
    h.kill("cancel");
    assert.deepEqual(await h.done, { ok: false, code: "cancelled", costUsd: 0 });
    assert.deepEqual(fake.records(), []);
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
