import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { unreadTotal } from "../src/sync/unread.ts";
import { COMMANDS } from "../src/admin/commands.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { holding } from "./helpers/holding.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner, type Owner } from "./helpers/operators.ts";
import { closeAllSockets, issueTicket, tryConnect, type TestSocket } from "./helpers/ws.ts";

/**
 * Reporting a person, a group and one message inside the app (migration 150; the owner's rulings of 2026-12-16): the same quiet form as an
 * Agent's report, the owners told by mail, the reporter's attached message the one thing of a conversation the operator may read (recorded,
 * as a note's reading is), and 移除这条消息 — the message gone for everybody, shown as 已被管理员移除, its writer told plainly. Not gated by
 * the Agent social switch (it is off here).
 */
const { blobs, files } = useProbeBlobs();
const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, ...ADMIN_ENV, RATE_LIMIT_SCALE: "1000" }, models: gateway, agentWorker: false, blobs });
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
  const a = await signUp(people, `ca${tag}`);
  const b = await signUp(people, `cb${tag}`);
  const c = await signUp(people, `cc${tag}`);
  const stranger = await signUp(people, `cs${tag}`);
  const g = await group(people, a, "读书会", [b, c]);
  return { tag, a, b, c, stranger, g };
}
const reportContent = (who: Actor, body: Record<string, unknown>) => api(people, who, "POST", "/api/reports/content", { reason: "harassment", ...body });
const say = async (who: Actor, conv: string, text: string) => {
  const r = await api(people, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: randomUUID() });
  expect(r.status).toBe(201);
  return (await db.query<{ seq: string }>("select max(seq)::text as seq from messages where conversation_id = $1 and sender_id = $2", [conv, who.id])).rows[0]!.seq;
};
const body = (input: Record<string, unknown>, operationId: string = randomUUID()) => ({ operationId, input, reasonCategory: "other", caseRef: "R-1216-1" });
async function proven(owner: Owner, name: string, input: Record<string, unknown>, operationId: string = randomUUID()) {
  const b = body(input, operationId);
  return owner.b.call("POST", `/api/admin/commands/${name}`, b);
}
const mails = async (kind: string) => (await db.query<{ recipient: string; body: string }>("select recipient, body from mail_outbox where kind = $1 order by id", [kind])).rows;

