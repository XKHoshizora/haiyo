import { createContext, useContext } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, useApi } from "./api.js";

/**
 * The operator's session as the admin app sees it (docs/design/2026-12-07-admin-foundation.md §2d), from `GET /api/admin/session` and,
 * for a full session, `GET /api/admin/me` (app/service/src/admin/routes.ts):
 * - `signedOut`: no session, or its clocks ran out (401);
 * - `enrolment`: a session that may only finish enrolment (a password alone before an authenticator exists, or a backup code);
 * - `signedIn`: a full session, with the role's permissions (what the menu and the buttons offer; the service decides again).
 * The fourth state, "needs step-up", belongs to one command: a `money` command asks for a fresh password + code proof bound to its own
 * operation and input (`proveFor`), inside its dialog (kit/CommandDialog.jsx).
 */

export const SESSION_KEY = ["session"];
const AUTH = "/api/admin/auth";

export function useOperatorSession() {
  const api = useApi();
  return useQuery({
    queryKey: SESSION_KEY,
    queryFn: async () => {
      let s;
      try {
        s = await api.get("/api/admin/session");
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return { state: "signedOut" };
        throw err;
      }
      if (s.enrolmentOnly) return { state: "enrolment", name: s.name, role: s.role, permissions: [] };
      const me = await api.get("/api/admin/me");
      return { state: "signedIn", name: me.name, role: me.role, permissions: me.permissions, operatorId: me.operatorId };
    },
    staleTime: Infinity,
    retry: false,
  });
}

/** What the signed-in operator's role may do (`can("people.read")`). */
export const SessionContext = createContext({ state: "signedOut", permissions: [], email: null, setEmail: () => {} });
export function useSession() {
  return useContext(SessionContext);
}
export function useCan() {
  const s = useSession();
  return (permission) => (s.permissions ?? []).includes(permission);
}

/**
 * The sign-in address remembered on this device, so the next sign-in starts with it filled in: ONLY the address (never a password, a
 * code or anything the session holds), in `localStorage`, written once a password step is accepted. Signing out keeps it; 「换一个邮箱」
 * forgets it. Storage refused (a private window): nothing is remembered and nothing breaks.
 */
const REMEMBERED_EMAIL = "haiyo-admin.email";
export function rememberedEmail() {
  try {
    const v = window.localStorage.getItem(REMEMBERED_EMAIL);
    return v !== null && v.includes("@") ? v : null;
  } catch {
    return null;
  }
}
export function rememberEmail(email) {
  try {
    window.localStorage.setItem(REMEMBERED_EMAIL, email);
  } catch {
    // not remembered
  }
}
export function forgetEmail() {
  try {
    window.localStorage.removeItem(REMEMBERED_EMAIL);
  } catch {
    // nothing kept
  }
}

/** Signs in with e-mail and password: `{twoFactor: true}` when a code is asked next, else an enrolment-only session was made. */
export async function signInPassword(api, { email, password }) {
  const r = await api.post(`${AUTH}/sign-in/email`, { email, password });
  return { twoFactor: r?.twoFactorRedirect === true };
}

/** The authenticator code of a sign-in (or of an enrolment), with the one command it proves (`proof`) when it is a step-up. */
export function verifyCode(api, { code, proof }) {
  return api.post(`${AUTH}/two-factor/verify-totp`, { code, ...(proof ? { proof } : {}) });
}

export function verifyBackupCode(api, { code }) {
  return api.post(`${AUTH}/two-factor/verify-backup-code`, { code });
}

/** Starts enrolment (an enrolment-only session): `{totpURI, backupCodes}`, shown once. */
export function startEnrolment(api, { password }) {
  return api.post(`${AUTH}/two-factor/enable`, { password });
}

/** Sets the password of a setup link: the account's address when the service names it (`{status, email}`), else null (an older service). */
export async function setPassword(api, { token, newPassword }) {
  const r = await api.post(`${AUTH}/reset-password`, { token, newPassword });
  const email = typeof r?.email === "string" ? r.email.trim() : "";
  return { email: email.includes("@") ? email : null };
}

/**
 * The step-up proof (§2d "Last factor proof"): a fresh password + code sign-in made for exactly one command as it will be sent —
 * its operation id, name, input, reason and case (`proof`, app/service/src/admin/operations.ts PROOF_FOR). It replaces the session; the
 * command must then be sent within 5 minutes, with exactly that body.
 */
export async function proveFor(api, { email, password, code, proof }) {
  const first = await signInPassword(api, { email, password });
  if (!first.twoFactor) throw new ApiError({ status: 403, code: "enrolment_required", line: "这个账号还没有绑定验证器，请先完成绑定" });
  await verifyCode(api, { code, proof });
}

export async function signOut(api, queryClient) {
  try {
    await api.post(`${AUTH}/sign-out`, {});
  } finally {
    signedOutLocally(queryClient);
  }
}

/** §2b: nothing an operator saw stays in the page's memory once the session is gone; the app shows the sign-in screen. */
export function signedOutLocally(queryClient) {
  queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] });
  queryClient.setQueryData(SESSION_KEY, { state: "signedOut" });
}

export function useRefreshSession() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: SESSION_KEY });
}
