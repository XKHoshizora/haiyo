// A small path router on the History API. Everything that is not an account screen is the app (a share link `/a/<agent id>` too).
import { useSyncExternalStore } from "react";
import { LEGAL_DOCS, LEGAL_PATHS } from "../legal/docs.js";
import { shareLinkOf } from "../state/location.js";

/** Failure codes Better Auth puts in `?error=` when the verification link redirects back. */
export const VERIFY_ERRORS = ["INVALID_TOKEN", "TOKEN_EXPIRED", "USER_NOT_FOUND", "INVALID_USER", "INVITE_USED_UP"];

const SCREENS = { "/signin": "signin", "/register": "register", "/verify": "verify", "/forgot": "forgot", "/reset-password": "reset" };
/** The public pages (src/legal/): open to anyone, signed in or not, whatever the session is doing. */
const LEGAL = Object.fromEntries(LEGAL_DOCS.map((doc) => [LEGAL_PATHS[doc], doc]));
const RESET_PATH = "/reset-password";
/** An assistant in a vendor's cloud asks to connect (ConnectPage.jsx): its sign-in leaves a handle after the `#`. */
const CONNECT_PATH = "/connect";

const cleanPath = (pathname) => pathname.replace(/\/+$/, "") || "/";

/**
 * @returns {{name: "signin"|"register"|"verify"|"forgot"|"reset"|"legal"|"connect"|"app", error?: string|null, verified?: boolean, doc?: string}}
 * Verification links return to /verify. A resend without a callback returns to / with a known code on failure.
 */
export function parseRoute({ pathname, search = "" }) {
  const path = cleanPath(pathname);
  const params = new URLSearchParams(search);
  const error = params.get("error");
  if (path === "/" && VERIFY_ERRORS.includes(error)) return { name: "verify", error };
  if (LEGAL[path]) return { name: "legal", doc: LEGAL[path] };
  if (path === CONNECT_PATH) return { name: "connect" };
  const name = SCREENS[path];
  if (name === "verify") {
    if (error !== null) return { name, error: VERIFY_ERRORS.includes(error) ? error : "INVALID_TOKEN" };
    return params.get("verified") === "1" ? { name, verified: true } : { name, error: null };
  }
  return { name: name ?? "app" };
}

/**
 * What to show for a route given the session: `{view}` or `{redirect}` (replace the address with that path).
 * `status` is "loading" | "in" | "terms" | "out"; while loading nothing is decided, so neither screen flashes (but a public page
 * is shown at once). "terms": signed in, with the terms or the privacy policy of a version not yet accepted — every page of
 * the app is the question (`accept`) until it is answered.
 */
export function decide(route, status) {
  if (route.name === "legal") return { view: "legal" };
  if (status === "loading") return { view: "loading" };
  const signedIn = status === "in" || status === "terms";
  if (status === "terms" && (route.name === "app" || route.name === "connect")) return { view: "accept" };
  switch (route.name) {
    case "signin":
      return signedIn ? { redirect: "/" } : { view: route.name };
    // A mail link may need a new invitation or reset even in a browser signed in to another account.
    case "register":
    case "forgot":
      return { view: route.name };
    case "verify":
      // Without an error a signed-in visitor has nothing to read here.
      return signedIn && !route.error ? { redirect: "/" } : { view: "verify" };
    case "reset":
      return { view: "reset" };
    case "connect":
      return signedIn ? { view: "connect" } : { redirect: "/signin" };
    default:
      return signedIn ? { view: "app" } : { redirect: "/signin" };
  }
}

// ───────── the address bar as a store
const listeners = new Set();
let cached = null;

function readLocation() {
  const { pathname, search } = globalThis.location;
  if (!cached || cached.pathname !== pathname || cached.search !== search) cached = { pathname, search };
  return cached;
}

function subscribe(fn) {
  listeners.add(fn);
  if (listeners.size === 1) globalThis.addEventListener("popstate", notify);
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) globalThis.removeEventListener("popstate", notify);
  };
}

function notify() {
  for (const fn of [...listeners]) fn();
}

export const useLocation = () => useSyncExternalStore(subscribe, readLocation, readLocation);

/** Goes to a path of this site. `replace` swaps the current history entry instead of adding one. */
export function navigate(path, { replace = false } = {}) {
  globalThis.history[replace ? "replaceState" : "pushState"](null, "", path);
  notify();
}

// ───────── an invitation's link
/** What a code may look like after the `#` (app/service/src/auth/invites.ts makes 20 of these characters; the service judges it). */
const INVITE = /^[A-Za-z0-9_-]{6,100}$/;
function readInvite() {
  const { pathname, hash } = globalThis.location;
  const code = hash.slice(1) || globalThis.history.state?.invitation || "";
  return cleanPath(pathname) === "/register" && INVITE.test(code) ? code : "";
}
/**
 * The code of the invitation's link that is open (`/register#<code>`), "" for none. It stays where it is until the registration is taken
 * (`hideInvitation`): what is after the `#` is sent to nobody, and a reload finds it again. (Another link pasted into this tab loads no
 * page: the browser says it as a `popstate`.)
 */
export const useInvitation = () => useSyncExternalStore(subscribe, readInvite, readInvite);
/**
 * The registration was taken with the code `invitation` (the link's, or one typed in its place): the link's leaves the address bar, where
 * the next one at this browser could read it. The entry of this tab keeps the one that was taken, unseen, for a reload: its use is taken
 * only once the address is verified, and one mistyped never is.
 */
