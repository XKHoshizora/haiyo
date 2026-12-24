// What becomes of a send whose answer never came: the sender's lookup says whether the message is stored, for a text, one file and an album
// alike (design 2026-12-01 §4.3). Nothing that was published may stay on the page as unsent, or be shown twice.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDataLayer } from "../src/data/store.jsx";
import { toView } from "../src/data/viewmodel.js";
import { ANN, ATT, D1, G1, ME, ME_ID, apiError, deferred, direct, fakeFile, fakeTimers, fakeTransport, fakeUploads, group, range, settle, syncOf, wire } from "./fixtures.js";
import { album } from "./albums.js";

const NOW = 1_700_000_000_000;
const loadedSync = () => syncOf([direct(D1, ANN, { lastSeq: 3 }), group(G1, { lastSeq: 40 })], [...range(D1, 1, 3), ...range(G1, 11, 40)]);
const lost = () => apiError(0, "network_error");
const notFound = () => apiError(404, "not_found");
const never = () => new Promise(() => {});

let layers = [];
afterEach(() => {
  for (const l of layers) l.stop();
  layers = [];
});

/** A data layer, synced and live, over routes that never answer unless the test says so; the lookup finds nothing. */
async function loaded({ api: routes = {}, storage = null, sync = loadedSync } = {}) {
  const up = fakeUploads();
  const api = {
    uploadAttachment: up.uploadAttachment,
    sendMessage: vi.fn(never),
    sendAlbum: vi.fn(never),
    sentByTxn: vi.fn(async () => Promise.reject(notFound())),
    getSite: vi.fn(async () => ({ attachmentsPerMessage: 10 })),
    markRead: vi.fn(),
    listMessages: vi.fn(),
    ...routes,
  };
  const transport = fakeTransport({ sync });
  transport.getSite = () => Promise.resolve({ attachmentsPerMessage: 10 });
  let n = 0;
  const timers = fakeTimers();
  const page = new EventTarget();
  const layer = createDataLayer({ transport, api, timers, now: () => NOW, random: () => 0.5, uuid: () => `tx-${++n}`, storage, page });
  layers.push(layer);
  layer.start();
  await settle();
  const model = () => layer.getSnapshot().model;
  const view = () => toView(model(), { now: NOW });
  const messages = (id = D1) => view().convs[id].messages;
  const rows = (id = D1) => messages(id).map((m) => [m.id, m.status]);
  const push = async (message) => {
    transport.socket.emit({ type: "message", message });
    await settle();
  };
  /** The connection drops and comes back. */
  const reconnect = async () => {
    transport.socket.drop(1006);
    timers.advance(60_000);
    await settle();
    expect(layer.getSnapshot().connection).toBe("live");
  };
  /** The browser says it is online again; the socket may never have noticed that it was not. */
  const online = async () => {
    page.dispatchEvent(new Event("online"));
    await settle();
  };
  return { layer, api, up, transport, timers, model, view, messages, rows, last: (id = D1) => messages(id).at(-1), push, reconnect, online, actions: layer.actions };
}

/** The three kinds of message: `send(env)` stages what it needs and sends it once; `stored` is the message the service keeps. */
const KINDS = [
  {
    kind: "a text",
    route: "sendMessage",
    send: async (env) => env.actions.sendStaged(D1, "你好"),
    stored: (seq = 4) => wire(D1, seq, ME_ID, "你好"),
  },
  {
    kind: "one file",
    route: "sendMessage",
    send: async (env) => {
      env.actions.stage(D1, [fakeFile("a.pdf", 100)]);
      await settle();
      env.up.finish(0);
      await settle();
      return env.actions.sendStaged(D1, "看");
    },
    stored: (seq = 4) => wire(D1, seq, ME_ID, "看", { kind: "file", attachment: ATT(1, { name: "a.pdf", size: 100 }) }),
  },
  {
    kind: "an album",
    route: "sendAlbum",
    send: async (env) => {
      env.actions.stage(D1, [fakeFile("a.pdf", 100), fakeFile("b.pdf", 100)]);
      await settle();
      env.up.finish(0);
      env.up.finish(1);
      await settle();
      return env.actions.sendStaged(D1, "看");
    },
    stored: (seq = 4) => album(D1, seq, ME_ID, [ATT(1, { name: "a.pdf", size: 100 }), ATT(2, { name: "b.pdf", size: 100 })], "看"),
  },
];
const before = [
  ["m1", "sent"],
  ["m2", "sent"],
  ["m3", "sent"],
];

