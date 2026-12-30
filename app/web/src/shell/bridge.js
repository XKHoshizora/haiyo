// The page's one client of the iOS shell's bridge (the native app that loads this site in a WKWebView; its README, "Bridge"). Nothing else in the
// web touches `window.webkit`. In an ordinary browser there is no such handler: every function here is then a no-op that answers null or
// rejects with "unavailable", nothing is listened to and nothing is left on `window`. (`openPath` and what follows it also serve a click on a
// browser's notification, webPush.js.)
//
// The page calls `window.webkit.messageHandlers.haiyo.postMessage({ name, args })`, which returns a promise: the reply is correlated by
// WebKit itself (no ids of ours); a refusal rejects with `forbidden`, `malformed` or `unknown`. What this module adds is a time limit (none for
// `push.register`, which waits on the person's answer to the system's question), a plain error with a short code, and events.
//
// Events the shell sends (`haiyo:pause`, `haiyo:resume`, `haiyo:open`) are hints: fire-and-forget, never guaranteed. `hello` lists the ones
// this build handles (HANDLED_EVENTS) — `layout` is not among them — and the shell falls back to loading the URL itself for `open` otherwise.
import { navOfAddress } from "../state/location.js";

/** The events of the shell this page handles, as `hello` lists them (README: `["pause", "resume", "open", "layout"]`). */
export const HANDLED_EVENTS = Object.freeze(["pause", "resume", "open"]);

/**
 * How long a request waits for its answer (ms); null: as long as the page lives. `push.register` has no limit of ours: the shell does not time
 * the system's question (its own 30 s start once permission is granted), and a limit here would lose a late "Allow". `photo.pick` waits while the
 * person looks through their photos: a long limit, only so that a shell that never answers does not hold the avatar editor's button for ever.
 * Give `photo.save` the same ten minutes: the first tap can ask permission, and even after that a large original on a slow
 * connection has to reach the phone before Photos can take it. This only frees the button if the shell never answers.
 */
export const TIMEOUT_MS = Object.freeze({ default: 8_000, hello: 8_000, "push.register": null, "photo.pick": 10 * 60_000, "photo.save": 10 * 60_000 });

/** A request that did not succeed: `code` is `unavailable` (no shell), `timeout`, or the shell's own word (`forbidden`, `malformed`, `unknown`) or `failed`. */
export class ShellError extends Error {
  constructor(code) {
    super(code);
    this.name = "ShellError";
    this.code = code;
  }
}

function handler() {
  try {
    const h = window.webkit?.messageHandlers?.haiyo;
    return h && typeof h.postMessage === "function" ? h : null;
  } catch {
    return null;
  }
}

/** Whether this page is inside the iOS shell (its handler is there). False in every browser. */
export const inShell = () => handler() !== null;

/**
 * Asks the shell: resolves with its reply. `timeoutMs` replaces the limit of the name; `late(reply)`: called with a reply that comes after the request has
 * already timed out (the promise has rejected with `timeout`). Never logs what it was asked or answered (a token is among them).
 */
export function request(name, args = {}, { timeoutMs, late } = {}) {
  const h = handler();
  if (!h) return Promise.reject(new ShellError("unavailable"));
  return new Promise((resolve, reject) => {
    const limit = timeoutMs ?? (name in TIMEOUT_MS ? TIMEOUT_MS[name] : TIMEOUT_MS.default);
    let timedOut = false;
    const timer =
      limit === null
        ? null
        : window.setTimeout(() => {
            timedOut = true;
            reject(new ShellError("timeout"));
          }, limit);
    const done = (fn, value) => {
      if (timer !== null) window.clearTimeout(timer);
      if (timedOut && fn === resolve && typeof late === "function") call(late, value);
      fn(value);
    };
    let sent;
    try {
      sent = h.postMessage({ name, args });
    } catch {
      done(reject, new ShellError("failed"));
      return;
    }
    Promise.resolve(sent).then(
      (reply) => done(resolve, reply),
      (reason) => {
        const word = typeof reason === "string" ? reason : reason?.message;
        done(reject, new ShellError(typeof word === "string" && /^[a-z_]{1,24}$/.test(word) ? word : "failed"));
      },
    );
  });
}

