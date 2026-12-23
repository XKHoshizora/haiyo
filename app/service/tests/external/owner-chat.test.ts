import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { makeKey } from "../../../connector-stub/pair.mjs";
import { authorizeOwnerChat, holdOwnerChat } from "../../src/agents/external/chat.ts";
import { hubControl } from "../../src/agents/external/contracts.ts";
import { raiseSocket } from "../../src/agents/external/socket.ts";
import { sweepExternal } from "../../src/agents/external/sweep.ts";
import { api, cookieHeaderFrom, mailLink, signIn, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { ownerChatKit } from "../helpers/owner-chat.ts";

/**
 * The Haiyo page in DeepSeek Harness shows and writes the owner's own chat with the Agent (docs/design/2026-12-11-dsh-plugin-own-chat.md
 * revision 2), through the real routes of the app as app.ts builds it with `EXTERNAL {"enabled": true}`: the grant on the Agent's binding
 * (`external_agents.owner_chat`, migration 126) set only by the owner's request for a plugin product, at creation or at the 确认 of pairing
 * again; two signed requests (`POST /api/connector/chat/read`, `/send`), each passing ONE check read fresh — any failure the same 403; ONE
 * projection (the owner's and the Agent's ordinary messages: no notice, no report, no reasoning; files by name); a send that is the web's
 * send. The signed message is built here from the wire contract's words, not from the site's helper. Nothing is launched (no worker).
 */
const lines: string[] = [];
const { app, db } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }) }, agentWorker: false, logStream: { write: (l: string) => void lines.push(l) } });

const READ = "/api/connector/chat/read";
const SEND = "/api/connector/chat/send";
const NOT_ALLOWED = { status: 403, json: { refused: "not_allowed" } };

const { call, person, pair, agentOn, grantOf, body, raw, put, messageCount } = ownerChatKit(app, db);
type Paired = Parameters<typeof agentOn>[1];
/** `a`'s password reset through the link mailed for it. */
async function resetPassword(a: Actor): Promise<{ status: number; json: any }> {
  await api(app, null, "POST", "/api/auth/request-password-reset", { email: a.email });
  const token = new URLSearchParams((await mailLink(app, a.email, "reset_password")).split("?")[1]).get("token")!;
  return api(app, null, "POST", "/api/auth/reset-password", { newPassword: "a brand new password", token });
}
const read = (p: Paired, fields: Record<string, unknown> = {}, o: Parameters<typeof body>[3] = {}) => raw(READ, body(READ, p, fields, o));
const send = (p: Paired, fields: Record<string, unknown>, o: Parameters<typeof body>[3] = {}) => raw(SEND, body(SEND, p, fields, o));

