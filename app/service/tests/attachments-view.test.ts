import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nameMade } from "../src/attachments/making/store.ts";
import * as gate from "../src/attachments/reading/gate.ts";
import * as launch from "../src/attachments/reading/launch.ts";
import { VIEW_CHARS, VIEW_WAIT_MS } from "../src/attachments/routes.ts";
import { docx, oleFile, xlsx } from "./fixtures/reading/make.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { wave } from "./helpers/audio.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { listen } from "./helpers/ws.ts";

/** Opening a file inside the app (design 2026-12-22, file viewer): the one route that gives a person the beginning of a file as text. */

const { blobs, probe } = useProbeBlobs("af-view-");
const lines: string[] = [];
const { app, db } = useApp({ blobs, agentWorker: false, logStream: { write: (line) => void lines.push(line) } });
const launcher = { script: "unused", limited: false };
const book = xlsx({ sheets: [{ name: "S", xml: '<sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData>' }] });
const doc = docx("<w:p><w:r><w:t>标题</w:t></w:r></w:p>");
const read = { ok: true, kind: "xlsx", end: false, text: "## 清单\n1\t苹果" } as const;

beforeEach(() => {
  vi.spyOn(gate, "readingLauncher").mockReturnValue(launcher);
  vi.spyOn(launch, "extract").mockResolvedValue(read);
});
afterEach(() => vi.restoreAllMocks());

let txn = 0;
async function upload(a: Actor, conv: string, filename: string, data: Buffer | string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: a.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id;
}
/** Sends a file; what its upload's preview did with the reader and the log is forgotten. */
async function send(a: Actor, conv: string, filename: string, data: Buffer | string) {
  const id = await upload(a, conv, filename, data);
  const sent = await api(app, a, "POST", `/api/conversations/${conv}/messages`, { attachmentId: id, clientTxn: `view${++txn}` });
  expect(sent.status).toBe(201);
  vi.mocked(launch.extract).mockClear();
  lines.length = 0;
  return { id, seq: sent.json.message.seq as number };
}
const view = (who: Actor, id: string, query = "") => api(app, who, "GET", `/api/attachment-text/${id}${query}`);
const metrics = () => lines.map((line) => JSON.parse(line)).filter((v) => v.metric === "file_view").map((v) => [v.outcome, v.kind]);

async function pair() {
  const a = await signUp(app, "alice");
  const b = await signUp(app, "bob");
  const { conversationId: conv } = await befriend(app, a, b);
  return { a, b, conv };
}
/** The next extraction ends only when it is stopped; `running` tells while it does. */
function endless() {
  const state = { running: false, reason: undefined as unknown };
  vi.mocked(launch.extract).mockImplementationOnce((_launcher, _job, _bytes, signal) => new Promise((_, reject) => {
    state.running = true;
    signal.addEventListener("abort", () => {
      state.running = false;
      state.reason = signal.reason;
      reject(signal.reason);
    }, { once: true });
  }));
  return state;
}
/** The reader is free again: nothing kept its place. */
async function expectFree() {
  await vi.waitFor(async () => {
    const slot = await launch.takePreviewSlot(new AbortController().signal, () => {});
    slot?.release();
    expect(slot?.waited).toBe(false);
  });
}

