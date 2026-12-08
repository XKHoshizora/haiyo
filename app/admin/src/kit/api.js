import { createContext, useContext } from "react";
import { refusalLine } from "./copy.js";

/**
 * The admin app's one way to the service (docs/design/2026-12-07-admin-foundation.md §2a): same origin as the admin host, relative
 * `/api/admin/*` URLs only, the operators' HttpOnly cookies sent by the browser (`credentials: "same-origin"`), JSON bodies.
 * - Origin: a write on the admin host needs `Origin` exactly ADMIN_ORIGIN, and a browser sends it by itself on a same-origin POST;
 *   nothing here sets or forges it, and no request ever goes to another origin (no CORS, no absolute URL).
 * - No redirect is followed (`redirect: "manual"`): a body with a password or a code never goes anywhere the admin host did not answer.
 * - A request the app makes by itself (`background`) is marked `x-admin-background`, so it never moves the idle clock (§2d).
 * - Every refusal becomes an `ApiError` with its code, the values the service sent beside it and ONE plain Chinese line (`line`);
 *   a lost answer is `uncertain` (the request may or may not have arrived).
 */

export class ApiError extends Error {
  constructor({ status, code, line, values = {}, uncertain = false }) {
    super(line);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.line = line;
    this.values = values;
    this.uncertain = uncertain;
  }
}

const BACKGROUND_HEADER = "x-admin-background";

/** `{status, json}` of an answer whose body is JSON (or empty), or null when it is not. */
async function readAnswer(res) {
  const text = await res.text();
  if (text === "") return { json: null };
  try {
    return { json: JSON.parse(text) };
  } catch {
    return null;
  }
}

/**
 * The client. `fetchImpl` is the browser's fetch (a test's fake); `onSignedOut` runs when the service says the session is gone
 * (401 `unauthenticated` / `session_expired`), so the app goes back to the sign-in screen.
 */
export function createApi({ fetchImpl = (...a) => globalThis.fetch(...a), onSignedOut = () => {} } = {}) {
  async function call(method, path, body, { background = false } = {}) {
    if (!path.startsWith("/api/admin/")) throw new Error(`not an admin path: ${path}`);
    const headers = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (background) headers[BACKGROUND_HEADER] = "1";
    let res;
    try {
      res = await fetchImpl(path, { method, headers, credentials: "same-origin", redirect: "manual", cache: "no-store", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch {
      throw new ApiError({ status: 0, code: "network", line: refusalLine("network"), uncertain: true });
    }
    const answer = await readAnswer(res).catch(() => null);
    if (res.status >= 200 && res.status < 300 && answer !== null) return answer.json;
    const json = answer?.json && typeof answer.json === "object" ? answer.json : {};
    // A gateway's page, a redirect, a 5xx, a 2xx that is not JSON: what happened behind it is not known.
    if (answer === null || res.status >= 500 || res.status < 200 || (res.status >= 300 && res.status < 400) || typeof json.error !== "string") {
      const code = typeof json.error === "string" ? json.error : res.status >= 500 ? "internal" : "network";
      throw new ApiError({ status: res.status, code, line: refusalLine(code), uncertain: true });
    }
    const { error: code, message, ...values } = json;
    // The session is gone (not a wrong code at a sign-in step, which is a 401 of its own code).
    if (res.status === 401 && (code === "unauthenticated" || code === "session_expired")) onSignedOut(code);
    throw new ApiError({ status: res.status, code, line: refusalLine(code, message), values });
  }
  return {
    get: (path, opts) => call("GET", path, undefined, opts),
    post: (path, body, opts) => call("POST", path, body ?? {}, opts),
    /** One command of the dispatcher (app/service/src/admin/commands.ts): `{receipt, replayed, once?}` or an ApiError. */
    command: (name, body) => call("POST", `/api/admin/commands/${encodeURIComponent(name)}`, body),
  };
}

export const ApiContext = createContext(null);

export function useApi() {
  const api = useContext(ApiContext);
  if (api === null) throw new Error("useApi outside <ApiContext>");
  return api;
}

/** Canonical JSON (keys sorted at every depth): what a proof is bound to, compared by the dialog as the service hashes it. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** A new operation id (§2g: made when a dialog first submits). */
export const newOperationId = () => globalThis.crypto.randomUUID();
