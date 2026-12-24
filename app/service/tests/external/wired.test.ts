import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeProduct } from "../../../connector/src/products/claude.ts";
import { EMPTY_REMINDER } from "../../../connector/src/products/product.ts";
import { ConnectorClient, type ClientEvent } from "../../../connector/src/protocol/client.ts";
import type { KeyStore, StoredKey } from "../../../connector/src/protocol/key.ts";
import { NO_API_KEYS } from "../../../connector/src/apikey.ts";
import { main, VERSION } from "../../../connector/src/main.ts";
import { fakeClaude, removeDir, tempDir } from "../../../connector/tests/helpers.ts";
import { WAITING_COPY } from "../../src/agents/external/waiting.ts";
import type { RunRow } from "../../src/agents/runs.ts";
import { externalWire } from "../../src/messages/principals.ts";
import { MAX_FRAME_BYTES } from "../../src/sync/ws.ts";
import { group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { WHEN_WIRED, WITH_OR_WITHOUT_EXTERNAL } from "../helpers/external-routes.ts";
import { useApp } from "../helpers/harness.ts";
import { seedSocial, SOCIAL_ON } from "../helpers/social.ts";
import { closeAllSockets, issueTicket, tryConnect } from "../helpers/ws.ts";

/**
 * External Agents, wiring task X2 (docs/design/2026-12-08-external-agents-wiring.md §2, §4 row X2): THE WHOLE PATH on the app as
 * app.ts builds it with `EXTERNAL {"enabled": true}` — listening on a real port, driven by the REAL connector code (app/connector: its
 * pairing, its protocol client, its Claude Code product) around a FAKE `claude` (app/connector/tests/fixtures/fake-claude.mjs; never the
 * real binary, nothing global installed). The owner's three steps, the test turn (answered, nothing posted), an owner's message
 * answered once, a second message offered without waiting for the sweep, 断开 (the socket closed 4401, the client stopped). And (the
 * `full` form, 2026-12-07) others reaching it: a group member's @ and a person's own message are 留言, answered once the owner releases
 * them. The Agent social switch is on (`SOCIAL_ON`): a person's own conversation with someone else's Agent needs it.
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

const { app, db } = useApp({ env: { ...SITE_ENV, APP_ORIGIN: SITE, EXTERNAL: JSON.stringify({ enabled: true }) }, config: SOCIAL_ON, agentWorker: false });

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
  const store: KeyStore = { save: (k) => void (kept = k), load: () => (kept === null ? [] : [kept]), canKeepPrivately: () => true, forget: () => void (kept = null) };
  cleanups.push(() => {
    client?.stop();
    removeDir(fake.dir);
    removeDir(root);
  });
  const run = (code: string) =>
    // (EXT-3) The code is typed at the connector's prompt, never given on its command line.
    main(["--site", SITE, "--pair"], {
      print: (l) => void printed.push(l),
      ask: async (q) => (q.includes("配对码") ? code : "书房的电脑"),
      // (Key billing) This computer's window holds no key of any vendor: nothing taken, nothing asked.
      takeKeys: () => ({}),
      askKey: async () => ({ kind: "typed" as const, value: "" }),
      store,
      apiKeys: NO_API_KEYS,
      platform: process.platform,
      // (A computer with Claude Code alone installed — its binary the fake; Codex, the second record, is not here.)
      find: (p) => (p.id === "claude_code" ? fake.command : null),
      pollEveryMs: 50,
      connect: ({ site, keys, served }) =>
        new Promise<number>((resolve) => {
          const product = new ClaudeProduct({ binary: served[0]!.binary!, root: join(root, "runs"), site, model: served[0]!.model ?? served[0]!.record.model.safe!, replyMs: 20_000 });
          client = new ConnectorClient({
            url: `ws://127.0.0.1:${PORT}/api/connector/ws`,
            key: keys[0]!,
            product,
            // (Connector-several-products §2) The product the pairing kept: the site's `ready` must name it before anything is accepted.
            pairedProduct: keys[0]!.product,
            version: VERSION,
            onEvent: (e) => {
              events.push(e);
              if (e.type === "stopped") resolve(1);
            },
          });
          void client.start();
        }),
    });
  return { fake, printed, events, run, key: () => kept, close: () => client?.stop() };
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
  // The claim commits on the server before the connector receives its HTTP response and prints the line, so wait for it.
  await until("the connector's check digits", () => pc.printed.some((l) => l.includes(view.claim.check)));
  expect(pc.printed.join("\n")).not.toContain(made.json.code);
  const ok = await call(owner, "POST", `/api/external/pairings/${made.json.code}/confirm`, { check: view.claim.check });
  expect(ok.status).toBe(200);
  const agent = await call(owner, "POST", "/api/external/agents", { connectionId: ok.json.connectionId, product: "claude_code", billing: "subscription", namePart: `cc${Math.floor(Math.random() * 1e6)}`, name: "书房的克劳德" });
  expect(agent.status).toBe(201);
  await until("the connector's socket", () => pc.events.some((e) => e.type === "ready"));
  return { owner, pc, exit, agentId: agent.json.id as string, conversationId: agent.json.conversationId as string, connectionId: ok.json.connectionId as string };
}

/** What the Agent said in a conversation (its replies; not the site's notices made in its name, such as a social conversation's opening). */
const agentMessages = async (conversationId: string, agentId: string) =>
  (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 and kind <> 'system' order by seq", [conversationId, agentId])).rows.map(
    (r) => r.text,
  );

describe("the app with EXTERNAL on, the real connector, a fake claude", () => {
  it("is wired: the seam, the wire and /api/models say so", async () => {
    const owner = await signUp(app, `wiredm${Math.floor(Math.random() * 1e9)}`);
    expect(externalWire()).not.toBeNull();
    expect((app.deps.config as { external?: unknown }).external).toBeDefined();
    const models = (await call(owner, "GET", "/api/models")).json;
    expect(models.external).toBe(true);
    // What the connect card may offer comes from FORMS (key billing D8): Claude Code on a subscription and a key; Codex and DeepSeek
    // Harness on a subscription.
    expect(models.externalOffers).toEqual([
      { product: "claude_code", forms: { subscription: "full", key: "full" } },
      { product: "codex", forms: { subscription: "full" } },
      { product: "deepseek_harness", forms: { subscription: "full" } },
    ]);
    // Every route of this part is served, and only these are beyond the default app's (tests/readme.test.ts).
    const served = new Set(app.routeList.filter((r) => !r.derived).map((r) => `${r.method} ${r.url}`));
    for (const r of [...WHEN_WIRED, ...WITH_OR_WITHOUT_EXTERNAL]) expect([r, served.has(r)]).toEqual([r, true]);
    expect([...served].filter((r) => /external|connector|\/mcp\/|\/desk(?:\/|$)/.test(r)).sort()).toEqual([...WHEN_WIRED].sort());
    // A pairing code's routes are the only ones whose path parameter is a secret the log redacts (app.ts `redactUrl`): the owner's two
    // (the connector's status question carries its code in the body since EXT-3).
    expect([...served].filter((r) => r.includes(":code")).length).toBe(2);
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

  it("the window closed on the computer reaches the owner's open page by itself: told that the Agent changed, and read again it is offline", async () => {
    const { owner, pc, agentId } = await connected({ init: GOOD_INIT, text: "FAKE-ANSWER-1" });
    expect((await call(owner, "GET", `/api/agents/${agentId}`)).json.external).toMatchObject({ bound: true, online: true });
    const opened = await tryConnect(app, { ticket: await issueTicket(app, owner), origin: SITE });
    if (!("socket" in opened)) throw new Error(`the owner's page was refused: ${opened.status}`);
    const page = opened.socket;
    const from = page.events.length;
    pc.close();
    await page.waitFor((e) => e.type === "agent" && e.id === agentId, { from });
    expect((await call(owner, "GET", `/api/agents/${agentId}`)).json.external).toMatchObject({ bound: true, online: false });
  }, 60_000);

  it("made full on a subscription: a member's @ in a group and a person's own message are 留言 (no run, the sender told); the owner's 让它处理 has each answered where it was asked, by the owner's release", async () => {
    const { owner, pc, agentId } = await connected({ init: GOOD_INIT, text: "FAKE-ANSWER-GROUP" });
    const name = "书房的克劳德";
    // What creation gave it (profile.ts `FORMS`): the full form, on the subscription the card declared.
    expect((await db.query("select form, billing from external_agents where agent_id = $1", [agentId])).rows).toEqual([{ form: "full", billing: "subscription" }]);
    const tag = Math.floor(Math.random() * 1e9);
    const [mia, ned] = [await signUp(app, `wiredm${tag}`), await signUp(app, `wiredn${tag}`)];
    await db.query("update principals set display_name = case id when $1 then '主人乙' when $2 then '米娅' else '奈德' end where id in ($1, $2, $3)", [owner.id, mia.id, ned.id]);
    const launches = pc.fake.records().length;
    const runsIn = async (conversationId: string) =>
      (await db.query<{ id: string; status: string; caller: string | null; lane: string }>("select id, status, caller_id as caller, lane from agent_runs where agent_id = $1 and conversation_id = $2", [agentId, conversationId])).rows;
    const receiptsOf = async (who: Actor, conversationId: string, seq: number) =>
      ((await call(who, "GET", `/api/conversations/${conversationId}/messages`)).json.messages as Array<{ seq: number; receipts?: unknown }>).find((m) => m.seq === seq)?.receipts;
    /** The owner's 留言 list, its calls by seq; then 让它处理 of exactly the call at `seq`: its run. */
    const release = async (seq: number): Promise<string> => {
      const list = await call(owner, "GET", `/api/agents/${agentId}/waiting`);
      expect(list.json).toMatchObject({ form: "full", releasable: true, formLine: null });
      const calls = (list.json.groups as Array<{ calls: Array<{ id: string; seq: number }> }>).flatMap((g) => g.calls).filter((c) => c.seq === seq);
      expect(calls).toHaveLength(1);
      const pressed = await call(owner, "POST", `/api/agents/${agentId}/waiting/release`, { calls: [calls[0]!.id] });
      expect(pressed.status).toBe(200);
      expect(pressed.json.calls).toEqual([{ id: calls[0]!.id, outcome: "queued", runId: expect.any(String) }]);
      return pressed.json.calls[0].runId as string;
    };
    const askedBy = async (runId: string) => (await db.query("select seq::int, kind, authorised_by as by from external_run_asks where run_id = $1", [runId])).rows;

    // A group of the owner's with mia and ned; the owner adds the Agent. Mia @s it: kept as a 留言 — no run, nothing launched — and mia
    // is told (she alone).
    const g = await group(app, owner, "外接的群", [mia, ned]);
    expect((await call(owner, "POST", `/api/conversations/${g}/members`, { principalId: agentId })).status).toBe(201);
    const asked = await call(mia, "POST", `/api/conversations/${g}/messages`, { text: `@${name} 帮我看看这段`, clientTxn: "wired-mia-1", mentions: [{ id: agentId, start: 0, length: name.length + 1 }] });
    expect(asked.status).toBe(201);
    const seq = asked.json.message.seq as number;
    expect(await runsIn(g)).toEqual([]);
    expect(await receiptsOf(mia, g, seq)).toEqual([{ agentId, state: "waiting", text: WAITING_COPY.receipt(name, "主人乙") }]);
    expect(await receiptsOf(owner, g, seq)).toBeUndefined();
    expect(await receiptsOf(ned, g, seq)).toBeUndefined();
    // The owner's notice is decided after the send's commit (`pushAfterCommit`): read once it is there.
    const noticeIs = (text: string) => until(`the owner's notice ${text}`, async () => (await call(owner, "GET", `/api/agents/${agentId}/waiting`)).json.notice === text);
    await noticeIs(WAITING_COPY.noticeGroup("米娅", "外接的群", name));
    expect(pc.fake.records()).toHaveLength(launches);

    // 让它处理: one run, asked exactly mia's call by the owner's release, in mia's own lane; launched once, answered in the group.
    const runId = await release(seq);
    expect(await askedBy(runId)).toEqual([{ seq, kind: "owner_release", by: owner.id }]);
    await until("the answer in the group", async () => (await agentMessages(g, agentId)).length === 1, 30_000);
    expect(await agentMessages(g, agentId)).toEqual(["FAKE-ANSWER-GROUP"]);
    expect(await runsIn(g)).toEqual([{ id: runId, status: "done", caller: mia.id, lane: "others" }]);
    expect(pc.fake.records()).toHaveLength(launches + 1);
    expect(pc.fake.records().at(-1)!.stdin).toContain("帮我看看这段");
    await until("mia's receipt cleared", async () => JSON.stringify(await receiptsOf(mia, g, seq)) === "[]");

    // Ned's own conversation with the Agent (let in, as the add flow leaves it): his message is a 留言 too, answered once released.
    pc.fake.scenario({ init: GOOD_INIT, text: "FAKE-ANSWER-DIRECT" });
    const dm = await seedSocial(app, { owner, agentId, visitor: ned });
    const direct = await call(ned, "POST", `/api/conversations/${dm.conversationId}/messages`, { text: "你好，想请你帮个忙", clientTxn: "wired-ned-1" });
    expect(direct.status).toBe(201);
    const dseq = direct.json.message.seq as number;
    expect(await runsIn(dm.conversationId)).toEqual([]);
    expect(await receiptsOf(ned, dm.conversationId, dseq)).toEqual([{ agentId, state: "waiting", text: WAITING_COPY.receipt(name, "主人乙") }]);
    await noticeIs(WAITING_COPY.notice("奈德", name));
    const drun = await release(dseq);
    expect(await askedBy(drun)).toEqual([{ seq: dseq, kind: "owner_release", by: owner.id }]);
    await until("the answer to ned", async () => (await agentMessages(dm.conversationId, agentId)).length === 1, 30_000);
    expect(await agentMessages(dm.conversationId, agentId)).toEqual(["FAKE-ANSWER-DIRECT"]);
    expect(await runsIn(dm.conversationId)).toEqual([{ id: drun, status: "done", caller: ned.id, lane: "others" }]);
    expect(pc.fake.records()).toHaveLength(launches + 2);
    // Nothing waits any more.
    expect((await call(owner, "GET", `/api/agents/${agentId}/waiting`)).json.groups).toEqual([]);
  }, 120_000);

  it("an empty answer is not an answer (found live 2026-12-11): a member's @ released by the owner, the product saying nothing twice — launched twice in the one run, the second reminded; nothing posted, the run failed; the asker shown the Agent could not reply, the owner the failure", async () => {
    const { owner, pc, agentId } = await connected({ init: GOOD_INIT, texts: ["", " \n"] });
    const name = "书房的克劳德";
    const tag = Math.floor(Math.random() * 1e9);
    const mia = await signUp(app, `wiredq${tag}`);
    await db.query("update principals set display_name = '主人乙' where id = $1", [owner.id]);
    const g = await group(app, owner, "外接的群", [mia, await signUp(app, `wiredr${tag}`)]);
    expect((await call(owner, "POST", `/api/conversations/${g}/members`, { principalId: agentId })).status).toBe(201);
    const asked = await call(mia, "POST", `/api/conversations/${g}/messages`, { text: `@${name} 帮我看看这段`, clientTxn: "wired-mia-empty", mentions: [{ id: agentId, start: 0, length: name.length + 1 }] });
    expect(asked.status).toBe(201);
    const seq = asked.json.message.seq as number;
    const waiting = await until("mia's 留言", async () => {
      const list = await call(owner, "GET", `/api/agents/${agentId}/waiting`);
      return (list.json.groups as Array<{ calls: Array<{ id: string; seq: number }> }>).flatMap((x) => x.calls).find((c) => c.seq === seq);
    });
    const pressed = await call(owner, "POST", `/api/agents/${agentId}/waiting/release`, { calls: [waiting.id] });
    expect(pressed.status).toBe(200);
    const runId = pressed.json.calls[0].runId as string;
    const ended = await until("the run's end", async () => {
      const r = (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where id = $1", [runId])).rows[0];
      return r && r.status !== "queued" && r.status !== "running" ? r : null;
    }, 30_000);
    expect(ended).toEqual({ status: "failed", error: "agent_error" });
    // Launched twice in the one run: the second with the run's message and the reminder as its last line. Said a failure, never an answer.
    const [first, second, ...more] = pc.fake.records();
    expect(more).toEqual([]);
    expect(second!.stdin).toBe(`${first!.stdin}\n${EMPTY_REMINDER}\n`);
    expect(pc.events.some((e) => e.type === "run_failed" && e.code === "empty_answer")).toBe(true);
    expect(pc.events.some((e) => e.type === "answered")).toBe(false);
    // Nothing in the Agent's name, anywhere.
    expect(await agentMessages(g, agentId)).toEqual([]);
    // Mia, who asked: the Agent could not reply (the web: 「{name}暂时无法回复」), and her 留言 is with the owner again (as after any failure).
    expect((await call(mia, "GET", `/api/conversations/${g}/runs`)).json.runs).toEqual([{ agentId, state: "unavailable" }]);
    const receipts = ((await call(mia, "GET", `/api/conversations/${g}/messages`)).json.messages as Array<{ seq: number; receipts?: unknown }>).find((m) => m.seq === seq)?.receipts;
    expect(receipts).toEqual([{ agentId, state: "waiting", text: WAITING_COPY.receipt(name, "主人乙") }]);
    // The owner: the failure, 重试 offered (the web: 「Claude Code 出错了，这次没有回复。可以重试。」), mia's call in the 留言 list again.
    expect((await call(owner, "GET", `/api/conversations/${g}/runs`)).json.runs).toEqual([
      { agentId, state: "unavailable", run: expect.objectContaining({ id: runId, status: "failed", error: "agent_error", retryable: true }) },
    ]);
    const again = (await call(owner, "GET", `/api/agents/${agentId}/waiting`)).json.groups as Array<{ calls: Array<{ id: string; seq: number }> }>;
    expect(again.flatMap((x) => x.calls).filter((c) => c.seq === seq)).toHaveLength(1);
  }, 120_000);

  it("a reply of an external Agent in a group: a member is pushed what they read — nothing while it waits for the owner's computer, replying once it runs", async () => {
    await listen();
    const tag = Math.floor(Math.random() * 1e9);
    const [owner, mia] = [await signUp(app, `wiredo${tag}`), await signUp(app, `wiredp${tag}`)];
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
    const agentId = agent.id as string;
    const g = await group(app, owner, "外接的群", [mia, await signUp(app, `wireds${tag}`)]);
    expect((await call(owner, "POST", `/api/conversations/${g}/members`, { principalId: agentId })).status).toBe(201);
    const said = await call(owner, "POST", `/api/conversations/${g}/messages`, { text: "大家好", clientTxn: "wired-push-1" });
    // Its owner's computer is away: what it is asked stays queued.
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agentId]);
    await db.query(
      `with c as (insert into external_connections (owner_id, kind, machine, public_key) values ($2, 'connector', 'laptop', 'pk') returning id)
       insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) select $1, id, 'claude_code', 'local', 'cli', 'key', 'key', 'full' from c`,
      [agentId, owner.id],
    );
    const run = (await db.query<RunRow>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint], $4, 'human') returning *`,
      [g, agentId, owner.id, said.json.message.seq],
    )).rows[0]!;
    const opened = await tryConnect(app, { ticket: await issueTicket(app, mia), origin: SITE });
    if (!("socket" in opened)) throw new Error(`the member's page was refused: ${opened.status}`);
    cleanups.push(() => closeAllSockets());
    const page = opened.socket;
    const read = async () => ((await call(mia, "GET", `/api/conversations/${g}/runs`)).json.runs as Array<{ agentId: string; state: string }>).find((r) => r.agentId === agentId)?.state ?? null;
    for (const [status, state] of [["queued", null], ["running", "replying"]] as const) {
      await db.query("update agent_runs set status = $2, started_at = case when $2 = 'running' then now() end where id = $1", [run.id, status]);
      const from = page.events.length;
      app.realtime.pushRunState(g, run.id);
      const pushed = await page.next((e) => e.type === "run" && e.conversationId === g, { from });
      expect([status, pushed.state, await read()]).toEqual([status, state, state]);
    }
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [run.id]);
  }, 60_000);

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