describe("POST /api/reports/content", () => {
  it("a repeat adds both full notes, a changed reason and the message to the same material, even after a later bare report", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const target = { kind: "message", conversationId: w.g, seq: Number(await say(w.c, w.g, "MESSAGE_CANARY")) };
    const first = await reportContent(w.b, { ...target, attach: false, note: "甲".repeat(500) });
    const again = await reportContent(w.b, { ...target, attach: true, reason: "privacy", note: "乙".repeat(500) });
    await reportContent(w.b, { ...target, attach: false });
    const id = first.json.id;
    const op = randomUUID();
    await proven(owner, "report.material", { reportId: id }, op);
    const { json } = await owner.b.call("GET", `/api/admin/reports/${id}/material?operation=${op}`);
    expect(json.message?.text === "MESSAGE_CANARY").toBe(true);
    expect(json.note.startsWith("甲".repeat(500)) && json.note.includes("泄露隐私") && json.note.endsWith("乙".repeat(500))).toBe(true);
    expect(first.json.fresh).toBe(true);
    expect(again.json).toEqual({ id, fresh: false });
    expect(await mails("report_received")).toHaveLength(1);
  }, 120_000);

  it("a person they share a group with: 201, one row, the owners told; again while open, the same report; a stranger, oneself, nobody: 404", async () => {
    const o = await enrolledOwner(app, db);
    void o;
    const w = await world();
    const first = await reportContent(w.b, { kind: "person", personId: w.c.id, note: "一直骚扰" });
    expect(first.status).toBe(201);
    expect(await reportContent(w.b, { kind: "person", personId: w.c.id })).toMatchObject({ status: 201, json: { id: first.json.id } });
    const rows = (await db.query("select target_kind, person_id, agent_id, conversation_id, reason, note from agent_reports where reporter_id = $1", [w.b.id])).rows;
    expect(rows).toEqual([{ target_kind: "person", person_id: w.c.id, agent_id: null, conversation_id: null, reason: "harassment", note: "一直骚扰" }]);
    expect((await mails("report_received")).map((m) => m.body.includes("有人举报了一个人"))).toEqual([true]);
    for (const personId of [w.stranger.id, w.b.id, randomUUID()]) expect((await reportContent(w.b, { kind: "person", personId })).status).toBe(404);
  }, 120_000);

  it("a group they are in: 201; one they are not in: 404", async () => {
    const w = await world();
    const first = await reportContent(w.c, { kind: "group", conversationId: w.g });
    expect(first.status).toBe(201);
    const repeat = await reportContent(w.c, { kind: "group", conversationId: w.g, reason: "privacy" });
    expect((await db.query("select note from agent_reports where id = $1", [first.json.id])).rows[0].note).toContain("泄露隐私");
    expect(repeat.json).toEqual({ id: first.json.id, fresh: false });
    expect((await reportContent(w.stranger, { kind: "group", conversationId: w.g })).status).toBe(404);
  }, 120_000);

  it("a message they can read: attached, the operator reads that message and its note — recorded; not attached, the note alone; their own, one from before they joined, nobody's: 404", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const seq = await say(w.c, w.g, "MESSAGE_CANARY 你们都闭嘴");
    const attached = await reportContent(w.b, { kind: "message", conversationId: w.g, seq: Number(seq), attach: true, note: "辱骂" });
    expect(attached.status).toBe(201);
    const bare = await reportContent(w.a, { kind: "message", conversationId: w.g, seq: Number(seq), attach: false });
    expect(bare.status).toBe(201);
    expect((await reportContent(w.c, { kind: "message", conversationId: w.g, seq: Number(seq), attach: true })).status).toBe(404);
    expect((await reportContent(w.stranger, { kind: "message", conversationId: w.g, seq: Number(seq), attach: true })).status).toBe(404);
    expect((await reportContent(w.b, { kind: "message", conversationId: w.g, seq: 999, attach: true })).status).toBe(404);
    // The queue names the writer (people.read) and says which report carries the message; never its words.
    const queue = await owner.b.call("GET", "/api/admin/reports");
    expect(JSON.stringify(queue.json)).not.toContain("MESSAGE_CANARY");
    const row = queue.json.rows.find((r: { id: string }) => r.id === attached.json.id);
    expect(row).toMatchObject({ kind: "message", personId: w.c.id, conversationId: w.g, attached: true, person: { id: w.c.id } });
    // 查看举报材料: the one message, after the recorded operation.
    const op = randomUUID();
    const opened = await proven(owner, "report.material", { reportId: attached.json.id }, op);
    expect(opened.json.receipt.result).toMatchObject({ kind: "message", hasMessage: true });
    expect((await owner.b.call("GET", `/api/admin/reports/${attached.json.id}/material?operation=${op}`)).json).toEqual({
      kind: "message", note: "辱骂", hasPicture: false, message: { text: "MESSAGE_CANARY 你们都闭嘴", files: [] },
    });
    const op2 = randomUUID();
    await proven(owner, "report.material", { reportId: bare.json.id }, op2);
    expect((await owner.b.call("GET", `/api/admin/reports/${bare.json.id}/material?operation=${op2}`)).json).toEqual({ kind: "message", note: "", hasPicture: false });
  }, 120_000);
});