describe("who may open a file", () => {
  it("is who may download it: its readers; nobody else, not before it is sent and not after its message is gone", async () => {
    const { a, b, conv } = await pair();
    const eve = await signUp(app, "eve");
    const unsent = await upload(a, conv, "草稿.xlsx", book);
    const { id, seq } = await send(a, conv, "报价.xlsx", book);
    for (const who of [a, b]) expect(await view(who, id)).toMatchObject({ status: 200, json: { kind: "xlsx", end: false, text: read.text } });
    for (const [who, file] of [[eve, id], [a, unsent], [b, unsent]] as const) expect(await view(who, file)).toMatchObject({ status: 404, json: { error: "not_found" } });
    expect((await app.inject({ method: "GET", url: `/api/attachment-text/${id}` })).statusCode).toBe(401);
    expect(launch.extract).toHaveBeenCalledTimes(2);
    expect((await api(app, a, "POST", `/api/conversations/${conv}/messages/${seq}/recall`, {})).status).toBe(200);
    for (const who of [a, b]) expect(await view(who, id)).toMatchObject({ status: 404, json: { error: "not_found" } });
  });

  it("is asked again after the call waited: someone removed from the group meanwhile is not shown the file", async () => {
    const [a, b, c] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol")];
    const conv = await group(app, a, "小组", [b, c]);
    const { id } = await send(a, conv, "报价.xlsx", book);
    const held = await launch.takePreviewSlot(new AbortController().signal, () => {});
    probe.gets = [];
    const waiting = view(b, id);
    await vi.waitFor(() => expect(probe.gets).toHaveLength(1));
    expect((await api(app, a, "DELETE", `/api/conversations/${conv}/members/${b.id}`)).status).toBe(200);
    held!.release();
    expect(await waiting).toMatchObject({ status: 404, json: { error: "not_found" } });
    expect(launch.extract).not.toHaveBeenCalled();
    expect(metrics()).toEqual([["not_seen", "unknown"]]);
    await expectFree();
  });

  it("is asked again when an Agent's read stopped the view and it starts again, also when the reader is free by then", async () => {
    const [a, b, c] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol")];
    const conv = await group(app, a, "小组", [b, c]);
    const { id } = await send(a, conv, "报价.xlsx", book);
    const child = endless();
    const shown = view(b, id);
    await vi.waitFor(() => expect(child.running).toBe(true));
    // The second try is held at the file's first bytes, before it asks for the reader: the Agent is done by then, so it never waits.
    let go!: () => void;
    const held = new Promise<void>((resolve) => (go = resolve));
    probe.gets = [];
    probe.beforeGet = () => held;
    const agent = await launch.takeSlot(new AbortController().signal);
    agent!.release();
    await vi.waitFor(() => expect(probe.gets).toHaveLength(1));
    expect((await api(app, a, "DELETE", `/api/conversations/${conv}/members/${b.id}`)).status).toBe(200);
    vi.mocked(launch.extract).mockClear();
    go();
    expect(await shown).toMatchObject({ status: 404, json: { error: "not_found" } });
    expect(launch.extract).not.toHaveBeenCalled();
    expect(metrics()).toEqual([["not_seen", "unknown"]]);
    await expectFree();
  });
});

