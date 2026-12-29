// 转发 (docs/design/2026-12-29-forwarding.md): the request, what it stores, and what people are shown of it.
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { insertMessage, type StoredMessage } from "../src/messages/model.ts";
import { namedMessage } from "../src/push/alert.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { unzip } from "./helpers/ooxml.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner } from "./helpers/operators.ts";

const { blobs } = useProbeBlobs("af-forwards-");
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ...ADMIN_ENV, ATTACHMENTS_PER_MESSAGE: "10", RATE_LIMIT_SCALE: "1000" }, { social: { enabled: true }, legal: { required: false } }),
  blobs,
  agentWorker: false,
});
/** The app as people reach it: on the user host (the admin host answers only the back office). */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});
beforeEach(() => clearOperators(db));

let n = 0;
/** a and b are friends, and so are b and c: b forwards out of `from` into `to`. */
async function chats() {
  const tag = `${++n}${Math.random().toString(36).slice(2, 6)}`;
  const [a, b, c] = [await signUp(people, `fa${tag}`), await signUp(people, `fb${tag}`), await signUp(people, `fc${tag}`)];
  return { a, b, c, from: (await befriend(people, a, b)).conversationId, to: (await befriend(people, b, c)).conversationId };
}
async function say(who: Actor, conv: string, text: string, over: object = {}): Promise<number> {
  const res = await api(people, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: randomUUID(), ...over });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.message.seq;
}
async function upload(who: Actor, conv: string, filename: string, data: Buffer | string = randomUUID()): Promise<string> {
  const res = await people.inject({
    method: "POST", url: `/api/conversations/${conv}/attachments`, headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  } as never);
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}
async function sendFiles(who: Actor, conv: string, names: string[], caption?: string): Promise<number> {
  const ids: string[] = [];
  for (const name of names) ids.push(await upload(who, conv, name));
  const res = await api(people, who, "POST", `/api/conversations/${conv}/${ids.length === 1 ? "messages" : "albums"}`, {
    clientTxn: randomUUID(), ...(ids.length === 1 ? { attachmentId: ids[0] } : { attachmentIds: ids }), ...(caption === undefined ? {} : { text: caption }),
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.message.seq;
}
const forward = (who: Actor, to: string, from: string, seqs: number[], over: object = {}) =>
  api(people, who, "POST", `/api/conversations/${to}/forwards`, { from, seqs, clientTxn: randomUUID(), ...over });
/** Forwarded: the messages as the forwarder is answered them. */
async function forwarded(who: Actor, to: string, from: string, seqs: number[], over: object = {}): Promise<any[]> {
  const res = await forward(who, to, from, seqs, over);
  expect([res.status, res.json.duplicate], JSON.stringify(res.json)).toEqual([201, false]);
  return res.json.messages;
}
const read = async (who: Actor, conv: string, seq: number) => (await api(people, who, "GET", `/api/conversations/${conv}/messages/${seq}`)).json.message;
const list = async (who: Actor, conv: string): Promise<any[]> => (await api(people, who, "GET", `/api/conversations/${conv}/messages`)).json.messages;
const record = (who: Actor, conv: string, seq: number) => api(people, who, "GET", `/api/conversations/${conv}/messages/${seq}/record`);
const download = async (who: Actor, id: string) => {
  const res = await people.inject({ method: "GET", url: `/api/attachments/${id}`, headers: { cookie: who.cookie } } as never);
  return res.statusCode === 200 ? res.body : res.statusCode;
};
/** A message put there directly: of an Agent, or of a kind no person sends. */
const put = (conv: string, sender: string, body: object, kind: StoredMessage["kind"] = "text") =>
  db.tx(async (t) => {
    await t.query("select 1 from conversations where id = $1 for update", [conv]);
    return insertMessage(t, conv, sender, kind, body as never, null);
  });
const line = async (who: Actor, conv: string, seq: number) => (await namedMessage(db, app.deps.config, who.id, conv, seq, "full"))?.body;

it("a message forwarded is one of the forwarder's own that says so; nothing tells whose it was or where", async () => {
  const { a, b, c, from, to } = await chats();
  const seq = await say(a, from, `@${b.handle} 周五晚上七点见，别迟到`);
  const [sent] = await forwarded(b, to, from, [seq]);
  expect(sent).toMatchObject({ kind: "text", senderId: b.id, text: `@${b.handle} 周五晚上七点见，别迟到`, forwarded: {} });
  expect(Object.keys(sent)).not.toContain("mentions");
  const seen = await read(c, to, sent.seq);
  expect(seen).toMatchObject({ kind: "text", senderId: b.id, forwarded: {} });
  const everything = JSON.stringify([await list(c, to), (await api(people, c, "GET", "/api/sync")).json.messages]);
  for (const secret of [a.id, a.handle, from]) expect(everything).not.toContain(secret);
  // (In the database whose words they are is written down, and they are in no `text` of the message.)
  expect((await db.query("select kind, body -> 'text' as text, body #>> '{forwarded,lines,0,senderId}' as whose, mentions from messages where conversation_id = $1 and seq = $2", [to, sent.seq])).rows).toEqual([
    { kind: "forward", text: null, whose: a.id, mentions: null },
  ]);
  expect(await line(c, to, sent.seq)).toBe(`[转发] @${b.handle} 周五晚上七点见，别迟到`);

  // Forwarded once more, by whom it reached: still nobody's name, and the first writer is not written down again.
  const d = await signUp(people, `fd${n}${Date.now() % 1000}`);
  const { conversationId: on } = await befriend(people, c, d);
  const [again] = await forwarded(c, on, to, [sent.seq]);
  expect(again).toMatchObject({ kind: "text", senderId: c.id, forwarded: {} });
  expect((await db.query("select body #> '{forwarded,lines}' as lines from messages where conversation_id = $1 and seq = $2", [on, again.seq])).rows[0].lines).toEqual([
    { senderId: b.id, at: sent.createdAt, text: expect.anything(), forwarded: true },
  ]);
});

it("the note is an ordinary message after it; all are one push and one thing said", async () => {
  const { a, b, c, from, to } = await chats();
  const seqs = [await say(a, from, "一"), await say(a, from, "二"), await say(a, from, "三")];
  const batches: StoredMessage[][] = [];
  const off = app.deps.conversations.onMessages((m) => void batches.push(m));
  const sent = await forwarded(b, to, from, [seqs[2]!, seqs[0]!, seqs[1]!], { note: "你怎么看？" });
  off();
  // In the order they were said, whatever the order they were ticked in.
  expect(sent.map((m) => [m.text, m.forwarded])).toEqual([["一", {}], ["二", {}], ["三", {}], ["你怎么看？", undefined]]);
  expect(batches).toHaveLength(1);
  expect(batches[0]!.map((m) => m.alertSeats!.length)).toEqual([0, 0, 0, 1]);
  // A note of nothing but blanks is none.
  expect(await forwarded(b, to, from, [seqs[0]!], { note: " \n" })).toHaveLength(1);
  expect((await list(c, to)).map((m) => m.text).slice(-2)).toEqual(["你怎么看？", "一"]);
});

it("a repeat finds what it stored, though the original was taken back since; another choice under the same key is refused", async () => {
  const { a, b, from, to } = await chats();
  const [one, two] = [await say(a, from, "一"), await say(a, from, "二")];
  const key = { clientTxn: randomUUID(), note: "看" };
  const first = await forward(b, to, from, [one, two], key);
  expect(first.status).toBe(201);
  expect((await api(people, a, "POST", `/api/conversations/${from}/messages/${one}/recall`, {})).status).toBe(200);
  const again = await forward(b, to, from, [one, two], key);
  expect([again.status, again.json]).toEqual([200, { messages: first.json.messages, duplicate: true }]);
  for (const other of [{ seqs: [two] }, { note: "不看" }, { merged: true }, { from: to }]) {
    const res = await api(people, b, "POST", `/api/conversations/${to}/forwards`, { from, seqs: [one, two], ...key, ...other });
    expect([res.status, res.json.error], JSON.stringify(other)).toEqual([409, "client_txn_reused"]);
  }
  expect((await db.query("select count(*)::int as n from messages where conversation_id = $1", [to])).rows[0].n).toBe(3 + (await firstSeqs(to)));
});
it("a repeat after they left the chat and came back is refused as used, not stored again", async () => {
  const { a, b, from, to } = await chats();
  const one = await say(a, from, "一");
  const key = { clientTxn: randomUUID() };
  await forwarded(b, to, from, [one], key);
  // What was there before they came is not theirs to read.
  await db.query("update memberships set joined_seq = (select seq from conversations where id = $1) where conversation_id = $1 and principal_id = $2", [to, b.id]);
  const again = await forward(b, to, from, [one], key);
  expect([again.status, again.json.error]).toEqual([409, "client_txn_reused"]);
});
/** How many messages a chat of two new friends begins with. */
const firstSeqs = async (conv: string) => (await db.query<{ n: number }>("select count(*)::int as n from messages where conversation_id = $1 and kind = 'system'", [conv])).rows[0]!.n;

it("what is not there for the forwarder, what does not go along, and too much are refused, and nothing is stored", async () => {
  const { a, b, c, from, to } = await chats();
  const seq = await say(a, from, "只给你看的");
  const before = (await db.query("select max(seq) as seq from messages where conversation_id = $1", [to])).rows[0].seq;
  const refused = async (who: Actor, target: string, source: string, seqs: number[], over: object = {}) => {
    const res = await forward(who, target, source, seqs, over);
    return [res.status, res.json.error];
  };
  // A chat one is not in, a message that is not there, a chat one cannot write into.
  expect(await refused(c, to, from, [seq])).toEqual([404, "not_found"]);
  expect(await refused(b, to, from, [seq, 9999])).toEqual([404, "not_found"]);
  expect(await refused(a, to, from, [seq])).toEqual([404, "not_found"]);
  // From before one joined.
  const g = await group(people, a, "晚来的群", [c, await signUp(people, `ff${n}${Date.now() % 1000}`)]);
  const early = await say(a, g, "他来之前说的");
  expect((await api(people, a, "POST", `/api/conversations/${g}/members`, { principalId: b.id })).status).toBeLessThan(300);
  expect(await refused(b, to, g, [early])).toEqual([404, "not_found"]);
  // A notice, a message that was taken back, one that was removed.
  const notice = Number((await db.query("select max(seq)::text as seq from messages where conversation_id = $1 and kind = 'system'", [g])).rows[0].seq);
  expect(await refused(b, to, g, [notice])).toEqual([400, "not_forwardable"]);
  const gone = await say(a, from, "说错了");
  await api(people, a, "POST", `/api/conversations/${from}/messages/${gone}/recall`, {});
  expect(await refused(b, to, from, [seq, gone])).toEqual([400, "not_forwardable"]);
  // Twenty-one at a time, and a body with a field it does not know.
  const many: number[] = [];
  for (let i = 0; i < 21; i++) many.push(await say(a, from, `第${i + 1}句`));
  expect(await refused(b, to, from, many)).toEqual([413, "too_much_to_forward"]);
  expect((await forward(b, to, from, [seq], { text: "他说的" })).status).toBe(400);
  expect((await forward(b, to, from, [])).status).toBe(400);
  // One record holds 50 000 characters.
  await db.query("update messages set body = jsonb_build_object('text', repeat('长', 5000)) where conversation_id = $1 and seq = any($2::bigint[])", [from, many.slice(0, 11)]);
  expect(await refused(b, to, from, many.slice(0, 11), { merged: true })).toEqual([413, "too_much_to_forward"]);
  expect((await db.query("select max(seq) as seq from messages where conversation_id = $1", [to])).rows[0].seq).toBe(before);
  expect(await forwarded(b, to, from, many.slice(0, 10), { merged: true })).toHaveLength(1);
}, 120_000);

it("files go along as files of the other chat, and an album with its caption; the copy outlives the original", async () => {
  const { a, b, c, from, to } = await chats();
  const one = await sendFiles(a, from, ["表.xlsx"], "给你");
  const album = await sendFiles(a, from, ["甲.txt", "乙.txt"], "两份");
  const [file, both] = await forwarded(b, to, from, [one, album]);
  expect(file).toMatchObject({ kind: "file", text: "给你", attachment: { name: "表.xlsx" }, forwarded: {} });
  expect(both).toMatchObject({ kind: "file", caption: "两份", attachments: [{ name: "甲.txt" }, { name: "乙.txt" }], forwarded: {} });
  const source = await read(a, from, one);
  expect(file.attachment.id).not.toBe(source.attachment.id);
  const bytes = await download(a, source.attachment.id);
  expect(typeof bytes).toBe("string");
  expect(await download(c, file.attachment.id)).toBe(bytes);
  expect(await download(a, file.attachment.id)).toBe(404);
  expect(await line(c, to, both.seq)).toBe("[转发] [2 个文件]两份");
  expect((await api(people, a, "POST", `/api/conversations/${from}/messages/${one}/recall`, {})).status).toBe(200);
  expect(await download(c, file.attachment.id)).toBe(bytes);
  // The forwarder takes it back as any message of theirs.
  expect((await api(people, b, "POST", `/api/conversations/${to}/messages/${file.seq}/recall`, {})).status).toBe(200);
  expect(await read(c, to, file.seq)).toMatchObject({ kind: "text", text: "", removed: true, recalled: true });
  expect(await download(c, file.attachment.id)).toBe(404);
});

it("what an Agent wrote says so; its thinking, its sources and its quote stay behind", async () => {
  const { b, c, to } = await chats();
  const bot = await mustCreateAgent(people, b, { name: "星野" });
  const own = bot.conversationId as string;
  const asked = await say(b, own, "帮我写一段");
  const reply = await put(own, bot.id, { text: "**好的**\n第二行", replyToSeq: asked, reasoning: "他想要一段话", webSources: [{ n: 1, title: "某页", url: "https://example.com/" }] });
  const [sent] = await forwarded(b, to, own, [reply.seq]);
  expect(sent).toMatchObject({ kind: "text", text: "**好的**\n第二行", senderId: b.id, forwarded: { agent: true, plainLinks: true } });
  const seen = await read(c, to, sent.seq);
  for (const key of ["replyTo", "reasoning", "webSources", "mentions"]) expect(Object.keys(seen)).not.toContain(key);
  expect(JSON.stringify(seen)).not.toContain("星野");
  expect(await line(c, to, sent.seq)).toBe("[转发] 好的 第二行");
});

it("several as one record: names and times, its files on its lines; a record in it is taken apart, and one that was forwarded says so", async () => {
  const { a, b, c, from, to } = await chats();
  const stranger = await signUp(people, `fs${n}${Date.now() % 1000}`);
  const seqs = [await say(a, from, "周五去吗"), await say(b, from, "去"), await sendFiles(a, from, ["路线.pdf"], "照这个走")];
  const [card] = await forwarded(b, to, from, seqs, { merged: true });
  const names = [(await db.query("select display_name from principals where id = $1", [a.id])).rows[0].display_name, (await db.query("select display_name from principals where id = $1", [b.id])).rows[0].display_name];
  const title = `[聊天记录] ${names[0]}和${names[1]}的聊天记录`;
  expect(card).toEqual({
    conversationId: to, seq: card.seq, senderId: b.id, kind: "forward", createdAt: card.createdAt, text: title,
    forwarded: { names, count: 3, preview: [`${names[0]}：周五去吗`, `${names[1]}：去`, `${names[0]}：[文件] 路线.pdf 照这个走`] },
  });
  expect(await line(c, to, card.seq)).toBe(title);
  const opened = await record(c, to, card.seq);
  expect(opened.status).toBe(200);
  expect(opened.json.lines).toEqual([
    { name: names[0], at: (await read(a, from, seqs[0]!)).createdAt, text: "周五去吗" },
    { name: names[1], at: expect.any(String), text: "去" },
    { name: names[0], at: expect.any(String), text: "照这个走", files: [expect.objectContaining({ name: "路线.pdf" })] },
  ]);
  expect(JSON.stringify([card, opened.json])).not.toContain(a.id);
  expect(typeof (await download(c, opened.json.lines[2].files[0].id))).toBe("string");
  // Not for who cannot see it, and nothing but a record has lines.
  expect((await record(stranger, to, card.seq)).status).toBe(404);
  expect((await record(c, to, await say(c, to, "好"))).status).toBe(404);

  // On from there: the record's lines among others, no record within a record; a single forward by whom it was passed on.
  const single = (await forwarded(b, to, from, [seqs[0]!]))[0].seq;
  const { conversationId: on } = await befriend(people, c, stranger);
  const [again] = await forwarded(c, on, to, [card.seq, single], { merged: true });
  expect(again.forwarded.count).toBe(4);
  expect((await record(stranger, on, again.seq)).json.lines.map((l: any) => [l.name, l.text, l.forwarded])).toEqual([
    [names[0], "周五去吗", undefined], [names[1], "去", undefined], [names[0], "照这个走", undefined], [names[1], "周五去吗", true],
  ]);
  // A record by itself stays one.
  expect((await forwarded(c, on, to, [card.seq]))[0]).toMatchObject({ kind: "forward", forwarded: { count: 3 } });
});

it("a quote of a forward is its short form, and a search finds its words and its files' names under it", async () => {
  const { a, b, c, from, to } = await chats();
  const seqs = [await say(a, from, "暗号是红烧排骨"), await sendFiles(a, from, ["菜单总表.xlsx"])];
  const [single, file, ...none] = await forwarded(b, to, from, seqs);
  expect(none).toEqual([]);
  const [card] = await forwarded(b, to, from, seqs, { merged: true });
  const quote = await say(c, to, "这个好吃", { replyToSeq: single.seq });
  expect((await read(b, to, quote)).replyTo).toEqual({ seq: single.seq, visible: true, senderId: b.id, text: "[转发] 暗号是红烧排骨", kind: "text" });
  const quoted = await say(c, to, "都看了", { replyToSeq: card.seq });
  expect((await read(b, to, quoted)).replyTo.text).toMatch(/^\[聊天记录\] .+的聊天记录$/);
  const find = async (who: Actor, q: string, conv?: string) =>
    (await api(people, who, "GET", conv ? `/api/conversations/${conv}/search?q=${encodeURIComponent(q)}` : `/api/search?q=${encodeURIComponent(q)}`)).json.messages.map((m: any) => m.seq);
  expect(await find(c, "红烧排骨", to)).toEqual([card.seq, single.seq]);
  expect(await find(c, "红烧排骨")).toEqual([card.seq, single.seq]);
  expect(await find(c, "菜单总表", to)).toEqual([card.seq, file.seq]);
});

it("an operator reads a reported forward marked as one, and takes files out of it; it stays a forward, its words with it", async () => {
  const { a, b, c, from, to } = await chats();
  const [card] = await forwarded(b, to, from, [await say(a, from, "难听的话"), await sendFiles(a, from, ["坏.txt"], "看这个")], { merged: true });
  const [file] = await forwarded(b, to, from, [await sendFiles(a, from, ["也坏.txt"], "还有这个")]);
  const owner = await enrolledOwner(app, db);
  const material = async (seq: number) => {
    expect((await api(people, c, "POST", "/api/reports/content", { kind: "message", conversationId: to, seq, attach: true, reason: "harassment" })).status).toBeLessThan(300);
    const id = (await db.query("select r.id from agent_reports r join messages m on m.id = r.message_id where m.conversation_id = $1 and m.seq = $2 and r.handled_at is null", [to, seq])).rows[0].id as string;
    const operationId = randomUUID();
    await owner.b.call("POST", "/api/admin/commands/report.material", { operationId, input: { reportId: id }, reasonCategory: "other", caseRef: "F-1" });
    return { id, message: (await owner.b.call("GET", `/api/admin/reports/${id}/material?operation=${operationId}`)).json.message };
  };
  const hide = (input: object) => owner.b.call("POST", "/api/admin/commands/message.hide", { operationId: randomUUID(), input, reasonCategory: "other", caseRef: "F-1" });

  const reported = await material(card.seq);
  expect(reported.message.text.split("\n")).toEqual([
    expect.stringMatching(/^\[聊天记录\] /), expect.stringMatching(/ \d{4}-\d\d-\d\d \d\d:\d\d( UTC)?：难听的话$/), expect.stringMatching(/：看这个 \[文件：坏\.txt\]$/),
  ]);
  expect((await hide({ reportId: reported.id, files: [reported.message.files[0].id] })).status).toBe(200);
  expect((await record(c, to, card.seq)).json.lines[1]).toMatchObject({ text: "看这个", removedFiles: [{ inline: false }] });

  const alone = await material(file.seq);
  expect(alone.message).toMatchObject({ text: "[转发] 还有这个", files: [{ name: "也坏.txt" }] });
  expect((await hide({ reportId: alone.id, files: [alone.message.files[0].id] })).status).toBe(200);
  expect(await read(c, to, file.seq)).toMatchObject({ kind: "text", text: "还有这个", forwarded: {}, removedFiles: [{ index: 1 }] });
  expect((await db.query("select kind from messages where conversation_id = $1 and seq = $2", [to, file.seq])).rows[0].kind).toBe("forward");

  const whole = await material(card.seq);
  expect((await hide({ reportId: whole.id })).status).toBe(200);
  expect(await read(c, to, card.seq)).toMatchObject({ kind: "text", text: "", removed: true });
  expect((await record(c, to, card.seq)).status).toBe(404);
}, 120_000);

it("one's own data holds the words, marked", async () => {
  const { a, b, from, to } = await chats();
  const seqs = [await say(a, from, "明天九点出发"), await say(b, from, "知道了")];
  await forwarded(b, to, from, [seqs[0]!]);
  await forwarded(b, to, from, seqs, { merged: true });
  const res = await people.inject({ method: "GET", url: "/api/me/data.zip", headers: { cookie: b.cookie } } as never);
  expect(res.statusCode).toBe(200);
  const file = JSON.parse(Buffer.from(unzip(res.rawPayload).get("data.json")!).toString("utf8"));
  const lines = file.chats.flatMap((c: any) => c.lines).filter((l: any) => l.mark === "转发");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatchObject({ text: "明天九点出发", mine: true });
  expect(lines[1].text).toMatch(/^\[聊天记录\] /);
  expect(lines[1].more[0].label).toBe("聊天记录");
  expect(lines[1].more[0].text.split("\n")).toEqual([expect.stringMatching(/ \d+年\d+月\d+日 \d+:\d\d：明天九点出发$/), expect.stringMatching(/：知道了$/)]);
});
