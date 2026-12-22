// The owner's own chat, the worker's side (src/chat.ts, src/chat-shape.ts): the two signed requests — the exact bytes signed, verified
// with the public key as the site keeps it; the request's shape; only the configured site's origin ever asked; each Agent's connection
// remembered; the site's refusals mapped; what the page may ask checked before anything is sent; nothing logged but codes.
import assert from "node:assert/strict";
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { describe, test } from "node:test";
import { newKey, publicKeyOf, type StoredKey } from "../../connector/src/protocol/key.ts";
import { CHAT_DESK_PATH, CHAT_READ_PATH, CHAT_SELF_PATH, CHAT_SEND_PATH, CHAT_TURN_PATH, chatMessage, OwnChat, readOpOf, refusalOf, sendOpOf, signedBody, type ChatFetch } from "../src/chat.ts";
import { readAnswerOf, readOutcome, refusalIn, sendOutcome } from "../src/chat-shape.ts";
import { turnBodyBytes, turnFields } from "../src/desk-wire.ts";

const SITE = "https://haiyo.test";
const NOW = new Date("2026-12-11T08:00:00.000Z");
const TXN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const keyOf = (connectionId: string, generation = 1): StoredKey => ({ site: SITE, connectionId, generation, privateKey: newKey(), product: "deepseek_harness" });

/** The public key as the site keeps it (`external_connections.public_key`: the raw 32 bytes, base64) made back into a key to verify with. */
function sitePublicKey(k: StoredKey): KeyObject {
  const raw = Buffer.from(publicKeyOf(k.privateKey), "base64");
  return createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
}

/** What the site checks: the signature over the kind, the path and the payload, by this connection's key. */
const signedBy = (k: StoredKey, path: string, body: { payload: string; sig: string }): boolean =>
  verify(null, chatMessage(path as typeof CHAT_READ_PATH, body.payload), sitePublicKey(k), Buffer.from(body.sig, "base64"));

interface Asked {
  url: string;
  init: Parameters<ChatFetch>[1];
  body: { payload: string; sig: string };
  payload: Record<string, any>;
}

/** A stand-in network: every request kept; `answer` makes each reply from the request (default: 200 `{}`). */
function network(answer: (a: Asked) => { status?: number; body?: unknown; raw?: string } | Promise<{ status?: number; body?: unknown; raw?: string }> = () => ({})) {
  const asked: Asked[] = [];
  const fetch: ChatFetch = async (url, init) => {
    const body = JSON.parse(init.body) as { payload: string; sig: string };
    const a: Asked = { url, init, body, payload: JSON.parse(body.payload) as Record<string, any> };
    asked.push(a);
    const r = await answer(a);
    const text = r.raw ?? JSON.stringify(r.body ?? {});
    return { status: r.status ?? 200, text: async () => text };
  };
  return { fetch, asked };
}

const chat = (keys: StoredKey[], fetch: ChatFetch, over: { ms?: number; log?: (t: string) => void } = {}) =>
  new OwnChat({ site: SITE, keys: () => keys, fetch, now: () => NOW, ...over });

