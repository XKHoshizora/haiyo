// The page's service worker (public/sw.js), loaded as it is served, over a stand-in for the browser: what a push shows in every order messages,
// repeats and recalls can come in, and where a click leads.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { LEGAL_PATHS } from "../src/legal/docs.js";

const SOURCE = readFileSync(path.join(import.meta.dirname, "..", "public", "sw.js"), "utf8");
const ORIGIN = "https://haiyo.test";
const CHAT = "00000000-0000-4000-8000-0000000000c1";
const OTHER = "00000000-0000-4000-8000-0000000000c2";
const MARK = "/assets/agent-family-mark-v2.png";

/** A window of the site: `focused`, and the messages it was sent. */
function windowAt(address, { focused = false, focus } = {}) {
  const w = { url: ORIGIN + address, focused, heard: [], postMessage: (m) => w.heard.push(m) };
  w.focus = vi.fn(focus ?? (async () => ((w.focused = true), w)));
  return w;
}

function startWorker({ windows = [], lookup } = {}) {
  const listeners = {};
  /** What stands on the screen, oldest first; `rang`: whether each showing made a sound. */
  const standing = [];
  const showings = [];
  const registration = {
    getNotifications: vi.fn(lookup ?? (async ({ tag } = {}) => standing.filter((n) => tag === undefined || n.tag === tag))),
    showNotification: vi.fn(async (title, options) => {
      const n = { title, ...options, close: () => standing.includes(n) && standing.splice(standing.indexOf(n), 1) };
      standing.push(n);
      showings.push(n);
    }),
  };
  const self = {
    location: new URL("/sw.js", ORIGIN),
    registration,
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(async () => {}), matchAll: vi.fn(async () => windows), openWindow: vi.fn(async () => null) },
    addEventListener: (name, fn) => (listeners[name] = fn),
  };
  new Function("self", SOURCE)(self);
  /** Sends an event and resolves once everything it asked the browser to wait for is done. */
  const dispatch = async (name, detail = {}) => {
    const waits = [];
    listeners[name]({ ...detail, waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  };
  const data = (payload) => (payload === undefined ? null : { json: () => (typeof payload === "string" ? JSON.parse(payload) : structuredClone(payload)) });
  return { self, listeners, standing, showings, registration, dispatch, push: (payload) => dispatch("push", { data: data(payload) }) };
}

const message = (seq, over = {}) => ({ tag: CHAT, title: "小安", body: `第 ${seq} 句`, path: `/chat/${CHAT}`, seq, ...over });
const recall = (seq) => message(seq, { title: "Haiyo", body: "一条消息已撤回", quiet: true });
const bodies = (worker) => worker.standing.map((n) => n.body);
const lastSilent = (worker) => worker.showings.at(-1).silent;

describe("what a push shows", () => {
  it("a message: its words, the sender's picture, one per chat; it rings", async () => {
    const worker = startWorker();
    await worker.push(message(4, { icon: `${ORIGIN}/a/face.png` }));
    expect(worker.registration.showNotification).toHaveBeenCalledWith("小安", expect.objectContaining({ body: "第 4 句", icon: `${ORIGIN}/a/face.png`, tag: CHAT, silent: false }));
    expect(worker.showings[0]).not.toHaveProperty("renotify");
  });

  it("without a picture: the product's mark", async () => {
    const worker = startWorker();
    await worker.push(message(1));
    expect(worker.showings[0].icon).toBe(MARK);
  });

  it("a later message takes the earlier one's place, closed first, and rings; another chat's stays", async () => {
    const worker = startWorker();
    await worker.push(message(4));
    await worker.push(message(9, { tag: OTHER }));
    await worker.push(message(5));
    expect(bodies(worker)).toEqual(["第 9 句", "第 5 句"]);
    expect(lastSilent(worker)).toBe(false);
  });

  it.each([
    ["an older one that comes late", 3],
    ["the same one again", 4],
  ])("%s: what stands is shown again, without a sound", async (_name, seq) => {
    const worker = startWorker();
    await worker.push(message(4));
    await worker.push(message(seq, { body: "别的话" }));
    expect(bodies(worker)).toEqual(["第 4 句"]);
    expect(worker.showings).toHaveLength(2);
    expect(lastSilent(worker)).toBe(true);
  });

  it("two at once are taken one after another, whichever is looked up faster", async () => {
    const worker = startWorker();
    await Promise.all([worker.push(message(5)), worker.push(message(4)), worker.push(message(6))]);
    expect(bodies(worker)).toEqual(["第 6 句"]);
    expect(worker.showings.map((n) => [n.body, n.silent])).toEqual([["第 5 句", false], ["第 5 句", true], ["第 6 句", false]]);
  });

  it("one that could not be shown does not hold up the next", async () => {
    const worker = startWorker();
    worker.registration.showNotification.mockRejectedValueOnce(new TypeError("no permission"));
    await expect(worker.push(message(4))).rejects.toThrow();
    await worker.push(message(5));
    expect(bodies(worker)).toEqual(["第 5 句"]);
  });

  describe("a recalled message's line", () => {
    it("takes the place of its own message, without a sound", async () => {
      const worker = startWorker();
      await worker.push(message(4));
      await worker.push(recall(4));
      expect(bodies(worker)).toEqual(["一条消息已撤回"]);
      expect(lastSilent(worker)).toBe(true);
    });

    it.each([
      ["a later", 5],
      ["an earlier", 3],
    ])("where %s message stands for that chat, that one is shown again, without a sound", async (_name, seq) => {
      const worker = startWorker();
      await worker.push(message(seq));
      await worker.push(recall(4));
      expect(bodies(worker)).toEqual([`第 ${seq} 句`]);
      expect(worker.showings).toHaveLength(2);
      expect(lastSilent(worker)).toBe(true);
    });

    it("where nothing stands, the line, without a sound", async () => {
      const worker = startWorker();
      await worker.push(recall(4));
      expect(bodies(worker)).toEqual(["一条消息已撤回"]);
      expect(lastSilent(worker)).toBe(true);
    });

    it("the recalled words never come back: their push arrives after the line, or again", async () => {
      const worker = startWorker();
      await worker.push(recall(4));
      await worker.push(message(4));
      expect(bodies(worker)).toEqual(["一条消息已撤回"]);
      expect(lastSilent(worker)).toBe(true);
    });

    it("the next message after it is shown and rings", async () => {
      const worker = startWorker();
      await worker.push(message(4));
      await worker.push(recall(4));
      await worker.push(message(5));
      expect(bodies(worker)).toEqual(["第 5 句"]);
      expect(lastSilent(worker)).toBe(false);
    });
  });

  it("what has no number is always shown and rings, over whatever stood there; a message after it too", async () => {
    const worker = startWorker();
    const request = { tag: "requests", title: "Haiyo", body: "你有新的申请", path: "/contacts" };
    await worker.push(request);
    await worker.push({ ...request, body: "阿波想加你为好友" });
    expect(bodies(worker)).toEqual(["阿波想加你为好友"]);
    expect(lastSilent(worker)).toBe(false);
    await worker.push(message(4));
    await worker.push(message(undefined, { body: "你被拉进了群" }));
    expect(lastSilent(worker)).toBe(false);
    await worker.push(message(5));
    expect(bodies(worker)).toEqual(["阿波想加你为好友", "第 5 句"]);
    expect(lastSilent(worker)).toBe(false);
  });

  it("while a window of ours has the focus: shown, without a sound", async () => {
    const worker = startWorker({ windows: [windowAt("/", { focused: true })] });
    await worker.push(message(4));
    expect(bodies(worker)).toEqual(["第 4 句"]);
    expect(lastSilent(worker)).toBe(true);
  });

  it.each([
    ["nothing", undefined],
    ["no JSON", "{"],
    ["JSON that is no notice", "[1]"],
    ["null", "null"],
    ["fields of other kinds", { tag: 5, title: "  ", body: null, path: {}, seq: "4", quiet: "yes", icon: 1 }],
  ])("%s: the product's name and 你有新消息, and it rings", async (_name, payload) => {
    const worker = startWorker();
    await worker.push(payload);
    expect(worker.standing).toHaveLength(1);
    expect(worker.standing[0]).toMatchObject({ title: "Haiyo", body: "你有新消息", icon: MARK, silent: false });
    await worker.dispatch("notificationclick", { notification: worker.standing[0] });
    expect(worker.self.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/`);
  });

  it("one without a tag closes nothing of the others", async () => {
    const worker = startWorker();
    await worker.push(message(4));
    await worker.push(undefined);
    expect(bodies(worker)).toEqual(["第 4 句", "你有新消息"]);
  });

  it("where the browser cannot say what stands, it is shown all the same", async () => {
    const worker = startWorker({ lookup: async () => Promise.reject(new Error("no")) });
    await worker.push(message(4));
    expect(bodies(worker)).toEqual(["第 4 句"]);
  });

  it("the open pages are told, so that one already read there is closed", async () => {
    const page = windowAt("/");
    const worker = startWorker({ windows: [page] });
    await worker.push(message(4));
    expect(page.heard).toEqual([{ type: "shown" }]);
  });
});

describe("a click", () => {
  const shown = async (worker, payload = message(4)) => {
    await worker.push(payload);
    for (const w of await worker.self.clients.matchAll()) w.heard.length = 0;
    return worker.standing[0];
  };
  const click = async (worker, payload) => worker.dispatch("notificationclick", { notification: await shown(worker, payload) });

  it("comes to the window last used, which opens the chat itself; the notification goes", async () => {
    const [used, older] = [windowAt("/settings"), windowAt("/")];
    const worker = startWorker({ windows: [used, older] });
    await click(worker);
    expect(used.focus).toHaveBeenCalledTimes(1);
    expect(used.heard).toEqual([{ type: "open", path: `/chat/${CHAT}` }]);
    expect(older.heard).toEqual([]);
    expect(worker.self.clients.openWindow).not.toHaveBeenCalled();
    expect(worker.standing).toEqual([]);
    expect(worker.self.clients.matchAll).toHaveBeenLastCalledWith({ type: "window", includeUncontrolled: true });
  });

  it("no window of ours: a new one at the chat", async () => {
    const worker = startWorker();
    await click(worker);
    expect(worker.self.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/chat/${CHAT}`);
  });

  it("a public page or a file open in a tab of its own is not the app: passed over", async () => {
    const beside = [...Object.values(LEGAL_PATHS), "/connect", "/api/attachments/x"].map((at) => windowAt(at));
    const app = windowAt("/contacts");
    const worker = startWorker({ windows: [...beside, app] });
    await click(worker);
    expect(app.heard).toHaveLength(1);
    const alone = startWorker({ windows: beside });
    await click(alone);
    for (const w of beside) expect(w.focus).not.toHaveBeenCalled();
    expect(alone.self.clients.openWindow).toHaveBeenCalledTimes(1);
  });

  it("a window that will not come to the front: a new one", async () => {
    const stuck = windowAt("/", { focus: async () => Promise.reject(new Error("no")) });
    const worker = startWorker({ windows: [stuck] });
    await click(worker);
    expect(worker.self.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/chat/${CHAT}`);
  });

  it.each(["https://evil.example/chat/x", "//evil.example/x", "javascript:alert(1)", "http://["])("never opens an address off its own site (%s): the app's first page", async (address) => {
    const worker = startWorker();
    await click(worker, message(4, { path: address }));
    expect(worker.self.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/`);
  });
});

describe("the worker itself", () => {
  it("is there at once in every open page, and answers no request (so it can never serve an old page)", async () => {
    const worker = startWorker();
    await worker.dispatch("install");
    await worker.dispatch("activate");
    expect(worker.self.skipWaiting).toHaveBeenCalled();
    expect(worker.self.clients.claim).toHaveBeenCalled();
    expect(Object.keys(worker.listeners).sort()).toEqual(["activate", "install", "notificationclick", "push"]);
    expect(SOURCE).not.toMatch(/\bcaches\b|^\s*import\b|importScripts/m);
  });
});
