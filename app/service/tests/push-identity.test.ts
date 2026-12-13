import { generateKeyPairSync, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { ensureSocial } from "../src/conversations/store.ts";
import { storeAskNames } from "../src/errands/deliver.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../src/messages/model.ts";
import { createApnsClient, type ApnsClient } from "../src/push/apns.ts";
import { namedPayload, type Identity } from "../src/push/notify.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { fakeApns, unbadged, type FakeApns } from "./helpers/apns.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { plainPng, pngClaiming, pngOf, webpOf } from "./helpers/images.ts";
import sharp from "sharp";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * NOTIF-AV: the identity fields of a NAMED push, for the iOS app's communication notifications (the contract agreed with the app):
 * `from` {id, name, avatar?}, `group` {name, members, avatar?}, `mention`, and `aps.mutable-content: 1` — exactly when the alert names its
 * sender (the setting `full` or `sender` now, the message readable now, no block), rebuilt for every attempt. A generic push carries none
 * of it: byte for byte what it was before. An avatar is a signed link on the site's own origin (push/avatar-link.ts), only for a custom
 * picture the link can serve.
 */

const ORIGIN = "https://haiyo.example";
const fake: { apns?: FakeApns } = {};
let real: ApnsClient | null = null;
const apns: ApnsClient = { send: (n) => real!.send(n), close: async (grace) => real?.close(grace) };
const lines: string[] = [];
const { app, db } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  config: { ...SOCIAL_ON, appOrigin: ORIGIN },
  agentWorker: false,
  apns,
  logStream: { write: (l) => void lines.push(l) },
});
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
type Payload = {
  aps: { alert: { title: string; body: string }; sound: string; "thread-id": string; "mutable-content"?: number };
  c: string;
  from?: { id: string; name: string; avatar?: string };
  group?: { name: string; avatar?: string; members: number };
  mention?: boolean;
};
const requests = () => fake.apns!.requests;
const to = (token: string) => requests().filter((r) => r.path === `/3/device/${token}`);
const parsed = (token: string): Payload[] => to(token).map((r) => JSON.parse(unbadged(r.body)) as Payload);
const phone = async (who: Actor, token = randomBytes(32).toString("hex")): Promise<string> => {
  expect((await api(app, who, "POST", "/api/push/devices", { token, env: "production" })).status).toBe(200);
  return token;
};
const choose = async (who: Actor, detail: Detail) => expect((await api(app, who, "PATCH", "/api/me", { notificationDetail: detail })).status).toBe(200);
/** A picture that decodes (helpers/agents.ts `PNG` is a header only: the link now converts what it serves, NOTIF-AV2). */
const PNG = await plainPng(8, 8);
const putAvatar = async (who: Actor, url: string, body: Buffer = PNG) =>
  expect((await app.inject({ method: "PUT", url, headers: { cookie: who.cookie, "content-type": "image/png" }, payload: body })).statusCode).toBe(200);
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
/** A signed avatar link of `kind` for `id`, as the contract has it: https, the site's origin, opaque ids and an expiry only. */
const LINK = (kind: "p" | "g", id: string) => new RegExp(`^${ORIGIN}/api/push/avatar/${kind}/${id}/(\\d+)/([A-Za-z0-9_-]{43})$`);
const fetchLink = (url: string) => app.inject({ method: "GET", url: url.slice(ORIGIN.length) });
const seg = new Intl.Segmenter("und", { granularity: "grapheme" });
const graphemes = (s: string) => [...seg.segment(s)].map((x) => x.segment);