describe("what is read", () => {
  it("one page from the start, named by the format the child found; the log says neither the name nor a word of the file", async () => {
    const { a, conv } = await pair();
    const { id } = await send(a, conv, "报价.docx", book);
    expect((await view(a, id)).json).toStrictEqual({ kind: "xlsx", text: read.text, end: false });
    expect(launch.extract).toHaveBeenCalledTimes(1);
    expect(launch.extract).toHaveBeenCalledWith(launcher, { kind: "office", from: 0, chars: 16_000 }, book, expect.any(AbortSignal));
    expect(metrics()).toEqual([["shown", "xlsx"]]);
    expect(lines.join("")).not.toMatch(/报价|清单|苹果/);
  });

  // (A page that was open before the service knew of its Markdown asks as it always did, and gets what it can draw.)
  it("a Word file somebody sent is its lines, and its Markdown only where that is asked for: the same readers, the same refusals", async () => {
    const { a, b, conv } = await pair();
    const { id } = await send(a, conv, "方案.docx", doc);
    const said = { ok: true, kind: "markdown", end: true, text: "# 标题\n" } as const;
    vi.mocked(launch.extract).mockResolvedValueOnce({ ...said, kind: "docx", text: "标题\n" }).mockResolvedValueOnce(said);
    expect((await view(b, id)).json).toStrictEqual({ kind: "docx", text: "标题\n", end: true });
    expect((await view(b, id, "?view=markdown")).json).toStrictEqual({ kind: "markdown", text: "# 标题\n", end: true });
    expect(vi.mocked(launch.extract).mock.calls.map(([, job]) => job)).toEqual([{ kind: "office", from: 0, chars: 16_000 }, { kind: "office", from: 0, chars: 16_000, view: true }]);
    expect(metrics()).toEqual([["shown", "docx"], ["shown", "markdown"]]);
    const eve = await signUp(app, "eve");
    expect(await view(eve, id, "?view=markdown")).toMatchObject({ status: 404, json: { error: "not_found" } });
    expect((await view(b, id, "?view=lines")).status).toBe(400);
    expect(launch.extract).toHaveBeenCalledTimes(2);
  });

  it("a Word document an Agent made here is the Markdown it was written from, which keeps its headings, bullets and numbers, however it is asked for and also where reading is off: no child; a picture is its caption", async () => {
    const { a, b, conv } = await pair();
    const made = async (content: string, pictures: string[] = [], kind: "docx" | "pdf" = "docx") => {
      const id = await upload(a, conv, `计划.${kind}`, doc);
      await db.tx((t) => nameMade(t, id, { kind, content, pictures }, { title: "计划", lines: [] }));
      expect((await api(app, a, "POST", `/api/conversations/${conv}/messages`, { attachmentId: id, clientTxn: `made${++txn}` })).status).toBe(201);
      vi.mocked(launch.extract).mockClear();
      lines.length = 0;
      return id;
    };
    const plan = await made("# 计划\n\n- 水\n- 雨衣\n\n1. 上山");
    vi.mocked(gate.readingLauncher).mockReturnValue(null);
    for (const query of ["", "?view=markdown"]) expect((await view(b, plan, query)).json).toStrictEqual({ kind: "markdown", text: "# 计划\n\n- 水\n- 雨衣\n\n1. 上山", end: true });
    vi.mocked(gate.readingLauncher).mockReturnValue(launcher);
    expect(launch.extract).not.toHaveBeenCalled();
    expect(metrics()).toEqual([["shown", "markdown"], ["shown", "markdown"]]);
    const eve = await signUp(app, "eve");
    expect(await view(eve, plan)).toMatchObject({ status: 404, json: { error: "not_found" } });
    const drawn = (await view(b, await made("路线\n![步道](picture:1)\n到顶", [plan]))).json;
    expect(drawn).toStrictEqual({ kind: "markdown", text: "路线\n\n步道\n\n到顶", end: true, pictures: true });
    const long = (await view(b, await made("🍎".repeat(VIEW_CHARS + 1)))).json;
    expect([long.end, Array.from(long.text as string).length]).toEqual([false, VIEW_CHARS]);
    // A PDF is drawn as it looks, from the file.
    expect(await view(b, await made("# 计划", [], "pdf"))).toMatchObject({ status: 200, json: { kind: "xlsx" } });
  });

  it("a file that holds pictures says so, as the child does: the view shows none of them", async () => {
    const { a, conv } = await pair();
    const { id } = await send(a, conv, "说明书.docx", doc);
    vi.mocked(launch.extract).mockResolvedValue({ ok: true, kind: "docx", end: true, text: "标题\n", pictures: true });
    expect((await view(a, id)).json).toStrictEqual({ kind: "docx", text: "标题\n", end: true, pictures: true });
  });

  it("a long text stops at 16,000 characters and says that it goes on; a short one is whole; neither starts a child, also where reading is off", async () => {
    const { a, conv } = await pair();
    const long = await send(a, conv, "长.txt", "🍎一".repeat(VIEW_CHARS));
    const short = await send(a, conv, "短.txt", "第一行\n第二行\n");
    vi.mocked(gate.readingLauncher).mockReturnValue(null);
    const got = (await view(a, long.id)).json;
    expect([got.kind, got.end, Array.from(got.text as string).length]).toEqual(["text", false, 16_000]);
    expect((await view(a, short.id)).json).toStrictEqual({ kind: "text", text: "第一行\n第二行\n", end: true });
    expect(launch.extract).not.toHaveBeenCalled();
  });

  it("a PDF, a picture, a drawing, a sound and a video have no text here", async () => {
    const { a, conv } = await pair();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const mp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
    const files: Array<[string, Buffer | string]> = [["a.pdf", "%PDF-1.4\n%%EOF"], ["a.png", png], ["a.svg", "<svg></svg>"], ["a.wav", wave(1)], ["a.mp4", mp4]];
    for (const [name, data] of files) {
      const { id } = await send(a, conv, name, data);
      const got = await view(a, id);
      expect([name, got.status, got.json.error]).toEqual([name, 422, "not_document"]);
    }
    expect(launch.extract).not.toHaveBeenCalled();
  });

  it("each refusal is answered with the reader's code", async () => {
    const { a, conv } = await pair();
    const old = await send(a, conv, "旧.doc", oleFile(["WordDocument"]));
    const locked = await send(a, conv, "加密.xlsx", oleFile(["EncryptedPackage"]));
    const { id } = await send(a, conv, "方案.docx", doc);
    const refusals = [["too_big", 413], ["damaged", 422], ["not_document", 422], ["encoding", 422], ["timeout", 503], ["failed", 503]] as const;
    for (const [code, status] of refusals) {
      vi.mocked(launch.extract).mockResolvedValueOnce({ ok: false, code });
      expect(await view(a, id)).toMatchObject({ status, json: { error: code } });
    }
    expect(await view(a, old.id)).toMatchObject({ status: 422, json: { error: "old" } });
    expect(await view(a, locked.id)).toMatchObject({ status: 422, json: { error: "encrypted" } });
    vi.mocked(launch.extract).mockRejectedValueOnce(new Error("private words"));
    expect(await view(a, id)).toMatchObject({ status: 503, json: { error: "failed" } });
    vi.mocked(gate.readingLauncher).mockReturnValueOnce(null);
    expect(await view(a, id)).toMatchObject({ status: 503, json: { error: "off" } });
    const { rows } = await db.query<{ blob_key: string }>("select blob_key from attachments where id = $1", [id]);
    await blobs.delete(rows[0]!.blob_key);
    expect(await view(a, id)).toMatchObject({ status: 404, json: { error: "missing" } });
    expect(metrics().map(([outcome]) => outcome)).toEqual([...refusals.map(([code]) => code), "old", "encrypted", "failed", "off", "missing"]);
    expect(lines.join("")).not.toContain("private words");
  });
});

