import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PREVIEW_CHARS } from "../src/attachments/reading/preview.ts";
import { PREVIEW_WAIT_MS } from "../src/attachments/routes.ts";
import * as gate from "../src/attachments/reading/gate.ts";
import * as launch from "../src/attachments/reading/launch.ts";
import * as store from "../src/attachments/making/store.ts";
import { docx, oleFile, xlsx } from "./fixtures/reading/make.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { wave } from "./helpers/audio.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { holding } from "./helpers/holding.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { APP_ORIGIN, closeAllSockets, issueTicket, TestSocket } from "./helpers/ws.ts";

const { blobs, probe, files } = useProbeBlobs("af-upload-preview-");
const lines: string[] = [];
const { app, db } = useApp({ blobs, agentWorker: false, env: { ATTACHMENTS_PER_MESSAGE: "10" }, logStream: { write: (line) => void lines.push(line) } });
const launcher = { script: "unused", limited: false };
const book = xlsx({ sheets: [{ name: "S", xml: '<sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData>' }] });
const doc = docx("<w:p><w:r><w:t>标题</w:t></w:r></w:p>");
const pdf = "%PDF-1.4\n%%EOF";
const table = { columns: ["名称", ""], rows: [["苹果", "0.15"]] };
const document = { title: "标题", lines: ["正文"] };

beforeEach(() => {
  lines.length = 0;
  vi.spyOn(gate, "readingLauncher").mockReturnValue(launcher);
  vi.spyOn(launch, "extract").mockImplementation(async (_launcher, _job, bytes) =>
    book.equals(bytes)
      ? { ok: true, kind: "xlsx", end: false, text: "## 清单\n1\t名称\n2\t苹果\t0.15\n3\t香" }
      : { ok: true, kind: "docx", end: true, text: "标题\n正文\n" },
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeAllSockets();
});

async function pair() {
  const a = await signUp(app, "alice");
  const b = await signUp(app, "bob");
  const { conversationId: conv } = await befriend(app, a, b);
  return { a, b, conv };
}

async function upload(a: Actor, conv: string, filename: string, data: Buffer | string) {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: a.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  });
  expect(res.statusCode, res.body).toBe(201);
  expect(res.json()).not.toHaveProperty("preview");
  const { rows } = await db.query<{ id: string; preview: unknown; made: unknown; blob_key: string }>(
    "select id, preview, made, blob_key from attachments where id = $1", [res.json().id],
  );
  expect(rows[0]!.made).toBeNull();
  return rows[0]!;
}

function metrics() {
  return lines.map((line) => JSON.parse(line)).filter((v) => v.metric === "file_preview").map((v) => [v.outcome, v.kind]);
}

