import { afterEach, describe, expect, test, vi } from "vitest";
import { api, cookieHeaderFrom, mailLink, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

// Task STAY: a session lasts 90 days from its LAST USE (auth.ts `SESSION_LIFETIME_SECONDS`), and the browser's cookie follows each
// extension. Better Auth extends a session at most once a day (`updateAge`, its default of one day) and compares expiry in JavaScript
// (`Date`), so only `Date` is moved here: the database's own clock, the pool's and Fastify's timers run as they are.

const DAY_MS = 24 * 60 * 60 * 1000;
const LIFETIME_DAYS = 90;
const LIFETIME_SECONDS = LIFETIME_DAYS * 24 * 60 * 60;

describe("a session rolls with use", () => {
  const { app } = useApp();
  let start = 0;

  /** Moves `Date` (only) to `days` after the test's start. */
  function dayOf(days: number): void {
    vi.setSystemTime(start + days * DAY_MS);
  }
  async function signedIn(name: string): Promise<Actor> {
    const actor = await signUp(app, name);
    start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    return actor;
  }
  afterEach(() => {
    vi.useRealTimers();
  });

  const me = (cookie: string) => app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
  const setCookies = (res: { headers: Record<string, unknown> }): string[] => {
    const v = res.headers["set-cookie"];
    return Array.isArray(v) ? (v as string[]) : typeof v === "string" ? [v] : [];
  };
  const sessionCookie = (res: { headers: Record<string, unknown> }) => setCookies(res).find((c) => /session_token=/.test(c));

  test("used on day 6, it is still valid on day 12, and the reply that extended it re-set the cookie for 90 more days", async () => {
    const a = await signedIn("roll_six");
    dayOf(6);
    const day6 = await me(a.cookie);
    expect(day6.statusCode).toBe(200);
    const refreshed = sessionCookie(day6);
    expect(refreshed).toBeDefined();
    expect(refreshed).toMatch(new RegExp(`Max-Age=${LIFETIME_SECONDS}(;|$)`));
    expect(refreshed).toMatch(/HttpOnly/i);
    expect(refreshed).toMatch(/SameSite=Lax/i);
    dayOf(12);
    expect((await me(cookieHeaderFrom(refreshed))).statusCode).toBe(200);
  });

  test("used every 60 days it outlives 90 days from sign-in; any signed-in route re-sets the cookie, not only /api/me", async () => {
    const a = await signedIn("roll_sixty");
    dayOf(60);
    const day60 = await app.inject({ method: "GET", url: "/api/agents", headers: { cookie: a.cookie } });
    expect(day60.statusCode).toBe(200);
    expect(sessionCookie(day60)).toMatch(new RegExp(`Max-Age=${LIFETIME_SECONDS}(;|$)`));
    dayOf(120);
    const day120 = await me(a.cookie);
    expect(day120.statusCode).toBe(200);
    expect(sessionCookie(day120)).toBeDefined();
    dayOf(200);
    expect((await me(a.cookie)).statusCode).toBe(200);
  });

  test("a session unused for 90 days is 401", async () => {
    const a = await signedIn("roll_idle");
    dayOf(LIFETIME_DAYS - 1);
    expect((await me(a.cookie)).statusCode).toBe(200);
    // 90 days after that last use, and a moment.
    vi.setSystemTime(Date.now() + LIFETIME_SECONDS * 1000 + 1000);
    expect((await me(a.cookie)).statusCode).toBe(401);
  });

  test("a request within the same day extends nothing and sets no cookie", async () => {
    const a = await signedIn("roll_same_day");
    const before = await app.deps.db.query<{ expiresAt: Date }>(`select "expiresAt" from "session"`);
    dayOf(0.5);
    const res = await me(a.cookie);
    expect(res.statusCode).toBe(200);
    expect(setCookies(res)).toEqual([]);
    const after = await app.deps.db.query<{ expiresAt: Date }>(`select "expiresAt" from "session"`);
    expect(after.rows).toEqual(before.rows);
    // Once extended on a later day, the rest of that day extends nothing again.
    dayOf(3);
    expect(sessionCookie(await me(a.cookie))).toBeDefined();
    dayOf(3.5);
    expect(setCookies(await me(a.cookie))).toEqual([]);
  });

  test("rememberMe: false keeps a browser-session cookie and a one-day session that use does not extend", async () => {
    const a = await signUp(app, "roll_forget");
    const signIn = await app.inject({ method: "POST", url: "/api/auth/sign-in/email", payload: { email: a.email, password: a.password, rememberMe: false } });
    expect(signIn.statusCode).toBe(200);
    const token = sessionCookie(signIn);
    expect(token).toBeDefined();
    expect(token).not.toMatch(/Max-Age|Expires/i);
    const cookie = cookieHeaderFrom(signIn.headers["set-cookie"]);
    start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    dayOf(0.9);
    const used = await me(cookie);
    expect(used.statusCode).toBe(200);
    expect(setCookies(used)).toEqual([]);
    dayOf(1.1);
    expect((await me(cookie)).statusCode).toBe(401);
  });

  test("sign-out still ends an extended session at once", async () => {
    const a = await signedIn("roll_out");
    dayOf(6);
    const cookie = cookieHeaderFrom(sessionCookie(await me(a.cookie)));
    expect((await api(app, { cookie }, "POST", "/api/auth/sign-out", {})).status).toBe(200);
    expect((await me(cookie)).statusCode).toBe(401);
  });

  test("a password reset still ends an extended session at once", async () => {
    const a = await signedIn("roll_reset");
    dayOf(6);
    const cookie = cookieHeaderFrom(sessionCookie(await me(a.cookie)));
    await api(app, null, "POST", "/api/auth/request-password-reset", { email: a.email });
    const link = await mailLink(app, a.email, "reset_password");
    const token = new URLSearchParams(link.split("?")[1]).get("token")!;
    expect((await api(app, null, "POST", "/api/auth/reset-password", { newPassword: "a brand new password", token })).status).toBe(200);
    expect((await me(cookie)).statusCode).toBe(401);
  });
});