describe("the owner's own chat: the worker's requests", () => {
  test("a temporary key read failure leaves the poll retryable and the next poll signs with the same key", async () => {
    const k = keyOf("c-1", 4);
    const net = network(() => ({ body: { enabled: true } }));
    let reads = 0;
    const c = new OwnChat({ site: SITE, keys: () => [], fetch: net.fetch, exactKey: () => {
      if (++reads === 1) throw new Error("read");
      return k;
    } });
    const op = { agentId: "a-1", connectionId: k.connectionId, generation: 4, take: true, epoch: 1, mode: "ask" };
    assert.deepEqual(await c.exchange(op), { refused: "unavailable" });
    assert.equal(net.asked.length, 0);
    await c.exchange(op);
    assert.equal(net.asked.length, 1);
    assert.ok(signedBy(k, CHAT_DESK_PATH, net.asked[0]!.body));
  });

  test("a handout poll is signed once on the exact binding and neither an ordinary page send nor another generation can stand in", async () => {
    const k = keyOf("c-1", 4);
    const net = network(() => ({ body: { enabled: true, epoch: 1, topic: 0, renewed: false, deliver: null } }));
    const c = chat([k], net.fetch);
    const op = { agentId: "a-1", connectionId: k.connectionId, generation: 4, take: true, epoch: 1, mode: "ask" };
    await c.exchange({ ...op, generation: 3 });
    assert.equal(net.asked.length, 0);
    await c.exchange(op);
    assert.equal(net.asked.length, 1);
    const a = net.asked[0]!;
    assert.equal(a.init.redirect, "error");
    assert.ok(signedBy(k, CHAT_DESK_PATH, a.body));
    assert.ok(!signedBy(k, CHAT_SEND_PATH, a.body));
    assert.equal(a.payload.take, true);
    await c.turn({ ...op, requestId: TXN, turn: "s/1", more: 0, endedAt: NOW.toISOString(), said: "1", answer: null, last: true, end: "stopped" });
    assert.equal(net.asked[1]!.payload.requestId, TXN);
    assert.equal(net.asked[1]!.payload.last, true);
    assert.equal(net.asked[1]!.payload.end, "stopped");
  });

  test("a desk exchange refused not_allowed forgets the connection it was found through, as a chat request does: the next one finds the Agent again", async () => {
    const a = keyOf("c-a");
    const b = keyOf("c-b");
    let moved = false;
    const net = network((x) => {
      const mine = x.payload.connectionId === (moved ? b : a).connectionId;
      if (x.url.endsWith(CHAT_READ_PATH)) return { body: { agents: mine ? [{ agentId: "a-1", name: "小海" }] : [] } };
      return mine ? { body: { enabled: true } } : { status: 403, body: { refused: "not_allowed" } };
    });
    const c = chat([a, b], net.fetch);
    const op = { agentId: "a-1", enabled: true, counter: 1, mode: "ask" };
    await c.exchange(op);
    // Paired again: the Agent comes through the other connection now.
    moved = true;
    assert.deepEqual(await c.exchange(op), { refused: "not_allowed" });
    await c.exchange(op);
    const desks = net.asked.filter((q) => q.url.endsWith(CHAT_DESK_PATH));
    assert.deepEqual(desks.map((q) => q.payload.connectionId), [a.connectionId, a.connectionId, b.connectionId]);
  });

  test("the bytes signed are exactly the kind, the path and the payload; the signature holds with the public key the site keeps — for that path only", () => {
    const k = keyOf("11111111-1111-4111-8111-111111111111", 4);
    const body = JSON.parse(signedBody(k, CHAT_READ_PATH, { agentId: "a-1", after: 7 }, NOW)) as { payload: string; sig: string };
    assert.deepEqual(Object.keys(body).sort(), ["payload", "sig"]);
    assert.deepEqual(JSON.parse(body.payload), { connectionId: k.connectionId, generation: 4, at: "2026-12-11T08:00:00.000Z", agentId: "a-1", after: 7 });
    assert.deepEqual(chatMessage(CHAT_READ_PATH, body.payload), Buffer.from(`haiyo-connector-chat\n/api/connector/chat/read\n${body.payload}`, "utf8"));
    assert.equal(Buffer.from(body.sig, "base64").length, 64);
    assert.equal(signedBy(k, CHAT_READ_PATH, body), true);
    // The path is part of what is signed: the same body does not hold for the other request; a payload changed by a byte holds for none.
    assert.equal(signedBy(k, CHAT_SEND_PATH, body), false);
    assert.equal(signedBy(k, CHAT_READ_PATH, { ...body, payload: body.payload.replace('"after":7', '"after":8') }), false);
    assert.equal(signedBy(keyOf("other"), CHAT_READ_PATH, body), false);
  });

  test("a request: POST to the site's path, JSON, nothing but the content type (no cookie, no bearer), redirects refused, a bound on it", async () => {
    const k = keyOf("11111111-1111-4111-8111-111111111111", 2);
    const net = network((a) => (a.payload.agentId === undefined ? { body: { agents: [{ agentId: "a-1", name: "小海" }] } } : a.url.endsWith("/send") ? { body: { seq: 12 } } : { body: { messages: [], older: false, latest: 11 } }));
    const c = chat([k], net.fetch);
    assert.deepEqual(await c.read({}), { agents: [{ agentId: "a-1", name: "小海" }], messages: [], older: false, latest: null });
    assert.deepEqual(await c.read({ agentId: "a-1", after: 10 }), { agents: [], messages: [], older: false, latest: 11 });
    assert.deepEqual(await c.send({ agentId: "a-1", clientTxn: TXN, text: "你好\n明天见" }), { seq: 12 });
    assert.deepEqual(
      net.asked.map((a) => a.url),
      [`${SITE}${CHAT_READ_PATH}`, `${SITE}${CHAT_READ_PATH}`, `${SITE}${CHAT_SEND_PATH}`],
    );
    for (const a of net.asked) {
      assert.equal(a.init.method, "POST");
      assert.deepEqual(a.init.headers, { "content-type": "application/json" });
      assert.equal(a.init.redirect, "error");
      assert.ok(a.init.signal instanceof AbortSignal);
      assert.equal(signedBy(k, new URL(a.url).pathname, a.body), true);
    }
    assert.deepEqual(net.asked[0]!.payload, { connectionId: k.connectionId, generation: 2, at: NOW.toISOString() });
    assert.deepEqual(net.asked[1]!.payload, { connectionId: k.connectionId, generation: 2, at: NOW.toISOString(), agentId: "a-1", after: 10 });
    assert.deepEqual(net.asked[2]!.payload, { connectionId: k.connectionId, generation: 2, at: NOW.toISOString(), agentId: "a-1", clientTxn: TXN, text: "你好\n明天见" });
  });

  test("against a site on this computer with Node's own fetch: the signature verified there, no cookie sent — and a redirect elsewhere is never followed", async () => {
    const other = await server(() => ({ status: 200, body: { agents: [{ agentId: "x", name: "elsewhere" }] } }));
    const site = await server((r) =>
      r.path === CHAT_READ_PATH && JSON.parse(r.body).payload.includes('"agentId"') ? { status: 307, headers: { location: `${other.origin}${CHAT_READ_PATH}` } } : { status: 200, body: { agents: [{ agentId: "a-1", name: "小海" }] } },
    );
    try {
      const k = { ...keyOf("22222222-2222-4222-8222-222222222222", 3), site: site.origin };
      const c = new OwnChat({ site: site.origin, keys: () => [k] });
      assert.deepEqual(await c.read({}), { agents: [{ agentId: "a-1", name: "小海" }], messages: [], older: false, latest: null });
      const first = site.requests[0]!;
      assert.equal(first.method, "POST");
      assert.equal(first.path, CHAT_READ_PATH);
      assert.equal(first.headers["content-type"], "application/json");
      assert.equal(first.headers.cookie, undefined);
      assert.equal(first.headers.authorization, undefined);
      assert.equal(signedBy(k, CHAT_READ_PATH, JSON.parse(first.body)), true);
      // The site answers the Agent's read with a redirect to another origin: a failure, and the other origin is never asked.
      assert.deepEqual(await c.read({ agentId: "a-1" }), { refused: "unavailable" });
      assert.equal(other.requests.length, 0);
    } finally {
      await site.close();
      await other.close();
    }
  });

  test("several connections here: each asked with its own key, the Agents merged; each Agent's later calls go through the connection it came from", async () => {
    const a = keyOf("aaaaaaaa-0000-4000-8000-000000000001");
    const b = keyOf("bbbbbbbb-0000-4000-8000-000000000002");
    const net = network((x) => {
      if (x.payload.agentId !== undefined) return x.url.endsWith("/send") ? { body: { seq: 5 } } : { body: { messages: [], older: false, latest: null } };
      return { body: { agents: x.payload.connectionId === a.connectionId ? [{ agentId: "a-1", name: "小海" }] : [{ agentId: "a-2", name: "小月" }] } };
    });
    const c = chat([a, b], net.fetch);
    const listed = await c.read({});
    assert.deepEqual("agents" in listed && listed.agents, [
      { agentId: "a-1", name: "小海" },
      { agentId: "a-2", name: "小月" },
    ]);
    assert.deepEqual(net.asked.map((x) => x.payload.connectionId).sort(), [a.connectionId, b.connectionId].sort());
    for (const x of net.asked) assert.equal(signedBy(x.payload.connectionId === a.connectionId ? a : b, CHAT_READ_PATH, x.body), true);
    net.asked.length = 0;
    await c.read({ agentId: "a-2", before: 40 });
    await c.send({ agentId: "a-1", clientTxn: TXN, text: "hi" });
    assert.deepEqual(net.asked.map((x) => [new URL(x.url).pathname, x.payload.connectionId]), [
      [CHAT_READ_PATH, b.connectionId],
      [CHAT_SEND_PATH, a.connectionId],
    ]);
    assert.equal(signedBy(b, CHAT_READ_PATH, net.asked[0]!.body), true);
    assert.equal(signedBy(a, CHAT_SEND_PATH, net.asked[1]!.body), true);
  });

  test("an Agent not known here yet (the worker started again since the list): the list is made first; an Agent of no connection here is not_allowed", async () => {
    const a = keyOf("aaaaaaaa-0000-4000-8000-000000000001");
    const b = keyOf("bbbbbbbb-0000-4000-8000-000000000002");
    let bAllowed = true;
    const net = network((x) => {
      if (x.payload.connectionId === b.connectionId && !bAllowed) return { status: 403, body: { refused: "not_allowed" } };
      if (x.payload.agentId !== undefined) return { body: { messages: [{ seq: 1, from: "agent", text: "在", at: NOW.toISOString(), attachments: [] }], older: false, latest: 1 } };
      return { body: { agents: x.payload.connectionId === a.connectionId ? [{ agentId: "a-1", name: "小海" }] : [{ agentId: "a-2", name: "小月" }] } };
    });
    const c = chat([a, b], net.fetch);
    const r = await c.read({ agentId: "a-2" });
    assert.equal("messages" in r && r.messages.length, 1);
    assert.equal(net.asked.length, 3);
    assert.equal(net.asked.at(-1)!.payload.connectionId, b.connectionId);
    net.asked.length = 0;
    assert.deepEqual(await c.send({ agentId: "nobody", clientTxn: TXN, text: "hi" }), { refused: "not_allowed" });
    assert.ok(net.asked.every((x) => x.payload.agentId === undefined), "only the list was asked, never a send for an Agent of no connection");
    // Refused for its connection now: forgotten here, so the next call lists again (and finds it nowhere).
    bAllowed = false;
    net.asked.length = 0;
    assert.deepEqual(await c.read({ agentId: "a-2", after: 1 }), { refused: "not_allowed" });
    assert.deepEqual(await c.read({ agentId: "a-2", after: 1 }), { refused: "not_allowed" });
    assert.deepEqual(net.asked.map((x) => x.payload.agentId ?? "list"), ["a-2", "list", "list"]);
  });

  test("the list: one connection that answers is an answer; none — a passing failure says unavailable, else the refusal; no key here: not_allowed, nothing asked", async () => {
    const a = keyOf("aaaaaaaa-0000-4000-8000-000000000001");
    const b = keyOf("bbbbbbbb-0000-4000-8000-000000000002");
    const answers: Record<string, { status?: number; body?: unknown; raw?: string }> = {};
    const net = network((x) => answers[x.payload.connectionId as string] ?? {});
    const c = chat([a, b], net.fetch);
    answers[a.connectionId] = { body: { agents: [{ agentId: "a-1", name: "小海" }] } };
    answers[b.connectionId] = { status: 403, body: { refused: "not_allowed" } };
    assert.deepEqual(await c.read({}), { agents: [{ agentId: "a-1", name: "小海" }], messages: [], older: false, latest: null });
    answers[a.connectionId] = { status: 503, raw: "<html>busy</html>" };
    assert.deepEqual(await c.read({}), { refused: "unavailable" });
    answers[a.connectionId] = { status: 403, body: { refused: "account" } };
    assert.deepEqual(await c.read({}), { refused: "account" });
    const none = network();
    assert.deepEqual(await chat([], none.fetch).read({}), { refused: "not_allowed" });
    assert.deepEqual(await chat([], none.fetch).send({ agentId: "a-1", clientTxn: TXN, text: "hi" }), { refused: "not_allowed" });
    assert.equal(none.asked.length, 0);
  });

  test("the site's refusals, each only with its own status; anything else — another status, another body, no answer, too slow — is unavailable", async () => {
    const cases: Array<[number, unknown, string]> = [
      [403, { refused: "not_allowed" }, "not_allowed"],
      [403, { refused: "account" }, "account"],
      [429, { refused: "limited" }, "limited"],
      [400, { refused: "invalid" }, "invalid"],
      [403, { refused: "limited" }, "unavailable"],
      [429, null, "unavailable"],
      [400, { refused: "not_allowed" }, "unavailable"],
      [403, "<html>blocked</html>", "unavailable"],
      [500, { refused: "invalid" }, "unavailable"],
      [404, {}, "unavailable"],
    ];
    for (const [status, body, want] of cases) assert.equal(refusalOf(status, body), want, `${status} ${JSON.stringify(body)}`);
    const k = keyOf("11111111-1111-4111-8111-111111111111");
    // Through the calls: refusals as said; a 200 that is not the answer, a network that throws, one that hangs past the bound.
    const said = network(() => ({ status: 429, body: { refused: "limited" } }));
    const c = chat([k], said.fetch);
    assert.deepEqual(await c.read({}), { refused: "limited" });
    const garbled = network((x) => (x.payload.agentId === undefined ? { body: { agents: [{ agentId: "a-1", name: "小海" }] } } : { raw: "not json" }));
    const g = chat([k], garbled.fetch);
    assert.deepEqual(await g.read({ agentId: "a-1" }), { refused: "unavailable" });
    assert.deepEqual(await g.send({ agentId: "a-1", clientTxn: TXN, text: "hi" }), { refused: "unavailable" });
    const throws = chat([k], async () => {
      throw new TypeError("fetch failed");
    });
    assert.deepEqual(await throws.read({}), { refused: "unavailable" });
    const started = Date.now();
    const hangs = chat([k], (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })), { ms: 50 });
    assert.deepEqual(await hangs.read({}), { refused: "unavailable" });
    assert.ok(Date.now() - started < 2_000);
  });

  test("what the page may ask is checked before anything is signed or sent; only the contract's fields go out", async () => {
    const k = keyOf("11111111-1111-4111-8111-111111111111");
    const net = network((x) => (x.payload.agentId === undefined ? { body: { agents: [{ agentId: "a-1", name: "小海" }] } } : { body: { messages: [], older: false, latest: null } }));
    const c = chat([k], net.fetch);
    for (const bad of ["x", 5, [], { agentId: 5 }, { agentId: "" }, { agentId: "a-1", after: -1 }, { agentId: "a-1", before: "3" }, { agentId: "a-1", after: 1.5 }]) {
      assert.deepEqual(await c.read(bad), { refused: "invalid" }, JSON.stringify(bad));
    }
    for (const bad of [undefined, {}, { agentId: "a-1", text: "hi" }, { agentId: "a-1", clientTxn: TXN, text: "   \n" }, { agentId: "a-1", clientTxn: TXN, text: 5 }, { clientTxn: TXN, text: "hi" }]) {
      assert.deepEqual(await c.send(bad), { refused: "invalid" }, JSON.stringify(bad));
    }
    assert.equal(net.asked.length, 0);
    await c.read({ agentId: "a-1", after: 3, connectionId: "someone-else", generation: 99, extra: "never sent" });
    assert.deepEqual(net.asked.at(-1)!.payload, { connectionId: k.connectionId, generation: 1, at: NOW.toISOString(), agentId: "a-1", after: 3 });
    assert.deepEqual(readOpOf({ after: 3 }), {});
    assert.deepEqual(sendOpOf({ agentId: "a-1", clientTxn: TXN, text: " 你好 ", extra: 1 }), { agentId: "a-1", clientTxn: TXN, text: " 你好 " });
  });

  test("the site's answer handed on in the contract's shape only: rows that are not rows left out, attachments by name only", () => {
    const answer = readAnswerOf({
      agents: [{ agentId: "a-1", name: "小海", secret: "x" }, { agentId: "a-1", name: "twice" }, { name: "no id" }],
      messages: [
        { seq: 3, from: "agent", text: "好的", at: "2026-12-11T08:00:00.000Z", attachments: ["plan.pdf", 5, { url: "x" }], reasoning: "never" },
        { seq: -1, from: "owner", text: "bad seq", at: "x", attachments: [] },
        { seq: 4, from: "system", text: "a notice", at: "x", attachments: [] },
        { seq: 5, from: "owner", text: 7, at: "x" },
        { seq: 6, from: "owner", text: "桌面上问的", at: "2026-12-11T08:01:00.000Z", attachments: [], desk: true },
        { seq: 7, from: "agent", text: "not a mark", at: "2026-12-11T08:01:00.000Z", attachments: [], desk: "yes" },
      ],
      older: "yes",
      latest: 5.5,
      extra: true,
    });
    // The desk mark: carried when the site says it (`desk: true`), else none — a site from before it says nothing.
    assert.deepEqual(answer, {
      agents: [{ agentId: "a-1", name: "小海" }],
      messages: [
        { seq: 3, from: "agent", text: "好的", at: "2026-12-11T08:00:00.000Z", attachments: ["plan.pdf"], desk: false },
        { seq: 6, from: "owner", text: "桌面上问的", at: "2026-12-11T08:01:00.000Z", attachments: [], desk: true },
        { seq: 7, from: "agent", text: "not a mark", at: "2026-12-11T08:01:00.000Z", attachments: [], desk: false },
      ],
      older: false,
      latest: null,
    });
    assert.equal(readAnswerOf("x"), null);
    assert.equal(refusalIn({ refused: "something new" }), "unavailable");
    assert.equal(refusalIn({ seq: 1 }), null);
    assert.deepEqual(readOutcome([]), { ok: false, why: "unavailable" });
    assert.deepEqual(sendOutcome({ seq: 9 }), { ok: true, value: 9 });
    assert.deepEqual(sendOutcome({ seq: "9" }), { ok: false, why: "unavailable" });
    assert.deepEqual(sendOutcome({ refused: "limited" }), { ok: false, why: "limited" });
  });

  test("nothing logged but codes: no message, name, id, payload or signature — and a read failing on is said once", async () => {
    const k = keyOf("11111111-1111-4111-8111-111111111111");
    let down = false;
    const net = network((x) => {
      if (down) return { status: 502 };
      if (x.url.endsWith("/send")) return { status: 429, body: { refused: "limited" } };
      return x.payload.agentId === undefined ? { body: { agents: [{ agentId: "a-1", name: "小海" }] } } : { body: { messages: [{ seq: 1, from: "owner", text: "秘密的话", at: NOW.toISOString(), attachments: [] }], older: false, latest: 1 } };
    });
    const logs: string[] = [];
    const c = chat([k], net.fetch, { log: (t) => void logs.push(t) });
    await c.read({});
    await c.read({ agentId: "a-1" });
    await c.send({ agentId: "a-1", clientTxn: TXN, text: "秘密的话" });
    down = true;
    for (let i = 0; i < 4; i++) await c.read({ agentId: "a-1", after: 1 });
    down = false;
    await c.read({ agentId: "a-1", after: 1 });
    assert.deepEqual(logs, ["chat send limited", "chat read unavailable", "chat read ok"]);
    const sigs = net.asked.map((x) => x.body.sig);
    for (const l of logs) for (const bad of ["秘密", "小海", "a-1", TXN, k.connectionId, ...sigs]) assert.ok(!l.includes(bad), l);
  });
});

