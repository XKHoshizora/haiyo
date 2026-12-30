import { describe, expect, it } from "vitest";
import { insertMessage, wireMessageSchema, type AttachmentRef, type MessageBody } from "../src/messages/model.ts";
import { getMessage, toWireForReaders } from "../src/messages/read.ts";
import { searchAll, searchConversation } from "../src/messages/search.ts";
import { namedMessage } from "../src/push/alert.ts";
import { messageLine } from "../src/push/preview.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Pictures in chat, T1 — the readers (design 2026-12-07 §10): an Agent's `kind 'text'` reply whose body holds ONE `attachment`, an
 * inline still. No writer exists yet (the tool is T4), so each such reply here is stored straight through `insertMessage` with an
 * attachment row of the Agent's linked to it, exactly as the post will write it. Every reader gives the same projection: the wire
 * (HTTP list, one message, the fan-out's `toWireForReaders`), a quote of it, both searches, the push at every detail level, the
 * download — and everything a reply already carried stays.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const read = { siteModels: [] };

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

let n = 0;
/** An attachment row of `uploaderId` in `conv` (not linked yet), its bytes in the blob store. */
async function file(conv: string, uploaderId: string, over: Partial<{ name: string; inline: boolean; mime: string }> = {}): Promise<AttachmentRef> {
  const key = `att-test-picture-${++n}`;
  await app.deps.blobs.put(key, PNG);
  const row = { name: "图片.webp", inline: true, mime: "image/webp", ...over };
  const { rows } = await db.query<{ id: string }>(
    "insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline) values ($1, $2, $3, $4, $5, $6, $7) returning id",
    [conv, uploaderId, key, row.name, PNG.length, row.mime, row.inline],
  );
  return { id: rows[0]!.id, name: row.name, size: PNG.length, inline: row.inline, mime: row.mime };
}

/** An Agent's text reply carrying `picture` (and whatever else `body` says), stored and linked as the post does; its seq. */
async function pictureReply(conv: string, agentId: string, text: string, picture: AttachmentRef, body: Record<string, unknown> = {}): Promise<number> {
  return db.tx(async (t) => {
    await t.query("select 1 from conversations where id = $1 for update", [conv]);
    const m = await insertMessage(t, conv, agentId, "text", { text, attachment: picture, ...body } as MessageBody, `pic-${++n}`);
    await t.query("update attachments set message_id = $2 where id = $1", [picture.id, m.id]);
    return m.seq;
  });
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string, extra: Record<string, unknown> = {}): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `ir${++txn}`, ...extra });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};

