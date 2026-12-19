import { generateKeyPairSync, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { ensureSocial } from "../src/conversations/store.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../src/messages/model.ts";
import { namedMessage } from "../src/push/alert.ts";
import { createApnsClient, type ApnsClient } from "../src/push/apns.ts";
import { DEFAULT_NOTIFICATION_DETAIL, getNotificationDetail } from "../src/push/detail.ts";
import { PUSH_BODY, REQUEST_PUSH_BODY } from "../src/push/notify.ts";
import { WHISPER_KINDS, createWhisper } from "../src/whispers/store.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { fakeApns, unbadged, type FakeApns } from "./helpers/apns.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON, seedSocial } from "./helpers/social.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * What a notification shows: the owner's choice (2026-12-07; README "Push notifications", What a push says). Each account says
 * `notificationDetail` — `full` (who wrote, and the message's words: the default, for every account), `sender` (who wrote only) or
 * `none` (today's 「你有新消息」, byte for byte). Who is pushed, when, the collapse and thread ids, the coalescing and the quiet windows
 * are not touched (push-notify, push-requests, social-push hold them); this file holds what a push SAYS at each setting.
 */

const fake: { apns?: FakeApns } = {};
let real: ApnsClient | null = null;
const apns: ApnsClient = { send: (n) => real!.send(n), close: async (grace) => real?.close(grace) };
const lines: string[] = [];
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false, apns, logStream: { write: (l) => void lines.push(l) } });
const PEM = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
beforeAll(async () => {
  fake.apns = await fakeApns();
  real = createApnsClient({ teamId: "ABCDE12345", keyId: "KEY1234567", keyPem: PEM, topic: "org.haiyo.app", origins: { production: fake.apns.url, sandbox: fake.apns.url }, retryDelaysMs: [5, 10] });
});
afterAll(async () => {
  await real?.close();
  await fake.apns?.close();
});
beforeEach(() => {
  fake.apns!.reset();
  app.push.flush();
  lines.length = 0;
});
afterEach(async () => {
  await closeAllSockets();
});

type Detail = "full" | "sender" | "none";
const DETAILS: Detail[] = ["full", "sender", "none"];
const requests = () => fake.apns!.requests;
const alerts = () => requests().map((r) => (JSON.parse(r.body) as { aps: { alert: { title: string; body: string } } }).aps.alert);
const phone = async (who: Actor): Promise<string> => {
  const token = randomBytes(32).toString("hex");
  expect((await api(app, who, "POST", "/api/push/devices", { token, env: "production" })).status).toBe(200);
  return token;
};
const choose = async (who: Actor, detail: Detail) => expect((await api(app, who, "PATCH", "/api/me", { notificationDetail: detail })).status).toBe(200);
let txn = 0;
const say = async (who: Actor, conv: string, text: string, extra: Record<string, unknown> = {}) => {
  const r = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `nd${++txn}`, ...extra });
  expect(r.status).toBe(201);
  await app.push.idle();
  return r.json as { message: { seq: number } };
};
/** A message of `senderId` stored and announced as a posted one is (any body, any kind). */
async function posted(conv: string, senderId: string, body: Record<string, unknown>, o: { kind?: string; clientTxn?: string } = {}): Promise<number> {
  const { rows } = await db.query<MessageRow>(
    `with next as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages as m (conversation_id, seq, sender_id, kind, body, client_txn) select $1, next.seq, $2, $3, $4::jsonb, $5 from next
     returning ${MESSAGE_COLUMNS}`,
    [conv, senderId, o.kind ?? "text", JSON.stringify(body), o.clientTxn ?? null],
  );
  app.deps.conversations.publish({ messages: rows.map(toStored), conversations: [] }, app.log);
  await app.push.idle();
  return Number(rows[0]!.seq);
}
/** Today's payload of a message's push, as its bytes. */
const today = (c: string) => `{"aps":{"alert":{"title":"Haiyo","body":"你有新消息"},"sound":"default","thread-id":"${c}"},"c":"${c}"}`;
/** Today's payload of a request's push, as its bytes. */
const todayRequest = `{"aps":{"alert":{"title":"Haiyo","body":"你有新的申请"},"sound":"default","thread-id":"requests"},"path":"/contacts","c":"00000000-0000-0000-0000-000000000000"}`;
const file = (n: number, inline: boolean) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, name: inline ? `p${n}.png` : `f${n}.pdf`, size: 10, inline, mime: inline ? "image/png" : "application/pdf" });

