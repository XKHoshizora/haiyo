// Notifications in a browser: the bar over the chats, the line in 设置 → 通知, and the worker (public/sw.js) as the browser runs it — what a push
// shows, that reading closes it, where a click leads, and that a sign-out leaves nothing. No push service is reached and the suite's browser may show
// no notification: the browser's question, `pushManager.subscribe` and the screen notifications stand on are stood in for; a push is handed to the
// worker by the browser's own tools (Chromium's alone).
// NOTIFY_SHOTS=<folder> saves pictures of the bar and the setting there: 1280 px, 390 px and 320 px wide, light and dark.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { befriend, sendApi } from "./support/accounts.mjs";
import { chatPane, goTo, listRow, signOutUi, toList } from "./support/app.mjs";
import { expect, test } from "./support/fixtures.mjs";

const SHOTS = (process.env.NOTIFY_SHOTS ?? "").trim();
const SIZES = { 1280: { width: 1280, height: 800 }, 390: { width: 390, height: 844 }, 320: { width: 320, height: 640 } };
/** A key of the right shape; nothing is signed with it. */
const KEY = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url");
const BLOCKED = "浏览器拦住了提醒。点地址栏旁边的图标，把「通知」改成「允许」。";
const FAILED = "这个浏览器现在收不到提醒。";

/**
 * Runs in every document before the app: the browser's question (answered `window.__answer`) and an address that leads nowhere, each kept over a
 * reload; and the service's half, its key and a browser registered (`window.__registered`: what was sent). The latter in the page and not by
 * `route`: WebKit asks no route any more once a worker has the page.
 */
