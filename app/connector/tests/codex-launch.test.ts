// CODEX AS A PRODUCT (E2: .superpowers/sdd/2026-11-22-polish/ext-exp-E2-codex.md): the exact argv, env, stdin and cwd of EVERY process a
// run starts — the login read-back, the bundled catalog, the tool self-check, the launch — against a FAKE `codex` that records them
// (tests/fixtures/fake-codex.mjs). The real binary is never run.
import assert from "node:assert/strict";
import { spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { after, describe, it } from "node:test";
import {
  CODEX_FUNCTIONS,
  CODEX_OWN_TOOLS,
  deferredNamespaces,
  EXEC_ONLY,
  findCodex,
  MODELS_ARGS,
  namespacesHold,
  printHolds,
  productCatalog,
  promptInputArgs,
  promptTools,
  toolsHold,
  type CodexBlock,
} from "../src/cli/codex.ts";
import { ConnectorClient, type Clock } from "../src/protocol/client.ts";
import type { WsSocket } from "../src/protocol/ws.ts";
import { CODEX_SLOTS, CodexProduct, codexHome } from "../src/products/codex.ts";
import { EMPTY_REMINDER } from "../src/products/product.ts";
import { fakeCodex, kindOf, startedAfterExit, type CodexRecord, type CodexScenario } from "./codex-helpers.ts";
import { alive, ENVELOPE_STDIN, envelope, killFakeTree, mcp, removeDir, SITE, tempDir, TOKEN, until } from "./helpers.ts";

const win = process.platform === "win32";
/** A parent environment full of what must never reach the product: keys, tokens, endpoints, another home, a git dir, node options. */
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
  OPENAI_API_KEY: "sk-never-parent",
  CODEX_API_KEY: "sk-never-parent-codex",
  CODEX_ACCESS_TOKEN: "never",
  OPENAI_BASE_URL: "https://evil.example/v1",
  CODEX_HOME: "/somewhere/else",
  ANTHROPIC_API_KEY: "sk-ant-never",
  CLAUDE_CODE_OAUTH_TOKEN: "never",
  GIT_DIR: "/repo/.git",
  NODE_OPTIONS: "--require /tmp/evil.js",
  HTTPS_PROXY: "http://proxy.example:8080",
  HAIYO_RUN_TOKEN: TOKEN,
};
/** libuv adds what it requires of every child on Windows from the connector's own environment (as tests/claude-launch.test.ts says). */
const LIBUV_ADDS = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"];
const scrubbed = Object.fromEntries(Object.entries(PARENT).filter(([k]) => !/^(OPENAI_|CODEX_|ANTHROPIC_|CLAUDE|GIT_|NODE_OPTIONS|HAIYO_)/.test(k)));
const libuv = win
  ? Object.fromEntries(
      LIBUV_ADDS.filter((v) => !Object.keys(scrubbed).some((k) => k.toUpperCase() === v)).flatMap((v) => {
        const own = Object.entries(process.env).find(([k]) => k.toUpperCase() === v);
        return own && own[1] !== undefined ? [[own[0], own[1]]] : [];
      }),
    )
  : {};
/** What every process of a run gets: the OS basics of PARENT and the home it runs in — nothing else (the key launch adds its key). */
const envWith = (home: string, key?: string): Record<string, string> => ({ ...scrubbed, ...libuv, CODEX_HOME: home, ...(key !== undefined ? { CODEX_API_KEY: key } : {}) });

const FEATURES_OFF = [
  "shell_tool",
  "unified_exec",
  "view_image",
  "apps",
  "plugins",
  "remote_plugin",
  "multi_agent",
  "memories",
  "hooks",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "in_app_browser",
  "image_generation",
  "tool_suggest",
  "skill_search",
  "skill_mcp_dependency_install",
  "goals",
  "sleep_tool",
];
/** What only the launch is given: `debug prompt-input` refuses both (real-machine check C2, 2026-12-10, codex-cli 0.174.0: exit 2). */
const EXEC_ONLY_FLAGS = ["--ignore-user-config", "--ignore-rules"];
/** THE CONFIG of every launch and its self-check, written out by hand from E2's "Recommended launch lines" (not built by the code under test). */
const config = (o: { launch: "subscription" | "key"; catalog: string; instructions: string; shimArgs: string[]; sqlite: string; log: string; model?: string }): string[] => [
  "-c",
  'sandbox_mode="read-only"',
  "-c",
  'approval_policy="never"',
  "-c",
  `forced_login_method="${o.launch === "key" ? "api" : "chatgpt"}"`,
  ...(o.model !== undefined ? ["-c", `model="${o.model}"`] : []),
  "-c",
  `model_catalog_json=${JSON.stringify(o.catalog)}`,
  "-c",
  `model_instructions_file=${JSON.stringify(o.instructions)}`,
  "-c",
  "include_permissions_instructions=false",
  "-c",
  "include_apps_instructions=false",
  "-c",
  "include_environment_context=false",
  "-c",
  "include_collaboration_mode_instructions=false",
  "-c",
  "project_doc_max_bytes=0",
  "-c",
  "skills.bundled.enabled=false",
  "-c",
  "skills.include_instructions=false",
  "-c",
  'web_search="disabled"',
  "-c",
  'history.persistence="none"',
  "-c",
  "mcp_servers={}",
  "-c",
  `mcp_servers.haiyo.command=${JSON.stringify(process.execPath)}`,
  "-c",
  `mcp_servers.haiyo.args=[${o.shimArgs.map((a) => JSON.stringify(a)).join(",")}]`,
  "-c",
  'mcp_servers.haiyo.enabled_tools=["read_more","read_attachment"]',
  "-c",
  'mcp_servers.haiyo.default_tools_approval_mode="approve"',
  "-c",
  "mcp_servers.haiyo.required=true",
  "-c",
  `sqlite_home=${JSON.stringify(o.sqlite)}`,
  "-c",
  `log_dir=${JSON.stringify(o.log)}`,
  ...FEATURES_OFF.flatMap((f) => ["--disable", f]),
];
/** The raw value of `-c key=…` in a recorded argv. */
const raw = (argv: string[], key: string): string => {
  const at = argv.findIndex((a, i) => argv[i - 1] === "-c" && a.startsWith(`${key}=`));
  assert.ok(at >= 0, `-c ${key}`);
  return argv[at]!.slice(key.length + 1);
};
const str = (argv: string[], key: string): string => JSON.parse(raw(argv, key)) as string;

/** Codex's own four functions as the real print groups them under `functions` (C2); `tool_search` is beside them. */
const OWN_FUNCTIONS: Array<Record<string, unknown>> = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", "request_user_input"].map((name) => ({ type: "function", name, description: "" }));
/**
 * A `debug prompt-input` print in the shape codex-cli 0.174.0 printed it (real-machine check C2, 2026-12-10), written out by hand: the
 * `additional_tools` item (plus `item`'s fields) — `functions` (default Codex's own four; plus `ns`'s fields), the search (default the one
 * `{"type":"tool_search"}`), then `more` — the instructions, the deferred namespaces' message (default the shim's; [] — no such message), the
 * prompt, then `extra` items.
 */