describe("the grant: one boolean on the binding, set only by the owner's request for a plugin product", () => {
  it("at creation: as the request said, for DeepSeek Harness (its route is `plugin`); absent or false: none; the owner's view says which", async () => {
    const a = await person();
    const p = await pair(a);
    const granted = await agentOn(a, p, { ownerChat: true });
    const unticked = await agentOn(a, p, { ownerChat: false });
    const silent = await agentOn(a, p);
    expect([await grantOf(granted.id), await grantOf(unticked.id), await grantOf(silent.id)]).toEqual([true, false, false]);
    expect((await call(a, "GET", `/api/agents/${granted.id}`)).json.external).toMatchObject({ product: "deepseek_harness", route: "plugin", ownerChat: true });
    expect((await call(a, "GET", `/api/agents/${silent.id}`)).json.external).toMatchObject({ ownerChat: false });
  });

  it("creation with `ownerChat` for a terminal product (Claude Code) grants nothing; nor does its 确认 again — and its connection lists no chat", async () => {
    const a = await person();
    const p = await pair(a, { products: ["claude_code"], product: "claude_code" });
    const cc = await agentOn(a, p, { product: "claude_code", ownerChat: true });
    expect(await grantOf(cc.id)).toBe(false);
    expect((await call(a, "GET", `/api/agents/${cc.id}`)).json.external).toMatchObject({ product: "claude_code", route: "cli", ownerChat: false });
    expect(await read(p)).toEqual({ status: 200, json: { agents: [], messages: [], older: false, latest: null } });
    expect(await read(p, { agentId: cc.id })).toEqual(NOT_ALLOWED);
    const again = await pair(a, { products: ["claude_code"], product: "claude_code", agentId: cc.id, confirm: { ownerChat: true } });
    expect(await grantOf(cc.id)).toBe(false);
    expect(await read(again, { agentId: cc.id })).toEqual(NOT_ALLOWED);
  });

  it("pairing again: the new binding takes what THAT 确认 carried — granted with it, cleared without it (never the old value); the old connection is refused", async () => {
    const a = await person();
    const first = await pair(a);
    const x = await agentOn(a, first, { ownerChat: true });
    expect((await read(first, { agentId: x.id })).status).toBe(200);
    // Again, the box ticked: granted on the new binding; the old connection (it served only this Agent: revoked) is refused.
    const second = await pair(a, { agentId: x.id, confirm: { ownerChat: true } });
    expect(await grantOf(x.id)).toBe(true);
    expect((await read(second, { agentId: x.id })).status).toBe(200);
    expect(await read(first, { agentId: x.id })).toEqual(NOT_ALLOWED);
    expect(await read(first)).toEqual(NOT_ALLOWED);
    // Again, nothing said of it: cleared — whatever the binding before had.
    const third = await pair(a, { agentId: x.id });
    expect(await grantOf(x.id)).toBe(false);
    expect(await read(third, { agentId: x.id })).toEqual(NOT_ALLOWED);
    expect((await read(third)).json.agents).toEqual([]);
    expect((await call(a, "GET", `/api/agents/${x.id}`)).json.external).toMatchObject({ bound: true, ownerChat: false });
    // And unticked said outright: not granted either.
    const fourth = await pair(a, { agentId: x.id, confirm: { ownerChat: false } });
    expect(await grantOf(x.id)).toBe(false);
    expect(await read(fourth, { agentId: x.id })).toEqual(NOT_ALLOWED);
  });
});

