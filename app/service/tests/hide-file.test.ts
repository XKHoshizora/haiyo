import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMANDS } from "../src/admin/commands.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { pngOf } from "./helpers/images.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner, type Owner } from "./helpers/operators.ts";
import { closeAllSockets, issueTicket, tryConnect, type TestSocket } from "./helpers/ws.ts";

/**
 * 移除消息里的文件 (`message.hide {reportId, files}`): one or several files of a reported message go and the message stays — the same command,
 * the same report, push, replay and mail as the whole message's removal. What is left of the message is read as any message is.
 */
const { blobs, files } = useProbeBlobs();
const { app, db } = useApp({ env: { ...SITE_ENV, ...ADMIN_ENV, RATE_LIMIT_SCALE: "1000" }, models: scriptedGateway(), agentWorker: false, blobs });
/** The app as the people's helpers reach it: on the user host. */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});
beforeEach(async () => {
  await clearOperators(db);
});
afterEach(async () => {
  await closeAllSockets();
});

let n = 0;
async function world() {
  const tag = `${++n}${Math.random().toString(36).slice(2, 5)}`;
  const a = await signUp(people, `ha${tag}`);
  const b = await signUp(people, `hb${tag}`);
  const c = await signUp(people, `hc${tag}`);
  const g = await group(people, a, "读书会", [b, c]);
  return { tag, a, b, c, g };
}
const upload = async (who: Actor, conv: string, name: string): Promise<string> => {
  const res = await people.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename: name, type: "application/octet-stream", data: name.endsWith(".png") ? pngOf(4, 4) : randomUUID() }]),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
};
/** `names` sent by `who` in one message, with `text` as its words: the message's seq and its files' ids. */
async function send(who: Actor, conv: string, names: string[], text = ""): Promise<{ seq: number; ids: string[] }> {
  const ids: string[] = [];
  for (const name of names) ids.push(await upload(who, conv, name));
  const r =
    ids.length === 1
      ? await api(people, who, "POST", `/api/conversations/${conv}/messages`, { clientTxn: randomUUID(), attachmentId: ids[0], text })
      : await api(people, who, "POST", `/api/conversations/${conv}/albums`, { clientTxn: randomUUID(), attachmentIds: ids, text });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return { seq: r.json.message.seq, ids };
}
const report = async (who: Actor, conv: string, seq: number, attach = true): Promise<string> =>
  (await api(people, who, "POST", "/api/reports/content", { reason: "harassment", kind: "message", conversationId: conv, seq, attach })).json.id;
const command = (owner: Owner, name: string, input: Record<string, unknown>, operationId: string = randomUUID()) =>
  owner.b.call("POST", `/api/admin/commands/${name}`, { operationId, input, reasonCategory: "other", caseRef: "R-1224-1" });
const material = async (owner: Owner, reportId: string) => {
  const operation = randomUUID();
  expect((await command(owner, "report.material", { reportId }, operation)).status).toBe(200);
  return (await owner.b.call("GET", `/api/admin/reports/${reportId}/material?operation=${operation}`)).json.message;
};
const read = async (who: Actor, conv: string, seq: number) => (await api(people, who, "GET", `/api/conversations/${conv}/messages/${seq}`)).json.message;
const fetched = async (who: Actor, id: string) => (await people.inject({ method: "GET", url: `/api/attachments/${id}`, headers: { cookie: who.cookie } })).statusCode;
const mails = async () => (await db.query<{ recipient: string; body: string }>("select recipient, body from mail_outbox where kind = 'content_removed' order by id")).rows;
async function socketOf(who: Actor): Promise<TestSocket> {
  const r = await tryConnect(people, { ticket: await issueTicket(people, who), headers: { host: new URL(app.deps.config.appOrigin).host } });
  if (!("socket" in r)) throw new Error(`socket refused: ${r.status}`);
  return r.socket;
}

