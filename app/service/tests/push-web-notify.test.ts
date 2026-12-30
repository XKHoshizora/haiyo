import { generateKeyPairSync, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createConversationEvents } from "../src/conversations/events.ts";
import { deliver } from "../src/errands/deliver.ts";
import { addDelivery } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { createApnsClient, type ApnsClient } from "../src/push/apns.ts";
import { BADGE_DEBOUNCE_MS, createNotifier, PRESENCE_PROBE_MS, REQUEST_QUIET_MS } from "../src/push/notify.ts";
import { createWebPush, type BrowserNotice, type WebPush } from "../src/push/web.ts";
import { api, befriend, cookieHeaderFrom, group, signIn, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { fakeApns, unbadged, type FakeApns } from "./helpers/apns.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { shownByWorker } from "./helpers/service-worker.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { fakePushService, testBrowser, type FakePushService, type TestBrowser } from "./helpers/web-push.ts";
import { APP_ORIGIN, closeAllSockets, connect, type TestSocket } from "./helpers/ws.ts";

/**
 * Notifications to a browser (src/push/notify.ts, README "Push notifications"): when one goes and what it says. A browser is a device as a
 * phone is, and every rule of a phone's push (tests/push-notify.test.ts, push-requests.test.ts, errands-a-unread.test.ts) is its own too;
 * here is what differs — its page says itself whether it is in front, it shows no number —, and that every kind of push comes to it in the
 * words a phone has. How one is locked and sent: tests/push-web.test.ts.
 */
const fake: { apns?: FakeApns; web?: FakePushService } = {};
let phones: ApnsClient | null = null;
let browsers: WebPush | null = null;
// The apps are built before the fakes listen: the senders they are given forward to ones made for the fakes.
const apns: ApnsClient = { send: (n) => phones!.send(n), close: async (grace) => phones?.close(grace) };
const webPush: WebPush = { send: (n) => browsers!.send(n), close: async (grace) => browsers?.close(grace) };
const lines: string[] = [];
const logStream = { write: (l: string) => void lines.push(l) };
const env = { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) };
const { app, db, clock } = useApp({ env, config: SOCIAL_ON, agentWorker: false, apns, webPush, logStream });

const PEM = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const toBrowsers = ({ origin = APP_ORIGIN, retryDelaysMs = [5, 10] } = {}): WebPush => createWebPush({ secret: "a site's own secret, for the tests", origin, fetch: fake.web!.fetch, retryDelaysMs });
beforeAll(async () => {
  fake.apns = await fakeApns();
  fake.web = await fakePushService();
  phones = createApnsClient({ teamId: "ABCDE12345", keyId: "KEY1234567", keyPem: PEM, topic: "org.haiyo.app", origins: { production: fake.apns.url, sandbox: fake.apns.url }, retryDelaysMs: [5, 10] });
  browsers = toBrowsers();
});
afterAll(async () => {
  await Promise.all([phones?.close(), browsers?.close()]);
  await Promise.all([fake.apns?.close(), fake.web?.close()]);
});
beforeEach(() => {
  forget();
  app.push.flush();
  lines.length = 0;
});
afterEach(closeAllSockets);

