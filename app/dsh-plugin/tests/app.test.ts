// The worker's side (src/app.ts): pairing as the connector pairs, the key in the plugin's own store, the connection with its one product,
// the page's calls — with a key store in memory, the site's pairing and socket stood in for, and a stand-in model.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { KeyStore, StoredKey } from "../../connector/src/protocol/key.ts";
import type { Claim, Claimed, PairState } from "../../connector/src/protocol/pairing.ts";
import { CAPABILITIES, VERSION, WorkerApp } from "../src/app.ts";
import type { ChatFetch } from "../src/chat.ts";
import type { PageResult, Route } from "../src/protocol.ts";
import { envelope, fakeSocket, removeDir, says, scriptedModel, tempDir, until } from "./helpers.ts";

const SITE = "https://haiyo.test";
const DEFAULT: Route = { provider: "deepseek-account", model: "deepseek-v4" };

class MemoryStore implements KeyStore {
  keys: StoredKey[] = [];
  private = true;
  save(k: StoredKey): void {
    this.keys = [...this.keys.filter((x) => x.connectionId !== k.connectionId), k];
  }
  load(site: string): StoredKey[] {
    return this.keys.filter((k) => k.site === site);
  }
  forget(site: string, connectionId: string): void {
    this.keys = this.keys.filter((k) => !(k.site === site && k.connectionId === connectionId));
  }
  canKeepPrivately(): boolean {
    return this.private;
  }
}

const value = (r: PageResult): any => {
  assert.equal(r.ok, true);
  return (r as { value: unknown }).value;
};

