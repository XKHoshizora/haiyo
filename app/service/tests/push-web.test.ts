import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createWebPush, encrypted, noticeOf, pushAddress, subscriptionKeys, vapidPublicKey, type BrowserPush, type WebPush, type WebPushOptions } from "../src/push/web.ts";
import { fakePushService, testBrowser, vapidIn, type FakePushService } from "./helpers/web-push.ts";

/**
 * The sender of notifications to browsers (src/push/web.ts) against a scripted local push service: no network. What it sends can be opened
 * by the browser that subscribed and by nobody between; it says `gone` of an address that is dead and deletes nothing itself.
 */
const ORIGIN = "https://haiyo.example";
const SECRET = "test-secret-test-secret-test-secret-0000";
const CHAT = "0b6c6d5e-0000-4000-8000-000000000001";
const payload = (over: Record<string, unknown> = {}) => JSON.stringify({ aps: { alert: { title: "小林", body: "晚上吃什么" }, sound: "default", "thread-id": CHAT, badge: 3 }, c: CHAT, ...over });

let service: FakePushService;
beforeAll(async () => void (service = await fakePushService({ timeoutMs: 300 })));
afterAll(() => service.close());
const senders: WebPush[] = [];
let clock = Date.parse("2026-12-31T00:00:00Z");
function sender(extra: Partial<WebPushOptions> = {}): WebPush {
  const s = createWebPush({ secret: SECRET, origin: ORIGIN, fetch: service.fetch, retryDelaysMs: [5, 10], now: () => clock, ...extra });
  senders.push(s);
  return s;
}
afterEach(async () => {
  for (const s of senders.splice(0)) await s.close(0);
  service.reset();
});
const browser = testBrowser();
const to = (b = browser, over: Partial<BrowserPush> = {}): BrowserPush => ({ id: randomUUID(), token: b.endpoint, ...b.keys, payload: payload(), ...over });

