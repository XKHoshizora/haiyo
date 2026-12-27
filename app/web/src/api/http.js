// The one place that talks to the service over HTTP. Same-origin, cookie session, JSON in and out.
import { parseAnswer } from "../../../shared/answers.mjs";
import { noteServerDate } from "./serverClock.js";

export class ApiError extends Error {
  /**
   * @param {number} status HTTP status, or 0 when no response arrived (network failure).
   * @param {string} code the service's snake_case `error` code.
   * @param {string|null} reason the service's optional `reason` detail.
   * @param {{resetsAt?: string|null, agents?: {id: string, name: string}[]|null, ids?: unknown, changes?: unknown}} [details] the other details a client
   *   shows: `resetsAt` of `no_quota`, the `agents` of `provider_in_use`, the `ids` of `attachment_unavailable`, the `changes` of
   *   `route_change` (null when absent).
   */
  constructor(status, code, reason = null, details = {}) {
    super(reason ? `${code}: ${reason}` : code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.resetsAt = details?.resetsAt ?? null;
    this.agents = details?.agents ?? null;
    /** The room still free, in characters, of a 409 `room_full`. */
    this.left = Number.isFinite(details?.left) ? details.left : null;
    /** True on a 409 `room_full` that refused for the room's number of notes (`left` is then still the weight really left). */
    this.count = details?.count === true;
    /** When a 429 `handle_change_too_soon` says the handle may change again (an ISO time). */
    this.availableAt = typeof details?.availableAt === "string" ? details.availableAt : null;
    /** The ids a 400 `attachment_unavailable` refused, each `{id, state: "sent" | "expired" | "not_yours"}`; null for any other answer. */
    this.ids = refusedIds(details?.ids);
    /** What a 409 `route_change` lists (docs/design/2026-12-04-provider-endpoints.md §6); null for any other answer. */
    this.changes = routeChanges(details?.changes);
  }
}

/** Keep the full path in a destination: a relay may serve different customers on the same origin. */
function destinationOf(d) {
  if (!d || typeof d.protocol !== "string") return null;
  if (typeof d.url === "string") return { protocol: d.protocol, url: d.url, state: d.state === "recent" ? "recent" : "unverified" };
  return typeof d.origin === "string" ? { protocol: d.protocol, origin: d.origin } : null;
}
/**
 * A `route_change`'s `changes` as the service gives them: `{model, agents: [{id, name}], from, to}` entries with a model name and
 * at least one Agent; null when none.
 */
function routeChanges(changes) {
  if (!Array.isArray(changes)) return null;
  const out = changes
    .filter((c) => c && typeof c.model === "string" && Array.isArray(c.agents))
    .map((c) => ({
      model: c.model,
      agents: c.agents.filter((a) => a && typeof a.id === "string" && typeof a.name === "string").map((a) => ({ id: a.id, name: a.name })),
      from: destinationOf(c.from),
      to: destinationOf(c.to),
    }))
    .filter((c) => c.agents.length > 0);
  return out.length > 0 ? out : null;
}

const ID_STATES = new Set(["sent", "expired", "not_yours"]);
/** A refusal's `ids` as the service gives them (design 2026-12-01 §4.2): only `{id, state}` pairs of a known state; null when none. */
function refusedIds(ids) {
  if (!Array.isArray(ids)) return null;
  const out = ids.filter((x) => x && typeof x.id === "string" && ID_STATES.has(x.state)).map((x) => ({ id: x.id, state: x.state }));
  return out.length > 0 ? out : null;
}

const AUTH_PREFIX = "/api/auth/";
let onUnauthenticated = null;
let onTermsRequired = null;
let onAccountChanged = null;
let sessionEpoch = 0;
/** The account this page runs for (the sign-in gate's), named on every request (`X-Account`); null: none yet, or signed out. */
let account = null;
/** The header that names the account a request is made for (app/service/README.md, Sessions). */
export const ACCOUNT_HEADER = "X-Account";

/**
 * The account the page's data layer runs for (AuthRoot `confirm`), or null (signed out). Every request names it: the service answers a
 * request for another account than its session's — someone else signed in in this browser since — with 409 `account_changed` and
 * nothing of that other account's (T2 fix 3, S1). Such an answer reaches the handler (`setAccountChangedHandler`), and the request
 * never settles: nothing of it is applied anywhere, and no error is shown (the page is being given to the account that is signed in).
 */
export function setAccount(id) {
  account = typeof id === "string" ? id : null;
  // (What the service was told was for the account before: this one's start calls tell it again.)
  toldZone = null;
}

/** Registers the function called for a 409 `account_changed` of this session (see `setAccount`). Pass null to clear. */
export function setAccountChangedHandler(fn) {
  onAccountChanged = typeof fn === "function" ? fn : null;
}

/**
 * The header that says this browser's IANA time zone (task TZ): the service keeps it on the account (app/service/src/accounts/zone.ts,
 * read on `GET /api/me` and `GET /api/sync`), so an Agent's "now" is the clock of the person it answers. Sent on every request — the
 * lightest start call carries it; a zone changed while the page stays open is told before the next write (`tellChangedZone`).
 */
export const TIME_ZONE_HEADER = "X-Time-Zone";

/** This browser's IANA zone, or null when the browser does not say one. */
export function browserZone() {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" && zone.length > 0 ? zone : null;
  } catch {
    return null;
  }
}
const zoneHeaders = () => {
  const zone = browserZone();
  return zone ? { [TIME_ZONE_HEADER]: zone } : {};
};

