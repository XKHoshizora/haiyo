// @vitest-environment jsdom
// Notifications in a browser (src/shell/webPush.js): what stands in it, who it is registered for, and that one person's words never reach the
// next one on the same browser. The worker that shows them: tests/sw.test.js.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UNBIND_MS } from "../src/shell/push.js";
import { KEY, fakeWebPushApi, installBrowserPush, siteKey } from "./web-push-fake.js";
import { installShell } from "./shell-fake.js";

const ANN = "ann";
const BO = "bo";
let browser;
let api;
let web;
/** A page load: the module new, the browser's storage and subscription as they were left. */
const load = async () => {
  vi.resetModules();
  web = await import("../src/shell/webPush.js");
  web.startWebPush();
};
const settle = async () => {
  for (let i = 0; i < 60; i += 1) await Promise.resolve();
};
const stands = () => web.webPush().state;
/** Signed in as `id`, and the connection's site answer. */
const arrive = async (id = ANN, site = { webPushKey: KEY }) => {
  web.webPushSignedIn(id, api);
  web.heardSite(site);
  await settle();
};
const start = async (options) => {
  browser = installBrowserPush(options);
  api = fakeWebPushApi(browser);
  await load();
};

beforeEach(() => localStorage.clear());
afterEach(() => {
  browser?.remove();
  browser = null;
  delete window.webkit;
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("what stands in this browser", () => {
  it("before anybody is signed in and the site has answered, nothing is offered", async () => {
    await start();
    expect(stands()).toBe("unsupported");
    web.heardSite({ webPushKey: KEY });
    expect(stands()).toBe("unsupported");
    await arrive();
    expect(stands()).toBe("ask");
    expect(browser.order).toEqual([]);
  });

  it.each([
    ["no key (an older service)", {}],
    ["a key that is none", { webPushKey: "x".repeat(20) }],
    ["no answer", null],
  ])("unsupported: %s", async (_name, site) => {
    await start({ permission: "granted" });
    await arrive(ANN, site);
    expect(stands()).toBe("unsupported");
    expect(browser.order).toEqual([]);
  });

  it.each([
    ["no https", () => Object.defineProperty(window, "isSecureContext", { configurable: true, value: false })],
    ["no service worker", () => delete navigator.serviceWorker],
    ["no push", () => delete window.PushManager],
    ["no notifications", () => delete window.Notification],
    ["an iPhone's browser (the app is the way there)", () => vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Safari/604.1")],
    [
      "an iPad's, which says it is a Mac",
      () => {
        vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/26.0 Safari/605.1.15");
        Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 5 });
      },
    ],
  ])("unsupported, and nothing throws: %s", async (_name, without) => {
    browser = installBrowserPush({ permission: "granted" });
    api = fakeWebPushApi(browser);
    without();
    try {
      await load();
      await arrive();
      expect(stands()).toBe("unsupported");
      await web.clearShown(() => true);
      await web.unregisterWebPush(api);
      web.webPushSessionEnded();
      await settle();
      expect(api.registerWebPush).not.toHaveBeenCalled();
      expect(api.removePushDevice).not.toHaveBeenCalled();
    } finally {
      delete navigator.maxTouchPoints;
    }
  });

  it("nothing of it runs in the iOS app", async () => {
    browser = installBrowserPush({ permission: "granted" });
    browser.hold();
    browser.show({ tag: "c", seq: 1 });
    api = fakeWebPushApi(browser);
    installShell();
    await load();
    await arrive();
    await web.unregisterWebPush(api);
    web.webPushSessionEnded();
    await settle();
    expect(stands()).toBe("unsupported");
    expect(browser.order).toEqual([]);
    expect(browser.shown).toHaveLength(1);
  });

  it("refused in the browser: blocked; allowed there afterwards: registered without a word", async () => {
    await start({ permission: "denied" });
    await arrive();
    expect(stands()).toBe("blocked");
    browser.allow("granted");
    await settle();
    expect(stands()).toBe("on");
    expect(browser.order).toEqual(["register", "subscribe", "POST"]);
  });
});

describe("打开", () => {
  it("the browser's question is the first thing a press does, before anything is waited for; then the browser is registered", async () => {
    await start();
    await arrive();
    const done = web.turnOnWebPush();
    expect(browser.order).toEqual(["ask"]);
    await done;
    await settle();
    expect(browser.order).toEqual(["ask", "register", "subscribe", "POST"]);
    expect(browser.container.register).toHaveBeenCalledWith("/sw.js");
    expect(api.registerWebPush).toHaveBeenCalledWith({ endpoint: "https://push.example/1", keys: { p256dh: "p-1", auth: "a-1" } });
    expect(browser.keyHeld()).toBe(KEY);
    expect(stands()).toBe("on");
  });

  it("until it is on it stays what it was, and says it is at work", async () => {
    let reached;
    await start({ reach: () => new Promise((resolve) => (reached = resolve)) });
    await arrive();
    web.turnOnWebPush();
    await settle();
    expect(web.webPush()).toEqual({ state: "ask", working: true });
    reached();
    await settle();
    expect(web.webPush()).toEqual({ state: "on", working: false });
  });

  it("the browser tells of the permission before it answers the question: still not on until it is", async () => {
    await start({ reach: async () => Promise.reject(new Error("push service error")) });
    await arrive();
    const seen = [];
    web.watchWebPush(() => seen.push(web.webPush().state));
    await web.turnOnWebPush();
    await settle();
    expect(seen).not.toContain("on");
    expect(web.webPush()).toEqual({ state: "failed", working: false });
  });

  it.each([
    ["the person refuses", "denied", "blocked"],
    ["the question is waved away", "default", "ask"],
  ])("%s", async (_name, answer, then) => {
    await start({ answer });
    await arrive();
    await web.turnOnWebPush();
    await settle();
    expect(stands()).toBe(then);
    expect(browser.order).toEqual(["ask"]);
  });

  it("the push service cannot be reached: failed; 重试 goes the whole way again", async () => {
    await start({ reach: async () => Promise.reject(new Error("push service error")) });
    await arrive();
    await web.turnOnWebPush();
    await settle();
    expect(web.webPush()).toEqual({ state: "failed", working: false });
    browser.reach = async () => {};
    await web.turnOnWebPush();
    await settle();
    expect(stands()).toBe("on");
  });

  it("no answer in 20 s: failed", async () => {
    vi.useFakeTimers();
    await start({ reach: () => new Promise(() => {}) });
    await arrive();
    web.turnOnWebPush();
    await vi.advanceTimersByTimeAsync(web.SUBSCRIBE_MS - 1);
    expect(stands()).toBe("ask");
    await vi.advanceTimersByTimeAsync(1);
    expect(web.SUBSCRIBE_MS).toBe(20_000);
    expect(web.webPush()).toEqual({ state: "failed", working: false });
  });

  it.each([
    ["a push service nobody knows (400): failed, not tried again", 400, 1],
    ["the service in trouble (500): once more, then failed", 500, 2],
  ])("%s", async (_name, status, times) => {
    await start();
    api.registerWebPush.mockImplementation(async () => Promise.reject(Object.assign(new Error("push_service_unknown"), { status })));
    await arrive();
    await web.turnOnWebPush();
    await settle();
    expect(stands()).toBe("failed");
    expect(api.registerWebPush).toHaveBeenCalledTimes(times);
  });
});

describe("allowed before", () => {
  it("registers without a word after the sign-in, and again each time the connection comes back", async () => {
    await start({ permission: "granted" });
    await arrive();
    expect(stands()).toBe("on");
    web.heardSite({ webPushKey: KEY });
    await settle();
    expect(api.registerWebPush).toHaveBeenCalledTimes(2);
    expect(browser.made).toBe(1);
    expect(window.Notification.requestPermission).not.toHaveBeenCalled();
  });

  it("the service's key changed: another subscription, with the new one", async () => {
    await start({ permission: "granted" });
    await arrive();
    const other = siteKey(9);
    web.heardSite({ webPushKey: other });
    await settle();
    expect(browser.keyHeld()).toBe(other);
    expect(api.registerWebPush.mock.lastCall[0].endpoint).toBe("https://push.example/2");
    expect(stands()).toBe("on");
  });

  it("the browser gave the subscription another address: the service is told", async () => {
    await start({ permission: "granted" });
    await arrive();
    browser.hold();
    web.heardSite({ webPushKey: KEY });
    await settle();
    expect(api.registerWebPush.mock.lastCall[0].endpoint).toBe("https://push.example/2");
  });

  it("the next visit of the same person says 打开 at once, before the service has answered again", async () => {
    await start({ permission: "granted" });
    await arrive();
    browser.reach = () => new Promise(() => {});
    api.registerWebPush.mockImplementation(() => new Promise(() => {}));
    await load();
    await arrive();
    expect(stands()).toBe("on");
  });
});

describe("关闭", () => {
  it("the service lets this browser go, the address is given up, what is shown closes; it stays off on every visit, for this browser", async () => {
    await start({ permission: "granted" });
    await arrive();
    browser.show({ tag: "c", seq: 1 });
    browser.order.length = 0;
    const done = web.turnOffWebPush();
    expect(stands()).toBe("off");
    await done;
    expect(browser.order).toEqual(["DELETE", "unsubscribe 1"]);
    expect(browser.shown).toEqual([]);
    await load();
    await arrive();
    expect(stands()).toBe("off");
    expect(browser.order).toEqual(["DELETE", "unsubscribe 1"]);
    await web.turnOnWebPush();
    await settle();
    expect(stands()).toBe("on");
  });

  it("打开 pressed while it is still being let go: registered after that, so that it stays", async () => {
    await start({ permission: "granted" });
    await arrive();
    let gone;
    api.removePushDevice.mockImplementation(() => new Promise((resolve) => (gone = () => (browser.order.push("DELETE"), resolve()))));
    browser.order.length = 0;
    web.turnOffWebPush();
    await settle();
    web.turnOnWebPush();
    await settle();
    expect(api.registerWebPush).toHaveBeenCalledTimes(1);
    gone();
    await settle();
    expect(browser.order).toEqual(["unsubscribe 1", "ask", "DELETE", "register", "subscribe", "POST"]);
    expect(stands()).toBe("on");
  });

  it("turned off in another tab: off here too", async () => {
    await start({ permission: "granted" });
    await arrive();
    localStorage.setItem(web.OFF_KEY, "1");
    window.dispatchEvent(new StorageEvent("storage", { key: web.OFF_KEY, newValue: "1" }));
    expect(stands()).toBe("off");
  });
});

describe("one person's words never reach the next on the same browser", () => {
  it("a sign-out unregisters, gives up the address and closes what is shown, all before the session ends", async () => {
    await start({ permission: "granted" });
    await arrive();
    browser.show({ tag: "c", seq: 1 });
    browser.order.length = 0;
    await web.unregisterWebPush(api);
    expect(browser.order).toEqual(["DELETE", "unsubscribe 1"]);
    expect(browser.shown).toEqual([]);
  });

  it("nothing was registered: a sign-out sends nothing", async () => {
    await start();
    await arrive();
    await web.unregisterWebPush(api);
    expect(browser.order).toEqual([]);
  });

  it("a service that does not answer holds a sign-out up for a few seconds only, and its request is dropped", async () => {
    vi.useFakeTimers();
    await start({ permission: "granted" });
    await arrive();
    let signal;
    api.removePushDevice.mockImplementation((options) => new Promise(() => (signal = options.signal)));
    let out = false;
    web.unregisterWebPush(api).then(() => (out = true));
    await vi.advanceTimersByTimeAsync(UNBIND_MS);
    expect(out).toBe(true);
    expect(signal.aborted).toBe(true);
    await settle();
    expect(browser.subscription).toBeNull();
  });

  it("a sign-out that failed: the same person is registered again", async () => {
    await start({ permission: "granted" });
    await arrive();
    await web.unregisterWebPush(api);
    web.webPushSignedIn(ANN, api);
    await settle();
    expect(stands()).toBe("on");
    expect(browser.subscription.endpoint).toBe("https://push.example/2");
    expect(api.registerWebPush.mock.lastCall[0].endpoint).toBe("https://push.example/2");
  });

  it("a session that ended by itself: what is shown closes and the address is given up", async () => {
    await start({ permission: "granted" });
    await arrive();
    browser.show({ tag: "c", seq: 1 });
    web.webPushSessionEnded();
    await settle();
    expect(browser.shown).toEqual([]);
    expect(browser.subscription).toBeNull();
    expect(stands()).toBe("unsupported");
  });

  it("a page that opens and finds nobody signed in does the same", async () => {
    await start({ permission: "granted" });
    browser.hold();
    browser.show({ tag: "c", seq: 1 });
    web.webPushSessionEnded();
    await settle();
    expect(browser.shown).toEqual([]);
    expect(browser.subscription).toBeNull();
  });

  it("somebody else than it last registered for: first everything of the other goes, then the new one gets an address of their own", async () => {
    await start({ permission: "granted" });
    await arrive(ANN);
    browser.show({ tag: "c", seq: 1 });
    await load();
    browser.order.length = 0;
    await arrive(BO);
    expect(browser.order).toEqual(["unsubscribe 1", "register", "subscribe", "POST"]);
    expect(browser.shown).toEqual([]);
    expect(api.registerWebPush.mock.lastCall[0].endpoint).toBe("https://push.example/2");
  });

  it("it is not known whom it was registered for (the storage was cleared): the same", async () => {
    await start({ permission: "granted" });
    await arrive();
    localStorage.clear();
    await load();
    await arrive();
    expect(browser.order.filter((x) => x.startsWith("unsubscribe"))).toEqual(["unsubscribe 1"]);
    expect(browser.subscription.endpoint).toBe("https://push.example/2");
  });

  it("an answer that comes after the session ended changes nothing", async () => {
    let answer;
    await start({ permission: "granted" });
    api.registerWebPush.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await arrive();
    web.webPushSessionEnded();
    answer({ ok: true });
    await settle();
    expect(stands()).toBe("unsupported");
    expect(browser.subscription).toBeNull();
  });

  it("a tab left behind learns late that its session is over: what somebody else has here since then stays", async () => {
    await start({ permission: "granted" });
    await arrive(ANN);
    const left = web;
    await load();
    await arrive(BO);
    browser.show({ tag: "c", seq: 1 });
    left.webPushSessionEnded();
    await settle();
    expect(browser.shown).toHaveLength(1);
    expect(browser.subscription.endpoint).toBe("https://push.example/2");
  });

  it("... and when the same person has signed in anew since: what the late tab gave up is made again for them", async () => {
    await start({ permission: "granted" });
    await arrive(ANN);
    const left = web;
    await load();
    await arrive(ANN);
    left.webPushSessionEnded();
    await settle();
    expect(browser.subscription).toBeNull();
    window.dispatchEvent(new StorageEvent("storage", { key: web.FOR_KEY, newValue: null }));
    await settle();
    expect(browser.subscription.endpoint).toBe("https://push.example/2");
    expect(browser.order.at(-1)).toBe("POST");
    expect(stands()).toBe("on");
    expect(localStorage.getItem(web.FOR_KEY)).toBe(ANN);
  });

  it("... but a tab that slept, and hears only now that it was given up, leaves it to whoever is here since", async () => {
    await start({ permission: "granted" });
    await arrive(ANN);
    const slept = web;
    await load();
    await arrive(BO);
    browser.show({ tag: "c", seq: 1 });
    browser.order.length = 0;
    window.dispatchEvent(new StorageEvent("storage", { key: web.FOR_KEY, newValue: null }));
    await settle();
    slept.webPushSessionEnded();
    await settle();
    expect(browser.order).toEqual([]);
    expect(browser.shown).toHaveLength(1);
    expect(localStorage.getItem(web.FOR_KEY)).toBe(BO);
  });

  it("a storage that refuses: everything still works in this page, and off stays off", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    await start({ permission: "granted" });
    await arrive();
    expect(stands()).toBe("on");
    await web.turnOffWebPush();
    web.heardSite({ webPushKey: KEY });
    await settle();
    expect(stands()).toBe("off");
  });

  it("neither the address nor a key of the subscription is kept or logged", async () => {
    const logs = ["log", "info", "warn", "error", "debug"].map((name) => vi.spyOn(console, name));
    await start({ permission: "granted" });
    api.registerWebPush.mockImplementation(async () => Promise.reject(new Error("https://push.example/1 p-1 a-1")));
    await arrive();
    expect(stands()).toBe("failed");
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/push\.example|p-1|a-1/);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});

describe("the worker's messages", () => {
  it("a click: the address is opened the way a tapped one of the app is, checked by the same rule", async () => {
    await start();
    const bridge = await import("../src/shell/bridge.js");
    const opened = [];
    const off = bridge.watchOpen(() => opened.push(bridge.takeOpen()));
    const chat = "/chat/00000000-0000-4000-8000-0000000000c1";
    for (const path of [chat, "https://evil.example/chat/x", "//evil.example", "/api/me", 5, undefined]) browser.say({ type: "open", path });
    browser.say(null);
    off();
    expect(opened).toEqual([chat]);
  });

  it("one was shown: whoever closes what is read is told", async () => {
    await start();
    const told = vi.fn();
    const off = web.watchShown(told);
    browser.say({ type: "shown" });
    expect(told).toHaveBeenCalledTimes(1);
    off();
    browser.say({ type: "shown" });
    expect(told).toHaveBeenCalledTimes(1);
  });

  it("clearShown closes what is asked for, and nothing else", async () => {
    await start({ permission: "granted" });
    browser.hold();
    browser.show({ tag: "c1", seq: 4 });
    browser.show({ tag: "c2", seq: 9 });
    await web.clearShown(({ tag }) => tag === "c1");
    expect(browser.shown.map((n) => n.tag)).toEqual(["c2"]);
  });
});
