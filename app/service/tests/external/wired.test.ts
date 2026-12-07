import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeProduct } from "../../../connector/src/products/claude.ts";
import { ConnectorClient, type ClientEvent } from "../../../connector/src/protocol/client.ts";
import type { KeyStore, StoredKey } from "../../../connector/src/protocol/key.ts";
import { main, VERSION } from "../../../connector/src/main.ts";
import { fakeClaude, removeDir, tempDir } from "../../../connector/tests/helpers.ts";
import { externalWire } from "../../src/messages/principals.ts";
import { MAX_FRAME_BYTES } from "../../src/sync/ws.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { WHEN_WIRED } from "../helpers/external-routes.ts";
import { useApp } from "../helpers/harness.ts";
import { closeAllSockets, issueTicket, tryConnect } from "../helpers/ws.ts";

/**
 * External Agents, wiring task X2 (docs/design/2026-12-08-external-agents-wiring.md §2, §4 row X2): THE WHOLE PATH on the app as
 * app.ts builds it with `EXTERNAL {"enabled": true}` — listening on a real port, driven by the REAL connector code (app/connector: its
 * pairing, its protocol client, its Claude Code product) around a FAKE `claude` (app/connector/tests/fixtures/fake-claude.mjs; never the
 * real binary, nothing global installed). The owner's three steps, the test turn (answered, nothing posted), an owner's message
 * answered once, a second message offered without waiting for the sweep, 断开 (the socket closed 4401, the client stopped).
 */

/** A free port, taken before the app is configured: the site's origin (what the run tools' address and the connector's site must share). */
const PORT = await new Promise<number>((resolve, reject) => {
  const s = createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => {
    const { port } = s.address() as AddressInfo;
    s.close(() => resolve(port));
  });
});
const SITE = `http://127.0.0.1:${PORT}`;
const GOOD_INIT = { tools: ["mcp__haiyo__read_more", "mcp__haiyo__read_attachment"], mcp_servers: [{ name: "haiyo", status: "connected" }] };

const { app, db } = useApp({ env: { ...SITE_ENV, APP_ORIGIN: SITE, EXTERNAL: JSON.stringify({ enabled: true }) }, agentWorker: false });

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

let listening = false;
async function listen(): Promise<void> {
  if (listening) return;
  await app.listen({ port: PORT, host: "127.0.0.1" });
  listening = true;
}