describe("message.hide {reportId, files}", () => {
  it("takes one id to as many as one message holds (a forwarded record: 50) beside the report's, and nothing else", () => {
    const input = COMMANDS["message.hide"]!.input;
    const reportId = randomUUID();
    expect(input.safeParse({ reportId, files: [randomUUID()] }).success).toBe(true);
    expect(input.safeParse({ reportId, files: Array.from({ length: 50 }, () => randomUUID()) }).success).toBe(true);
    for (const bad of [[], ["x"], Array.from({ length: 51 }, () => randomUUID())]) expect(input.safeParse({ reportId, files: bad }).success).toBe(false);
  });

  it("one picture of three goes: the message keeps its words, its other files and their places; nobody can fetch the picture; every report of the message is closed; the writer is told", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const { seq, ids } = await send(w.c, w.g, ["一.png", "二.png", "三.txt"], "周末的照片");
    const r1 = await report(w.b, w.g, seq);
    const r2 = await report(w.a, w.g, seq, false);
    const sock = await socketOf(w.a);

    // What the operator chooses from: the attached message's files, as its sender ordered them.
    expect(await material(owner, r1)).toEqual({
      text: "周末的照片",
      files: [{ id: ids[0], name: "一.png", inline: true, index: 1 }, { id: ids[1], name: "二.png", inline: true, index: 2 }, { id: ids[2], name: "三.txt", inline: false, index: 3 }],
    });

    expect(files().length).toBe(3);
    const done = await command(owner, "message.hide", { reportId: r1, files: [ids[1]!] });
    expect(done.status, JSON.stringify(done.json)).toBe(200);
    expect(done.json.receipt.result).toEqual({ reportId: r1, messageRemoved: false, files: 1, told: true });
    expect(files().length).toBe(2);

    for (const who of [w.a, w.b, w.c]) {
      const m = await read(who, w.g, seq);
      expect(m).toMatchObject({ kind: "file", caption: "周末的照片", removedFiles: [{ id: ids[1], index: 2, inline: true }] });
      expect(m.removed).toBeUndefined();
      expect(m.attachments.map((f: { id: string }) => f.id)).toEqual([ids[0], ids[2]]);
      expect([await fetched(who, ids[0]!), await fetched(who, ids[1]!), await fetched(who, ids[2]!)]).toEqual([200, 404, 200]);
    }
    // Its name is found nowhere, the words and the others are.
    const found = async (q: string) => (await api(people, w.a, "GET", `/api/conversations/${w.g}/search?q=${encodeURIComponent(q)}`)).json.messages.length;
    expect([await found("一.png"), await found("二.png"), await found("周末的照片")]).toEqual([1, 0, 1]);

    const reports = (await db.query("select id::text, outcome, handled_at is not null as handled from agent_reports where id = any($1::uuid[]) order by created_at, id", [[r1, r2]])).rows;
    expect(reports).toHaveLength(2);
    for (const r of reports) expect(r).toMatchObject({ outcome: "hidden", handled: true });
    expect((await command(owner, "message.hide", { reportId: r1, files: [ids[0]!] })).json.error).toBe("already_handled");
    const handled = (await owner.b.call("GET", "/api/admin/reports?queue=handled")).json.rows.find((r: { id: string }) => r.id === r1);
    expect(handled).toMatchObject({ outcome: "files" });

    const [mail] = await mails();
    expect(mail!.recipient).toBe(w.c.email);
    expect(mail!.body).toContain("1 个文件");
    expect(mail!.body).toContain("其他内容还在");
    expect(mail!.body).not.toContain("二.png");

    // Whoever is connected now is told which file; whoever was away reads it in the sync, beside the messages removed whole.
    expect(await sock.next((e) => e.type === "removed")).toEqual({ type: "removed", conversationId: w.g, seq, files: [ids[1]] });
    expect((await api(people, w.b, "GET", "/api/sync")).json.removed).toEqual([{ conversationId: w.g, seq, files: [ids[1]] }]);
  }, 120_000);

  it("a second one goes on a new report, and the picture with words is then a message of words; one who joined after hears of neither", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const { seq, ids } = await send(w.c, w.g, ["一.png", "二.png"], "看");
    const late = await signUp(people, `hl${w.tag}`);
    await befriend(people, w.a, late);
    expect((await api(people, w.a, "POST", `/api/conversations/${w.g}/members`, { principalId: late.id })).status).toBe(201);
    expect((await command(owner, "message.hide", { reportId: await report(w.b, w.g, seq), files: [ids[0]!] })).status).toBe(200);
    expect(await read(w.a, w.g, seq)).toMatchObject({ kind: "file", text: "看", attachment: { id: ids[1] }, removedFiles: [{ id: ids[0], index: 1, inline: true }] });
    const again = await report(w.b, w.g, seq);
    // (The place is the one it was sent at, as the people in the chat still count.)
    expect(await material(owner, again)).toEqual({ text: "看", files: [{ id: ids[1], name: "二.png", inline: true, index: 2 }] });
    expect((await command(owner, "message.hide", { reportId: again, files: [ids[1]!] })).status).toBe(200);
    const m = await read(w.a, w.g, seq);
    expect(m).toMatchObject({ kind: "text", text: "看", removedFiles: [{ id: ids[0], index: 1, inline: true }, { id: ids[1], index: 2, inline: true }] });
    expect(m.attachment).toBeUndefined();
    expect((await api(people, w.a, "GET", "/api/sync")).json.removed).toEqual([{ conversationId: w.g, seq, files: ids }]);
    expect((await api(people, late, "GET", "/api/sync")).json.removed).toBeUndefined();
  }, 120_000);

  it("a file that was all there was to a message takes the message with it", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    for (const names of [["独.png"], ["一.png", "二.txt"]]) {
      const { seq, ids } = await send(w.c, w.g, names);
      const done = await command(owner, "message.hide", { reportId: await report(w.b, w.g, seq), files: ids });
      expect(done.json.receipt.result).toMatchObject({ messageRemoved: true, files: ids.length });
      const m = await read(w.a, w.g, seq);
      expect(m).toMatchObject({ kind: "text", text: "", removed: true });
      expect(m.removedFiles).toBeUndefined();
    }
  }, 120_000);

  it("a message without words that asks something, or offers a draft, stays when its last file goes", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const x = (await mustCreateAgent(people, w.a, { handle: `hy${w.tag}` })) as { id: string };
    expect((await api(people, w.a, "POST", `/api/conversations/${w.g}/members`, { principalId: x.id })).status).toBe(201);
    for (const more of [{ card: { askedId: w.b.id, sourceSeq: 1, question: "选哪个", options: ["甲", "乙"] } }, { proposalId: randomUUID() }]) {
      const { seq, ids } = await send(w.c, w.g, ["图.png"]);
      await db.query("update messages set sender_id = $3, kind = 'text', body = body || $4::jsonb where conversation_id = $1 and seq = $2", [w.g, seq, x.id, JSON.stringify(more)]);
      const done = await command(owner, "message.hide", { reportId: await report(w.b, w.g, seq), files: ids });
      expect(done.json.receipt.result).toMatchObject({ messageRemoved: false, files: 1 });
      expect((await db.query("select body from messages where conversation_id = $1 and seq = $2", [w.g, seq])).rows[0].body).toMatchObject(more);
      expect(await read(w.b, w.g, seq)).toMatchObject({ kind: "text", text: "", removedFiles: [{ id: ids[0], index: 1, inline: true }] });
    }
  }, 120_000);

  it("an id that is no file of the message: 400, nothing changed", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const { seq, ids } = await send(w.c, w.g, ["一.png", "二.png"], "看");
    const id = await report(w.b, w.g, seq);
    const r = await command(owner, "message.hide", { reportId: id, files: [ids[0]!, randomUUID()] });
    expect([r.status, r.json.error]).toEqual([400, "invalid_input"]);
    expect((await read(w.a, w.g, seq)).attachments).toHaveLength(2);
    expect((await db.query("select handled_at from agent_reports where id = $1", [id])).rows[0].handled_at).toBeNull();
  }, 120_000);

  it("an Agent's reply loses the file it wrote and what its tool was given to write it, and keeps its words and its picture; summaries of it are made again", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const x = (await mustCreateAgent(people, w.a, { handle: `hx${w.tag}` })) as { id: string };
    expect((await api(people, w.a, "POST", `/api/conversations/${w.g}/members`, { principalId: x.id })).status).toBe(201);
    const { seq, ids } = await send(w.c, w.g, ["图.png", "表.txt"], "做好了");
    await db.query(
      "update messages set sender_id = $3, kind = 'text', body = body || $4::jsonb where conversation_id = $1 and seq = $2",
      [w.g, seq, x.id, JSON.stringify({ toolCalls: [{ name: "send_file", input: { text: "FILE_CANARY" } }] })],
    );
    await db.query("insert into conversation_summaries (conversation_id, agent_id, from_seq, upto_seq, text) values ($1, $2, 1, $3, '做了一张表')", [w.g, x.id, seq]);
    expect(await read(w.b, w.g, seq)).toMatchObject({ attachment: { id: ids[0] }, files: [{ id: ids[1] }] });
    expect((await command(owner, "message.hide", { reportId: await report(w.b, w.g, seq), files: [ids[1]!] })).status).toBe(200);
    const m = await read(w.b, w.g, seq);
    expect(m).toMatchObject({ kind: "text", text: "做好了", attachment: { id: ids[0] }, removedFiles: [{ id: ids[1], index: 2, inline: false }] });
    expect(m.files).toBeUndefined();
    const stored = (await db.query("select body from messages where conversation_id = $1 and seq = $2", [w.g, seq])).rows[0].body;
    expect(stored).not.toHaveProperty("toolCalls");
    expect((await db.query("select 1 from conversation_summaries where conversation_id = $1", [w.g])).rowCount).toBe(0);
    expect((await mails())[0]!.recipient).toBe(w.a.email);
  }, 120_000);
});