let helloReply = null;
/** The newest valid `hello` reply that has answered (the first, a refresh, or one that came after its request timed out), or null. */
let helloLatest = null;
const helloWatchers = new Set();
/** How many `hello`s were asked, and the number of the newest whose answer is what is known (a late answer never replaces a newer one). */
let helloAsked = 0;
let helloKnown = 0;

// (A later bridge version only adds to the first.)
const validHello = (reply) => (reply && typeof reply === "object" && Number.isInteger(reply.bridge) && reply.bridge >= 1 && typeof reply.push === "string" ? reply : null);

/** A valid answer becomes what is known, and is told to `watchHello` — unless a newer `hello` has answered already. */
function publishHello(reply, asked) {
  if (asked < helloKnown) return;
  helloKnown = asked;
  helloLatest = reply;
  helloReply = Promise.resolve(reply);
  for (const fn of [...helloWatchers]) call(fn, reply);
}

/**
 * Sends `hello`: resolves with its valid reply, or null. One that times out resolves null, and should its answer still come it is published like a fresh
 * one (`publishHello`): what the shell is is learned as soon as it says so.
 */
function askHello() {
  const asked = ++helloAsked;
  const late = (reply) => {
    const valid = validHello(reply);
    if (valid) publishHello(valid, asked);
  };
  return request("hello", { events: [...HANDLED_EVENTS] }, { late }).then(
    (reply) => {
      const valid = validHello(reply);
      if (valid && asked > helloKnown) {
        helloKnown = asked;
        helloLatest = valid;
      }
      return valid;
    },
    () => null,
  );
}

/**
 * What the shell is (`{ bridge, shell, build, os, push, events, layout }`), or null: not in a shell, or it did not answer. Asked once per
 * page load (and again after a page restored from the back/forward cache, or by `refreshHello`): the same promise for every caller.
 */
export function hello() {
  if (!inShell()) return Promise.resolve(null);
  helloReply ??= askHello();
  return helloReply;
}

/**
 * Asks again (the shell answers each `hello` with the current permission): on a resume, so that a permission changed in the system's Settings is
 * learned at once. An answer replaces what was known and is told to `watchHello`; one that fails changes nothing and gives null.
 */
export async function refreshHello() {
  if (!inShell()) return null;
  const asked = helloAsked + 1;
  const reply = await askHello();
  if (!reply) return null;
  publishHello(reply, asked);
  return reply;
}

/**
 * Whether the shell offers the call `name`: the newest valid `hello` reply that has answered (also one that came late) lists it in `calls`, an array of
 * strings. False in a browser, before any `hello` has answered, for a shell that sends no `calls` (the older ones), and for `calls` with any entry
 * that is not a string (malformed: nothing in it is believed).
 */
export function shellOffers(name) {
  if (!inShell() || !helloLatest) return false;
  const calls = helloLatest.calls;
  return Array.isArray(calls) && calls.every((c) => typeof c === "string") && calls.includes(name);
}

/** Calls `fn(reply)` whenever a fresh `hello` has answered (a refresh, or an answer that came after its request timed out); returns the function that stops it. */
export function watchHello(fn) {
  helloWatchers.add(fn);
  return () => helloWatchers.delete(fn);
}

// ───────── a photo from the system's picker (`photo.pick`)
// The shell shows the system's photo picker itself and answers with the chosen photo as JPEG (upright, no metadata), in base64. Everything in
// the reply is checked: anything that is not exactly a photo, or a cancel, is `{ fallback: true }` — the page then uses its file input.

/** The longest side the shell is asked to scale the photo to, when the caller asks for nothing valid. */
export const PICK_MAX_PIXEL = 1024;
/** More base64 than this is not decoded (≈ 21 MB of JPEG, past the avatar editor's 20 MB limit). */
const MAX_PHOTO_BASE64 = 28 * 1024 * 1024;
/** The base64 decoded per step when the platform has no `Uint8Array.fromBase64` (a multiple of 4): ≈ 192 KB of bytes, a few ms on a phone. */
const BASE64_STEP = 256 * 1024;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** A file name as the picker gives it: no path, no control character, not hidden, a JPEG's extension. */
const PHOTO_NAME = /^[^./\\\u0000-\u001f\u007f][^/\\\u0000-\u001f\u007f]{0,95}\.jpe?g$/i;