describe("what lies in a push", () => {
  it("is the example of RFC 8291 (section 5), byte for byte", () => {
    const b = (s: string) => Buffer.from(s, "base64url");
    const sealed = encrypted(
      Buffer.from("When I grow up, I want to be a watermelon"),
      { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
      { key: b("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), salt: b("DGv6ra1nlYgDCS1FRnbzlw") },
    );
    expect(sealed.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("two pushes of the same words have nothing in common, and take 103 bytes over the words", () => {
    const words = Buffer.from("同一句话");
    const [one, two] = [encrypted(words, browser.keys), encrypted(words, browser.keys)];
    expect([one.length, two.length]).toEqual([words.length + 103, words.length + 103]);
    expect(one.subarray(0, 16)).not.toEqual(two.subarray(0, 16));
    expect(one.subarray(21, 86)).not.toEqual(two.subarray(21, 86));
    expect([browser.open(one), browser.open(two)]).toEqual(["同一句话", "同一句话"]);
  });
});

describe("the site's key", () => {
  it("is a point of 87 characters that follows from AUTH_SECRET: the same after a restart, another for another secret", () => {
    const key = vapidPublicKey(SECRET);
    expect(key).toMatch(/^[\w-]{87}$/);
    expect(vapidPublicKey(SECRET)).toBe(key);
    expect(vapidPublicKey(`${SECRET}1`)).not.toBe(key);
  });

  it("signs for the push service it speaks to, 12 hours ahead, and one signature serves for hours", async () => {
    const s = sender();
    const mozilla = testBrowser("https://updates.push.services.mozilla.com/wpush/v2/abc");
    await s.send(to());
    await s.send(to());
    await s.send(to(mozilla));
    clock += 7 * 3600_000;
    await s.send(to());
    const [one, two, three, later] = service.requests.map((r) => vapidIn(r.headers));
    const at = clock / 1000 - 7 * 3600;
    expect(one).toMatchObject({ valid: true, key: vapidPublicKey(SECRET), claims: { aud: "https://fcm.googleapis.com", exp: at + 12 * 3600, sub: ORIGIN } });
    expect(two!.jwt).toBe(one!.jwt);
    expect(three).toMatchObject({ valid: true, claims: { aud: "https://updates.push.services.mozilla.com" } });
    expect(later).toMatchObject({ valid: true, claims: { exp: at + 19 * 3600 } });
  });
});

describe("where a push may go", () => {
  it("only to a browser's push service, over https at its usual port", () => {
    for (const good of ["https://fcm.googleapis.com/fcm/send/a:b", "https://jmt17.google.com/fcm/send/a:b", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-par02p.notify.windows.com/w/?token=x%2b", "https://web.push.apple.com/Qx"]) {
      expect(pushAddress(good), good).toBe(good);
    }
    expect(pushAddress("https://FCM.googleapis.com:443/fcm/send/a#x")).toBe("https://fcm.googleapis.com/fcm/send/a");
    for (const bad of [
      "", "fcm.googleapis.com/fcm/send/a", "http://fcm.googleapis.com/a", "https://fcm.googleapis.com:8443/a", "https://u:p@fcm.googleapis.com/a", "https://u@fcm.googleapis.com/a",
      "https://google.com/a", "https://x.jmt17.google.com/a", "https://googleapis.com/a", "https://storage.googleapis.com/a", "https://x.fcm.googleapis.com/a", "https://fcm.googleapis.com.evil.example/a", "https://fcm.googleapis.com./a",
      "https://push.services.mozilla.com/a", "https://evilpush.services.mozilla.com/a", "https://notify.windows.com/a", "https://push.apple.com/a", "https://web.push.apple.com.evil.example/a",
      "https://127.0.0.1/a", "https://localhost/a", "https://example.com/?https://fcm.googleapis.com/", `https://fcm.googleapis.com/${"a".repeat(2000)}`,
    ]) expect(pushAddress(bad), bad.slice(0, 80)).toBeNull();
  });

  it("an address that is not such a one is not sent to, whatever let it in", async () => {
    expect(await sender().send(to(testBrowser("https://example.com/a")))).toEqual({ outcome: "failed", why: "rejected" });
    expect(service.requests).toEqual([]);
  });

  it("a subscription's keys are a point of the curve and 16 bytes, padded or not, and are kept without padding", () => {
    const { p256dh, auth } = browser.keys;
    expect(subscriptionKeys({ p256dh, auth })).toEqual({ p256dh, auth });
    expect(subscriptionKeys({ p256dh: `${p256dh}=`, auth: `${auth}==` })).toEqual({ p256dh, auth });
    const off = Buffer.from(p256dh, "base64url");
    off[64]! ^= 1;
    for (const bad of [{ p256dh: "", auth }, { p256dh: auth, auth }, { p256dh, auth: "" }, { p256dh, auth: p256dh }, { p256dh: off.toString("base64url"), auth }, { p256dh: `${p256dh.slice(0, 86)}!`, auth }]) expect(subscriptionKeys(bad)).toBeNull();
  });
});

describe("what a service worker is handed", () => {
  const icon = `${ORIGIN}/api/push/avatar/x.jpg`;
  it("a message: its chat is the tag and the page it opens, its number beside it, no count of the unread", () => {
    expect(noticeOf(payload(), ORIGIN, 12)).toEqual({ tag: CHAT, title: "小林", body: "晚上吃什么", path: `/chat/${CHAT}`, seq: 12 });
  });
  it("a picture only from the site itself", () => {
    const from = (avatar: string) => noticeOf(payload({ from: { id: "x", name: "小林", avatar } }), ORIGIN);
    expect(from(icon).icon).toBe(icon);
    for (const other of ["https://elsewhere.example/a.jpg", `${ORIGIN}.evil.example/a.jpg`, "data:image/png;base64,AA", "/a.jpg"]) expect(from(other).icon, other).toBeUndefined();
  });
  it("the page a payload names goes before its chat; what has no thread has a tag nothing else has, and no number", () => {
    const out = JSON.stringify({ aps: { alert: { title: "Haiyo", body: "你已被移出群聊" }, sound: "default" }, path: "/" });
    const [one, two] = [noticeOf(out, ORIGIN, 9), noticeOf(out, ORIGIN, 9)];
    expect(one).toEqual({ tag: expect.stringMatching(/^[\w-]{16,}$/), title: "Haiyo", body: "你已被移出群聊", path: "/" });
    expect(two.tag).not.toBe(one.tag);
  });
  it("a recall's line is quiet", () => {
    const line = JSON.stringify({ aps: { alert: { title: "Haiyo", body: "撤回了一条消息" }, "interruption-level": "passive", "thread-id": CHAT }, c: CHAT });
    expect(noticeOf(line, ORIGIN, 12)).toEqual({ tag: CHAT, title: "Haiyo", body: "撤回了一条消息", path: `/chat/${CHAT}`, seq: 12, quiet: true });
  });
  it("what would not fit loses its picture first, and only then the end of its words", () => {
    const size = (n: object) => Buffer.byteLength(JSON.stringify(n)) + 103;
    const long = (body: string, avatar: string) => noticeOf(JSON.stringify({ aps: { alert: { title: "小林", body }, "thread-id": CHAT }, c: CHAT, from: { id: "x", name: "小林", avatar } }), ORIGIN, 1);
    const wide = `${icon}?${"s".repeat(3000)}`;
    expect(long("短", wide).icon).toBe(wide);
    const [kept, cut] = [long("字".repeat(500), wide), long("\"字".repeat(1000), icon)];
    expect([kept.icon, kept.body]).toEqual([undefined, "字".repeat(500)]);
    expect(cut.icon).toBeUndefined();
    expect(cut.body).toMatch(/^("字)+"?…$/);
    expect(size(kept)).toBeLessThanOrEqual(4096);
    expect(size(cut)).toBeLessThanOrEqual(4096);
    expect(size(cut)).toBeGreaterThan(4080);
  });
});

describe("a push to a browser", () => {
  it("arrives as the push services ask for it, and only the browser can read it", async () => {
    expect(await sender().send(to(browser, { seq: 7 }))).toEqual({ outcome: "sent" });
    const [r] = service.requests;
    expect(r!.address).toBe(browser.endpoint);
    expect(r!.headers).toMatchObject({ ttl: "86400", urgency: "high", "content-encoding": "aes128gcm", "content-type": "application/octet-stream", topic: expect.stringMatching(/^[\w-]{32}$/) });
    expect(r!.body.includes("小林")).toBe(false);
    expect(JSON.parse(browser.open(r!.body))).toEqual({ tag: CHAT, title: "小林", body: "晚上吃什么", path: `/chat/${CHAT}`, seq: 7 });
  });

  it("a later one of the same chat takes the place of one still waiting there; the topic names neither the chat nor the device", async () => {
    const s = sender();
    const [a, b] = [to(), to()];
    const other = payload().replaceAll(CHAT, CHAT.replace(/1$/, "2"));
    for (const push of [a, a, { ...a, payload: other }, b]) await s.send(push);
    const [one, again, elsewhere, another] = service.requests.map((r) => r.headers.topic);
    expect(again).toBe(one);
    expect(new Set([one, elsewhere, another]).size).toBe(3);
    expect(String(one)).not.toContain(CHAT.slice(0, 8));
  });

  it("a recalled message's line takes the place of the words that still wait there, unless something came after them", async () => {
    const s = sender();
    const quiet = JSON.stringify({ aps: { alert: { title: "Haiyo", body: "一条消息已撤回" }, "interruption-level": "passive", "thread-id": CHAT }, c: CHAT });
    const a = to();
    await s.send({ ...a, seq: 5 });
    await s.send({ ...a, seq: 5, payload: quiet });
    await s.send({ ...a, seq: 6 });
    await s.send({ ...a, seq: 5, payload: quiet });
    await s.send(a); // (Of the same chat, about no message: a 留言.)
    await s.send({ ...a, seq: 6, payload: quiet });
    const topics = service.requests.map((r) => r.headers.topic);
    expect(topics).toEqual([topics[0], topics[0], topics[0], undefined, topics[0], undefined]);
    // Not known (the sender is a new one): the line may stand beside the words, never in the place of something else.
    service.reset();
    await sender().send({ ...a, seq: 5, payload: quiet });
    expect(service.requests[0]!.headers.topic).toBeUndefined();
  });

  it("an older one tried again does not take a later one's place", async () => {
    const s = sender();
    const a = to();
    service.answer({ status: 503 });
    let made = 0;
    const older = { ...a, seq: 5, payload: async () => (made++ === 1 && (await s.send({ ...a, seq: 6 })), payload()) };
    expect(await s.send(older)).toEqual({ outcome: "withdrawn" });
    expect(service.requests.map((r) => JSON.parse(browser.open(r.body)).seq)).toEqual([5, 6]);
    // One that was refused, or whose words were withdrawn while it waited, stands for nothing: the older one still goes.
    for (const lost of ["refused", "withdrawn"]) {
      service.reset();
      const b = to();
      service.answer({ status: 503 }, lost === "refused" ? { status: 400 } : { status: 503 });
      let [tries, later] = [0, Promise.resolve<unknown>(null)];
      const newer = { ...b, seq: 6, payload: (() => { let asked = 0; return async () => (lost === "withdrawn" && asked++ === 1 ? null : payload()); })() };
      expect(await s.send({ ...b, seq: 5, payload: async () => (tries++ === 1 && (later = s.send(newer), await service.waitFor(2)), payload()) })).toEqual({ outcome: "sent" });
      expect(await later).toMatchObject({ outcome: lost === "refused" ? "failed" : "withdrawn" });
      expect(service.requests.map((r) => JSON.parse(browser.open(r.body)).seq), lost).toEqual([5, 6, 5]);
    }
    // The numbers count, not which was asked for first; and what has none goes by that.
    expect(await s.send({ ...a, seq: 5 })).toEqual({ outcome: "withdrawn" });
    expect(await s.send(a)).toEqual({ outcome: "sent" });
    expect(await s.send({ ...a, seq: 7 })).toEqual({ outcome: "sent" });
  });

  it("every 2xx is sent; 404 and 410 say the address is dead; 401 and 403 are the site's own; anything else is refused, and none of those is tried again", async () => {
    const s = sender();
    for (const [status, outcome] of [
      [200, { outcome: "sent" }], [201, { outcome: "sent" }], [202, { outcome: "sent" }], [204, { outcome: "sent" }],
      [404, { outcome: "gone" }], [410, { outcome: "gone" }],
      [401, { outcome: "failed", why: "auth" }], [403, { outcome: "failed", why: "auth" }],
      [400, { outcome: "failed", why: "rejected" }], [413, { outcome: "failed", why: "rejected" }],
    ] as const) {
      service.reset();
      service.answer({ status });
      expect([status, await s.send(to())]).toEqual([status, outcome]);
      expect(service.requests).toHaveLength(1);
    }
  });

  it("a redirect is refused and not followed", async () => {
    service.answer({ status: 307, location: "https://fcm.googleapis.com/elsewhere" });
    expect(await sender().send(to())).toEqual({ outcome: "failed", why: "rejected" });
    expect(service.requests).toHaveLength(1);
  });

  it("429, 5xx, a broken connection and silence are tried again, twice at most, with its words made afresh each time", async () => {
    const s = sender();
    for (const [answer, why, unanswered] of [
      [{ status: 429 }, "throttled", false], [{ status: 500 }, "server", false], [{ status: 503 }, "server", false], ["reset", "network", true], ["hang", "timeout", true],
    ] as const) {
      service.reset();
      let made = 0;
      const push = to(browser, { payload: async () => payload({ aps: { alert: { title: "小林", body: `第 ${++made} 次` }, "thread-id": CHAT } }) });
      service.answer(answer);
      expect(await s.send(push)).toEqual({ outcome: "sent" });
      expect(service.requests.map((r) => JSON.parse(browser.open(r.body)).body)).toEqual(["第 1 次", "第 2 次"]);
      service.answer(answer, answer, answer);
      expect(await s.send(push)).toEqual({ outcome: "failed", why, ...(unanswered ? { unanswered } : {}) });
      expect(service.requests).toHaveLength(5);
    }
  });

  it("nothing is sent of what is withdrawn meanwhile, or cannot be made", async () => {
    const s = sender();
    expect(await s.send(to(browser, { payload: async () => null }))).toEqual({ outcome: "withdrawn" });
    expect(await s.send(to(browser, { payload: () => Promise.reject(new Error("no")) }))).toEqual({ outcome: "failed", why: "rejected" });
    expect(service.requests).toEqual([]);
    let made = 0;
    service.answer({ status: 503 });
    expect(await s.send(to(browser, { payload: async () => (made++ === 0 ? payload() : null) }))).toEqual({ outcome: "withdrawn" });
  });

  it("so many at once and no more: the next waits for a place, one beyond the queue is not sent", async () => {
    const s = sender({ maxInFlight: 1, maxQueued: 1 });
    expect(await Promise.all([s.send(to()), s.send(to()), s.send(to())])).toEqual([{ outcome: "sent" }, { outcome: "sent" }, { outcome: "failed", why: "overloaded" }]);
  });

  it("closed, it ends what waits at once and what is out within the grace, and sends no more", async () => {
    const s = sender({ retryDelaysMs: [60_000], maxInFlight: 2 });
    service.answer({ status: 503 });
    const waiting = s.send(to());
    await service.waitFor(1);
    service.answer("hang");
    const out = s.send(to());
    await service.waitFor(2);
    const started = Date.now();
    await s.close(20);
    expect(Date.now() - started).toBeLessThan(250);
    expect(await waiting).toEqual({ outcome: "failed", why: "closed" });
    expect(await out).toEqual({ outcome: "failed", why: "closed", unanswered: true });
    expect(await s.send(to())).toEqual({ outcome: "failed", why: "closed" });
    expect(service.requests).toHaveLength(2);
  });
});
