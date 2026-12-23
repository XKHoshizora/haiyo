// What becomes of a send whose answer never came: the sender's lookup says whether the message is stored, for a text, one file and an album
// alike (design 2026-12-01 §4.3). Nothing that was published may stay on the page as unsent, or be shown twice.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDataLayer } from "../src/data/store.jsx";
import { toView } from "../src/data/viewmodel.js";
import { ANN, ATT, D1, G1, ME_ID, apiError, deferred, direct, fakeFile, fakeTimers, fakeTransport, fakeUploads, group, range, settle, syncOf, wire } from "./fixtures.js";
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
  const layer = createDataLayer({ transport, api, timers, now: () => NOW, random: () => 0.5, uuid: () => `tx-${++n}`, storage });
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
  return { layer, api, up, transport, timers, model, view, messages, rows, last: (id = D1) => messages(id).at(-1), push, reconnect, actions: layer.actions };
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