describe("a direct chat", () => {
  test("full and sender: `from` with the sender's id and the alert's name, its avatar a signed link that serves the picture without a cookie, valid 48 hours or more; mutable-content", async () => {
    const a = await signUp(app, "Lin Xiaoyu");
    const b = await signUp(app, "na_direct_b");
    const { conversationId } = await befriend(app, a, b);
    await putAvatar(a, "/api/me/avatar");
    const token = await phone(b);
    for (const d of ["full", "sender"] as const) {
      await choose(b, d);
      fake.apns!.reset();
      const before = Math.floor(Date.now() / 1000);
      await posted(conversationId, a.id, { text: "晚上七点 楼下见" });
      const [p] = parsed(token);
      expect(p!.aps).toEqual({ alert: { title: "Lin Xiaoyu", body: d === "full" ? "晚上七点 楼下见" : "发来一条消息" }, sound: "default", "thread-id": conversationId, "mutable-content": 1 });
      expect(p!.c).toBe(conversationId);
      expect(Object.keys(p!).sort()).toEqual(["aps", "c", "from"]);
      expect(p!.from).toEqual({ id: a.id, name: "Lin Xiaoyu", avatar: expect.stringMatching(LINK("p", a.id)) });
      const exp = Number(LINK("p", a.id).exec(p!.from!.avatar!)![1]);
      expect(exp - before).toBeGreaterThanOrEqual(48 * 3600);
      const got = await fetchLink(p!.from!.avatar!);
      expect(got.statusCode).toBe(200);
      expect(got.headers["content-type"]).toBe("image/jpeg");
      expect((await sharp(got.rawPayload).metadata()).format).toBe("jpeg");
    }
  });

  test("no custom picture: `from` without `avatar` (never a generated one)", async () => {
    const a = await signUp(app, "na_noav_a");
    const b = await signUp(app, "na_noav_b");
    const { conversationId } = await befriend(app, a, b);
    const token = await phone(b);
    await choose(b, "sender");
    await app.push.idle();
    fake.apns!.reset();
    await posted(conversationId, a.id, { text: "hi" });
    expect(parsed(token)[0]!.from).toEqual({ id: a.id, name: "na_noav_a" });
    expect(parsed(token)[0]!.aps["mutable-content"]).toBe(1);
  });

  test("NOTIF-AV2: a WebP, a large or a non-square picture carries `avatar` (the link converts it); one that cannot be decoded gives none", async () => {
    const a = await signUp(app, "na_big_a");
    const b = await signUp(app, "na_big_b");
    const { conversationId } = await befriend(app, a, b);
    const token = await phone(b);
    await app.push.idle();
    const webp = await sharp({ create: { width: 512, height: 512, channels: 3, background: "#20a040" } }).webp().toBuffer();
    for (const picture of [webp, await plainPng(1024, 1024), await plainPng(512, 300)]) {
      await putAvatar(a, "/api/me/avatar", picture);
      fake.apns!.reset();
      await posted(conversationId, a.id, { text: "hi" });
      const [p] = parsed(token);
      expect(Object.keys(p!.from!).sort()).toEqual(["avatar", "id", "name"]);
      expect(p!.from!.avatar).toMatch(LINK("p", a.id));
      const got = await fetchLink(p!.from!.avatar!);
      expect([got.statusCode, got.headers["content-type"]]).toEqual([200, "image/jpeg"]);
    }
    // Only a header, no pixels (corrupt), or more pixels than the limit: no `avatar` — never a link that would fail.
    for (const picture of [pngOf(512, 512), webpOf(512, 512), pngClaiming(10_000, 5_000)]) {
      await putAvatar(a, "/api/me/avatar", picture);
      fake.apns!.reset();
      await posted(conversationId, a.id, { text: "hi" });
      expect(parsed(token)[0]!.from).toEqual({ id: a.id, name: "na_big_a" });
    }
  });
});