describe.each(KINDS)("$kind whose answer is lost", ({ route, send, stored }) => {
  it.each([
    ["no answer at all", lost],
    ["a 5xx", () => apiError(502, "unknown")],
  ])("%s: the lookup is asked, and the stored message takes its place", async (_name, error) => {
    const env = await loaded({ api: { [route]: vi.fn(async () => Promise.reject(error())), sentByTxn: vi.fn(async () => ({ message: stored() })) } });
    await expect(send(env)).resolves.toMatchObject({ ok: true, clientTxn: "tx-1" });
    expect(env.api.sentByTxn).toHaveBeenCalledWith(D1, "tx-1");
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
    expect(env.model().pending).toEqual({});
  });

  it("while the lookup is asked it is still being sent, and not called unsent", async () => {
    const asked = deferred();
    const env = await loaded({ api: { [route]: vi.fn(async () => Promise.reject(lost())), sentByTxn: vi.fn(() => asked.promise) } });
    const sent = send(env);
    await settle();
    await settle();
    expect(env.last().status).toBe("sending");
    asked.reject(notFound());
    await expect(sent).resolves.toMatchObject({ ok: false });
    expect(env.last()).toMatchObject({ id: "tx:tx-1", status: "failed" });
    expect(env.last().unsure ?? false).toBe(false);
  });

  it("the lookup lost too: the entry says it is not known, is asked about again once the connection is back, and becomes the message", async () => {
    const env = await loaded({ api: { [route]: vi.fn(async () => Promise.reject(lost())), sentByTxn: vi.fn(async () => Promise.reject(lost())) } });
    await expect(send(env)).resolves.toMatchObject({ ok: false });
    expect(env.last()).toMatchObject({ id: "tx:tx-1", status: "failed", unsure: true });
    env.api.sentByTxn.mockImplementation(async () => ({ message: stored() }));
    await env.reconnect();
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
    expect(env.model().pending).toEqual({});
  });

  it("asked again and nothing is stored: only now is it unsent for certain", async () => {
    const env = await loaded({ api: { [route]: vi.fn(async () => Promise.reject(lost())), sentByTxn: vi.fn(async () => Promise.reject(lost())) } });
    await send(env);
    env.api.sentByTxn.mockImplementation(async () => Promise.reject(notFound()));
    const asked = env.api.sentByTxn.mock.calls.length;
    await env.reconnect();
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(asked + 1);
    expect(env.last()).toMatchObject({ id: "tx:tx-1", status: "failed" });
    expect(env.last().unsure ?? false).toBe(false);
  });

  it("its push arrives while the entry still says failed: one row, the message", async () => {
    // (A gateway gave up while the service was still storing it: the lookup found nothing yet.)
    const env = await loaded({ api: { [route]: vi.fn(async () => Promise.reject(apiError(504, "unknown"))) } });
    await expect(send(env)).resolves.toMatchObject({ ok: false });
    expect(env.last()).toMatchObject({ id: "tx:tx-1", status: "failed" });
    env.api.sentByTxn.mockImplementation(async () => ({ message: stored() }));
    await env.push(stored());
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
    expect(env.model().pending).toEqual({});
  });

  it("重试 refused while the first try is still unknown: the lookup is asked, the refusal not taken for the whole story", async () => {
    const env = await loaded({ api: { [route]: vi.fn(async () => Promise.reject(lost())), sentByTxn: vi.fn(async () => Promise.reject(lost())) } });
    await send(env);
    env.api[route].mockImplementation(async () => Promise.reject(apiError(429, "rate_limited")));
    env.api.sentByTxn.mockImplementation(async () => ({ message: stored() }));
    await expect(env.actions.retrySend("tx-1")).resolves.toMatchObject({ ok: true });
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
  });

  it("a sign-out while it was being sent: signed in again, the lookup says what became of it", async () => {
    const env = await loaded();
    void send(env);
    await settle();
    await settle();
    expect(env.last().status).toBe("sending");
    env.layer.stop();
    env.api.sentByTxn.mockImplementation(async () => ({ message: stored() }));
    env.layer.start();
    await settle();
    expect(env.api.sentByTxn).toHaveBeenLastCalledWith(D1, "tx-1");
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
  });

  it("refused outright: failed at once, and nobody is asked", async () => {
    const env = await loaded({ api: { [route]: vi.fn(async () => Promise.reject(apiError(429, "rate_limited"))) } });
    await expect(send(env)).resolves.toMatchObject({ ok: false, error: { code: "rate_limited" } });
    await env.reconnect();
    expect(env.api.sentByTxn).not.toHaveBeenCalled();
    expect(env.last()).toMatchObject({ id: "tx:tx-1", status: "failed" });
  });
});

