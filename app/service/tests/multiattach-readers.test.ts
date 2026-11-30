import { describe, expect, it } from "vitest";
import { albumText, insertMessage, isAlbumFiles, type AttachmentRef, type Mention } from "../src/messages/model.ts";
import { matchOn } from "../src/messages/search.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * Several attachments in one message, step 0 (design 2026-12-01 §3, §4.4, §7.1, §10): the service's readers learn the album shape.
 * No writer exists yet, so each album here is stored straight through `insertMessage` (T0's helper) after its files were uploaded
 * through the real route, and linked to it by SQL as step 1's `linkAttachments` will. Every read goes through the real routes.
 */
const { app, db } = useApp({ agentWorker: false });

let txn = 0;
const say = async (who: Actor, conv: string, text: string, extra: Record<string, unknown> = {}): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `mar${++txn}`, ...extra });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};

/** Uploads one file to `conv` as `who`; its row as a message body keeps it (mime included). */
async function upload(who: Actor, conv: string, filename: string, type: string, data: string | Buffer): Promise<AttachmentRef> {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type, data }]),
  });
  expect(res.statusCode).toBe(201);
  const row = (await db.query<{ id: string; name: string; size: string; inline: boolean; mime: string }>("select id, name, size, inline, mime from attachments where id = $1", [res.json().id])).rows[0]!;
  return { id: row.id, name: row.name, size: Number(row.size), inline: row.inline, mime: row.mime };
}

/** A 1×1 PNG: sniffed as an image, shown inline. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** Stores `files` (2 to 10) as an album of `who` in `conv` with `caption`, links their rows to it, and returns its seq. */
async function album(who: Actor, conv: string, files: AttachmentRef[], caption: string, extra: { replyToSeq?: number; mentions?: Mention[] } = {}): Promise<number> {
  if (!isAlbumFiles(files)) throw new Error("album: 2 to 10 files");
  const m = await db.tx(async (t) => {
    const stored = await insertMessage(
      t,
      conv,
      who.id,
      "file",
      { ...(caption ? { text: caption } : {}), ...(extra.replyToSeq ? { replyToSeq: extra.replyToSeq } : {}), attachments: files },
      `album${++txn}`,
      extra.mentions ? { mentions: extra.mentions, asksAgent: false } : null,
    );
    await t.query("update attachments set message_id = $1 where id = any($2::uuid[])", [stored.id, files.map((f) => f.id)]);
    return stored;
  });
  return m.seq;
}

/** mia's group with bob and cat (a group needs two members besides its creator). */
async function club(): Promise<{ mia: Actor; bob: Actor; cat: Actor; g: string }> {
  const [mia, bob, cat] = [await signUp(app, "mia"), await signUp(app, "bob"), await signUp(app, "cat")];
  return { mia, bob, cat, g: await group(app, mia, "读书会", [bob, cat]) };
}