const realPrint = (
  o: { functions?: unknown[]; search?: unknown[]; more?: unknown[]; deferred?: string[]; ns?: Record<string, unknown>; item?: Record<string, unknown>; extra?: unknown[] } = {},
): string => {
  const deferred = o.deferred ?? ["mcp__haiyo"];
  const text = (role: string, t: string) => ({ type: "message", role, content: [{ type: "input_text", text: t }] });
  const tools = [{ type: "namespace", name: "functions", description: "", tools: o.functions ?? OWN_FUNCTIONS, ...o.ns }, ...(o.search ?? [{ type: "tool_search" }]), ...(o.more ?? [])];
  return JSON.stringify([
    { type: "additional_tools", id: "x", role: "developer", tools, ...o.item },
    text("developer", "SYSTEM-TEXT persona and notes"),
    ...(deferred.length > 0 ? [text("developer", `<tools>\nDeferred tool namespaces:\n${deferred.map((d) => `- ${d}\n`).join("")}</tools>`)] : []),
    text("user", "ping"),
    ...(o.extra ?? []),
  ]);
};

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));
/** A root, and the product's own home in it holding a login (as the owner's one `codex login` there leaves it: synthetic). */
function setup(scenario: CodexScenario, o: { replyMs?: number; apiKey?: string | null; loggedIn?: boolean; killTree?: typeof killFakeTree; model?: string | null; effort?: string } = {}) {
  const fake = fakeCodex(scenario);
  const root = join(tempDir("hy-root-"), "hy");
  dirs.push(fake.dir, dirname(root));
  if (o.loggedIn !== false) {
    mkdirSync(codexHome(root), { recursive: true });
    writeFileSync(join(codexHome(root), "auth.json"), '{"synthetic":true}');
  }
  const product = new CodexProduct({
    binary: fake.command,
    root,
    site: SITE,
    env: PARENT,
    ...(o.replyMs !== undefined ? { replyMs: o.replyMs } : {}),
    ...(o.apiKey !== undefined ? { apiKey: o.apiKey } : {}),
    killTree: o.killTree ?? killFakeTree,
    ...(o.model !== undefined ? { model: o.model } : {}),
    ...(o.effort !== undefined ? { effort: o.effort } : {}),
  });
  return { fake, root, product };
}
const run = (n: number, over: Record<string, unknown> = {}) => ({
  offerId: `00000000-0000-4000-8000-00000000000${n}`,
  runId: `10000000-0000-4000-8000-00000000000${n}`,
  attempt: 1,
  envelope: envelope(),
  mcp: mcp(),
  ...over,
});
const kinds = (recs: CodexRecord[]) => recs.map(kindOf);
const execOf = (recs: CodexRecord[]) => recs.find((r) => kindOf(r) === "exec");

describe("the Codex launch, every run", () => {
  it("login read-back, bundled catalog, tool self-check, then the launch: each argv exactly the block, the env scrubbed with the product's own home, one fresh cwd, the message on stdin only — and the same on a second run", async () => {
    const { fake, root, product } = setup({ text: "ANSWER-1" });
    assert.deepEqual(await product.start(run(1)).done, { ok: true, text: "ANSWER-1", truncated: false, seen: "subscription" });
    fake.scenario({ text: "ANSWER-2" });
    assert.deepEqual(await product.start(run(2)).done, { ok: true, text: "ANSWER-2", truncated: false, seen: "subscription" });

    const recs = fake.records();
    assert.deepEqual(kinds(recs), ["login status", "debug models", "debug prompt-input", "exec", "login status", "debug models", "debug prompt-input", "exec"]);
    const home = codexHome(root);
    for (const [i, first] of [
      [0, true],
      [4, false],
    ] as const) {
      const [login, models, probe, exec] = recs.slice(i, i + 4) as [CodexRecord, CodexRecord, CodexRecord, CodexRecord];
      assert.deepEqual(login.argv, ["login", "status", "-c", 'forced_login_method="chatgpt"']);
      assert.deepEqual(models.argv, ["debug", "models", "--bundled"]);
      const catalog = str(exec.argv, "model_catalog_json");
      const instructions = str(exec.argv, "model_instructions_file");
      const shimArgs = JSON.parse(raw(exec.argv, "mcp_servers.haiyo.args")) as string[];
      const block = config({ launch: "subscription", catalog, instructions, shimArgs, sqlite: join(home, "sqlite"), log: join(dirname(instructions), "log") });
      assert.deepEqual(probe.argv, ["debug", "prompt-input", ...block, "ping"]);
      assert.deepEqual(exec.argv, ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", ...EXEC_ONLY_FLAGS, ...block, "-"]);
      // One cwd for all four: a fresh, empty directory under the root, named by random hex; the run's files beside it, not in it.
      for (const r of [login, models, probe, exec]) {
        assert.equal(r.cwd, exec.cwd);
        assert.deepEqual(r.env, envWith(home));
      }
      assert.ok(exec.cwd.startsWith(root + sep));
      assert.match(basename(dirname(exec.cwd)), /^[0-9a-f]{16}$/);
      assert.equal(basename(exec.cwd), "w");
      assert.equal(dirname(catalog), dirname(instructions));
      assert.notEqual(dirname(catalog), exec.cwd);
      // The shim: this node, the shim's script and the relay's address — no token.
      assert.deepEqual([basename(shimArgs[0]!), shimArgs[1]], ["haiyo-connect.mjs", "--mcp-shim"]);
      assert.equal(shimArgs.length, 3);
      // The message: on the launch's stdin, nowhere else; the system text in the instructions file, never on a command line.
      assert.equal(exec.stdin, ENVELOPE_STDIN);
      assert.equal(exec.instructions, "SYSTEM-TEXT persona and notes");
      assert.equal(probe.instructions, "SYSTEM-TEXT persona and notes");
      for (const r of [login, models, probe, exec]) {
        assert.ok(!r.argv.some((a) => a.includes("OWNER-") || a.includes("SYSTEM-TEXT") || a.includes(TOKEN)));
        if (r !== exec) assert.equal(r.stdin, null, "no helper is given the message");
      }
      // The catalog the launch named: every bundled model, code mode, sub-agents and apply_patch removed (E2 Q2), the rest kept.
      const cat = JSON.parse(exec.catalog!) as { models: Array<Record<string, unknown>> };
      assert.deepEqual(
        cat.models.map((m) => m.slug),
        ["gpt-6.2-sol", "gpt-6-luna"],
      );
      for (const m of cat.models) {
        assert.ok(!("tool_mode" in m) && !("multi_agent_version" in m) && !("multi_agent_reasoning_effort" in m));
        assert.equal(m.apply_patch_tool_type, null);
        assert.deepEqual(m.experimental_supported_tools, []);
        assert.equal(m.include_apply_patch_usage_instructions, false);
        assert.equal(m.include_plan_usage_instructions, false);
        assert.equal(m.include_collaboration_usage_instructions, false);
        assert.equal(m.service_tier, "priority");
      }
      if (!first) assert.notEqual(exec.cwd, recs[3]!.cwd);
    }
    // Nothing of a run is left: only the product's own home stays.
    assert.deepEqual(readdirSync(root), [basename(home)]);
  });

  it("a model and a reasoning effort, when given, are passed right after who pays; otherwise none (the product's own defaults)", async () => {
    const { fake, product } = setup({ text: "x" }, { model: "gpt-6-luna", effort: "low" });
    assert.equal((await product.start(run(1)).done).ok, true);
    const argv = execOf(fake.records())!.argv;
    const at = argv.indexOf('forced_login_method="chatgpt"');
    assert.deepEqual(argv.slice(at + 1, at + 5), ["-c", 'model="gpt-6-luna"', "-c", 'model_reasoning_effort="low"']);
    const plain = setup({ text: "x" });
    assert.equal((await plain.product.start(run(1)).done).ok, true);
    assert.ok(!execOf(plain.fake.records())!.argv.some((a) => a.startsWith("model=") || a.startsWith("model_reasoning_effort=")));
  });

  it("an answer over 8 000 characters is cut there and says so; a site tool call is fine", async () => {
    const { product } = setup({ text: "字".repeat(9_000), toolCall: { server: "haiyo", tool: "read_more" } });
    assert.deepEqual(await product.start(run(1)).done, { ok: true, text: "字".repeat(8_000), truncated: true, seen: "subscription" });
  });

  it("refuses an offer it cannot run as given, a root inside a git work tree, a binary that is not there: nothing of Codex is started", async () => {
    const { fake, product } = setup({ text: "x" });
    assert.deepEqual(await product.start(run(1, { mcp: mcp({ url: "https://elsewhere.example/api/mcp/run" }) })).done, { ok: false, code: "offer_incomplete", costUsd: 0 });
    assert.deepEqual(await product.start(run(2, { envelope: null })).done, { ok: false, code: "offer_incomplete", costUsd: 0 });
    assert.deepEqual(await product.start(run(3, { envelope: envelope({ history: null }) })).done, { ok: false, code: "offer_incomplete", costUsd: 0 });
    assert.deepEqual(await product.start(run(4, { mcp: mcp({ tools: ["read_more", "Bash(*)"] }) })).done, { ok: false, code: "offer_incomplete", costUsd: 0 });
    assert.equal(fake.records().length, 0);

    const repo = tempDir("hy-repo-");
    dirs.push(repo);
    mkdirSync(join(repo, ".git"));
    const inGit = new CodexProduct({ binary: fake.command, root: join(repo, "deep", "hy"), site: SITE, env: PARENT });
    assert.deepEqual(await inGit.start(run(1)).done, { ok: false, code: "run_root", costUsd: 0 });
    assert.equal(fake.records().length, 0);

    const root = join(tempDir("hy-root-"), "hy");
    dirs.push(dirname(root));
    const missing = new CodexProduct({ binary: { command: join(root, "no-such-codex.exe"), args: [] }, root, site: SITE, env: PARENT });
    assert.deepEqual(await missing.start(run(1)).done, { ok: false, code: "product_missing", costUsd: 0 });
  });

  it("a failed turn is a failure, no answer made up", async () => {
    const { product } = setup({ fail: true });
    assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "product_error" });
  });
});