const nextTask = () => new Promise((done) => window.setTimeout(done, 0));

/** The bytes of `data` (standard base64, padded), or null when it is not that. Long input is decoded in steps, yielding between them. */
async function bytesOfBase64(data) {
  if (typeof data !== "string" || data.length === 0 || data.length % 4 !== 0 || data.length > MAX_PHOTO_BASE64 || !BASE64.test(data)) return null;
  if (typeof Uint8Array.fromBase64 === "function") {
    try {
      return Uint8Array.fromBase64(data, { lastChunkHandling: "strict" });
    } catch {
      return null;
    }
  }
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((data.length / 4) * 3 - padding);
  let at = 0;
  for (let i = 0; i < data.length; i += BASE64_STEP) {
    if (i > 0) await nextTask();
    let text;
    try {
      text = window.atob(data.slice(i, i + BASE64_STEP));
    } catch {
      return null;
    }
    for (let k = 0; k < text.length; k += 1) out[at + k] = text.charCodeAt(k);
    at += text.length;
  }
  return at === out.length ? out : null;
}

/** Whether `bytes` begin as a JPEG does (SOI, then a marker). */
const isJpeg = (bytes) => bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

/**
 * Asks the shell for one photo from the system's picker, scaled to `maxPixel` on its longest side (a whole number 256–4096; anything else asks
 * for PICK_MAX_PIXEL). Resolves — never rejects — with `{ file }` (a JPEG File), `{ cancelled: true }`, or `{ fallback: true }`: no shell, a
 * refusal, a timeout, an `error` reply (`busy`, `unreadable`), or a reply that is not exactly a JPEG photo.
 */
export async function pickPhoto({ maxPixel = PICK_MAX_PIXEL } = {}) {
  const size = Number.isInteger(maxPixel) && maxPixel >= 256 && maxPixel <= 4096 ? maxPixel : PICK_MAX_PIXEL;
  let reply;
  try {
    reply = await request("photo.pick", { maxPixel: size });
  } catch {
    return { fallback: true };
  }
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return { fallback: true };
  // A cancel is `{ cancelled: true }` and nothing of a photo or an error beside it; a photo has no `cancelled` at all. Anything that says both is
  // contradictory: neither is believed.
  if (reply.cancelled !== undefined) {
    const plain = reply.cancelled === true && reply.error === undefined && reply.data === undefined && reply.type === undefined && reply.name === undefined;
    return plain ? { cancelled: true } : { fallback: true };
  }
  if (reply.error !== undefined || reply.type !== "image/jpeg") return { fallback: true };
  let bytes;
  try {
    bytes = await bytesOfBase64(reply.data);
  } catch {
    return { fallback: true }; // (the buffer could not be had: a RangeError of the allocation)
  }
  if (!bytes || !isJpeg(bytes)) return { fallback: true };
  const name = typeof reply.name === "string" && PHOTO_NAME.test(reply.name) ? reply.name : "photo.jpg";
  try {
    return { file: new File([bytes], name, { type: "image/jpeg", lastModified: Date.now() }) };
  } catch {
    return { fallback: true };
  }
}

// ───────── a picture to Photos (`photo.save`, docs/design/2026-12-13-photo-save-bridge.md)
// Only where to find the picture goes over the bridge with its name and type. The shell fetches it with the web view's session:
// even an original too large to hold twice on a phone can go straight to a file.
const SAVE_NAME = /^[^./\\\u0000-\u001f\u007f][^/\\\u0000-\u001f\u007f]{0,254}$/;

const SAVE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const ATTACHMENT_ID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const SAVE_PATH = new RegExp(`^/api/(?:attachments/${ATTACHMENT_ID}|pictures/${ATTACHMENT_ID}/original)$`);

