import { generateKeyPairSync, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createConversationEvents } from "../src/conversations/events.ts";
import { ensureSocial } from "../src/conversations/store.ts";
import type { Db } from "../src/db.ts";
import { storeAskNames } from "../src/errands/deliver.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../src/messages/model.ts";
import { looksLikeProduct, shownName, shownTitle } from "../src/push/alert.ts";
import { createApnsClient, type ApnsClient } from "../src/push/apns.ts";
import { getNotificationDetail } from "../src/push/detail.ts";
import { createNotifier } from "../src/push/notify.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { fakeApns, unbadged, type FakeApns } from "./helpers/apns.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * NOTIF fix round 1 (notif-review-codex.md): what a push says is decided when it is SENT — after the APNs slot is taken, again for every
 * retry — for the account the phone belongs to then, at that account's setting then, of the newest message the push stands for, under
 * the visibility and the blocks then (A, B); a mention as the receiver's app draws it (C); only a person's or an Agent's own message and a
 * real question card named (D); cut by what a person sees (E); a setting that cannot be read says the generic text (F); no sender
 * dressed up as the product (H).
 *
 * The APNs client here has ONE slot: a push held at the fake APNs keeps the next one waiting for it, so that what happens meanwhile can
 * be made to happen.
 */

const fake: { apns?: FakeApns } = {};
let real: ApnsClient | null = null;
const apns: ApnsClient = { send: (n) => real!.send(n), close: async (grace) => real?.close(grace) };
const lines: string[] = [];
const { app, db } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  config: SOCIAL_ON,
  agentWorker: false,
  apns,
  logStream: { write: (l) => void lines.push(l) },
});
const PEM = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
beforeAll(async () => {
  fake.apns = await fakeApns();
  real = createApnsClient({ teamId: "ABCDE12345", keyId: "KEY1234567", keyPem: PEM, topic: "org.haiyo.app", origins: { production: fake.apns.url, sandbox: fake.apns.url }, retryDelaysMs: [5, 10], maxInFlight: 1 });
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
const requests = () => fake.apns!.requests;
type Payload = { aps: { alert: { title: string; body: string } } };
const alertOf = (body: string) => (JSON.parse(body) as Payload).aps.alert;
const to = (token: string) => requests().filter((r) => r.path === `/3/device/${token}`);
const phone = async (who: Actor, token = randomBytes(32).toString("hex")): Promise<string> => {
  expect((await api(app, who, "POST", "/api/push/devices", { token, env: "production" })).status).toBe(200);
  return token;
};
const choose = async (who: Actor, detail: Detail) => expect((await api(app, who, "PATCH", "/api/me", { notificationDetail: detail })).status).toBe(200);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let txn = 0;
/** Posts without waiting for the pushes (a push may be made to wait at APNs). */
const post = async (who: Actor, conv: string, text: string) => {
  const r = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `ns${++txn}` });
  expect(r.status).toBe(201);
  return (r.json as { message: { seq: number } }).message.seq;
};
/** A message of `senderId` stored and announced as a posted one is (any body); the pushes are waited for unless `noWait`. */
async function posted(
  conv: string,
  senderId: string,
  body: Record<string, unknown>,
  o: { kind?: string; clientTxn?: string; replyOf?: string; noWait?: boolean; mentions?: Array<{ id: string; start: number; length: number }> } = {},
): Promise<number> {
  const { rows } = await db.query<MessageRow>(
    `with next as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages as m (conversation_id, seq, sender_id, kind, body, client_txn, errand_reply_of, mentions) select $1, next.seq, $2, $3, $4::jsonb, $5, $6, $7::jsonb from next
     returning ${MESSAGE_COLUMNS}`,
    [conv, senderId, o.kind ?? "text", JSON.stringify(body), o.clientTxn ?? null, o.replyOf ?? null, o.mentions ? JSON.stringify(o.mentions) : null],
  );
  app.deps.conversations.publish({ messages: rows.map(toStored), conversations: [] }, app.log);
  if (!o.noWait) await app.push.idle();
  return Number(rows[0]!.seq);
}
const today = (c: string) => `{"aps":{"alert":{"title":"Haiyo","body":"你有新消息"},"sound":"default","thread-id":"${c}"},"c":"${c}"}`;
const todayRequest = `{"aps":{"alert":{"title":"Haiyo","body":"你有新的申请"},"sound":"default","thread-id":"requests"},"path":"/contacts","c":"00000000-0000-0000-0000-000000000000"}`;

