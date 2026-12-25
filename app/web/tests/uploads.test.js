// A staged file can need another upload if the sender leaves and rejoins before the send answers.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDataLayer } from "../src/data/store.jsx";
import { UPLOADS_AGAIN } from "../src/data/uploadErrors.js";
import { toView, formatSize } from "../src/data/viewmodel.js";
import { ME } from "../src/data/identities.js";
import { ANN, ATT, D1, G1, ME_ID, apiError, direct, fakeFile, fakeTimers, fakeTransport, fakeUploads, group, notice, range, settle, syncOf, wire } from "./fixtures.js";

const loadedSync = () => syncOf([direct(D1, ANN, { lastSeq: 3 }), group(G1, { lastSeq: 40 })], [...range(D1, 1, 3), ...range(G1, 11, 40)]);

let layers = [];
afterEach(() => {
  for (const l of layers) l.stop();
  layers = [];
});

async function loaded({ sendMessage = vi.fn(() => new Promise(() => {})) } = {}) {
  const transport = fakeTransport({ sync: loadedSync });
  const up = fakeUploads();
  const api = { uploadAttachment: up.uploadAttachment, sendMessage, markRead: vi.fn(), listMessages: vi.fn() };
  let n = 0;
  const timers = fakeTimers();
  const layer = createDataLayer({ transport, api, timers, now: () => 1_700_000_000_000, random: () => 0.5, uuid: () => `tx-${++n}` });
  layers.push(layer);
  layer.start();
  await settle();
  const view = () => toView(layer.getSnapshot().model, { now: 1_700_000_000_000 });
  const staged = (id) => view().staged[id] ?? null;
  const messages = (id) => view().convs[id].messages;
  const last = (id) => messages(id).at(-1);
  return { layer, api, up, transport, timers, staged, messages, last, actions: layer.actions };
}

