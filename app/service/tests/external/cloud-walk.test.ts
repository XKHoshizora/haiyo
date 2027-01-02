import { describe, expect, it } from "vitest";
import { hubControl } from "../../src/agents/external/contracts.ts";
import type { ExternalHub } from "../../src/agents/external/hub.ts";
import { befriend, signUp, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { browserOf, CloudClient, connect, consent, VENDORS } from "../helpers/cloud.ts";
import { WHEN_CLOUD } from "../helpers/external-routes.ts";
import { useApp } from "../helpers/harness.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * Assistants in a vendor's cloud, connected by URL (docs/design/2026-12-13-haiyo-mcp-connector.md, "First slice, 2026-12-16"): THE WHOLE WAY,
 * as app.ts builds it, walked by a scripted client that knows only the address its owner pasted (tests/helpers/cloud.ts). The attacks have
 * a file of their own (cloud-attacks.test.ts).
 */
const { app, db } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true, cloud: ["claude_app", "chatgpt", "grok"] }) }, config: SOCIAL_ON, agentWorker: false });

let n = 0;
const person = (): Promise<Actor> => signUp(app, `cw${++n}x${Math.floor(Math.random() * 1e6)}`);
const call = async (actor: Actor, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown) => {
  const res = await app.inject({ method, url, headers: { cookie: actor.cookie }, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
};
const say = async (owner: Actor, conversationId: string, text: string, over: Record<string, unknown> = {}): Promise<number> => {
  const res = await call(owner, "POST", `/api/conversations/${conversationId}/messages`, { text, clientTxn: `w${++n}`, ...over });
  if (res.status !== 201) throw new Error(`not sent: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json.message.seq;
};
const answersIn = async (conversationId: string, agentId: string): Promise<string[]> =>
  (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 and kind = 'text' order by seq", [conversationId, agentId])).rows.map((r) => r.text);
const runsIn = async (conversationId: string) =>
  (await db.query<{ status: string; error: string | null; billing: string | null; source: string | null }>("select status, error, billing, source from agent_runs where conversation_id = $1 order by created_at, id", [conversationId])).rows;
const sweep = () => (hubControl() as ExternalHub).sweep();

describe("an assistant connected by URL, from the address to the answer and to 断开", () => {
  it.each([
    ["claude_app", "Claude", "claude.ai", "Anthropic"],
    ["chatgpt", "ChatGPT", "chatgpt.com", "OpenAI"],
    ["grok", "Grok Bot", "www.cursor.com", "xAI"],
  ] as const)("%s: the 401, the sign-in, one Agent, an answered message, a refresh, and the owner takes it away", async (id, name, host, processor) => {
    const owner = await person();
    const client = new CloudClient(app, VENDORS[id]);

    // 1. It knows the address alone. The 401 leads it to who signs people in; it registers itself.
    await client.discover();
    const registered = await client.register();
    expect([registered.status, registered.json.redirect_uris, registered.json.token_endpoint_auth_method]).toEqual([201, [VENDORS[id].redirect], "none"]);
    expect(registered.json).not.toHaveProperty("client_secret");

    // 2. Its owner's browser: Haiyo's own page says which app asks and where it goes back to, and offers nothing of anybody's yet.
    const browser = browserOf(app, owner);
    const begun = client.begin();
    const request = (await browser.open(begun.url))!;
    expect((await browser.ask(request)).json).toEqual({ product: id, name, host, processor, agents: [] });
    // (Read again, as a reload of the page does.)
    expect((await browser.ask(request)).status).toBe(200);
    const pressed = await browser.approve(request, { name: "出差时的我", namePart: "travel" });
    expect(pressed.status).toBe(200);

    // 3. One Agent, made, and 未连接 until the code is exchanged.
    const listed = async () => (await call(owner, "GET", "/api/agents")).json.agents.find((a: any) => a.name === "出差时的我");
    const before = await listed();
    expect(before.external).toMatchObject({ product: id, mark: `外接 · ${name}`, family: "hosted", route: "mcp", form: "owner_only", billing: "subscription", bound: false });
    expect([before.model, before.memory, before.proactive, before.sharedNotes]).toEqual([null, false, false, false]);
    // (Web search is not in the view while this site offers none: what is stored is read.)
    expect((await db.query<{ web: boolean }>("select web_search as web from agents where principal_id = $1", [before.id])).rows[0]!.web).toBe(false);
    const code = client.callback(begun, pressed.json.redirect);
    const tokens = await client.exchange(begun, code);
    expect([tokens.status, tokens.json.token_type, tokens.json.expires_in, tokens.json.scope, tokens.headers["cache-control"]]).toEqual([200, "Bearer", 900, "haiyo.agent", "no-store"]);
    const agent = await listed();
    expect(agent.external.bound).toBe(true);

    // 4. What it finds: two tools, nothing waiting.
    if (VENDORS[id].modern) {
      const found = await client.rpc("server/discover");
      expect(found.json.result).toMatchObject({ resultType: "complete", supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"], capabilities: { tools: {} }, cacheScope: "public" });
    } else {
      const hello = await client.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "x", version: "1" } });
      expect(hello.json.result).toMatchObject({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "haiyo" } });
      expect(hello.headers).not.toHaveProperty("mcp-session-id");
      const ready = await client.http("POST", "http://localhost:5173/api/mcp", { json: { jsonrpc: "2.0", method: "notifications/initialized" }, headers: { authorization: `Bearer ${client.access}` } });
      expect([ready.status, ready.json]).toEqual([202, null]);
    }
    const tools = (await client.rpc("tools/list")).json.result.tools;
    expect(tools.map((t: any) => [t.name, t.annotations.readOnlyHint, t.annotations.destructiveHint, t.annotations.openWorldHint])).toEqual([
      ["haiyo_waiting", true, false, false],
      ["haiyo_answer", false, false, false],
    ]);
    expect((await client.tool("haiyo_waiting")).said).toEqual({ waiting: [], earlier: [], next: "Nothing is waiting." });

    // 5. The owner writes twice. The assistant looks, reads exactly that, and answers both lines once.
    await say(owner, agent.conversationId, "周三的航班几点？");
    await say(owner, agent.conversationId, "还有，酒店订好了吗");
    const looked = await client.tool("haiyo_waiting");
    expect(looked.said.waiting).toHaveLength(1);
    expect(looked.said.waiting[0].lines.map((l: any) => l.text)).toEqual(["周三的航班几点？", "还有，酒店订好了吗"]);
    expect(looked.said.earlier).toEqual([]);
    const { item } = looked.said.waiting[0];
    const sent = await client.tool("haiyo_answer", { item, text: "九点四十起飞，酒店订好了。" });
    expect([sent.isError, sent.said.status]).toEqual([false, "posted"]);
    expect(await answersIn(agent.conversationId, agent.id)).toEqual(["九点四十起飞，酒店订好了。"]);
    // (Its owner's own allowance: the site paid nothing, held nothing, recorded no use.)
    expect(await runsIn(agent.conversationId)).toEqual([{ status: "done", error: null, billing: "subscription", source: "external" }]);
    // (Settled as every external run is, migration 102: one row of its own, nothing charged to anybody.)
    const used = await db.query("select source, cost_micro::int as cost, (free_micro + balance_micro + forgiven_micro)::int as charged from usage_records where agent_id = $1", [agent.id]);
    expect(used.rows).toEqual([{ source: "external", cost: 0, charged: 0 }]);
    // The answer lost on its way and sent again: answered once.
    const again = await client.tool("haiyo_answer", { item, text: "九点四十起飞，酒店订好了。" });
    expect([again.isError, again.said.status]).toEqual([false, "answered"]);
    expect(await answersIn(agent.conversationId, agent.id)).toHaveLength(1);

    // 6. The next question comes with the owner's earlier lines, and never with an answer of the Agent's.
    await say(owner, agent.conversationId, "那登机口呢");
    const next = await client.tool("haiyo_waiting");
    expect(next.said.waiting[0].lines.map((l: any) => l.text)).toEqual(["那登机口呢"]);
    expect(next.said.earlier.map((l: any) => l.text)).toEqual(["周三的航班几点？", "还有，酒店订好了吗"]);
    expect(next.raw).not.toContain("九点四十");

    // 7. A quarter of an hour on: a 401, a refresh, and it goes on where it was.
    await db.query("update external_tokens set expires_at = now() - interval '1 second' where kind = 'access'");
    expect((await client.rpc("tools/list")).status).toBe(401);
    const spent = client.refresh;
    expect((await client.refreshNow()).status).toBe(200);
    expect(client.refresh).not.toBe(spent);
    expect((await client.tool("haiyo_answer", { item: next.said.waiting[0].item, text: "B12。" })).said.status).toBe("posted");

    // 8. The owner takes the connection away on Haiyo's page: nothing it holds opens anything, and what waited is ended.
    await say(owner, agent.conversationId, "再问一句");
    expect((await call(owner, "POST", `/api/agents/${agent.id}/external/disconnect`, {})).status).toBe(204);
    expect((await listed()).external.bound).toBe(false);
    const dead = await client.rpc("tools/list");
    expect([dead.status, String(dead.headers["www-authenticate"])]).toEqual([401, expect.stringContaining('error="invalid_token"')]);
    const over = await client.refreshNow();
    expect([over.status, over.json.error]).toEqual([400, "invalid_grant"]);
    expect((await runsIn(agent.conversationId)).at(-1)!.status).toBe("cancelled");

    // 9. It connects again, to the same Agent: the page offers that one, and the client it registered is still good.
    const second = client.begin();
    const anew = (await browser.open(second.url))!;
    expect((await browser.ask(anew)).json.agents).toEqual([{ id: agent.id, name: "出差时的我", connected: false }]);
    const back = await browser.approve(anew, { agentId: agent.id });
    expect((await client.exchange(second, client.callback(second, back.json.redirect))).status).toBe(200);
    await say(owner, agent.conversationId, "回来了吗");
    expect((await client.tool("haiyo_waiting")).said.waiting[0].lines.map((l: any) => l.text)).toEqual(["回来了吗"]);
  });

  it("取消 tells the assistant so, and makes nothing", async () => {
    const owner = await person();
    const client = new CloudClient(app, VENDORS.claude_app);
    await client.discover();
    await client.register();
    const browser = browserOf(app, owner);
    const begun = client.begin();
    const request = (await browser.open(begun.url))!;
    await browser.ask(request);
    const no = await browser.deny(request);
    expect(() => client.callback(begun, no.json.redirect)).toThrow("access_denied");
    expect((await call(owner, "GET", "/api/agents")).json.agents).toEqual([]);
    // (Answered: it cannot be answered again.)
    expect((await browser.approve(request, { name: "晚了", namePart: "late" })).json.error).toBe("connect_gone");
  });

  it("the connect card is told the address and which are open, and the site serves each of their routes", async () => {
    const owner = await person();
    expect((await call(owner, "GET", "/api/models")).json.externalCloud).toEqual({ address: "http://localhost:5173/api/mcp", products: ["claude_app", "chatgpt", "grok"] });
    const served = app.routeList.filter((r) => !r.derived).map((r) => `${r.method} ${r.url}`);
    expect(WHEN_CLOUD.filter((r) => !served.includes(r))).toEqual([]);
  });
});

describe("what the owner sees of it", () => {
  it("a line written while the assistant was answering is answered with it or not at all: it is sent back to look again", async () => {
    const owner = await person();
    const c = await connect(app, owner, VENDORS.claude_app);
    await say(owner, c.conversationId, "帮我订周三的票");
    const { item } = (await c.client.tool("haiyo_waiting")).said.waiting[0];
    await say(owner, c.conversationId, "等等，改成周四");
    const late = await c.client.tool("haiyo_answer", { item, text: "周三的订好了" });
    expect([late.isError, late.said.next]).toEqual([true, expect.stringContaining("written more")]);
    expect(await answersIn(c.conversationId, c.agentId)).toEqual([]);
    const now = (await c.client.tool("haiyo_waiting")).said.waiting[0];
    expect(now.lines.map((l: any) => l.text)).toEqual(["帮我订周三的票", "等等，改成周四"]);
    expect((await c.client.tool("haiyo_answer", { item: now.item, text: "周四的订好了" })).said.status).toBe("posted");
  });

  it("what the owner clears on their own side it still reads: they did write it, and only their view is empty", async () => {
    const owner = await person();
    const c = await connect(app, owner, VENDORS.claude_app);
    await say(owner, c.conversationId, "我对花生过敏");
    const before = (await c.client.tool("haiyo_waiting")).said.waiting[0];
    expect((await c.client.tool("haiyo_answer", { item: before.item, text: "记下了" })).said.status).toBe("posted");
    const asked = await say(owner, c.conversationId, "帮我点个外卖");
    expect((await call(owner, "PUT", `/api/conversations/${c.conversationId}/cleared`, { seq: asked })).status).toBe(200);
    expect((await call(owner, "GET", `/api/conversations/${c.conversationId}/messages?limit=30`)).json.messages).toEqual([]);
    const { said } = await c.client.tool("haiyo_waiting");
    expect([said.waiting[0].lines.map((l: any) => l.text), said.earlier.map((l: any) => l.text)]).toEqual([["帮我点个外卖"], ["我对花生过敏"]]);
    expect((await c.client.tool("haiyo_answer", { item: said.waiting[0].item, text: "点了不含花生的" })).said.status).toBe("posted");
    expect((await call(owner, "GET", `/api/conversations/${c.conversationId}/messages?limit=30`)).json.messages.map((m: any) => m.text)).toEqual(["点了不含花生的"]);
  });

  it("two sessions of the assistant answer at once: one answer lands", async () => {
    const owner = await person();
    const c = await connect(app, owner, VENDORS.claude_app);
    await say(owner, c.conversationId, "在吗");
    const { item } = (await c.client.tool("haiyo_waiting")).said.waiting[0];
    const both = await Promise.all([c.client.tool("haiyo_answer", { item, text: "在" }), c.client.tool("haiyo_answer", { item, text: "我在" })]);
    expect(both.map((b) => b.said.status).sort()).toEqual(["answered", "posted"]);
    expect(await answersIn(c.conversationId, c.agentId)).toHaveLength(1);
  });

  it("looking changes nothing: no read mark, no run started, nothing pushed on", async () => {
    const owner = await person();
    const c = await connect(app, owner, VENDORS.claude_app);
    await say(owner, c.conversationId, "看看");
    const state = async () => JSON.stringify((await db.query("select r.*, (select json_agg(m order by m.principal_id) from memberships m where m.conversation_id = r.conversation_id) as seats from agent_runs r where r.agent_id = $1", [c.agentId])).rows);
    const before = await state();
    for (let i = 0; i < 3; i += 1) expect((await c.client.tool("haiyo_waiting")).said.waiting).toHaveLength(1);
    expect(await state()).toBe(before);
  });

  it("停止 takes the message back: an answer to it is not posted", async () => {
    const owner = await person();
    const c = await connect(app, owner, VENDORS.claude_app);
    await say(owner, c.conversationId, "算了这个");
    const { item } = (await c.client.tool("haiyo_waiting")).said.waiting[0];
    const run = (await db.query<{ id: string }>("select id from agent_runs where agent_id = $1", [c.agentId])).rows[0]!.id;
    expect((await call(owner, "POST", `/api/conversations/${c.conversationId}/runs/${run}/stop`, {})).status).toBeLessThan(300);
    const late = await c.client.tool("haiyo_answer", { item, text: "好" });
    expect([late.isError, await answersIn(c.conversationId, c.agentId)]).toEqual([true, []]);
  });

  it("what the owner wrote waits a week for an assistant that looks when it is asked to, then is said not to have been answered", async () => {
    const owner = await person();
    const c = await connect(app, owner, VENDORS.claude_app);
    await say(owner, c.conversationId, "不急，有空看");
    await sweep();
    const run = async () => (await db.query<{ status: string; error: string | null; days: number }>("select status, error, round(extract(epoch from deadline_at - created_at) / 86400)::int as days from agent_runs where agent_id = $1", [c.agentId])).rows[0];
    expect(await run()).toEqual({ status: "queued", error: null, days: 7 });
    await db.query("update agent_runs set deadline_at = now() - interval '1 second' where agent_id = $1", [c.agentId]);
    expect((await c.client.tool("haiyo_waiting")).said.waiting).toEqual([]);
    await sweep();
    expect(await run()).toMatchObject({ status: "failed", error: "agent_no_answer" });
  });

  it("a connection whose last token ran out unused is said to be gone, and old rows are cleared", async () => {
    const owner = await person();
    const c = await connect(app, owner, VENDORS.claude_app);
    await sweep();
    expect((await c.client.rpc("tools/list")).status).toBe(200);
    await db.query("update external_tokens set expires_at = now() - interval '2 days'");
    await db.query("update external_oauth_requests set expires_at = now() - interval '2 days'");
    await sweep();
    expect((await call(owner, "GET", `/api/agents/${c.agentId}`)).json.external.bound).toBe(false);
    expect((await db.query("select (select count(*) from external_tokens)::int as tokens, (select count(*) from external_oauth_requests)::int as requests")).rows[0]).toEqual({ tokens: 0, requests: 0 });
    // (The client it registered is kept nowhere and is good still: its next sign-in begins.)
    expect(await browserOf(app, owner).open(c.client.begin().url)).not.toBeNull();
  });

  it("it stays in the private chat: not in a group, no computer to pair, no test message", async () => {
    const owner = await person();
    const friend = await person();
    await befriend(app, owner, friend);
    const c = await connect(app, owner, VENDORS.claude_app);
    const made = await call(owner, "POST", "/api/conversations", { title: "一起", memberIds: [friend.id, (await person()).id].slice(0, 1), agentIds: [c.agentId] });
    expect([made.status, made.json.error]).toEqual([409, "private_only"]);
    const other = await person();
    await befriend(app, owner, other);
    const group = (await call(owner, "POST", "/api/conversations", { title: "三人", memberIds: [friend.id, other.id] })).json.id;
    const added = await call(owner, "POST", `/api/conversations/${group}/members`, { principalId: c.agentId });
    expect([added.status, added.json.error]).toEqual([409, "private_only"]);
    for (const [url, body] of [["/api/external/pairings", { agentId: c.agentId }], [`/api/external/agents/${c.agentId}/test`, {}]] as const) {
      const res = await call(owner, "POST", url, body);
      expect([url, res.status, res.json.error]).toEqual([url, 409, "by_url"]);
    }
  });

  it("an answer in the owner's name for this Agent is marked as what it is", async () => {
    const owner = await person();
    const c = await connect(app, owner, VENDORS.chatgpt);
    await say(owner, c.conversationId, "你好");
    await c.client.tool("haiyo_answer", { item: (await c.client.tool("haiyo_waiting")).said.waiting[0].item, text: "你好。" });
    const page = (await call(owner, "GET", `/api/conversations/${c.conversationId}/messages`)).json.messages;
    expect(page.at(-1).via).toEqual({ source: "external", product: "chatgpt", label: "ChatGPT", billing: "subscription", processor: "OpenAI" });
  });

  it("replacing a live connection is the owner's explicit choice, and ends the old one", async () => {
    const owner = await person();
    const c = await connect(app, owner, VENDORS.claude_app);
    const other = new CloudClient(app, VENDORS.claude_app);
    await other.discover();
    await other.register();
    const { begun, code } = await consent(app, owner, other, { agentId: c.agentId });
    // (Until the code is exchanged the old one goes on.)
    expect((await c.client.rpc("tools/list")).status).toBe(200);
    expect((await other.exchange(begun, code)).status).toBe(200);
    expect((await c.client.rpc("tools/list")).status).toBe(401);
    expect((await c.client.refreshNow()).json.error).toBe("invalid_grant");
    // (And the old one's refresh, shown after that, does not touch the new one.)
    expect((await other.rpc("tools/list")).status).toBe(200);
  });
});