describe("the one check: every failure the same 403, nothing more said", () => {
  it("another connection's Agent, another owner's Agent, an Agent not granted, an unknown connection, a stale generation, a bad signature, a tampered payload, a time outside ±60 s — all `{refused: not_allowed}`; nothing is stored", async () => {
    const a = await person();
    const b = await person();
    const p1 = await pair(a);
    const p2 = await pair(a);
    const q1 = await pair(b);
    const mine = await agentOn(a, p1, { ownerChat: true });
    const notGranted = await agentOn(a, p1);
    const onOther = await agentOn(a, p2, { ownerChat: true });
    const theirs = await agentOn(b, q1, { ownerChat: true });
    // The way it works when nothing is wrong (and 50 s off the clock is still inside the window).
    expect((await read(p1, { agentId: mine.id })).status).toBe(200);
    expect((await read(p1, { agentId: mine.id }, { at: new Date(Date.now() - 50_000).toISOString() })).status).toBe(200);
    const before = await messageCount(mine.conversationId);

    const refused: Array<Awaited<ReturnType<typeof raw>>> = [];
    refused.push(await read(p1, { agentId: onOther.id }));
    refused.push(await send(p1, { agentId: onOther.id, clientTxn: "c1", text: "你好" }));
    refused.push(await read(p1, { agentId: theirs.id }));
    refused.push(await send(p1, { agentId: theirs.id, clientTxn: "c2", text: "你好" }));
    refused.push(await read(p1, { agentId: notGranted.id }));
    refused.push(await send(p1, { agentId: notGranted.id, clientTxn: "c3", text: "你好" }));
    refused.push(await read(p1, { agentId: mine.id }, { connectionId: randomUUID() }));
    refused.push(await read(p1, { agentId: mine.id }, { generation: p1.generation + 1 }));
    refused.push(await read(p1, { agentId: mine.id }, { key: makeKey() }));
    refused.push(await send(p1, { agentId: mine.id, clientTxn: "c4", text: "你好" }, { key: q1.key }));
    refused.push(await read(p1, { agentId: mine.id }, { at: new Date(Date.now() - 61_000).toISOString() }));
    refused.push(await read(p1, { agentId: mine.id }, { at: new Date(Date.now() + 61_000).toISOString() }));
    refused.push(await read(p1, { agentId: mine.id }, { at: "yesterday" }));
    // Tampered: signed, then the payload changed (the Agent, the text) — the signature no longer holds.
    const signed = body(SEND, p1, { agentId: mine.id, clientTxn: "c5", text: "你好" });
    refused.push(await raw(SEND, { ...signed, payload: signed.payload.replace("你好", "再见") }));
    const signedRead = body(READ, p1, { agentId: mine.id });
    refused.push(await raw(READ, { ...signedRead, payload: signedRead.payload.replace(mine.id, theirs.id) }));
    // Signed for the other path: a read's signature is no send's.
    refused.push(await raw(SEND, body(READ, p1, { agentId: mine.id, clientTxn: "c6", text: "你好" })));
    for (const r of refused) expect(r).toEqual(NOT_ALLOWED);
    // A generation raised (the connection moved on): the old one is refused.
    await db.query("update external_connections set generation = generation + 1 where id = $1", [p2.connectionId]);
    expect(await read(p2, { agentId: onOther.id })).toEqual(NOT_ALLOWED);
    expect((await read(p2, { agentId: onOther.id }, { generation: p2.generation + 1 })).status).toBe(200);
    // Nothing was stored anywhere.
    expect(await messageCount(mine.conversationId)).toBe(before);
    for (const x of [onOther, theirs, notGranted]) expect((await db.query("select 1 from messages where conversation_id = $1 and kind <> 'system'", [x.conversationId])).rowCount).toBe(0);
  });

  it("断开 and delete: the next request is refused — nothing to close", async () => {
    const a = await person();
    const p = await pair(a);
    const x = await agentOn(a, p, { ownerChat: true });
    const y = await agentOn(a, p, { ownerChat: true });
    expect((await read(p)).json.agents.map((g: { agentId: string }) => g.agentId)).toEqual([x.id, y.id]);
    expect((await call(a, "POST", `/api/agents/${x.id}/external/disconnect`, {})).status).toBe(204);
    // (The connection still serves y: x alone is gone from it — and its grant with it.)
    expect(await read(p, { agentId: x.id })).toEqual(NOT_ALLOWED);
    expect(await send(p, { agentId: x.id, clientTxn: "d1", text: "还在吗" })).toEqual(NOT_ALLOWED);
    expect(await grantOf(x.id)).toBe(false);
    expect((await read(p)).json.agents.map((g: { agentId: string }) => g.agentId)).toEqual([y.id]);
    expect((await call(a, "DELETE", `/api/agents/${y.id}`)).status).toBeLessThan(300);
    expect(await read(p, { agentId: y.id })).toEqual(NOT_ALLOWED);
    expect(await send(p, { agentId: y.id, clientTxn: "d2", text: "还在吗" })).toEqual(NOT_ALLOWED);
    // Its last Agent gone, the connection itself is revoked: refused whatever is asked.
    expect(await read(p)).toEqual(NOT_ALLOWED);
  });

  it("a password reset ends every connection of the account as 断开 ends one: the paired computers are refused and told, what ran on them ends, and the owner pairs again", async () => {
    // What a stolen account paired must not outlive its recovery: a computer reads and writes with its own key, not with a session.
    const a = await person();
    const p = await pair(a);
    const [x, y] = [await agentOn(a, p, { ownerChat: true }), await agentOn(a, p, { ownerChat: true })];
    // (A computer nothing was made on yet, and somebody else's, which stays.)
    const bare = await pair(a);
    const other = await person();
    const q = await pair(other);
    const z = await agentOn(other, q, { ownerChat: true });
    for (const [from, at] of [[p, x], [p, y], [q, z]] as const) expect((await send(from, { agentId: at.id, clientTxn: "before", text: "你好" })).status).toBe(200);
    // One reply accepted by the computer, the other still waiting for it.
    const offer = randomUUID();
    await db.query(
      `update agent_runs set status = 'running', offer_id = $2, attempt = 1, offers = 1, offered_at = now(), started_at = now(), accepted_at = now(),
              lease_until = now() + interval '45 seconds', deadline_at = now() + interval '300 seconds', outcome_at_deadline = 'agent_no_answer' where agent_id = $1`,
      [x.id, offer],
    );
    const before = await messageCount(x.conversationId);
    const told = vi.spyOn(hubControl()!, "revoke");

    // (The answer says that something was connected: the page tells the owner to connect it again.)
    expect(await resetPassword(a)).toEqual({ status: 200, json: { status: true, disconnected: true } });
    const calls = told.mock.calls.map(([id, o]) => [id, o?.agentId ?? null, o?.offers ?? null]);
    told.mockRestore();

    for (const old of [p, bare]) expect(await read(old)).toEqual(NOT_ALLOWED);
    for (const at of [x, y]) {
      expect(await read(p, { agentId: at.id })).toEqual(NOT_ALLOWED);
      expect(await send(p, { agentId: at.id, clientTxn: "after", text: "还在吗" })).toEqual(NOT_ALLOWED);
    }
    expect(await messageCount(x.conversationId)).toBe(before);
    const live = (await db.query<{ id: string; generation: string; revoked: boolean }>("select id, generation::text as generation, revoked_at is not null as revoked from external_connections where id = any($1::uuid[])", [[p.connectionId, bare.connectionId]])).rows;
    for (const old of [p, bare]) expect(live.find((c) => c.id === old.connectionId)).toEqual({ id: old.connectionId, generation: String(old.generation + 1), revoked: true });
    // The hub told of each (the first of two Agents on one computer alone, then the computer), and only then their replies ended.
    const [first, second] = [x, y].sort((m, n) => (m.id < n.id ? -1 : 1));
    const offers = (at: { id: string }) => (at.id === x.id ? [offer] : []);
    expect(calls).toEqual([[p.connectionId, first!.id, offers(first!)], [p.connectionId, null, offers(second!)], [bare.connectionId, null, []]]);
    const runs = async (agentId: string) => (await db.query<{ status: string }>("select status from agent_runs where agent_id = $1", [agentId])).rows.map((r) => r.status);
    expect([await runs(x.id), await runs(y.id), await runs(z.id)]).toEqual([["cancelled"], ["cancelled"], ["queued"]]);
    expect((await read(q, { agentId: z.id })).status).toBe(200);

    // The owner, signed in with the new password, finds the Agent as after 断开 (what the page's 重新连接 reads), and pairs it again.
    const back = { ...a, cookie: cookieHeaderFrom((await signIn(app, a.email, "a brand new password")).headers["set-cookie"]) };
    expect((await call(back, "GET", `/api/agents/${x.id}`)).json.external).toMatchObject({ bound: false, ownerChat: false });
    const again = await pair(back, { agentId: x.id, confirm: { ownerChat: true } });
    expect((await read(again, { agentId: x.id })).status).toBe(200);
  });

  it("a password reset while the computer is connecting again: neither waits for the other for ever, whatever its Agents are billed as", async () => {
    const a = await person();
    const p = await pair(a);
    const [first, second] = [(await agentOn(a, p)).id, (await agentOn(a, p)).id].sort();
    // The computer takes the rows of its key-billed Agents only: here the second, while the reset comes to the first before it.
    await db.query("update external_agents set billing = case when agent_id = $1 then 'subscription' else 'key' end where agent_id = any($2::uuid[])", [first, [first, second]]);
    let [held, go] = [() => {}, () => {}];
    const holding = new Promise<void>((r) => (held = r));
    const released = new Promise<void>((r) => (go = r));
    let pid = 0;
    const slowly = {
      tx: (work: (t: any) => Promise<unknown>) =>
        db.tx(async (t) => {
          pid = (await t.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
          return work({
            query: async (sql: string, params: unknown[]) => {
              const answer = await t.query(sql, params);
              held();
              await released;
              return answer;
            },
          });
        }),
    } as unknown as Parameters<typeof raiseSocket>[0];
    const connecting = raiseSocket(slowly, { connectionId: p.connectionId, generation: p.generation, version: "1.3.0", capabilities: { key: true } });
    await holding;
    const reset = resetPassword(a);
    await vi.waitFor(async () => expect((await db.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [pid])).rowCount).toBe(1), { timeout: 10_000 });
    go();
    expect(await connecting).toMatchObject({ ownerId: a.id });
    expect((await reset).status).toBe(200);
    expect((await db.query("select 1 from external_connections where owner_id = $1 and revoked_at is null", [a.id])).rowCount).toBe(0);
  });

  it("after a password reset, one step that fails keeps no other from being done, and the next sweep ends the reply left over", async () => {
    const a = await person();
    const p = await pair(a);
    const made = [await agentOn(a, p, { ownerChat: true }), await agentOn(a, p, { ownerChat: true })];
    const bare = await pair(a);
    for (const at of made) expect((await send(p, { agentId: at.id, clientTxn: "before", text: "你好" })).status).toBe(200);
    const [first, second] = made.map((at) => at.id).sort();
    const told = vi.spyOn(hubControl()!, "revoke").mockRejectedValueOnce(new Error("the hub is busy"));
    const end = vi.spyOn(app.agentPort, "endExternalRun").mockRejectedValueOnce(new Error("the database is busy"));
    try {
      expect((await resetPassword(a)).status).toBe(200);
      expect(told.mock.calls.map(([id]) => id)).toEqual([p.connectionId, p.connectionId, bare.connectionId]);
    } finally {
      told.mockRestore();
      end.mockRestore();
    }
    const run = async (agentId: string) => (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where agent_id = $1", [agentId])).rows;
    expect([await run(first!), await run(second!)]).toEqual([[{ status: "queued", error: null }], [{ status: "cancelled", error: null }]]);
    await sweepExternal(db, app.agentPort, undefined, { log: app.log });
    expect(await run(first!)).toEqual([{ status: "failed", error: "agent_offline" }]);
  });

  it("a paused Agent is listed and readable (the grant stands); an account that may not act is `{refused: account}` — after the check", async () => {
    const a = await person();
    const p = await pair(a);
    const x = await agentOn(a, p, { ownerChat: true, name: "暂停的" });
    expect((await call(a, "POST", `/api/agents/${x.id}/pause`, {})).status).toBeLessThan(300);
    expect((await read(p)).json.agents).toEqual([{ agentId: x.id, name: "暂停的" }]);
    expect((await read(p, { agentId: x.id })).status).toBe(200);
    // The terms in force not accepted (the site requires them): as the web's own reads and sends refuse.
    await db.query("delete from terms_acceptances where principal_id = $1", [a.id]);
    expect(await read(p, { agentId: x.id })).toEqual({ status: 403, json: { refused: "account" } });
    expect(await send(p, { agentId: x.id, clientTxn: "t1", text: "你好" })).toEqual({ status: 403, json: { refused: "account" } });
    // Disabled by an operator: the same.
    const b = await person();
    const q = await pair(b);
    const z = await agentOn(b, q, { ownerChat: true });
    await db.query("update principals set disabled_at = now() where id = $1", [b.id]);
    expect(await read(q, { agentId: z.id })).toEqual({ status: 403, json: { refused: "account" } });
    expect(await send(q, { agentId: z.id, clientTxn: "t1", text: "你好" })).toEqual({ status: 403, json: { refused: "account" } });
    // (A failed check stays the one refusal whatever the account: nothing of the account is told to a request that is not the key's.)
    expect(await read(q, { agentId: z.id }, { key: makeKey() })).toEqual(NOT_ALLOWED);
    expect((await db.query("select 1 from messages where conversation_id = $1 and kind <> 'system'", [z.conversationId])).rowCount).toBe(0);
  });

  it("malformed: `{refused: invalid}` 400 — a body without a signature, a payload that is not JSON or not the request's shape, text the web's send refuses", async () => {
    const a = await person();
    const p = await pair(a);
    const x = await agentOn(a, p, { ownerChat: true });
    const invalid = { status: 400, json: { refused: "invalid" } };
    expect(await raw(READ, { payload: "{}" })).toEqual(invalid);
    expect(await raw(READ, { payload: "not json", sig: "AAAA" })).toEqual(invalid);
    expect(await raw(READ, { ...body(READ, p, {}), extra: 1 })).toEqual(invalid);
    expect(await read(p, { agentId: x.id, after: 1, before: 5 })).toEqual(invalid);
    expect(await read(p, {}, { generation: 0 })).toEqual(invalid);
    expect(await send(p, { agentId: x.id, clientTxn: "e1" })).toEqual(invalid);
    expect(await send(p, { agentId: x.id, clientTxn: "e2", text: "   " })).toEqual(invalid);
    expect(await send(p, { agentId: x.id, clientTxn: "e3", text: "​" })).toEqual(invalid);
    expect(await send(p, { agentId: x.id, clientTxn: "e4", text: "字".repeat(8001) })).toEqual(invalid);
    expect(await send(p, { agentId: x.id, clientTxn: "not a key!", text: "你好" })).toEqual(invalid);
    expect((await db.query("select 1 from messages where conversation_id = $1 and kind <> 'system'", [x.conversationId])).rowCount).toBe(0);
    // A key used again for another text: the web's send refuses it (409 there); here, the page's own request to correct.
    expect((await send(p, { agentId: x.id, clientTxn: "e5", text: "第一句" })).status).toBe(200);
    expect(await send(p, { agentId: x.id, clientTxn: "e5", text: "另一句" })).toEqual(invalid);
  });
});

describe("the one projection", () => {
  it("that conversation, the owner's and the Agent's ordinary messages only: no notice (whoever its sender), no errand report, no reasoning — the display text, the time, files by name", async () => {
    const a = await person();
    const p = await pair(a);
    const x = await agentOn(a, p, { ownerChat: true });
    const other = await agentOn(a, p, { ownerChat: true });
    const conv = x.conversationId;
    // The owner's own message, sent on the web.
    expect((await call(a, "POST", `/api/conversations/${conv}/messages`, { text: "你好", clientTxn: "w1" })).status).toBe(201);
    const s1 = Number((await db.query<{ seq: string }>("select seq from messages where conversation_id = $1 and client_txn = 'w1'", [conv])).rows[0]!.seq);
    const s2 = await put(conv, x.id, "text", { text: "回答", reasoning: "不给页面看的想法" });
    await put(conv, a.id, "system", { event: "memory_changed", text: "记住了一条", lines: [] });
    await put(conv, x.id, "system", { event: "persona_fact", text: "人格卡片" });
    await put(conv, x.id, "text", { text: "别人的转述", report: true });
    const s3 = await put(conv, a.id, "file", { text: "说明", attachment: { id: randomUUID(), name: "计划.txt", size: 5, inline: false } });
    const s4 = await put(conv, x.id, "text", { text: "", attachment: { id: randomUUID(), name: "图.png", size: 10, inline: true, mime: "image/png" } });
    // Another conversation of the same owner: never in this page.
    await put(other.conversationId, other.id, "text", { text: "另一个会话" });
    const r = await read(p, { agentId: x.id });
    expect(r.status).toBe(200);
    expect(r.json.agents.map((g: { agentId: string }) => g.agentId)).toEqual([x.id, other.id]);
    expect(r.json.older).toBe(false);
    expect(r.json.latest).toBe(s4);
    const rows = r.json.messages as Array<Record<string, unknown>>;
    expect(rows.map(({ at: _at, ...rest }) => rest)).toEqual([
      { seq: s1, from: "owner", text: "你好", attachments: [], desk: false },
      { seq: s2, from: "agent", text: "回答", attachments: [], desk: false },
      { seq: s3, from: "owner", text: "说明", attachments: ["计划.txt"], desk: false },
      { seq: s4, from: "agent", text: "", attachments: ["图.png"], desk: false },
    ]);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(["at", "attachments", "desk", "from", "seq", "text"]);
    for (const row of rows) expect(new Date(row.at as string).toISOString()).toBe(row.at);
    expect(JSON.stringify(r.json)).not.toMatch(/想法|记住了|人格卡片|转述|另一个会话/);
  });

  it("paging: the newest 30, `before` for older pages, `after` for what is new — `older` and `latest` say where it stands; filtered notices leave gaps, never holes", async () => {
    const a = await person();
    const p = await pair(a);
    const x = await agentOn(a, p, { ownerChat: true });
    const conv = x.conversationId;
    const seqs: number[] = [];
    for (let i = 1; i <= 70; i += 1) {
      seqs.push(await put(conv, i % 2 === 0 ? x.id : a.id, "text", { text: `第${i}句` }));
      if (i % 7 === 0) await put(conv, a.id, "system", { event: "memory_changed", text: "notice", lines: [] });
    }
    const seqOf = (r: Awaited<ReturnType<typeof raw>>) => (r.json.messages as Array<{ seq: number }>).map((m) => m.seq);
    const newest = await read(p, { agentId: x.id });
    expect(seqOf(newest)).toEqual(seqs.slice(40));
    expect([newest.json.older, newest.json.latest]).toEqual([true, seqs[69]]);
    const middle = await read(p, { agentId: x.id, before: seqs[40] });
    expect(seqOf(middle)).toEqual(seqs.slice(10, 40));
    expect([middle.json.older, middle.json.latest]).toEqual([true, seqs[69]]);
    const oldest = await read(p, { agentId: x.id, before: seqs[10] });
    expect(seqOf(oldest)).toEqual(seqs.slice(0, 10));
    expect(oldest.json.older).toBe(false);
    // What is new since a row: up to 30, oldest first; more than a page newer — `latest` is the last row returned, so the next `after` leaves no hole.
    const since = await read(p, { agentId: x.id, after: seqs[9] });
    expect(seqOf(since)).toEqual(seqs.slice(10, 40));
    expect([since.json.older, since.json.latest]).toEqual([true, seqs[39]]);
    const rest = await read(p, { agentId: x.id, after: since.json.latest });
    expect(seqOf(rest)).toEqual(seqs.slice(40));
    expect(rest.json.latest).toBe(seqs[69]);
    // Nothing newer: no rows, `latest` the `after` given.
    const none = await read(p, { agentId: x.id, after: seqs[69] });
    expect(none.json).toMatchObject({ messages: [], older: true, latest: seqs[69] });
    // A notice after the newest row: still nothing newer of the projection.
    const notice = await put(conv, x.id, "system", { event: "persona_fact", text: "card" });
    expect((await read(p, { agentId: x.id, after: seqs[69] })).json).toMatchObject({ messages: [], latest: seqs[69] });
    expect((await read(p, { agentId: x.id, after: notice })).json).toMatchObject({ messages: [], latest: notice, older: true });
    // An empty conversation: nothing, null.
    const y = await agentOn(a, p, { ownerChat: true });
    expect((await read(p, { agentId: y.id })).json).toMatchObject({ messages: [], older: false, latest: null });
  });
});

describe("a send is the web's send", () => {
  /** The runs of Agent `agentId`, as the trigger made them, relative to the message `seq` they answer. */
  const runsOf = async (agentId: string, seq: number) =>
    (
      await db.query<Record<string, unknown>>(
        `select r.purpose, r.status, r.producer, r.triggered_by, r.lane, r.caller_id = r.owner_id as caller_is_owner,
                r.asker_ids = array[r.owner_id]::uuid[] as asked_by_owner, r.covers_seq - $2 as covers, (select array_agg(s - $2) from unnest(r.call_seqs) s) as calls,
                (select coalesce(jsonb_agg(jsonb_build_object('kind', k.kind, 'via', k.via, 'lane', k.lane, 'byOwner', k.authorised_by = r.owner_id,
                                                              'callerOwner', k.caller_id = r.owner_id, 'seq', k.seq - $2) order by k.seq), '[]'::jsonb)
                   from external_run_asks k where k.run_id = r.id) as asks
           from agent_runs r where r.agent_id = $1 order by r.created_at`,
        [agentId, seq],
      )
    ).rows;
  const storedOf = async (conversationId: string, clientTxn: string) =>
    (
      await db.query<{ seq: string; sender_id: string; kind: string; text: string; mentions: unknown; asks_agent: boolean }>(
        "select seq, sender_id, kind, body ->> 'text' as text, mentions, asks_agent from messages where conversation_id = $1 and client_txn = $2",
        [conversationId, clientTxn],
      )
    ).rows;

  it("stored as the binding's owner's message, and the Agent's run started with the owner's standing exactly as the web's send starts it", async () => {
    const web = await person();
    const pw = await pair(web);
    const xw = await agentOn(web, pw, { ownerChat: true });
    const page = await person();
    const pp = await pair(page);
    const xp = await agentOn(page, pp, { ownerChat: true });
    expect((await call(web, "POST", `/api/conversations/${xw.conversationId}/messages`, { text: "帮我看看这个", clientTxn: "same-1" })).status).toBe(201);
    const sent = await send(pp, { agentId: xp.id, clientTxn: "same-1", text: "帮我看看这个" });
    expect(sent.status).toBe(200);
    expect(Object.keys(sent.json)).toEqual(["seq"]);
    const [w] = await storedOf(xw.conversationId, "same-1");
    const [g] = await storedOf(xp.conversationId, "same-1");
    expect(Number(g!.seq)).toBe(sent.json.seq);
    expect({ ...g, seq: null, sender_id: g!.sender_id === page.id }).toEqual({ ...w, seq: null, sender_id: w!.sender_id === web.id });
    const webRuns = await runsOf(xw.id, Number(w!.seq));
    const pageRuns = await runsOf(xp.id, sent.json.seq);
    expect(webRuns).toHaveLength(1);
    expect(webRuns[0]).toMatchObject({ purpose: "reply", status: "queued", producer: "external", lane: "own", caller_is_owner: true });
    expect(pageRuns).toEqual(webRuns);
    // The page reads it back as the owner's.
    expect((await read(pp, { agentId: xp.id })).json.messages).toMatchObject([{ seq: sent.json.seq, from: "owner", text: "帮我看看这个", attachments: [] }]);
    // The web sees it too: the same conversation, Haiyo's own record.
    const listed = await call(page, "GET", `/api/conversations/${xp.conversationId}/messages`);
    expect(listed.json.messages.map((m: { text: string }) => m.text)).toContain("帮我看看这个");
  });

  it("a repeated `clientTxn`: the same seq, one message, one run", async () => {
    const a = await person();
    const p = await pair(a);
    const x = await agentOn(a, p, { ownerChat: true });
    const first = await send(p, { agentId: x.id, clientTxn: "again-1", text: "只说一次" });
    const second = await send(p, { agentId: x.id, clientTxn: "again-1", text: "只说一次" });
    expect(first.status).toBe(200);
    expect(second).toEqual(first);
    expect(await storedOf(x.conversationId, "again-1")).toHaveLength(1);
    expect(await runsOf(x.id, first.json.seq)).toHaveLength(1);
    // A repeat the binding no longer allows is refused like any request: the check comes first.
    expect((await call(a, "POST", `/api/agents/${x.id}/external/disconnect`, {})).status).toBe(204);
    expect(await send(p, { agentId: x.id, clientTxn: "again-1", text: "只说一次" })).toEqual(NOT_ALLOWED);
  });

  it("the binding is checked again under lock in the send's transaction: changed between the check and the send, the send is refused, nothing stored", async () => {
    const a = await person();
    const p = await pair(a);
    const x = await agentOn(a, p, { ownerChat: true });
    const signed = body(SEND, p, { agentId: x.id, clientTxn: "h1", text: "你好" });
    const access = await authorizeOwnerChat(db, { path: SEND, ...signed }, { connectionId: p.connectionId, generation: p.generation, at: new Date().toISOString(), agentId: x.id });
    expect(access?.agent).toEqual({ agentId: x.id, name: x.name, conversationId: x.conversationId, product: "deepseek_harness", paused: false });
    // Held while nothing changed: it passes.
    await db.tx(async (t) => holdOwnerChat(access!, access!.agent!)(t));
    // The grant taken away after the check (as a 确认 again without it would): the hold refuses, in the send's own transaction.
    await db.query("update external_agents set owner_chat = false where agent_id = $1", [x.id]);
    await expect(db.tx(async (t) => holdOwnerChat(access!, access!.agent!)(t))).rejects.toMatchObject({ status: 403, code: "not_allowed" });
    // The connection revoked after the check: the same.
    await db.query("update external_agents set owner_chat = true where agent_id = $1", [x.id]);
    await db.query("update external_connections set revoked_at = now() where id = $1", [p.connectionId]);
    await expect(db.tx(async (t) => holdOwnerChat(access!, access!.agent!)(t))).rejects.toMatchObject({ status: 403, code: "not_allowed" });
    expect((await db.query("select 1 from messages where conversation_id = $1 and kind <> 'system'", [x.conversationId])).rowCount).toBe(0);
  });

  it("nothing of a message, a payload, a signature or a name is logged", async () => {
    const a = await person();
    const p = await pair(a);
    const x = await agentOn(a, p, { ownerChat: true, name: "不进日志的名字" });
    lines.length = 0;
    const b = body(SEND, p, { agentId: x.id, clientTxn: "log-1", text: "不进日志的话" });
    expect((await raw(SEND, b)).status).toBe(200);
    expect((await read(p, { agentId: x.id })).status).toBe(200);
    expect((await read(p, { agentId: x.id }, { key: makeKey() })).status).toBe(403);
    const logged = lines.join("\n");
    for (const secret of ["不进日志的话", "不进日志的名字", b.sig, b.payload]) expect(logged).not.toContain(secret);
  });
});
