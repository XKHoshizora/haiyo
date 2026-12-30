import { createCipheriv, createECDH, createHmac, createPrivateKey, ECDH, hkdfSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { AppError } from "../errors.ts";
import { guardedFetch, GuardGaveUp } from "../providers/guard.ts";
import { createSlots } from "../slots.ts";
import { type ApnsFailure, type ApnsNotification, type ApnsOutcome, CLOSE_GRACE_MS, EXPIRY_S, MAX_IN_FLIGHT, MAX_QUEUED, RETRY_DELAYS_MS } from "./apns.ts";
import { createPlaces, type Waited } from "./places.ts";
import { cutText, jsonBytes, PUSH_PAYLOAD_BYTES } from "./preview.ts";

/**
 * Notifications in a browser (docs/design/2026-12-31-browser-notifications.md, README "Push notifications"): the Web Push protocol. A
 * browser that takes them has an address at its maker's push service and two keys; what is sent there is locked with those keys (RFC 8291),
 * so that the push service passes on what it cannot read, and signed with a key of this site (RFC 8292), the only one that address takes.
 */

/** What the encryption adds: the salt (16), the record's size (4), our key's length and the key (1 + 65), the end mark (1) and the tag (16). */
const OVERHEAD_BYTES = 103;
/** One record holds the whole of it; every push service takes a body of so many bytes. */
const RECORD_BYTES = PUSH_PAYLOAD_BYTES;
const CURVE = "prime256v1";
/** How far ahead a signature ends (RFC 8292: 24 hours at most), and how long one is used. */
const SIGNATURE_LASTS_S = 12 * 3600;
const SIGNATURE_USED_MS = 6 * 3600_000;
/** Signatures kept, one for each push service's host: whoever registers names the host, within `pushAddress`'s list. */
const MAX_SIGNATURES = 200;
/** An address is kept when it is no longer than this (migration 192 holds it too). */
const MAX_ADDRESS_BYTES = 2000;
/** Chats of browsers whose latest push is remembered (`latest`): it matters for minutes, as long as a push is tried again or a message recalled. */
const MAX_LATEST = 10_000;
/** The most an answer may say; none of it is read. */
const MAX_ANSWER_BYTES = 64 * 1024;

const b64 = (data: string | Uint8Array): string => Buffer.from(data).toString("base64url");
const derived = (secret: string, info: string, bytes: number): Buffer => Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), info, bytes));

// --- the site's key

/** The order of P-256's group: a private key is a number from 1 to one less. */
const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** The site's key pair, from `AUTH_SECRET`: nothing to set up or store. With another secret every browser subscribes anew. */
function vapidKey(secret: string): { publicKey: string; key: KeyObject } {
  // (Sixteen bytes more than the number has, so that the remainder favours none: FIPS 186-5, A.2.1.)
  const wide = BigInt(`0x${derived(secret, "agent-family/web-push-vapid/v1", 48).toString("hex")}`);
  const d = Buffer.from(((wide % (ORDER - 1n)) + 1n).toString(16).padStart(64, "0"), "hex");
  const pair = createECDH(CURVE);
  pair.setPrivateKey(d);
  const point = pair.getPublicKey();
  return { publicKey: b64(point), key: createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)), d: b64(d) } }) };
}
/** What a page subscribes with (`GET /api/site` `webPushKey`). */
export const vapidPublicKey = (secret: string): string => vapidKey(secret).publicKey;

// --- where and to whom

/** The browsers' push services: Chrome's and what is built on it (its test channels' too), Firefox's, Edge's, Safari's. */
const PUSH_HOSTS = /^(?:fcm\.googleapis\.com|jmt17\.google\.com|(?:[a-z0-9-]+\.)+(?:push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com))$/;

/** `raw` as an address a push may be posted to, or null: a browser's push service, by https at its usual port, without credentials. */
export function pushAddress(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  url.hash = "";
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "" || !PUSH_HOSTS.test(url.hostname)) return null;
  return Buffer.byteLength(url.href) <= MAX_ADDRESS_BYTES ? url.href : null;
}