describe("a group", () => {
  test("`group` with the alert's group name, the member count and its custom picture; the body's 「{sender}：」 is exactly `from.name`; `mention` only for the one mentioned", async () => {
    const a = await signUp(app, "Zhou Ming");
    const b = await signUp(app, "na_group_b");
    const c = await signUp(app, "na_group_c");
    const g = await group(app, a, "周末爬山", [b, c]);
    await putAvatar(a, "/api/me/avatar");
    await putAvatar(a, `/api/conversations/${g}/avatar`);
    const tb = await phone(b);
    const tc = await phone(c);
    for (const d of ["full", "sender"] as const) {
      await choose(b, d);
      await choose(c, d);
      fake.apns!.reset();
      const typed = `@${b.handle}`;
      await posted(g, a.id, { text: `${typed} 六点出发` }, { mentions: [{ id: b.id, start: 0, length: typed.length }] });
      const pb = parsed(tb)[0]!;
      const pc = parsed(tc)[0]!;
      expect(pb.aps.alert.title).toBe("周末爬山");
      expect(pb.aps.alert.body).toBe(d === "full" ? "Zhou Ming：@na_group_b 六点出发" : "Zhou Ming：发来一条消息");
      expect(pb.aps["mutable-content"]).toBe(1);
      expect(pb.from).toEqual({ id: a.id, name: "Zhou Ming", avatar: expect.stringMatching(LINK("p", a.id)) });
      expect(pb.group).toEqual({ name: "周末爬山", members: 3, avatar: expect.stringMatching(LINK("g", g)) });
      expect(pb.aps.alert.body.startsWith(`${pb.from!.name}：`)).toBe(true);
      expect(pb.mention).toBe(true);
      expect(pc).not.toHaveProperty("mention");
      expect(pc.group).toEqual(pb.group);
      const got = await fetchLink(pb.group!.avatar!);
      expect([got.statusCode, got.headers["content-type"]]).toEqual([200, "image/jpeg"]);
    }
  });

  test("a group without a picture: no `group.avatar`; an Agent writing there: `from` is the Agent, its own picture", async () => {
    const owner = await signUp(app, "na_agent_o");
    const b = await signUp(app, "na_agent_b");
    const agent = (await mustCreateAgent(app, owner, { handle: "naagentbot", name: "小橘" })) as { id: string };
    await putAvatar(owner, `/api/agents/${agent.id}/avatar`);
    const g = await group(app, owner, "家里", [b, await signUp(app, "na_agent_c")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const token = await phone(b);
    await app.push.idle();
    fake.apns!.reset();
    await posted(g, agent.id, { text: "好的" });
    const p = parsed(token)[0]!;
    expect(p.aps.alert).toEqual({ title: "家里", body: "小橘：好的" });
    expect(p.from).toEqual({ id: agent.id, name: "小橘", avatar: expect.stringMatching(LINK("p", agent.id)) });
    expect(p.group).toEqual({ name: "家里", members: 4 });
  });

  test("the name prefix is `from.name` after the grapheme cut too", async () => {
    const a = await signUp(app, "na_cut_a");
    const b = await signUp(app, "na_cut_b");
    const family = "👨‍👩‍👧‍👦";
    await db.query("update principals set display_name = $2 where id = $1", [a.id, `${"👩‍💻".repeat(50)}`]);
    const g = await group(app, a, "g", [b, await signUp(app, "na_cut_c")]);
    await db.query("update conversations set title = $2 where id = $1", [g, family.repeat(200)]);
    const token = await phone(b);
    await app.push.idle();
    fake.apns!.reset();
    await posted(g, a.id, { text: "好" });
    const p = parsed(token)[0]!;
    // Cut by the name's own bounds (40 characters, 400 bytes: 36 of these 11-byte sequences), whole sequences only.
    expect(p.from!.name).toBe(`${"👩‍💻".repeat(36)}…`);
    expect(graphemes(p.from!.name).length).toBeLessThanOrEqual(64);
    expect(p.aps.alert.body).toBe(`${p.from!.name}：好`);
    expect(graphemes(p.group!.name).length).toBeLessThanOrEqual(101);
    expect(p.group!.name).toBe(p.aps.alert.title);
  });

  test("group alerts count speaking seats only and treat an agent_groups group as a group with active mentions", async () => {
    const a = await signUp(app, "na_seat_a");
    const b = await signUp(app, "na_seat_b");
    const c = await signUp(app, "na_seat_c");
    const g = await group(app, a, "混合群", [b, c]);
    // Make c a watching owner (observer): only a and b hold speaking seats.
    await db.query("update memberships set role = 'observer', seat_version = 2 where conversation_id = $1 and principal_id = $2", [g, c.id]);
    const tb = await phone(b);
    await app.push.idle();
    fake.apns!.reset();
    await posted(g, a.id, { text: "先测普通群" });
    expect(parsed(tb)[0]!.group).toEqual({ name: "混合群", members: 2 });

    // Exercise the stored agent_groups shape (type agent_social with an agent_groups row) and a mention to speaker b.
    await db.query("update conversations set type = 'agent_social' where id = $1", [g]);
    await db.query("insert into agent_groups (conversation_id) values ($1)", [g]);
    fake.apns!.reset();
    const typed = `@${b.handle}`;
    await posted(g, a.id, { text: `${typed} 看这个` }, { mentions: [{ id: b.id, start: 0, length: typed.length }] });
    const p = parsed(tb)[0]!;
    expect(p.aps.alert).toEqual({ title: "混合群", body: "na_seat_a：@na_seat_b 看这个" });
    expect(p.group).toEqual({ name: "混合群", members: 2 });
    expect(p.mention).toBe(true);
  });
});

describe("a question card (an errand to a person)", () => {
  test("`from` is the asking Agent, its name as the card says it", async () => {
    const owner = await signUp(app, "Chen Jie");
    const x = (await mustCreateAgent(app, owner, { handle: "nacardbot", name: "阿助" })) as { id: string; conversationId: string };
    await putAvatar(owner, `/api/agents/${x.id}/avatar`);
    for (const d of ["full", "sender"] as const) {
      const p = await signUp(app, `na_card_p_${d}`);
      const s = await db.tx(async (t) => (await ensureSocial(t, p.id, x.id)).conversationId);
      const token = await phone(p);
      const { rows } = await db.query<{ id: string }>(
        `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, target_kind)
         values ($1, $2, $3, $3, $4, $5, true, 'open', 'person') returning id`,
        [owner.id, x.id, p.id, x.conversationId, s],
      );
      const id = rows[0]!.id;
      await storeAskNames(db, id);
      await choose(p, d);
      fake.apns!.reset();
      await posted(s, x.id, { text: "下周六你有空一起吃饭吗？", errand: { id } }, { clientTxn: `errand:${id}:opening`, replyOf: id });
      const got = parsed(token)[0]!;
      expect(got.aps.alert).toEqual({ title: "阿助", body: d === "full" ? "Chen Jie 想问：下周六你有空一起吃饭吗？" : "替 Chen Jie 来问你一件事" });
      expect(got.from).toEqual({ id: x.id, name: "阿助", avatar: expect.stringMatching(LINK("p", x.id)) });
      expect(got).not.toHaveProperty("group");
      expect(got).not.toHaveProperty("mention");
    }
  });
});

describe("a generic push is byte for byte what it was", () => {
  test("none, a deleted message, a block, a system card, a request: no new field, no mutable-content", async () => {
    const a = await signUp(app, "na_gen_a");
    const b = await signUp(app, "na_gen_b");
    const c = await signUp(app, "na_gen_c");
    await putAvatar(a, "/api/me/avatar");
    const { conversationId } = await befriend(app, a, b);
    const g = await group(app, a, "GenGroup", [b, c]);
    await putAvatar(a, `/api/conversations/${g}/avatar`);
    const token = await phone(b);
    await app.push.idle();
    // none
    await choose(b, "none");
    fake.apns!.reset();
    const typed = `@${b.handle}`;
    await posted(g, a.id, { text: `${typed} hi` }, { mentions: [{ id: b.id, start: 0, length: typed.length }] });
    expect(to(token).map((r) => unbadged(r.body))).toEqual([today(g)]);
    await choose(b, "full");
    // a system card
    fake.apns!.reset();
    await posted(conversationId, a.id, { text: "notice" }, { kind: "system" });
    expect(to(token).map((r) => unbadged(r.body))).toEqual([]); // (a system notice is not pushed at all)
    // a message gone before a retry (the first attempt named it; the retry is the fallback): the generic bytes
    fake.apns!.reset();
    let answer!: (x: { status: number; reason?: string }) => void;
    fake.apns!.answer({ hold: new Promise((resolve) => (answer = resolve)) });
    const seq = await posted(conversationId, a.id, { text: "gone" }, { noWait: true });
    await fake.apns!.waitFor(1);
    expect(parsed(token)[0]!.from).toBeDefined();
    await db.query("delete from messages where conversation_id = $1 and seq = $2", [conversationId, seq]);
    answer({ status: 500, reason: "InternalServerError" });
    await app.push.idle();
    expect(unbadged(to(token)[1]!.body)).toBe(today(conversationId));
    // a block standing at a retry
    fake.apns!.reset();
    fake.apns!.answer({ hold: new Promise((resolve) => (answer = resolve)) });
    await posted(g, a.id, { text: "blocked" }, { noWait: true });
    await fake.apns!.waitFor(1);
    expect(parsed(token)[0]!.group).toBeDefined();
    expect((await api(app, b, "PUT", `/api/blocks/${a.id}`)).status).toBe(200);
    answer({ status: 500, reason: "InternalServerError" });
    await app.push.idle();
    expect(unbadged(to(token)[1]!.body)).toBe(today(g));
    // a request (at full: named in its alert, but no identity field)
    const asker = await signUp(app, "na_gen_asker");
    await putAvatar(asker, "/api/me/avatar");
    fake.apns!.reset();
    expect((await api(app, asker, "POST", "/api/friend-requests", { handle: b.handle })).status).toBe(201);
    await app.push.idle();
    expect(to(token).map((r) => unbadged(r.body))).toEqual([`{"aps":{"alert":{"title":"Haiyo","body":"na_gen_asker 想加你为好友"},"sound":"default","thread-id":"requests"},"path":"/contacts","c":"00000000-0000-0000-0000-000000000000"}`]);
  });

  test("a block on the Agent in a shared group: the generic bytes", async () => {
    const owner = await signUp(app, "na_ablk_o");
    const b = await signUp(app, "na_ablk_b");
    const agent = (await mustCreateAgent(app, owner, { handle: "naablkbot", name: "Blocked" })) as { id: string };
    await putAvatar(owner, `/api/agents/${agent.id}/avatar`);
    const g = await group(app, owner, "家里", [b, await signUp(app, "na_ablk_c")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    expect((await api(app, b, "PUT", `/api/blocks/${agent.id}`)).status).toBe(200);
    const token = await phone(b);
    await app.push.idle();
    fake.apns!.reset();
    await posted(g, agent.id, { text: "x" });
    expect(to(token).map((r) => unbadged(r.body))).toEqual([today(g)]);
  });

  test("a system message passed off as an errand without a delivery to its owner sends nothing", async () => {
    const a = await signUp(app, "na_card_sys");
    const b = await signUp(app, "na_card_sys_b");
    const { conversationId } = await befriend(app, a, b);
    const token = await phone(b);
    await app.push.idle();
    fake.apns!.reset();
    const seq = await posted(conversationId, a.id, { text: "card" }, { kind: "system", noWait: true });
    app.push.errandReceived({ conversationId, ownerId: b.id, seq });
    await app.push.idle();
    expect(to(token).length).toBe(0);
  });
});

describe("retries rebuild the fields", () => {
  test("the avatar replaced between attempts: the retry carries the new link; the setting changed to none: the generic bytes", async () => {
    const a = await signUp(app, "na_retry_a");
    const b = await signUp(app, "na_retry_b");
    const { conversationId } = await befriend(app, a, b);
    await putAvatar(a, "/api/me/avatar");
    const token = await phone(b);
    await app.push.idle();

    fake.apns!.reset();
    let answer!: (x: { status: number; reason?: string }) => void;
    fake.apns!.answer({ hold: new Promise((resolve) => (answer = resolve)) });
    await posted(conversationId, a.id, { text: "one" }, { noWait: true });
    await fake.apns!.waitFor(1);
    const first = parsed(token)[0]!.from!.avatar!;
    await putAvatar(a, "/api/me/avatar", await plainPng(64, 64));
    answer({ status: 500, reason: "InternalServerError" });
    await app.push.idle();
    const second = parsed(token)[1]!.from!.avatar!;
    expect(second).toMatch(LINK("p", a.id));
    expect(second).not.toBe(first);
    expect((await fetchLink(first)).statusCode).toBe(404);
    expect((await fetchLink(second)).statusCode).toBe(200);

    fake.apns!.reset();
    fake.apns!.answer({ hold: new Promise((resolve) => (answer = resolve)) });
    await posted(conversationId, a.id, { text: "two" }, { noWait: true });
    await fake.apns!.waitFor(1);
    expect(parsed(token)[0]!.from).toBeDefined();
    await choose(b, "none");
    answer({ status: 500, reason: "InternalServerError" });
    await app.push.idle();
    expect(unbadged(to(token)[1]!.body)).toBe(today(conversationId));
  });
});

describe("the 4 KB ladder", () => {
  const family = "👨‍👩‍👧‍👦";
  const link = (kind: string) => `${ORIGIN}/api/push/avatar/${kind}/00000000-0000-4000-8000-000000000001/1999999999/${"A".repeat(43)}`;
  const identity = (o: { name: string; group: string | null; fromAvatar: boolean; groupAvatar: boolean }): Identity => ({
    from: { id: "00000000-0000-4000-8000-000000000001", name: o.name, avatar: o.fromAvatar ? link("p") : null },
    group: o.group === null ? null : { name: o.group, members: 12, avatar: o.groupAvatar ? link("g") : null },
    mention: true,
  });
  const c = "00000000-0000-4000-8000-0000000000cc";
  const bytes = (s: string) => Buffer.byteLength(s, "utf8");

  test("everything fits: every field there", () => {
    const p = JSON.parse(namedPayload(c, { title: "g", body: "a：hi", prefix: "a：" }, identity({ name: "a", group: "g", fromAvatar: true, groupAvatar: true }))) as Payload;
    expect(p).toEqual({
      aps: { alert: { title: "g", body: "a：hi" }, sound: "default", "thread-id": c, "mutable-content": 1 },
      c,
      from: { id: "00000000-0000-4000-8000-000000000001", name: "a", avatar: link("p") },
      group: { name: "g", avatar: link("g"), members: 12 },
      mention: true,
    });
  });

  test("too long: group.avatar goes first, then from.avatar, then the body is cut (its prefix kept whole) — never over 4096 bytes, always valid JSON", async () => {
    const name = family.repeat(16); // 400 bytes
    const title = family.repeat(32); // 800 bytes
    const prefix = `${name}：`;
    const text = (n: number) => "𠀀".repeat(n); // 4 bytes a character
    const at = (n: number) => namedPayload(c, { title, body: `${prefix}${text(n)}`, prefix }, identity({ name, group: title, fromAvatar: true, groupAvatar: true }));
    // Find the body lengths at which each rung is taken.
    const rungs = new Set<string>();
    for (let n = 0; n <= 500; n += 5) {
      const out = at(n);
      expect(bytes(out)).toBeLessThanOrEqual(4096);
      const p = JSON.parse(out) as Payload;
      expect(p.from!.name).toBe(name);
      expect(p.aps.alert.body.startsWith(prefix)).toBe(true);
      expect(p.aps["mutable-content"]).toBe(1);
      const rung = `${p.group!.avatar ? "G" : "-"}${p.from!.avatar ? "F" : "-"}${p.aps.alert.body === `${prefix}${text(n)}` ? "B" : "-"}`;
      rungs.add(rung);
      // The order: from.avatar is never dropped while group.avatar stays; the body is never cut while an avatar stays.
      expect(["GFB", "-FB", "--B", "---"]).toContain(rung);
      if (rung === "---") expect(p.aps.alert.body.endsWith("…")).toBe(true);
    }
    expect([...rungs]).toEqual(["GFB", "-FB", "--B", "---"]);
  });

  test("end to end: the longest names, both avatars and a full body of 4-byte characters stay under 4 KB", async () => {
    const a = await signUp(app, "na_kb_a");
    const b = await signUp(app, "na_kb_b");
    await putAvatar(a, "/api/me/avatar");
    await db.query("update principals set display_name = $2 where id = $1", [a.id, family.repeat(40)]);
    const g = await group(app, a, "g", [b, await signUp(app, "na_kb_c")]);
    await putAvatar(a, `/api/conversations/${g}/avatar`);
    await db.query("update conversations set title = $2 where id = $1", [g, family.repeat(60)]);
    const token = await phone(b);
    await app.push.idle();
    fake.apns!.reset();
    await posted(g, a.id, { text: family.repeat(2000) });
    await posted(g, a.id, { text: "𠀀".repeat(5000) });
    expect(to(token)).toHaveLength(2);
    for (const r of to(token)) {
      expect(Buffer.byteLength(r.body, "utf8")).toBeLessThanOrEqual(4096);
      const p = JSON.parse(r.body) as Payload;
      expect(p.aps.alert.body.startsWith(`${p.from!.name}：`)).toBe(true);
      expect(p.group!.members).toBe(3);
    }
  });
});

describe("nothing new is logged", () => {
  test("no name, no link, no body in the log", async () => {
    const a = await signUp(app, "CanaryLogName");
    const b = await signUp(app, "na_log_b");
    const { conversationId } = await befriend(app, a, b);
    await putAvatar(a, "/api/me/avatar");
    const token = await phone(b);
    await app.push.idle();
    fake.apns!.reset();
    lines.length = 0;
    await posted(conversationId, a.id, { text: "CANARY-LOG-BODY" });
    const url = parsed(token)[0]!.from!.avatar!;
    await fetchLink(url);
    app.push.flush();
    const all = lines.join("\n");
    const sig = url.split("/").pop()!;
    for (const secret of ["CanaryLogName", "CANARY-LOG-BODY", sig]) expect([secret, all.includes(secret)]).toEqual([secret, false]);
  });
});