/**
 * The zone the service was last told for this page's account: the one a start call it answered carried (`GET /api/me`, `GET /api/sync`,
 * which keep it); null — none yet, or that call carried none. A page left open while its browser's zone changes (a traveller) tells the
 * service the new one before its next write (`tellChangedZone`), so a reply that write starts is in it. The service keeps it only at the
 * start calls: no other request writes it.
 */
let toldZone = null;
let telling = null;
/**
 * A request may be left without any answer for minutes when a phone changes networks under it. One whose end somebody waits for is given
 * this long (`within`), then it is cut and reads as one that got no answer: a send (then what became of it is asked), and a small question.
 */
export const SEND_LIMIT_MS = 20_000;
export const ASK_LIMIT_MS = 10_000;
const START_CALL = /^\/api\/(?:me|sync)(?:\?|$)/;

/** Before a write (anything but a GET): the service is told this browser's zone first when it is not the one last told — once, together. */
async function tellChangedZone() {
  const zone = browserZone();
  if (account === null || toldZone === null || zone === null || zone === toldZone) return;
  telling ??= request("GET", "/api/me", undefined, { within: ASK_LIMIT_MS })
    .catch(() => {})
    .finally(() => {
      telling = null;
    });
  await telling;
}

/**
 * The headers naming the account (none when no account is set, or `anyAccount`: the sign-in gate's own reading of who is signed in),
 * and this browser's zone.
 */
const accountHeaders = (options) => ({ ...zoneHeaders(), ...(account !== null && !options?.anyAccount ? { [ACCOUNT_HEADER]: account } : {}) });

/** A 409 `account_changed`: the handler is told (once per answer, of this session only), and the caller's promise never settles. */
function accountChanged(epoch) {
  if (epoch === sessionEpoch && onAccountChanged) {
    try {
      onAccountChanged();
    } catch {
      /* the handler must not throw into the request */
    }
  }
  return new Promise(() => {});
}
const isAccountChanged = (status, data) => status === 409 && data?.error === "account_changed";

/**
 * Registers the function called for every 403 `terms_required` of this session (the service's answer to any signed-in
 * request while the account has not accepted the terms and the privacy policy in force). Pass null to clear.
 */
export function setTermsRequiredHandler(fn) {
  onTermsRequired = typeof fn === "function" ? fn : null;
}

/** A new session or the end of one: 401s of requests that started before this are about the old session. */
export function bumpSessionEpoch() {
  sessionEpoch += 1;
}

/**
 * Registers the function called once for every 401 response. Pass null to clear. 401s from `/api/auth/*` never
 * reach it: a wrong password or a spent reset token is not an ended session.
 */
