// Notifications in a browser, on a computer or an Android phone (docs/design/2026-12-31-browser-notifications.md; the iOS app's own are
// ./push.js). The worker public/sw.js shows them; this module knows what stands in this browser, and registers it.
//
// Nothing is asked before the person presses 打开. Once the browser allows it, this browser is registered without a word after each sign-in
// and each time the connection comes back (`GET /api/site`, data/sync.js): that heals an address the browser changed or a key the service did.
//
// One person's words never reach the next one here: whom this browser was last registered for is kept in its storage, and whoever is signed in
// that is somebody else (or nobody, or it is not known) first gives up the address it is reached at and closes what is shown. The address and its
// keys go to `POST /api/push/web` and nowhere else: not the log, not any storage.
import { inShell, openPath } from "./bridge.js";
import { UNBIND_MS, unbindDevice } from "./push.js";

/** How long the browser may take over one thing asked of it (ms): a push service that cannot be reached often never answers. */
export const SUBSCRIBE_MS = 20_000;
/** What this browser keeps: for whom it was last registered, that it was turned off here, that the bar over the list was closed. */
export const FOR_KEY = "haiyo.web-push.for";
export const OFF_KEY = "haiyo.web-push.off";
export const BAR_KEY = "haiyo.web-push.bar";

/** What the storage would not take, for this page's life. */
const memory = new Map();
const kept = (name) => {
  if (memory.has(name)) return memory.get(name);
  try {
    return window.localStorage.getItem(name);
  } catch {
    return null;
  }
};
const keep = (name, value) => {
  memory.delete(name);
  try {
    if (value === null) window.localStorage.removeItem(name);
    else window.localStorage.setItem(name, value);
  } catch {
    memory.set(name, value);
  }
};
export const barClosed = () => kept(BAR_KEY) !== null;
export const closeBar = () => keep(BAR_KEY, "1");

/** Whether this browser can be notified at all. On an iPhone or an iPad (which says it is a Mac) the app is the way. */
function able() {
  if (inShell() || !window.isSecureContext || !("PushManager" in window) || !("Notification" in window) || !navigator.serviceWorker) return false;
  const { userAgent, maxTouchPoints } = navigator;
  return !/\b(iPhone|iPad|iPod)\b/.test(userAgent) && !(/\bMacintosh\b/.test(userAgent) && maxTouchPoints > 1);
}

/** Who is signed in (an account id), the routes to use for them, and the service's key as this connection's site answer gave it. */
let person = null;
let routes = null;
let key = null;

/**
 * What stands: `unsupported` | `ask` (never answered) | `blocked` (refused in the browser) | `on` | `off` (turned off here) | `failed` (allowed,
 * but this browser cannot be reached). `working`: a press of 打开 is being carried out, from the browser's question on.
 */
let snapshot = { state: "unsupported", working: false };
const watchers = new Set();
export const webPush = () => snapshot;
export function watchWebPush(fn) {
  watchers.add(fn);
  return () => watchers.delete(fn);
}
function publish(state, working = false) {
  if (snapshot.state === state && snapshot.working === working) return;
  snapshot = { state, working };
  for (const fn of [...watchers]) fn();
}

/** The latest word on what should stand here; whatever was begun before it changes nothing any more. */
let turn = 0;