describe("a preview before the upload answers", () => {
  it("a workbook and a document use the format the child reports and only the preview goes into the row", async () => {
    const { a, conv } = await pair();
    expect((await upload(a, conv, "报价.xlsx", book)).preview).toStrictEqual(table);
    expect((await upload(a, conv, "草案.docx", doc)).preview).toStrictEqual(document);
    // Even a zip under a Word name can be a workbook. Only the child has seen its parts.
    expect((await upload(a, conv, "另一个.docx", book)).preview).toStrictEqual(table);
    expect(PREVIEW_CHARS).toBe(8000);
    expect(launch.extract).toHaveBeenCalledTimes(3);
    for (const [i, bytes] of [book, doc, book].entries()) {
      expect(launch.extract).toHaveBeenNthCalledWith(i + 1, launcher, { kind: "office", from: 0, chars: PREVIEW_CHARS }, bytes, expect.any(AbortSignal));
    }
    expect(metrics()).toEqual([["made", "xlsx"], ["made", "docx"], ["made", "xlsx"]]);
    expect(lines.join("")).not.toMatch(/报价|草案|苹果|正文|标题/);
  });

  it("a UTF-8 page ends at the requested character without the cut mark and starts no child", async () => {
    const { a, conv } = await pair();
    // (The page stops inside the line of spaces: that line is dropped, and no cut mark stands in its place.)
    const data = "🍎\n" + " ".repeat(PREVIEW_CHARS) + "下一行";
    expect((await upload(a, conv, "笔记.txt", data)).preview).toStrictEqual({ title: "🍎", lines: [] });
    expect(launch.extract).not.toHaveBeenCalled();
    expect(metrics()).toEqual([["made", "text"]]);
  });

  it("PDFs, pictures, audio and video do not use the reader", async () => {
    const { a, conv } = await pair();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const mp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
    expect((await upload(a, conv, "插图.SVG", "<svg></svg>")).preview).toBeNull();
    for (const data of [pdf, png, wave(1), mp4]) expect((await upload(a, conv, "隐去类型.bin", data)).preview).toBeNull();
    expect(launch.extract).not.toHaveBeenCalled();
    expect(metrics()).toEqual([]);
  });

  it("an encrypted file, a refusal, a busy slot and reading off leave the card alone", async () => {
    const { a, conv } = await pair();
    expect((await upload(a, conv, "加密.xlsx", oleFile(["EncryptedPackage"]))).preview).toBeNull();
    vi.mocked(launch.extract).mockResolvedValueOnce({ ok: false, code: "damaged" });
    expect((await upload(a, conv, "损坏.docx", doc)).preview).toBeNull();
    const held = await launch.takeSlot(new AbortController().signal);
    try {
      expect((await upload(a, conv, "报告.docx", doc)).preview).toBeNull();
      expect(launch.callsWaiting()).toBe(0);
    } finally {
      held!.release();
    }
    vi.mocked(gate.readingLauncher).mockReturnValue(null);
    expect((await upload(a, conv, "笔记.txt", "内容")).preview).toBeNull();
    expect(launch.extract).toHaveBeenCalledTimes(1);
    expect(metrics().map(([outcome]) => outcome)).toEqual(["none", "none", "busy", "off"]);
  });

  it("a failed blob read or extraction after storage leaves the upload and its bytes intact", async () => {
    const { a, conv } = await pair();
    probe.beforeGet = () => { throw new Error("private blob error"); };
    const first = await upload(a, conv, "笔记.txt", "秘密");
    probe.beforeGet = undefined;
    vi.mocked(launch.extract).mockRejectedValueOnce(new Error("private child error"));
    const second = await upload(a, conv, "报告.docx", doc);
    expect([first.preview, second.preview]).toEqual([null, null]);
    expect(files().sort()).toEqual([first.blob_key, second.blob_key].sort());
    expect(metrics().map(([outcome]) => outcome)).toEqual(["failed", "failed"]);
    expect(lines.join("")).not.toMatch(/private blob error|private child error|秘密|报告/);
  });

  it("one deadline covers reading back the blob and stopping the slow child", async () => {
    const { a, conv } = await pair();
    expect(PREVIEW_WAIT_MS).toBe(2000);
    let running = false;
    let elapsed = 0;
    let started = 0;
    probe.beforeGet = async () => {
      probe.beforeGet = undefined;
      started = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 900));
    };
    vi.mocked(launch.extract).mockImplementationOnce((_launcher, _job, _bytes, signal) => new Promise((_, reject) => {
      running = true;
      signal.addEventListener("abort", () => {
        elapsed = Date.now() - started;
        running = false;
        reject(signal.reason);
      }, { once: true });
    }));
    expect((await upload(a, conv, "很慢.docx", doc)).preview).toBeNull();
    expect(launch.extract).toHaveBeenCalledOnce();
    expect(running).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(PREVIEW_WAIT_MS - 150);
    expect(elapsed).toBeLessThan(PREVIEW_WAIT_MS + 750);
    expect(metrics()).toEqual([["slow", "unknown"]]);
    (await launch.takePreviewSlot(new AbortController().signal, () => {}))!.release();
  });

  it("an Agent arriving during the blob read stops the preview before it can start a child", async () => {
    const { a, conv } = await pair();
    let agent!: ReturnType<typeof launch.takeSlot>;
    probe.beforeGet = () => {
      agent = launch.takeSlot(new AbortController().signal);
    };
    const stored = await upload(a, conv, "让位.docx", doc);
    (await agent)!.release();
    expect(stored.preview).toBeNull();
    expect(launch.extract).not.toHaveBeenCalled();
    expect(metrics()).toEqual([["busy", "unknown"]]);
  });
});

