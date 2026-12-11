import { describe, expect, it } from "vitest";
import { claim, makeKey, status, type StubPost } from "../../../connector-stub/pair.mjs";
import { BOUNDS_KEY_LAUNCH, externalOffersOf, formOf } from "../../src/agents/external/profile.ts";
import { WAITING_COPY } from "../../src/agents/external/waiting.ts";
import { companyLine } from "../../src/conversations/system.ts";
import { group, signUp, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { seedSocial, SOCIAL_ON } from "../helpers/social.ts";

/**
 * One connector, several products, Order step 2 (docs/design/2026-12-10-connector-several-products.md): CODEX OPENED ON A SUBSCRIPTION
 * (2026-12-11, after the controller's real-machine check of the connector's own launch) — `FORMS.codex = {subscription: "full"}` and no key
 * form (its key launch was not run; it cannot bound one: `BOUNDS_KEY_LAUNCH` false). Through the real routes of the app as app.ts builds
 * it with `EXTERNAL {"enabled": true}`: a computer's claim that found Codex (the stub connector), 确认 binding Codex, the Agent made `full`
 * on its subscription; a key refused as not offered; and others reaching it exactly as Claude Code on a subscription — a member's @ in a
 * group and a person's own message wait as 留言 its owner may release. Nothing is launched (no connector runs here).
 */
const { app, db } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }) }, config: SOCIAL_ON, agentWorker: false });