function within(promise, ms) {
  let timer;
  const late = new Promise((_resolve, reject) => (timer = setTimeout(() => reject(new Error("no answer")), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** The browser is asked for one thing after another, so that an address given up for one person is gone before the next one's is made. */
let queue = Promise.resolve();
function inOrder(work) {
  const done = queue.then(() => within(work(), SUBSCRIBE_MS));
  queue = done.catch(() => {});
  return done;
}

const bytesOf = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** This browser's address for `who`, made with the service's key. */
async function subscribe(who, applicationServerKey) {
  await navigator.serviceWorker.register("/sw.js");
  const { pushManager } = await navigator.serviceWorker.ready;
  const held = await pushManager.getSubscription();
  const heldKey = held?.options?.applicationServerKey;
  if (heldKey && String(new Uint8Array(heldKey)) !== String(applicationServerKey)) await held.unsubscribe();
  keep(FOR_KEY, who); // (Before there is one: a page closed half-way leaves nothing whose person is not known.)
  return pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
}

async function register() {
  const mine = turn;
  const [who, api, applicationServerKey] = [person, routes, bytesOf(key)];
  try {
    const subscription = await inOrder(async () => (mine === turn ? subscribe(who, applicationServerKey) : null));
    if (mine !== turn) return;
    const { endpoint, keys } = subscription.toJSON();
    const body = { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
    try {
      await api.registerWebPush(body);
    } catch (error) {
      if (mine !== turn || (error?.status >= 400 && error.status < 500)) throw error;
      await api.registerWebPush(body);
    }
    if (mine === turn) publish("on");
  } catch {
    // (Nothing of the error is told: it can hold the address.)
    if (mine === turn) publish(window.Notification.permission === "denied" ? "blocked" : "failed");
  }
}

/** Says what stands now, and registers where that is allowed. */
function look() {
  turn += 1;
  if (person === null || key === null || !able()) return publish("unsupported");
  const { permission } = window.Notification;
  if (permission === "denied") return publish("blocked");
  if (kept(OFF_KEY) !== null) return publish("off");
  if (permission !== "granted") return publish("ask");
  // (One that failed stays so until it is mended; a press of 打开 says itself what it is at.)
  if (!snapshot.working && snapshot.state !== "failed") publish("on");
  return register();
}

/** Closes the notifications shown here for which `which(what the push said)` is true. Never throws. */
export async function clearShown(which) {
  if (!able()) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    for (const n of (await registration?.getNotifications()) ?? []) if (which(n.data ?? {})) n.close();
  } catch {
    // (They stay until they are clicked or closed.)
  }
}
const all = () => true;

/** Nothing of whoever was here stays: what is shown closes at once, the address is given up. `unbinding`: the service is being told too. */
function leave(unbinding = null) {
  turn += 1;
  clearShown(all);
  const left = inOrder(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    await Promise.all([subscription?.unsubscribe(), unbinding]);
    await clearShown(all); // (One that came meanwhile.)
    keep(FOR_KEY, null);
  });
  return left.catch(() => {}); // (Whom it was for is still kept then: the next one here gives it up.)
}
/** ... with the service told, where this browser may be registered with it. */
const leaveAndTell = (api) => leave(kept(FOR_KEY) === null ? null : unbindDevice(api));

/** Somebody is signed in (`id`), known before anything of theirs is asked for. */
export function webPushSignedIn(id, api) {
  if (id !== person) key = null; // (The next connection of theirs brings it.)
  person = id;
  routes = api;
  if (able() && kept(FOR_KEY) !== id) leave();
  if (key !== null) look();
}

/** Each connection's `GET /api/site`. */
export function heardSite(site) {
  if (person === null) return;
  key = /^[A-Za-z0-9_-]{87}$/.test(site?.webPushKey ?? "") ? site.webPushKey : null;
  look();
}

/** 打开 and 重试. The browser's question comes first: some browsers show it only straight after a press. */
export async function turnOnWebPush() {
  if (snapshot.working) return;
  const who = person;
  try {
    const asked = window.Notification.requestPermission();
    publish(snapshot.state, true);
    await asked;
  } catch {
    // (What stands says it.)
  }
  if (who === null || who !== person) return;
  keep(OFF_KEY, null);
  await look();
}

/** 关闭: in this browser, until 打开 is pressed here again. */
export function turnOffWebPush() {
  keep(OFF_KEY, "1");
  publish("off");
  return leaveAndTell(routes);
}

/** Before a deliberate sign-out, while the session still exists. Holds it up for a few seconds at most. */
export async function unregisterWebPush(api) {
  if (!able()) return;
  await within(leaveAndTell(api), UNBIND_MS).catch(() => {});
}

/** The session is over, or the page has found nobody signed in. */
export function webPushSessionEnded() {
  const who = person;
  person = null;
  routes = null;
  key = null;
  look();
  // (A tab left open learns late that its person is gone: what is here by then can be somebody else's.)
  const now = kept(FOR_KEY);
  if (able() && (who === null || now === null || now === who)) leave();
}

const shownWatchers = new Set();
/** Calls `fn()` whenever the worker has shown a notification; returns the function that stops it. */
export function watchShown(fn) {
  shownWatchers.add(fn);
  return () => shownWatchers.delete(fn);
}

/** Once, as the page starts: what the worker says, and what is changed outside this page (the browser's own settings, another tab). */
export function startWebPush() {
  if (inShell()) return;
  navigator.serviceWorker?.addEventListener("message", ({ data }) => {
    if (data?.type === "open") openPath(data.path);
    if (data?.type === "shown") for (const fn of [...shownWatchers]) fn();
  });
  window.addEventListener("storage", (e) => {
    // (Given up in another tab, which may have learned late that an earlier sign-in of this same person is over: made anew for this one. What the
    // storage says now counts, not what it said then: a tab that slept hears late too, and somebody else may be here by now.)
    if (e.key === OFF_KEY || (e.key === FOR_KEY && kept(FOR_KEY) === null)) look();
  });
  navigator.permissions?.query({ name: "notifications" }).then(
    (permission) => permission.addEventListener("change", () => snapshot.working || look()), // (A press of 打开 sees to its own answer.)
    () => {},
  );
}