describe("an Agent's text reply with one picture: the wire", () => {
  it("is a text message with its words and its `attachment` (five fields), for every reader of it; everything a reply carries stays", async () => {
    const owner = await signUp(app, "ir_owner");
    const agent = await mustCreateAgent(app, owner);
    const conv = agent.conversationId as string;
    const picture = await file(conv, agent.id);
    const seq = await pictureReply(conv, agent.id, "画好了，**一只**淋雨的橘猫。", picture, { reasoning: "想了想", stopped: true, lookups: { time: 1 } });

    const listed = await api(app, owner, "GET", `/api/conversations/${conv}/messages`);
    expect(listed.status).toBe(200);
    const wire = listed.json.messages.find((m: { seq: number }) => m.seq === seq);
    expect(wire).toMatchObject({ kind: "text", text: "画好了，**一只**淋雨的橘猫。", senderId: agent.id, reasoning: "想了想", stopped: true, lookups: { time: 1 } });
    expect(wire.attachment).toEqual({ id: picture.id, name: "图片.webp", size: PNG.length, inline: true, mime: "image/webp" });
    expect(wire.attachments).toBeUndefined();
    expect(wire.caption).toBeUndefined();
    expect(wireMessageSchema.safeParse(wire).success).toBe(true);
    // One message, and the fan-out's projection: the same.
    expect(await getMessage(db, owner.id, conv, seq, read)).toEqual(wire);
    const stored = (await db.query("select m.id, m.conversation_id, m.seq, m.sender_id, m.kind, m.body, m.client_txn, m.created_at, m.mentions, m.asks_agent from messages m where conversation_id = $1 and seq = $2", [conv, seq])).rows[0];
    const fanned = await toWireForReaders(db, [owner.id], [{ id: stored.id, conversationId: conv, seq, senderId: agent.id, kind: "text", body: stored.body, clientTxn: stored.client_txn, createdAt: stored.created_at, mentions: null, asksAgent: false }], read);
    expect(fanned.get(owner.id.toLowerCase())).toEqual([wire]);
    // Sync (a reload) gives it too.
    const sync = await api(app, owner, "GET", "/api/sync");
    expect(JSON.stringify(sync.json)).toContain(picture.id);
  });

  it("a picture alone (no words) is still the message; a text body's file that is no inline still is no picture", async () => {
    const owner = await signUp(app, "ir_alone");
    const agent = await mustCreateAgent(app, owner);
    const conv = agent.conversationId as string;
    const alone = await pictureReply(conv, agent.id, "", await file(conv, agent.id));
    const notStill = await pictureReply(conv, agent.id, "只有字", await file(conv, agent.id, { name: "x.pdf", inline: false, mime: "application/pdf" }));
    const one = await getMessage(db, owner.id, conv, alone, read);
    expect(one).toMatchObject({ kind: "text", text: "" });
    expect(one?.attachment?.inline).toBe(true);
    const other = await getMessage(db, owner.id, conv, notStill, read);
    expect(other).toMatchObject({ kind: "text", text: "只有字" });
    expect(other?.attachment).toBeUndefined();
  });

  it("its bytes are served to who can read the reply, and to nobody else", async () => {
    const owner = await signUp(app, "ir_dl");
    const other = await signUp(app, "ir_dl_other");
    const agent = await mustCreateAgent(app, owner);
    const conv = agent.conversationId as string;
    const picture = await file(conv, agent.id);
    await pictureReply(conv, agent.id, "看", picture);
    const mine = await app.inject({ method: "GET", url: `/api/attachments/${picture.id}`, headers: { cookie: owner.cookie } });
    expect(mine.statusCode).toBe(200);
    expect(mine.rawPayload.equals(PNG)).toBe(true);
    const theirs = await app.inject({ method: "GET", url: `/api/attachments/${picture.id}`, headers: { cookie: other.cookie } });
    expect(theirs.statusCode).toBe(404);
  });
});

