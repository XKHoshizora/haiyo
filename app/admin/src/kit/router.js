import { useEffect, useState } from "react";

/**
 * The admin app's own small router (as app/web's): the path alone, through the History API. Nothing an operator types — an e-mail,
 * a handle — is ever put in the URL (§2b: lookups stay in memory); a person's page is named by their id, which is pseudonymous.
 * A one-time token arriving in a link (`/setup-password?token=…`, `/link-account?token=…`) is read once and taken out of the
 * address bar and the history entry at once.
 */

const listeners = new Set();
const notify = () => listeners.forEach((fn) => fn());
if (typeof window !== "undefined") window.addEventListener("popstate", notify);

export function navigate(path, { replace = false } = {}) {
  if (replace) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
  notify();
}

export function usePath() {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const update = () => setPath(window.location.pathname);
    listeners.add(update);
    return () => listeners.delete(update);
  }, []);
  return path;
}

/** The `token` of a one-time link, read once and removed from the address bar (the page keeps it in memory only). */
export function takeLinkToken() {
  const url = new URL(window.location.href);
  const token = url.searchParams.get("token");
  if (token !== null) {
    url.searchParams.delete("token");
    window.history.replaceState(null, "", `${url.pathname}${url.search}`);
  }
  return token;
}

/** `/people/<uuid>` → the id; else null. */
export function personIdOf(path) {
  const m = /^\/people\/([0-9a-fA-F-]{36})$/.exec(path);
  return m ? m[1].toLowerCase() : null;
}