export function hideInvitation(invitation) {
  if (!readInvite()) return;
  const { pathname, search } = globalThis.location;
  globalThis.history.replaceState({ ...globalThis.history.state, invitation }, "", pathname + search);
  notify();
}

// ───────── where a signed-out visit was going
let returnTo = null;
/**
 * Where a share link opened signed out is kept (find-agent D3): the browser's storage, so that it outlives this tab — a sign-up goes through the
 * verification mail, whose link opens a page of its own. Only a share link's path is written there, and it is checked again when read.
 */
export const RETURN_KEY = "agent-family:return-to";
/** How long a kept share link is followed: a sign-up's mail comes in minutes (fix round 1, G1: an hour at most). */
const RETURN_KEPT_MS = 60 * 60 * 1000;

function storage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
function forgetStored() {
  try {
    storage()?.removeItem(RETURN_KEY);
  } catch {
    // nothing kept, or nowhere to keep it
  }
}
/**
 * The share link kept, taken: when it is exactly what this page writes (`/a/<agent id>`, nothing before or after it) and not older than an
 * hour, its path; else null. Whatever was there is gone afterwards.
 */
function takeStored() {
  let kept = null;
  try {
    kept = JSON.parse(storage()?.getItem(RETURN_KEY) ?? "null");
  } catch {
    kept = null;
  }
  forgetStored();
  if (!kept || typeof kept.path !== "string" || !Number.isFinite(kept.at)) return null;
  if (Date.now() - kept.at > RETURN_KEPT_MS || kept.at > Date.now() + 60_000) return null;
  const agentId = shareLinkOf(kept.path);
  return agentId && kept.path === `/a/${agentId}` ? kept.path : null;
}

/**
 * A signed-out visit to a page of the app: its path is kept for after the sign-in — in memory, and a share link (`/a/<agent id>`) in the
 * browser's storage instead, where the sign-in of another tab finds it (the memory holds it only when the storage cannot). Another visit
 * leaves a kept share link alone (fix round 1, G1): only following it ends it.
 */
export const rememberReturn = (path) => {
  returnTo = path && path !== "/" ? path : null;
  const agentId = shareLinkOf(path);
  if (!agentId) return;
  try {
    storage().setItem(RETURN_KEY, JSON.stringify({ path: `/a/${agentId}`, at: Date.now() }));
    returnTo = null;
  } catch {
    // (No storage here: this tab's memory keeps it.)
  }
};
/** The path remembered by `rememberReturn` (this tab's, else a share link kept by any tab of this browser), once: the one followed is gone. */
export function takeReturn() {
  if (returnTo !== null) {
    const path = returnTo;
    returnTo = null;
    return path;
  }
  return takeStored();
}

// ───────── the address a verification link was for
/**
 * `/verify?verified=1#<e-mail>`: a link that verified in a browser nobody was signed in to. Takes the address out of the bar and returns it,
 * for the sign-in's box (a reload finds the box empty, no more); "" when there is none.
 */
export function takeVerifiedEmail() {
  const { pathname, search, hash } = globalThis.location;
  if (cleanPath(pathname) !== "/verify" || !hash) return "";
  globalThis.history.replaceState(globalThis.history.state, "", pathname + search);
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return "";
  }
}

// ───────── the reset token
/**
 * A phone loads the page again while one fetches a password elsewhere, and the link still works then: its token is kept for this tab alone
 * (sessionStorage), never in the address, the history or a request other than the reset's own. It goes once it is used or refused
 * (`clearResetToken`), and is given to no page once it is an hour old, which is as long as a link works. The history's entry of its page says when it came
 * (`resetAt`): going Back to the page of an older link, for another account perhaps, does not take this one's.
 */
const RESET_KEY = "haiyo.resetToken";
const RESET_KEPT_MS = 60 * 60 * 1000;
/** The same where the storage refuses: a reload then finds nothing, as before. */
let captured = null;

/**
 * On `/reset-password`: takes `?token=` from the address, removes the query from the address bar at once
 * (before any request), and keeps the token for the screen to take. Calling it again after the address
 * was cleaned — React may render twice, the page may be loaded again — returns the same token. Returns null when there is none.
 */
export function captureResetToken() {
  const { pathname, search } = globalThis.location;
  if (cleanPath(pathname) === RESET_PATH && search) {
    const token = new URLSearchParams(search).get("token");
    const resetAt = Date.now();
    if (token) {
      captured = token;
      try {
        globalThis.sessionStorage.setItem(RESET_KEY, JSON.stringify({ token, at: resetAt }));
      } catch {
        // (No storage here: this page's memory keeps it.)
      }
    }
    globalThis.history.replaceState({ ...globalThis.history.state, ...(token ? { resetAt } : {}) }, "", pathname);
  }
  return takeResetToken();
}

export function takeResetToken() {
  let kept = null;
  try {
    kept = JSON.parse(globalThis.sessionStorage.getItem(RESET_KEY) ?? "null");
  } catch {
    // nothing kept, or nowhere to keep it
  }
  if (!kept || kept.at !== globalThis.history.state?.resetAt) return captured;
  const age = Date.now() - kept.at;
  if (typeof kept.token === "string" && age > -60_000 && age < RESET_KEPT_MS) return kept.token;
  clearResetToken();
  return null;
}
export function clearResetToken() {
  captured = null;
  try {
    globalThis.sessionStorage.removeItem(RESET_KEY);
  } catch {
    // nothing kept, or nowhere to keep it
  }
}