describe("the same projection for quote, search and push", () => {
  it("a quote names a document the Agent sent without words and keeps it separate from a picture", async () => {
    const owner = await signUp(app, "ir_doc");
    const agent = await mustCreateAgent(app, owner);
    const conv = agent.conversationId as string;
    const doc = await file(conv, agent.id, { inline: false, name: "计划.pdf", mime: "application/pdf" });
    const alone = await pictureReply(conv, agent.id, "", doc);
    const seq = await say(owner, conv, "收到", { replyToSeq: alone });
    const reply = await getMessage(db, owner.id, conv, seq, read);
    expect(reply?.replyTo).toEqual({ seq: alone, visible: true, kind: "text", text: "", senderId: agent.id, fileNames: [doc.name] });
    expect(wireMessageSchema.parse(reply).replyTo).toEqual(reply?.replyTo);
  });

  it("a quote of it names its picture and keeps its words; a quote of a picture alone still names it", async () => {
    const owner = await signUp(app, "ir_quote");
    const friend = await signUp(app, "ir_quote_f");
    const agent = await mustCreateAgent(app, owner);
    const g = await group(app, owner, "画", [friend, await signUp(app, "ir_quote_g")]);
    await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id });
    const withWords = await pictureReply(g, agent.id, "橘猫在这", await file(g, agent.id));
    const alone = await pictureReply(g, agent.id, "", await file(g, agent.id));
    const q1 = await say(friend, g, "好看", { replyToSeq: withWords });
    const q2 = await say(friend, g, "这张呢", { replyToSeq: alone });
    const a = await getMessage(db, owner.id, g, q1, read);
    expect(a?.replyTo).toMatchObject({ visible: true, kind: "text", text: "橘猫在这", attachmentName: "图片.webp", senderId: agent.id });
    const b = await getMessage(db, friend.id, g, q2, read);
    expect(b?.replyTo).toMatchObject({ visible: true, kind: "text", text: "", attachmentName: "图片.webp" });
    expect((b?.replyTo as { attachmentCount?: number }).attachmentCount).toBeUndefined();
  });

  it("both searches return it with its picture, found by its words", async () => {
    const owner = await signUp(app, "ir_search");
    const agent = await mustCreateAgent(app, owner);
    const conv = agent.conversationId as string;
    const picture = await file(conv, agent.id);
    const seq = await pictureReply(conv, agent.id, "一只淋雨的橘猫zq7", picture);
    const inConv = await searchConversation(app.deps, owner.id, conv, { q: "橘猫zq7", limit: 10 }, read);
    expect(inConv?.messages.map((m) => [m.seq, m.kind, m.attachment?.id])).toEqual([[seq, "text", picture.id]]);
    const everywhere = await searchAll(app.deps, owner.id, { q: "橘猫zq7", limit: 10 }, read);
    expect(everywhere.messages.map((m) => [m.seq, m.attachment?.id])).toEqual([[seq, picture.id]]);
    const routed = await api(app, owner, "GET", `/api/conversations/${conv}/search?q=${encodeURIComponent("橘猫zq7")}`);
    expect(routed.status).toBe(200);
    expect(routed.json.messages[0].attachment.id).toBe(picture.id);
  });

  it("the list line and the push say 「[图片] {words}」: Markdown out for an Agent, the picture alone 「[图片]」", () => {
    const o = { fromAgent: true, known: () => null };
    expect(messageLine({ kind: "text", text: "画好了，**一只**橘猫", attachment: { inline: true } }, o)).toEqual({ text: "[图片] 画好了，一只橘猫", cut: false });
    expect(messageLine({ kind: "text", text: "", attachment: { inline: true } }, o)).toEqual({ text: "[图片]", cut: false });
    expect(messageLine({ kind: "text", text: "长".repeat(700), attachment: { inline: true } }, o).cut).toBe(true);
    // A file message is what it was.
    expect(messageLine({ kind: "file", text: "说明", attachment: { inline: true } }, o)).toEqual({ text: "[图片]", cut: false });
  });

  it("the push at each notification setting: full says the line, sender says only who", async () => {
    const owner = await signUp(app, "ir_push");
    const agent = await mustCreateAgent(app, owner);
    const conv = agent.conversationId as string;
    const seq = await pictureReply(conv, agent.id, "画好了", await file(conv, agent.id));
    const alone = await pictureReply(conv, agent.id, "", await file(conv, agent.id));
    const config = { siteModels: app.deps.config.siteModels };
    expect((await namedMessage(db, config, owner.id, conv, seq, "full"))?.body).toBe("[图片] 画好了");
    expect((await namedMessage(db, config, owner.id, conv, alone, "full"))?.body).toBe("[图片]");
    expect((await namedMessage(db, config, owner.id, conv, seq, "sender"))?.body).toBe("发来一条消息");
  });
});

describe("the web's list line agrees with the push's", () => {
  it("lastPreview of a reply with a picture, or with files it wrote, is the service's messageLine", async () => {
    type WebSelectors = { lastPreview(state: unknown, conv: unknown): string };
    const w = (await import(/* @vite-ignore */ new URL("../../web/src/state/selectors.js", import.meta.url).href)) as WebSelectors;
    const state = { people: {}, agents: { a1: { name: "小橘" } }, account: { id: "me" } };
    // (The row's message is chosen by the view model; the list's line draws that one.)
    const conv = (m: Record<string, unknown>) => { const message = { id: "m1", seq: 1, from: "a1", kind: "text", mentions: [], ...m }; return { type: "agent", messages: [message], rowMessage: message }; };
    const o = { fromAgent: true, known: () => null };
    for (const text of ["画好了，**一只**橘猫", ""]) {
      expect(w.lastPreview(state, conv({ text, picture: { id: "x", name: "图片.webp", inline: true, url: "/x" } }))).toBe(messageLine({ kind: "text", text, attachment: { inline: true } }, o).text);
    }
    // A reply that carries the files it wrote (send_file): its words, or 「[文件]」 alone — the same on both.
    const files = [{ id: "f", name: "周报.md", size: 9, inline: false, url: "/f" }];
    for (const text of ["周报在这里", ""]) expect(w.lastPreview(state, conv({ text, files }))).toBe(messageLine({ kind: "text", text, files }, o).text);
    expect(messageLine({ kind: "text", text: "", files }, o).text).toBe("[文件]");
  });
});

describe("/api/site while the pictures' switch is off", () => {
  it("is what it was: no `minWebBuild`", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.json()).toEqual({ mailDelivered: false, termsRequired: true, attachmentsPerMessage: 10, attachmentMaxBytes: app.deps.config.attachmentMaxBytes, webPushKey: expect.any(String) });
  });
});