export interface SubscriptionKeys {
  /** The browser's public key, an uncompressed point of P-256. */
  p256dh: string;
  /** Sixteen bytes that only the browser and the site have. */
  auth: string;
}
/** A subscription's keys as they are kept (base64url without padding), or null when they are not such keys. */
export function subscriptionKeys(keys: SubscriptionKeys): SubscriptionKeys | null {
  const [point, auth] = [keys.p256dh, keys.auth].map((k) => (/^[\w-]+={0,2}$/.test(k) ? Buffer.from(k, "base64url") : null));
  if (!point || !auth || point.length !== 65 || point[0] !== 4 || auth.length !== 16) return null;
  try {
    ECDH.convertKey(point, CURVE); // throws for a point that is not on the curve
  } catch {
    return null;
  }
  return { p256dh: b64(point), auth: b64(auth) };
}

// --- what is sent

/** `plaintext` locked for the browser of `keys` (RFC 8291, `aes128gcm`). `own`: this push's key and salt, new for each; the RFC's example names its own. */
export function encrypted(plaintext: Buffer, keys: SubscriptionKeys, own?: { key: Buffer; salt: Buffer }): Buffer {
  const pair = createECDH(CURVE);
  if (own) pair.setPrivateKey(own.key);
  else pair.generateKeys();
  const salt = own?.salt ?? randomBytes(16);
  const [ours, theirs] = [pair.getPublicKey(), Buffer.from(keys.p256dh, "base64url")];
  const secret = Buffer.from(hkdfSync("sha256", pair.computeSecret(theirs), Buffer.from(keys.auth, "base64url"), Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]), 32));
  const piece = (what: string, bytes: number) => Buffer.from(hkdfSync("sha256", secret, salt, `Content-Encoding: ${what}\0`, bytes));
  const cipher = createCipheriv("aes-128-gcm", piece("aes128gcm", 16), piece("nonce", 12));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(RECORD_BYTES);
  // (A 2 after the words: this record is the last.)
  return Buffer.concat([salt, size, Buffer.from([ours.length]), ours, cipher.update(plaintext), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
}

/** What the site's service worker is handed. */
export interface BrowserNotice {
  /** One notification for each: a later one with the same tag takes its place. */
  tag: string;
  title: string;
  body: string;
  /** The page a click opens. */
  path: string;
  /** The message it is about: read up to there, it goes. */
  seq?: number;
  /** Takes the place of the one it corrects without a sound. */
  quiet?: true;
  icon?: string;
}

/** What `noticeOf` reads of a payload made for a phone. */
interface PhonePayload {
  aps: { alert: { title: string; body: string }; "thread-id"?: string; "interruption-level"?: string };
  path?: string;
  c?: string;
  from?: { avatar?: string };
}

/**
 * What a payload made for a phone (notify.ts) says in a browser: the same words, so every kind of push comes to a browser without being
 * written for it. `seq` is the message's it is about, for a payload that belongs to a chat. A picture only from the site itself
 * (`origin`). What would be too long once locked loses the picture first and the end of its words after.
 */
export function noticeOf(payload: string, origin: string, seq?: number): BrowserNotice {
  const { aps, path, c, from } = JSON.parse(payload) as PhonePayload;
  const thread = aps["thread-id"];
  const notice: BrowserNotice = {
    tag: thread ?? randomBytes(16).toString("base64url"),
    title: aps.alert.title,
    body: aps.alert.body,
    path: path ?? (c === undefined ? "/" : `/chat/${c}`),
    ...(seq === undefined || thread === undefined ? {} : { seq }),
    ...(aps["interruption-level"] === "passive" ? { quiet: true } : {}),
    ...(from?.avatar?.startsWith(`${origin}/`) ? { icon: from.avatar } : {}),
  };
  const over = () => Buffer.byteLength(JSON.stringify(notice)) - (PUSH_PAYLOAD_BYTES - OVERHEAD_BYTES);
  if (over() > 0) delete notice.icon;
  const still = over();
  if (still > 0) notice.body = cutText(notice.body, Number.POSITIVE_INFINITY, false, jsonBytes(notice.body) - still);
  return notice;
}

// --- the sender

export interface BrowserPush extends SubscriptionKeys {
  /** The device's row. */
  id: string;
  /** Its address (`pushAddress`; anything else is not sent to). */
  token: string;
  seq?: number | undefined;
  /** As a phone's (`ApnsNotification.payload`): what `noticeOf` reads, or what makes it, right before each attempt. */
  payload: ApnsNotification["payload"];
}

export interface WebPush {
  /** Never throws. The outcome is what it is for a phone; `gone`: the push service says that no browser takes this address any more. */
  send(n: BrowserPush): Promise<ApnsOutcome>;
  /** Sends nothing more: what waits ends now, what is out is ended after `graceMs` (default `CLOSE_GRACE_MS`). */
  close(graceMs?: number): Promise<void>;
}

export interface WebPushOptions {
  /** `AUTH_SECRET`: the site's key and the topics come from it. */
  secret: string;
  /** The site's origin: who a push service may write to about these pushes, and where a picture may come from. */
  origin: string;
  /** Tests only: a way to a local server instead of the browsers' push services. */
  fetch?: typeof fetch;
  /** As a phone's sender (`ApnsOptions`), and as many. */
  retryDelaysMs?: readonly number[];
  requestTimeoutMs?: number;
  maxInFlight?: number;
  maxQueued?: number;
  now?: () => number;
}

/** Where a push stands among those of its chat: by its message's number, or by when it was asked for where either has none. */
interface Turn {
  nth: number;
  seq: number | undefined;
}
const isAfter = (a: Turn, b: Turn): boolean => (a.seq === undefined || b.seq === undefined ? a.nth > b.nth : a.seq > b.seq);

type Attempt = ApnsOutcome | { again: Extract<ApnsFailure, "throttled" | "server" | "network" | "timeout"> };

/**
 * The sender of pushes to browsers. As a phone's (apns.ts) it reads and writes nothing of the database and logs nothing, and what it says of
 * a push means the same to its caller (notify.ts). Every push is a connection of its own: the guard's fetch (providers/guard.ts), which
 * looks at the address it dials, follows no redirect and gives up in time, keeps none.
 */
export function createWebPush(options: WebPushOptions): WebPush {
  const { origin } = options;
  const now = options.now ?? Date.now;
  const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const places = createPlaces(options.maxInFlight ?? MAX_IN_FLIGHT, options.maxQueued ?? MAX_QUEUED);
  // (The places bound how many are out, so the guard's own count does not.)
  const post = options.fetch ?? guardedFetch({ calls: createSlots(Infinity), maxResponseBytes: MAX_ANSWER_BYTES, timeoutMs: options.requestTimeoutMs ?? 10_000 });
  const { publicKey, key } = vapidKey(options.secret);
  const topicKey = derived(options.secret, "agent-family/web-push-topic/v1", 32);
  const signatures = new Map<string, { value: string; until: number }>();
  const ending = new AbortController();
  /**
   * The latest push of each chat in each browser that its push service has or may have (it took it, or gave no answer), by its topic, the one
   * noted longest ago first. That one alone waits there for a browser that is off, so an older one tried again must not take its place, and
   * a recall's line only when it is the recalled message itself.
   */
  const latest = new Map<string, Turn>();
  let begun = 0;
  const out = new Set<Promise<Attempt>>();

  /** `Authorization` for the push service at `audience`: this site's word that the push is its own. */
  function signature(audience: string): string {
    const at = now();
    const held = signatures.get(audience);
    if (held && at < held.until) return held.value;
    const claims = { aud: audience, exp: Math.floor(at / 1000) + SIGNATURE_LASTS_S, sub: origin };
    const words = `${b64(JSON.stringify({ typ: "JWT", alg: "ES256" }))}.${b64(JSON.stringify(claims))}`;
    const value = `vapid t=${words}.${b64(sign("sha256", Buffer.from(words), { key, dsaEncoding: "ieee-p1363" }))}, k=${publicKey}`;
    signatures.delete(audience);
    signatures.set(audience, { value, until: at + SIGNATURE_USED_MS });
    if (signatures.size > MAX_SIGNATURES) signatures.delete(signatures.keys().next().value!);
    return value;
  }

  function noteLatest(topic: string, turn: Turn): void {
    const last = latest.get(topic);
    if (last && isAfter(last, turn)) return;
    latest.delete(topic);
    latest.set(topic, turn);
    if (latest.size > MAX_LATEST) latest.delete(latest.keys().next().value!);
  }

  async function attempt(n: BrowserPush, nth: number, address: string, payload: string): Promise<Attempt> {
    const notice = noticeOf(payload, origin, n.seq);
    // Of one chat only the last push waits there for a browser that is closed. The name tells the push service nothing.
    const topic = createHmac("sha256", topicKey).update(`${n.id}\0${notice.tag}`).digest("base64url").slice(0, 32);
    const turn: Turn = { nth, seq: notice.seq };
    const last = latest.get(topic);
    if (!notice.quiet && last && isAfter(last, turn)) return { outcome: "withdrawn" }; // (The later one stands for this one too.)
    const inPlace = !notice.quiet || (last !== undefined && last.seq === notice.seq);
    const mayBeThere = () => {
      if (!notice.quiet) noteLatest(topic, turn);
    };
    const headers: Record<string, string> = {
      authorization: signature(new URL(address).origin),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(EXPIRY_S),
      urgency: "high",
      ...(inPlace ? { topic } : {}),
    };
    let status: number;
    try {
      const res = await post(address, { method: "POST", headers, body: new Uint8Array(encrypted(Buffer.from(JSON.stringify(notice)), n)), signal: ending.signal });
      status = res.status;
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      if (err instanceof GuardGaveUp && err.gaveUp !== "stalled") return { outcome: "failed", why: "rejected" };
      if (err instanceof AppError && err.code === "address_not_allowed") return { outcome: "failed", why: "rejected" };
      mayBeThere();
      return { again: err instanceof GuardGaveUp ? "timeout" : "network" };
    }
    if (status >= 200 && status < 300) {
      mayBeThere();
      return { outcome: "sent" };
    }
    if (status === 404 || status === 410) return { outcome: "gone" };
    if (status === 401 || status === 403) return { outcome: "failed", why: "auth" };
    if (status === 429) return { again: "throttled" };
    return status >= 500 ? { again: "server" } : { outcome: "failed", why: "rejected" };
  }

  /** One push, attempt after attempt, as a phone's: its words are made right before each. `noAnswer`: told of each attempt that got none. */
  async function deliver(n: BrowserPush, nth: number, address: string, waitOutside: (ms: number) => Promise<Waited>, noAnswer: () => void): Promise<ApnsOutcome> {
    for (let tries = 0; ; tries++) {
      if (places.closed) return { outcome: "failed", why: "closed" };
      try {
        const payload = typeof n.payload === "string" ? n.payload : await n.payload();
        if (payload === null) return { outcome: "withdrawn" };
        if (places.closed) return { outcome: "failed", why: "closed" };
        const sending = attempt(n, nth, address, payload);
        out.add(sending);
        const result = await sending.finally(() => out.delete(sending));
        if ("outcome" in result) return result;
        if (result.again === "network" || result.again === "timeout") noAnswer();
        const wait = retryDelays[tries];
        if (wait === undefined) return { outcome: "failed", why: result.again };
        const waited = await waitOutside(wait);
        if (waited !== "ok") return { outcome: "failed", why: waited };
      } catch {
        return { outcome: "failed", why: "rejected" };
      }
    }
  }

  return {
    async send(n) {
      if (places.closed) return { outcome: "failed", why: "closed" };
      const address = pushAddress(n.token);
      if (address === null) return { outcome: "failed", why: "rejected" };
      const nth = (begun += 1);
      let unanswered = false;
      const result = await places.hold((waitOutside) => deliver(n, nth, address, waitOutside, () => void (unanswered = true)));
      if (result === "overloaded") return { outcome: "failed", why: result };
      return unanswered && result.outcome !== "sent" ? { ...result, unanswered } : result;
    },
    async close(graceMs = CLOSE_GRACE_MS) {
      places.close();
      if (out.size === 0) return;
      const timer = setTimeout(() => ending.abort(), graceMs);
      await Promise.allSettled(out);
      clearTimeout(timer);
    },
  };
}