describe("what one's own Agent said", () => {
  /** An Agent's line, written as its reply would be. */
  const answer = (conv: string, agent: string, text: string) =>
    db.tx(async (t) => {
      await lockConversation(t, conv);
      return (await insertMessage(t, conv, agent, "text", { text }, randomUUID())).seq;
    });

  it("in one's own chat with it: the operator reads that message and nothing else there, the queue and the owners' mail say whose Agent it is, and 移除这条消息 works; nobody else may report it", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const agent = await mustCreateAgent(people, w.a, { model: { source: "site", id: "fast" } });
    await say(w.a, agent.conversationId, "PRIVATE_QUESTION");
    const seq = await answer(agent.conversationId, agent.id, "BAD_ANSWER");
    await answer(agent.conversationId, agent.id, "PRIVATE_NEXT");
    const target = { kind: "message", conversationId: agent.conversationId, seq, attach: true };
    expect((await reportContent(w.b, target)).status).toBe(404);
    const made = await reportContent(w.a, { ...target, reason: "other" });
    expect([made.status, made.json]).toEqual([201, { id: made.json.id, fresh: true }]);
    expect((await mails("report_received")).map((m) => m.body.includes("有人举报了自己的 Agent 说的一条消息。"))).toEqual([true]);
    const { json } = await owner.b.call("GET", "/api/admin/reports");
    expect(json.rows.find((r: { id: string }) => r.id === made.json.id)).toMatchObject({ kind: "message", agentId: agent.id, reporterId: w.a.id, ownAgent: true });
    const op = randomUUID();
    await proven(owner, "report.material", { reportId: made.json.id }, op);
    const material = (await owner.b.call("GET", `/api/admin/reports/${made.json.id}/material?operation=${op}`)).json;
    expect(material).toEqual({ kind: "message", note: "", hasPicture: false, message: { text: "BAD_ANSWER", files: [] } });
    expect((await proven(owner, "message.hide", { reportId: made.json.id })).status).toBe(200);
    const read = await api(people, w.a, "GET", `/api/conversations/${agent.conversationId}/messages`);
    expect(read.json.messages.map((m: { text: string; removed?: boolean }) => [m.text, m.removed ?? false])).toEqual([["PRIVATE_QUESTION", false], ["", true], ["PRIVATE_NEXT", false]]);
  }, 120_000);

  it("in a group: the owner's report is of their own Agent, another member's of the same message is not", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const agent = await mustCreateAgent(people, w.a, { handle: `co${w.tag}`, model: { source: "site", id: "fast" } });
    expect((await api(people, w.a, "POST", `/api/conversations/${w.g}/members`, { principalId: agent.id })).status).toBe(201);
    const target = { kind: "message", conversationId: w.g, seq: await answer(w.g, agent.id, "答"), attach: false };
    const mine = (await reportContent(w.a, target)).json.id;
    const theirs = (await reportContent(w.b, target)).json.id;
    const { json } = await owner.b.call("GET", "/api/admin/reports");
    const own = (id: string) => json.rows.find((r: { id: string }) => r.id === id).ownAgent;
    expect([own(mine), own(theirs)]).toEqual([true, false]);
    expect((await mails("report_received")).map((m) => m.body.includes("自己的 Agent"))).toEqual([true, false]);
  }, 120_000);
});

describe("what a card says is of the message too", () => {
  const post = (conv: string, agent: string, body: Record<string, unknown>) =>
    db.tx(async (t) => {
      await lockConversation(t, conv);
      return insertMessage(t, conv, agent, "text", body as { text: string }, randomUUID());
    });
  const material = async (owner: Owner, who: Actor, conversationId: string, seq: number) => {
    const reportId = (await reportContent(who, { kind: "message", conversationId, seq, attach: true })).json.id as string;
    const op = randomUUID();
    await proven(owner, "report.material", { reportId }, op);
    return (await owner.b.call("GET", `/api/admin/reports/${reportId}/material?operation=${op}`)).json.message;
  };

  it("a question with buttons and a vote: the operator reads the question and what could be chosen, and of nobody what they chose", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const agent = await mustCreateAgent(people, w.a, { model: { source: "site", id: "fast" } });
    expect((await api(people, w.a, "POST", `/api/conversations/${w.g}/members`, { principalId: agent.id })).status).toBe(201);
    for (const [text, mode] of [["请选", undefined], ["", "vote"]] as const) {
      const card = { ...(mode ? { mode } : {}), askedId: w.c.id, sourceSeq: 1, question: "BAD_QUESTION", options: ["甲", "BAD_OPTION"], ask: "77", who: [w.c.id, w.b.id] };
      const m = await post(w.g, agent.id, { text, card });
      await db.query("insert into message_cards (message_id, conversation_id, agent_id, asked_id, source_seq, kind, closes_at) values ($1, $2, $3, $4, 1, $5, now() + interval '1 day')", [m.id, w.g, agent.id, w.c.id, mode ?? "choices"]);
      if (mode) await db.query("insert into card_answers (message_id, person_id, options) values ($1, $2, '{0}')", [m.id, w.a.id]);
      expect(await material(owner, w.b, w.g, m.seq)).toEqual({ text, files: [], more: [{ label: "选项", text: "BAD_QUESTION\n○ 甲\n○ BAD_OPTION" }] });
    }
  }, 120_000);

  it("a draft of its persona is there for its owner's report, as only they were shown it, without what their own profile and memory say", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const agent = await mustCreateAgent(people, w.a, { model: { source: "site", id: "fast" } });
    expect((await api(people, w.a, "POST", `/api/conversations/${w.g}/members`, { principalId: agent.id })).status).toBe(201);
    for (const conv of [agent.conversationId, w.g]) {
      const draft = randomUUID();
      const m = await post(conv, agent.id, { text: "", proposalId: draft });
      await db.query(
        `insert into persona_proposals (id, agent_id, message_id, base_persona_version, persona, intro, field, appellation, about, status, kept_appellation, not_kept)
         values ($1, $2, $3, 1, 'BAD_PERSONA', '简介', '旅行', '老板', $4::jsonb, 'confirmed', 'MY_NAME', $5::jsonb)`,
        [draft, agent.id, m.id, JSON.stringify(["喜欢爬山"]), JSON.stringify([{ text: "MY_NOTE", why: "full" }])],
      );
      expect(await material(owner, w.a, conv, m.seq)).toEqual({
        text: "",
        files: [],
        more: [
          { label: "人设草稿（已采用）", text: "BAD_PERSONA" },
          { label: "简介", text: "简介" },
          { label: "擅长领域", text: "旅行" },
          { label: "怎么称呼你", text: "老板" },
          { label: "关于你", text: "喜欢爬山" },
        ],
      });
      if (conv === w.g) expect(await material(owner, w.b, conv, m.seq)).toEqual({ text: "", files: [] });
    }
  }, 120_000);
});