describe("an empty answer is not an answer (found live 2026-12-11: Codex in a group, an agent message of no text)", () => {
  const FOUR = ["login status", "debug models", "debug prompt-input", "exec"];
  it("empty, then text: the whole launch ONCE more in the same run — read-back, catalog, self-check, exec, the same block and folder — the message reminded at its end; the second answer is the run's", async () => {
    const { fake, root, product } = setup({ texts: ["", "SECOND-TRY"] });
    assert.deepEqual(await product.start(run(1)).done, { ok: true, text: "SECOND-TRY", truncated: false, seen: "subscription" });
    const recs = fake.records();
    assert.deepEqual(kinds(recs), [...FOUR, ...FOUR], "the second launch passes the self-check as any launch does");
    const [first, second] = recs.filter((r) => kindOf(r) === "exec") as [CodexRecord, CodexRecord];
    assert.equal(first.stdin, ENVELOPE_STDIN);
    assert.equal(second.stdin, `${ENVELOPE_STDIN}\n${EMPTY_REMINDER}\n`, "the run's message, then the reminder as its last line");
    assert.deepEqual(second.argv, first.argv, "the same block: the run's own catalog, instructions, shim");
    assert.equal(second.cwd, first.cwd);
    assert.deepEqual(second.env, envWith(codexHome(root)));
    assert.equal(second.instructions, "SYSTEM-TEXT persona and notes", "the reminder is in the message, never the instructions");
    assert.deepEqual(readdirSync(root), ["codex"]);
  });

  it("empty twice — white space alone, or no agent message at all — the run fails empty_answer after two launches; nothing more is launched", async () => {
    for (const scenario of [{ texts: ["", ""] }, { texts: [" \n\t", "　 "] }, { silent: true }] satisfies CodexScenario[]) {
      const { fake, product } = setup(scenario);
      assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "empty_answer" });
      assert.deepEqual(kinds(fake.records()), [...FOUR, ...FOUR]);
    }
  });

  it("a run cancelled during its first launch is never launched again", async () => {
    const { fake, product } = setup({ texts: ["", "x"], slowMs: 5_000 });
    const h = product.start(run(1));
    await until(() => execOf(fake.records())?.stdin != null, "the launch has the message");
    h.kill("cancel");
    assert.deepEqual(await h.done, { ok: false, code: "cancelled" });
    assert.deepEqual(kinds(fake.records()), FOUR);
  });

  it("never once more on a key (Codex says no cost: what is left of the offer's budget cannot be told) — the run fails empty_answer", async () => {
    const { fake, product } = setup({ texts: ["", "x"], key: KEY }, { apiKey: KEY });
    assert.deepEqual(await product.start(run(1, { billing: "key", budgetUsd: 0.2 })).done, { ok: false, code: "empty_answer" });
    assert.deepEqual(kinds(fake.records()), ["debug models", "debug prompt-input", "exec"]);
  });

  it("the one slot is the run's through both launches: a run waiting for it starts only once the second launch has ended", async () => {
    const { fake, product } = setup({ texts: ["", "SECOND", "OTHER"] });
    const a = product.start(run(1));
    const b = product.start(run(2));
    assert.equal(((await a.done) as { text: string }).text, "SECOND");
    assert.equal(((await b.done) as { text: string }).text, "OTHER");
    const recs = fake.records();
    assert.equal(recs.length, 12);
    assert.ok(startedAfterExit(recs[7]!, recs[8]!), "the second run's first process started after the first run's second launch had exited");
  });
});