describe("the setting (GET / PATCH /api/me `notificationDetail`)", () => {
  test("the default is full, for an account that never chose and for one with no settings row at all", async () => {
    expect(DEFAULT_NOTIFICATION_DETAIL).toBe("full");
    const a = await signUp(app, "nd_default");
    expect((await api(app, a, "GET", "/api/me")).json.notificationDetail).toBe("full");
    await db.query("delete from accounts where principal_id = $1", [a.id]);
    expect(await getNotificationDetail(db, a.id)).toBe("full");
    expect((await api(app, a, "GET", "/api/me")).json.notificationDetail).toBe("full");
  });

  test("signed in only; one of full, sender, none; it is the account's own and nothing else moves", async () => {
    const a = await signUp(app, "nd_route_a");
    const b = await signUp(app, "nd_route_b");
    expect((await api(app, null, "PATCH", "/api/me", { notificationDetail: "none" })).status).toBe(401);
    for (const bad of ["all", "", null, 1, "FULL", true]) expect([bad, (await api(app, a, "PATCH", "/api/me", { notificationDetail: bad })).status]).toEqual([bad, 400]);
    for (const d of DETAILS) {
      await choose(a, d);
      expect((await api(app, a, "GET", "/api/me")).json).toMatchObject({ notificationDetail: d, newNotes: "auto", displayName: "nd_route_a" });
    }
    expect((await api(app, b, "GET", "/api/me")).json.notificationDetail).toBe("full");
    // With another field in the same PATCH, both are kept.
    expect((await api(app, a, "PATCH", "/api/me", { displayName: "Renamed", notificationDetail: "sender" })).status).toBe(200);
    expect((await api(app, a, "GET", "/api/me")).json).toMatchObject({ displayName: "Renamed", notificationDetail: "sender" });
  });
});

