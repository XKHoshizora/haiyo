import { describe, expect, it } from "vitest";
import { SIGN_IN_LOCK_MS } from "../src/auth/auth.ts";
import { failureLock, limitKeyOf } from "../src/limits.ts";
import { api, mailLink, signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Security review S1-1 (2026-12-08): sign-in counted only per address + e-mail and per address, so an attacker rotating addresses
 * (a proxy pool, or the 2^64 addresses of one IPv6 /64) had no cap on password guesses against one account. Now an account's FAILED
 * sign-ins are counted whatever address they come from (10 in 10 minutes), and every address-keyed limit counts an IPv6 client by its /64.
 */

describe("failureLock", () => {
  it("locks a key at `max` failures until its window, counted from the first failure, is over", () => {
    const lock = failureLock(3, 1000);
    expect(lock.lockedUntil("a", 0)).toBeNull();
    lock.count("a", 0);
    lock.count("a", 100);
    expect(lock.lockedUntil("a", 200)).toBeNull();
    lock.count("a", 200);
    expect(lock.lockedUntil("a", 300)).toBe(1000);
    expect(lock.lockedUntil("b", 300)).toBeNull();
    expect(lock.lockedUntil("a", 999)).toBe(1000);
    expect(lock.lockedUntil("a", 1000)).toBeNull();
    // A new window starts with the next failure.
    lock.count("a", 1500);
    expect(lock.lockedUntil("a", 1600)).toBeNull();
  });

  it("an attempt counted before it is made is given back once (and not into a later window); clear forgets the key", () => {
    const lock = failureLock(2, 1000);
    const first = lock.count("a", 0);
    lock.count("a", 0);
    expect(lock.lockedUntil("a", 1)).toBe(1000);
    first();
    first();
    expect(lock.lockedUntil("a", 1)).toBeNull();
    lock.count("a", 2);
    expect(lock.lockedUntil("a", 3)).toBe(1000);
    lock.clear("a");
    expect(lock.lockedUntil("a", 3)).toBeNull();
    const old = lock.count("b", 0);
    lock.count("b", 1200); // b's first window is over: this is a new one
    old(); // belongs to the old window: changes nothing
    lock.count("b", 1300);
    expect(lock.lockedUntil("b", 1300)).toBe(2200);
  });

  it("a rest (a successful reset) counts nothing and locks nothing until the key's next success or the window's length, whichever is first", () => {
    const lock = failureLock(2, 1000);
    lock.count("a", 0);
    lock.count("a", 0);
    expect(lock.lockedUntil("a", 1)).toBe(1000);
    lock.rest("a", 100);
    expect(lock.lockedUntil("a", 101)).toBeNull();
    for (let i = 0; i < 5; i++) lock.count("a", 200)();
    for (let i = 0; i < 5; i++) lock.count("a", 200);
    expect(lock.lockedUntil("a", 300)).toBeNull();
    // It ends with the window's length (100 + 1000) …
    lock.count("a", 1100);
    lock.count("a", 1100);
    expect(lock.lockedUntil("a", 1101)).toBe(2100);
    // … or with the key's next success, whichever is first.
    lock.rest("b", 0);
    lock.clear("b");
    lock.count("b", 1);
    lock.count("b", 1);
    expect(lock.lockedUntil("b", 2)).toBe(1001);
  });

  it("a key whose every attempt was given back is forgotten at once (an answer that was no failure keeps nothing for the window)", () => {
    const lock = failureLock(1, 1000);
    lock.count("a", 0)();
    lock.count("a", 500);
    expect(lock.lockedUntil("a", 600)).toBe(1500);
  });

  it("forgets windows that are over, oldest first, whatever order the keys were touched in", () => {
    const lock = failureLock(1, 1000);
    lock.count("a", 0);
    lock.count("b", 500);
    lock.count("a", 600); // still a's first window
    expect(lock.lockedUntil("a", 1000)).toBeNull();
    expect(lock.lockedUntil("b", 1000)).toBe(1500);
    expect(lock.lockedUntil("b", 1500)).toBeNull();
  });
});

describe("limitKeyOf: an IPv6 client counts as its /64, an IPv4 one as its address", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:DB8:1:2::9", "2001:db8:1:2::/64"],
    ["2001:db8:0001:0002:ffff::", "2001:db8:1:2::/64"],
    ["2001:db8:1:3::1", "2001:db8:1:3::/64"],
    ["2001:db8::", "2001:db8:0:0::/64"],
    ["::ffff:192.0.2.1", "192.0.2.1"],
    ["::ffff:c000:201", "192.0.2.1"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["64:ff9b::192.0.2.1", "64:ff9b:0:0::/64"],
    ["not an address", "not an address"],
  ])("%s → %s", (address, key) => {
    expect(limitKeyOf(address)).toBe(key);
  });
});