describe("the worker's side", () => {
  let dir: string;
  let store: MemoryStore;
  let claims: Claim[];
  let confirm: (s: Exclude<PairState, { state: "waiting" }>) => void;
  let sockets: Array<ReturnType<typeof fakeSocket> & { url: string }>;
  let apps: WorkerApp[];
  let defaultRoute: Route | null;

  beforeEach(() => {
    dir = tempDir();
    store = new MemoryStore();
    claims = [];
    sockets = [];
    apps = [];
    defaultRoute = DEFAULT;
  });
  afterEach(() => {
    for (const a of apps) a.stop();
    removeDir(dir);
  });

  let wakes: Array<string | undefined>;
  const app = (claimed: Claimed = { ok: true, check: "123456" }, chatFetch?: ChatFetch) => {
    const m = scriptedModel([says("你好")]);
    wakes = [];
    const a = new WorkerApp({
      deskWake: (id) => wakes.push(id),
      config: { site: SITE, dataDir: dir },
      model: m.model,
      defaultRoute: async () => defaultRoute,
      log: () => {},
      store,
      machine: "test-pc",
      ...(chatFetch === undefined ? {} : { chatFetch }),
      open: async (url) => {
        const s = { ...fakeSocket(), url };
        sockets.push(s);
        return s.socket;
      },
      claim: async (_site, c) => (claims.push(c), claimed),
      wait: () => new Promise((resolve) => (confirm = resolve)),
    });
    apps.push(a);
    return { a, m };
  };

  const pair = async (a: WorkerApp, product: string | null = "deepseek_harness") => {
    const started = value(await a.page("pair-start", { code: "abcd-efgh" }));
    assert.deepEqual(started, { ok: true, check: "123456" });
    confirm({ state: "confirmed", connectionId: "11111111-1111-4111-8111-111111111111", generation: 1, ...(product === null ? {} : { product }) });
    // The confirmation is handled in the background: until the page sees it decided.
    for (let i = 0; i < 200 && value(await a.page("pair-status", {})).state === "waiting"; i++) await new Promise((r) => setTimeout(r, 5));
  };

  test("pairing: the code claimed with this computer's new key and the one product here; confirmed, the key kept and the Agent online", async () => {
    const { a } = app();
    a.start();
    assert.equal(value(await a.page("status", {})).connected, false);
    await pair(a);
    await until(() => sockets.length === 1, "a socket");
    assert.equal(claims.length, 1);
    assert.equal(claims[0]!.code, "ABCDEFGH");
    assert.deepEqual(claims[0]!.products, ["deepseek_harness"]);
    assert.equal(claims[0]!.machine, "test-pc");
    assert.equal(store.keys.length, 1);
    assert.equal(store.keys[0]!.product, "deepseek_harness");
    assert.equal(sockets[0]!.url, "wss://haiyo.test/api/connector/ws");
    assert.deepEqual(value(await a.page("pair-status", {})), { state: "connected" });
    const s = value(await a.page("status", {}));
    assert.equal(s.connected, true);
    // The route in use: the app's default when he connected.
    assert.deepEqual(s.route, DEFAULT);
  });

  test("a code that is not one, or a key that cannot be kept private: nothing is claimed", async () => {
    const { a } = app();
    assert.deepEqual(value(await a.page("pair-start", { code: "short" })), { ok: false, why: "bad_code" });
    assert.deepEqual(value(await a.page("pair-start", {})), { ok: false, why: "bad_code" });
    store.private = false;
    assert.deepEqual(value(await a.page("pair-start", { code: "ABCDEFGH" })), { ok: false, why: "not_private" });
    assert.equal(claims.length, 0);
  });

  test("the site's refusal (here: digits that are not this key's) is said as it came, and nothing waits on it", async () => {
    const { a } = app({ ok: false, why: "check_mismatch" });
    assert.deepEqual(value(await a.page("pair-start", { code: "ABCDEFGH" })), { ok: false, why: "check_mismatch" });
    assert.deepEqual(value(await a.page("pair-status", {})), { state: "idle" });
  });

  test("the site bound the connection to another product (or names none): nothing kept, the page told", async () => {
    for (const product of ["claude_code", null]) {
      store = new MemoryStore();
      const { a } = app();
      await pair(a, product);
      assert.deepEqual(value(await a.page("pair-status", {})), { state: "failed", why: "paired_other" });
      assert.equal(store.keys.length, 0);
      a.stop();
    }
  });

  test("void and expired are said as they came", async () => {
    const { a } = app();
    await a.page("pair-start", { code: "ABCDEFGH" });
    confirm({ state: "expired" });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(value(await a.page("pair-status", {})), { state: "expired" });
  });

  test("the route picked on the page is kept in state.json — names and numbers only", async () => {
    const { a } = app();
    assert.equal((await a.page("set-route", { provider: "", model: "x" })).ok, false);
    const s = value(await a.page("set-route", { provider: "my-gateway", model: "m-1", extra: "never kept" }));
    assert.deepEqual(s.route, { provider: "my-gateway", model: "m-1" });
    const kept = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    assert.deepEqual(Object.keys(kept).sort(), ["answers", "day", "route"]);
    assert.deepEqual(kept.route, { provider: "my-gateway", model: "m-1" });
  });

  test("a run, end to end: the client declares one slot and products, takes a subscription run, answers it with the model; a key run is never taken", async () => {
    const { a, m } = app();
    store.save({ site: SITE, connectionId: "22222222-2222-4222-8222-222222222222", generation: 3, privateKey: (await import("../../connector/src/protocol/key.ts")).newKey(), product: "deepseek_harness" });
    a.start();
    await until(() => sockets.length === 1, "a socket");
    const site = sockets[0]!;
    site.deliver({ type: "hello", nonce: "n-1", serverTime: new Date().toISOString() });
    const auth = site.sent.find((f) => f.type === "auth")!;
    assert.deepEqual(auth.capabilities, { ...CAPABILITIES });
    assert.equal(auth.version, VERSION);
    site.deliver({ type: "ready", socketSeq: 1, product: "deepseek_harness" });
    assert.equal(value(await a.page("status", {})).online, true);
    site.deliver({ type: "desk.wake", socketSeq: 0, agentId: "a-1" });
    site.deliver({ type: "desk.wake", socketSeq: 1, agentId: "a-1" });
    assert.deepEqual(wakes, [undefined, "a-1"]);
    const offer = (offerId: string, runId: string, billing: string) => ({
      type: "run.offer",
      offerId,
      runId,
      attempt: 1,
      generation: 3,
      deadline: new Date(Date.now() + 60_000).toISOString(),
      envelope: envelope(),
      mcp: { url: `${SITE}/api/mcp/run`, token: "t", tools: [] },
      billing,
    });
    site.deliver(offer("33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444", "key"));
    assert.equal(site.sent.filter((f) => f.type === "run.accept").length, 0);
    site.deliver(offer("55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666", "subscription"));
    assert.equal(site.sent.filter((f) => f.type === "run.accept").length, 1);
    site.deliver({ type: "run.accepted", offerId: "55555555-5555-4555-8555-555555555555" });
    await until(() => site.sent.some((f) => f.type === "run.result"), "the answer");
    const result = site.sent.find((f) => f.type === "run.result")!;
    assert.equal(result.text, "你好");
    assert.equal(result.truncated, false);
    assert.equal(result.seen, "subscription");
    assert.equal(m.requests.length, 1);
    assert.equal(value(await a.page("status", {})).answersToday, 1);
  });

  test("a connection the site no longer knows (4401): its key forgotten, the page shows not connected and says why", async () => {
    const { a } = app();
    store.save({ site: SITE, connectionId: "77777777-7777-4777-8777-777777777777", generation: 1, privateKey: (await import("../../connector/src/protocol/key.ts")).newKey(), product: "deepseek_harness" });
    a.start();
    await until(() => sockets.length === 1, "a socket");
    sockets[0]!.close(4401);
    const s = value(await a.page("status", {}));
    assert.equal(s.connected, false);
    assert.equal(s.notice, "revoked");
    assert.equal(store.keys.length, 0);
  });

  test("a ready naming another product stops that connection (said), the key kept", async () => {
    const { a } = app();
    store.save({ site: SITE, connectionId: "88888888-8888-4888-8888-888888888888", generation: 1, privateKey: (await import("../../connector/src/protocol/key.ts")).newKey(), product: "deepseek_harness" });
    a.start();
    await until(() => sockets.length === 1, "a socket");
    sockets[0]!.deliver({ type: "ready", socketSeq: 1, product: "codex" });
    const s = value(await a.page("status", {}));
    assert.equal(s.online, false);
    assert.equal(s.notice, "product");
    assert.equal(store.keys.length, 1);
  });

  test("「在这台电脑上断开」: every connection stopped and its key forgotten", async () => {
    const { a } = app();
    store.save({ site: SITE, connectionId: "99999999-9999-4999-8999-999999999999", generation: 1, privateKey: (await import("../../connector/src/protocol/key.ts")).newKey(), product: "deepseek_harness" });
    a.start();
    await until(() => sockets.length === 1, "a socket");
    const s = value(await a.page("disconnect", {}));
    assert.equal(s.connected, false);
    assert.equal(store.keys.length, 0);
  });

  test("the owner's own chat through the page's calls: signed with this site's key of this product only, answered as the site said, nothing written here", async () => {
    const { newKey } = await import("../../connector/src/protocol/key.ts");
    const own: StoredKey = { site: SITE, connectionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", generation: 2, privateKey: newKey(), product: "deepseek_harness" };
    store.keys = [
      own,
      { site: SITE, connectionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", generation: 1, privateKey: newKey(), product: "claude_code" },
      { site: "https://elsewhere.test", connectionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", generation: 1, privateKey: newKey(), product: "deepseek_harness" },
    ];
    const asked: Array<{ url: string; payload: Record<string, unknown> }> = [];
    const { a } = app(undefined, async (url, init) => {
      const payload = JSON.parse((JSON.parse(init.body) as { payload: string }).payload) as Record<string, unknown>;
      asked.push({ url, payload });
      const body = url.endsWith("/send") ? { seq: 21 } : payload.agentId === undefined ? { agents: [{ agentId: "a-1", name: "小海" }] } : { messages: [{ seq: 20, from: "agent", text: "在的", at: "2026-12-11T08:00:00.000Z", attachments: [] }], older: false, latest: 20 };
      return { status: 200, text: async () => JSON.stringify(body) };
    });
    assert.deepEqual(value(await a.page("chat-read", {})).agents, [{ agentId: "a-1", name: "小海" }]);
    assert.deepEqual(value(await a.page("chat-read", { agentId: "a-1" })).messages.map((m: { seq: number }) => m.seq), [20]);
    assert.deepEqual(value(await a.page("chat-send", { agentId: "a-1", clientTxn: "ffffffff-ffff-4fff-8fff-ffffffffffff", text: "在吗" })), { seq: 21 });
    assert.deepEqual(value(await a.page("chat-send", { agentId: "a-1", text: "在吗" })), { refused: "invalid" });
    assert.ok(asked.every((x) => x.url.startsWith(`${SITE}/api/connector/chat/`) && x.payload.connectionId === own.connectionId));
    assert.equal(asked.length, 3);
    assert.deepEqual(readdirSync(dir), []);
  });

  test("the desk's two requests (the main thread's, no page call has their names): who the Agent is, and a turn under its exact key from the store — a store that cannot be read is a passing failure, not a binding gone", async () => {
    const { newKey } = await import("../../connector/src/protocol/key.ts");
    const made: StoredKey = { site: SITE, connectionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", generation: 2, privateKey: newKey(), product: "deepseek_harness" };
    store.keys = [made, { ...made, connectionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", product: "claude_code" }];
    const asked: Array<{ url: string; payload: Record<string, unknown> }> = [];
    const { a } = app(undefined, async (url, init) => {
      const payload = JSON.parse((JSON.parse(init.body) as { payload: string }).payload) as Record<string, unknown>;
      asked.push({ url, payload });
      const body = url.endsWith("/turn") ? { seqs: [7, 8] } : url.endsWith("/self") ? { name: "小海", persona: "", appellation: null, ownerName: "星空", notes: "" } : { agents: [{ agentId: "a-1", name: "小海" }] };
      return { status: 200, text: async () => JSON.stringify(body) };
    });
    assert.deepEqual(value(await a.desk("self", { agentId: "a-1" })), { name: "小海", persona: "", appellation: null, ownerName: "星空", care: "", notes: "", connectionId: made.connectionId, generation: 2 });
    const turn = { connectionId: made.connectionId, generation: 2, agentId: "a-1", turn: "s-1/1", more: 0, endedAt: "2026-12-12T09:00:00.000Z", said: "你好", answer: null };
    assert.deepEqual(value(await a.desk("turn", turn)), { seqs: [7, 8] });
    // Of another product, or another generation: no key for that binding here.
    assert.deepEqual(value(await a.desk("turn", { ...turn, connectionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" })), { refused: "gone" });
    assert.deepEqual(value(await a.desk("turn", { ...turn, generation: 1 })), { refused: "gone" });
    store.load = () => {
      throw new Error("locked");
    };
    assert.deepEqual(value(await a.desk("turn", turn)), { refused: "unavailable" });
    assert.equal((await a.desk("nope", {})).ok, false);
    assert.equal((await a.page("self", { agentId: "a-1" })).ok, false, "not a page call");
    assert.deepEqual(asked.map((x) => new URL(x.url).pathname), ["/api/connector/chat/read", "/api/connector/chat/self", "/api/connector/chat/turn"]);
    assert.deepEqual(readdirSync(dir), [], "nothing written by the worker");
  });

  test("an unknown page call, or one that throws inside, is a failure — never a rejection", async () => {
    const { a } = app();
    assert.equal((await a.page("nope", {})).ok, false);
    store.load = () => {
      throw new Error("disk");
    };
    assert.equal((await a.page("status", {})).ok, true);
  });
});