describe("an album on the wire", () => {
  it("attachments in the sender's order, the caption alone, text = caption + hint, the first file as the compatibility field, mentions inside the caption", async () => {
    const { mia, bob, g } = await club();
    const files = [await upload(mia, g, "a.png", "image/png", PNG), await upload(mia, g, "合同.pdf", "application/pdf", "%PDF-1.4 x"), await upload(mia, g, "表.csv", "text/csv", "a,b\n1,2")];
    const caption = "@bob 这些都是什么文件？";
    const seq = await album(mia, g, files, caption, { mentions: [{ id: bob.id, start: 0, length: 4 }] });
    const want = {
      kind: "file",
      text: `${caption}（共 3 个附件，刷新页面查看全部）`,
      caption,
      attachment: files[0],
      attachments: files,
      mentions: [{ id: bob.id, start: 0, length: 4 }],
    };
    expect(want.text).toBe(albumText(caption, 3));
    for (const who of [mia, bob]) {
      const one = (await api(app, who, "GET", `/api/conversations/${g}/messages/${seq}`)).json.message;
      expect(one).toMatchObject(want);
      const page = (await api(app, who, "GET", `/api/conversations/${g}/messages`)).json.messages.find((m: any) => m.seq === seq);
      expect(page).toEqual(one);
      const synced = (await api(app, who, "GET", "/api/sync")).json.messages.find((m: any) => m.conversationId === g && m.seq === seq);
      expect(synced).toEqual(one);
    }
  });

  it("a captionless album: caption empty, text the hint alone", async () => {
    const { mia, bob, g } = await club();
    const files = [await upload(mia, g, "1.txt", "text/plain", "one"), await upload(mia, g, "2.txt", "text/plain", "two")];
    const seq = await album(mia, g, files, "");
    const one = (await api(app, bob, "GET", `/api/conversations/${g}/messages/${seq}`)).json.message;
    expect([one.caption, one.text, one.attachments.map((f: any) => f.name), one.attachment.name]).toEqual(["", "（共 2 个附件，刷新页面查看全部）", ["1.txt", "2.txt"], "1.txt"]);
  });

  it("a quote of an album: its caption, the first file's name and how many files; of a captionless one, an empty text", async () => {
    const { mia, bob, g } = await club();
    const files = [await upload(mia, g, "甲.txt", "text/plain", "1"), await upload(mia, g, "乙.txt", "text/plain", "2"), await upload(mia, g, "丙.txt", "text/plain", "3")];
    const withCaption = await album(mia, g, files.slice(0, 2), "看看这两个");
    const bare = await album(mia, g, [files[2]!, await upload(mia, g, "丁.txt", "text/plain", "4")], "");
    const q1 = await say(bob, g, "第一个是什么？", { replyToSeq: withCaption });
    const q2 = await say(bob, g, "这些呢？", { replyToSeq: bare });
    const quoteOf = async (seq: number) => (await api(app, mia, "GET", `/api/conversations/${g}/messages/${seq}`)).json.message.replyTo;
    expect(await quoteOf(q1)).toEqual({ seq: withCaption, visible: true, senderId: mia.id, text: "看看这两个", kind: "file", attachmentName: "甲.txt", attachmentCount: 2 });
    expect(await quoteOf(q2)).toEqual({ seq: bare, visible: true, senderId: mia.id, text: "", kind: "file", attachmentName: "丙.txt", attachmentCount: 2 });
  });

  it("both search routes find an album by its second file's name, and by its caption", async () => {
    const { mia, bob, g } = await club();
    const files = [await upload(mia, g, "封面.png", "image/png", PNG), await upload(mia, g, "季度报告-zq7.pdf", "application/pdf", "%PDF-1.4 y")];
    const seq = await album(mia, g, files, "CAPTION-zq7 请看");
    for (const q of ["报告-zq7", "caption-ZQ7"]) {
      const here = (await api(app, bob, "GET", `/api/conversations/${g}/search?q=${encodeURIComponent(q)}`)).json.messages;
      const all = (await api(app, bob, "GET", `/api/search?q=${encodeURIComponent(q)}`)).json.messages;
      expect([q, here.map((m: any) => [m.seq, m.caption, m.attachments.length]), all.map((m: any) => m.seq)]).toEqual([q, [[seq, "CAPTION-zq7 请看", 2]], [seq]]);
    }
  });

  it("the names are matched through migration 081's index (planner check with seq scans disabled), the text through 007's", async () => {
    const plan = await db.tx(async (t) => {
      await t.query("set local enable_seqscan = off");
      const { rows } = await t.query<{ "QUERY PLAN": string }>(`explain select m.id from messages m where ${matchOn(1).replaceAll("$1", "'%abc%'")}`);
      return rows.map((r) => r["QUERY PLAN"]).join("\n");
    });
    expect(plan).toMatch(/messages_text_trgm_idx/);
    expect(plan).toMatch(/messages_file_names_trgm_idx/);
  });

  it("every file of an album downloads for a member (both URLs, GET, HEAD, a range); a stranger, a member of another conversation and a late joiner get 404", async () => {
    const { mia, bob, g } = await club();
    const [sam, dan] = [await signUp(app, "sam"), await signUp(app, "dan")];
    const other = (await befriend(app, mia, sam)).conversationId;
    const files = [await upload(mia, g, "x.txt", "text/plain", "0123456789"), await upload(mia, g, "y.txt", "text/plain", "abcdefghij")];
    await album(mia, g, files, "两个");
    await say(mia, other, "别处的话");
    await befriend(app, mia, dan);
    expect((await api(app, mia, "POST", `/api/conversations/${g}/members`, { principalId: dan.id })).status).toBe(201);
    const get = (who: Actor, url: string, method: "GET" | "HEAD" = "GET", headers: Record<string, string> = {}) => app.inject({ method, url, headers: { cookie: who.cookie, ...headers } });
    for (const [f, bytes] of [
      [files[0]!, "0123456789"],
      [files[1]!, "abcdefghij"],
    ] as const) {
      for (const url of [`/api/attachments/${f.id}`, `/api/attachments/${f.id}/${encodeURIComponent(f.name)}`]) {
        expect([url, (await get(bob, url)).body]).toEqual([url, bytes]);
        expect([url, (await get(bob, url, "HEAD")).statusCode]).toEqual([url, 200]);
        const part = await get(bob, url, "GET", { range: "bytes=2-4" });
        expect([url, part.statusCode, part.body]).toEqual([url, 206, bytes.slice(2, 5)]);
        for (const who of [sam, dan]) expect([url, who.handle, (await get(who, url)).statusCode]).toEqual([url, who.handle, 404]);
      }
    }
    // bob leaves and is added again: the album is from before his new joining.
    expect((await api(app, bob, "DELETE", `/api/conversations/${g}/members/${bob.id}`)).status).toBe(200);
    expect((await get(bob, `/api/attachments/${files[1]!.id}`)).statusCode).toBe(404);
    expect((await api(app, mia, "POST", `/api/conversations/${g}/members`, { principalId: bob.id })).status).toBe(201);
    for (const f of files) expect([f.name, (await get(bob, `/api/attachments/${f.id}`)).statusCode]).toEqual([f.name, 404]);
  });
});