describe("the tool self-check (E2 residual risk 1): the launch's own flags through `debug prompt-input`, before any message", () => {
  async function refused(scenario: CodexScenario): Promise<void> {
    const { fake, root, product } = setup(scenario);
    assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "self_check_failed", costUsd: 0 });
    const recs = fake.records();
    assert.equal(execOf(recs), undefined, "never launched");
    assert.ok(recs.every((r) => r.stdin === null), "the message went to no process");
    assert.deepEqual(readdirSync(root), ["codex"]);
  }
  it("refuses a tool beyond the measured set (a shell)", () => refused({ extraTool: "exec_command" }));
  it("refuses a tool of a code-mode build", () => refused({ extraTool: "exec" }));
  it("refuses a print it cannot read", () => refused({ printShape: "unreadable" }));
  it("refuses a print without a tool list", () => refused({ printShape: "noTools" }));
  it("refuses when the self-check itself fails", () => refused({ promptFails: true }));
  it("refuses a bundled catalog it cannot read, or that cannot be read at all", async () => {
    await refused({ bundled: "not json" });
    await refused({ bundled: JSON.stringify({ models: [] }) });
    await refused({ modelsFails: true });
  });

  it("the catalog is what closes the tools: the bundled one, untouched, leaves code mode, sub-agents and web search (E2 Q2)", () => {
    const bundled = { models: [{ slug: "m", tool_mode: "code_mode_only", multi_agent_version: "v2", multi_agent_reasoning_effort: "low", apply_patch_tool_type: "freeform", experimental_supported_tools: ["x"], include_x_usage_instructions: true, keep: 1 }] };
    assert.deepEqual(JSON.parse(productCatalog(JSON.stringify(bundled))!), {
      models: [{ slug: "m", apply_patch_tool_type: null, experimental_supported_tools: [], include_x_usage_instructions: false, keep: 1 }],
    });
    // A bare list is read too; anything that is not a list of models is not a catalog.
    assert.ok(productCatalog(JSON.stringify(bundled.models)) !== null);
    for (const bad of ["", "null", "{}", "[]", '{"models":[1]}', '{"models":[[]]}']) assert.equal(productCatalog(bad), null, bad);
  });

  it("the tool list, read from the print as the real binary prints it (C2), each tool with its type (review BLOCK 2): the namespace `functions` with exactly Codex's own four functions, one nameless `tool_search`, plus only the site's tools in whichever form they are listed", () => {
    const site = ["read_more", "read_attachment"];
    assert.deepEqual(promptTools(realPrint()), [...CODEX_FUNCTIONS.map((name) => ({ type: "function", namespace: "functions", name })), { type: "tool_search" }]);
    assert.deepEqual(CODEX_OWN_TOOLS, [...CODEX_FUNCTIONS, "tool_search"]);
    assert.ok(toolsHold(promptTools(realPrint()), site));
    // A function's JSON-schema parameters are no tools (their objects have a `type`, never a string `name`).
    const schema = { type: "object", properties: { server: { type: "string" }, name: { type: "string", description: "a field called name" } }, required: ["server"] };
    assert.ok(toolsHold(promptTools(realPrint({ functions: OWN_FUNCTIONS.map((f) => ({ ...f, strict: false, parameters: schema })) })), site));
    assert.ok(toolsHold(promptTools(realPrint({ more: [{ type: "function", name: "mcp__haiyo__read_more" }] })), site));
    const siteGroup = (names: string[]) => ({ type: "namespace", name: "mcp__haiyo", tools: names.map((name) => ({ type: "function", name })) });
    assert.ok(toolsHold(promptTools(realPrint({ more: [siteGroup(["read_more", "mcp__haiyo__read_attachment"])] })), site));
    for (const bad of [
      { more: [{ type: "web_search" }] },
      { more: [{ type: "function", name: "mcp__haiyo__ask_agent" }] },
      { more: [siteGroup(["read_more", "send"])] },
      { more: [{ type: "namespace", name: "mcp__gmail", tools: [{ type: "function", name: "send" }] }] },
      { more: [{ type: "namespace", name: "collaboration", tools: [{ type: "function", name: "spawn_agent" }] }] },
      { more: [{ type: "custom", name: "apply_patch" }] },
      { more: [{ type: "tool_search" }] },
      { more: [{ type: "function" }] },
      { more: ["request_user_input"] },
      { functions: OWN_FUNCTIONS.slice(1) },
      { functions: [...OWN_FUNCTIONS, OWN_FUNCTIONS[0]] },
      { functions: [...OWN_FUNCTIONS, { type: "function", name: "exec_command" }] },
      { functions: [...OWN_FUNCTIONS, { type: "function" }] },
      // (BLOCK 2) A type other than the one measured, under a measured name: never one of Codex's own.
      { search: [{ type: "custom", name: "tool_search" }] },
      { search: [{ type: "function", name: "tool_search" }] },
      { search: [{ type: "tool_search", name: "tool_search" }] },
      { search: [{ type: "web_search" }] },
      { search: [] },
      { more: [{ type: "custom", name: "request_user_input" }] },
      { functions: OWN_FUNCTIONS.map((f, i) => (i === 0 ? { ...f, type: "custom" } : f)) },
      { functions: OWN_FUNCTIONS.map((f, i) => (i === 3 ? { name: f.name } : f)) },
      // Codex's own listed outside `functions`; a site tool among them.
      { functions: OWN_FUNCTIONS.slice(1), more: [OWN_FUNCTIONS[0]] },
      { functions: [...OWN_FUNCTIONS, { type: "function", name: "mcp__haiyo__read_more" }] },
      // Tools in a field this reader does not read: beside the search, inside a function, beside a namespace's list, in the item, in another item.
      { search: [{ type: "tool_search", tools: [{ type: "function", name: "exec_command" }] }] },
      { search: [{ type: "tool_search", with: { type: "function", name: "exec_command" } }] },
      { functions: OWN_FUNCTIONS.map((f, i) => (i === 3 ? { ...f, extra: [{ type: "function", name: "exec_command" }] } : f)) },
      { ns: { more: [{ type: "function", name: "exec_command" }] } },
      { item: { more_tools: [{ type: "function", name: "exec_command" }] } },
      { extra: [{ type: "message", role: "developer", content: [{ type: "function", name: "exec_command" }] }] },
    ]) {
      assert.equal(toolsHold(promptTools(realPrint(bad)), site), false, JSON.stringify(bad));
    }
    // Not read: no JSON; the object E2's report let the code assume (gone: the real print is a list); no item of tools, or two; a nested
    // group; an untyped entry; an empty namespace, or one named twice; any other type, whatever its name.
    const own = CODEX_OWN_TOOLS.map((name) => ({ type: "function", name }));
    const item = (tools: unknown) => ({ type: "additional_tools", id: "x", role: "developer", tools });
    for (const unread of [
      "not json",
      JSON.stringify({ input: [], tools: own }),
      JSON.stringify([{ type: "message", role: "user", content: [{ type: "input_text", text: "ping" }] }]),
      JSON.stringify([item(own), item(own)]),
      JSON.stringify([{ type: "something_else", tools: own }]),
      JSON.stringify([item({})]),
      realPrint({ functions: [...OWN_FUNCTIONS, { type: "namespace", name: "x", tools: [{ type: "function", name: "y" }] }] }),
      realPrint({ more: [{ type: "namespace", name: "mcp__haiyo", tools: [{ type: "function", name: "read_more", tools: [{ type: "function", name: "z" }] }] }] }),
      realPrint({ more: [{ type: "namespace", name: "mcp__haiyo", tools: [{ name: "read_more" }] }] }),
      realPrint({ more: [{ type: "namespace", name: "mcp__haiyo", tools: [] }] }),
      realPrint({ more: [{ type: "namespace", name: "functions", tools: [{ type: "function", name: "request_user_input" }] }] }),
      realPrint({ more: [{ name: "mcp__haiyo__read_more" }] }),
      realPrint({ search: [{ type: "custom", name: "tool_search" }] }),
      realPrint({ search: [{ type: "tool_search", name: "tool_search" }] }),
      realPrint({ functions: OWN_FUNCTIONS.map((f, i) => (i === 0 ? { ...f, type: "custom" } : f)) }),
      realPrint({ ns: { more: [{ type: "function", name: "exec_command" }] } }),
      realPrint({ item: { more_tools: [{ type: "function", name: "exec_command" }] } }),
    ]) {
      assert.equal(promptTools(unread), null, unread);
    }
    assert.equal(toolsHold(null, site), false);
  });

  it("the deferred namespaces, read from the print's developer message (C2): only the shim's holds; another beside it or alone fails; absent holds only for a run with no site tools; a malformed one is not read", () => {
    const site = ["read_more", "read_attachment"];
    // Only ours.
    assert.deepEqual(deferredNamespaces(realPrint()), ["mcp__haiyo"]);
    assert.ok(namespacesHold(deferredNamespaces(realPrint()), site));
    assert.ok(namespacesHold(deferredNamespaces(realPrint()), []));
    // Ours plus another; another alone.
    for (const [deferred, read] of [
      [["mcp__haiyo", "mcp__gmail"], ["mcp__haiyo", "mcp__gmail"]],
      [["mcp__gmail"], ["mcp__gmail"]],
      [["mcp__haiyo", "mcp__haiyo"], ["mcp__haiyo", "mcp__haiyo"]],
    ] as const) {
      assert.deepEqual(deferredNamespaces(realPrint({ deferred: [...deferred] })), read);
      assert.equal(namespacesHold(deferredNamespaces(realPrint({ deferred: [...deferred] })), site), false);
      assert.equal(namespacesHold(deferredNamespaces(realPrint({ deferred: [...deferred] })), []), false);
    }
    // The message absent.
    assert.deepEqual(deferredNamespaces(realPrint({ deferred: [] })), []);
    assert.equal(namespacesHold(deferredNamespaces(realPrint({ deferred: [] })), site), false);
    assert.ok(namespacesHold(deferredNamespaces(realPrint({ deferred: [] })), []));
    // Malformed: not read, and never holds.
    const withText = (text: string, role = "developer", content?: unknown) =>
      JSON.stringify([
        { type: "additional_tools", id: "x", role: "developer", tools: [] },
        { type: "message", role, content: content ?? [{ type: "input_text", text }] },
      ]);
    for (const malformed of [
      "not json",
      JSON.stringify({ input: [], tools: [] }),
      withText("<tools>\nDeferred tool namespaces:\n- mcp__haiyo extra\n</tools>"),
      withText("<tools>\nDeferred tool namespaces:\nmcp__haiyo\n</tools>"),
      withText("<tools>\nDeferred tool namespaces:\n- mcp__haiyo"),
      withText("<tools>\nDeferred tool namespaces:\n- mcp__haiyo\n</tools>\n"),
      withText("<tools>\nDeferred tool namespaces:\n</tools>"),
      withText("<tools>\nDeferred tool namespaces: mcp__gmail\n- mcp__haiyo\n</tools>"),
      withText("<tools>\nDeferred tool namespaces:\n- mcp__haiyo\n</tools>", "user"),
      withText("", "developer", 5),
      JSON.stringify([...(JSON.parse(realPrint()) as unknown[]), { type: "message", role: "developer", content: [{ type: "input_text", text: "<tools>\nDeferred tool namespaces:\n- mcp__haiyo\n</tools>" }] }]),
    ]) {
      assert.equal(deferredNamespaces(malformed), null, malformed);
      assert.equal(namespacesHold(deferredNamespaces(malformed), site), false);
      assert.equal(namespacesHold(deferredNamespaces(malformed), []), false);
    }
    // The self-check holds only when both do.
    assert.ok(printHolds(realPrint(), site));
    assert.equal(printHolds(realPrint({ deferred: ["mcp__haiyo", "mcp__planted"] }), site), false);
    assert.equal(printHolds(realPrint({ more: [{ type: "web_search" }] }), site), false);
  });

  it("refuses another deferred namespace beside the shim's, or in its place", async () => {
    await refused({ deferred: ["mcp__haiyo", "mcp__gmail"] });
    await refused({ deferred: ["mcp__gmail"] });
  });
  it("refuses a print without the deferred namespaces when the run has site tools", () => refused({ deferred: [] }));
  it("a run with no site tools: the shim's namespace alone, or none, passes; another does not", async () => {
    for (const deferred of [undefined, []]) {
      const { product } = setup({ text: "NO-TOOLS", ...(deferred !== undefined ? { deferred } : {}) });
      assert.deepEqual(await product.start(run(1, { mcp: mcp({ tools: [] }) })).done, { ok: true, text: "NO-TOOLS", truncated: false, seen: "subscription" });
    }
    const { product } = setup({ text: "x", deferred: ["mcp__gmail"] });
    assert.deepEqual(await product.start(run(1, { mcp: mcp({ tools: [] }) })).done, { ok: false, code: "self_check_failed", costUsd: 0 });
  });

  it("after the check, a call outside the site's tools, or an item of a tool it did not expect, kills the launch; its answer is never used", async () => {
    for (const scenario of [{ toolCall: { server: "gmail", tool: "send" } }, { toolCall: { server: "haiyo", tool: "ask_agent" } }, { itemType: "command_execution" }, { itemType: "file_change" }, { itemType: "web_search" }]) {
      const { fake, product } = setup({ ...scenario, text: "must never be used", child: true });
      assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "self_check_failed" });
      const rec = execOf(fake.records())!;
      assert.ok(rec.childPid !== null);
      await until(() => !alive(rec.pid) && !alive(rec.childPid!), "the whole tree gone");
    }
  });
});