export function setUnauthenticatedHandler(fn) {
  onUnauthenticated = typeof fn === "function" ? fn : null;
}

async function readJson(res) {
  try {
    return parseJson(await res.text());
  } catch {
    // The body was cut while it was read (a reload mid-answer, a dropped connection): a network failure like a failed fetch, as an ApiError.
    return cut();
  }
}

/**
 * Once the page is going away (`pagehide`: a reload, a close, leaving for another page) the browser aborts what is in flight, and an answer
 * nobody will read is no failure: such a request stays pending (the page that asked is gone with it). A page restored from the back/forward cache
 * (`pageshow`) is alive again. Outside that, a failed request is a failure — never swallowed.
 */
let leaving = false;
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    leaving = true;
  });
  window.addEventListener("pageshow", () => {
    leaving = false;
  });
}
const cut = () => {
  if (leaving) return new Promise(() => {});
  throw new ApiError(0, "network_error");
};

/**
 * @param {string} method
 * @param {string} path absolute path starting with /api
 * @param {unknown} [body] sent as JSON when given; no body and no content type otherwise
 * @param {{signal?: AbortSignal, within?: number, anyAccount?: boolean}} [options] `signal` ends the request early (the caller that aborts is
 *   not waiting for it any more); `within` cuts it after so many ms (`SEND_LIMIT_MS`); `anyAccount` names no account (`setAccount`): only
 *   the sign-in gate's reading of who is signed in
 * @returns the parsed JSON body (null when empty)
 */