function standIns(key) {
  const ask = window.fetch;
  window.__registered = [];
  window.fetch = async (input, init) => {
    const at = new URL(input?.url ?? input, location.href).pathname;
    if (at === "/api/push/web") {
      window.__registered.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    const res = await ask(input, init);
    return at === "/api/site" && res.ok ? Response.json({ ...(await res.json()), webPushKey: key }) : res;
  };
  const store = (name) => ({ get: () => localStorage.getItem(name), set: (v) => (v === null ? localStorage.removeItem(name) : localStorage.setItem(name, v)) });
  const permission = store("e2e.permission");
  const address = store("e2e.address");
  window.__answer = "granted";
  window.__reach = true;
  window.Notification = {
    get permission() {
      return permission.get() ?? "default";
    },
    requestPermission: async () => {
      if (window.Notification.permission === "default" && window.__answer !== "default") permission.set(window.__answer);
      return window.Notification.permission;
    },
  };
  window.PushManager ??= function PushManager() {};
  const held = (endpoint) =>
    endpoint && {
      endpoint,
      options: { applicationServerKey: null },
      toJSON: () => ({ endpoint, expirationTime: null, keys: { p256dh: "p", auth: "a" } }),
      unsubscribe: async () => (address.set(null), true),
    };
  const pushManager = {
    getSubscription: async () => held(address.get()),
    subscribe: async () => {
      if (!window.__reach) throw new DOMException("push service not available", "AbortError");
      if (!address.get()) address.set("https://push.example/one");
      return held(address.get());
    },
  };
  const { prototype } = window.ServiceWorkerRegistration;
  Object.defineProperty(prototype, "pushManager", { configurable: true, get: () => pushManager });
  // (What stands on the worker's screen below, asked of the worker; nothing while it has none.)
  prototype.getNotifications = async function getNotifications() {
    const { port1, port2 } = new MessageChannel();
    this.active?.postMessage({ e2e: "standing" }, [port2]);
    const standing = await new Promise((resolve) => {
      port1.onmessage = (e) => resolve(e.data);
      setTimeout(() => resolve([]), 500);
    });
    return standing.map((n) => ({ ...n, close: () => this.active.postMessage({ e2e: "close", id: n.id }) }));
  };
}

/** Runs in the worker: a screen of its own, and a click on what stands there. */
function screenInWorker() {
  let standing = [];
  let ids = 0;
  const close = (id) => (standing = standing.filter((n) => n.id !== id));
  const { prototype } = self.ServiceWorkerRegistration;
  prototype.showNotification = async (title, options) => void standing.push({ id: (ids += 1), title, ...options });
  prototype.getNotifications = async ({ tag } = {}) => standing.filter((n) => tag === undefined || n.tag === tag).map((n) => ({ ...n, close: () => close(n.id) }));
  self.addEventListener("message", ({ data, ports }) => (data.e2e === "close" ? close(data.id) : ports[0]?.postMessage(standing)));
  // (Only a real click lets a worker bring a window forward.)
  self.WindowClient.prototype.focus = async function focus() {
    return this;
  };
  self.clickFirst = async () => {
    const [notification] = await self.registration.getNotifications();
    const event = new Event("notificationclick");
    let done;
    self.dispatchEvent(Object.assign(event, { notification, waitUntil: (p) => (done = p) }));
    await done;
  };
}

/** What this document sent to be registered, in order. */
const registered = (page) => page.evaluate(() => window.__registered);
const bar = (page) => page.locator(".notify-bar");
const setting = (page) => page.locator(".list-col .notify-line");
const detail = (page) => page.getByRole("radiogroup", { name: "通知里显示什么" });
/** (The bar is settled as the list comes on the screen.) */
const listAgain = async (page) => {
  await goTo(page, "通讯录");
  await goTo(page, "消息");
};

async function look(page, name) {
  if (SHOTS === "") return;
  mkdirSync(SHOTS, { recursive: true });
  const before = page.viewportSize();
  for (const [width, size] of Object.entries(SIZES)) {
    await page.setViewportSize(size);
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(250);
      await page.screenshot({ path: path.join(SHOTS, `${name}-${width}-${colorScheme}.png`), animations: "disabled", caret: "hide" });
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize(before);
}

/** Two friends; ann's browser is stood in for, her app not open yet. */
async function pair(people) {
  const bo = await people.member("Bo", { open: false });
  const ann = await people.member("Ann", { open: false });
  const chat = await befriend(ann, bo);
  await sendApi(bo, chat, "晚上一起吃饭吗");
  await ann.context.addInitScript(standIns, KEY);
  return { ann, bo, chat };
}

test("the bar over the chats and the line in the settings: on, off, refused, not to be reached", async ({ people }) => {
  const { ann, bo } = await pair(people);
  const page = await people.openApp(ann);
  await expect(listRow(page, bo.displayName)).toBeVisible();
  if (!(await bar(page).isVisible())) await listAgain(page);
  await expect(bar(page)).toContainText("有新消息时提醒我");
  await look(page, "bar-ask");

  // Not one pixel wider than the screen, and its presses take a finger.
  await page.setViewportSize(SIZES[320]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  const open = bar(page).getByRole("button", { name: "打开" });
  expect((await open.boundingBox()).height).toBeGreaterThanOrEqual(44);

  // By the keyboard, where the push service cannot be reached, then where it can.
  await page.evaluate(() => (window.__reach = false));
  await open.focus();
  await page.keyboard.press("Enter");
  await expect(bar(page)).toContainText(FAILED);
  await expect(bar(page).getByRole("button", { name: "重试" })).toBeFocused();
  await look(page, "bar-failed");
  await page.evaluate(() => (window.__reach = true));
  await page.keyboard.press("Enter");
  await expect(bar(page)).toHaveCount(0);
  expect(await registered(page)).toEqual([{ endpoint: "https://push.example/one", keys: { p256dh: "p", auth: "a" } }]);
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  await page.setViewportSize(SIZES[1280]);

  await goTo(page, "设置");
  await expect(setting(page)).toContainText("新消息提醒");
  await expect(detail(page)).toBeVisible();
  await look(page, "settings-on");
  await setting(page).getByRole("button", { name: "关闭" }).focus();
  await page.keyboard.press("Enter");
  await expect(setting(page).getByRole("button", { name: "打开" })).toBeFocused();
  await expect(detail(page)).toHaveCount(0);
  await look(page, "settings-off");

  // Off is this browser's: it stays so, and the bar does not ask again.
  await page.reload();
  await expect(setting(page).getByRole("button", { name: "打开" })).toBeVisible();
  await goTo(page, "消息");
  await expect(listRow(page, bo.displayName)).toBeVisible();
  await expect(bar(page)).toHaveCount(0);

  await page.evaluate(() => localStorage.setItem("e2e.permission", "denied"));
  await page.reload();
  await goTo(page, "设置");
  await expect(setting(page)).toHaveText(BLOCKED);
  await look(page, "settings-blocked");
});

test("refused at the bar: it says how to allow it; closed, it stays closed", async ({ people }) => {
  const { ann, bo } = await pair(people);
  const page = await people.openApp(ann);
  await expect(listRow(page, bo.displayName)).toBeVisible();
  if (!(await bar(page).isVisible())) await listAgain(page);
  await page.evaluate(() => (window.__answer = "denied"));
  await bar(page).getByRole("button", { name: "打开" }).click();
  await expect(bar(page)).toHaveText(BLOCKED);
  await look(page, "bar-blocked");
  await bar(page).getByRole("button", { name: "关闭" }).click();
  await expect(bar(page)).toHaveCount(0);
  await page.evaluate(() => localStorage.removeItem("e2e.permission"));
  await page.reload();
  await expect(listRow(page, bo.displayName)).toBeVisible();
  await listAgain(page);
  await expect(bar(page)).toHaveCount(0);
});

test("a push is shown by the worker, goes when it is read, opens its chat when clicked, and a sign-out leaves nothing", async ({ people, browserName }) => {
  test.skip(browserName !== "chromium", "the worker is handed a push by Chromium's own tools");
  const { ann, bo, chat } = await pair(people);
  const page = await people.openApp(ann);
  await goTo(page, "设置");
  await setting(page).getByRole("button", { name: "打开" }).click();
  await expect.poll(() => registered(page)).toHaveLength(1);
  const [worker] = ann.context.serviceWorkers();
  await worker.evaluate(screenInWorker);

  const cdp = await ann.context.newCDPSession(page);
  const registration = new Promise((resolve) =>
    cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => registrations[0] && resolve(registrations[0].registrationId)),
  );
  await cdp.send("ServiceWorker.enable");
  const registrationId = await registration;
  const origin = new URL(page.url()).origin;
  const push = (data) => cdp.send("ServiceWorker.deliverPushMessage", { origin, registrationId, data: typeof data === "string" ? data : JSON.stringify(data) });
  const shown = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => `${n.title}：${n.body}`));
  const message = (seq, body) => ({ tag: chat, title: bo.displayName, body, path: `/chat/${chat}`, seq });

  // One a chat, whatever order they come in; a line that cannot be read still says something.
  await push(message(9, "到了吗"));
  await push(message(8, "我出门了"));
  await expect.poll(shown).toEqual([`${bo.displayName}：到了吗`]);
  await push({ ...message(9, "一条消息已撤回"), title: "Haiyo", quiet: true });
  await expect.poll(shown).toEqual(["Haiyo：一条消息已撤回"]);
  await push("?");
  await expect.poll(shown).toEqual(expect.arrayContaining(["Haiyo：一条消息已撤回", "Haiyo：你有新消息"]));
  await page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).forEach((n) => n.close()));

  // Read in the page: it goes from the screen.
  const { seq } = (await (await ann.request.get(`/api/conversations/${chat}/messages`)).json()).messages.at(-1);
  await push(message(seq, "晚上一起吃饭吗"));
  await expect.poll(shown).toHaveLength(1);
  await goTo(page, "消息");
  await listRow(page, bo.displayName).first().click();
  await expect(chatPane(page, bo.displayName)).toBeVisible();
  await expect.poll(shown).toEqual([]);

  // A click.
  await toList(page);
  await goTo(page, "设置");
  await push(message(seq + 5, "在楼下等你"));
  await expect.poll(shown).toHaveLength(1);
  await worker.evaluate(() => self.clickFirst());
  await expect(page).toHaveURL(new RegExp(`/chat/${chat}$`));
  await expect(chatPane(page, bo.displayName)).toBeVisible();
  await expect.poll(shown).toEqual([]);

  await push(message(seq + 6, "还没到吗"));
  await expect.poll(shown).toHaveLength(1);
  await signOutUi(page);
  await expect.poll(shown).toEqual([]);
  expect(await page.evaluate(() => [localStorage.getItem("e2e.address"), localStorage.getItem("haiyo.web-push.for")])).toEqual([null, null]);
});