const forget = () => {
  fake.apns!.reset();
  fake.web!.reset();
};
/** `who` signs in once more: another browser, or a phone. */
const anotherSession = async (who: Actor): Promise<Actor> => ({ ...who, cookie: cookieHeaderFrom((await signIn(app, who.email, who.password)).headers["set-cookie"]) });
/** The browser of `who`'s session agrees to notifications (`b`: one that has agreed before, for another session). */
async function browser(who: Actor, b: TestBrowser = testBrowser(), on = app): Promise<TestBrowser> {
  // What was announced before it was there has gone out: none of it is this browser's.
  await on.push.idle();
  expect((await api(on, who, "POST", "/api/push/web", { endpoint: b.endpoint, keys: b.keys })).status).toBe(200);
  return b;
}
const phone = async (who: Actor, on = app): Promise<string> => {
  const token = randomBytes(32).toString("hex");
  expect((await api(on, who, "POST", "/api/push/devices", { token, env: "production" })).status).toBe(200);
  return token;
};
/** What `b` was handed, in order. */
const shown = (b: TestBrowser): BrowserNotice[] => fake.web!.requests.filter((r) => r.address === b.endpoint).map((r) => JSON.parse(b.open(r.body)) as BrowserNotice);
const alerts = () => fake.apns!.requests.map((r) => JSON.parse(unbadged(r.body)) as { aps: { alert: { title: string; body: string } } });
type Said = { id: string; seq: number };
let txn = 0;
const post = async (who: Actor, conv: string, text: string, on = app): Promise<Said> => {
  const r = await api(on, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `w${++txn}` });
  expect(r.status).toBe(201);
  return r.json.message;
};
const say = async (who: Actor, conv: string, text: string, on = app): Promise<Said> => {
  const m = await post(who, conv, text, on);
  await on.push.idle();
  return m;
};
/** The page behind `s` says whether it is in front, whenever it is asked. */
const answers = (s: TestSocket, front: boolean) =>
  s.ws.on("message", (data) => {
    const e = JSON.parse(String(data)) as { type: string; ref: string };
    if (e.type === "front") s.send(JSON.stringify({ type: "front", ref: e.ref, front }));
  });
async function friends(tag: string): Promise<{ a: Actor; b: Actor; conv: string }> {
  const [a, b] = [await signUp(app, `web_${tag}_a`), await signUp(app, `web_${tag}_b`)];
  return { a, b, conv: (await befriend(app, a, b)).conversationId };
}