const call = async (actor: Actor, method: "GET" | "POST", url: string, body?: unknown) => {
  const res = await app.inject({ method, url, headers: { cookie: actor.cookie }, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
};
const post: StubPost = async (path, body) => {
  const res = await app.inject({ method: "POST", url: path, payload: body as object });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
};

const NAME = "阿克斯";
let n = 0;
const tag = () => `${++n}x${Math.floor(Math.random() * 1e6)}`;

/** An owner's computer that found `products` paired through the real routes, 确认 binding Codex: its connection. */
async function codexConnection(products: string[] = ["claude_code", "codex"]): Promise<{ a: Actor; connectionId: string }> {
  const a = await signUp(app, `cdx${tag()}`);
  await db.query("update principals set display_name = '主人乙' where id = $1", [a.id]);
  const made = await call(a, "POST", "/api/external/pairings", {});
  expect(made.status).toBe(201);
  const key = makeKey();
  const c = await claim(post, { code: made.json.code, key, machine: "书房的电脑", os: "windows", products });
  if (!c.ok) throw new Error(`claim refused ${c.status}`);
  const ok = await call(a, "POST", `/api/external/pairings/${made.json.code}/confirm`, { check: c.check, product: "codex" });
  expect(ok.status).toBe(200);
  // The connector is told the product it keeps with the pairing.
  expect(await status(post, made.json.code, key)).toMatchObject({ ok: true, state: "confirmed", connectionId: ok.json.connectionId, product: "codex" });
  return { a, connectionId: ok.json.connectionId as string };
}
const create = (a: Actor, connectionId: string, billing: "subscription" | "key") =>
  call(a, "POST", "/api/external/agents", { connectionId, product: "codex", billing, namePart: `cx${Math.floor(Math.random() * 1e6)}`, name: NAME });

describe("Codex on a subscription (FORMS, 2026-12-11)", () => {
  it("opened on a subscription alone, `full`; never on a key (not offered at all: the key launch was not run, and it cannot bound one)", async () => {
    expect(formOf("codex", "subscription")).toBe("full");
    expect(formOf("codex", "key")).toBeNull();
    expect(BOUNDS_KEY_LAUNCH.codex).toBe(false);
    expect(externalOffersOf(["codex"])).toEqual([{ product: "codex", forms: { subscription: "full" } }]);
    // What the connect card is offered: Claude Code as before, then Codex on a subscription (then DeepSeek Harness's plugin, 2026-12-11).
    const owner = await signUp(app, `cdxm${tag()}`);
    expect((await call(owner, "GET", "/api/models")).json.externalOffers).toEqual([
      { product: "claude_code", forms: { subscription: "full", key: "full" } },
      { product: "codex", forms: { subscription: "full" } },
      { product: "deepseek_harness", forms: { subscription: "full" } },
    ]);
    // Its processor is OpenAI whatever a self-check reads (the connector's launch fixes the vendor).
    expect(companyLine("阿克", { product: "codex", processor: null })).toBe("阿克 是外接的 Codex，阿克 读到的内容会交给 OpenAI 处理和保存。");
  });

  it("a Codex Agent made on a connection whose computer found Codex and that 确认 bound to it: accepted, `full` on its subscription", async () => {
    const { a, connectionId } = await codexConnection(["codex"]);
    const made = await create(a, connectionId, "subscription");
    expect(made.status).toBe(201);
    expect(made.json.external).toEqual({ product: "codex", billing: "subscription", form: "full", connectionId });
    expect((await db.query("select product, family, route, billing, billing_seen, form from external_agents where agent_id = $1", [made.json.id])).rows).toEqual([
      { product: "codex", family: "local", route: "cli", billing: "subscription", billing_seen: "unknown", form: "full" },
    ]);
    // Bound to Codex: a Claude Code Agent is not made on it.
    const other = await call(a, "POST", "/api/external/agents", { connectionId, product: "claude_code", billing: "subscription", namePart: "ccx", name: "克劳德" });
    expect([other.status, other.json.error]).toEqual([409, "product_mismatch"]);
  });

  it("a key for Codex is not offered: creation on a key is 409 `not_offered` with a plain sentence, nothing made — the window holding an OpenAI key changes nothing", async () => {
    const { a, connectionId } = await codexConnection();
    await db.query("update external_connections set capabilities = $2::jsonb where id = $1", [connectionId, JSON.stringify({ key: true, products: true })]);
    const keyed = await create(a, connectionId, "key");
    expect([keyed.status, keyed.json.error]).toEqual([409, "not_offered"]);
    expect(keyed.json.message).toBe("Codex 用这种付费方式暂时还不能连接，请选另一种付费方式。");
    expect((await db.query("select 1 from external_agents where connection_id = $1", [connectionId])).rowCount).toBe(0);
  });

  it("a visitor's @ in a group and a person's own message wait for its owner as for Claude Code on a subscription — no run, the sender told; the owner may release them", async () => {
    const { a, connectionId } = await codexConnection();
    const made = await create(a, connectionId, "subscription");
    expect(made.status).toBe(201);
    const y = made.json.id as string;
    const k = tag();
    const [mia, ned] = [await signUp(app, `cdxa${k}`), await signUp(app, `cdxb${k}`)];
    const runsIn = async (conversationId: string) =>
      (await db.query<{ status: string; caller: string | null; lane: string }>("select status, caller_id as caller, lane from agent_runs where agent_id = $1 and conversation_id = $2", [y, conversationId])).rows;
    const receiptsOf = async (who: Actor, conversationId: string, seq: number) =>
      ((await call(who, "GET", `/api/conversations/${conversationId}/messages`)).json.messages as Array<{ seq: number; receipts?: unknown }>).find((m) => m.seq === seq)?.receipts;

    const g = await group(app, a, "外接的群", [mia, ned]);
    expect((await call(a, "POST", `/api/conversations/${g}/members`, { principalId: y })).status).toBe(201);
    const asked = await call(mia, "POST", `/api/conversations/${g}/messages`, { text: `@${NAME} 帮我看看这段`, clientTxn: `cdx-mia-${k}`, mentions: [{ id: y, start: 0, length: NAME.length + 1 }] });
    expect(asked.status).toBe(201);
    const seq = asked.json.message.seq as number;
    expect(await runsIn(g)).toEqual([]);
    expect(await receiptsOf(mia, g, seq)).toEqual([{ agentId: y, state: "waiting", text: WAITING_COPY.receipt(NAME, "主人乙") }]);

    const dm = await seedSocial(app, { owner: a, agentId: y, visitor: ned });
    const direct = await call(ned, "POST", `/api/conversations/${dm.conversationId}/messages`, { text: "你好，想请你帮个忙", clientTxn: `cdx-ned-${k}` });
    expect(direct.status).toBe(201);
    expect(await runsIn(dm.conversationId)).toEqual([]);
    expect(await receiptsOf(ned, dm.conversationId, direct.json.message.seq as number)).toEqual([{ agentId: y, state: "waiting", text: WAITING_COPY.receipt(NAME, "主人乙") }]);

    // The owner's 留言 list: `full` — releasable; both calls, each found by its conversation.
    const list = await call(a, "GET", `/api/agents/${y}/waiting`);
    expect(list.json).toMatchObject({ form: "full", releasable: true });
    const groups = list.json.groups as Array<{ conversation: { id: string }; calls: Array<{ id: string; seq: number }> }>;
    expect(groups.flatMap((x) => x.calls)).toHaveLength(2);
    const callsIn = (conversationId: string) => groups.filter((x) => x.conversation.id === conversationId).flatMap((x) => x.calls);
    const mine = callsIn(g);
    const theirs = callsIn(dm.conversationId);
    expect(mine.map((c) => c.seq)).toEqual([seq]);
    expect(theirs.map((c) => c.seq)).toEqual([direct.json.message.seq]);

    // (Review HARDEN) A visitor — the one whose message waits, or the one whose call waits — releases nothing: the 404 of an Agent that is
    // not theirs, and no run anywhere.
    const allRuns = async () => Number((await db.query<{ n: string }>("select count(*)::text as n from agent_runs where agent_id = $1", [y])).rows[0]!.n);
    for (const visitor of [ned, mia]) {
      const tried = await call(visitor, "POST", `/api/agents/${y}/waiting/release`, { calls: [mine[0]!.id, theirs[0]!.id] });
      expect(tried.status).toBe(404);
    }
    expect(await allRuns()).toBe(0);

    // 让它处理 of mia's call queues one run in her lane, asked by the owner's release; then the person's own message, the same.
    const released = await call(a, "POST", `/api/agents/${y}/waiting/release`, { calls: [mine[0]!.id] });
    expect(released.status).toBe(200);
    expect(released.json.calls).toEqual([{ id: mine[0]!.id, outcome: "queued", runId: expect.any(String) }]);
    expect(await runsIn(g)).toEqual([{ status: "queued", caller: mia.id, lane: "others" }]);
    const releasedDm = await call(a, "POST", `/api/agents/${y}/waiting/release`, { calls: [theirs[0]!.id] });
    expect(releasedDm.status).toBe(200);
    expect(releasedDm.json.calls).toEqual([{ id: theirs[0]!.id, outcome: "queued", runId: expect.any(String) }]);
    expect(await runsIn(dm.conversationId)).toEqual([expect.objectContaining({ status: "queued", caller: ned.id })]);
    expect(await allRuns()).toBe(2);
  });
});