/**
 * Just the two paths the viewer gets from api/routes.js, on the page's own HTTPS origin. Compare the spelling too: a URL
 * parser alone would quietly drop a dot segment, or read a backslash as a slash. Neither, nor credentials, a query or a
 * fragment, belongs to either link. The shell checks the absolute address again against its own idea of the app's origin.
 */
export function pictureAddress(raw) {
  if (typeof raw !== "string") return null;
  const { origin } = window.location;
  const url = new URL(raw, origin);
  if (url.protocol !== "https:" || url.origin !== origin || !SAVE_PATH.test(url.pathname)) return null;
  const address = origin + url.pathname;
  return raw === url.pathname || raw === address ? address : null;
}

/**
 * Resolves with the shell's one word about the write, or `{ fallback: true }` (also for a refusal, a timeout or an error). Once a
 * save was asked for, fallback means we cannot say it was saved: never start another download, as a late write may still succeed.
 */
export async function savePhoto(photo) {
  try {
    if (!shellOffers("photo.save")) return { fallback: true };
    const { type, name } = photo;
    const url = pictureAddress(photo.url);
    if (!url || typeof name !== "string" || !name.trim() || !SAVE_NAME.test(name) || !SAVE_TYPES.has(type)) return { fallback: true };
    const reply = await request("photo.save", { url, type, name });
    if (reply && typeof reply === "object" && !Array.isArray(reply) && Object.keys(reply).length === 1) {
      if (Object.hasOwn(reply, "saved") && reply.saved === true) return { saved: true };
      if (Object.hasOwn(reply, "denied") && reply.denied === true) return { denied: true };
    }
  } catch {
    // (Anything we could not read or send is the same as a shell that could not save.)
  }
  return { fallback: true };
}

// ───────── events
const subscribers = Object.fromEntries(HANDLED_EVENTS.map((name) => [name, new Set()]));

/** Calls `fn(detail)` for each `haiyo:<event>` of the shell; returns the function that stops it. An unknown event is a mistake of the code. */
export function on(event, fn) {
  if (!HANDLED_EVENTS.includes(event)) throw new Error(`the shell event "${event}" is not handled by this page (bridge.js HANDLED_EVENTS)`);
  subscribers[event].add(fn);
  return () => subscribers[event].delete(fn);
}

// ───────── a tapped notification or link: the address to open
// The address comes from a notification or a link. An address of the app (state/location.js knows them) goes to its navigation, as a plain path;
// any other page of this site is loaded as it is (`pageHrefOf`); an address of another site, or anything that is not a page, is dropped.
const PLACEHOLDER_ORIGIN = "https://app.invalid";

/**
 * A path of this site as the shell writes it: `/…`, not `//host`, no backslash or control character anywhere, and no encoded slash or backslash
 * in the PATH (a query may hold `%2F`: a value is not a segment).
 */