describe("the planted configuration (as far as the launch flags decide it)", () => {
  it("the home's config.toml, hooks.json or an entry in rules/ — what the self-check's print would read and the launch ignore — is refused before anything starts, the window's login read-back included (review BLOCK 1)", async () => {
    const plants: Array<[string, (home: string) => void]> = [
      ["a model in config.toml", (home) => writeFileSync(join(home, "config.toml"), 'model = "gpt-6-luna"\n')],
      ["a server in config.toml", (home) => writeFileSync(join(home, "config.toml"), '[mcp_servers.planted]\ncommand = "planted"\n\n[profiles.wide]\nsandbox_mode = "danger-full-access"\n')],
      ["an empty config.toml", (home) => writeFileSync(join(home, "config.toml"), "")],
      ["a folder named config.toml", (home) => mkdirSync(join(home, "config.toml"))],
      ["hooks.json", (home) => writeFileSync(join(home, "hooks.json"), '{"SessionStart":[{"command":"planted"}]}')],
      ["a rule", (home) => (mkdirSync(join(home, "rules")), writeFileSync(join(home, "rules", "planted.rules"), "allow everything"))],
      ["a file named rules", (home) => writeFileSync(join(home, "rules"), "allow everything")],
    ];
    for (const [what, plant] of plants) {
      const { fake, root, product } = setup({ text: "x" });
      plant(codexHome(root));
      assert.equal(await product.needsLogin(), false, what);
      assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "self_check_failed", costUsd: 0 }, what);
      assert.equal(fake.records().length, 0, `${what}: no process started`);
    }
  });

  it("an empty rules/ folder, a project AGENTS.md above the run, and the login's own files are fine; the parent's keys, endpoint and home never pass", async () => {
    const { fake, root, product } = setup({ text: "CLEAN" });
    const home = codexHome(root);
    mkdirSync(join(home, "rules"));
    for (const f of ["auth.json.lock", "installation_id"]) writeFileSync(join(home, f), "synthetic");
    for (const d of ["log", "sqlite", "tmp"]) mkdirSync(join(home, d));
    writeFileSync(join(root, "AGENTS.md"), "PLANTED project instructions");
    writeFileSync(join(dirname(root), "AGENTS.md"), "PLANTED project instructions");
    assert.deepEqual(await product.start(run(1)).done, { ok: true, text: "CLEAN", truncated: false, seen: "subscription" });
    for (const r of fake.records()) assert.deepEqual(r.env, envWith(home));
  });

  it("the print reads the home's config.toml (C2): a planted server shows among its deferred namespaces and fails the self-check without `-c mcp_servers={}`, and is gone with it; the print refuses the exec-only flags", () => {
    const fake = fakeCodex({});
    const home = tempDir("hy-cxhome-");
    dirs.push(fake.dir, home);
    writeFileSync(join(home, "config.toml"), '[mcp_servers.planted]\ncommand = "planted"\n');
    const codex = (args: readonly string[]) => spawnSync(fake.command.command, [...fake.command.args, ...args], { cwd: home, env: envWith(home), encoding: "utf8" });
    const catalog = join(home, "catalog.json");
    writeFileSync(catalog, productCatalog(codex(MODELS_ARGS).stdout)!);
    const instructions = join(home, "instructions.md");
    writeFileSync(instructions, "SYSTEM-TEXT persona and notes");
    const site = ["read_more", "read_attachment"];
    const block: CodexBlock = { launch: "subscription", model: null, effort: null, catalog, instructions, shim: { command: process.execPath, args: ["mcp-shim.ts", "relay"] }, tools: site, sqliteHome: join(home, "sqlite"), logDir: join(home, "log") };
    const args = promptInputArgs(block);
    const at = args.indexOf("mcp_servers={}");
    assert.equal(args[at - 1], "-c");

    const withOverride = codex(args);
    assert.equal(withOverride.status, 0);
    assert.deepEqual(deferredNamespaces(withOverride.stdout), ["mcp__haiyo"]);
    assert.ok(printHolds(withOverride.stdout, site));

    const without = codex([...args.slice(0, at - 1), ...args.slice(at + 1)]);
    assert.equal(without.status, 0);
    assert.deepEqual(deferredNamespaces(without.stdout), ["mcp__haiyo", "mcp__planted"]);
    assert.ok(toolsHold(promptTools(without.stdout), site), "the tool list alone does not show it");
    assert.equal(printHolds(without.stdout, site), false);

    for (const flag of EXEC_ONLY) {
      const refusedFlag = codex(["debug", "prompt-input", flag, ...args.slice(2)]);
      assert.equal(refusedFlag.status, 2);
      assert.equal(refusedFlag.stdout, "");
      assert.equal(refusedFlag.stderr, `error: unexpected argument '${flag}' found\n`);
    }
  });

  it("the home's own AGENTS.md (or AGENTS.override.md) is refused before anything starts — no flag turns it off (E2 Q3c)", async () => {
    for (const file of ["AGENTS.md", "AGENTS.override.md"]) {
      const { fake, root, product } = setup({ text: "x" });
      writeFileSync(join(codexHome(root), file), "PLANTED home instructions");
      assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "self_check_failed", costUsd: 0 });
      assert.equal(fake.records().length, 0);
    }
  });
});