describe("a sent file's preview", () => {
  it("a page of messages asks for the preview of no file that cannot have one", async () => {
    const { a, conv } = await pair();
    const sent = async (name: string, data: Buffer | string) => {
      const { id } = await upload(a, conv, name, data);
      expect((await api(app, a, "POST", `/api/conversations/${conv}/messages`, { attachmentId: id, clientTxn: `none${id.slice(0, 8)}` })).status).toBe(201);
      return id;
    };
    for (const [name, data] of [["合同.pdf", pdf], ["录音.wav", wave(1)], ["图.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>"]] as const) await sent(name, data);
    const asked = vi.spyOn(store, "previewsOf");
    const files = () => asked.mock.calls.flatMap(([, list]) => list.map((f) => f.id));
    expect((await api(app, a, "GET", `/api/conversations/${conv}/messages`)).status).toBe(200);
    expect(files()).toEqual([]);
    const id = await sent("草案.docx", doc);
    asked.mockClear();
    const page = await api(app, a, "GET", `/api/conversations/${conv}/messages`);
    expect(files()).toEqual([id]);
    expect(page.json.messages.map((m: { attachment?: { preview?: unknown } }) => m.attachment?.preview).filter(Boolean)).toEqual([document]);
  });

  it("a preview on a later album file never appears on the compatibility first file", async () => {
    const { a, b, conv } = await pair();
    const first = await upload(a, conv, "合同.pdf", pdf);
    const last = await upload(a, conv, "报价.xlsx", book);
    const sent = await api(app, a, "POST", `/api/conversations/${conv}/albums`, { clientTxn: "later", attachmentIds: [first.id, last.id] });
    expect(sent.status).toBe(201);
    const { message } = (await api(app, b, "GET", `/api/conversations/${conv}/messages/${sent.json.message.seq}`)).json;
    expect(message.attachment).toStrictEqual(message.attachments[0]);
    expect(message.attachment).not.toHaveProperty("preview");
    expect(message.attachments[1].preview).toStrictEqual(table);
  });

  it("each reader gets the same single file and mixed album on the page, in sync and in live pushes until recall", async () => {
    const { a, b, conv } = await pair();
    const readers = [a, b];
    const sockets = await Promise.all(readers.map(async (who) => {
      const ticket = await issueTicket(app, who);
      return new TestSocket(await app.injectWS(`/api/ws?ticket=${ticket}`, { headers: { origin: APP_ORIGIN } }));
    }));
    const one = await upload(a, conv, "报告.docx", doc);
    const first = await upload(a, conv, "报价.xlsx", book);
    const other = await upload(a, conv, "合同.pdf", pdf);
    const url = `/api/conversations/${conv}`;
    const single = await api(app, a, "POST", url + "/messages", { clientTxn: "preview1", attachmentId: one.id });
    const album = await api(app, a, "POST", url + "/albums", { clientTxn: "preview2", attachmentIds: [first.id, other.id] });
    expect([single.status, album.status]).toEqual([201, 201]);
    const seq = single.json.message.seq;
    const next = album.json.message.seq;
    for (const [i, who] of readers.entries()) {
      const page = (await api(app, who, "GET", url + "/messages?limit=5")).json.messages;
      const sync = (await api(app, who, "GET", "/api/sync")).json.messages;
      const socket = sockets[i]!;
      await socket.waitFor((e) => e.type === "message" && e.message.conversationId === conv && e.message.seq === next);
      const pushed = socket.events.filter((e) => e.type === "message").map((e) => e.message);
      for (const messages of [page, sync, pushed]) {
        const at = (n: number) => messages.find((m: { conversationId: string; seq: number }) => m.conversationId === conv && m.seq === n);
        expect(at(seq).attachment).toMatchObject({ id: one.id, preview: document });
        const many = at(next);
        expect(many.attachment).toStrictEqual(many.attachments[0]);
        expect(many.attachments[0].preview).toStrictEqual(table);
        expect(many.attachments[1].id).toBe(other.id);
        expect(many.attachments[1]).not.toHaveProperty("preview");
      }
    }
    expect(await holding(db, "preview", "select body as words from messages where conversation_id = $1", [conv])).toBe(0);
    expect((await api(app, a, "POST", url + "/messages/" + seq + "/recall", {})).status).toBe(200);
    const removed = (await api(app, b, "GET", url + "/messages/" + seq)).json.message;
    expect(removed.removed).toBe(true);
    expect(removed).not.toHaveProperty("attachment");
    expect((await db.query("select 1 from attachments where id = $1", [one.id])).rows).toEqual([]);
  });
});
