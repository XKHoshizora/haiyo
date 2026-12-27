// Staging several files for one message (design 2026-12-01 §5, §4.2-4.4; T7): the chips and the quote of a conversation, their uploads,
// 发送 by how many chips there are and what the site allows, the frozen payload, the sender's lookup before anything returns to the
// composer, the refusals and their details. The composer itself is T8's; here the data layer is driven as it will drive it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASK_LIMIT_MS, ApiError } from "../src/api/http.js";
import * as routes from "../src/api/routes.js";
import { createDataLayer } from "../src/data/store.jsx";
import { STAGE_MAX, BUSY_RETRY_MS, BUSY_RETRIES } from "../src/data/actions.js";
import { toView } from "../src/data/viewmodel.js";
import { UPLOADS_AGAIN, albumRefusalText, chipFailureText, failureText } from "../src/data/uploadErrors.js";
import { ANN, ATT, D1, G1, ME_ID, apiError, deferred, direct, fakeFile, fakeTimers, fakeTransport, fakeUploads, group, range, settle, syncOf, wire } from "./fixtures.js";
import { album } from "./albums.js";

const NOW = 1_700_000_000_000;
const loadedSync = () => syncOf([direct(D1, ANN, { lastSeq: 3 }), group(G1, { lastSeq: 40 })], [...range(D1, 1, 3), ...range(G1, 11, 40)]);

let layers = [];
afterEach(() => {
  for (const l of layers) l.stop();
  layers = [];
  vi.useRealTimers();
});

/** `URL.createObjectURL` / `revokeObjectURL` recorded (jsdom has neither) while `run` runs. */
async function withObjectUrls(run) {
  const made = [];
  const revoked = [];
  const had = { create: Object.getOwnPropertyDescriptor(URL, "createObjectURL"), revoke: Object.getOwnPropertyDescriptor(URL, "revokeObjectURL") };
  URL.createObjectURL = (f) => (made.push(f.name), `blob:${f.name}`);
  URL.revokeObjectURL = (u) => revoked.push(u);
  try {
    await run({ made, revoked });
  } finally {
    if (had.create) Object.defineProperty(URL, "createObjectURL", had.create);
    else delete URL.createObjectURL;
    if (had.revoke) Object.defineProperty(URL, "revokeObjectURL", had.revoke);
    else delete URL.revokeObjectURL;
  }
}

const lost = () => apiError(0, "network_error");
const notFound = () => apiError(404, "not_found");

/** A data layer, synced, whose site says `perMessage` files a message (10: albums on). */
async function loaded({ perMessage = 10, attachmentMaxBytes, sendMessage, sendAlbum, sentByTxn, getSite, transport, storage = null } = {}) {
  const up = fakeUploads();
  const api = {
    uploadAttachment: up.uploadAttachment,
    sendMessage: sendMessage ?? vi.fn(() => new Promise(() => {})),
    sendAlbum: sendAlbum ?? vi.fn(() => new Promise(() => {})),
    sentByTxn: sentByTxn ?? vi.fn(async () => {
      throw notFound();
    }),
    getSite: getSite ?? vi.fn(async () => ({ attachmentsPerMessage: 1 })),
    markRead: vi.fn(),
    listMessages: vi.fn(),
  };
  // (The conversations are there when they are asked for: a 404 of the album route is about the route alone.)
  const tx = transport ?? fakeTransport({ sync: loadedSync, conversation: (id) => loadedSync().conversations.find((c) => c.id === id) });
  tx.getSite = () => Promise.resolve({ attachmentsPerMessage: perMessage, attachmentMaxBytes });
  let n = 0;
  const timers = fakeTimers();
  const layer = createDataLayer({ transport: tx, api, timers, now: () => NOW, random: () => 0.5, uuid: () => `tx-${++n}`, storage });
  layers.push(layer);
  layer.start();
  await settle();
  const model = () => layer.getSnapshot().model;
  const view = () => toView(model(), { now: NOW });
  const staged = (id) => view().staged[id] ?? null;
  const messages = (id) => view().convs[id].messages;
  const last = (id) => messages(id).at(-1);
  return { layer, api, up, transport: tx, timers, model, view, staged, messages, last, actions: layer.actions };
}

/** Stages files and finishes their uploads (call i of `up` answers file i), so 发送 may go. */
async function stagedDone(env, conversationId, names) {
  const before = env.up.calls.length;
  env.actions.stage(conversationId, names.map((name) => fakeFile(name, 100)));
  await settle();
  for (let i = before; i < before + names.length; i += 1) {
    env.up.finish(i);
    await settle();
  }
  return env.up.calls.slice(before).map((c, i) => ATT(before + i + 1, { name: c.file.name, size: c.file.size }));
}

// ───────── the routes and the error details (W9)

