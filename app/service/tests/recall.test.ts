import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { readPlaced } from "../src/agents/summary/store.ts";
import { recallMessage } from "../src/messages/recall.ts";
import { namedMessage } from "../src/push/alert.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, PNG, SITE_ENV } from "./helpers/agents.ts";
import { wave } from "./helpers/audio.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { seedSocial, SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, issueTicket, tryConnect } from "./helpers/ws.ts";

const gateway = scriptedGateway();
const { blobs } = useProbeBlobs("af-recall-");
const { app, db } = useApp({
  env: { ...SITE_ENV, ATTACHMENTS_PER_MESSAGE: "10", ERRANDS: JSON.stringify({ enabled: true }) },
  config: SOCIAL_ON, blobs, models: gateway, agentWorker: false,
});
afterEach(async () => { await closeAllSockets(); });

const recall = (who: Actor, id: string, seq: number) => api(app, who, "POST", `/api/conversations/${id}/messages/${seq}/recall`, {});
async function send(who: Actor, id: string, text: string, extra: Record<string, unknown> = {}): Promise<number> {
  const res = await api(app, who, "POST", `/api/conversations/${id}/${extra.attachmentIds ? "albums" : "messages"}`, {
    clientTxn: randomUUID(), text, ...extra,
  });
  expect(res.status).toBe(201);
  return res.json.message.seq;
}
async function upload(who: Actor, id: string, filename: string, data: Buffer | string) {
  const res = await app.inject({
    method: "POST", url: `/api/conversations/${id}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

it("the transaction clock admits 119999 milliseconds and refuses exactly 120000", async () => {
  const a = await signUp(app, "recalltime");
  const b = await signUp(app, "recallpeer");
  const { conversationId: id } = await befriend(app, a, b);
  const seq = await send(a, id, "boundary");
  const at = (age: number) => db.tx(async (t) => {
    await t.query("update messages set created_at = now() - $3 * interval '1 millisecond' where conversation_id = $1 and seq = $2", [id, seq, age]);
    return recallMessage(t, a.id, id, seq);
  });
  await expect(at(120000)).rejects.toMatchObject({ code: "recall_expired" });
  expect(await at(119999)).toBe(true);
});

it("only the sender can recall a direct message, and a repeat still succeeds after two minutes", async () => {
  const a = await signUp(app, "recalla");
  const b = await signUp(app, "recallb");
  const { conversationId: id } = await befriend(app, a, b);
  const seq = await send(a, id, "recallneedle");
  expect((await recall(b, id, seq)).status).toBe(404);
  const age = (n: number) => db.query("update messages set created_at = now() - $3 * interval '1 millisecond' where conversation_id = $1 and seq = $2", [id, seq, n]);
  await age(120000);
  expect(await recall(a, id, seq)).toMatchObject({ status: 409, json: { error: "recall_expired" } });
  expect((await api(app, b, "GET", "/api/search?q=recallneedle")).json.messages).toHaveLength(1);
  await age(1000);
  expect((await recall(a, id, seq)).status).toBe(200);
  await age(121000);
  expect((await recall(a, id, seq)).status).toBe(200);
  expect((await recall(b, id, seq)).status).toBe(404);
  expect((await api(app, b, "GET", "/api/search?q=recallneedle")).json.messages).toHaveLength(0);
  const sync = await api(app, b, "GET", "/api/sync");
  expect(sync.json.conversations.find((c: { id: string }) => c.id === id).unread).toBe(0);
  expect(sync.json.unreadTotal).toBe(0);
  expect(await namedMessage(db, app.deps.config, b.id, id, seq, "full")).toBeNull();
}, 120000);

it("a visitor can recall their own file in a chat with someone else's Agent", async () => {
  const owner = await signUp(app, "recallowner");
  const visitor = await signUp(app, "recallvisitor");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const { conversationId: id } = await seedSocial(app, { owner, agentId: agent.id, visitor });
  const attachmentId = await upload(visitor, id, "note.txt", "file");
  const seq = await send(visitor, id, "caption", { attachmentId });
  expect((await recall(owner, id, seq)).status).toBe(404);
  expect((await recall(visitor, id, seq)).status).toBe(200);
});

it("a person can recall their own line in an errand thread", async () => {
  const a = await signUp(app, "recallerrand");
  const { s } = await seedErrand(app, { a, state: "open" });
  const seq = await send(a, s!, "interjection");
  expect((await recall(a, s!, seq)).status).toBe(200);
});

it("every member gets the same empty row and a recalled quote on push, sync, catch-up and history", async () => {
  const a = await signUp(app, "recallc");
  const b = await signUp(app, "recalld");
  const c = await signUp(app, "recalle");
  const id = await group(app, a, "recall", [b, c]);
  const sock = await tryConnect(app, { ticket: await issueTicket(app, c) });
  if (!("socket" in sock)) throw new Error("socket refused");
  const seq = await send(a, id, "recallgroupneedle");
  const reply = await send(b, id, "reply", { replyToSeq: seq });
  await sock.socket.next((e) => e.type === "message" && e.message?.seq === reply);
  expect((await recall(a, id, 1)).status).toBe(404);
  expect((await recall(a, id, seq)).status).toBe(200);
  expect(await sock.socket.next((e) => e.type === "removed")).toMatchObject({ conversationId: id, seq, recalled: true });
  for (const who of [a, b, c]) {
    const pages = [await api(app, who, "GET", "/api/sync"), await api(app, who, "GET", `/api/conversations/${id}/messages`),
      await api(app, who, "POST", "/api/sync/catchup", { positions: { [id]: seq - 1 } })];
    for (const page of pages) {
      const messages = page.json.messages.filter((m: { conversationId: string }) => m.conversationId === id);
      expect(messages.find((m: { seq: number }) => m.seq === seq)).toMatchObject({ removed: true, recalled: true, text: "", senderId: a.id });
      expect(messages.find((m: { seq: number }) => m.seq === reply).replyTo).toEqual({ seq, visible: false, recalled: true });
      expect(JSON.stringify(messages).includes("recallgroupneedle")).toBe(false);
    }
    expect((await api(app, who, "GET", `/api/conversations/${id}/search?q=recallgroupneedle`)).json.messages).toHaveLength(0);
    // A client that was away reads the removal in its next sync, however old the message is by then.
    expect((await api(app, who, "GET", "/api/sync")).json.removed).toContainEqual({ conversationId: id, seq, recalled: true });
  }
}, 120000);

it("pictures, files, recordings and albums release all attachment rows and leave their blobs for the sweep", async () => {
  const a = await signUp(app, "recallf");
  const b = await signUp(app, "recallg");
  const { conversationId: id } = await befriend(app, a, b);
  for (const files of [[["pic.png", PNG]], [["note.txt", "file"]], [["clip.wav", wave(1, 16000)]], [["a.txt", "a"], ["b.png", PNG]]] as [string, string | Buffer][][]) {
    const ids = await Promise.all(files.map(([name, data]) => upload(a, id, name, data)));
    const seq = await send(a, id, "caption", ids.length === 1 ? { attachmentId: ids[0] } : { attachmentIds: ids });
    const keys = (await db.query("select blob_key from attachments where id = any($1::uuid[])", [ids])).rows.map(r => r.blob_key);
    expect((await recall(a, id, seq)).status).toBe(200);
    const row = (await api(app, b, "GET", `/api/conversations/${id}/messages/${seq}`)).json.message;
    expect(row).toMatchObject({ recalled: true, kind: "text", text: "" });
    expect(row.attachment ?? row.attachments).toBeUndefined();
    expect((await db.query("select 1 from attachments where id = any($1::uuid[])", [ids])).rowCount).toBe(0);
    expect((await db.query("select 1 from pending_blobs where key = any($1::text[])", [keys])).rowCount).toBe(ids.length);
  }
}, 120000);

it("an Agent's later context, quotes and summary input omit recalled words and files without cancelling the queued reply", async () => {
  const owner = await signUp(app, "recallh");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, memory: false });
  const id = agent.conversationId;
  const attachmentId = await upload(owner, id, "canary.txt", "filecanary");
  const seq = await send(owner, id, "recallcanary", { attachmentId });
  gateway.reply("ok");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect(JSON.stringify(gateway.calls.at(-1)?.messages).includes("recallcanary")).toBe(true);
  const reply = (await db.query("select max(seq) as seq from messages where conversation_id = $1 and sender_id = $2", [id, agent.id])).rows[0].seq;
  expect((await recall(owner, id, Number(reply))).status).toBe(404);
  const queued = await send(owner, id, "queuedcanary", { replyToSeq: seq });
  expect((await recall(owner, id, seq)).status).toBe(200);
  expect((await recall(owner, id, queued)).status).toBe(200);
  expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [id])).rowCount).toBeGreaterThan(0);
  const last = await send(owner, id, "continue", { replyToSeq: seq });
  gateway.reply("ok");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const shown = JSON.stringify(gateway.calls.at(-1)?.messages);
  expect(shown.includes("continue")).toBe(true);
  expect(/canary/.test(shown)).toBe(false);
  const reader = { agentId: agent.id, ownerId: owner.id, conversationId: id, group: false };
  const placed = await readPlaced(db, reader, 0, last, 50);
  expect(placed.some(m => m.seq === seq || m.seq === queued)).toBe(false);
}, 120000);

it("a sync lists a recent removal only to those who could see the message, and not an old one", async () => {
  const a = await signUp(app, "replaya");
  const b = await signUp(app, "replayb");
  const c = await signUp(app, "replayd");
  const late = await signUp(app, "replayc");
  const id = await group(app, a, "replay", [b, c]);
  const seq = await send(a, id, "gone");
  await befriend(app, a, late);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: late.id })).status).toBe(201);
  expect((await recall(a, id, seq)).status).toBe(200);
  expect((await api(app, b, "GET", "/api/sync")).json.removed).toEqual([{ conversationId: id, seq, recalled: true }]);
  expect((await api(app, late, "GET", "/api/sync")).json.removed).toBeUndefined();
  await db.query("update messages set removed_at = now() - interval '8 days' where conversation_id = $1 and seq = $2", [id, seq]);
  expect((await api(app, b, "GET", "/api/sync")).json.removed).toBeUndefined();
});