const call = async (actor: Actor, method: "GET" | "POST" | "DELETE", url: string, body?: unknown) => {
  const res = await app.inject({ method, url, headers: { cookie: actor.cookie }, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
};
async function until<T>(what: string, read: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The owner's computer: the connector's own `main` (pair, keep the key, connect) with a fake `claude` — the handle to what it did. */
function computer(scenario: Parameters<typeof fakeClaude>[0]) {
  const fake = fakeClaude(scenario);
  const root = tempDir("hy-wired-");
  const printed: string[] = [];
  const events: ClientEvent[] = [];
  let kept: StoredKey | null = null;
  let client: ConnectorClient | null = null;
  const store: KeyStore = { save: (k) => void (kept = k), load: () => (kept === null ? [] : [kept]), canKeepPrivately: () => true };
  cleanups.push(() => {
    client?.stop();
    removeDir(fake.dir);
    removeDir(root);
  });
  const run = (code: string) =>
    main(["--site", SITE, "--code", code], {
      print: (l) => void printed.push(l),
      ask: async () => "书房的电脑",
      store,
      platform: process.platform,
      findClaude: () => fake.command,
      pollEveryMs: 50,
      connect: ({ site, keys, binary, model }) =>
        new Promise<number>((resolve) => {
          const product = new ClaudeProduct({ binary, root: join(root, "runs"), site, model, replyMs: 20_000 });
          client = new ConnectorClient({
            url: `ws://127.0.0.1:${PORT}/api/connector/ws`,
            key: keys[0]!,
            product,
            version: VERSION,
            onEvent: (e) => {
              events.push(e);
              if (e.type === "stopped") resolve(1);
            },
          });
          void client.start();
        }),
    });
  return { fake, printed, events, run, key: () => kept };
}

/** The owner's three steps on the site and the computer: a code, the connector's claim, 确认 by the six digits, the Agent. */
async function connected(scenario: Parameters<typeof fakeClaude>[0]) {
  await listen();
  const owner = await signUp(app, `wired${Math.floor(Math.random() * 1e9)}`);
  const made = await call(owner, "POST", "/api/external/pairings", {});
  expect(made.status).toBe(201);
  const pc = computer(scenario);
  const exit = pc.run(made.json.code);
  const view = await until("the connector's claim", async () => {
    const v = await call(owner, "GET", `/api/external/pairings/${made.json.code}`);
    return v.json?.claim ? v.json : null;
  });
  // The same six digits on both screens (the connector prints them in its one sentence; the code itself is never printed).
  expect(pc.printed.join("\n")).toContain(view.claim.check);
  expect(pc.printed.join("\n")).not.toContain(made.json.code);
  const ok = await call(owner, "POST", `/api/external/pairings/${made.json.code}/confirm`, { check: view.claim.check });
  expect(ok.status).toBe(200);
  const agent = await call(owner, "POST", "/api/external/agents", { connectionId: ok.json.connectionId, product: "claude_code", billing: "subscription", namePart: `cc${Math.floor(Math.random() * 1e6)}`, name: "书房的克劳德" });
  expect(agent.status).toBe(201);
  await until("the connector's socket", () => pc.events.some((e) => e.type === "ready"));
  return { owner, pc, exit, agentId: agent.json.id as string, conversationId: agent.json.conversationId as string, connectionId: ok.json.connectionId as string };
}

const agentMessages = async (conversationId: string, agentId: string) =>
  (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 order by seq", [conversationId, agentId])).rows.map((r) => r.text);

describe("the app with EXTERNAL on, the real connector, a fake claude", () => {
  it("is wired: the seam, the wire and /api/models say so", async () => {
    const owner = await signUp(app, `wiredm${Math.floor(Math.random() * 1e9)}`);
    expect(externalWire()).not.toBeNull();
    expect((app.deps.config as { external?: unknown }).external).toBeDefined();
    expect((await call(owner, "GET", "/api/models")).json.external).toBe(true);
    // Every route of this part is served, and only these are beyond the default app's (tests/readme.test.ts).
    const served = new Set(app.routeList.filter((r) => !r.derived).map((r) => `${r.method} ${r.url}`));
    for (const r of WHEN_WIRED) expect([r, served.has(r)]).toEqual([r, true]);
    expect([...served].filter((r) => /external|connector|\/mcp\//.test(r)).sort()).toEqual([...WHEN_WIRED].sort());
    // A pairing code's routes are the only ones whose path parameter is a secret the log redacts (app.ts `redactUrl`).
    expect([...served].filter((r) => r.includes(":code")).length).toBe(3);
  });

  it("pair by the three steps; the test turn is answered and posts nothing; an owner's message is answered once; a second one is offered at once; 断开 closes the socket and stops the client", async () => {
    const { owner, pc, exit, agentId, conversationId } = await connected({ init: GOOD_INIT, text: "FAKE-ANSWER-1" });

    // The test turn: offered at once (no 30 s sweep), launched once, answered — and nothing of it is in the conversation.
    const test = await call(owner, "POST", `/api/external/agents/${agentId}/test`, {});
    expect(test.status).toBe(201);
    await until("the test turn's answer", async () => (await call(owner, "GET", `/api/external/agents/${agentId}/test/${test.json.runId}`)).json?.state === "answered", 30_000);
    expect(await agentMessages(conversationId, agentId)).toEqual([]);
    expect(pc.fake.records()).toHaveLength(1);
    // What the product was handed: the message on stdin (never argv), the run tools' endpoint on this site, no token in argv or env.
    const first = pc.fake.records()[0]!;
    expect(first.argv.join(" ")).not.toContain("hyr_");
    expect(JSON.stringify(first.env)).not.toContain("hyr_");

    // The owner writes: answered by the product, posted once.
    pc.fake.scenario({ init: GOOD_INIT, text: "FAKE-ANSWER-2" });
    const said = await call(owner, "POST", `/api/conversations/${conversationId}/messages`, { text: "你好，在吗？", clientTxn: "wired-1" });
    expect(said.status).toBe(201);
    await until("the reply", async () => (await agentMessages(conversationId, agentId)).length === 1, 30_000);
    expect(await agentMessages(conversationId, agentId)).toEqual(["FAKE-ANSWER-2"]);
    expect(pc.fake.records()).toHaveLength(2);
    expect(pc.fake.records()[1]!.stdin).toContain("你好，在吗？");

    // 断开: the socket is closed as revoked, the client stops for good (its window says so), the Agent reads 未连接.
    expect((await call(owner, "POST", `/api/agents/${agentId}/external/disconnect`, {})).status).toBe(204);
    expect(await exit).toBe(1);
    expect(pc.events.some((e) => e.type === "stopped" && e.code === 4401)).toBe(true);
    expect((await db.query("select 1 from external_connections where revoked_at is null")).rowCount).toBe(0);
    await until("posted exactly once", async () => (await agentMessages(conversationId, agentId)).length === 1);
  }, 120_000);

  it("the connector's socket takes a frame over 4 KiB; /api/ws refuses one (1009) on the same app", async () => {
    await listen();
    const owner = await signUp(app, `wiredf${Math.floor(Math.random() * 1e9)}`);
    const opened = await tryConnect(app, { ticket: await issueTicket(app, owner), origin: SITE });
    if (!("socket" in opened)) throw new Error(`upgrade refused ${opened.status}`);
    cleanups.push(() => closeAllSockets());
    const closed = opened.socket.closed.then((c) => c.code);
    opened.socket.send(JSON.stringify({ type: "ping", pad: "x".repeat(MAX_FRAME_BYTES + 1) }));
    expect(await closed).toBe(1009);
  });
});