/**
 * The one APNs slot taken: a push to another person's phone, held at the fake APNs until `release` (then answered 200). Every push
 * after it waits for the slot.
 */
async function slotTaken(tag: string): Promise<{ release: () => Promise<void> }> {
  const z = await signUp(app, `ns_slot_z_${tag}`);
  const y = await signUp(app, `ns_slot_y_${tag}`);
  const { conversationId } = await befriend(app, z, y);
  await phone(y);
  await app.push.idle();
  fake.apns!.reset();
  let answer!: (a: { status: number }) => void;
  fake.apns!.answer({ hold: new Promise((resolve) => (answer = resolve)) });
  await post(z, conversationId, "slot");
  await fake.apns!.waitFor(1);
  return {
    release: async () => {
      answer({ status: 200 });
      await app.push.idle();
    },
  };
}
/** Long enough for a push decided now to have reached the APNs client and to be waiting there for the slot. */
const queued = () => wait(300);

test.each(["switch", "hide", "block", "leave", "delete"])("the phone gets no stale preview when things change during avatar conversion (%s)", async (change) => {
  const a = await signUp(app, "ns_switch_a");
  const b = await signUp(app, "ns_switch_b");
  const d = await signUp(app, "ns_switch_d");
  const conversationId = change === "switch" ? (await befriend(app, a, b)).conversationId : await group(app, a, a.id.slice(0, 8), [b, d]);
  await db.query("update principals set avatar_key = $2 where id = $1", [a.id, a.id]);
  await choose(b, "full");
  // Let the app finish before the phone is registered. Only this notifier sees the post with the phone present, and
  // making the link is the last awaited step of the named alert, after the check of the phone that asked for it.
  const seq = await post(a, conversationId, conversationId.slice(0, 8));
  await app.push.idle();
  const token = await phone(b);
  const { rows } = await db.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.seq = $2`, [conversationId, seq]);
  const events = createConversationEvents();
  let changed = false;
  const notifier = createNotifier({
    db, conversations: events, log: app.log, missing: [], malformed: [], links: true, everyMs: 0, read: app.deps.config,
    apns: { send: (n) => real!.send(n), close: async () => {} },
    presence: { hasSocketFor: () => false, probe: async () => false },
    avatars: {
      async url() {
        if (change === "switch") await phone(d, token);
        if (change === "hide") await choose(b, "none");
        if (change === "block") expect((await api(app, b, "PUT", `/api/blocks/${a.id}`)).status).toBe(200);
        if (change === "leave") expect((await api(app, b, "DELETE", `/api/conversations/${conversationId}/members/${b.id}`)).status).toBe(200);
        if (change === "delete") await db.query("delete from messages where conversation_id = $1 and seq = $2", [conversationId, seq]);
        changed = true;
        return null;
      },
    },
  });
  try {
    events.publish({ messages: rows.map(toStored), conversations: [] }, app.log);
    await notifier.idle();
    expect(changed).toBe(true);
    if (change !== "switch") {
      expect(to(token).map((r) => unbadged(r.body) === today(conversationId))).toEqual([true]);
      expect(notifier.flush().unreadDetail ?? 0).toBe(0);
      return;
    }
    // Not even the generic alert: it would still name the first account's conversation.
    expect(to(token)).toHaveLength(0);
    const counted = notifier.flush();
    expect([counted.unreadDetail ?? 0, counted.stale, counted.sent]).toEqual([0, 1, 0]);
  } finally {
    await notifier.close();
  }
});

describe("A — what a push says is decided when it is sent", () => {
  test("a phone signed over to another account while its push waits for a slot: nothing at all, not even the first account's conversation", async () => {
    const a = await signUp(app, "ns_over_a");
    const b = await signUp(app, "ns_over_b");
    const d = await signUp(app, "ns_over_d");
    const { conversationId } = await befriend(app, a, b);
    const token = await phone(b);
    const slot = await slotTaken("over");
    await post(a, conversationId, "CANARY-OVER 晚上见");
    await queued();
    // The phone is now d's: d signed in on it and registered the same token.
    await phone(d, token);
    await slot.release();
    expect(to(token)).toHaveLength(0);
  });

  test("a phone signed out while its push waits: nothing", async () => {
    const a = await signUp(app, "ns_out_a");
    const b = await signUp(app, "ns_out_b");
    const { conversationId } = await befriend(app, a, b);
    const token = await phone(b);
    const slot = await slotTaken("out");
    await post(a, conversationId, "CANARY-OUT");
    await queued();
    expect((await api(app, b, "DELETE", "/api/push/devices/current")).status).toBeLessThan(300);
    await slot.release();
    expect(to(token)).toHaveLength(0);
  });

  test("the setting changed to none before a retry: the retry says the generic text", async () => {
    const a = await signUp(app, "ns_retry_a");
    const b = await signUp(app, "ns_retry_b");
    const { conversationId } = await befriend(app, a, b);
    const token = await phone(b);
    await app.push.idle();
    fake.apns!.reset();
    let answer!: (a: { status: number; reason?: string }) => void;
    fake.apns!.answer({ hold: new Promise((resolve) => (answer = resolve)) });
    await post(a, conversationId, "CANARY-RETRY");
    await fake.apns!.waitFor(1);
    expect(alertOf(to(token)[0]!.body)).toEqual({ title: "ns_retry_a", body: "CANARY-RETRY" });
    await choose(b, "none");
    answer({ status: 500, reason: "InternalServerError" });
    await app.push.idle();
    expect(to(token)).toHaveLength(2);
    expect(unbadged(to(token)[1]!.body)).toBe(today(conversationId));
  });

  test("two messages waiting for a sender slot keep their own words", async () => {
    const a = await signUp(app, "ns_two_a");
    const b = await signUp(app, "ns_two_b");
    const { conversationId } = await befriend(app, a, b);
    const token = await phone(b);
    const slot = await slotTaken("two");
    await post(a, conversationId, "第一条");
    await queued();
    await post(a, conversationId, "第二条");
    await queued();
    await slot.release();
    expect(to(token).map((r) => alertOf(r.body).body).sort().join("") === ["第一条", "第二条"].sort().join("")).toBe(true);
  });

  test("a recall while the push waits for a send slot cancels the banner", async () => {
    const a = await signUp(app, "ns_recall_a");
    const b = await signUp(app, "ns_recall_b");
    const { conversationId } = await befriend(app, a, b);
    const token = await phone(b);
    const slot = await slotTaken("recall");
    const seq = await post(a, conversationId, "recall");
    await queued();
    const result = await api(app, a, "POST", `/api/conversations/${conversationId}/messages/${seq}/recall`, {});
    await slot.release();
    expect(result.status).toBe(200);
    expect(to(token)).toHaveLength(0);
  });

  test("a message deleted before the send: the generic text", async () => {
    const a = await signUp(app, "ns_del_a");
    const b = await signUp(app, "ns_del_b");
    const { conversationId } = await befriend(app, a, b);
    const token = await phone(b);
    const slot = await slotTaken("del");
    const seq = await post(a, conversationId, "CANARY-DELETED");
    await queued();
    await db.query("delete from messages where conversation_id = $1 and seq = $2", [conversationId, seq]);
    await slot.release();
    expect(to(token).map((r) => unbadged(r.body))).toEqual([today(conversationId)]);
  });

  test("a request withdrawn while its push waits: today's sentence", async () => {
    const a = await signUp(app, "ns_wd_a");
    const b = await signUp(app, "ns_wd_b");
    const token = await phone(b);
    const slot = await slotTaken("wd");
    const sent = await api<{ id: string }>(app, a, "POST", "/api/friend-requests", { handle: b.handle });
    expect(sent.status).toBe(201);
    await queued();
    expect((await api(app, a, "POST", `/api/friend-requests/${sent.json.id}/withdraw`)).status).toBeLessThan(300);
    await slot.release();
    expect(to(token).map((r) => unbadged(r.body))).toEqual([todayRequest]);
  });
});

describe("B — a block is read at send time", () => {
  test("the receiver blocks the sender while the push waits: no name and no text", async () => {
    const a = await signUp(app, "ns_blk_a");
    const b = await signUp(app, "ns_blk_b");
    const g = await group(app, a, "CanaryBlockGroup", [b, await signUp(app, "ns_blk_c")]);
    const token = await phone(b);
    const slot = await slotTaken("blk");
    await post(a, g, "CANARY-BLOCK");
    await queued();
    expect((await api(app, b, "PUT", `/api/blocks/${a.id}`)).status).toBe(200);
    await slot.release();
    for (const r of to(token)) expect(unbadged(r.body)).toBe(today(g));
  });

  test("the sender blocks the receiver while the push waits: no name and no text", async () => {
    const a = await signUp(app, "ns_blk2_a");
    const b = await signUp(app, "ns_blk2_b");
    const g = await group(app, a, "CanaryBlockGroup2", [b, await signUp(app, "ns_blk2_c")]);
    const token = await phone(b);
    const slot = await slotTaken("blk2");
    await post(a, g, "CANARY-BLOCK-2");
    await queued();
    expect((await api(app, a, "PUT", `/api/blocks/${b.id}`)).status).toBe(200);
    await slot.release();
    for (const r of to(token)) expect(unbadged(r.body)).toBe(today(g));
  });

  test("a block on the Agent itself (not its owner) in a shared group: its message's push says no name and no text", async () => {
    const owner = await signUp(app, "ns_ablk_o");
    const b = await signUp(app, "ns_ablk_b");
    const agent = (await mustCreateAgent(app, owner, { handle: "nsablkbot", name: "CanaryBlockedBot" })) as { id: string };
    const g = await group(app, owner, "家里", [b, await signUp(app, "ns_ablk_c")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    expect((await api(app, b, "PUT", `/api/blocks/${agent.id}`)).status).toBe(200);
    const token = await phone(b);
    await app.push.idle();
    fake.apns!.reset();
    await posted(g, agent.id, { text: "CANARY-AGENT-BLOCKED" });
    // Who is pushed is as it was (the owner is not blocked); what it says is nothing of the Agent.
    expect(to(token).map((r) => unbadged(r.body))).toEqual([today(g)]);
  });
});

describe("C — a mention as the receiver's app draws it", () => {
  test("a mention of someone outside the conversation is not looked up: the literal text", async () => {
    const a = await signUp(app, "ns_men_a");
    const c = await signUp(app, "ns_men_c");
    const outsider = await signUp(app, "Canary Outsider");
    const g = await group(app, a, "饭搭子", [c, await signUp(app, "ns_men_d")]);
    const token = await phone(c);
    await app.push.idle();
    fake.apns!.reset();
    const typed = `@${outsider.handle}`;
    await posted(g, a.id, { text: `${typed} 你来吗` }, { mentions: [{ id: outsider.id, start: 0, length: typed.length }] });
    expect(to(token).map((r) => alertOf(r.body))).toEqual([{ title: "饭搭子", body: `ns_men_a：${typed} 你来吗` }]);
  });

  test("in an Agent's social conversation (an errand's thread: drawn inert) a mention stays as it was written", async () => {
    const owner = await signUp(app, "ns_smen_o");
    const p = await signUp(app, "Canary Person");
    const x = (await mustCreateAgent(app, owner, { handle: "nssmenbot", name: "阿助" })) as { id: string };
    const s = await db.tx(async (t) => (await ensureSocial(t, p.id, x.id)).conversationId);
    const token = await phone(p);
    await app.push.idle();
    fake.apns!.reset();
    const typed = `@${p.handle}`;
    await posted(s, x.id, { text: `${typed} 你好` }, { mentions: [{ id: p.id, start: 0, length: typed.length }] });
    expect(to(token).map((r) => alertOf(r.body))).toEqual([{ title: "阿助", body: `${typed} 你好` }]);
  });
});

describe("D — only a person's or an Agent's own message, and a real question card, are named", () => {
  /** A person errand of `owner`'s Agent `x` to `p` in S, open, its names stored as asked. */
  async function personErrand(owner: Actor, x: { id: string; conversationId: string }, p: Actor, s: string): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, target_kind)
       values ($1, $2, $3, $3, $4, $5, true, 'open', 'person') returning id`,
      [owner.id, x.id, p.id, x.conversationId, s],
    );
    await storeAskNames(db, rows[0]!.id);
    return rows[0]!.id;
  }

  test("a question card the receiver's wire draws as one: the Agent's name as asked; 「替 {owner} 来问你一件事」 / 「{owner} 想问：…」", async () => {
    const owner = await signUp(app, "Chen Jie");
    const x = (await mustCreateAgent(app, owner, { handle: "nscardbot", name: "阿助" })) as { id: string; conversationId: string };
    for (const d of ["full", "sender"] as const) {
      const p = await signUp(app, `ns_card_p_${d}`);
      const s = await db.tx(async (t) => (await ensureSocial(t, p.id, x.id)).conversationId);
      const token = await phone(p);
      const id = await personErrand(owner, x, p, s);
      // Renamed after it was asked: the card says the names it was asked with, and so does its push.
      await db.query("update principals set display_name = 'Renamed Bot' where id = $1", [x.id]);
      await choose(p, d);
      fake.apns!.reset();
      await posted(s, x.id, { text: "下周六你有空一起吃饭吗？", errand: { id } }, { clientTxn: `errand:${id}:opening`, replyOf: id });
      const expected = d === "full" ? "Chen Jie 想问：下周六你有空一起吃饭吗？" : "替 Chen Jie 来问你一件事";
      expect(to(token).map((r) => alertOf(r.body))).toEqual([{ title: "阿助", body: expected }]);
      await db.query("update principals set display_name = '阿助' where id = $1", [x.id]);
    }
  });

  test("a row with the opening's transaction marker that the wire does not draw as a card is an Agent's message as any", async () => {
    const owner = await signUp(app, "ns_fake_o");
    const p = await signUp(app, "ns_fake_p");
    const x = (await mustCreateAgent(app, owner, { handle: "nsfakebot", name: "阿助" })) as { id: string };
    const s = await db.tx(async (t) => (await ensureSocial(t, p.id, x.id)).conversationId);
    const token = await phone(p);
    await app.push.idle();
    fake.apns!.reset();
    const id = crypto.randomUUID();
    await posted(s, x.id, { text: "随便聊聊", errand: { id } }, { clientTxn: `errand:${id}:opening` });
    expect(to(token).map((r) => alertOf(r.body))).toEqual([{ title: "阿助", body: "随便聊聊" }]);
  });
});