describe("message.hide {reportId}", () => {
  it("hiding a reported attachment discards its bytes after commit", async () => {
    const owner = await enrolledOwner(app, db);
    const { a, b, g } = await world();
    const upload = await people.inject({
      method: "POST", url: `/api/conversations/${g}/attachments`,
      headers: { cookie: a.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "1.txt", type: "application/octet-stream", data: randomUUID() }]),
    });
    expect(upload.statusCode).toBe(201);
    const sent = await api(people, a, "POST", `/api/conversations/${g}/messages`, { attachmentId: upload.json().id, clientTxn: randomUUID(), text: "" });
    expect(sent.status).toBe(201);
    const report = await reportContent(b, { kind: "message", conversationId: g, seq: sent.json.message.seq, attach: false });
    expect(files().length).toBe(1);
    expect((await proven(owner, "message.hide", { reportId: report.json.id })).status).toBe(200);
    expect(files().length).toBe(0);
  });

  it.each(["choices", "vote", "signup"])("removes a %s card, answers and searchable copy in the same command even with offers off", async kind => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const agent = await mustCreateAgent(people, w.a, { model: { source: "site", id: "fast" } });
    expect((await api(people, w.a, "POST", "/api/conversations/" + w.g + "/members", { principalId: agent.id })).status).toBe(201);
    const source = await say(w.c, w.g, "问");
    // Simulate an earlier deployment's post so this operator suite keeps the feature off.
    const seq = await db.tx(async t => {
      await lockConversation(t, w.g);
      const card = { ...(kind === "choices" ? {} : { mode: kind }), askedId: w.c.id, sourceSeq: Number(source), question: "选哪个", options: ["甲", "乙"] };
      const question = await insertMessage(t, w.g, agent.id, "text", { text: "答", card }, randomUUID());
      await t.query(
        `insert into message_cards(message_id, conversation_id, agent_id, asked_id, source_seq, kind, closes_at)
         values ($1,$2,$3,$4,$5,$6,now()+interval '1 day')`,
        [question.id, w.g, agent.id, w.c.id, source, kind],
      );
      if (kind !== "choices") {
        await t.query("insert into card_answers(message_id,person_id,options) values ($1,$2,'{0}')", [question.id,w.a.id]);
        await t.query("insert into card_answer_retries(message_id,request_hash,option) values ($1,'test',0)", [question.id]);
      }
      return question.seq;
    });
    expect((await db.query("select 1 from message_cards")).rowCount).toBe(1);
    const report = await reportContent(w.b, { kind: "message", conversationId: w.g, seq: Number(seq), attach: true });
    expect((await proven(owner, "message.hide", { reportId: report.json.id })).status).toBe(200);
    expect((await db.query("select 1 from message_cards")).rowCount).toBe(0);
    expect((await db.query("select 1 from card_answers")).rowCount).toBe(0);
    expect((await db.query("select 1 from card_answer_retries")).rowCount).toBe(0);
  });

  it("is a stop of someone (agents.moderate) that takes a report's id and nothing else", () => {
    expect(COMMANDS["message.hide"]).toMatchObject({ permission: "agents.moderate", danger: "stops-someone" });
    expect(COMMANDS["message.hide"]!.input.safeParse({ reportId: randomUUID(), text: "x" }).success).toBe(false);
  });

  it("removes the message for everybody (已被管理员移除: no words, no file), closes every open report of it, and tells its writer plainly", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const seq = await say(w.c, w.g, "要删掉的话");
    const r1 = (await reportContent(w.b, { kind: "message", conversationId: w.g, seq: Number(seq), attach: true })).json.id as string;
    const r2 = (await reportContent(w.a, { kind: "message", conversationId: w.g, seq: Number(seq), attach: false })).json.id as string;
    const done = await proven(owner, "message.hide", { reportId: r1 });
    expect(done.status).toBe(200);
    expect(done.json.receipt.result).toMatchObject({ reportId: r1, messageRemoved: true, told: true });
    for (const id of [r1, r2]) expect((await db.query("select outcome from agent_reports where id = $1", [id])).rows[0].outcome).toBe("hidden");
    for (const reader of [w.a, w.b, w.c]) {
      const read = await api(people, reader, "GET", `/api/conversations/${w.g}/messages`);
      const m = read.json.messages.find((x: { seq: number }) => x.seq === Number(seq));
      expect(m).toMatchObject({ removed: true, text: "" });
    }
    expect(JSON.stringify((await db.query("select body from messages where conversation_id = $1 and seq = $2", [w.g, seq])).rows[0].body)).not.toContain("要删掉的话");
    const told = await mails("content_removed");
    expect(told.map((m) => m.recipient)).toEqual([w.c.email]);
    expect(told[0]!.body).toContain("已被管理员移除");
    expect(told[0]!.body).not.toContain("要删掉的话");
    // Twice is refused; so is a report that is not of a message.
    expect((await proven(owner, "message.hide", { reportId: r1 })).json).toMatchObject({ error: "already_handled" });
    const person = (await reportContent(w.b, { kind: "person", personId: w.c.id })).json.id as string;
    expect((await proven(owner, "message.hide", { reportId: person })).json).toMatchObject({ error: "not_a_message_report" });
    // A removed message cannot be reported again.
    expect((await reportContent(w.a, { kind: "message", conversationId: w.g, seq: Number(seq), attach: true })).status).toBe(404);
  }, 120_000);

  it("neither a recall nor a removal leaves a number behind, and a read half way leaves the lines after it: in the sync, the one chat and the phone's number alike", async () => {
    const owner = await enrolledOwner(app, db);
    const { a, b, g } = await world();
    const direct = (await api(people, b, "GET", "/api/sync")).json.conversations.find((c: { peerId?: string }) => c.peerId === a.id).id as string;
    const agent = await mustCreateAgent(people, b, { model: { source: "site", id: "fast" } });
    for (const id of [direct, g, agent.conversationId]) {
      const own = id === agent.conversationId;
      const line = async () => own
        ? (await db.tx(async (t) => { await lockConversation(t, id); return insertMessage(t, id, agent.id, "text", { text: "行" }, randomUUID()); })).seq
        : Number(await say(a, id, "行"));
      const seqs: number[] = [];
      for (let i = 0; i < 5; i++) seqs.push(await line());
      const unread = async (): Promise<number> => {
        const { json } = await api(people, b, "GET", "/api/sync");
        const entry = json.conversations.find((c: { id: string }) => c.id === id);
        expect((await api(people, b, "GET", `/api/conversations/${id}`)).json).toEqual(entry);
        expect([json.unreadTotal, (await unreadTotal(db, b.id, app.deps.config)).total]).toEqual([entry.unread, entry.unread]);
        return entry.unread;
      };
      const hide = async (seq: number) => {
        const report = await reportContent(b, { kind: "message", conversationId: id, seq, attach: false });
        expect(report.status).toBe(201);
        expect((await proven(owner, "message.hide", { reportId: report.json.id })).status).toBe(200);
      };
      const read = async (seq: number) => expect((await api(people, b, "POST", `/api/conversations/${id}/read`, { seq })).status).toBe(200);
      expect(await unread()).toBe(5);
      await hide(seqs[3]!);
      expect(await unread()).toBe(4);
      // (An Agent's line is nobody's to take back.)
      if (own) await hide(seqs[1]!);
      else expect((await api(people, a, "POST", `/api/conversations/${id}/messages/${seqs[1]}/recall`, {})).status).toBe(200);
      expect(await unread()).toBe(3);
      await read(seqs[2]!);
      expect(await unread()).toBe(1);
      await read(seqs[4]!);
      expect(await unread()).toBe(0);
    }
  });
  it("an Agent answers nothing of a removed message: of two calls it answers the one left, and a reply being written to the only one is never posted", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const agent = await mustCreateAgent(people, w.a, { handle: "helper", model: { source: "site", id: "fast" }, memory: false });
    expect((await api(people, w.a, "POST", `/api/conversations/${w.g}/members`, { principalId: agent.id })).status).toBe(201);
    const remove = async (seq: string) => {
      const report = await reportContent(w.b, { kind: "message", conversationId: w.g, seq: Number(seq), attach: false });
      expect((await proven(owner, "message.hide", { reportId: report.json.id })).status).toBe(200);
    };
    const replies = async () =>
      (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 and kind = 'text' order by seq", [w.g, agent.id])).rows.map((r) => r.text);

    const kept = await say(w.c, w.g, "@helper keepthis");
    await remove(await say(w.c, w.g, "@helper dropthis"));
    gateway.reply("第一个的回答");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const shown = JSON.stringify(gateway.calls.at(-1)?.messages);
    expect([shown.includes("keepthis"), shown.includes("dropthis")]).toEqual([true, false]);
    expect(await replies()).toEqual(["第一个的回答"]);
    expect((await db.query("select status, call_seqs::int[] as calls from agent_runs where agent_id = $1 and conversation_id = $2", [agent.id, w.g])).rows).toEqual([
      { status: "done", calls: [Number(kept)] },
    ]);

    const only = await say(w.c, w.g, "@helper dropthis too");
    const hold = gateway.hang();
    const working = app.agentWorker.runOnce();
    await hold.reached;
    try {
      await remove(only);
    } finally {
      hold.release("第二个的回答");
      await working;
    }
    expect(await replies()).toEqual(["第一个的回答"]);
    // It ends without a failure: no red line, and nothing to press 重试 on.
    expect((await db.query("select status, error from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at, id", [agent.id, w.g])).rows).toEqual([
      { status: "done", error: null },
      { status: "cancelled", error: null },
    ]);
    expect((await api(people, w.a, "GET", `/api/conversations/${w.g}/runs`)).json.runs).toEqual([]);
  }, 120_000);

  it("an Agent's message: its owner is the one told", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const x = (await mustCreateAgent(people, w.c, { handle: `cx${w.tag}` })) as { id: string };
    expect((await api(people, w.c, "POST", `/api/conversations/${w.g}/members`, { principalId: x.id })).status).toBe(201);
    // (An Agent's line, written as its reply would be.)
    const { rows } = await db.query<{ seq: string }>(
      `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', '{"text": "Agent 说错话了"}'::jsonb from c returning seq::text`,
      [w.g, x.id],
    );
    const id = (await reportContent(w.b, { kind: "message", conversationId: w.g, seq: Number(rows[0]!.seq), attach: false })).json.id as string;
    expect((await db.query("select agent_id, person_id from agent_reports where id = $1", [id])).rows[0]).toEqual({ agent_id: x.id, person_id: null });
    expect((await proven(owner, "message.hide", { reportId: id })).status).toBe(200);
    expect((await mails("content_removed")).map((m) => m.recipient)).toEqual([w.c.email]);
  }, 120_000);
});