// ───────── a reload of the page: a second data layer over the same storage

/** A browser's sessionStorage, as far as the data layer uses it. */
const memoryStorage = () => {
  const items = new Map();
  return {
    getItem: (k) => (items.has(k) ? items.get(k) : null),
    setItem: (k, v) => items.set(k, String(v)),
    removeItem: (k) => items.delete(k),
    key: (i) => [...items.keys()][i] ?? null,
    get length() {
      return items.size;
    },
    items,
  };
};
const KEY = `haiyo.unsentAlbums.${ME_ID}`;

describe.each(KINDS)("$kind unsent when the page is loaded again", ({ route, send, stored }) => {
  it("still being sent then, and stored: it is the message", async () => {
    const storage = memoryStorage();
    void send(await loaded({ storage }));
    await settle();
    await settle();
    const again = await loaded({ storage, api: { sentByTxn: vi.fn(async () => ({ message: stored() })) } });
    expect(again.api.sentByTxn).toHaveBeenCalledWith(D1, "tx-1");
    expect(again.rows()).toEqual([...before, ["m4", "sent"]]);
    expect(storage.items.size).toBe(0);
  });

  it("not known then, and not stored: it is asked about before it is shown as failed, and 重试 sends the same key and the same content", async () => {
    const storage = memoryStorage();
    const first = await loaded({ storage, api: { [route]: vi.fn(async () => Promise.reject(lost())), sentByTxn: vi.fn(async () => Promise.reject(lost())) } });
    await send(first);
    const asked = deferred();
    const again = await loaded({ storage, api: { sentByTxn: vi.fn(() => asked.promise) } });
    expect(again.last()).toMatchObject({ id: "tx:tx-1", status: "sending" });
    asked.reject(notFound());
    await settle();
    expect(again.last()).toMatchObject({ id: "tx:tx-1", status: "failed" });
    void again.actions.retrySend("tx-1");
    const [id, body] = first.api[route].mock.calls[0];
    const { fresh: _first, ...same } = body;
    expect(again.api[route]).toHaveBeenCalledWith(id, same);
    expect(again.up.calls).toHaveLength(0);
  });

  it("whether it is stored cannot be asked yet: it says so, and is asked about once the connection is back", async () => {
    const storage = memoryStorage();
    const nobodyAnswers = { [route]: vi.fn(async () => Promise.reject(lost())), sentByTxn: vi.fn(async () => Promise.reject(lost())) };
    await send(await loaded({ storage, api: nobodyAnswers }));
    const again = await loaded({ storage, api: { sentByTxn: vi.fn(async () => Promise.reject(lost())) } });
    expect(again.last()).toMatchObject({ id: "tx:tx-1", status: "failed", unsure: true });
    again.api.sentByTxn.mockImplementation(async () => ({ message: stored() }));
    await again.reconnect();
    expect(again.rows()).toEqual([...before, ["m4", "sent"]]);
  });

  it("refused outright before the reload: it is still there, with what refused it", async () => {
    const storage = memoryStorage();
    await send(await loaded({ storage, api: { [route]: vi.fn(async () => Promise.reject(apiError(429, "rate_limited"))) } }));
    const again = await loaded({ storage, api: { sentByTxn: vi.fn(async () => Promise.reject(lost())) } });
    expect(again.last()).toMatchObject({ id: "tx:tx-1", status: "failed", error: { code: "rate_limited" } });
    expect(again.last().unsure ?? false).toBe(false);
  });

  it("删除 is for good", async () => {
    const storage = memoryStorage();
    const first = await loaded({ storage, api: { [route]: vi.fn(async () => Promise.reject(lost())) } });
    await send(first);
    first.actions.discardFailed("tx-1");
    expect((await loaded({ storage })).rows()).toEqual(before);
  });
});

// ───────── the one owner of the lines nobody knows the fate of (data/unsure.js)