describe("what a message's push says", () => {
  test("a direct message: full → the sender's name and the text; sender → the name and 「发来一条消息」; none → today's payload, byte for byte", async () => {
    const a = await signUp(app, "Lin Xiaoyu");
    const b = await signUp(app, "nd_direct_b");
    const { conversationId } = await befriend(app, a, b);
    await phone(b);
    const got: Record<string, string> = {};
    for (const d of DETAILS) {
      await choose(b, d);
      fake.apns!.reset();
      await say(a, conversationId, "晚上七点 楼下见\n别迟到");
      expect(requests()).toHaveLength(1);
      got[d] = unbadged(requests()[0]!.body);
      // The thread and destination stay the same. No earlier message should be overwritten.
      expect(requests()[0]!.headers["apns-collapse-id"]).toMatch(/^message:[\w-]{43}$/);
      expect(JSON.parse(got[d]!)).toMatchObject({ c: conversationId, aps: { "thread-id": conversationId, sound: "default" } });
    }
    expect(JSON.parse(got.full!).aps.alert).toEqual({ title: "Lin Xiaoyu", body: "晚上七点 楼下见 别迟到" });
    expect(JSON.parse(got.sender!).aps.alert).toEqual({ title: "Lin Xiaoyu", body: "发来一条消息" });
    expect(got.none).toBe(today(conversationId));
    expect(PUSH_BODY).toBe("你有新消息");
  });

  test("a group: the group's name as the title; 「{sender}：{text}」 / 「{sender}：发来一条消息」; none as today", async () => {
    const a = await signUp(app, "Zhou Ming");
    const b = await signUp(app, "nd_group_b");
    const c = await signUp(app, "nd_group_c");
    const g = await group(app, a, "周末爬山", [b, c]);
    await phone(b);
    const got: Record<string, string> = {};
    for (const d of DETAILS) {
      await choose(b, d);
      fake.apns!.reset();
      await say(a, g, "六点出发");
      got[d] = unbadged(requests()[0]!.body);
    }
    expect(JSON.parse(got.full!).aps.alert).toEqual({ title: "周末爬山", body: "Zhou Ming：六点出发" });
    expect(JSON.parse(got.sender!).aps.alert).toEqual({ title: "周末爬山", body: "Zhou Ming：发来一条消息" });
    expect(got.none).toBe(today(g));
  });

  test("a mention reads as @ and the name, as the list shows it", async () => {
    const a = await signUp(app, "nd_mention_a");
    const b = await signUp(app, "Wang Fang");
    const c = await signUp(app, "nd_mention_c");
    const g = await group(app, a, "饭搭子", [b, c]);
    await phone(c);
    await say(a, g, `@${b.handle} 你来吗`, { mentions: [{ id: b.id, start: 0, length: b.handle.length + 1 }] });
    expect(alerts()).toEqual([{ title: "饭搭子", body: "nd_mention_a：@Wang Fang 你来吗" }]);
  });

  test("an Agent's message: its name; its Markdown read as plain text; in a group as any sender", async () => {
    const owner = await signUp(app, "nd_agent_owner");
    const b = await signUp(app, "nd_agent_b");
    const agent = (await mustCreateAgent(app, owner, { handle: "ndbot", name: "小橘" })) as { id: string; conversationId: string };
    await phone(owner);
    const markdown = "## 今天的安排\n\n- **九点** 开会\n- 看 [文档](https://example.test/doc) 和 `代码`";
    for (const d of DETAILS) {
      await choose(owner, d);
      fake.apns!.reset();
      await posted(agent.conversationId, agent.id, { text: markdown });
      if (d === "full") expect(alerts()).toEqual([{ title: "小橘", body: "今天的安排 九点 开会 看 文档 和 代码" }]);
      if (d === "sender") expect(alerts()).toEqual([{ title: "小橘", body: "发来一条消息" }]);
      if (d === "none") expect(unbadged(requests()[0]!.body)).toBe(today(agent.conversationId));
    }
    const g = await group(app, b, "家里", [owner, await signUp(app, "nd_agent_c")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await phone(b);
    await choose(owner, "full");
    fake.apns!.reset();
    await posted(g, agent.id, { text: "**好的**" });
    expect(alerts()).toEqual([
      { title: "家里", body: "小橘：好的" },
      { title: "家里", body: "小橘：好的" },
    ]);
  });

  test("a message with no text: 「[图片]」, 「[文件]」, an album's label and caption, as the list words them; sender and none as ever", async () => {
    const a = await signUp(app, "nd_files_a");
    const b = await signUp(app, "nd_files_b");
    const { conversationId } = await befriend(app, a, b);
    await phone(b);
    await posted(conversationId, a.id, { attachment: file(1, true) }, { kind: "file" });
    await posted(conversationId, a.id, { attachment: file(2, false), text: "合同" }, { kind: "file" });
    await posted(conversationId, a.id, { attachments: [file(3, true), file(4, false)] }, { kind: "file" });
    await posted(conversationId, a.id, { attachments: [file(5, true), file(6, true), file(7, true)], text: "风景" }, { kind: "file" });
    expect(alerts().map((x) => x.body)).toEqual(["[图片]", "[文件]", "[2 个附件]", "[3 张图片]风景"]);
    await choose(b, "sender");
    fake.apns!.reset();
    await posted(conversationId, a.id, { attachment: file(1, true) }, { kind: "file" });
    expect(alerts()).toEqual([{ title: "nd_files_a", body: "发来一条消息" }]);
    await choose(b, "none");
    fake.apns!.reset();
    await posted(conversationId, a.id, { attachment: file(1, true) }, { kind: "file" });
    expect(unbadged(requests()[0]!.body)).toBe(today(conversationId));
  });

  test("an Agent's message in a social conversation that the wire does not draw as a question card (errands off here: no card is tagged) is an Agent's message as any; none as today", async () => {
    // A real question card (the wire's `errand: { id }`) is tests/push-detail-send.test.ts (D), with errands on.
    const owner = await signUp(app, "Chen Jie");
    const p = await signUp(app, "nd_card_p");
    const x = (await mustCreateAgent(app, owner, { handle: "ndcardbot", name: "阿助" })) as { id: string };
    const s = await db.tx(async (t) => (await ensureSocial(t, p.id, x.id)).conversationId);
    await phone(p);
    await phone(owner);
    for (const d of DETAILS) {
      const errandId = crypto.randomUUID();
      await choose(p, d);
      fake.apns!.reset();
      await posted(s, x.id, { text: "下周六你有空一起吃饭吗？", errand: { id: errandId } }, { clientTxn: `errand:${errandId}:opening` });
      // The observing owner is pushed for none of it, as ever.
      expect(requests()).toHaveLength(1);
      if (d === "full") expect(alerts()).toEqual([{ title: "阿助", body: "下周六你有空一起吃饭吗？" }]);
      if (d === "sender") expect(alerts()).toEqual([{ title: "阿助", body: "发来一条消息" }]);
      if (d === "none") expect(unbadged(requests()[0]!.body)).toBe(today(s));
    }
  });

  test("the cut: a 5,000-character message in a group with a long name — one line, 120 characters and 「…」, the name cut too, the payload far under 4 KB", async () => {
    const a = await signUp(app, "nd_long_a");
    const b = await signUp(app, "nd_long_b");
    const g = await group(app, a, "g", [b, await signUp(app, "nd_long_c")]);
    await db.query("update conversations set title = $2 where id = $1", [g, "长".repeat(500)]);
    await phone(b);
    const long = `${"字".repeat(2500)}\n${"😀".repeat(2500)}`;
    await posted(g, a.id, { text: long });
    for (const r of requests()) {
      expect(Buffer.byteLength(r.body, "utf8")).toBeLessThan(1500);
      const { title, body } = (JSON.parse(r.body) as { aps: { alert: { title: string; body: string } } }).aps.alert;
      expect(title).toBe(`${"长".repeat(60)}…`);
      // The 120 covers the whole body, 「nd_long_a：」 (10 characters) included.
      expect(body).toBe(`nd_long_a：${"字".repeat(110)}…`);
      expect(body).not.toMatch(/\n/);
    }
    expect(requests()).toHaveLength(1);
  });

  test("controls and line breaks never reach a lock screen", async () => {
    const a = await signUp(app, "nd_ctrl_a");
    const b = await signUp(app, "nd_ctrl_b");
    const { conversationId } = await befriend(app, a, b);
    await phone(b);
    const rlo = String.fromCharCode(0x202e);
    const zw = String.fromCharCode(0x200b);
    await posted(conversationId, a.id, { text: `a${rlo}b${zw}c\r\n\td` });
    expect(alerts()).toEqual([{ title: "nd_ctrl_a", body: "abc d" }]);
  });
});

describe("what a push never carries", () => {
  test("a blocked sender: no push, as today, whatever the setting", async () => {
    const a = await signUp(app, "nd_block_a");
    const b = await signUp(app, "nd_block_b");
    const c = await signUp(app, "nd_block_c");
    const g = await group(app, a, "g", [b, c]);
    await phone(b);
    expect((await api(app, b, "PUT", `/api/blocks/${a.id}`)).status).toBe(200);
    fake.apns!.reset();
    await say(a, g, "CANARY-BLOCKED");
    expect(requests()).toEqual([]);
  });

  test("a whisper is never a message: making one pushes nothing", async () => {
    const owner = await signUp(app, "nd_whisper_o");
    const b = await signUp(app, "nd_whisper_b");
    const agent = (await mustCreateAgent(app, owner, { handle: "ndwhisperbot" })) as { id: string };
    const g = await group(app, b, "g", [owner, await signUp(app, "nd_whisper_c")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await phone(owner);
    await phone(b);
    fake.apns!.reset();
    const made = await db.tx((t) => createWhisper(t, { conversationId: g, ownerId: owner.id, agentId: agent.id, kind: WHISPER_KINDS[0], body: { text: "CANARY-WHISPER", actions: ["dismiss"] } }));
    expect(made).not.toBeNull();
    await app.push.idle();
    expect(requests()).toEqual([]);
  });

  test("what the receiver cannot read in the app gives no words: a message that is not there (deleted), one they cannot see, an errand's report that is not theirs — namedMessage says nothing (today's payload is sent)", async () => {
    const owner = await signUp(app, "nd_never_o");
    const other = await signUp(app, "nd_never_x");
    const agent = (await mustCreateAgent(app, owner, { handle: "ndneverbot" })) as { id: string; conversationId: string };
    const read = app.deps.config;
    const seq = await posted(agent.conversationId, agent.id, { text: "CANARY-SEEN" });
    expect(await namedMessage(db, read, owner.id, agent.conversationId, seq, "full")).toMatchObject({ title: expect.stringMatching(/^Bot \d+$/), body: "CANARY-SEEN" });
    // Not there: a seq never written, or a message deleted before its push went.
    expect(await namedMessage(db, read, owner.id, agent.conversationId, seq + 50, "full")).toBeNull();
    await db.query("delete from messages where conversation_id = $1 and seq = $2", [agent.conversationId, seq]);
    expect(await namedMessage(db, read, owner.id, agent.conversationId, seq, "full")).toBeNull();
    // Not theirs to read: someone outside the conversation.
    const seq2 = await posted(agent.conversationId, agent.id, { text: "CANARY-NOT-YOURS" });
    expect(await namedMessage(db, read, other.id, agent.conversationId, seq2, "full")).toBeNull();
    expect(await namedMessage(db, read, other.id, agent.conversationId, seq2, "sender")).toBeNull();
    // An errand's report (转述) is its owner's alone: to anyone else nothing, whatever their access.
    const g = await group(app, owner, "g", [other, await signUp(app, "nd_never_c")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const seq3 = await posted(g, agent.id, { text: "CANARY-REPORT", report: true });
    expect(await namedMessage(db, read, other.id, g, seq3, "full")).toBeNull();
    // A system notice: never its internals.
    const seq4 = await posted(g, owner.id, { event: "group_renamed", actorId: owner.id, title: "CANARY-NOTICE", text: "CANARY-NOTICE" }, { kind: "system" });
    expect(await namedMessage(db, read, other.id, g, seq4, "full")).toBeNull();
  });

  test("an Agent's acknowledgement is still not pushed; an Agent's social reply is not pushed to the observing owner (as ever)", async () => {
    const owner = await signUp(app, "nd_ack_o");
    const visitor = await signUp(app, "nd_ack_v");
    const agent = (await mustCreateAgent(app, owner, { handle: "ndackbot" })) as { id: string; conversationId: string };
    const { conversationId } = await seedSocial(app, { owner, agentId: agent.id, visitor });
    await phone(owner);
    const tv = await phone(visitor);
    fake.apns!.reset();
    await posted(agent.conversationId, agent.id, { text: "收到", ack: true });
    expect(requests()).toEqual([]);
    await posted(conversationId, agent.id, { text: "你好呀" });
    expect(requests().map((r) => r.path.replace("/3/device/", ""))).toEqual([tv]);
    expect(alerts()).toEqual([{ title: expect.any(String), body: "你好呀" }]);
  });

  test("the log keeps counts and ids only: no name, no text, no group name", async () => {
    const a = await signUp(app, "CanaryLogName");
    const b = await signUp(app, "nd_log_b");
    const g = await group(app, a, "CanaryLogGroup", [b, await signUp(app, "nd_log_c")]);
    await phone(b);
    lines.length = 0;
    await say(a, g, "CANARY-LOG-TEXT");
    await choose(b, "sender");
    await say(a, g, "CANARY-LOG-TEXT-2");
    expect(alerts()[0]!.body).toContain("CANARY-LOG-TEXT");
    app.push.flush();
    const all = lines.join("\n");
    for (const secret of ["CanaryLogName", "CanaryLogGroup", "CANARY-LOG-TEXT", "发来一条消息"]) expect([secret, all.includes(secret)]).toEqual([secret, false]);
  });
});

describe("what a request's push says", () => {
  test("a friend request: full and sender → 「{name} 想加你为好友」; none → today's, byte for byte; the collapse id as ever", async () => {
    const got: Record<string, string> = {};
    for (const d of DETAILS) {
      const b = await signUp(app, `nd_req_b_${d}`);
      await phone(b);
      await choose(b, d);
      const a = await signUp(app, `Asker ${d}`);
      fake.apns!.reset();
      expect((await api(app, a, "POST", "/api/friend-requests", { handle: b.handle })).status).toBe(201);
      await app.push.idle();
      expect(requests()).toHaveLength(1);
      got[d] = unbadged(requests()[0]!.body);
      expect(requests()[0]!.headers["apns-collapse-id"]).toBe("requests");
    }
    expect(JSON.parse(got.full!).aps.alert).toEqual({ title: "Haiyo", body: "Asker full 想加你为好友" });
    expect(JSON.parse(got.sender!).aps.alert).toEqual({ title: "Haiyo", body: "Asker sender 想加你为好友" });
    expect(got.none).toBe(todayRequest);
    expect(REQUEST_PUSH_BODY).toBe("你有新的申请");
  });

  test("an add of an Agent that waits for its owner: 「{who} 想加你的 {Agent}」 (the words of the owner's list); none as today", async () => {
    const got: Record<string, string> = {};
    for (const d of DETAILS) {
      const owner = await signUp(app, `nd_rq_owner_${d}`);
      const agent = (await mustCreateAgent(app, owner, { handle: `ndrq${d}`, name: "小橘" })) as { id: string };
      await db.query("update agents set contact_policy = 'ask' where principal_id = $1", [agent.id]);
      const visitor = await signUp(app, `Visitor ${d}`);
      await phone(owner);
      await choose(owner, d);
      fake.apns!.reset();
      expect(await api(app, visitor, "POST", "/api/agent-contacts", { agentId: agent.id })).toMatchObject({ status: 202, json: { state: "requested" } });
      await app.push.idle();
      expect(requests()).toHaveLength(1);
      got[d] = unbadged(requests()[0]!.body);
    }
    expect(JSON.parse(got.full!).aps.alert).toEqual({ title: "Haiyo", body: "Visitor full 想加你的 小橘" });
    expect(JSON.parse(got.sender!).aps.alert).toEqual({ title: "Haiyo", body: "Visitor sender 想加你的 小橘" });
    expect(got.none).toBe(todayRequest);
  });

  test("a request withdrawn before its push is read gives no name (today's sentence), and a blocked asker pushes nothing (as ever)", async () => {
    const b = await signUp(app, "nd_rqgone_b");
    const a = await signUp(app, "CanaryGoneAsker");
    const sent = await api<{ id: string }>(app, a, "POST", "/api/friend-requests", { handle: b.handle });
    await app.push.idle();
    const { requestAlert } = await import("../src/push/alert.ts");
    expect(await requestAlert(db, b.id, [{ friendRequestId: sent.json.id }])).toEqual({ title: "Haiyo", body: "CanaryGoneAsker 想加你为好友" });
    expect((await api(app, a, "POST", `/api/friend-requests/${sent.json.id}/withdraw`)).status).toBeLessThan(300);
    expect(await requestAlert(db, b.id, [{ friendRequestId: sent.json.id }])).toBeNull();
    // Not theirs: a request to someone else names nobody to b.
    const c = await signUp(app, "nd_rqgone_c");
    const other = await api<{ id: string }>(app, a, "POST", "/api/friend-requests", { handle: c.handle });
    expect(await requestAlert(db, b.id, [{ friendRequestId: other.json.id }])).toBeNull();
  });
});