describe("staging and sending a file", () => {
  it("shows upload progress on the chip and sends its file and caption under one clientTxn", async () => {
    const file = fakeFile("报告.pdf", 2048);
    const attachment = ATT(1, { name: file.name, size: file.size });
    const sendMessage = vi.fn(async () => ({ message: wire(D1, 4, ME_ID, "", { kind: "file", attachment }), duplicate: false }));
    const { actions, up, staged, last, messages } = await loaded({ sendMessage });
    actions.stage(D1, [file]);
    expect(up.uploadAttachment).toHaveBeenCalledWith(D1, file, expect.objectContaining({ onProgress: expect.any(Function), signal: expect.any(AbortSignal) }));
    expect(staged(D1).items[0]).toMatchObject({ name: file.name, size: 2048, status: "uploading", progress: 0 });
    up.progress(0, 0.456);
    expect(staged(D1).items[0].progress).toBe(0.45);
    expect(messages(D1)).toHaveLength(3);
    expect(sendMessage).not.toHaveBeenCalled();
    up.finish(0, attachment);
    await settle();
    expect(sendMessage).not.toHaveBeenCalled();
    const done = actions.sendStaged(D1, " 请看 ");
    expect(last(D1)).toMatchObject({ id: "tx:tx-1", kind: "file", status: "sending", text: file.name, caption: "请看", attachment: { id: attachment.id, size: 2048, url: null } });
    await expect(done).resolves.toMatchObject({ ok: true, clientTxn: "tx-1" });
    expect(sendMessage).toHaveBeenCalledWith(D1, { clientTxn: "tx-1", attachmentId: attachment.id, text: "请看" });
    expect(last(D1)).toMatchObject({ id: "m4", kind: "file", status: "sent", text: file.name });
  });

  it("an uploaded image stays a file card and cannot be cancelled while its message is sending", async () => {
    const { actions, up, last } = await loaded();
    actions.stage(D1, [fakeFile("a.png", 5, "image/png")]);
    up.finish(0, ATT(1, { name: "a.png", inline: true }));
    await settle();
    actions.sendStaged(D1);
    expect(actions.cancelUpload("tx-1")).toMatchObject({ ok: false });
    expect(last(D1)).toMatchObject({ kind: "file", status: "sending", upload: null, attachment: { id: ATT(1).id, url: null } });
    expect(last(D1).src).toBeUndefined();
  });

  it("three slots serve both conversations in order after an upload succeeds or fails", async () => {
    const { actions, up, staged } = await loaded();
    for (const [id, name] of [[D1, "a"], [G1, "b"], [D1, "c"], [G1, "d"], [D1, "e"]]) actions.stage(id, [fakeFile(name)]);
    expect(up.calls.map((c) => c.file.name)).toEqual(["a", "b", "c"]);
    expect(staged(G1).items[1].status).toBe("queued");
    up.finish(1);
    await settle();
    expect(up.calls.map((c) => c.file.name)).toEqual(["a", "b", "c", "d"]);
    up.fail(0, apiError(0, "network_error"));
    await settle();
    expect(up.calls.map((c) => c.file.name)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("queued chips never upload after removal or leaving their conversation", async () => {
    const { actions, up, staged, transport } = await loaded();
    actions.stage(D1, ["a", "b", "c", "d"].map((name) => fakeFile(name)));
    actions.stage(G1, [fakeFile("e")]);
    const queued = staged(D1).items[3];
    expect(queued.status).toBe("queued");
    expect(staged(G1).items[0].status).toBe("queued");
    actions.unstage(D1, queued.key);
    transport.socket.emit({ type: "gone", id: G1 });
    up.finish(0);
    await settle();
    expect(up.calls.map((c) => c.file.name)).toEqual(["a", "b", "c"]);
    expect(staged(D1).items.map((i) => i.name)).toEqual(["a", "b", "c"]);
    expect(staged(G1)).toBeNull();
  });

  it("stages nothing for a missing conversation or a non-file", async () => {
    const { actions, up, staged } = await loaded();
    expect(actions.stage("nope", [fakeFile("a")])).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(actions.stage(D1, [null, {}])).toMatchObject({ added: 0 });
    expect(staged(D1)).toBeNull();
    expect(up.uploadAttachment).not.toHaveBeenCalled();
  });
});

// A gap in catch-up ends the stay while the send is unanswered. Retrying must upload the file into the new stay.
async function reAdded({ transport, timers }, seq) {
  const joined = notice(G1, seq, "", { event: "member_joined", actorId: ANN, principalId: ME_ID });
  const messages = [joined, wire(G1, seq + 1, ANN)];
  transport.socket.drop(1006);
  transport.handlers.catchUp = () => ({ messages, gone: [], more: false });
  transport.handlers.sync = () => syncOf([direct(D1, ANN, { lastSeq: 3 }), group(G1, { lastSeq: seq + 1 })], [...range(D1, 1, 3), ...messages]);
  timers.advance(timers.delays()[0]);
  await settle();
}

async function staleSends(names = ["a"], caption = "") {
  const env = await loaded();
  const { actions, up, last } = env;
  for (const [i, name] of names.entries()) {
    actions.stage(G1, [fakeFile(name)]);
    up.finish(i);
    await settle();
    actions.sendStaged(G1, caption);
  }
  await reAdded(env, 60);
  expect(last(G1)).toMatchObject({ status: "failed", error: { code: "stale" } });
  return env;
}

describe("retrying a staged file after rejoining the conversation", () => {
  it("a re-upload frees its slot before the message send answers", async () => {
    const { actions, api, up, last } = await staleSends();
    actions.retrySend("tx-1");
    actions.stage(D1, ["b", "c", "d"].map((name) => fakeFile(name)));
    expect(up.calls).toHaveLength(4);
    up.progress(1, 0.456);
    expect(last(G1).upload).toEqual({ phase: "uploading", progress: 0.45 });
    up.finish(1);
    await settle();
    expect(up.calls.map((c) => c.file.name)).toEqual(["a", "a", "b", "c", "d"]);
    expect(api.sendMessage).toHaveBeenLastCalledWith(G1, { clientTxn: "tx-1", attachmentId: ATT(2).id });
    expect(last(G1)).toMatchObject({ upload: null, status: "sending" });
  });

  it("cancelling a running re-upload removes its message and starts the next file", async () => {
    const { actions, up, messages } = await staleSends();
    const retry = actions.retrySend("tx-1");
    actions.stage(D1, ["b", "c", "d"].map((name) => fakeFile(name)));
    expect(actions.cancelUpload("tx-1")).toEqual({ ok: true });
    expect(up.calls[1].signal.aborted).toBe(true);
    await expect(retry).resolves.toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(up.calls.map((c) => c.file.name)).toEqual(["a", "a", "b", "c", "d"]);
    await settle();
    expect(messages(G1).map((m) => m.seq)).toEqual([60, 61]);
  });

  it("cancelling a queued re-upload removes its message without uploading it", async () => {
    const { actions, up, messages, last } = await staleSends();
    actions.stage(D1, ["b", "c", "d"].map((name) => fakeFile(name)));
    const retry = actions.retrySend("tx-1");
    expect(last(G1).upload.phase).toBe("queued");
    expect(actions.cancelUpload("tx-1")).toEqual({ ok: true });
    await expect(retry).resolves.toMatchObject({ ok: false, error: { code: "cancelled" } });
    up.finish(1);
    await settle();
    expect(up.calls).toHaveLength(4);
    expect(messages(G1).map((m) => m.seq)).toEqual([60, 61]);
  });

  it("a re-upload the line breaks every time goes a few times by itself, then waits for 重试", async () => {
    const { actions, api, up, last, timers, transport } = await staleSends();
    api.sentByTxn = vi.fn(async () => Promise.reject(apiError(404, "not_found")));
    void actions.retrySend("tx-1");
    for (let i = 0; i <= UPLOADS_AGAIN; i += 1) {
      expect(up.calls).toHaveLength(2 + i);
      up.fail(1 + i, apiError(0, "network_error"));
      await settle();
      expect(last(G1).waits ?? false).toBe(i < UPLOADS_AGAIN);
      timers.advance(60_000);
      await settle();
    }
    transport.socket.drop(1006);
    timers.advance(600_000);
    await settle();
    expect(up.calls).toHaveLength(2 + UPLOADS_AGAIN);
    expect(last(G1)).toMatchObject({ status: "failed", failure: "网络不通，连上后点重试", offers: ["retry", "discard"] });
  });

  it("a failed re-upload keeps its clientTxn through another retry and can be removed", async () => {
    const { actions, up, last, messages } = await staleSends();
    const first = actions.retrySend("tx-1");
    up.fail(1, apiError(429, "rate_limited"));
    await expect(first).resolves.toMatchObject({ ok: false, error: { code: "rate_limited" } });
    expect(last(G1)).toMatchObject({ id: "tx:tx-1", status: "failed", clientTxn: "tx-1", upload: null, error: { code: "rate_limited" }, offers: ["retry", "discard"] });
    const again = actions.retrySend("tx-1");
    expect(up.uploadAttachment).toHaveBeenCalledTimes(3);
    expect(last(G1)).toMatchObject({ status: "sending", upload: { phase: "uploading" } });
    up.fail(2, apiError(413, "too_large", "quota"));
    await again;
    expect(last(G1)).toMatchObject({ status: "failed", error: { code: "too_large", reason: "quota" }, offers: ["revise", "discard"] });
    expect(actions.cancelUpload("tx-1")).toEqual({ ok: true });
    expect(messages(G1)).toHaveLength(2);
  });

  it("editing a re-upload after a full quota returns the failed chip to the composer", async () => {
    const { actions, up, api, staged } = await staleSends();
    api.sentByTxn = vi.fn(async () => { throw apiError(404, "not_found"); });
    const send = actions.retrySend("tx-1");
    up.fail(1, apiError(413, "too_large", "quota"));
    await send;
    await expect(actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: true });
    expect(staged(G1).items[0]).toMatchObject({ status: "failed", error: { reason: "quota" } });
  });

  it("cannot_send on re-upload fails the file and shows the hold", async () => {
    const { actions, up, last, layer, transport } = await staleSends();
    transport.handlers.conversation = (id) => group(id, { lastSeq: 61, canSend: { ok: false, reason: "blocked" } });
    actions.retrySend("tx-1");
    up.fail(1, apiError(403, "cannot_send", "blocked"));
    await settle();
    expect(last(G1)).toMatchObject({ status: "failed", error: { code: "cannot_send", reason: "blocked" } });
    expect(toView(layer.getSnapshot().model).convs[G1].hold).toMatchObject({ reason: "blocked" });
  });

  it("a late re-upload is never posted after removal and rejoining", async () => {
    const { actions, api, up, transport, messages } = await staleSends();
    const done = actions.retrySend("tx-1");
    transport.socket.emit({ type: "gone", id: G1 });
    transport.handlers.sync = () => syncOf([direct(D1, ANN, { lastSeq: 3 }), group(G1, { lastSeq: 82 })], [...range(D1, 1, 3), notice(G1, 80, "", { event: "member_joined", actorId: ANN, principalId: ME_ID }), ...range(G1, 81, 82)]);
    transport.socket.emit({ type: "conversation", id: G1 });
    await settle();
    up.finish(1);
    await expect(done).resolves.toMatchObject({ ok: false, error: { code: "stale" } });
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(messages(G1).map((m) => m.seq)).toEqual([80, 81, 82]);
  });

  it("a queued re-upload is skipped after leaving", async () => {
    const { actions, up, transport } = await staleSends();
    actions.stage(D1, ["b", "c", "d"].map((name) => fakeFile(name)));
    const queued = actions.retrySend("tx-1");
    transport.socket.emit({ type: "gone", id: G1 });
    up.finish(1);
    await expect(queued).resolves.toMatchObject({ ok: false, error: { code: "stale" } });
    expect(up.calls.map((c) => c.file.name)).toEqual(["a", "b", "c", "d"]);
  });

  it("another retry aborts the earlier stay's running upload and frees its slot", async () => {
    const env = await staleSends();
    const { actions, up, last } = env;
    const old = actions.retrySend("tx-1");
    actions.stage(D1, [fakeFile("b"), fakeFile("c")]);
    await reAdded(env, 80);
    expect(last(G1)).toMatchObject({ status: "failed", error: { code: "stale" } });
    actions.retrySend("tx-1");
    await expect(old).resolves.toMatchObject({ ok: false, error: { code: "stale" } });
    expect(up.calls[1].signal.aborted).toBe(true);
    expect(up.calls.map((c) => c.file.name)).toEqual(["a", "a", "b", "c", "a"]);
    up.finish(1);
    await settle();
    expect(up.calls).toHaveLength(5);
    for (const i of [2, 3, 4]) up.finish(i);
    await settle();
    actions.stage(D1, ["x", "y", "z"].map((name) => fakeFile(name)));
    expect(up.calls.slice(5).map((c) => c.file.name)).toEqual(["x", "y", "z"]);
  });

  it("another retry replaces the earlier stay's queued upload exactly once", async () => {
    const env = await staleSends();
    const { actions, up } = env;
    actions.stage(D1, ["b", "c", "d"].map((name) => fakeFile(name)));
    const old = actions.retrySend("tx-1");
    await reAdded(env, 80);
    actions.retrySend("tx-1");
    await expect(old).resolves.toMatchObject({ ok: false, error: { code: "stale" } });
    up.finish(1);
    await settle();
    expect(up.calls.map((c) => c.file.name)).toEqual(["a", "b", "c", "d", "a"]);
    up.finish(2);
    up.finish(3);
    await settle();
    expect(up.calls).toHaveLength(5);
  });

  it("stop settles running and queued re-uploads and they can be retried after restart", async () => {
    const { actions, up, layer, last } = await staleSends(["a", "b", "c", "d"]);
    const retries = [1, 2, 3, 4].map((n) => actions.retrySend(`tx-${n}`));
    expect(last(G1).upload.phase).toBe("queued");
    layer.stop();
    expect(up.calls.slice(4).every((c) => c.signal.aborted)).toBe(true);
    for (const retry of retries) await expect(retry).resolves.toMatchObject({ ok: false, error: { code: "stopped" } });
    await settle();
    expect(up.calls).toHaveLength(7);
    expect(layer.getSnapshot().model.pending["tx-1"]).toMatchObject({ status: "failed", upload: null, error: { code: "network_error" } });
    layer.start();
    await settle();
    expect(last(G1)).toMatchObject({ status: "failed" });
    actions.retrySend("tx-1");
    expect(up.calls).toHaveLength(8);
    expect(up.calls[7].file.name).toBe("a");
  });

  it("a queued file stays separate from my text with the same caption", async () => {
    const { actions, transport, messages } = await staleSends(["a"], "hi");
    actions.stage(D1, ["b", "c", "d"].map((name) => fakeFile(name)));
    actions.retrySend("tx-1");
    transport.socket.emit({ type: "message", message: wire(G1, 62, ME_ID, "hi") });
    expect(messages(G1).map((m) => m.id)).toEqual(["m60", "m61", "m62", "tx:tx-1"]);
    expect(messages(G1).at(-1)).toMatchObject({ from: ME, caption: "hi", upload: { phase: "queued" } });
  });
});

describe("formatSize", () => {
  it.each([
    [0, "0 B"],
    [932, "932 B"],
    [1024, "1 KB"],
    [1536, "1.5 KB"],
    [12 * 1024 * 1024, "12 MB"],
    [50 * 1024 * 1024, "50 MB"],
    [3.25 * 1024 ** 3, "3.3 GB"],
  ])("%s → %s", (n, text) => expect(formatSize(n)).toBe(text));
});