describe("every kind of push comes to a browser, in the words a phone has", () => {
  /** `b` with a browser and a phone, each of a session of its own. */
  async function both(b: Actor): Promise<TestBrowser> {
    const there = await browser(b);
    await phone(await anotherSession(b));
    forget();
    return there;
  }
  /** What `step` brought `b`'s browser: one notification, saying what the one alert on the phone says. */
  async function brought(b: TestBrowser, step: () => Promise<unknown>): Promise<BrowserNotice> {
    forget();
    await step();
    await app.push.idle();
    expect([shown(b).length, alerts().length]).toEqual([1, 1]);
    const [notice, { aps }] = [shown(b)[0]!, alerts()[0]!];
    expect({ title: notice.title, body: notice.body }).toEqual(aps.alert);
    return notice;
  }

  test("a message, at each of the three choices", async () => {
    const { a, b, conv } = await friends("say");
    const there = await both(b);
    let m!: Said;
    const hello = () => brought(there, async () => (m = await post(a, conv, "晚上见")));
    expect(await hello()).toEqual({ tag: conv, title: "web_say_a", body: "晚上见", path: `/chat/${conv}`, seq: m.seq });
    expect((await api(app, b, "PATCH", "/api/me", { notificationDetail: "sender" })).status).toBe(200);
    expect((await hello()).body).not.toContain("晚上见");
    expect((await api(app, b, "PATCH", "/api/me", { notificationDetail: "none" })).status).toBe(200);
    expect(await hello()).toEqual({ tag: conv, title: "Haiyo", body: "你有新消息", path: `/chat/${conv}`, seq: m.seq });
  });

  test("a recalled message: a quiet line with the message's number, only where it was shown", async () => {
    const { a, b, conv } = await friends("recall");
    const there = await both(b);
    const front = await anotherSession(b);
    const inFront = await browser(front);
    answers(await connect(app, front), true);
    const m = await say(a, conv, "发错人了");
    const line = await brought(there, async () => expect((await api(app, a, "POST", `/api/conversations/${conv}/messages/${m.seq}/recall`, {})).status).toBe(200));
    expect(line).toEqual({ tag: conv, title: "Haiyo", body: "一条消息已撤回", path: `/chat/${conv}`, seq: m.seq, quiet: true });
    expect(shown(inFront)).toEqual([]);
  });

  test("a group: its message, an invitation to it, being taken out of it", async () => {
    const [a, b] = [await signUp(app, "web_group_a"), await signUp(app, "web_group_b")];
    await befriend(app, a, b);
    const there = await both(b);
    let id = "";
    const invited = await brought(there, async () => (id = await group(app, a, "周末爬山", [b, await signUp(app, "web_group_c")])));
    expect(invited).toMatchObject({ body: "web_group_a 邀请你加入了群聊 周末爬山", path: `/chat/${id}`, tag: id });
    let m!: Said;
    expect(await brought(there, async () => (m = await post(a, id, "几点出发")))).toMatchObject({ body: "web_group_a：几点出发", tag: id, path: `/chat/${id}`, seq: m.seq });
    const out = await brought(there, async () => expect((await api(app, a, "DELETE", `/api/conversations/${id}/members/${b.id}`)).status).toBe(200));
    // There is no chat to open any more.
    expect(out).toEqual({ tag: expect.stringMatching(/^[\w-]{22}$/), title: "Haiyo", body: "你已被移出群聊 周末爬山", path: "/" });
  });

  test("a request that waits, and one that was accepted", async () => {
    const [a, b] = [await signUp(app, "web_req_a"), await signUp(app, "web_req_b")];
    const [hers, his] = [await both(a), await both(b)];
    let request = "";
    const waits = await brought(his, async () => (request = (await api(app, a, "POST", "/api/friend-requests", { handle: b.handle })).json.id));
    expect(waits).toEqual({ tag: "requests", title: "Haiyo", body: expect.stringContaining("web_req_a"), path: "/contacts" });
    const accepted = await brought(hers, async () => expect((await api(app, b, "POST", `/api/friend-requests/${request}/accept`)).status).toBe(200));
    expect(accepted.body).toBe("web_req_b 通过了你的好友申请");
    expect(accepted.path).toBe(`/chat/${accepted.tag}`);
    expect((await api(app, a, "GET", `/api/conversations/${accepted.tag}`)).json.type).toBe("direct");
  });

  test("an errand's card, once in its quiet window; a note left for the person's Agent", async () => {
    const [a, b] = [await signUp(app, "web_errand_a"), await signUp(app, "web_errand_b")];
    const there = await both(b);
    let y = "";
    const card = async () => {
      const s = await seedErrand(app, { a, b, state: "open" });
      y = s.y;
      await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
      await deliver({ db, log: app.log, conversations: app.deps.conversations, push: app.push }, s.errand.id);
    };
    const ownOf = async () => (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [y])).rows[0]!.c;
    const asked = await brought(there, card);
    const own = await ownOf();
    expect(asked).toMatchObject({ tag: own, path: `/chat/${own}`, seq: expect.any(Number) });
    expect(asked.body).toContain("托办");
    await card();
    await app.push.idle();
    expect(shown(there)).toHaveLength(1);

    const said = await db.query<{ seq: string }>("select seq from messages where conversation_id = $1 order by seq limit 1", [own]);
    const agentId = (await db.query<{ a: string }>("select agent_id as a from agent_conversations where conversation_id = $1", [own])).rows[0]!.a;
    await db.query(
      `insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, receipt_to, converted, expires_at)
       values ($1, $2, $3, $4, $5, 'others', 'human', $5, false, now())`,
      [agentId, b.id, own, said.rows[0]!.seq, a.id],
    );
    const { rows } = await db.query<{ id: string }>(
      "insert into external_waiting_notices (owner_id, agent_id, sender_id, conversation_id, text, pushed) values ($1, $2, $3, $4, 'web_errand_a 找你的助手', true) returning id",
      [b.id, agentId, a.id, own],
    );
    const note = await brought(there, async () => app.push.waitingLeft({ ownerId: b.id, agentId, noticeId: rows[0]!.id }));
    expect(note).toEqual({ tag: own, title: "web_errand_a", body: "web_errand_a 找你的助手", path: `/chat/${own}` });
  });
});