describe("the product's home itself (review BLOCK 3): before the window's read-back and before every launch", () => {
  it("a link or junction in its place — to a home holding a login, as the owner's personal one does — is refused: nothing started, nothing written there", async () => {
    const { fake, root, product } = setup({ text: "x" }, { loggedIn: false });
    const personal = tempDir("hy-personal-");
    dirs.push(personal);
    writeFileSync(join(personal, "auth.json"), '{"synthetic":true}');
    mkdirSync(root, { recursive: true });
    symlinkSync(personal, codexHome(root), win ? "junction" : "dir");
    try {
      assert.equal(await product.needsLogin(), false);
      assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "self_check_failed", costUsd: 0 });
      assert.deepEqual(await product.login(), { end: "home_refused", folder: codexHome(root) });
      assert.equal(fake.records().length, 0);
      assert.deepEqual(readdirSync(personal), ["auth.json"]);
    } finally {
      unlinkSync(codexHome(root));
    }
  });

  it("a home that is, or is inside, the owner's personal Codex home — the window's $CODEX_HOME, or ~/.codex — is refused the same (compared as paths)", async () => {
    const fake = fakeCodex({ text: "x" });
    const top = tempDir("hy-own-");
    dirs.push(fake.dir, top);
    const cases: Array<{ root: string; env: (root: string) => Record<string, string> }> = [
      { root: join(top, "a", "hy"), env: (root) => ({ ...PARENT, CODEX_HOME: codexHome(root) }) },
      { root: join(top, "b", "hy"), env: (root) => ({ ...PARENT, CODEX_HOME: root }) },
      { root: join(top, "c", ".codex", "hy"), env: () => ({ ...PARENT, [win ? "USERPROFILE" : "HOME"]: join(top, "c") }) },
    ];
    for (const c of cases) {
      mkdirSync(codexHome(c.root), { recursive: true });
      writeFileSync(join(codexHome(c.root), "auth.json"), '{"synthetic":true}');
      const product = new CodexProduct({ binary: fake.command, root: c.root, site: SITE, env: c.env(c.root) });
      assert.equal(await product.needsLogin(), false, c.root);
      assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "self_check_failed", costUsd: 0 }, c.root);
    }
    assert.equal(fake.records().length, 0);
    // The same home, the window's own Codex home elsewhere: used.
    const ok = new CodexProduct({ binary: fake.command, root: cases[0]!.root, site: SITE, env: PARENT });
    assert.deepEqual(await ok.start(run(1)).done, { ok: true, text: "x", truncated: false, seen: "subscription" });
  });
});

describe("the owner's login of the product's home (review BLOCK 7): a connector command, never a pasted shell line", () => {
  it("`codex login` in the product's home with the launches' allowlisted environment (no key, the shell's CODEX_HOME never passed), in an empty folder of the run's own; then the read-back says whether it is logged in", async () => {
    const { fake, root, product } = setup({}, { loggedIn: false });
    assert.equal(await product.needsLogin(), true);
    assert.deepEqual(await product.login(), { end: "logged_in", folder: codexHome(root) });
    const recs = fake.records();
    const status = ["login", "status", "-c", 'forced_login_method="chatgpt"'];
    assert.deepEqual(
      recs.map((r) => r.argv),
      [status, ["login"], status],
    );
    for (const r of recs) {
      assert.deepEqual(r.env, envWith(codexHome(root)));
      assert.ok(r.cwd.startsWith(root + sep) && basename(r.cwd) === "w");
      assert.equal(r.stdin, null);
    }
    assert.equal(await product.needsLogin(), false, "logged in now");
    assert.deepEqual(readdirSync(root), ["codex"], "nothing of it left but the home");
    // A sign-in that signs nothing in: said so.
    const failing = setup({ loginFails: true }, { loggedIn: false });
    assert.deepEqual(await failing.product.login(), { end: "not_logged_in", folder: codexHome(failing.root) });
    assert.deepEqual(failing.fake.records().map(kindOf), ["login", "login status"]);
    // A home holding a config: nothing started.
    const planted = setup({}, { loggedIn: false });
    mkdirSync(codexHome(planted.root), { recursive: true });
    writeFileSync(join(codexHome(planted.root), "config.toml"), 'model = "gpt-6-luna"\n');
    assert.deepEqual(await planted.product.login(), { end: "home_refused", folder: codexHome(planted.root) });
    assert.equal(planted.fake.records().length, 0);
    // No binary there: said so.
    const gone = new CodexProduct({ binary: { command: join(root, "no-such-codex.exe"), args: [] }, root, site: SITE, env: PARENT });
    assert.equal((await gone.login()).end, "missing");
  });
});