describe("the album route, the sender's lookup and the refusal's ids (api)", () => {
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ message: { seq: 1 } }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("sendAlbum posts the body to …/albums; sentByTxn asks …/sent/:clientTxn", async () => {
    const body = { clientTxn: "k3J", text: "这些是什么", attachmentIds: ["u1", "u2"], replyToSeq: 4, mentions: [{ id: ANN, start: 0, length: 2 }] };
    await routes.sendAlbum(D1, body);
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/conversations/${D1}/albums`);
    expect(fetchMock.mock.calls[0][1].method).toBe("POST");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(body);
    await routes.sentByTxn(D1, "a/b");
    expect(fetchMock.mock.calls[1][0]).toBe(`/api/conversations/${D1}/sent/a%2Fb`);
    expect(fetchMock.mock.calls[1][1].method).toBe("GET");
  });

  it("a 400 attachment_unavailable keeps its ids (each {id, state}, nothing else); any other error has none", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "attachment_unavailable", ids: [{ id: "a", state: "sent" }, { id: "b", state: "expired", extra: 1 }, { id: 3 }, null, { id: "c", state: "not_yours" }] }), { status: 400 }),
    );
    const err = await routes.sendAlbum(D1, { clientTxn: "x", attachmentIds: ["a", "b"] }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 400, code: "attachment_unavailable" });
    expect(err.ids).toEqual([
      { id: "a", state: "sent" },
      { id: "b", state: "expired" },
      { id: "c", state: "not_yours" },
    ]);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "albums_unavailable" }), { status: 409 }));
    expect((await routes.sendAlbum(D1, { clientTxn: "x", attachmentIds: ["a", "b"] }).catch((e) => e)).ids).toBeNull();
  });
});

// ───────── the words (uploadErrors.js)

describe("what a chip and a refused album say", () => {
  it("a chip's failure", () => {
    expect(chipFailureText({ code: "too_large" })).toBe("文件太大，请换个小一点的文件");
    // (Taking the file off makes no room: it is no way out, and is not offered as one.)
    expect(failureText({ code: "too_large", reason: "quota" })).toBe("存附件的空间用完了，文字照常能发");
    expect(chipFailureText({ code: "too_large", reason: "quota" })).toBe("存附件的空间用完了，文字照常能发");
    expect(chipFailureText({ code: "unreadable" })).toBe("读不出这个文件（是文件夹吗？）");
    expect(chipFailureText({ code: "rate_limited" })).toBe("上传太频繁，稍后重试");
    expect(chipFailureText({ code: "rate_limited", reason: "busy" })).toBe("同时上传的文件太多，稍后重试");
    expect(chipFailureText({ code: "expired" })).toBe("这个附件已失效，重试会重新上传");
    expect(chipFailureText({ code: "network_error" })).toBe("等网络恢复后自动上传");
    expect(chipFailureText({ code: "network_error" }, null, UPLOADS_AGAIN)).toBe("等网络恢复后自动上传");
    expect(chipFailureText({ code: "network_error" }, null, UPLOADS_AGAIN + 1)).toBe("网络不通，连上后点重试");
  });

  it("a refused album counts its files by state, in the order sent, expired, not yours", () => {
    const ids = [
      { id: "a", state: "not_yours" },
      { id: "b", state: "sent" },
      { id: "c", state: "expired" },
      { id: "d", state: "sent" },
    ];
    expect(albumRefusalText({ code: "attachment_unavailable", ids })).toBe("2 个附件已在另一条消息里发出，1 个附件已失效，1 个附件不可用");
    expect(albumRefusalText({ code: "attachment_unavailable", ids: [{ id: "a", state: "expired" }] })).toBe("1 个附件已失效");
    expect(albumRefusalText({ code: "albums_unavailable" })).toBe("暂时不能一次发多个附件，内容都还在");
    expect(albumRefusalText({ code: "network_error" })).toBe(failureText({ code: "network_error" }));
  });
});

// ───────── staging (§5, every row)

describe("stage: pick, paste and drop", () => {
  it("one chip per file, in order, each uploading at once, 3 at a time; the same file twice is two chips; a 0-byte untyped file is staged", async () => {
    const env = await loaded();
    const same = fakeFile("a.pdf", 100, "application/pdf");
    const res = env.actions.stage(D1, [same, same, fakeFile("empty", 0, ""), fakeFile("d.txt", 5, "text/plain")]);
    expect(res).toMatchObject({ ok: true, added: 4, ignored: 0 });
    await settle();
    const items = env.staged(D1).items;
    expect(items.map((i) => [i.name, i.size])).toEqual([
      ["a.pdf", 100],
      ["a.pdf", 100],
      ["empty", 0],
      ["d.txt", 5],
    ]);
    expect(new Set(items.map((i) => i.key)).size).toBe(4);
    expect(env.up.calls.map((c) => c.file.name)).toEqual(["a.pdf", "a.pdf", "empty"]);
    expect(items.map((i) => i.status)).toEqual(["uploading", "uploading", "uploading", "queued"]);
    env.up.finish(2);
    await settle();
    expect(env.up.calls.map((c) => c.file.name)).toEqual(["a.pdf", "a.pdf", "empty", "d.txt"]);
    expect(env.staged(D1).items[2]).toMatchObject({ status: "done", id: ATT(3).id });
  });

  it("past 10 the rest are not staged, and the person is told how many were left out", async () => {
    const env = await loaded();
    env.actions.stage(D1, ["a", "b", "c", "d"].map((n) => fakeFile(n)));
    const res = env.actions.stage(D1, Array.from({ length: 9 }, (_, i) => fakeFile(`f${i}`)));
    expect(STAGE_MAX).toBe(10);
    expect(res).toMatchObject({ ok: true, added: 6, ignored: 3, text: "一条消息最多 10 个附件，已忽略 3 个" });
    expect(env.staged(D1).items).toHaveLength(10);
    expect(env.staged(D1).notice).toMatchObject({ text: "一条消息最多 10 个附件，已忽略 3 个" });
    env.actions.clearNotice(D1);
    expect(env.staged(D1).notice).toBeNull();
  });

  it("what was said of the files left out goes with the message it was about: sent, or its last file taken away", async () => {
    const env = await loaded();
    const eleven = Array.from({ length: 11 }, (_, i) => `f${i}`);
    env.actions.stage(D1, eleven.map((n) => fakeFile(n)));
    for (let i = 0; i < 10; i += 1) {
      env.up.finish(i);
      await settle();
    }
    expect(env.staged(D1)).toMatchObject({ ready: true, notice: { text: "一条消息最多 10 个附件，已忽略 1 个" } });
    void env.actions.sendStaged(D1, "");
    expect(env.staged(D1)).toBeNull();

    env.actions.stage(G1, eleven.map((n) => fakeFile(n)));
    const { items } = env.staged(G1);
    for (const { key } of items.slice(1)) env.actions.unstage(G1, key);
    expect(env.staged(G1).notice).not.toBeNull();
    env.actions.unstage(G1, items[0].key);
    expect(env.staged(G1)).toBeNull();
  });

  it("uses the site's file size for both staging and the refusal", async () => {
    const max = 200 * 1024 ** 2;
    const env = await loaded({ attachmentMaxBytes: max });
    env.actions.stage(D1, [fakeFile("big", max + 1), fakeFile("edge", max)]);
    await settle();
    expect(env.up.calls.map((c) => c.file.name)).toEqual(["edge"]);
    expect(env.staged(D1).items[0]).toMatchObject({ name: "big", status: "failed", error: { code: "too_large" }, text: "超过 200 MB" });
    expect(env.actions.retryStaged(D1, env.staged(D1).items[0].key)).toMatchObject({ ok: false });
    expect(env.up.calls).toHaveLength(1);
  });

  it("lets the server decide while reconnecting and keeps the limit that caused an earlier refusal", async () => {
    const env = await loaded({ attachmentMaxBytes: 64 * 1024 ** 2 });
    const file = fakeFile("large", 150 * 1024 ** 2);
    env.actions.stage(D1, [file]);
    expect(env.staged(D1).items[0].text).toBe("超过 64 MB");
    const site = deferred();
    env.transport.getSite = () => site.promise;
    env.transport.socket.drop(1006);
    env.timers.advance(60_000);
    await settle();
    expect(env.model().site?.attachmentMaxBytes).toBeUndefined();
    env.actions.stage(D1, [file]);
    await settle();
    expect(env.up.calls).toHaveLength(1);
    env.up.finish(0);
    site.resolve({ attachmentMaxBytes: 200 * 1024 ** 2 });
    await settle();
    expect(env.model().site.attachmentMaxBytes).toBe(200 * 1024 ** 2);
    expect(env.staged(D1).items[0].text).toBe("超过 64 MB");
    expect(env.staged(D1).items[1].status).toBe("done");
  });

  it("where sending is held nothing is staged", async () => {
    const env = await loaded({
      transport: fakeTransport({ sync: () => syncOf([direct(D1, ANN, { lastSeq: 3, canSend: { ok: false, reason: "blocked" } })], range(D1, 1, 3)) }),
    });
    expect(env.actions.stage(D1, [fakeFile("a")])).toMatchObject({ ok: false, error: { code: "cannot_send" } });
    expect(env.staged(D1)).toBeNull();
    expect(env.up.calls).toHaveLength(0);
  });

  it("a folder the browser cannot tell apart fails at reading, as its own chip; the others go on", async () => {
    const env = await loaded();
    const folder = fakeFile("相册", 0, "");
    folder.slice = () => ({ arrayBuffer: () => Promise.reject(new Error("not a file")) });
    env.actions.stage(D1, [folder, fakeFile("b.pdf", 3, "application/pdf")]);
    await settle();
    expect(env.staged(D1).items[0]).toMatchObject({ status: "failed", error: { code: "unreadable" }, text: "读不出这个文件（是文件夹吗？）" });
    expect(env.up.calls.map((c) => c.file.name)).toEqual(["b.pdf"]);
  });

  it("an image chip gets a thumbnail (an object URL), released when the chip is removed", async () => {
    await withObjectUrls(async ({ made, revoked }) => {
      const env = await loaded();
      env.actions.stage(D1, [fakeFile("p.png", 5, "image/png"), fakeFile("d.pdf", 5, "application/pdf")]);
      const [png, pdf] = env.staged(D1).items;
      expect(png.thumb).toBe("blob:p.png");
      expect(pdf.thumb).toBeNull();
      env.actions.unstage(D1, png.key);
      expect(revoked).toEqual(["blob:p.png"]);
      expect(made).toEqual(["p.png"]);
    });
  });
});

describe("a chip's upload", () => {
  it("a full quota prevents retry even if the action is invoked directly", async () => {
    const env = await loaded();
    env.actions.stage(D1, [fakeFile("a")]);
    env.up.fail(0, apiError(413, "too_large", "quota"));
    await settle();
    expect(env.actions.retryStaged(D1, env.staged(D1).items[0].key).ok).toBe(false);
    expect(env.up.calls).toHaveLength(1);
  });

  it("fails in error colour with its reason; 重试 uploads again (a second row); the others go on", async () => {
    const env = await loaded();
    env.actions.stage(D1, [fakeFile("a"), fakeFile("b")]);
    env.up.fail(0, lost());
    env.up.finish(1);
    await settle();
    const [a, b] = env.staged(D1).items;
    expect(a).toMatchObject({ status: "failed", error: { code: "network_error" }, text: "等网络恢复后自动上传" });
    expect(b).toMatchObject({ status: "done" });
    expect(env.actions.retryStaged(D1, a.key)).toMatchObject({ ok: true });
    await settle();
    expect(env.up.calls.map((c) => c.file.name)).toEqual(["a", "b", "a"]);
    env.up.finish(2);
    await settle();
    expect(env.staged(D1).items[0]).toMatchObject({ status: "done", id: ATT(3).id, error: null });
  });

  it("kept back by the network alone, files go up again by themselves once the service answers; what else failed waits for 重试", async () => {
    let there = false;
    const getSite = vi.fn(async () => (there ? { attachmentsPerMessage: 10 } : Promise.reject(lost())));
    const env = await loaded({ getSite, sendAlbum: vi.fn(async (_id, body) => ({ message: album(D1, 4, ME_ID, ["a", "b"], { clientTxn: body.clientTxn }) })) });
    const sent = () => env.up.calls.map((c) => c.file.name);
    const states = () => env.staged(D1).items.map((i) => i.status);
    env.actions.stage(D1, ["a", "b", "c"].map((name) => fakeFile(name)));
    env.up.fail(0, lost());
    env.up.fail(1, lost());
    await settle();
    expect(env.staged(D1).block).toBe("附件还在上传（0/3）");
    env.up.fail(2, apiError(429, "rate_limited"));
    await settle();
    expect(env.staged(D1).block).toBe("有 3 个附件上传失败：重试或移除后再发送");
    env.actions.unstage(D1, env.staged(D1).items[2].key);
    expect(env.staged(D1).block).toBe("网络恢复后会自动上传 2 个附件，传完就能发送");

    // Asked for a small thing first: while there is no answer nothing moves in the page.
    env.timers.advance(5_000);
    await settle();
    expect([getSite.mock.calls.length, sent(), states()]).toEqual([1, ["a", "b", "c"], ["failed", "failed"]]);
    // (Cut when it hangs: a text of this chat would wait behind it.)
    expect(getSite).toHaveBeenLastCalledWith({ within: ASK_LIMIT_MS });
    there = true;
    env.actions.stage(D1, [fakeFile("d")]);
    env.up.fail(3, apiError(429, "rate_limited"));
    env.timers.advance(10_000);
    await settle();
    expect([sent(), states()]).toEqual([["a", "b", "c", "d", "a", "b"], ["uploading", "uploading", "failed"]]);

    // One the line breaks again and again goes a few times in all, not over and over.
    env.up.finish(4);
    env.up.fail(5, lost());
    await settle();
    env.actions.unstage(D1, env.staged(D1).items[2].key);
    expect(env.staged(D1).block).toBe("网络恢复后会自动上传 1 个附件，传完就能发送");
    for (let i = 6; i < 4 + UPLOADS_AGAIN + 1; i += 1) {
      env.timers.advance(60_000);
      await settle();
      expect(sent().slice(6)).toEqual(Array(i - 5).fill("b"));
      env.up.fail(i, lost());
      await settle();
    }
    const gone = sent().length;
    expect(sent().filter((name) => name === "b")).toHaveLength(1 + UPLOADS_AGAIN);
    // Then it says so and is 重试's: nor does the connection that comes back send it, however often.
    for (let i = 0; i < 5; i += 1) {
      env.transport.socket.drop(1006);
      env.timers.advance(60_000);
      await settle();
    }
    env.timers.advance(600_000);
    await settle();
    expect(sent()).toHaveLength(gone);
    expect(env.staged(D1).items[1].text).toBe("网络不通，连上后点重试");
    expect(env.staged(D1).block).toBe("有 1 个附件上传失败：重试或移除后再发送");
    // Pressed, it goes, and what the line breaks then goes by itself again.
    env.actions.retryStaged(D1, env.staged(D1).items[1].key);
    env.up.fail(gone, lost());
    await settle();
    expect(env.staged(D1).items[1].text).toBe("等网络恢复后自动上传");
    env.timers.advance(60_000);
    await settle();
    env.up.finish(gone + 1);
    await settle();
    expect(env.staged(D1).ready).toBe(true);
  });

  it("the hourly 429 fails the chip at once 「上传太频繁，稍后重试」", async () => {
    const env = await loaded();
    env.actions.stage(D1, [fakeFile("a")]);
    env.up.fail(0, apiError(429, "rate_limited"));
    await settle();
    expect(env.staged(D1).items[0]).toMatchObject({ status: "failed", text: "上传太频繁，稍后重试" });
    expect(env.up.calls).toHaveLength(1);
  });

  it("a 429 busy is tried again by itself after 2 s, up to 5 times; then the chip fails", async () => {
    const env = await loaded();
    vi.useFakeTimers();
    expect([BUSY_RETRY_MS, BUSY_RETRIES]).toEqual([2000, 5]);
    env.actions.stage(D1, [fakeFile("a")]);
    for (let i = 0; i < 5; i += 1) {
      env.up.fail(i, apiError(429, "rate_limited", "busy"));
      await vi.advanceTimersByTimeAsync(1999);
      expect(env.up.calls).toHaveLength(i + 1);
      expect(env.staged(D1).items[0].status).toBe("queued");
      await vi.advanceTimersByTimeAsync(1);
      expect(env.up.calls).toHaveLength(i + 2);
    }
    env.up.fail(5, apiError(429, "rate_limited", "busy"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(env.up.calls).toHaveLength(6);
    expect(env.staged(D1).items[0]).toMatchObject({ status: "failed", text: "同时上传的文件太多，稍后重试" });
  });

  it("× removes the chip: an upload in flight is aborted, the next waiting one starts, a late answer is ignored", async () => {
    const env = await loaded();
    env.actions.stage(D1, ["a", "b", "c", "d"].map((n) => fakeFile(n)));
    const [a] = env.staged(D1).items;
    expect(env.actions.unstage(D1, a.key)).toEqual({ ok: true });
    expect(env.up.calls[0].signal.aborted).toBe(true);
    await settle();
    expect(env.up.calls.map((c) => c.file.name)).toEqual(["a", "b", "c", "d"]);
    expect(env.staged(D1).items.map((i) => i.name)).toEqual(["b", "c", "d"]);
    // A finished chip removed: its late success changes nothing.
    const [b] = env.staged(D1).items;
    env.actions.unstage(D1, b.key);
    env.up.finish(1);
    await settle();
    expect(env.staged(D1).items.map((i) => i.name)).toEqual(["c", "d"]);
  });

  it("chips and the quote stay with their conversation and keep uploading while another is used", async () => {
    const env = await loaded();
    env.actions.stage(D1, [fakeFile("d1")]);
    env.actions.setQuote(D1, 2);
    env.actions.stage(G1, [fakeFile("g1")]);
    env.actions.setQuote(G1, 40);
    env.up.progress(0, 0.5);
    env.up.finish(1);
    await settle();
    expect(env.staged(D1)).toMatchObject({ quoteSeq: 2, items: [{ name: "d1", status: "uploading", progress: 0.5 }] });
    expect(env.staged(D1).quote).toMatchObject({ seq: 2, id: "m2" });
    expect(env.staged(G1)).toMatchObject({ quoteSeq: 40, items: [{ name: "g1", status: "done" }] });
    env.actions.setQuote(D1, null);
    expect(env.staged(D1)).toMatchObject({ quoteSeq: null, quote: null });
  });

  it("leaving (removed from) the conversation drops its chips; their uploads end and nothing comes back", async () => {
    const env = await loaded();
    env.actions.stage(G1, [fakeFile("g")]);
    env.actions.stage(D1, [fakeFile("d")]);
    env.transport.socket.emit({ type: "gone", id: G1 });
    await settle();
    expect(env.staged(G1)).toBeNull();
    env.up.progress(0, 0.3);
    expect(env.up.calls[0].signal.aborted).toBe(true);
    env.up.finish(1);
    await settle();
    expect(env.staged(D1).items[0].status).toBe("done");
  });

  it("sign-out: every chip dropped, uploads aborted, thumbnails released; the text drafts are kept", async () => {
    await withObjectUrls(async ({ revoked }) => {
      const env = await loaded();
      env.actions.setDraft(D1, "还没写完");
      env.actions.stage(D1, [fakeFile("p.png", 5, "image/png"), fakeFile("b")]);
      env.actions.setQuote(D1, 3);
      env.layer.stop();
      expect(env.up.calls.every((c) => c.signal.aborted)).toBe(true);
      expect(revoked).toEqual(["blob:p.png"]);
      expect(env.model().staged).toEqual({});
      expect(env.model().drafts[D1]).toBe("还没写完");
      env.layer.start();
      await settle();
      expect(env.staged(D1)).toBeNull();
      // The three slots are free again.
      env.actions.stage(D1, ["x", "y", "z"].map((n) => fakeFile(n)));
      expect(env.up.calls.slice(2).map((c) => c.file.name)).toEqual(["x", "y", "z"]);
    });
  });
});

describe("发送: whether it may go (the staged view)", () => {
  it("disabled while a chip uploads, while one failed, and with 2+ chips where the site allows 1; enabled when all are done", async () => {
    const env = await loaded({ perMessage: 1 });
    env.actions.stage(D1, ["a", "b", "c"].map((n) => fakeFile(n)));
    env.up.finish(0);
    await settle();
    expect(env.staged(D1)).toMatchObject({ ready: false, block: "附件还在上传（1/3）" });
    env.up.fail(1, apiError(429, "rate_limited"));
    env.up.finish(2);
    await settle();
    expect(env.staged(D1)).toMatchObject({ ready: false, block: "有 1 个附件上传失败：重试或移除后再发送" });
    env.actions.unstage(D1, env.staged(D1).items[1].key);
    expect(env.staged(D1)).toMatchObject({ ready: false, block: "现在一条消息只能带 1 个附件" });
    expect(env.view().attachmentsPerMessage).toBe(1);
    env.actions.unstage(D1, env.staged(D1).items[1].key);
    expect(env.staged(D1)).toMatchObject({ ready: true, block: null });
  });
});

describe("发送 by how many chips", () => {
  it("0 chips: the text alone, with the staged quote, through today's route; the quote is let go", async () => {
    const sendMessage = vi.fn(async (id, body) => ({ message: wire(D1, 4, ME_ID, body.text, { replyTo: { seq: 2, visible: true, senderId: ANN, text: "m2", kind: "text" } }) }));
    const env = await loaded({ sendMessage });
    env.actions.setQuote(D1, 2);
    await expect(env.actions.sendStaged(D1, " 好的 ")).resolves.toMatchObject({ ok: true });
    expect(sendMessage.mock.calls[0][1]).toEqual({ clientTxn: "tx-1", text: "好的", replyToSeq: 2 });
    expect(env.api.sendAlbum).not.toHaveBeenCalled();
    expect(env.staged(D1)).toBeNull();
  });

  it("0 chips and nothing visible is refused without a request", async () => {
    const env = await loaded();
    await expect(env.actions.sendStaged(D1, "   ")).resolves.toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(env.api.sendMessage).not.toHaveBeenCalled();
  });

  it.each([1, 10])("1 chip (site %s): today's body exactly, the chip cleared at once", async (perMessage) => {
    const sendMessage = vi.fn(async () => ({ message: wire(D1, 4, ME_ID, "", { kind: "file", attachment: ATT(1, { name: "a.pdf", size: 100 }) }) }));
    const env = await loaded({ perMessage, sendMessage });
    env.actions.setQuote(D1, 3);
    const [a] = await stagedDone(env, D1, ["a.pdf"]);
    const sent = env.actions.sendStaged(D1, " 看看 ");
    expect(env.staged(D1)).toBeNull();
    await expect(sent).resolves.toMatchObject({ ok: true, clientTxn: "tx-1" });
    expect(sendMessage.mock.calls[0][1]).toEqual({ clientTxn: "tx-1", attachmentId: a.id, text: "看看", replyToSeq: 3 });
    expect(env.api.sendAlbum).not.toHaveBeenCalled();
    expect(env.last(D1)).toMatchObject({ id: "m4", kind: "file", status: "sent" });
  });

  it("2-10 chips: the album route with the frozen payload — caption, ids in the picker's order, quote, picked mentions", async () => {
    const sendAlbum = vi.fn(() => new Promise(() => {}));
    const env = await loaded({ sendAlbum });
    env.actions.setQuote(D1, 2);
    const files = await stagedDone(env, D1, ["c.png", "a.pdf", "b.csv"]);
    const sent = env.actions.sendStaged(D1, "@小安 这些是什么", { mentions: [{ id: ANN, start: 0, length: 3 }] });
    expect(env.staged(D1)).toBeNull();
    expect(sendAlbum).toHaveBeenCalledTimes(1);
    expect(sendAlbum.mock.calls[0]).toEqual([
      D1,
      { clientTxn: "tx-1", text: "@小安 这些是什么", attachmentIds: files.map((f) => f.id), replyToSeq: 2, mentions: [{ id: ANN, start: 0, length: 3 }] },
    ]);
    expect(env.api.sendMessage).not.toHaveBeenCalled();
    // Shown at once as my album, sending: every file a card (no bytes are served before a message carries them).
    expect(env.last(D1)).toMatchObject({
      id: "tx:tx-1",
      kind: "album",
      status: "sending",
      caption: "@小安 这些是什么",
      text: "@小安 这些是什么",
      attachment: null,
      attachments: [
        { id: files[0].id, name: "c.png", index: 1, url: null, inline: false },
        { id: files[1].id, name: "a.pdf", index: 2, url: null, inline: false },
        { id: files[2].id, name: "b.csv", index: 3, url: null, inline: false },
      ],
      quote: { seq: 2 },
    });
    // A paste meanwhile starts the next draft.
    env.actions.stage(D1, [fakeFile("next")]);
    expect(env.staged(D1).items.map((i) => i.name)).toEqual(["next"]);
    void sent;
  });

  it("an album with no caption reads 「N 个附件」 while it is sent, and becomes the stored message on its answer", async () => {
    let answer;
    const sendAlbum = vi.fn(() => new Promise((resolve) => (answer = resolve)));
    const env = await loaded({ sendAlbum });
    const files = await stagedDone(env, D1, ["a", "b"]);
    const sent = env.actions.sendStaged(D1, "");
    expect(sendAlbum.mock.calls[0][1]).toEqual({ clientTxn: "tx-1", attachmentIds: files.map((f) => f.id) });
    expect(env.last(D1)).toMatchObject({ kind: "album", caption: "", text: "2 个附件" });
    answer({ message: album(D1, 4, ME_ID, files, "") });
    await expect(sent).resolves.toMatchObject({ ok: true, clientTxn: "tx-1" });
    expect(env.messages(D1).map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(env.last(D1)).toMatchObject({ kind: "album", status: "sent" });
  });

  it("the album's push arriving before its answer is not shown twice", async () => {
    const env = await loaded();
    const files = await stagedDone(env, D1, ["a", "b"]);
    void env.actions.sendStaged(D1, "两个");
    env.transport.socket.emit({ type: "message", message: album(D1, 4, ME_ID, files, "两个") });
    expect(env.messages(D1).map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
  });

  it("2+ chips where the site allows 1: refused, nothing sent, the chips stay", async () => {
    const env = await loaded({ perMessage: 1 });
    await stagedDone(env, D1, ["a", "b"]);
    await expect(env.actions.sendStaged(D1, "x")).resolves.toMatchObject({ ok: false, error: { code: "albums_unavailable" } });
    expect(env.api.sendAlbum).not.toHaveBeenCalled();
    expect(env.staged(D1).items).toHaveLength(2);
  });

  it("refused while a chip uploads or has failed: nothing sent, nothing cleared", async () => {
    const env = await loaded();
    env.actions.stage(D1, [fakeFile("a"), fakeFile("b")]);
    env.up.finish(0);
    await settle();
    await expect(env.actions.sendStaged(D1, "x")).resolves.toMatchObject({ ok: false, error: { code: "uploading" } });
    env.up.fail(1, lost());
    await settle();
    await expect(env.actions.sendStaged(D1, "x")).resolves.toMatchObject({ ok: false, error: { code: "upload_failed" } });
    expect(env.api.sendAlbum).not.toHaveBeenCalled();
    expect(env.staged(D1).items).toHaveLength(2);
  });
});

describe("an album whose answer is lost, or refused", () => {
  it("a lost answer asks the lookup: found → the stored message", async () => {
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(lost())) });
    const files = await stagedDone(env, D1, ["a", "b"]);
    env.api.sentByTxn.mockImplementation(async () => ({ message: album(D1, 4, ME_ID, files, "看") }));
    await expect(env.actions.sendStaged(D1, "看")).resolves.toMatchObject({ ok: true, clientTxn: "tx-1" });
    expect(env.api.sentByTxn).toHaveBeenCalledWith(D1, "tx-1");
    expect(env.messages(D1).map((m) => [m.id, m.status])).toEqual([
      ["m1", "sent"],
      ["m2", "sent"],
      ["m3", "sent"],
      ["m4", "sent"],
    ]);
  });

  it.each([
    ["a network failure", () => lost(), ["revise", "discard"], true],
    ["a 5xx", () => apiError(502, "unknown"), ["retry", "discard"], undefined],
  ])("%s, not found by the lookup: failed — one the network kept back waits, any other offers 重试 —, and sent again it is the same key and the same payload", async (_name, error, offers, waits) => {
    const sendAlbum = vi.fn().mockRejectedValueOnce(error()).mockImplementationOnce(() => new Promise(() => {}));
    const env = await loaded({ sendAlbum });
    await stagedDone(env, D1, ["a", "b"]);
    await expect(env.actions.sendStaged(D1, "看")).resolves.toMatchObject({ ok: false });
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(1);
    expect(env.last(D1)).toMatchObject({ kind: "album", status: "failed", offers });
    expect(env.last(D1).waits).toBe(waits);
    void env.actions.retrySend("tx-1");
    expect(sendAlbum.mock.calls[1]).toEqual(sendAlbum.mock.calls[0]);
    expect(env.last(D1).status).toBe("sending");
  });

  it("a lookup that itself fails never gives anything back: failed with 编辑, which asks the lookup again", async () => {
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(apiError(409, "albums_unavailable"))) });
    env.api.sentByTxn.mockImplementation(async () => Promise.reject(lost()));
    await stagedDone(env, D1, ["a", "b"]);
    await env.actions.sendStaged(D1, "看");
    expect(env.staged(D1)).toBeNull();
    expect(env.last(D1)).toMatchObject({ kind: "album", status: "failed", offers: ["revise", "discard"], reviseReady: true });
    await expect(env.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: false, error: { code: "network_error" } });
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(2);
    expect(env.staged(D1)).toBeNull();
  });

  it.each([
    ["409 albums_unavailable", () => apiError(409, "albums_unavailable")],
    ["404 (a server without the route)", () => notFound()],
  ])("%s: after the lookup finds nothing the whole draft returns to the empty composer, and the site is read again", async (_name, error) => {
    const getSite = vi.fn(async () => ({ attachmentsPerMessage: 1 }));
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(error())), getSite });
    env.actions.setQuote(D1, 2);
    const files = await stagedDone(env, D1, ["a", "b"]);
    const res = await env.actions.sendStaged(D1, "@小安 看", { mentions: [{ id: ANN, start: 0, length: 3 }] });
    expect(res).toMatchObject({ ok: false, refilled: true, error: { code: error().code } });
    expect(env.api.sentByTxn).toHaveBeenCalledWith(D1, "tx-1");
    expect(env.messages(D1).map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(env.staged(D1)).toMatchObject({
      quoteSeq: 2,
      items: files.map((f) => ({ id: f.id, name: f.name, status: "done" })),
      notice: { text: "暂时不能一次发多个附件，内容都还在" },
    });
    expect(env.view().refills[D1]).toMatchObject({ text: "@小安 看", mentions: [{ id: ANN, start: 0, length: 3 }] });
    expect(getSite).toHaveBeenCalled();
    expect(env.view().attachmentsPerMessage).toBe(1);
  });

  it("albums_unavailable while the composer already holds something: the album stays failed with 编辑, which works once it is empty", async () => {
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(apiError(409, "albums_unavailable"))) });
    const files = await stagedDone(env, D1, ["a", "b"]);
    const sent = env.actions.sendStaged(D1, "看");
    env.actions.setDraft(D1, "下一句");
    await sent;
    expect(env.last(D1)).toMatchObject({ kind: "album", status: "failed", offers: ["revise", "discard"], reviseReady: false });
    await expect(env.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: false, error: { code: "composer_busy" } });
    env.actions.setDraft(D1, "");
    expect(env.last(D1).reviseReady).toBe(true);
    await expect(env.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: true });
    expect(env.staged(D1).items.map((i) => i.id)).toEqual(files.map((f) => f.id));
    expect(env.view().refills[D1]).toMatchObject({ text: "看" });
  });

  it("编辑 asks the lookup first: an earlier attempt that was stored becomes the message, nothing returns", async () => {
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(apiError(400, "bad_mentions"))) });
    const files = await stagedDone(env, D1, ["a", "b"]);
    const sent = env.actions.sendStaged(D1, "看");
    env.actions.setDraft(D1, "下一句"); // the composer holds something at the refusal: nothing returns
    await sent;
    expect(env.last(D1)).toMatchObject({ id: "tx:tx-1", status: "failed" });
    env.actions.setDraft(D1, "");
    env.api.sentByTxn.mockImplementation(async () => ({ message: album(D1, 4, ME_ID, files, "看") }));
    await expect(env.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: true, sent: true });
    expect(env.messages(D1).map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(env.staged(D1)?.items ?? []).toEqual([]);
  });

  it("bad_mentions: after the lookup finds nothing the snapshot returns to the empty composer", async () => {
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(apiError(400, "bad_mentions"))) });
    await stagedDone(env, D1, ["a", "b"]);
    await expect(env.actions.sendStaged(D1, "看")).resolves.toMatchObject({ ok: false, refilled: true });
    expect(env.api.sentByTxn).toHaveBeenCalledTimes(1);
    expect(env.staged(D1).items).toHaveLength(2);
  });

  it("attachment_unavailable, all expired: the kept files are uploaded once more and the album sent under the same key, only those ids replaced", async () => {
    const sendAlbum = vi.fn();
    const env = await loaded({ sendAlbum });
    const files = await stagedDone(env, D1, ["a", "b", "c"]);
    sendAlbum.mockRejectedValueOnce(
      apiError(400, "attachment_unavailable", null, {
        ids: [
          { id: files[0].id, state: "expired" },
          { id: files[2].id, state: "expired" },
        ],
      }),
    );
    const sent = env.actions.sendStaged(D1, "三个");
    await settle();
    expect(env.up.calls.slice(3).map((c) => c.file.name)).toEqual(["a", "c"]);
    expect(env.last(D1)).toMatchObject({ kind: "album", status: "sending" });
    sendAlbum.mockImplementationOnce(async (id, body) => ({ message: album(D1, 4, ME_ID, body.attachmentIds.map((x, i) => ({ ...files[i], id: x })), "三个") }));
    env.up.finish(3, ATT(41, { name: "a" }));
    env.up.finish(4, ATT(43, { name: "c" }));
    await expect(sent).resolves.toMatchObject({ ok: true, clientTxn: "tx-1" });
    expect(sendAlbum.mock.calls[1][1]).toEqual({ clientTxn: "tx-1", text: "三个", attachmentIds: [ATT(41).id, files[1].id, ATT(43).id] });
    expect(env.last(D1)).toMatchObject({ id: "m4", kind: "album" });
  });

  it("all expired a second time: failed, not uploaded again by itself", async () => {
    const env = await loaded({ sendAlbum: vi.fn() });
    const files = await stagedDone(env, D1, ["a", "b"]);
    const expired = (ids) => apiError(400, "attachment_unavailable", null, { ids: ids.map((id) => ({ id, state: "expired" })) });
    env.api.sendAlbum.mockRejectedValueOnce(expired([files[0].id])).mockRejectedValueOnce(expired([ATT(9).id]));
    const sent = env.actions.sendStaged(D1, "");
    await settle();
    env.up.finish(2, ATT(9));
    await expect(sent).resolves.toMatchObject({ ok: false, error: { code: "attachment_unavailable" } });
    expect(env.up.calls).toHaveLength(3);
    expect(env.last(D1)).toMatchObject({ status: "failed", error: { code: "attachment_unavailable", ids: [{ id: ATT(9).id, state: "expired" }] } });
  });

  it("the line breaks the re-upload every time: it goes a few times by itself, each once the service has answered, then the album waits for 重试", async () => {
    const env = await loaded({ sendAlbum: vi.fn() });
    const files = await stagedDone(env, D1, ["a", "b"]);
    env.api.sendAlbum.mockImplementation(async () => Promise.reject(apiError(400, "attachment_unavailable", null, { ids: [{ id: files[0].id, state: "expired" }] })));
    void env.actions.sendStaged(D1, "");
    await settle();
    for (let i = 0; i <= UPLOADS_AGAIN; i += 1) {
      expect(env.up.calls).toHaveLength(3 + i);
      env.up.fail(2 + i, lost());
      await settle();
      expect(env.last(D1).waits ?? false).toBe(i < UPLOADS_AGAIN);
      // (Nobody answers: no try is spent on that.)
      env.api.sentByTxn.mockRejectedValueOnce(lost());
      env.timers.advance(60_000);
      await settle();
      expect(env.up.calls).toHaveLength(3 + i);
      env.timers.advance(60_000);
      await settle();
    }
    env.transport.socket.drop(1006);
    env.timers.advance(600_000);
    await settle();
    expect(env.up.calls).toHaveLength(3 + UPLOADS_AGAIN);
    expect(env.last(D1)).toMatchObject({ status: "failed", failure: "网络不通，连上后点重试", offers: ["retry", "discard"] });
    void env.actions.retrySend("tx-1");
    await settle();
    env.up.fail(3 + UPLOADS_AGAIN, lost());
    await settle();
    expect(env.last(D1).waits).toBe(true);
  });

  it("a file of it that went up again takes back what the line broke before: another that breaks later has its tries anew", async () => {
    const env = await loaded({ sendAlbum: vi.fn() });
    const files = await stagedDone(env, D1, ["a", "b"]);
    const stale = new Set(files.map((f) => f.id));
    env.api.sendAlbum.mockImplementation(async (_id, body) => {
      throw apiError(400, "attachment_unavailable", null, { ids: body.attachmentIds.filter((x) => stale.has(x)).map((id) => ({ id, state: "expired" })) });
    });
    void env.actions.sendStaged(D1, "");
    await settle();
    for (let i = 0; i < UPLOADS_AGAIN; i += 1) {
      env.up.fail(2 + 2 * i, lost());
      env.up.fail(3 + 2 * i, lost());
      await settle();
      env.timers.advance(60_000);
      await settle();
    }
    // (The last try the two have together: one goes up, the other breaks.)
    const at = 2 + 2 * UPLOADS_AGAIN;
    expect(env.up.calls).toHaveLength(at + 2);
    env.up.finish(at, ATT(9, { name: "a" }));
    env.up.fail(at + 1, lost());
    await settle();
    expect(env.last(D1).waits).toBe(true);
    env.timers.advance(60_000);
    await settle();
    expect(env.up.calls.slice(at + 2).map((c) => c.file.name)).toEqual(["b"]);
  });

  it("attachment_unavailable with a sent file: failed and told; the refusal's ids are kept; 编辑 returns the rest; 删除 removes it", async () => {
    const env = await loaded({ sendAlbum: vi.fn() });
    const files = await stagedDone(env, D1, ["a", "b", "c"]);
    const ids = [
      { id: files[0].id, state: "sent" },
      { id: files[2].id, state: "expired" },
    ];
    env.api.sendAlbum.mockRejectedValueOnce(apiError(400, "attachment_unavailable", null, { ids }));
    await expect(env.actions.sendStaged(D1, "看", {})).resolves.toMatchObject({ ok: false, error: { code: "attachment_unavailable", ids } });
    expect(env.up.calls).toHaveLength(3);
    expect(env.model().pending["tx-1"].error).toEqual({ code: "attachment_unavailable", reason: null, status: 400, ids });
    expect(env.last(D1)).toMatchObject({ status: "failed", error: { ids }, offers: ["revise", "discard"], failure: "1 个附件已在另一条消息里发出，1 个附件已失效" });
    await expect(env.actions.retrySend("tx-1")).resolves.toMatchObject({ ok: false });
    await expect(env.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: true });
    // The sent one is gone; the expired one comes back as a failed chip that uploads its kept file again on 重试.
    expect(env.staged(D1).items.map((i) => [i.name, i.status])).toEqual([
      ["b", "done"],
      ["c", "failed"],
    ]);
    env.actions.retryStaged(D1, env.staged(D1).items[1].key);
    await settle();
    expect(env.up.calls.at(-1).file.name).toBe("c");
    expect(env.messages(D1).some((m) => m.id === "tx:tx-1")).toBe(false);
  });

  it("T7 an expired file's re-upload refused `busy` (another tab of mine fills the places) is tried again by itself, as a chip's is; the album goes", async () => {
    const env = await loaded({ sendAlbum: vi.fn() });
    const files = await stagedDone(env, D1, ["a", "b"]);
    env.api.sendAlbum.mockRejectedValueOnce(apiError(400, "attachment_unavailable", null, { ids: [{ id: files[0].id, state: "expired" }] }));
    env.api.sendAlbum.mockImplementationOnce(async (id, body) => ({ message: album(D1, 4, ME_ID, body.attachmentIds.map((x, i) => ({ ...files[i], id: x })), "") }));
    vi.useFakeTimers();
    const sent = env.actions.sendStaged(D1, "");
    await vi.advanceTimersByTimeAsync(0);
    expect(env.up.calls).toHaveLength(3);
    env.up.fail(2, apiError(429, "rate_limited", "busy"));
    await vi.advanceTimersByTimeAsync(BUSY_RETRY_MS - 1);
    expect(env.up.calls).toHaveLength(3);
    expect(env.last(D1)).toMatchObject({ kind: "album", status: "sending" });
    await vi.advanceTimersByTimeAsync(1);
    expect(env.up.calls).toHaveLength(4);
    expect(env.up.calls[3].file.name).toBe("a");
    env.up.finish(3, ATT(41, { name: "a" }));
    await expect(sent).resolves.toMatchObject({ ok: true, clientTxn: "tx-1" });
    expect(env.api.sendAlbum.mock.calls[1][1].attachmentIds).toEqual([ATT(41).id, files[1].id]);
  });

  it("T7 a sign-out while an expired file's re-upload still waits for a place (a fourth): the send ends, never left hanging", async () => {
    const env = await loaded({ sendAlbum: vi.fn() });
    const files = await stagedDone(env, D1, ["a", "b", "c", "d"]);
    env.api.sendAlbum.mockRejectedValueOnce(apiError(400, "attachment_unavailable", null, { ids: files.map((f) => ({ id: f.id, state: "expired" })) }));
    const sent = env.actions.sendStaged(D1, "");
    await settle();
    // Three places: the fourth waits.
    expect(env.up.calls).toHaveLength(7);
    env.layer.stop();
    const outcome = await Promise.race([sent, settle().then(() => "still waiting")]);
    expect(outcome).toMatchObject({ ok: false });
  });

  it("T7 编辑 after a refusal naming a file not mine (`not_yours`): that file is left out, the rest come back as they were, nothing goes up again", async () => {
    const env = await loaded({ sendAlbum: vi.fn() });
    const files = await stagedDone(env, D1, ["a", "b", "c"]);
    const ids = [{ id: files[1].id, state: "not_yours" }];
    env.api.sendAlbum.mockRejectedValueOnce(apiError(400, "attachment_unavailable", null, { ids }));
    await expect(env.actions.sendStaged(D1, "看")).resolves.toMatchObject({ ok: false, error: { code: "attachment_unavailable", ids } });
    await expect(env.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: true });
    expect(env.staged(D1).items.map((i) => [i.name, i.status, i.id])).toEqual([
      ["a", "done", files[0].id],
      ["c", "done", files[2].id],
    ]);
    await settle();
    expect(env.up.calls).toHaveLength(3);
  });

  it("删除 removes a failed album", async () => {
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(apiError(500, "unknown"))) });
    await stagedDone(env, D1, ["a", "b"]);
    await env.actions.sendStaged(D1, "x");
    expect(env.actions.discardFailed("tx-1")).toEqual({ ok: true });
    expect(env.messages(D1).map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
  });
});

// ───────── fix round 1 (the task review's BLOCK findings)

describe("fix round 1", () => {
  it("F1 sign-out releases a failed album's files and previews too; the entry keeps no dead preview", async () => {
    await withObjectUrls(async ({ revoked }) => {
      const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(apiError(500, "unknown"))) });
      env.actions.stage(D1, [fakeFile("p.png", 5, "image/png"), fakeFile("b")]);
      await settle();
      env.up.finish(0);
      env.up.finish(1);
      await settle();
      await env.actions.sendStaged(D1, "x");
      expect(env.last(D1)).toMatchObject({ kind: "album", status: "failed" });
      env.layer.stop();
      expect(revoked).toEqual(["blob:p.png"]);
      expect(env.model().pending["tx-1"].attachments.map((a) => a.thumb)).toEqual([null, null]);
    });
  });

  it("F3 an album found by the lookup older than the messages held is not put above them: 加载更早 still asks for what lies between", async () => {
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(lost())) });
    const files = await stagedDone(env, G1, ["a", "b"]);
    env.api.sentByTxn.mockImplementation(async () => ({ message: album(G1, 5, ME_ID, files, "旧") }));
    await expect(env.actions.sendStaged(G1, "旧")).resolves.toMatchObject({ ok: true });
    expect(env.messages(G1)[0].id).toBe("m11");
    expect(env.messages(G1).some((m) => m.id === "tx:tx-1" || m.id === "m5")).toBe(false);
  });

  it("F4 the album's push came, then its answer and the lookup were both lost: it is the pushed message, not also a failed card", async () => {
    let reject;
    const env = await loaded({ sendAlbum: vi.fn(() => new Promise((_, r) => (reject = r))) });
    env.api.sentByTxn.mockImplementation(async () => Promise.reject(lost()));
    const files = await stagedDone(env, D1, ["a", "b"]);
    const sent = env.actions.sendStaged(D1, "两个");
    env.transport.socket.emit({ type: "message", message: album(D1, 4, ME_ID, files, "两个") });
    reject(lost());
    await expect(sent).resolves.toMatchObject({ ok: true, clientTxn: "tx-1" });
    expect(env.messages(D1).map((m) => [m.id, m.status])).toEqual([
      ["m1", "sent"],
      ["m2", "sent"],
      ["m3", "sent"],
      ["m4", "sent"],
    ]);
  });

  it("F5 one staged file refused for a stale mention: 编辑 asks the lookup, then gives back the chip, the caption, its mentions and the quote", async () => {
    const env = await loaded({ sendMessage: vi.fn(async () => Promise.reject(apiError(400, "bad_mentions"))) });
    env.actions.setQuote(D1, 2);
    const [a] = await stagedDone(env, D1, ["a.pdf"]);
    const mentions = [{ id: ANN, start: 0, length: 3 }];
    await env.actions.sendStaged(D1, "@小安 看", { mentions });
    expect(env.last(D1)).toMatchObject({ id: "tx:tx-1", status: "failed", offers: ["revise", "discard"], reviseReady: true });
    await expect(env.actions.retrySend("tx-1")).resolves.toMatchObject({ ok: false });
    await expect(env.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: true });
    expect(env.api.sentByTxn).toHaveBeenCalledWith(D1, "tx-1");
    expect(env.staged(D1)).toMatchObject({ quoteSeq: 2, items: [{ id: a.id, name: "a.pdf", status: "done" }] });
    expect(env.view().refills[D1]).toMatchObject({ text: "@小安 看", mentions });
    expect(env.messages(D1).some((m) => m.id === "tx:tx-1")).toBe(false);
  });

  it("F6 one staged file whose upload was swept (400): 重试 does not post the same id again; 编辑 gives the chip back failed, and its 重试 uploads the kept file", async () => {
    const sendMessage = vi.fn(async () => Promise.reject(apiError(400, "invalid_request")));
    const env = await loaded({ sendMessage });
    await stagedDone(env, D1, ["a.pdf"]);
    await env.actions.sendStaged(D1, "看");
    expect(env.last(D1)).toMatchObject({ status: "failed", offers: ["revise", "discard"] });
    await expect(env.actions.retrySend("tx-1")).resolves.toMatchObject({ ok: false });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    await expect(env.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: true });
    expect(env.staged(D1).items).toMatchObject([{ name: "a.pdf", status: "failed", id: null, error: { code: "expired" } }]);
    expect(env.view().refills[D1]).toMatchObject({ text: "看" });
    expect(env.actions.retryStaged(D1, env.staged(D1).items[0].key)).toEqual({ ok: true });
    await settle();
    expect(env.up.calls.map((c) => c.file.name)).toEqual(["a.pdf", "a.pdf"]);
  });

  it("F7 a chip takes the name and size the service stored, and the one-file card shows them", async () => {
    const env = await loaded();
    env.actions.stage(D1, [fakeFile("a<b>.pdf", 100)]);
    await settle();
    env.up.finish(0, ATT(1, { name: "a_b_.pdf", size: 99 }));
    await settle();
    expect(env.staged(D1).items[0]).toMatchObject({ name: "a_b_.pdf", size: 99 });
    void env.actions.sendStaged(D1, "");
    expect(env.last(D1).attachment).toMatchObject({ name: "a_b_.pdf", size: 99 });
  });

  it("editing after a full quota preserves the successful uploads and marks the missing file", async () => {
    const env = await loaded({ sendAlbum: vi.fn() });
    const files = await stagedDone(env, D1, ["a", "b", "c"]);
    const stale = new Set([files[0].id, files[2].id]);
    env.api.sendAlbum.mockImplementation(async (id, body) => {
      const ids = body.attachmentIds.filter((x) => stale.has(x)).map((x) => ({ id: x, state: "expired" }));
      if (ids.length > 0) throw apiError(400, "attachment_unavailable", null, { ids });
      return new Promise(() => {});
    });
    const sent = env.actions.sendStaged(D1, "");
    await settle();
    expect(env.up.calls.slice(3).map((c) => c.file.name)).toEqual(["a", "c"]);
    env.up.finish(3, ATT(41, { name: "a" }));
    env.up.fail(4, apiError(413, "too_large", "quota"));
    await expect(sent).resolves.toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(env.last(D1)).toMatchObject({ status: "failed", offers: ["revise", "discard"] });
    await expect(env.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: true });
    expect(env.staged(D1).items).toMatchObject([
      { status: "done", id: ATT(41).id },
      { status: "done", id: files[1].id },
      { status: "failed", error: { reason: "quota" } },
    ]);
  });

  it("F9 a chip that could not be read may be tried again: a file readable now uploads", async () => {
    const env = await loaded();
    const file = fakeFile("暂时读不出", 4, "");
    let readable = false;
    file.slice = () => ({ arrayBuffer: () => (readable ? Promise.resolve(new ArrayBuffer(1)) : Promise.reject(new Error("busy"))) });
    env.actions.stage(D1, [file]);
    await settle();
    expect(env.staged(D1).items[0]).toMatchObject({ status: "failed", error: { code: "unreadable" } });
    readable = true;
    expect(env.actions.retryStaged(D1, env.staged(D1).items[0].key)).toEqual({ ok: true });
    await settle();
    expect(env.up.calls.map((c) => c.file.name)).toEqual(["暂时读不出"]);
  });

  it("F10 the route refused, the lookup then found the album: the site is read again all the same", async () => {
    const getSite = vi.fn(async () => ({ attachmentsPerMessage: 1 }));
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(apiError(409, "albums_unavailable"))), getSite });
    const files = await stagedDone(env, D1, ["a", "b"]);
    env.api.sentByTxn.mockImplementation(async () => ({ message: album(D1, 4, ME_ID, files, "") }));
    await expect(env.actions.sendStaged(D1, "")).resolves.toMatchObject({ ok: true });
    await settle();
    expect(getSite).toHaveBeenCalled();
    expect(env.view().attachmentsPerMessage).toBe(1);
  });

  it("F11 a 404 from the album route says albums cannot be sent now, not that the conversation is gone", async () => {
    expect(albumRefusalText({ code: "not_found", status: 404 })).toBe("暂时不能一次发多个附件，内容都还在");
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(notFound())) });
    await stagedDone(env, D1, ["a", "b"]);
    const sent = env.actions.sendStaged(D1, "看");
    env.actions.setDraft(D1, "下一句");
    await sent;
    expect(env.last(D1)).toMatchObject({ status: "failed", failure: "暂时不能一次发多个附件，内容都还在" });
  });
});

// ───────── finishing T7 and T8 (the re-reviews' BLOCK findings left open)

describe("finishing", () => {
  it("A after a sign-out and back, 编辑 never gives back an expired file as if it could go up again: it is left out, and a line says so", async () => {
    const env = await loaded({ sendAlbum: vi.fn() });
    const files = await stagedDone(env, D1, ["a", "b", "c"]);
    const ids = [
      { id: files[0].id, state: "sent" },
      { id: files[2].id, state: "expired" },
    ];
    env.api.sendAlbum.mockRejectedValueOnce(apiError(400, "attachment_unavailable", null, { ids }));
    await env.actions.sendStaged(D1, "看");
    env.layer.stop();
    env.layer.start();
    await settle();
    await expect(env.actions.reviseFailed("tx-1")).resolves.toMatchObject({ ok: true });
    expect(env.staged(D1).items.map((i) => [i.name, i.status])).toEqual([["b", "done"]]);
    expect(env.staged(D1).notice).toMatchObject({ text: "1 个附件已失效，请重新选择文件" });
    expect(env.view().refills[D1]).toMatchObject({ text: "看" });
  });

  it("B signed in again: an album nobody knows the fate of is looked up by itself once the conversations have loaded; one stored becomes that message", async () => {
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(lost())), sentByTxn: vi.fn(async () => Promise.reject(lost())) });
    const files = await stagedDone(env, D1, ["a", "b"]);
    await env.actions.sendStaged(D1, "看");
    expect(env.last(D1)).toMatchObject({ id: "tx:tx-1", status: "failed" });
    env.layer.stop();
    env.api.sentByTxn.mockImplementation(async () => ({ message: album(D1, 4, ME_ID, files, "看") }));
    env.layer.start();
    await settle();
    expect(env.api.sentByTxn).toHaveBeenLastCalledWith(D1, "tx-1");
    expect(env.last(D1)).toMatchObject({ id: "m4", status: "sent" });
    expect(env.model().pending).toEqual({});
  });

  it("C the album's answer and the lookup were both lost, then its push came: the failed card is replaced by the message, never shown beside it", async () => {
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(lost())) });
    env.api.sentByTxn.mockImplementation(async () => Promise.reject(lost()));
    const files = await stagedDone(env, D1, ["a", "b"]);
    await expect(env.actions.sendStaged(D1, "两个")).resolves.toMatchObject({ ok: false });
    expect(env.last(D1)).toMatchObject({ id: "tx:tx-1", status: "failed" });
    env.transport.socket.emit({ type: "message", message: album(D1, 4, ME_ID, files, "两个") });
    await settle();
    expect(env.messages(D1).map((m) => [m.id, m.status])).toEqual([
      ["m1", "sent"],
      ["m2", "sent"],
      ["m3", "sent"],
      ["m4", "sent"],
    ]);
    expect(env.model().pending).toEqual({});
  });

  it("D a 404 whose body names no code (`unknown`) keeps its status: the album says albums cannot be sent now and offers 编辑, not 重试", async () => {
    const env = await loaded({ sendAlbum: vi.fn(async () => Promise.reject(apiError(404, "unknown"))) });
    await stagedDone(env, D1, ["a", "b"]);
    const sent = env.actions.sendStaged(D1, "看");
    env.actions.setDraft(D1, "下一句");
    await sent;
    expect(env.model().pending["tx-1"].error).toMatchObject({ code: "unknown", status: 404 });
    expect(env.last(D1)).toMatchObject({ status: "failed", failure: "暂时不能一次发多个附件，内容都还在", offers: ["revise", "discard"] });
  });

  /** A browser's sessionStorage, as far as the data layer uses it. */
  const memoryStorage = () => {
    const items = new Map();
    return { getItem: (k) => (items.has(k) ? items.get(k) : null), setItem: (k, v) => items.set(k, String(v)), removeItem: (k) => items.delete(k), items };
  };

  it("B reloaded: an album failed (or still being sent) before the reload is looked up by its ids alone; one stored becomes that message", async () => {
    const storage = memoryStorage();
    const first = await loaded({ storage, sendAlbum: vi.fn(() => new Promise(() => {})) });
    const files = await stagedDone(first, D1, ["a", "b"]);
    void first.actions.sendStaged(D1, "看");
    // (The page goes away while the album is being sent: its answer never comes to this page.)
    const sentByTxn = vi.fn(async () => ({ message: album(D1, 4, ME_ID, files, "看") }));
    const again = await loaded({ storage, sentByTxn });
    expect(sentByTxn).toHaveBeenCalledWith(D1, "tx-1");
    expect(again.last(D1)).toMatchObject({ id: "m4", status: "sent" });
    expect(again.model().pending).toEqual({});
    expect(JSON.parse(storage.getItem(`haiyo.unsentAlbums.${ME_ID}`) ?? "[]")).toEqual([]);
  });

  it("B reloaded: one the lookup does not find stays a failed album with 重试, which sends the same key and the same ids", async () => {
    const storage = memoryStorage();
    const first = await loaded({ storage, sendAlbum: vi.fn(async () => Promise.reject(apiError(502, "unknown"))), sentByTxn: vi.fn(async () => Promise.reject(lost())) });
    const files = await stagedDone(first, D1, ["a", "b"]);
    await first.actions.sendStaged(D1, "看");
    const sendAlbum = vi.fn(() => new Promise(() => {}));
    const again = await loaded({ storage, sendAlbum });
    expect(again.api.sentByTxn).toHaveBeenCalledWith(D1, "tx-1");
    expect(again.last(D1)).toMatchObject({ id: "tx:tx-1", kind: "album", status: "failed", offers: ["retry", "discard"], caption: "看" });
    void again.actions.retrySend("tx-1");
    expect(sendAlbum).toHaveBeenCalledWith(D1, { clientTxn: "tx-1", text: "看", attachmentIds: files.map((f) => f.id) });
  });
});