describe("what the site's own service worker shows of it", () => {
  const line = { title: "Haiyo", body: "一条消息已撤回", silent: true };
  /** What a push service still has for `b` when it comes back: everything, but of each topic the last alone. */
  function waiting(b: TestBrowser): BrowserNotice[] {
    const kept = new Map<string, BrowserNotice>();
    for (const [i, r] of fake.web!.requests.filter((x) => x.address === b.endpoint).entries()) {
      const topic = r.headers.topic === undefined ? `none ${i}` : String(r.headers.topic);
      kept.delete(topic);
      kept.set(topic, JSON.parse(b.open(r.body)) as BrowserNotice);
    }
    return [...kept.values()];
  }
  const recall = async (who: Actor, conv: string, m: Said) => {
    expect((await api(app, who, "POST", `/api/conversations/${conv}/messages/${m.seq}/recall`, {})).status).toBe(200);
    await app.push.idle();
  };

  test("a message rings; recalled, its words are gone without a sound", async () => {
    const { a, b, conv } = await friends("worker");
    const there = await browser(b);
    await recall(a, conv, await say(a, conv, "发错人了"));
    const { showings, standing } = await shownByWorker(shown(there));
    expect(showings).toEqual([{ title: "web_worker_a", body: "发错人了", silent: false }, line]);
    expect(standing).toEqual([line]);
  });

  test("a browser that was off meanwhile never shows the words, only that there were some", async () => {
    const { a, b, conv } = await friends("off");
    const there = await browser(b);
    await recall(a, conv, await say(a, conv, "发错人了"));
    expect((await shownByWorker(waiting(there))).showings).toEqual([line]);
  });

  test("... and what came after the recalled message is not lost over it", async () => {
    const { a, b, conv } = await friends("after");
    const there = await browser(b);
    const wrong = await say(a, conv, "发错人了");
    await say(a, conv, "明天见");
    await recall(a, conv, wrong);
    const { showings, standing } = await shownByWorker(waiting(there));
    expect(showings.map((n) => n.body)).toEqual(["明天见", "明天见"]);
    expect(showings.map((n) => n.silent)).toEqual([false, true]);
    expect(standing).toHaveLength(1);
  });

  test("a page in front, or one that runs where the message was read, closes the notification itself: nothing is pushed. Unread in the background, the line says so", async () => {
    const { a, b, conv } = await friends("runs");
    const there = await browser(b);
    let front = false;
    const page = await connect(app, b);
    page.ws.on("message", (data) => {
      const e = JSON.parse(String(data)) as { type: string; ref: string };
      if (e.type === "front") page.send(JSON.stringify({ type: "front", ref: e.ref, front }));
    });
    for (const [then, words] of [["in front", ["发错人了"]], ["read", ["发错人了"]], ["unread", ["发错人了", line.body]]] as const) {
      front = false;
      forget();
      const m = await say(a, conv, "发错人了");
      front = then === "in front";
      if (then === "read") expect((await api(app, b, "POST", `/api/conversations/${conv}/read`, { seq: m.seq })).status).toBe(200);
      await recall(a, conv, m);
      expect(shown(there).map((n) => n.body), then).toEqual(words);
      await page.next((e) => e.type === "removed" && e.seq === m.seq);
    }
  });
});