describe("E — cut by what a person sees", () => {
  test("👩‍💻, a flag and a skin tone stay whole; the 120 covers the whole body with its prefix; a long group name is cut at 60", async () => {
    const a = await signUp(app, "ns_cut_a");
    const b = await signUp(app, "ns_cut_b");
    const { conversationId } = await befriend(app, a, b);
    const token = await phone(b);
    await app.push.idle();
    fake.apns!.reset();
    await posted(conversationId, a.id, { text: "👩‍💻 下班了 👍🏽 🇯🇵" });
    expect(alertOf(to(token)[0]!.body)).toEqual({ title: "ns_cut_a", body: "👩‍💻 下班了 👍🏽 🇯🇵" });

    const g = await group(app, a, "g", [b, await signUp(app, "ns_cut_c")]);
    await app.push.idle(); // This phone was registered before the invitation. Finish it before trying the long title.
    await db.query("update conversations set title = $2 where id = $1", [g, "👩‍💻".repeat(100)]);
    fake.apns!.reset();
    await posted(g, a.id, { text: "🇯🇵".repeat(300) });
    const { title, body } = alertOf(to(token)[0]!.body);
    const seg = new Intl.Segmenter("und", { granularity: "grapheme" });
    const graphemes = (s: string) => [...seg.segment(s)].map((x) => x.segment);
    expect(title).toBe(`${"👩‍💻".repeat(60)}…`);
    expect(body.startsWith("ns_cut_a：")).toBe(true);
    expect(body.endsWith("…")).toBe(true);
    // 120 graphemes in all, prefix included, then 「…」; every flag whole.
    expect(graphemes(body.slice(0, -1))).toHaveLength(120);
    expect(body.slice("ns_cut_a：".length, -1)).toBe("🇯🇵".repeat(120 - graphemes("ns_cut_a：").length));
  });

  test("the 4 KB bound: long names and texts of 4-byte characters and long sequences, a mark stacked on one letter", async () => {
    const a = await signUp(app, "ns_kb_a");
    const b = await signUp(app, "ns_kb_b");
    const family = "👨‍👩‍👧‍👦";
    await db.query("update principals set display_name = $2 where id = $1", [a.id, family.repeat(40)]);
    const g = await group(app, a, "g", [b, await signUp(app, "ns_kb_c")]);
    await db.query("update conversations set title = $2 where id = $1", [g, family.repeat(60)]);
    const token = await phone(b);
    await app.push.idle();
    fake.apns!.reset();
    await posted(g, a.id, { text: family.repeat(2000) });
    await posted(g, a.id, { text: "𠀀".repeat(5000) });
    await posted(g, a.id, { text: `a${"́".repeat(5000)}b` });
    expect(to(token)).toHaveLength(3);
    for (const r of to(token)) expect(Buffer.byteLength(r.body, "utf8")).toBeLessThanOrEqual(4096);
  });
});

