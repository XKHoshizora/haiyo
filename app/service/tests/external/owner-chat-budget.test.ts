import { sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { claim, makeKey } from "../../../connector-stub/pair.mjs";
import { signUp, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * The plugin page's own chat spends the owner's OWN budgets of the web (docs/design/2026-12-11-dsh-plugin-own-chat.md §How 4): a send the
 * web's send budget (120 a minute per principal × RATE_LIMIT_SCALE), a read the web's message-list budget — the SAME limiter instances
 * (messages/routes.ts `registerMessageRoutes` hands them over), so one way in used up is the other refused, either way round. A desk turn
 * (docs/design/2026-12-12-dsh-native-session.md, ruling 1) spends the same send budget, once. At scale 0.5: 60 of each a minute. (The
 * scale's other numbers stay out of the way: 5 registrations a minute from this file's one address — the five owners —, 15 owner writes,
 * 600 requests in all, this file making about 360.)
 */
const SCALE = 0.5;
const { app, db } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }), RATE_LIMIT_SCALE: String(SCALE) }, agentWorker: false });
const BUDGET = Math.round(120 * SCALE);

const READ = "/api/connector/chat/read";
const SEND = "/api/connector/chat/send";
const TURN = "/api/connector/chat/turn";
const LIMITED = { status: 429, json: { refused: "limited" } };

const call = async (actor: Actor, method: "GET" | "POST", url: string, body?: unknown) => {
  const res = await app.inject({ method, url, headers: { cookie: actor.cookie }, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
};

let n = 0;
type Key = ReturnType<typeof makeKey>;
/** An owner with a DeepSeek Harness Agent whose page chat is granted: the connection (its generation read from the row), the key, the Agent. */
async function owner(): Promise<{ a: Actor; connectionId: string; generation: number; key: Key; agentId: string; conversationId: string }> {
  const a = await signUp(app, `ocb${++n}x${Math.floor(Math.random() * 1e6)}`);
  const made = await call(a, "POST", "/api/external/pairings", {});
  expect(made.status).toBe(201);
  const key = makeKey();
  const c = await claim(async (path, body) => {
    const res = await app.inject({ method: "POST", url: path, payload: body as object });
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
  }, { code: made.json.code, key, machine: "书房的电脑", os: "windows", products: ["deepseek_harness"] });
  if (!c.ok) throw new Error(`claim refused ${c.status}`);
  const ok = await call(a, "POST", `/api/external/pairings/${made.json.code}/confirm`, { check: c.check, product: "deepseek_harness" });
  expect(ok.status).toBe(200);
  const connectionId = ok.json.connectionId as string;
  const generation = Number((await db.query<{ g: string }>("select generation::text as g from external_connections where id = $1", [connectionId])).rows[0]!.g);
  const agent = await call(a, "POST", "/api/external/agents", { connectionId, product: "deepseek_harness", billing: "subscription", namePart: `ocb${n}`, name: "深深", ownerChat: true });
  expect(agent.status).toBe(201);
  return { a, connectionId, generation, key, agentId: agent.json.id, conversationId: agent.json.conversationId };
}
type Owner = Awaited<ReturnType<typeof owner>>;
async function page(o: Owner, path: string, fields: Record<string, unknown>) {
  const payload = JSON.stringify({ connectionId: o.connectionId, generation: o.generation, at: new Date().toISOString(), ...fields });
  const sig = sign(null, Buffer.from(`haiyo-connector-chat\n${path}\n${payload}`, "utf8"), o.key.privateKey).toString("base64");
  const res = await app.inject({ method: "POST", url: path, payload: { payload, sig } });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
}
const webSend = (o: Owner, i: number) => call(o.a, "POST", `/api/conversations/${o.conversationId}/messages`, { text: `第${i}句`, clientTxn: `w${i}` });
const pageSend = (o: Owner, i: number) => page(o, SEND, { agentId: o.agentId, clientTxn: `p${i}`, text: `第${i}句` });
const webList = (o: Owner) => call(o.a, "GET", `/api/conversations/${o.conversationId}/messages`);
const pageRead = (o: Owner) => page(o, READ, { agentId: o.agentId });

describe("the owner's budgets are the web's own: one limiter each, whichever way in", () => {
  it("sends: used up on the web, the page's send is `{refused: limited}`; used up from the page, the web's send is 429 — nothing stored past it", async () => {
    const x = await owner();
    for (let i = 1; i <= BUDGET; i += 1) expect((await webSend(x, i)).status).toBe(201);
    expect(await pageSend(x, 1)).toEqual(LIMITED);
    expect((await db.query("select 1 from messages where conversation_id = $1 and client_txn = 'p1'", [x.conversationId])).rowCount).toBe(0);

    const y = await owner();
    for (let i = 1; i <= BUDGET; i += 1) expect((await pageSend(y, i)).status).toBe(200);
    expect(await webSend(y, 1)).toMatchObject({ status: 429, json: { error: "rate_limited" } });
    expect(await pageSend(y, BUDGET + 1)).toEqual(LIMITED);
    expect((await db.query("select 1 from messages where conversation_id = $1 and client_txn = 'w1'", [y.conversationId])).rowCount).toBe(0);
  }, 60_000);

  it("reads: the page's reads spend the web's message-list budget — used up either way, the other is refused", async () => {
    const x = await owner();
    for (let i = 1; i <= BUDGET; i += 1) expect((await webList(x)).status).toBe(200);
    expect(await pageRead(x)).toEqual(LIMITED);

    const y = await owner();
    for (let i = 1; i <= BUDGET; i += 1) expect((await pageRead(y)).status).toBe(200);
    expect(await webList(y)).toMatchObject({ status: 429, json: { error: "rate_limited" } });
    // (Sends are a budget of their own: the page can still send.)
    expect((await pageSend(y, 1)).status).toBe(200);
  }, 60_000);

  it("a desk turn spends one send of the web's own budget, once, at the first admission of its first part — its repeat and its continuations spend nothing and are never refused for it; used up, a new turn is `{refused: limited}`", async () => {
    const x = await owner();
    for (let i = 1; i < BUDGET; i += 1) expect((await webSend(x, i)).status).toBe(201);
    const fields = { agentId: x.agentId, turn: "s/1", more: 0, endedAt: new Date().toISOString(), said: "桌面上问的", answer: "桌面上答的" };
    const first = await page(x, TURN, fields);
    expect(first.status).toBe(200);
    // The budget is used up by that turn: its repeat is still answered, its continuations still taken (they spend nothing).
    expect(await page(x, TURN, fields)).toEqual(first);
    const next = await page(x, TURN, { ...fields, more: 1, said: "接着问", answer: "接着答" });
    expect(next.status).toBe(200);
    expect(await page(x, TURN, { ...fields, more: 1, said: "接着问", answer: "接着答" })).toEqual(next);
    // Anything new is refused, and stores nothing.
    expect(await page(x, TURN, { ...fields, turn: "s/2" })).toEqual(LIMITED);
    expect(await webSend(x, BUDGET)).toMatchObject({ status: 429, json: { error: "rate_limited" } });
    expect((await db.query("select 1 from messages where conversation_id = $1 and body ->> 'desk' = 'true'", [x.conversationId])).rowCount).toBe(4);
  }, 60_000);
});