describe("the reader's turn", () => {
  it("a view waits behind a preview, and behind an Agent that reads", async () => {
    const { a, conv } = await pair();
    const { id } = await send(a, conv, "报价.xlsx", book);
    const preview = await launch.takePreviewSlot(new AbortController().signal, () => {});
    probe.gets = [];
    const waiting = view(a, id);
    await vi.waitFor(() => expect(probe.gets).toHaveLength(1));
    expect(launch.extract).not.toHaveBeenCalled();
    preview!.release();
    expect((await waiting).status).toBe(200);
    const agent = await launch.takeSlot(new AbortController().signal);
    probe.gets = [];
    vi.mocked(launch.extract).mockClear();
    const behind = view(a, id);
    await vi.waitFor(() => expect(probe.gets).toHaveLength(1));
    // (It takes none of the places Agents may wait in.)
    expect(launch.callsWaiting()).toBe(0);
    expect(launch.extract).not.toHaveBeenCalled();
    agent!.release();
    expect(await behind).toMatchObject({ status: 200, json: { text: read.text } });
    await expectFree();
  });

  it("an Agent's read that arrives stops a running view and takes its place; the view starts again after it", async () => {
    const { a, conv } = await pair();
    const { id } = await send(a, conv, "报价.xlsx", book);
    const child = endless();
    const shown = view(a, id);
    await vi.waitFor(() => expect(child.running).toBe(true));
    const agent = await launch.takeSlot(new AbortController().signal);
    expect(child).toEqual({ running: false, reason: "busy" });
    agent!.release();
    expect(await shown).toMatchObject({ status: 200, json: { text: read.text } });
    expect(metrics()).toEqual([["shown", "xlsx"]]);
    await expectFree();
  });

  it("an Agent that reads for longer than a view may take: the view ends at its own deadline, one line in the log", { timeout: 30_000 }, async () => {
    const { a, conv } = await pair();
    const { id } = await send(a, conv, "报价.xlsx", book);
    const child = endless();
    const started = Date.now();
    const shown = view(a, id);
    await vi.waitFor(() => expect(child.running).toBe(true));
    const agent = await launch.takeSlot(new AbortController().signal);
    try {
      expect(await shown).toMatchObject({ status: 503, json: { error: "timeout" } });
      expect(Date.now() - started).toBeLessThan(VIEW_WAIT_MS + 2_000);
      expect(metrics()).toEqual([["timeout", "unknown"]]);
    } finally {
      agent!.release();
    }
    await expectFree();
  });

  it("one deadline covers the wait for the reader and the child, and stops the child", { timeout: 30_000 }, async () => {
    const { a, conv } = await pair();
    const { id } = await send(a, conv, "报价.xlsx", book);
    expect(VIEW_WAIT_MS).toBe(10_000);
    const child = endless();
    const preview = await launch.takePreviewSlot(new AbortController().signal, () => {});
    const started = Date.now();
    const shown = view(a, id);
    setTimeout(() => preview!.release(), 3_000);
    expect(await shown).toMatchObject({ status: 503, json: { error: "timeout" } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(VIEW_WAIT_MS - 150);
    expect(Date.now() - started).toBeLessThan(VIEW_WAIT_MS + 2_000);
    expect(child).toEqual({ running: false, reason: "slow" });
    await expectFree();
  });

  it("a client that leaves stops the child", async () => {
    const { a, conv } = await pair();
    const { id } = await send(a, conv, "报价.xlsx", book);
    const child = endless();
    const { port } = await listen(app);
    const req = http.get({ host: "127.0.0.1", port, path: `/api/attachment-text/${id}`, headers: { cookie: a.cookie } });
    req.on("error", () => {});
    await vi.waitFor(() => expect(child.running).toBe(true));
    req.destroy();
    await vi.waitFor(() => expect(child).toEqual({ running: false, reason: "gone" }));
    await expectFree();
  });
});