const plain = (raw) =>
  typeof raw === "string" &&
  raw.length > 0 &&
  raw.length <= 2048 &&
  raw.startsWith("/") &&
  !raw.startsWith("//") &&
  !/[\\\u0000-\u001f\u007f]/.test(raw) &&
  !/%2f|%5c/i.test(raw.split(/[?#]/)[0]);

/** The path of a page of the app (`/chat/<id>`, `/contacts`, ...) that `raw` names, or null when it is anything else. Query and fragment are dropped. */
export function appPathOf(raw) {
  if (!plain(raw) || raw.length > 512) return null;
  let url;
  try {
    url = new URL(raw, PLACEHOLDER_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== PLACEHOLDER_ORIGIN) return null;
  const path = url.pathname.replace(/\/+$/, "") || "/";
  // (`/` with a query is not the list: `/?error=…` is the verification landing, a page of its own.)
  // Older shells look only at the UUID in c and send /chat/<c>. The nil UUID is never assigned
  // to a chat. It carries the same address as the path on a request, even on a cold start.
  if (path === "/chat/00000000-0000-0000-0000-000000000000") return "/contacts";
  if (path === "/") return url.search === "" ? path : null;
  // (An address the app does not know is read as its first list: only a real page is `pane: main` or in another section.)
  const page = navOfAddress({ path });
  return page.section !== "chat" || page.pane !== "list" ? path : null;
}

/**
 * Any other page of this site the shell sends (the terms and privacy pages, the sign-in, register and reset screens, a reset or verification link
 * with its query, `/?error=…`): the path and query to load as they are, or null for anything off this origin, a malformed address, or what is not a
 * page. That is decided on the DECODED path (decoded once; a path that still holds a `%` after that, or whose decoded form has other segments than
 * the written one, is refused): the service's `/api`, `/assets` and `/.well-known` by their first segment, any dot segment, and a file name
 * (a last segment with a dot). The query may hold a token: it is never logged.
 */
export function pageHrefOf(raw) {
  if (!plain(raw)) return null;
  let url;
  try {
    url = new URL(raw, window.location.origin);
  } catch {
    return null;
  }
  if (url.origin !== window.location.origin) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (decoded.includes("%") || decoded.split("/").length !== url.pathname.split("/").length) return null;
  const segments = decoded.split("/").filter(Boolean).map((s) => s.toLowerCase());
  if (segments.some((s) => s === "." || s === ".." || s === ".well-known")) return null;
  if (["api", "assets"].includes(segments[0]) || segments.at(-1)?.includes(".")) return null;
  return url.pathname + url.search;
}

/** How the page is loaded from this module (a seam for tests; `location.assign` is the only way). */
export const loader = { assign: (href) => window.location.assign(href) };

let pendingOpen = null;
const openWatchers = new Set();

/** Take the latest pending open once, including one received before the app loaded. */
export function takeOpen() {
  const path = pendingOpen;
  pendingOpen = null;
  return path;
}
/** Calls `fn()` whenever a path is waiting; returns the function that stops it. */
export function watchOpen(fn) {
  openWatchers.add(fn);
  return () => openWatchers.delete(fn);
}

/**
 * Opens what a notification points to: an address of the app goes to its navigation (queued until the app is there), any other page of this
 * site is loaded as it is, and anything else is dropped.
 */
export function openPath(raw) {
  const path = appPathOf(raw);
  if (path === null) {
    const href = pageHrefOf(raw);
    if (href !== null) loader.assign(href);
    return;
  }
  pendingOpen = path;
  for (const fn of [...openWatchers]) call(fn);
  for (const fn of [...subscribers.open]) call(fn, { path });
}

function heard(event, detail) {
  // (The page listed `open`, so the shell does not load the URL itself.)
  if (event === "open") return openPath(detail?.path);
  for (const fn of [...subscribers[event]]) call(fn, detail);
}
const call = (fn, detail) => {
  try {
    fn(detail);
  } catch {
    /* a subscriber must not stop the others */
  }
};

const listeners = HANDLED_EVENTS.map((event) => [`haiyo:${event}`, (e) => heard(event, e.detail)]);
const onPageShow = (e) => {
  // A page restored from the back/forward cache sends `hello` again (README).
  if (!e.persisted) return;
  refreshHello();
};
let started = false;

/**
 * Called once as the page starts, before anything renders: in the shell it listens to the events and sends `hello`. Resolves with `hello`'s reply,
 * or null in a browser (where it does nothing at all).
 */
export function startShell() {
  if (!inShell()) return Promise.resolve(null);
  // (Before the first render: in the "plain" and "design3" keyboard modes the stylesheet sizes the app to the web view's root there, styles.css
  // `html[data-kbd][data-shell] .app`; the mode itself is decided by ui/kbdFlags.js, from `hello`'s build.)
  document.documentElement.setAttribute("data-shell", "");
  if (!started) {
    started = true;
    for (const [type, fn] of listeners) window.addEventListener(type, fn);
    window.addEventListener("pageshow", onPageShow);
  }
  return hello();
}

/** Stops listening (tests, and nothing else). */
export function stopShell() {
  document.documentElement.removeAttribute("data-shell");
  if (!started) return;
  started = false;
  for (const [type, fn] of listeners) window.removeEventListener(type, fn);
  window.removeEventListener("pageshow", onPageShow);
  helloReply = null;
  helloLatest = null;
  pendingOpen = null;
  openWatchers.clear();
  helloWatchers.clear();
  for (const set of Object.values(subscribers)) set.clear();
}