export async function request(method, path, body, options) {
  if (method !== "GET") await tellChangedZone();
  if (!options?.within) return exchange(method, path, body, options);
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), options.within);
  try {
    return await exchange(method, path, body, { ...options, signal: limit.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function exchange(method, path, body, options) {
  const init = { method, credentials: "same-origin", headers: { Accept: "application/json", ...accountHeaders(options) } };
  if (options?.signal) init.signal = options.signal;
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  const epoch = sessionEpoch;
  const sentAt = Date.now();
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    return cut();
  }
  readServerDate(res, sentAt);

  const data = await readJson(res);
  if (res.ok) {
    // A start call answered for this page's account: the zone it carried is what the service keeps now.
    if (method === "GET" && START_CALL.test(path) && account !== null && init.headers[ACCOUNT_HEADER] === account) toldZone = init.headers[TIME_ZONE_HEADER] ?? null;
    return data;
  }
  if (isAccountChanged(res.status, data)) return accountChanged(epoch);

  throw apiErrorOf(res.status, data, path, epoch);
}

/**
 * Whether a file the page shows by its address (an `<img>`'s, which sends the session cookie and nothing else) is there for me now: a HEAD
 * of `path` → true (2xx), false (404), null (anything else: not known — signed out, offline, a passing failure).
 */
export async function headExists(path) {
  const res = await headOf(path);
  if (res?.ok) return true;
  return res?.status === 404 ? false : null;
}
/** What kind of file that is (its `Content-Type`), or null when it is not there for me or not known. */
export async function headType(path) {
  const res = await headOf(path);
  return res?.ok ? res.headers.get("content-type") : null;
}
/** The answer to a HEAD of `path`, or null when none came. */
async function headOf(path) {
  try {
    return await fetch(path, { method: "HEAD", credentials: "same-origin" });
  } catch {
    return null;
  }
}

/** The service's clock, from an answer's `Date` header (api/serverClock.js). */
function readServerDate(res, sentAt) {
  noteServerDate(res?.headers?.get?.("date") ?? null, sentAt, Date.now());
}

/**
 * Sends raw bytes (a File or Blob) as the body, e.g. `PUT /api/me/avatar`. Same origin, cookie session; the answer
 * is JSON as in `request`.
 * @param {string} method
 * @param {string} path absolute path starting with /api
 * @param {Blob} body
 * @param {string} contentType
 */
export async function requestBytes(method, path, body, contentType) {
  const epoch = sessionEpoch;
  const sentAt = Date.now();
  let res;
  try {
    res = await fetch(path, { method, credentials: "same-origin", headers: { Accept: "application/json", "Content-Type": contentType, ...accountHeaders() }, body });
  } catch {
    return cut();
  }
  readServerDate(res, sentAt);
  const data = await readJson(res);
  if (res.ok) return data;
  if (isAccountChanged(res.status, data)) return accountChanged(epoch);
  throw apiErrorOf(res.status, data, path, epoch);
}

/** The ApiError for a non-2xx answer; a 401 on a non-auth path first reaches the registered handler. */
function apiErrorOf(status, data, path, epoch) {
  const code = typeof data?.error === "string" ? data.error : "unknown";
  const reason = typeof data?.reason === "string" ? data.reason : null;
  const resetsAt = typeof data?.resetsAt === "string" ? data.resetsAt : null;
  const agents = Array.isArray(data?.agents)
    ? data.agents.filter((a) => a && typeof a.id === "string" && typeof a.name === "string").map((a) => ({ id: a.id, name: a.name }))
    : null;
  const left = Number.isFinite(data?.left) ? data.left : null;
  const availableAt = typeof data?.availableAt === "string" ? data.availableAt : null;
  const error = new ApiError(status, code, reason, { resetsAt, agents, left, count: data?.count === true, availableAt, ids: data?.ids, changes: data?.changes });
  if (status === 401 && onUnauthenticated && epoch === sessionEpoch && !path.startsWith(AUTH_PREFIX)) {
    try {
      onUnauthenticated(error);
    } catch {
      /* the handler must never replace the ApiError */
    }
  }
  if (status === 403 && code === "terms_required" && onTermsRequired && epoch === sessionEpoch) {
    try {
      onTermsRequired(error);
    } catch {
      /* as above */
    }
  }
  return error;
}

function parseJson(text) {
  if (!text) return null;
  try {
    return parseAnswer(text);
  } catch {
    return null;
  }
}

/**
 * POSTs a FormData (a multipart upload) with progress. Same origin, so the session cookie goes along; no
 * Content-Type is set (the browser adds the multipart boundary). Errors are ApiErrors as in `request`;
 * aborting through `signal` rejects with `ApiError(0, "aborted")`.
 * @param {string} path absolute path starting with /api
 * @param {FormData} form
 * @param {{onProgress?: (fraction: number) => void, signal?: AbortSignal}} [options]
 * @returns the parsed JSON body
 */
export const upload = (path, form, options) => sendWithProgress("POST", path, form, null, options);

/**
 * Sends raw bytes (a File or Blob) as the body with progress, as `upload` sends a form: an Agent's look (`PUT …/look`), whose waiting
 * the page shows. Errors, the session and aborting are `upload`'s.
 * @param {string} method
 * @param {string} path absolute path starting with /api
 * @param {Blob} body
 * @param {string} contentType
 * @param {{onProgress?: (fraction: number) => void, signal?: AbortSignal}} [options]
 */
export const requestBytesWithProgress = (method, path, body, contentType, options) => sendWithProgress(method, path, body, contentType, options);

/** The one XMLHttpRequest of `upload` and `requestBytesWithProgress` (fetch reports no upload progress). `contentType` null: the browser's. */
function sendWithProgress(method, path, body, contentType, { onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError(0, "aborted"));
      return;
    }
    const epoch = sessionEpoch;
    const xhr = new XMLHttpRequest();
    xhr.open(method, path);
    xhr.setRequestHeader("Accept", "application/json");
    if (contentType) xhr.setRequestHeader("Content-Type", contentType);
    for (const [name, value] of Object.entries(accountHeaders())) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress?.(Math.min(1, event.loaded / event.total));
    };
    xhr.onload = () => {
      const data = parseJson(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else if (isAccountChanged(xhr.status, data)) accountChanged(epoch);
      else reject(apiErrorOf(xhr.status, data, path, epoch));
    };
    xhr.onerror = () => reject(new ApiError(0, "network_error"));
    xhr.onabort = () => reject(new ApiError(0, "aborted"));
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}