describe("sign-in: an account's failed attempts, from any address", () => {
  const { app } = useApp({ env: { RATE_LIMIT_SCALE: "1" }, config: { clientIpHeader: "x-real-ip" } });
  let next = 0;
  /** A fresh client address each time: what an attacker rotating through a proxy pool looks like. */
  const fresh = () => `198.51.100.${(next++ % 250) + 1}`;
  const signInFrom = (ip: string, email: string, password: string) =>
    app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers: { "x-real-ip": ip }, payload: { email, password } });

  it("10 wrong passwords from 10 addresses lock the account for 10 minutes from the first: the right password too, any address; another account is free", async () => {
    const a = await signUp(app, "lock_target");
    const b = await signUp(app, "lock_other");
    const started = Date.now();
    for (let i = 0; i < 10; i++) expect((await signInFrom(fresh(), a.email, `wrong-password-${i}`)).statusCode).toBe(401);
    const locked = await signInFrom(fresh(), a.email, "wrong-password-x");
    expect(locked.statusCode).toBe(429);
    const body = locked.json() as { error: string; availableAt: string };
    expect(Object.keys(body).sort()).toEqual(["availableAt", "error"]);
    expect(body.error).toBe("sign_in_locked");
    const until = Date.parse(body.availableAt);
    expect(until).toBeGreaterThanOrEqual(started + SIGN_IN_LOCK_MS);
    expect(until).toBeLessThanOrEqual(Date.now() + SIGN_IN_LOCK_MS);
    // The owner, with the right password, waits too (or resets: below); case and spaces do not make another account.
    expect((await signInFrom(fresh(), a.email, a.password)).json()).toMatchObject({ error: "sign_in_locked" });
    expect((await signInFrom(fresh(), ` ${a.email.toUpperCase()} `, a.password)).statusCode).toBe(429);
    expect((await signInFrom(fresh(), b.email, b.password)).statusCode).toBe(200);
  });

  it("is the same for an e-mail nobody has, so it tells nobody which accounts exist", async () => {
    for (let i = 0; i < 10; i++) expect((await signInFrom(fresh(), "ghost-lock@example.test", "wrong-password-0")).statusCode).toBe(401);
    expect((await signInFrom(fresh(), "ghost-lock@example.test", "wrong-password-0")).json()).toMatchObject({ error: "sign_in_locked" });
  });

  it("a password reset works during the lock and ends it: the owner signs in with the new password at once", async () => {
    const a = await signUp(app, "lock_reset");
    for (let i = 0; i < 10; i++) await signInFrom(fresh(), a.email, `wrong-password-${i}`);
    expect((await signInFrom(fresh(), a.email, a.password)).statusCode).toBe(429);
    expect((await api(app, null, "POST", "/api/auth/request-password-reset", { email: a.email })).status).toBe(200);
    const token = new URLSearchParams((await mailLink(app, a.email, "reset_password")).split("?")[1]).get("token")!;
    const newPassword = "a new password after the lock";
    expect((await api(app, null, "POST", "/api/auth/reset-password", { newPassword, token })).status).toBe(200);
    expect((await signInFrom(fresh(), a.email, newPassword)).statusCode).toBe(200);
  });

  it("review B1: an attacker who keeps failing while the owner resets cannot lock the account again before the owner signs in with the new password", async () => {
    const a = await signUp(app, "lock_rest");
    for (let i = 0; i < 10; i++) await signInFrom(fresh(), a.email, `wrong-password-${i}`);
    expect((await signInFrom(fresh(), a.email, a.password)).json()).toMatchObject({ error: "sign_in_locked" });
    expect((await api(app, null, "POST", "/api/auth/request-password-reset", { email: a.email })).status).toBe(200);
    const token = new URLSearchParams((await mailLink(app, a.email, "reset_password")).split("?")[1]).get("token")!;
    const newPassword = "the owner's new password";
    expect((await api(app, null, "POST", "/api/auth/reset-password", { newPassword, token })).status).toBe(200);
    // The attacker polls and refills at once: none of it counts while the account rests …
    for (let i = 0; i < 12; i++) expect((await signInFrom(fresh(), a.email, `wrong-again-${i}`)).statusCode).toBe(401);
    // … so the owner, typing the new password after all that, is in.
    expect((await signInFrom(fresh(), a.email, newPassword)).statusCode).toBe(200);
    // That success ends the rest: failures count again.
    for (let i = 0; i < 10; i++) expect((await signInFrom(fresh(), a.email, `wrong-after-${i}`)).statusCode).toBe(401);
    expect((await signInFrom(fresh(), a.email, newPassword)).json()).toMatchObject({ error: "sign_in_locked" });
  });

  it("only failures count: a success forgets them, a right password of an unverified account and a malformed body are not counted", async () => {
    const a = await signUp(app, "lock_success");
    for (let i = 0; i < 9; i++) await signInFrom(fresh(), a.email, `wrong-password-${i}`);
    expect((await signInFrom(fresh(), a.email, a.password)).statusCode).toBe(200);
    for (let i = 0; i < 9; i++) expect((await signInFrom(fresh(), a.email, `wrong-password-${i}`)).statusCode).toBe(401);
    // Not failures: a body the schema refuses (no password).
    for (let i = 0; i < 3; i++) {
      expect((await app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers: { "x-real-ip": fresh() }, payload: { email: a.email } })).statusCode).toBe(400);
    }
    expect((await signInFrom(fresh(), a.email, a.password)).statusCode).toBe(200);
  });

  it("attempts sent at once cannot all pass before any has failed: at most 10 reach the password check", async () => {
    const a = await signUp(app, "lock_burst");
    const answers = await Promise.all(Array.from({ length: 25 }, (_, i) => signInFrom(fresh(), a.email, `wrong-password-${i}`)));
    const statuses = answers.map((r) => r.statusCode);
    expect(statuses.filter((s) => s === 401)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(15);
  });
});