describe("present: the browser's own page says that it is in front", () => {
  test("in front: nothing. In the background, though its socket answers: pushed at once", async () => {
    const { a, b, conv } = await friends("front");
    const there = await browser(b);
    const s = await connect(app, b);
    answers(s, true);
    await say(a, conv, "你正看着");
    expect(shown(there)).toEqual([]);
    expect(app.push.flush()).toMatchObject({ sent: 0, present: 1 });
    s.close();
    await s.closed;
    answers(await connect(app, b), false);
    const at = Date.now();
    await say(a, conv, "你在看别的");
    expect(shown(there).map((n) => n.body)).toEqual(["你在看别的"]);
    expect(Date.now() - at).toBeLessThan(PRESENCE_PROBE_MS / 2);
    expect(app.push.flush()).toMatchObject({ sent: 1, present: 0 });
  });

  test("another browser of the person's in front: this one is pushed all the same", async () => {
    const { a, b, conv } = await friends("elsewhere");
    const there = await browser(b);
    answers(await connect(app, await anotherSession(b)), true);
    await say(a, conv, "在吗");
    expect(shown(there)).toHaveLength(1);
  });

  test("a page that does not answer, frozen or older than the question: pushed once the time to answer is over", async () => {
    const { a, b, conv } = await friends("frozen");
    const there = await browser(b);
    await connect(app, b);
    const at = Date.now();
    await say(a, conv, "在吗");
    expect(shown(there)).toHaveLength(1);
    expect(Date.now() - at).toBeGreaterThanOrEqual(PRESENCE_PROBE_MS - 50);
  });

  test("read while the page was asked: none", async () => {
    const { a, b, conv } = await friends("read");
    const there = await browser(b);
    const s = await connect(app, b);
    const m = await post(a, conv, "在吗");
    const { ref } = await s.next((e) => e.type === "front");
    expect((await api(app, await anotherSession(b), "POST", `/api/conversations/${conv}/read`, { seq: m.seq })).status).toBe(200);
    s.send(JSON.stringify({ type: "front", ref, front: false }));
    await app.push.idle();
    expect(shown(there)).toEqual([]);
    expect(app.push.flush()).toMatchObject({ sent: 0, stale: 1 });
  });
});

describe("which browsers, and what a push service answers", () => {
  test("another account in the same browser: what was the first one's goes nowhere, what is the second one's to it", async () => {
    const { a, b, conv } = await friends("shared");
    const c = await signUp(app, "web_shared_c");
    const { conversationId: toC } = await befriend(app, a, c);
    const there = await browser(b);
    const s = await connect(app, b);
    await post(a, conv, "给第一个人的");
    const { ref } = await s.next((e) => e.type === "front");
    // It is the second account's before the first one's page has answered.
    expect((await api(app, c, "POST", "/api/push/web", { endpoint: there.endpoint, keys: there.keys })).status).toBe(200);
    s.send(JSON.stringify({ type: "front", ref, front: false }));
    await app.push.idle();
    await say(a, conv, "也是给第一个人的");
    await say(a, toC, "给第二个人的");
    expect(shown(there).map((n) => n.body)).toEqual(["给第二个人的"]);
  });

  test("signed out: nothing", async () => {
    const { a, b, conv } = await friends("out");
    const there = await browser(b);
    expect((await api(app, b, "POST", "/api/auth/sign-out", {})).status).toBe(200);
    await say(a, conv, "在吗");
    expect(shown(there)).toEqual([]);
  });

  test("an address its push service no longer knows is forgotten; the log says how many, and nothing of whom", async () => {
    const { a, b, conv } = await friends("gone");
    const there = await browser(b);
    fake.web!.answer({ status: 410 });
    await say(a, conv, "CANARY-WORDS");
    await say(a, conv, "CANARY-WORDS");
    expect(shown(there)).toHaveLength(1);
    expect((await db.query("select 1 from push_devices where token = $1", [there.endpoint])).rowCount).toBe(0);
    expect(app.push.flush()).toEqual({ sent: 0, removed: 1, present: 0, coalesced: 0, stale: 0, failed: {} });
    const own = lines.filter((l) => /push/i.test(String(JSON.parse(l).msg)) || String(JSON.parse(l).metric ?? "").startsWith("push")).join("\n");
    expect(own).toContain('"removed":1');
    for (const secret of [there.endpoint, "fcm.googleapis.com", there.keys.auth, there.keys.p256dh, conv, "CANARY", a.id, b.id, "web_gone"]) expect([secret, own.includes(secret)]).toEqual([secret, false]);
  });

  test("a push service that refuses the site's signature: every browser is kept, one warning says what to look at, and phones are pushed as ever", async () => {
    const { a, b, conv } = await friends("refused");
    const there = await browser(b);
    await phone(await anotherSession(b));
    fake.web!.answer({ status: 403 }, { status: 401 });
    await say(a, conv, "一");
    await say(a, conv, "二");
    const warned = lines.filter((l) => l.includes('"metric":"push_config_refused"')).map((l) => JSON.parse(l));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ level: 40, class: "auth", host: "web" });
    expect(warned[0].msg).toMatch(/AUTH_SECRET/);
    expect(warned[0].msg).not.toMatch(/APNs/);
    await say(a, conv, "三");
    expect(shown(there)).toHaveLength(3);
    expect(alerts()).toHaveLength(3);
    expect(app.push.flush()).toMatchObject({ sent: 4, removed: 0, failed: { auth: 2 } });
  });

  test("a refusal for the moment is sent again, saying what is true by then", async () => {
    const { a, b, conv } = await friends("again");
    const there = await browser(b);
    fake.web!.answer({ status: 503 });
    await say(a, conv, "在吗");
    expect(shown(there).map((n) => n.body)).toEqual(["在吗", "在吗"]);
    expect(app.push.flush()).toEqual({ sent: 1, removed: 0, present: 0, coalesced: 0, stale: 0, failed: {} });
  });
});