describe("a removed message leaves every copy (the review of 2026-12-16, BLOCKS 8 and 9)", () => {
  /** A socket of `who`'s, on the people's host. */
  async function socketOf(who: Actor): Promise<TestSocket> {
    const r = await tryConnect(people, { ticket: await issueTicket(people, who), headers: { host: new URL(app.deps.config.appOrigin).host } });
    if (!("socket" in r)) throw new Error(`socket refused: ${r.status}`);
    return r.socket;
  }

  it("every reader connected now is told at once (removed: the conversation and the seq), whatever was delivered before", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const sock = await socketOf(w.a);
    const seq = Number(await say(w.c, w.g, "马上被移除"));
    await sock.next((e) => e.type === "message" && e.message?.seq === seq);
    const id = (await reportContent(w.b, { kind: "message", conversationId: w.g, seq, attach: false })).json.id as string;
    expect((await proven(owner, "message.hide", { reportId: id })).status).toBe(200);
    expect(await sock.next((e) => e.type === "removed")).toEqual({ type: "removed", conversationId: w.g, seq });
  }, 120_000);

  it("its words leave the picture record of it, other Agents' hearsay of it and the flags on it, and the conversation's summaries", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const x = (await mustCreateAgent(people, w.a, { handle: `cy${w.tag}` })) as { id: string };
    expect((await api(people, w.a, "POST", `/api/conversations/${w.g}/members`, { principalId: x.id })).status).toBe(201);
    const seq = Number(await say(w.c, w.g, "画一只猫 WORDS_CANARY"));
    const at = (await db.query<{ at: Date }>("select created_at as at from messages where conversation_id = $1 and seq = $2", [w.g, seq])).rows[0]!.at;
    await db.query(
      `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, state, model, price_version, reserved_micro, subject, closed_at)
       values ($1, $2, $3, $4, $5, 'failed', 'm', 'v', 0, '画一只猫 WORDS_CANARY', now())`,
      [w.a.id, x.id, w.g, seq, w.c.id],
    );
    await db.query("insert into agent_hearsay (agent_id, conversation_id, speaker_id, speaker_name, text, said_at) values ($1, $2, $3, 'cc', '他想要猫 WORDS_CANARY', $4)", [x.id, w.g, w.c.id, at]);
    await db.query("insert into memory_flags (agent_id, conversation_id, seq, kind) values ($1, $2, $3, 'hearsay')", [x.id, w.g, seq]);
    await db.query("insert into conversation_summaries (conversation_id, agent_id, from_seq, upto_seq, text) values ($1, $2, 1, $3, '有人说 WORDS_CANARY')", [w.g, x.id, seq]);
    const id = (await reportContent(w.b, { kind: "message", conversationId: w.g, seq, attach: false })).json.id as string;
    expect((await proven(owner, "message.hide", { reportId: id })).status).toBe(200);
    for (const [table, col] of [["image_generations", "subject"], ["agent_hearsay", "text"], ["conversation_summaries", "text"], ["messages", "body::text"]] as const) {
      const left = (await db.query(`select count(*)::int as n from ${table} where ${col} like '%WORDS_CANARY%'`)).rows[0].n;
      expect([table, left]).toEqual([table, 0]);
    }
    expect((await db.query("select count(*)::int as n from memory_flags where conversation_id = $1 and seq = $2", [w.g, seq])).rows[0].n).toBe(0);
  }, 120_000);
});