describe("address limits count an IPv6 client by its /64", () => {
  const { app } = useApp({ env: { RATE_LIMIT_SCALE: "1" }, config: { clientIpHeader: "x-real-ip" } });
  const register = (ip: string) => app.inject({ method: "POST", url: "/api/register", headers: { "x-real-ip": ip }, payload: {} }).then((r) => r.statusCode);

  it("ten addresses of one /64 share its budget; another /64, and an IPv4 client written as IPv6, have their own", async () => {
    for (let i = 0; i < 10; i++) expect(await register(`2001:db8:aa:1::${(i + 1).toString(16)}`)).toBe(400);
    expect(await register("2001:db8:aa:1:ffff:ffff:ffff:ffff")).toBe(429);
    expect(await register("2001:db8:aa:2::1")).toBe(400);
    for (let i = 0; i < 10; i++) expect(await register("192.0.2.44")).toBe(400);
    expect(await register("::ffff:192.0.2.44")).toBe(429);
  });

  it("so does the sign-in limiter's per-address counter (60 a minute)", async () => {
    const signInFrom = (ip: string, i: number) =>
      app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers: { "x-real-ip": ip }, payload: { email: `spray${i}@example.test`, password: "wrong-password-0" } });
    for (let i = 0; i < 60; i++) expect((await signInFrom(`2001:db8:bb:1::${(i + 1).toString(16)}`, i)).statusCode).toBe(401);
    expect((await signInFrom("2001:db8:bb:1::ffff", 99)).statusCode).toBe(429);
  }, 60_000);
});