describe("a line nobody knows the fate of, while the socket stays live throughout", () => {
  const badGateway = () => apiError(502, "unknown");
  const tooFast = () => apiError(429, "rate_limited");
  /** A text whose answer was lost and whose lookup got `answer` instead of one; the socket never closed. */
  const unsureLine = async (answer = lost, more = {}) => {
    const env = await loaded({ api: { sendMessage: vi.fn(async () => Promise.reject(lost())), sentByTxn: vi.fn(async () => answer()) }, ...more });
    await env.actions.sendStaged(D1, "你好");
    return env;
  };
  const failing = (error) => () => Promise.reject(error());
  const pass = async (env, ms) => {
    env.timers.advance(ms);
    await settle();
  };
  /** `n` texts kept by the page before, of which nobody knows. */
  const waiting = (n) => {
    const storage = memoryStorage();
    const pending = Array.from({ length: n }, (_, i) => ({ clientTxn: `old-${i + 1}`, conversationId: D1, text: `第 ${i + 1} 条`, replyToSeq: null, mentions: [], lost: "unknown", at: NOW, afterSeq: 3, error: { code: "network_error", reason: null } }));
    storage.setItem(KEY, JSON.stringify({ pending, drafts: {} }));
    return storage;
  };

  it.each([
    ["no answer", failing(lost), 5_000],
    ["a 502", failing(badGateway), 5_000],
    ["a 429", failing(tooFast), 60_000],
    ["an answer that is no message", async () => ({ message: { ok: true } }), 5_000],
    ["an empty answer", async () => null, 5_000],
    ["a 404 that is not the service's own", failing(() => apiError(404, "unknown")), 5_000],
  ])("the lookup got %s: it is not sure, never unsent, and is asked again by itself", async (_how, answer, after) => {
    const env = await unsureLine(answer);
    expect(env.last()).toMatchObject({ id: "tx:tx-1", status: "failed", unsure: true });
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(1);
    await pass(env, after - 1);
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(1);
    env.api.sentByTxn.mockImplementation(async () => ({ message: wire(D1, 4, ME_ID, "你好") }));
    await pass(env, 1);
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
    expect(env.transport.sockets).toHaveLength(1);
    expect(env.layer.getSnapshot().connection).toBe("live");
  });

  it("asked after 5 s, then after twice as long each time up to a minute, for as long as it is not known; then never again", async () => {
    const env = await unsureLine(failing(lost));
    for (const s of [5, 10, 20, 40, 60, 60, 60]) {
      env.api.sentByTxn.mockClear();
      await pass(env, s * 1_000 - 1);
      expect(env.api.sentByTxn, `before ${s} s`).not.toHaveBeenCalled();
      await pass(env, 1);
      expect(env.api.sentByTxn, `after ${s} s`).toHaveBeenCalledTimes(1);
    }
    env.api.sentByTxn.mockClear();
    env.api.sentByTxn.mockImplementation(async () => Promise.reject(notFound()));
    await pass(env, 60_000);
    expect(env.last()).toMatchObject({ status: "failed" });
    expect(env.last().unsure ?? false).toBe(false);
    for (let m = 0; m < 5; m += 1) await pass(env, 60_000);
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(1);
  });

  it("the browser says the network is back: asked at once, and the waits start short again", async () => {
    const env = await unsureLine(failing(lost));
    for (const s of [5, 10, 20]) await pass(env, s * 1_000);
    env.api.sentByTxn.mockClear();
    await env.online();
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(1);
    await pass(env, 5_000);
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(2);
  });

  it("the network is back while a lookup still hangs from before: never two at once, and the next follows it without a wait", async () => {
    const env = await unsureLine(failing(lost));
    const hanging = deferred();
    env.api.sentByTxn.mockClear();
    env.api.sentByTxn.mockImplementationOnce(() => hanging.promise).mockImplementation(async () => ({ message: wire(D1, 4, ME_ID, "你好") }));
    await pass(env, 5_000);
    await env.online();
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(1);
    hanging.reject(lost());
    await settle();
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
  });

  it("refused for asking too fast: neither the network nor the socket coming back shortens that wait", async () => {
    const env = await unsureLine(failing(tooFast));
    await env.online();
    env.transport.socket.drop(1006);
    await pass(env, 30_000);
    expect(env.layer.getSnapshot().connection).toBe("live");
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(1);
    await pass(env, 30_000);
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(2);
  });

  it("another send lost meanwhile does not wait for the long pause of an older one", async () => {
    const env = await unsureLine(failing(lost));
    for (const s of [5, 10, 20, 40]) await pass(env, s * 1_000);
    await env.actions.sendStaged(D1, "再一条");
    env.api.sentByTxn.mockClear();
    await pass(env, 5_000);
    expect(env.api.sentByTxn).toHaveBeenCalled();
  });

  it("fifty of them: one at a time, each once; those not stored are not asked about at the next connections", async () => {
    let now = 0;
    let most = 0;
    const sentByTxn = vi.fn(async () => {
      now += 1;
      most = Math.max(most, now);
      await Promise.resolve();
      now -= 1;
      return Promise.reject(notFound());
    });
    const env = await loaded({ storage: waiting(50), api: { sentByTxn } });
    await settle();
    expect(most).toBe(1);
    expect(sentByTxn).toHaveBeenCalledTimes(50);
    expect(env.messages().slice(3).every((m) => m.status === "failed" && !m.unsure)).toBe(true);
    await env.reconnect();
    await env.online();
    await env.reconnect();
    expect(sentByTxn).toHaveBeenCalledTimes(50);
  });

  it("fifty of them and no answer: one request says so for all, and each gets its turn at the next ones", async () => {
    const sentByTxn = vi.fn(failing(lost));
    const env = await loaded({ storage: waiting(50), api: { sentByTxn } });
    const asked = sentByTxn.mock.calls.length;
    expect(asked).toBeLessThanOrEqual(2); // (the page's start, and the socket that became live)
    expect(env.messages().slice(3).every((m) => m.status === "failed" && m.unsure)).toBe(true);
    for (let i = 0; i < 4; i += 1) await pass(env, 60_000);
    const keys = sentByTxn.mock.calls.map(([, key]) => key);
    expect(keys).toHaveLength(asked + 4);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("signed out, nobody is asked any more; signed in again, it goes on", async () => {
    const env = await unsureLine(failing(lost));
    env.layer.stop();
    env.api.sentByTxn.mockClear();
    await pass(env, 300_000);
    await env.online();
    expect(env.api.sentByTxn).not.toHaveBeenCalled();
    env.api.sentByTxn.mockImplementation(async () => ({ message: wire(D1, 4, ME_ID, "你好") }));
    env.layer.start();
    await settle();
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
  });
});

describe("my message comes late, after the lookup had said there is none", () => {
  const late = () => wire(D1, 4, ME_ID, "你好");
  const saidAbsent = (storage = null) => loaded({ storage, api: { sendMessage: vi.fn(async () => Promise.reject(lost())) } });

  it.each([
    ["no answer", lost],
    ["a 429", () => apiError(429, "rate_limited")],
  ])("by a push, while the lookup gets %s: one row, the message; and it is that message once the lookup says so", async (_how, error) => {
    const env = await saidAbsent();
    await env.actions.sendStaged(D1, "你好");
    expect(env.last()).toMatchObject({ id: "tx:tx-1", status: "failed" });
    env.api.sentByTxn.mockImplementation(async () => Promise.reject(error()));
    await env.push(late());
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
    env.api.sentByTxn.mockImplementation(async () => ({ message: late() }));
    env.timers.advance(60_000);
    await settle();
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
    expect(env.model().pending).toEqual({});
  });

  it("with the sync of the page loaded again, while the lookup is refused: one row, never 没发出去 beside it", async () => {
    const storage = memoryStorage();
    await (await saidAbsent(storage)).actions.sendStaged(D1, "你好");
    const sync = () => syncOf([direct(D1, ANN, { lastSeq: 4 })], [...range(D1, 1, 3), late()]);
    const again = await loaded({ storage, sync, api: { sentByTxn: vi.fn(async () => Promise.reject(apiError(429, "rate_limited"))) } });
    expect(again.rows()).toEqual([...before, ["m4", "sent"]]);
    again.api.sentByTxn.mockImplementation(async () => ({ message: late() }));
    again.timers.advance(60_000);
    await settle();
    expect(again.model().pending).toEqual({});
  });

  it("the page loaded again without it: still 没发出去, and nobody is asked again", async () => {
    const storage = memoryStorage();
    await (await saidAbsent(storage)).actions.sendStaged(D1, "你好");
    const again = await loaded({ storage });
    expect(again.last()).toMatchObject({ id: "tx:tx-1", status: "failed" });
    expect(again.last().unsure ?? false).toBe(false);
    expect(again.api.sentByTxn).not.toHaveBeenCalled();
  });

  it("I left the group and was added again while it was being sent: stored in the new stay, it is not also shown as failed", async () => {
    const env = await loaded();
    void env.actions.sendText(G1, "你好");
    await settle();
    const rejoined = () => syncOf([direct(D1, ANN, { lastSeq: 3 }), group(G1, { lastSeq: 61, joinedSeq: 55 })], [...range(D1, 1, 3), ...range(G1, 56, 60), wire(G1, 61, ME_ID, "你好")]);
    env.api.sentByTxn.mockImplementation(async () => ({ message: wire(G1, 61, ME_ID, "你好") }));
    env.transport.handlers.sync = rejoined;
    await env.reconnect();
    expect(env.rows(G1).at(-1)).toEqual(["m61", "sent"]);
    expect(env.model().pending).toEqual({});
  });
});

describe("what one file left unsent offers after a reload", () => {
  const one = KINDS[1];

  it("its upload is gone at the service: 编辑 gives back its words and says the file must be picked again", async () => {
    const storage = memoryStorage();
    await one.send(await loaded({ storage, api: { sendMessage: vi.fn(async () => Promise.reject(lost())) } }));
    const again = await loaded({ storage, api: { sendMessage: vi.fn(async () => Promise.reject(apiError(400, "invalid_request"))) } });
    await again.actions.retrySend("tx-1");
    expect(again.last()).toMatchObject({ status: "failed", offers: ["revise", "discard"] });
    await expect(again.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: true });
    expect(again.view().refills[D1]).toMatchObject({ text: "看" });
    expect(again.view().staged[D1]).toMatchObject({ items: [], notice: { text: "1 个附件已失效，请重新选择文件" } });
    expect(again.rows()).toEqual(before);
  });

  it("its file was still going up again: nothing pretends it can go on, 编辑 gives back its words", async () => {
    const storage = memoryStorage();
    const kept = { clientTxn: "tx-9", conversationId: D1, text: "看", replyToSeq: null, mentions: [], file: { name: "a.pdf", size: 100 }, at: NOW, afterSeq: 3, error: { code: "network_error", reason: null } };
    storage.setItem(KEY, JSON.stringify({ pending: [kept], drafts: {} }));
    const again = await loaded({ storage });
    expect(again.last()).toMatchObject({ id: "tx:tx-9", status: "failed", offers: ["revise", "discard"] });
    await expect(again.actions.reviseFailed("tx-9")).resolves.toMatchObject({ ok: true });
    expect(again.view().refills[D1]).toMatchObject({ text: "看" });
    expect(again.view().staged[D1]).toMatchObject({ items: [], notice: { text: "1 个附件已失效，请重新选择文件" } });
  });
});

describe("the words in the composer when the page is loaded again", () => {
  const mentions = [{ id: ANN, start: 0, length: 3 }];

  it("words handed back to a chat that is not open (an album refused, its question over) come back as its draft, after what was there", async () => {
    const storage = memoryStorage();
    const first = await loaded({ storage, api: { sendAlbum: vi.fn(async () => Promise.reject(apiError(400, "bad_mentions"))) } });
    first.actions.stage(G1, [fakeFile("a.pdf", 100), fakeFile("b.pdf", 100)]);
    await settle();
    first.up.finish(0);
    first.up.finish(1);
    await settle();
    await first.actions.sendStaged(G1, "@小安 看", { mentions });
    expect(first.view().refills[G1]).toMatchObject({ text: "@小安 看" });
    expect((await loaded({ storage })).view().drafts).toEqual({ [G1]: { text: "@小安 看", mentions } });
    // (Another one before the chat is opened, and words typed there meanwhile in what was the box.)
    first.actions.setDraft(G1, "在写");
    const again = await loaded({ storage });
    expect(again.view().drafts).toEqual({ [G1]: { text: "在写\n@小安 看", mentions: [{ id: ANN, start: 3, length: 3 }] } });
    expect(again.view().refills[G1]).toBeUndefined();
  });

  it("a stop of the page's data (a legal page opened in this tab, signed in again) keeps them just as well", async () => {
    const env = await loaded({ api: { sendMessage: vi.fn(async () => Promise.reject(apiError(400, "bad_mentions"))) } });
    await env.actions.sendStaged(D1, "你好");
    env.actions.reviseFailed("tx-1");
    env.layer.stop();
    env.layer.start();
    await settle();
    expect(env.view().drafts).toEqual({ [D1]: "你好" });
  });

  it("taken by the composer, they are its draft alone", async () => {
    const storage = memoryStorage();
    const first = await loaded({ storage, api: { sendMessage: vi.fn(async () => Promise.reject(apiError(400, "bad_mentions"))) } });
    await first.actions.sendStaged(D1, "你好");
    first.actions.reviseFailed("tx-1");
    first.actions.takeRefill(D1);
    first.actions.setDraft(D1, "你好");
    expect((await loaded({ storage })).view().drafts).toEqual({ [D1]: "你好" });
  });

  it("come back in their conversation, with the picked mentions and what they reply to", async () => {
    const storage = memoryStorage();
    const first = await loaded({ storage });
    first.actions.setDraft(G1, "@小安 在写", mentions);
    first.actions.setDraft(D1, "只是几个字");
    first.actions.setQuote(D1, 2);
    const again = await loaded({ storage });
    expect(again.view().drafts).toEqual({ [G1]: { text: "@小安 在写", mentions }, [D1]: "只是几个字" });
    expect(again.view().staged[D1]).toMatchObject({ quoteSeq: 2 });
  });

  it("sent or deleted, they do not", async () => {
    const storage = memoryStorage();
    const first = await loaded({ storage, api: { sendMessage: vi.fn(async () => ({ message: wire(D1, 4, ME_ID, "在写") })) } });
    first.actions.setDraft(D1, "在写");
    await first.actions.sendStaged(D1, "在写");
    first.actions.setDraft(D1, "");
    expect(storage.items.size).toBe(0);
  });

  it("the answer to a question card stays an answer to that card", async () => {
    const storage = memoryStorage();
    const first = await loaded({ storage });
    first.actions.setReplyTo(D1, "errand-1");
    first.actions.setDraft(D1, "可以");
    expect((await loaded({ storage })).view().replyTo).toEqual({ [D1]: "errand-1" });
  });

  it("a conversation that is gone meanwhile, or that I left and joined again, takes them along", async () => {
    const storage = memoryStorage();
    const first = await loaded({ storage, api: { sendMessage: vi.fn(async () => Promise.reject(lost())) } });
    first.actions.setDraft(D1, "一对一里的字");
    first.actions.setDraft(G1, "群里的字");
    await first.actions.sendText(G1, "群里没发出去的");
    const rejoined = () => syncOf([group(G1, { lastSeq: 60, joinedSeq: 55 })], range(G1, 56, 60));
    const again = await loaded({ storage, sync: rejoined });
    expect(again.view().drafts).toEqual({});
    expect(again.model().pending).toEqual({});
    expect(storage.items.size).toBe(0);
  });
});

describe("whose they are", () => {
  const OTHER = "00000000-0000-4000-8000-0000000000af";
  const write = async (env) => {
    env.actions.setDraft(D1, "在写");
    await env.actions.sendText(D1, "没发出去的");
  };
  const lostSend = { sendMessage: vi.fn(async () => Promise.reject(lost())) };

  it("another account in the same tab sees nothing of them, and does not remove them", async () => {
    const storage = memoryStorage();
    await write(await loaded({ storage, api: lostSend }));
    const theirs = () => ({ ...loadedSync(), me: { ...ME, id: OTHER } });
    const other = await loaded({ storage, sync: theirs });
    expect(other.view().drafts).toEqual({});
    expect(other.model().pending).toEqual({});
    other.actions.setDraft(D1, "别人写的");
    const again = await loaded({ storage });
    expect(again.view().drafts).toEqual({ [D1]: "在写" });
    expect(again.last()).toMatchObject({ id: "tx:tx-1" });
  });

  it("the session ends: nothing of them is left in the browser, not even what the composer writes as it closes; signed in again in this tab, they are still in the box", async () => {
    const storage = memoryStorage();
    const env = await loaded({ storage, api: lostSend });
    await write(env);
    expect(storage.items.size).toBe(1);
    env.layer.forgetUnsent();
    env.actions.setDraft(D1, "在写的最后几个字");
    expect(storage.items.size).toBe(0);
    env.layer.stop();
    env.layer.start();
    await settle();
    expect(env.view().drafts).toEqual({ [D1]: "在写的最后几个字" });
    expect(storage.items.size).toBe(1);
  });

  it("the page loaded again is told at its first request that the session is over: what the page before kept goes, whoever's it was, and nothing else of the tab does", async () => {
    const storage = memoryStorage();
    storage.setItem("haiyo.theme", "dark");
    await write(await loaded({ storage, api: lostSend }));
    const other = await loaded({ storage, sync: () => ({ ...loadedSync(), me: { ...ME, id: OTHER } }) });
    other.actions.setDraft(D1, "别人写的");
    expect(storage.items.size).toBe(3);
    // (A layer that never synced: nobody has said yet whose it is.)
    createDataLayer({ transport: fakeTransport(), api: {}, timers: fakeTimers(), storage }).forgetUnsent();
    expect([...storage.items.keys()]).toEqual(["haiyo.theme"]);
  });
});

describe("a storage that cannot be counted on", () => {
  it("one that refuses everything: typing and sending go on as ever", async () => {
    const no = () => {
      throw new Error("refused");
    };
    const env = await loaded({ storage: { getItem: no, setItem: no, removeItem: no }, api: { sendMessage: vi.fn(async () => Promise.reject(lost())) } });
    env.actions.setDraft(D1, "在写");
    await expect(env.actions.sendText(D1, "你好")).resolves.toMatchObject({ ok: false });
    expect(env.view().drafts).toEqual({ [D1]: "在写" });
    expect(env.last()).toMatchObject({ id: "tx:tx-1", status: "failed" });
  });

  it("one that is full keeps no older words in place of the newest", async () => {
    const storage = memoryStorage();
    const env = await loaded({ storage });
    env.actions.setDraft(D1, "旧的");
    storage.setItem = () => {
      throw new Error("full");
    };
    env.actions.setDraft(D1, "新的");
    expect(storage.items.size).toBe(0);
  });

  it("what an older version of the page kept (albums alone, in a list) still loads; anything else is passed over", async () => {
    const storage = memoryStorage();
    const files = [ATT(1, { name: "a.pdf", size: 100 }), ATT(2, { name: "b.pdf", size: 100 })].map(({ id, name, size, inline }) => ({ id, name, size, inline, mime: null }));
    const old = { clientTxn: "tx-7", conversationId: D1, text: "看", replyToSeq: null, mentions: [], attachments: files, at: NOW, afterSeq: 3, status: "sending", error: null };
    storage.setItem(KEY, JSON.stringify([old, { clientTxn: "x" }, null]));
    const again = await loaded({ storage });
    expect(again.api.sentByTxn).toHaveBeenCalledWith(D1, "tx-7");
    expect(again.rows()).toEqual([...before, ["tx:tx-7", "failed"]]);
    storage.setItem(KEY, JSON.stringify({ pending: "?", drafts: { [D1]: 3, [G1]: { text: "好", mentions: "?" } } }));
    expect((await loaded({ storage })).view().drafts).toEqual({ [G1]: "好" });
  });
});

describe("a text is never claimed by its words alone", () => {
  it("the same words sent from another device arrive while a text is unsent: the lookup says they are not it, once, and both stay", async () => {
    const env = await loaded({ api: { sendMessage: vi.fn(async () => Promise.reject(lost())) } });
    await env.actions.sendStaged(D1, "好");
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(1);
    await env.push(wire(D1, 4, ME_ID, "好"));
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(2);
    expect(env.rows()).toEqual([...before, ["m4", "sent"], ["tx:tx-1", "failed"]]);
    await env.push(wire(D1, 5, ANN, "嗯"));
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(2);
  });

  it("while nobody can say whose the arrived words are, they are shown once", async () => {
    const env = await loaded({ api: { sendMessage: vi.fn(async () => Promise.reject(lost())), sentByTxn: vi.fn(async () => Promise.reject(lost())) } });
    await env.actions.sendStaged(D1, "好");
    await env.push(wire(D1, 4, ME_ID, "好"));
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
  });

  it("改一下 on a text whose first try is unknown asks first: stored after all, nothing goes back into the composer", async () => {
    const env = await loaded({ api: { sendMessage: vi.fn(async () => Promise.reject(lost())), sentByTxn: vi.fn(async () => Promise.reject(lost())) } });
    await env.actions.sendStaged(D1, "你好");
    env.api.sendMessage.mockImplementation(async () => Promise.reject(apiError(400, "bad_mentions")));
    await env.actions.retrySend("tx-1");
    expect(env.last()).toMatchObject({ status: "failed", unsure: true, error: { code: "bad_mentions" } });
    env.api.sentByTxn.mockImplementation(async () => ({ message: wire(D1, 4, ME_ID, "你好") }));
    await expect(env.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: true, sent: true });
    expect(env.rows()).toEqual([...before, ["m4", "sent"]]);
    expect(env.view().refills[D1]).toBeUndefined();
  });
});