describe("the re-review of 2026-12-16 (round 3)", () => {
  async function socketOf(who: Actor): Promise<TestSocket> {
    const r = await tryConnect(people, { ticket: await issueTicket(people, who), headers: { host: new URL(app.deps.config.appOrigin).host } });
    if (!("socket" in r)) throw new Error(`socket refused: ${r.status}`);
    return r.socket;
  }
  /** A message written straight into a conversation (a reply's or a notice's own way in): its id and seq. */
  async function put(conversationId: string, senderId: string, kind: "text" | "system", body: Record<string, unknown>, clientTxn: string | null = null) {
    const { rows } = await db.query<{ id: string; seq: string }>(
      `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body, client_txn) select $1, c.seq, $2, $3, $4::jsonb, $5 from c returning id, seq::text`,
      [conversationId, senderId, kind, JSON.stringify(body), clientTxn],
    );
    return { id: rows[0]!.id, seq: Number(rows[0]!.seq) };
  }

  it("the removed push goes only to members who could see the message (not one who joined after it)", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const seq = Number(await say(w.c, w.g, "之前说的"));
    const late = await signUp(people, `cl${w.tag}`);
    await befriend(people, w.a, late);
    expect((await api(people, w.a, "POST", `/api/conversations/${w.g}/members`, { principalId: late.id })).status).toBe(201);
    const early = await socketOf(w.a);
    const after = await socketOf(late);
    const id = (await reportContent(w.b, { kind: "message", conversationId: w.g, seq, attach: false })).json.id as string;
    expect((await proven(owner, "message.hide", { reportId: id })).status).toBe(200);
    await early.next((e) => e.type === "removed");
    await new Promise((r) => setTimeout(r, 200));
    expect(after.events.some((e) => e.type === "removed")).toBe(false);
  }, 120_000);

  it("a memory notice linked to the removed message loses the line, even with its hearsay and change records gone, and its owner's open page gets it again", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const x = (await mustCreateAgent(people, w.a, { handle: `cz${w.tag}` })) as { id: string; conversationId: string };
    const seq = Number(await say(w.c, w.g, "HEARD_CANARY 一句话"));
    const at = (await db.query<{ at: Date }>("select created_at as at from messages where conversation_id = $1 and seq = $2", [w.g, seq])).rows[0]!.at;
    const notice = await put(x.conversationId, x.id, "system", {
      event: "memory_changed", actorId: x.id, changeId: randomUUID(), lines: ["听说：「cc」在「读书会」里说：HEARD_CANARY 一句话"], vaultLines: [false],
      heard: [{ conversationId: w.g, speakerId: w.c.id, saidAt: at.toISOString() }], pending: false, unlock: false, full: false, status: "applied", text: "记忆已更新",
    });
    const sock = await socketOf(w.a);
    const id = (await reportContent(w.b, { kind: "message", conversationId: w.g, seq, attach: false })).json.id as string;
    expect((await proven(owner, "message.hide", { reportId: id })).status).toBe(200);
    expect(await holding(db, "HEARD_CANARY", "select body as words from messages")).toBe(0);
    const again = await sock.next((e) => e.type === "message" && e.message?.seq === notice.seq && e.message?.conversationId === x.conversationId);
    expect(JSON.stringify(again)).not.toContain("HEARD_CANARY");
  }, 120_000);

  it("an older notice with no per-line link stays as it is, even when its change's record still names the message (never matched by position or name)", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const x = (await mustCreateAgent(people, w.a, { handle: `co${w.tag}` })) as { id: string; conversationId: string };
    const seq = Number(await say(w.c, w.g, "OLD_CANARY 一句话"));
    const at = (await db.query<{ at: Date }>("select created_at as at from messages where conversation_id = $1 and seq = $2", [w.g, seq])).rows[0]!.at;
    const change = (await db.query<{ id: string }>(
      "insert into memory_changes (owner_id, agent_id, conversation_id, status, ops) values ($1, $2, $3, 'applied', $4::jsonb) returning id::text",
      [w.a.id, x.id, x.conversationId, JSON.stringify([{ op: "hearsay_add", hearsayId: randomUUID(), conversationId: w.g, speakerId: w.c.id, speakerName: "cc", text: "OLD_CANARY 一句话", saidAt: at.toISOString(), createdAt: null }])],
    )).rows[0]!.id;
    await put(x.conversationId, x.id, "system", {
      event: "memory_changed", actorId: x.id, changeId: change, lines: ["听说：「cc」在「读书会」里说：OLD_CANARY 一句话"], vaultLines: [false],
      pending: false, unlock: false, full: false, status: "applied", text: "记忆已更新",
    });
    const id = (await reportContent(w.b, { kind: "message", conversationId: w.g, seq, attach: false })).json.id as string;
    expect((await proven(owner, "message.hide", { reportId: id })).status).toBe(200);
    // The change's record (its stable link) loses the words; the unlinked notice is left as it was.
    expect(JSON.stringify((await db.query("select ops from memory_changes where id = $1", [change])).rows[0].ops)).not.toContain("OLD_CANARY");
    expect(await holding(db, "OLD_CANARY", "select body as words from messages where conversation_id = $1", [x.conversationId])).toBe(1);
  }, 120_000);

  it("a summary covering an Agent's reply by the place of the question it answered is dropped with the reply", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const x = (await mustCreateAgent(people, w.a, { handle: `cr${w.tag}` })) as { id: string };
    expect((await api(people, w.a, "POST", `/api/conversations/${w.g}/members`, { principalId: x.id })).status).toBe(201);
    const question = Number(await say(w.c, w.g, "问一句"));
    await say(w.b, w.g, "插一句");
    const run = (await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, lane, caller_id)
       values ('reply', $1, $2, $3, 'done', $4, 'human', 'others', $5) returning id::text`,
      [w.g, x.id, w.a.id, question, w.c.id],
    )).rows[0]!.id;
    const reply = await put(w.g, x.id, "text", { text: "REPLY_CANARY 回答" }, run);
    expect(reply.seq).toBeGreaterThan(question + 1);
    await db.query("insert into conversation_summaries (conversation_id, agent_id, from_seq, upto_seq, text) values ($1, $2, 1, $3, '摘要 REPLY_CANARY')", [w.g, x.id, question]);
    const id = (await reportContent(w.b, { kind: "message", conversationId: w.g, seq: reply.seq, attach: false })).json.id as string;
    expect((await proven(owner, "message.hide", { reportId: id })).status).toBe(200);
    expect((await db.query("select count(*)::int as n from conversation_summaries where conversation_id = $1", [w.g])).rows[0].n).toBe(0);
  }, 120_000);
});

describe("not with a friend: a direct chat's message can be reported as well", () => {
  it("the other side of a direct chat reports a message there", async () => {
    const w = await world();
    const { conversationId } = await befriend(people, w.b, w.stranger);
    const seq = await say(w.stranger, conversationId, "私聊里的骚扰");
    expect((await reportContent(w.b, { kind: "message", conversationId, seq: Number(seq), attach: true })).status).toBe(201);
  }, 120_000);
});