describe("F — a setting that cannot be read is the generic push, counted", () => {
  test("a missing column (or any error) reading the setting: the generic text, never full; counted, nothing named in the log", async () => {
    const a = await signUp(app, "CanaryUnreadName");
    const b = await signUp(app, "ns_unread_b");
    const { conversationId } = await befriend(app, a, b);
    const token = await phone(b);
    await app.push.idle();
    // Reading the setting fails as a schema without 088 would.
    const missing: Db = {
      ...db,
      query: ((sql: string, params?: unknown[]) =>
        sql.includes("notification_detail") ? Promise.reject(Object.assign(new Error("column does not exist"), { code: "42703" })) : db.query(sql, params as never)) as Db["query"],
    };
    await expect(getNotificationDetail(missing, b.id)).rejects.toMatchObject({ code: "42703" });
    const events = createConversationEvents();
    const logged: string[] = [];
    const log = { info: (o: unknown, m?: string) => void logged.push(JSON.stringify([o, m])), warn: (o: unknown, m?: string) => void logged.push(JSON.stringify([o, m])) };
    // (Its own forwarder: closing this notifier must not close the file's APNs client.)
    const notifier = createNotifier({ db: missing, apns: { send: (n) => real!.send(n), close: async () => {} }, presence: { hasSocketFor: () => false, probe: async () => false }, conversations: events, log: log as never, missing: [], malformed: [], links: true, everyMs: 0, read: app.deps.config });
    fake.apns!.reset();
    // A message stored and announced to this notifier alone (the app's own is not told of it).
    const { rows } = await db.query<MessageRow>(
      `with next as (update conversations set seq = seq + 1 where id = $1 returning seq)
       insert into messages as m (conversation_id, seq, sender_id, kind, body) select $1, next.seq, $2, 'text', '{"text":"CANARY-UNREAD"}'::jsonb from next
       returning ${MESSAGE_COLUMNS}`,
      [conversationId, a.id],
    );
    events.publish({ messages: rows.map(toStored), conversations: [] }, app.log);
    await notifier.idle();
    expect(to(token).map((r) => unbadged(r.body))).toEqual([today(conversationId)]);
    const stats = notifier.flush();
    expect(stats.unreadDetail).toBe(1);
    await notifier.close();
    const all = logged.join("\n");
    for (const secret of ["CanaryUnreadName", "CANARY-UNREAD"]) expect([secret, all.includes(secret)]).toEqual([secret, false]);
  });
});