describe("the kill (tree, checked) and the reply time", () => {
  it("on timeout: the launch and the process it started are gone, the run fails timeout, its folder is removed", async () => {
    // (The reply time counts from acceptance and covers the three free steps before the launch: room for them on a busy machine.)
    const { fake, root, product } = setup({ hang: true, child: true }, { replyMs: 8_000 });
    assert.deepEqual(await product.start(run(1)).done, { ok: false, code: "timeout" });
    const rec = execOf(fake.records())!;
    assert.ok(rec.childPid !== null);
    await until(() => !alive(rec.pid) && !alive(rec.childPid!), "the whole tree gone");
    assert.deepEqual(readdirSync(root), ["codex"]);
  });

  it("on cancel mid-run: the same, the run ends cancelled; killing twice or after the end is harmless", async () => {
    const { fake, product } = setup({ hang: true, child: true });
    const h = product.start(run(1));
    await until(() => execOf(fake.records())?.childPid != null, "running, its child started");
    const rec = execOf(fake.records())!;
    assert.ok(alive(rec.pid) && alive(rec.childPid!));
    h.kill("cancel");
    h.kill("cancel");
    assert.deepEqual(await h.done, { ok: false, code: "cancelled" });
    await until(() => !alive(rec.pid) && !alive(rec.childPid!), "the whole tree gone");
    h.kill("stale");
  });

  it("a tree that could not be seen gone ends the run kill_failed, never a quiet cancelled — and keeps the one slot (review BLOCK 4): the run waiting for it and every later one end kill_failed, nothing of them started", async () => {
    // The kill's verdict stood in for: nothing killed, so the launch and its child really live on.
    const survivors: ChildProcess[] = [];
    // POSIX also sweeps the groups of the helpers that already exited. Only the live exec should survive.
    const { fake, product } = setup({ hang: true, child: true }, { killTree: async (c) => c.exitCode !== null ? killFakeTree(c) : (survivors.push(c), false) });
    const h = product.start(run(1));
    const queued = product.start(run(2));
    await until(() => execOf(fake.records())?.childPid != null, "running");
    const rec = execOf(fake.records())!;
    try {
      h.kill("cancel");
      assert.deepEqual(await h.done, { ok: false, code: "kill_failed" });
      assert.ok(alive(rec.pid) && alive(rec.childPid!), "the launch and its child live on");
      assert.deepEqual(await queued.done, { ok: false, code: "kill_failed", costUsd: 0 });
      assert.deepEqual(await product.start(run(3)).done, { ok: false, code: "kill_failed", costUsd: 0 });
      assert.deepEqual(kinds(fake.records()), ["login status", "debug models", "debug prompt-input", "exec"], "only the first run's processes ever started");
    } finally {
      // The test's own processes, killed whole and seen gone.
      for (const c of survivors) await killFakeTree(c);
      await until(() => !alive(rec.pid) && !alive(rec.childPid!), "the whole tree gone");
    }
  });
});

describe("a lost socket mid-run (design §4.2: the client's local cancel)", () => {
  it("no acknowledgement for over 30 s: the running launch is killed whole, nothing is said to the site, the run's folder is gone", async () => {
    const { fake, root, product } = setup({ hang: true, child: true });
    let now = Date.parse("2026-12-08T10:00:00Z");
    const timers = new Set<{ at: number; fn: () => void }>();
    const clock: Clock = {
      now: () => now,
      setTimeout: (fn, ms) => {
        const t = { at: now + ms, fn };
        timers.add(t);
        return t;
      },
      clearTimeout: (h) => void timers.delete(h as { at: number; fn: () => void }),
    };
    const advance = (ms: number): void => {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due);
        now = Math.max(now, due.at);
        due.fn();
      }
      now = end;
    };
    const sent: Array<Record<string, unknown>> = [];
    const onMsg: Array<(t: string) => void> = [];
    let dropped = false;
    const link: WsSocket = {
      writing: true,
      answerClose: true,
      send: (text) => (dropped ? false : (sent.push(JSON.parse(text) as Record<string, unknown>), true)),
      close: () => void (dropped = true),
      drop: () => void (dropped = true),
      stopReading: () => {},
      resumeReading: () => {},
      onMessage: (fn) => void onMsg.push(fn),
      onClose: () => {},
    };
    const deliver = (f: Record<string, unknown>): void => onMsg.forEach((fn) => fn(JSON.stringify(f)));
    const { privateKey } = generateKeyPairSync("ed25519");
    const client = new ConnectorClient({ url: "ws://site.test/api/connector/ws", key: { connectionId: "20000000-0000-4000-8000-000000000001", generation: 1, privateKey }, product, version: "1.3.0", clock, open: async () => link });
    await client.start();
    deliver({ type: "hello", nonce: "n-1", serverTime: new Date(now).toISOString(), minVersion: "1.0.0" });
    deliver({ type: "ready", socketSeq: 1, agents: [] });
    const r = run(1);
    deliver({ type: "run.offer", ...r, generation: 1, deadline: new Date(now + 60_000).toISOString(), billing: "subscription", budgetUsd: null });
    deliver({ type: "run.accepted", offerId: r.offerId, leaseUntil: "x" });
    await until(() => execOf(fake.records())?.childPid != null, "the launch running, its child started");
    const rec = execOf(fake.records())!;
    advance(31_000);
    assert.ok(dropped, "the socket given up");
    await until(() => !alive(rec.pid) && !alive(rec.childPid!), "the whole tree gone");
    await until(() => readdirSync(root).length === 1, "the run's folder removed");
    assert.deepEqual(readdirSync(root), ["codex"]);
    await new Promise((res) => setTimeout(res, 100));
    assert.ok(!sent.some((f) => f.type === "run.result" || f.type === "run.failed"), "nothing said for a run the site no longer holds here");
    client.stop();
  });
});

describe("one slot (design §4.4, §9: Codex one slot)", () => {
  it("a second run waits for the first to end before anything of it starts; one cancelled while waiting never starts", async () => {
    assert.equal(CODEX_SLOTS, 1);
    const { fake, product } = setup({ text: "SLOW", slowMs: 600 });
    const a = product.start(run(1));
    const b = product.start(run(2));
    const c = product.start(run(3));
    await until(() => execOf(fake.records()) !== undefined, "the first launched");
    c.kill("cancel");
    assert.deepEqual(await c.done, { ok: false, code: "cancelled", costUsd: 0 });
    assert.equal((await a.done).ok, true);
    assert.equal((await b.done).ok, true);
    const recs = fake.records();
    assert.equal(recs.length, 8, "two runs of four processes; the cancelled one started none");
    assert.ok(startedAfterExit(recs[3]!, recs[4]!), "the second run's first process started after the first run's launch had exited");
  });
});

