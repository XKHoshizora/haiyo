// @vitest-environment jsdom
// The page's own files do not come (public/theme.js, index.html `.opening`): a line that drops, or a page kept from before a deployment. The person
// is told in one line, with a button; the page loads itself again once the server answers, and never in a loop; a slow file is not a failure.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const source = (file) => readFileSync(path.join(import.meta.dirname, "..", file), "utf8");
const boot = source("public/theme.js");
const body = /<body>([^]*?)<script/.exec(source("index.html"))[1];

const html = document.documentElement;
const state = () => html.getAttribute("data-opening");
const line = () => document.querySelector('.opening [role="alert"] span').textContent;
const button = () => document.querySelector(".opening a");
const online = async () => new Response('<script src="/theme.js"></script>');
const offline = async () => Promise.reject(new TypeError("Failed to fetch"));

let kept;
let reload;
let fetch;
let win;
/** The page loaded (again): its script runs, in a window of its own; the tab's storage stays. */
function open() {
  win?.stop();
  document.body.innerHTML = body;
  html.removeAttribute("data-opening");
  const target = new EventTarget();
  const heard = vi.spyOn(document, "addEventListener");
  win = Object.assign(target, {
    localStorage: { getItem: () => null },
    sessionStorage: kept,
    matchMedia: () => ({ matches: false }),
    location: { origin: "https://haiyo.test", reload },
    fetch,
  });
  new Function("window", "document", boot)(win, document);
  const added = heard.mock.calls.map((args) => [...args]);
  heard.mockRestore();
  win.stop = () => added.forEach((args) => document.removeEventListener(...args));
}
/** A file of the page's fails: a script, a style. */
const fails = (tag, attributes) => win.dispatchEvent(Object.defineProperty(new Event("error"), "target", { value: Object.assign(document.createElement(tag), attributes) }));
const script = () => fails("script", { type: "module", src: "https://haiyo.test/assets/index-a.js" });
const pass = (ms) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  const items = new Map();
  kept = { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => items.set(k, v), removeItem: (k) => items.delete(k) };
  reload = vi.fn();
  fetch = vi.fn(online);
  open();
});
afterEach(() => {
  win.stop();
  win = undefined;
  html.removeAttribute("data-opening");
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("the page's own files do not come", () => {
  it("a file that is only slow: nothing is asked, nothing said, however long it takes", async () => {
    await pass(10 * 60_000);
    window.dispatchEvent(new Event("online"));
    win.dispatchEvent(new Event("online"));
    expect([state(), fetch.mock.calls.length, reload.mock.calls.length]).toEqual(["", 0, 0]);
  });

  it.each([
    ["the script", script],
    ["a style", () => fails("link", { rel: "stylesheet", href: "https://haiyo.test/assets/index-a.css" })],
    ["the script in development", () => fails("script", { type: "module", src: "https://haiyo.test/src/main.jsx" })],
  ])("%s, and the server answers (a page from before a deployment): after two seconds it loads itself again, and says nothing", async (_what, fail) => {
    fail();
    expect(state()).toBe("failed");
    await pass(1999);
    expect(reload).not.toHaveBeenCalled();
    await pass(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(state()).toBe("failed");
  });

  it.each([
    ["an extension's script", "script", { src: "chrome-extension://abc/assets/a.js" }],
    ["a translator's script", "script", { src: "https://translate.test/assets/element.js" }],
    ["a script of an address that only begins as ours", "script", { src: "https://haiyo.test.example/assets/a.js" }],
    ["a script of ours that is no part of the app", "script", { src: "https://haiyo.test/cdn-cgi/beacon.js" }],
    ["a script with no address", "script", {}],
    ["an extension's style", "link", { rel: "stylesheet", href: "chrome-extension://abc/assets/a.css" }],
  ])("%s does not come: that is not the page's own, and nothing is asked, said or loaded again", async (_what, tag, attributes) => {
    fails(tag, attributes);
    await pass(60_000);
    expect([state(), fetch.mock.calls.length, reload.mock.calls.length]).toEqual(["", 0, 0]);
  });

  it("the server does not answer: one line says so, with a button; it is asked again, less often each time, and loaded once it answers", async () => {
    fetch.mockImplementation(offline);
    script();
    await pass(0);
    expect([state(), line(), button().textContent]).toEqual(["said", "没能打开，请检查网络后重新加载", "重新加载"]);
    await pass(5000 + 10_000 + 20_000);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(reload).not.toHaveBeenCalled();
    fetch.mockImplementation(online);
    await pass(40_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("the network is back: it loads itself again at once; so when the page is looked at again", async () => {
    for (const back of [() => win.dispatchEvent(new Event("online")), () => document.dispatchEvent(new Event("visibilitychange"))]) {
      reload.mockClear();
      open();
      fetch.mockImplementation(offline);
      script();
      await pass(0);
      fetch.mockImplementation(online);
      back();
      await pass(0);
      expect(reload).toHaveBeenCalledTimes(1);
    }
  });

  it("the server answers and the file never comes: three times in a row, each after a longer wait, then the line and no more; a tap begins anew", async () => {
    for (const wait of [2000, 10_000, 30_000]) {
      reload.mockClear();
      open();
      script();
      await pass(wait - 1);
      expect(reload).not.toHaveBeenCalled();
      await pass(1);
      expect(reload).toHaveBeenCalledTimes(1);
      // (The first time without a word; after that the person is told, whatever is still tried.)
      expect(state()).toBe(wait === 2000 ? "failed" : "said");
    }
    reload.mockClear();
    open();
    script();
    await pass(0);
    expect(state()).toBe("said");
    await pass(5 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    button().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(reload).toHaveBeenCalledTimes(1);
    open();
    script();
    await pass(2000);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("the file never comes and the line comes and goes: three times as well, however long that takes; a page that has opened ends the row", async () => {
    const lostAndBack = async () => {
      reload.mockClear();
      open();
      fetch.mockImplementation(offline);
      script();
      await pass(60 * 60_000);
      fetch.mockImplementation(online);
      win.dispatchEvent(new Event("online"));
      await pass(60 * 60_000);
      return reload.mock.calls.length;
    };
    const times = [];
    for (let i = 0; i < 5; i += 1) times.push(await lostAndBack());
    expect(times).toEqual([1, 1, 1, 0, 0]);
    expect([state(), line(), button().textContent]).toEqual(["said", "没能打开，请检查网络后重新加载", "重新加载"]);
    // (Every file of the page came.)
    open();
    win.dispatchEvent(new Event("load"));
    expect(await lostAndBack()).toBe(1);
    // (The page is loaded as well where a file of it did not come: that ends nothing.)
    win.dispatchEvent(new Event("load"));
    expect([await lostAndBack(), await lostAndBack(), await lostAndBack()]).toEqual([1, 1, 0]);
  });

  it("no answer at all, neither yes nor no: after ten seconds the line, and the server is asked again; its answer then is one of the row", async () => {
    fetch.mockImplementation(() => new Promise(() => {}));
    script();
    await pass(9999);
    expect(state()).toBe("failed");
    await pass(1);
    expect(state()).toBe("said");
    fetch.mockImplementation(online);
    await pass(5000 + 1999);
    expect([fetch.mock.calls.length, reload.mock.calls.length]).toEqual([2, 0]);
    await pass(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a tab that keeps nothing: it cannot count, so it never loads itself again while the server is there; it says so", async () => {
    kept.getItem = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    open();
    script();
    await pass(60_000);
    expect(reload).not.toHaveBeenCalled();
    expect(state()).toBe("said");
  });

  it("a tab whose storage is full: it can be read, and takes nothing more; the line with its button is said, and the button works", async () => {
    kept.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    open();
    script();
    await pass(60_000);
    expect(reload).not.toHaveBeenCalled();
    expect([state(), line()]).toEqual(["said", "没能打开，请检查网络后重新加载"]);
    button().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("another page answers in its place (a hotel's sign-in), or a service that is starting: that is no answer", async () => {
    for (const answer of [async () => new Response("<html>Wi-Fi</html>"), async () => new Response("/theme.js", { status: 503 })]) {
      open();
      fetch.mockImplementation(answer);
      script();
      await pass(4000);
      expect(reload).not.toHaveBeenCalled();
      expect(state()).toBe("said");
    }
  });

  it("a script the browser cannot read, or that stops: what to do is said, and nothing is loaded again; another's script, or one once the app is there, is not ours", async () => {
    const stops = (message, filename) => win.dispatchEvent(Object.assign(new Event("error"), { message, filename }));
    stops("Uncaught TypeError: x", "chrome-extension://abc/content.js");
    expect(state()).toBe("");
    stops("SyntaxError: Invalid regular expression: invalid group specifier name", "https://haiyo.test/assets/index-a.js");
    expect([state(), line()]).toEqual(["said", "浏览器版本太旧，请更新浏览器或系统后再打开"]);
    open();
    stops("Uncaught TypeError: x is not a function", "https://haiyo.test/assets/index-a.js");
    expect([state(), line()]).toEqual(["said", "出了点问题，请重新加载"]);
    await pass(60_000);
    open();
    document.querySelector(".opening").remove();
    script();
    await pass(60_000);
    expect([state(), fetch.mock.calls.length, reload.mock.calls.length]).toEqual(["", 0, 0]);
  });

  // (Nothing of ours runs then: the stylesheet of the page itself, and a link that needs no script.)
  it("theme.js itself does not come: the line shows by itself after twenty seconds, and its link loads the page", () => {
    const page = source("index.html");
    expect(page).toMatch(/:root:not\(\[data-opening\]\) \.opening \[role="alert"\] \{ animation: said 0s 20s forwards; \}/);
    expect(page).toContain('<a href="">重新加载</a>');
  });
});