describe("the desk session: the worker's two requests", () => {
  const A = keyOf("aaaaaaaa-0000-4000-8000-000000000001", 3);
  const B = keyOf("bbbbbbbb-0000-4000-8000-000000000002", 1);
  const turnOp = (over: Record<string, unknown> = {}) => ({ connectionId: A.connectionId, generation: 3, agentId: "a-1", turn: "s-1/7", more: 0, endedAt: "2026-12-12T09:00:00.000Z", said: "你好", answer: "你好呀", ...over });

  test("self: through the connection the Agent came from, signed for its path; who the Agent is, with that connection and generation", async () => {
    // Two connections here; the Agent comes through A.
    let care: Record<string, unknown> = { care: "先认真回应。" };
    const net = network((x) =>
      x.payload.agentId === undefined
        ? { body: { agents: x.payload.connectionId === A.connectionId ? [{ agentId: "a-1", name: "小海" }] : [] } }
        : { body: { name: "小海", persona: "简短", appellation: "老板", ownerName: "星空", ...care, notes: "- 笔记", extra: "dropped" } },
    );
    const c = chat([B, A], net.fetch);
    assert.deepEqual(await c.self({ agentId: "a-1" }), { name: "小海", persona: "简短", appellation: "老板", ownerName: "星空", care: "先认真回应。", notes: "- 笔记", connectionId: A.connectionId, generation: 3 });
    const asked = net.asked.at(-1)!;
    assert.equal(asked.url, `${SITE}${CHAT_SELF_PATH}`);
    assert.deepEqual(asked.payload, { connectionId: A.connectionId, generation: 3, at: NOW.toISOString(), agentId: "a-1" });
    assert.equal(signedBy(A, CHAT_SELF_PATH, asked.body), true);
    assert.equal(signedBy(A, CHAT_READ_PATH, asked.body), false);
    // A site older than that passage sends none: the session starts all the same.
    care = {};
    assert.equal(((await c.self({ agentId: "a-1" })) as { care?: string }).care, "");
    // The same key selection as a read: an Agent of no connection here is not_allowed (nothing but the lists asked).
    net.asked.length = 0;
    assert.deepEqual(await c.self({ agentId: "nobody" }), { refused: "not_allowed" });
    assert.ok(net.asked.every((x) => x.payload.agentId === undefined));
    assert.deepEqual(await c.self({ agentId: "" }), { refused: "invalid" });
  });

  test("self refused as the site says — its 403 `paused` its own word; an answer not of the contract's shape is unavailable", async () => {
    let answer: { status?: number; body?: unknown } = {};
    const net = network((x) => (x.payload.agentId === undefined ? { body: { agents: [{ agentId: "a-1", name: "小海" }] } } : answer));
    const c = chat([A], net.fetch);
    for (const [status, refused] of [[403, "paused"], [403, "not_allowed"], [403, "account"], [429, "limited"], [400, "invalid"]] as const) {
      answer = { status, body: { refused } };
      assert.deepEqual(await c.self({ agentId: "a-1" }), { refused });
    }
    answer = { status: 429, body: { refused: "paused" } };
    assert.deepEqual(await c.self({ agentId: "a-1" }), { refused: "unavailable" });
    answer = { body: { name: "小海", persona: 5 } };
    assert.deepEqual(await c.self({ agentId: "a-1" }), { refused: "unavailable" });
  });

  test("turn: signed with exactly the turn's connection and generation — never the key the Agent comes through now; the site's seqs back", async () => {
    const net = network(() => ({ body: { seqs: [41, 42] } }));
    // The Agent is listed through B now; the turn was made under A (generation 3): it goes under A.
    const c = new OwnChat({ site: SITE, keys: () => [B, A], fetch: net.fetch, now: () => NOW });
    assert.deepEqual(await c.turn(turnOp({ extra: "never sent" })), { seqs: [41, 42] });
    assert.equal(net.asked.length, 1, "no list asked: the binding is the turn's own");
    const asked = net.asked[0]!;
    assert.equal(asked.url, `${SITE}${CHAT_TURN_PATH}`);
    assert.deepEqual(asked.payload, { connectionId: A.connectionId, generation: 3, at: NOW.toISOString(), agentId: "a-1", turn: "s-1/7", more: 0, endedAt: "2026-12-12T09:00:00.000Z", said: "你好", answer: "你好呀" });
    assert.equal(signedBy(A, CHAT_TURN_PATH, asked.body), true);
    // The signature's `at` is the request's own; the turn's time is `endedAt`.
    assert.notEqual(asked.payload.at, asked.payload.endedAt);
    assert.deepEqual(await c.turn(turnOp({ answer: null, more: 2 })), { seqs: [41, 42] });
    assert.equal(net.asked[1]!.payload.answer, null);
  });

  test("turn: no key here for that connection, or for that generation of it — `gone`, nothing asked; a key store that cannot be read now — `unavailable`", async () => {
    const net = network(() => ({ body: { seqs: [1] } }));
    const c = chat([A], net.fetch);
    assert.deepEqual(await c.turn(turnOp({ generation: 2 })), { refused: "gone" });
    assert.deepEqual(await c.turn(turnOp({ connectionId: B.connectionId, generation: 1 })), { refused: "gone" });
    assert.equal(net.asked.length, 0);
    const unreadable = new OwnChat({
      site: SITE,
      keys: () => [],
      exactKey: () => {
        throw new Error("the store is locked");
      },
      fetch: net.fetch,
    });
    assert.deepEqual(await unreadable.turn(turnOp()), { refused: "unavailable" });
    const exact = new OwnChat({ site: SITE, keys: () => [], exactKey: (cid, g) => (cid === A.connectionId && g === 3 ? A : null), fetch: net.fetch, now: () => NOW });
    assert.deepEqual(await exact.turn(turnOp()), { seqs: [1] });
  });

  test("turn: refused as the site says (`paused` its own word); not of the contract's shape, or a body over the route's limit, never sent", async () => {
    let answer: { status?: number; body?: unknown } = {};
    const net = network(() => answer);
    const c = chat([A], net.fetch);
    for (const [status, refused] of [[403, "paused"], [403, "not_allowed"], [429, "limited"], [400, "invalid"], [409, "order"]] as const) {
      answer = { status, body: { refused } };
      assert.deepEqual(await c.turn(turnOp({ more: 1 })), { refused });
    }
    // `order` only with its own status; never a word a chat read or send hears.
    answer = { status: 400, body: { refused: "order" } };
    assert.deepEqual(await c.turn(turnOp({ more: 1 })), { refused: "unavailable" });
    assert.equal(refusalOf(409, { refused: "order" }), "unavailable");
    answer = { body: { seqs: ["1"] } };
    assert.deepEqual(await c.turn(turnOp()), { refused: "unavailable" });
    const sent = net.asked.length;
    for (const bad of [undefined, {}, turnOp({ more: -1 }), turnOp({ turn: "" }), turnOp({ said: 5 }), turnOp({ answer: 5 }), turnOp({ generation: "3" }), turnOp({ said: "字".repeat(90_000) })]) {
      assert.deepEqual(await c.turn(bad), { refused: "invalid" }, JSON.stringify(bad)?.slice(0, 80));
    }
    assert.equal(net.asked.length, sent);
  });

  test("the body the main thread measures is, to the byte, the body the worker signs — quotes, backslashes, controls, emoji and a lone surrogate included", () => {
    const k = keyOf("cccccccc-0000-4000-8000-000000000003", 12);
    const texts = ["", "plain", '引"号\\和\n换行\t', "\u0001\u001f\u007f", "😀🎉", "\ud800 lone", "a".repeat(1000)];
    for (const said of texts) {
      for (const answer of [null, ...texts]) {
        for (const more of [0, 9, 10, 123]) {
          const fields = turnFields({ agentId: "a-1", turn: "s-1/2", endedAt: NOW.toISOString() }, { more, said, answer });
          assert.equal(turnBodyBytes(k.connectionId, k.generation, fields), Buffer.byteLength(signedBody(k, CHAT_TURN_PATH, fields, NOW), "utf8"), JSON.stringify([said, answer, more]));
        }
      }
    }
  });

  test("nothing of a desk request is logged: codes only, a turn failing on said once", async () => {
    const logs: string[] = [];
    let down = true;
    const net = network((x) => (down ? { status: 503 } : x.payload.agentId !== undefined && x.url.endsWith("/self") ? { status: 403, body: { refused: "paused" } } : x.url.endsWith("/turn") ? { body: { seqs: [1] } } : { body: { agents: [{ agentId: "a-1", name: "小海" }] } }));
    const c = chat([A], net.fetch, { log: (t) => void logs.push(t) });
    for (let i = 0; i < 3; i++) await c.turn(turnOp({ said: "秘密的话" }));
    down = false;
    await c.turn(turnOp({ said: "秘密的话" }));
    await c.self({ agentId: "a-1" });
    assert.deepEqual(logs, ["chat turn unavailable", "chat turn ok", "chat self paused"]);
    for (const l of logs) for (const bad of ["秘密", "小海", "a-1", "s-1", A.connectionId]) assert.ok(!l.includes(bad), l);
  });
});

/** A site on 127.0.0.1: every request kept (method, path, headers, body); `answer` makes each reply. */
async function server(answer: (r: { method: string; path: string; headers: IncomingHttpHeaders; body: string }) => { status: number; body?: unknown; headers?: Record<string, string> }) {
  const requests: Array<{ method: string; path: string; headers: IncomingHttpHeaders; body: string }> = [];
  const s: Server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (body += c));
    req.on("end", () => {
      const r = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body };
      requests.push(r);
      const a = answer(r);
      res.writeHead(a.status, { "content-type": "application/json", ...a.headers });
      res.end(a.body === undefined ? "" : JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  return { origin: `http://127.0.0.1:${port}`, requests, close: () => new Promise<void>((r) => s.close(() => r())) };
}