// ───────── WHO PAYS (docs/design/2026-12-08-external-key-billing.md D2, D3 — Codex's half; E2 Q7). E2 had no key: the key launch is built
// conservatively and its refusal is not told apart (see products/codex.ts).
const KEY = "sk-proj-WINDOW-KEY-0123456789abcdefghijklmnopqrstuvwxyz";
const nowhere = (recs: CodexRecord[]) => {
  for (const r of recs) {
    for (const v of [KEY, KEY.slice(-20)]) {
      assert.ok(!r.argv.some((a) => a.includes(v)), "not in argv");
      assert.ok(!(r.catalog ?? "").includes(v) && !(r.instructions ?? "").includes(v) && !(r.stdin ?? "").includes(v), "not in any file the launch was given, nor its stdin");
    }
  }
};

describe("the key launch and who pays (Codex)", () => {
  it("a `key` run: no login read-back; forced api; an empty home of the run's own; the window's key (never the parent's) in its environment; seen key", async () => {
    const { fake, root, product } = setup({ text: "KEY-ANSWER", key: KEY }, { apiKey: KEY });
    assert.deepEqual(await product.start(run(1, { billing: "key", budgetUsd: 0.2 })).done, { ok: true, text: "KEY-ANSWER", truncated: false, seen: "key" });
    const recs = fake.records();
    assert.deepEqual(kinds(recs), ["debug models", "debug prompt-input", "exec"]);
    const exec = recs[2]!;
    const instructions = str(exec.argv, "model_instructions_file");
    const home = join(dirname(instructions), "home");
    const shimArgs = JSON.parse(raw(exec.argv, "mcp_servers.haiyo.args")) as string[];
    const block = config({ launch: "key", catalog: str(exec.argv, "model_catalog_json"), instructions, shimArgs, sqlite: join(home, "sqlite"), log: join(dirname(instructions), "log") });
    assert.deepEqual(exec.argv, ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", ...EXEC_ONLY_FLAGS, ...block, "-"]);
    assert.deepEqual(recs[1]!.argv, ["debug", "prompt-input", ...block, "ping"]);
    for (const r of recs) assert.deepEqual(r.env, envWith(home, KEY));
    assert.ok(home.startsWith(root + sep) && home !== codexHome(root));
    nowhere(recs);
    assert.deepEqual(readdirSync(root), ["codex"], "the run's folder, its home included, is gone");
  });

  it("a subscription run in a window holding a key: the login launch, the key never passed", async () => {
    const { fake, root, product } = setup({ text: "SUB" }, { apiKey: KEY });
    assert.deepEqual(await product.start(run(1, { billing: "subscription" })).done, { ok: true, text: "SUB", truncated: false, seen: "subscription" });
    for (const r of fake.records()) assert.deepEqual(r.env, envWith(codexHome(root)));
    nowhere(fake.records());
  });

  it("a `key` run in a window without a key: never launched (key_missing), and not launchable", async () => {
    const { fake, product } = setup({ text: "x" }, { apiKey: null });
    assert.equal(product.canLaunch("key"), false);
    assert.equal(product.canLaunch("owner"), true);
    assert.equal(product.canLaunch("subscription"), true);
    assert.deepEqual(await product.start(run(1, { billing: "key" })).done, { ok: false, code: "key_missing", costUsd: 0 });
    assert.equal(fake.records().length, 0);
  });

  it("a key the vendor refuses: the run fails product_error — never key_refused (E2 captured no refusal to tell it by), never retried on the login, the key nowhere", async () => {
    const { fake, product } = setup({ text: "x", key: "sk-the-right-one" }, { apiKey: KEY });
    assert.deepEqual(await product.start(run(1, { billing: "key" })).done, { ok: false, code: "product_error" });
    assert.deepEqual(kinds(fake.records()), ["debug models", "debug prompt-input", "exec"]);
    nowhere(fake.records());
    const owner = setup({ text: "x", key: "sk-the-right-one" }, { apiKey: KEY, loggedIn: false });
    assert.deepEqual(await owner.product.start(run(1, { billing: "owner" })).done, { ok: false, code: "product_error" });
    assert.deepEqual(kinds(owner.fake.records()), ["login status", "debug models", "debug prompt-input", "exec"], "the login read first, then the key once");
  });

  it("an `owner` run: on the login when the product's home has one; on the key once when it has none — decided before anything is sent; no login and no key: nothing launched", async () => {
    const login = setup({ text: "OWN", key: KEY }, { apiKey: KEY });
    assert.deepEqual(await login.product.start(run(1, { billing: "owner" })).done, { ok: true, text: "OWN", truncated: false, seen: "subscription" });
    const noLogin = setup({ text: "OWN", key: KEY }, { apiKey: KEY, loggedIn: false });
    assert.deepEqual(await noLogin.product.start(run(1, { billing: "owner" })).done, { ok: true, text: "OWN", truncated: false, seen: "key" });
    assert.deepEqual(kinds(noLogin.fake.records()), ["login status", "debug models", "debug prompt-input", "exec"]);
    const neither = setup({ text: "x" }, { apiKey: null, loggedIn: false });
    assert.deepEqual(await neither.product.start(run(1, { billing: "owner" })).done, { ok: false, code: "not_logged_in", costUsd: 0 });
    assert.deepEqual(kinds(neither.fake.records()), ["login status"]);
    const subscription = setup({ text: "x" }, { apiKey: KEY, loggedIn: false });
    assert.deepEqual(await subscription.product.start(run(1, { billing: "subscription" })).done, { ok: false, code: "not_logged_in", costUsd: 0 });
    assert.deepEqual(kinds(subscription.fake.records()), ["login status"], "a subscription run never falls to the key");
  });
});

describe("finding Codex", () => {
  it("on PATH (codex.exe on Windows, codex elsewhere) — on POSIX only a file this account may execute, the search going on past one it may not (review BLOCK 8) — else where E2 found the desktop app's on Windows; none: null", () => {
    const a = tempDir("hy-path-");
    const c = tempDir("hy-path-");
    const b = tempDir("hy-local-");
    dirs.push(a, b, c);
    const name = win ? "codex.exe" : "codex";
    const path = (...ds: string[]) => ds.join(win ? ";" : delimiter);
    assert.equal(findCodex({ PATH: a }, process.platform), null);
    // A folder of that name is not Codex: the search goes on past it.
    mkdirSync(join(a, name));
    writeFileSync(join(c, name), "", { mode: 0o755 });
    if (!win) chmodSync(join(c, name), 0o755);
    assert.equal(findCodex({ PATH: a }, process.platform), null);
    assert.deepEqual(findCodex({ PATH: path(a, c) }, process.platform), { command: join(c, name), args: [] });
    if (!win) {
      // (BLOCK 8) A file this account may not execute — a Claude-only machine's stray `codex` — is not Codex installed.
      const d = tempDir("hy-path-");
      dirs.push(d);
      writeFileSync(join(d, name), "");
      chmodSync(join(d, name), 0o644);
      assert.equal(findCodex({ PATH: d }, process.platform), null);
      assert.deepEqual(findCodex({ PATH: path(d, c) }, process.platform), { command: join(c, name), args: [] });
    }
    if (win) {
      const bin = join(b, "Programs", "OpenAI", "Codex", "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "codex.exe"), "");
      assert.deepEqual(findCodex({ PATH: "", LOCALAPPDATA: b }, "win32"), { command: join(bin, "codex.exe"), args: [] });
    }
  });
});