describe("a phone's rules are a browser's too", () => {
  test("requests: none more for a while after one", async () => {
    const b = await signUp(app, "web_quiet_b");
    const there = await browser(b);
    const ask = async (tag: string) => {
      expect((await api(app, await signUp(app, tag), "POST", "/api/friend-requests", { handle: b.handle })).status).toBe(201);
      await app.push.idle();
    };
    await ask("web_quiet_c");
    await ask("web_quiet_d");
    expect(shown(there)).toHaveLength(1);
    expect(app.push.flush()).toMatchObject({ sent: 1, coalesced: 1 });
    clock.advance(REQUEST_QUIET_MS);
    await ask("web_quiet_e");
    expect(shown(there)).toHaveLength(2);
  });

  test("a muted chat, and one's own message: none", async () => {
    const { a, b, conv } = await friends("muted");
    const [hers, his] = [await browser(a), await browser(b)];
    expect((await api(app, b, "PUT", `/api/conversations/${conv}/mute`, { muted: true })).status).toBe(200);
    await say(a, conv, "在吗");
    expect([shown(hers), shown(his)]).toEqual([[], []]);
  });
});

describe("the number is a phone's alone", () => {
  test("read elsewhere: the phone's number is put right, a browser is sent nothing", async () => {
    const { a, b, conv } = await friends("number");
    const there = await browser(b);
    await phone(await anotherSession(b));
    const m = await say(a, conv, "在吗");
    forget();
    app.push.flush();
    expect((await api(app, await anotherSession(b), "POST", `/api/conversations/${conv}/read`, { seq: m.seq })).status).toBe(200);
    await app.push.idle();
    clock.advance(BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(shown(there)).toEqual([]);
    expect(fake.apns!.requests.map((r) => JSON.parse(r.body))).toEqual([{ aps: { badge: 0 } }]);
    expect(app.push.flush()).toEqual({ sent: 0, removed: 0, present: 0, coalesced: 0, stale: 0, failed: {}, badge_sent: 1 });
  });

  test("for somebody who has browsers alone it is not even read, for a message or its recall", async () => {
    const { a, b, conv } = await friends("unread");
    const there = await browser(b);
    const asked: string[] = [];
    const events = createConversationEvents();
    const own = createNotifier({
      db, apns: { ...apns, close: async () => {} }, web: { ...webPush, close: async () => {} }, presence: app.realtime, conversations: events, log: app.log,
      missing: [], malformed: [], links: true, everyMs: 0, read: app.deps.config, unreadTotal: async (p) => (asked.push(p), 1),
    });
    const m = await db.tx((t) => insertMessage(t, conv, a.id, "text", { text: "在吗" }, null));
    events.publish({ messages: [m], conversations: [] }, app.log);
    await own.idle();
    own.messageRecalled(conv, m.seq);
    await own.idle();
    expect(shown(there).map((n) => n.body)).toEqual(["在吗", "一条消息已撤回"]);
    expect(asked).toEqual([]);
    await own.close();
  });});

describe("a site without Apple's key", () => {
  const { app: own } = useApp({ env, config: SOCIAL_ON, agentWorker: false, apns: null, webPush });

  test("browsers are pushed; phones are left out, and counted nowhere", async () => {
    const [a, b] = [await signUp(own, "web_alone_a"), await signUp(own, "web_alone_b")];
    const { conversationId } = await befriend(own, a, b);
    const there = await browser(b, testBrowser(), own);
    await db.query(
      `insert into push_devices (principal_id, session_id, token, env)
       select d.principal_id, s.id, $2, 'production' from push_devices d
         join principals p on p.id = d.principal_id join "session" s on s."userId" = p.auth_user_id and s.id <> d.session_id where d.token = $1`,
      [there.endpoint, "ab".repeat(32)],
    );
    own.push.flush();
    await say(a, conversationId, "在吗", own);
    expect(shown(there).map((n) => n.body)).toEqual(["在吗"]);
    expect(own.push.flush()).toEqual({ sent: 1, removed: 0, present: 0, coalesced: 0, stale: 0, failed: {} });
  });
});

describe("the sender's picture", () => {
  const origin = "https://haiyo.example";
  let sender: WebPush | null = null;
  const { app: own } = useApp({ env, config: { ...SOCIAL_ON, appOrigin: origin }, agentWorker: false, apns: null, webPush: { send: (n) => sender!.send(n), close: async (grace) => sender?.close(grace) } });

  test("the one they chose, by the link a phone is given; without one, none", async () => {
    sender = toBrowsers({ origin });
    const [a, b] = [await signUp(own, "web_face_a"), await signUp(own, "web_face_b")];
    const { conversationId } = await befriend(own, a, b);
    const there = await browser(b, testBrowser(), own);
    await say(a, conversationId, "一", own);
    expect((await own.inject({ method: "PUT", url: "/api/me/avatar", headers: { cookie: a.cookie, "content-type": "image/png" }, payload: await plainPng(8, 8) })).statusCode).toBe(200);
    await say(a, conversationId, "二", own);
    const [without, withOne] = shown(there);
    expect(without).not.toHaveProperty("icon");
    expect(withOne!.icon).toMatch(new RegExp(`^${origin}/api/push/avatar/p/${a.id}/`));
    expect((await own.inject({ method: "GET", url: withOne!.icon!.slice(origin.length) })).headers["content-type"]).toBe("image/jpeg");
  });
});

describe("the stop", () => {
  let slow: WebPush | null = null;
  const { app: own } = useApp({ env, config: SOCIAL_ON, agentWorker: false, apns: null, webPush: { send: (n) => slow!.send(n), close: async (grace) => slow?.close(grace) } });

  test("a push to a browser that waits a minute for its next try does not hold it", async () => {
    slow = toBrowsers({ retryDelaysMs: [60_000] });
    const [a, b] = [await signUp(own, "web_stop_a"), await signUp(own, "web_stop_b")];
    const { conversationId } = await befriend(own, a, b);
    await browser(b, testBrowser(), own);
    fake.web!.answer({ status: 503 });
    await post(a, conversationId, "在吗", own);
    await fake.web!.waitFor(1);
    await new Promise((r) => setTimeout(r, 20));
    const at = Date.now();
    await own.push.close();
    expect(Date.now() - at).toBeLessThan(3_000);
    expect(fake.web!.requests).toHaveLength(1);
  });
});