describe("H — a sender cannot dress up as the product", () => {
  test("a name that is the product's (any case or width), or empty: the title says the handle too; a request keeps the product's title", async () => {
    const b = await signUp(app, "ns_dress_b");
    const token = await phone(b);
    for (const name of ["Haiyo", "ＨＡＩＹＯ", "haiyo ", "   "]) {
      const a = await signUp(app, `ns_dress_${name.trim() === "" ? "blank" : name === "Haiyo" ? "plain" : name === "haiyo " ? "space" : "wide"}`);
      const { conversationId } = await befriend(app, a, b);
      await db.query("update principals set display_name = $2 where id = $1", [a.id, name]);
      await app.push.idle();
      fake.apns!.reset();
      await posted(conversationId, a.id, { text: "你好" });
      const shown = name.trim();
      expect([name, alertOf(to(token)[0]!.body)]).toEqual([name, { title: `${shown}（@${a.handle}）`, body: "你好" }]);
    }
    // A request: the product's name is the title, the asker in the body — with the handle when the asker's name reads as the product's
    // (security review S3-3: one check for every name a push shows).
    const c = await signUp(app, "ns_dress_c");
    const asker = await signUp(app, "ns_dress_asker");
    await db.query("update principals set display_name = 'Haiyo' where id = $1", [asker.id]);
    const tc = await phone(c);
    fake.apns!.reset();
    expect((await api(app, asker, "POST", "/api/friend-requests", { handle: c.handle })).status).toBe(201);
    await app.push.idle();
    expect(to(tc).map((r) => alertOf(r.body))).toEqual([{ title: "Haiyo", body: `Haiyo（@${asker.handle}） 想加你为好友` }]);
  });

  // Security review S3-3: equality was not enough — 「Haiyo 官方」 or a group titled 「Haiyo」 made a push that reads as the product's own.
  test("a name or a group title that holds the product's name anywhere — a word of it, any width or case, look-alike letters, spaced or dotted apart — says whose it is; any other name is as it was", async () => {
    const b = await signUp(app, "ns_word_b");
    const token = await phone(b);
    const cases: Array<[string, boolean]> = [
      ["Haiyo 官方", true],
      ["Haiyo通知", true],
      ["【ＨＡＩＹＯ】安全中心", true],
      ["H.a.i.y.o", true],
      ["H a i y o Team", true],
      // Cyrillic Н, а, і, у, о: letters that look like the Latin ones.
      ["Наіуо", true],
      ["Ha1y0", true],
      // A name of its own that only holds the letters inside a word of its own is as it was (fix round H6).
      ["Shaiyo", false],
      ["小林", false],
      ["Hai yuan", false],
    ];
    let i = 0;
    for (const [name, marked] of cases) {
      const a = await signUp(app, `ns_word_${++i}`);
      const { conversationId } = await befriend(app, a, b);
      await db.query("update principals set display_name = $2 where id = $1", [a.id, name]);
      await app.push.idle();
      fake.apns!.reset();
      await posted(conversationId, a.id, { text: "你好" });
      expect([name, alertOf(to(token)[0]!.body)]).toEqual([name, { title: marked ? `${name}（@${a.handle}）` : name, body: "你好" }]);
    }
    // A group whose title reads as the product's says it is a group; its sender is shown by the same rule.
    const owner = await signUp(app, "ns_word_owner");
    await db.query("update principals set display_name = 'Haiyo 团队' where id = $1", [owner.id]);
    for (const [title, shown] of [
      ["Haiyo", "Haiyo（群）"],
      ["ＨＡＩＹＯ 官方通知", "ＨＡＩＹＯ 官方通知（群）"],
      ["周末读书会", "周末读书会"],
    ]) {
      const g = await group(app, owner, "g", [b, await signUp(app, `ns_word_${++i}`)]);
      await app.push.idle(); // Settle the invitation before counting what the group says.
      await db.query("update conversations set title = $2 where id = $1", [g, title]);
      fake.apns!.reset();
      await posted(g, owner.id, { text: "想加你为好友" });
      expect([title, alertOf(to(token)[0]!.body)]).toEqual([title, { title: shown, body: `Haiyo 团队（@${owner.handle}）：想加你为好友` }]);
    }
  });

  // Content-sec review H6: the product's name is matched as a word of the name as a person reads it (spaces, punctuation, another
  // script and a lower-to-upper case change separate words; a run of words spelled apart counts as one), never inside a word of its own.
  test("the product's name is matched as a word — never inside an ordinary name — a lower-case l stands for I, and a title that ends in 群 is not told so twice", () => {
    for (const name of ["Haiyo", "Haiyo 官方", "Haiyo通知", "官方Haiyo", "【ＨＡＩＹＯ】安全中心", "H.a.i.y.o", "H a i y o Team", "Наіуо", "Ha1y0", "HAlYO", "Hai-Yo", "MyHaiyo", "HaiYo Support", "the haiyo team"]) {
      expect([name, looksLikeProduct(name)]).toEqual([name, true]);
    }
    for (const name of ["Zhai Yong", "Chai Yong", "Hai Yong", "Hai You", "Chaiyo", "Chaiyong", "Ohaiyo", "Haiyore", "Shanghai Young 校友会", "Shanghai Yoga", "Shaiyo", "小林", "Hai yuan"]) {
      expect([name, looksLikeProduct(name)]).toEqual([name, false]);
    }
    expect(shownTitle("Haiyo 测试群")).toBe("Haiyo 测试群");
    expect(shownTitle("Haiyo")).toBe("Haiyo（群）");
    expect(shownName("HAlYO", "x")).toBe("HAlYO（@x）");
  });
});
