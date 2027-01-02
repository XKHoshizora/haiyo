import { describe, expect, it, vi } from "vitest";
import { lockAccountEmail } from "../src/auth/accounts.ts";
import { makeInvite } from "../src/auth/invites.ts";
import { sweepMail } from "../src/auth/mailer.ts";
import { keptResetLink, RESET_LINKS } from "../src/auth/reset-links.ts";
import type { Tx } from "../src/db.ts";
import { api, befriend, cookieHeaderFrom, mailLink, signIn, signUp, TERMS, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { holdLocks, waitersBehind } from "./helpers/locks.ts";

/**
 * Changing the sign-in e-mail (src/auth/email-change-routes.ts), and changing it back with the link mailed to the address that was left
 * (src/auth/email-change.ts, `POST /reset-password` in src/auth/auth.ts); docs/design/2027-01-02-email-change-and-signed-in-devices.md.
 */
const MAIL = { MAIL_MODE: "resend", RESEND_API_KEY: "re_test_key_that_must_never_be_printed", MAIL_FROM: "Haiyo <no-reply@mail.example>" };
const { app, db } = useApp({ env: MAIL, agentWorker: false });

const NEW_PASSWORD = "an entirely new password";
const WRONG = { status: 400, json: { error: "wrong_code" } };

const ask = (who: Actor, email: string, password = who.password) => api(app, who, "POST", "/api/me/email", { email, password });
const confirm = (who: { cookie: string }, code: string) => api(app, who, "POST", "/api/me/email/confirm", { code });
const reset = (token: string, newPassword = NEW_PASSWORD) => api(app, null, "POST", "/api/auth/reset-password", { newPassword, token });
const forgot = (email: string) => api(app, null, "POST", "/api/auth/request-password-reset", { email });

const mails = async (email: string, kind: string) =>
  (await db.query<{ subject: string; body: string }>("select subject, body from mail_outbox where recipient = $1 and kind = $2 order by id", [email, kind])).rows;
/** The code in the newest mail to `email`. */
async function codeTo(email: string): Promise<string> {
  const body = (await mails(email, "email_code")).at(-1)?.body;
  if (body === undefined) throw new Error("no code was mailed");
  return /^\d{6}$/m.exec(body)![0];
}
/** A code that is not `code`. */
const not = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
async function tokenTo(email: string, kind: "email_changed" | "reset_password"): Promise<string> {
  return new URLSearchParams((await mailLink(app, email, kind)).split("?")[1]).get("token")!;
}
/** Asked for and confirmed. */
async function change(who: Actor, email: string) {
  expect(await ask(who, email)).toEqual({ status: 200, json: { ok: true } });
  return confirm(who, await codeTo(email));
}
const emailOf = async (who: { id: string }) =>
  (await db.query<{ email: string; emailVerified: boolean }>(`select u.email, u."emailVerified" from "user" u join principals p on p.auth_user_id = u.id where p.id = $1`, [who.id])).rows[0];
const waiting = async (who: Actor) =>
  (await db.query<{ new_email: string; tries: number }>("select new_email, tries from email_changes where principal_id = $1 and changed_at is null", [who.id])).rows;
const resetLinks = async () => (await db.query<{ identifier: string }>(`select identifier from verification where ${RESET_LINKS}`)).rows.map((r) => r.identifier);
const signsIn = async (email: string, password: string) => (await signIn(app, email, password)).statusCode;
/** Somebody registered at `email` whose e-mail was never verified. */
async function registered(email: string, handle: string) {
  const { code } = await makeInvite(db, { ttlHours: 1 });
  const res = await api<{ id: string }>(app, null, "POST", "/api/register", { inviteCode: code, email, password: "the password of another", displayName: handle, handle, ...TERMS });
  expect(res.status).toBe(201);
}
const accountsAt = async (email: string) => (await db.query(`select 1 from "user" where email = $1`, [email])).rowCount;

/** What `work` comes to when it runs into what `hold` has locked: it has waited there (`n` of it have) before it may go on. */
async function behind<T>(hold: (t: Tx) => Promise<unknown>, work: () => Promise<T>, n = 1): Promise<T> {
  const holder = holdLocks(db, hold);
  const pid = await holder.pid;
  const going = work();
  const waited = await waitersBehind(db, pid, n);
  holder.release();
  await holder.done;
  const result = await going;
  expect(waited).toBe(true);
  return result;
}

describe("changing the sign-in e-mail", () => {
  it("the code mailed to the new address makes it the sign-in e-mail; the old one is told, every session stays", async () => {
    const a = await signUp(app, "mover");
    const other = cookieHeaderFrom((await signIn(app, a.email, a.password)).headers["set-cookie"]);
    expect((await api(app, a, "GET", "/api/me")).json.emailChangeable).toBe(true);

    expect(await ask(a, "New.Home@Example.test")).toEqual({ status: 200, json: { ok: true } });
    expect(await emailOf(a)).toEqual({ email: a.email, emailVerified: true });
    const code = await codeTo("new.home@example.test");
    expect(await confirm(a, code)).toEqual({ status: 200, json: { email: "new.home@example.test" } });

    expect(await emailOf(a)).toEqual({ email: "new.home@example.test", emailVerified: true });
    for (const cookie of [a.cookie, other]) expect((await api(app, { cookie }, "GET", "/api/me")).json.email).toBe("new.home@example.test");
    expect(await signsIn("new.home@example.test", a.password)).toBe(200);
    expect(await signsIn(a.email, a.password)).toBe(401);
    // The mail to the old one names the new one in part only, and carries the link back.
    const [told] = await mails(a.email, "email_changed");
    expect(told!.body).toContain("n***@example.test");
    expect(told!.body).not.toContain("new.home");
    expect(told!.body).toMatch(/reset-password\?token=/);
    // A code is good once.
    expect(await confirm(a, code)).toEqual(WRONG);
  });

  it("neither the code nor the link is kept as it was mailed", async () => {
    const a = await signUp(app, "keeper");
    await ask(a, "kept@example.test");
    const code = await codeTo("kept@example.test");
    const row = async () => JSON.stringify((await db.query("select * from email_changes where principal_id = $1", [a.id])).rows);
    expect(await row()).not.toContain(code);
    await confirm(a, code);
    const token = await tokenTo(a.email, "email_changed");
    expect(await row()).not.toContain(token);
    expect(await resetLinks()).toEqual([keptResetLink(token)]);
  });

  it("asks for the password, and for an address that is another", async () => {
    const a = await signUp(app, "asker");
    expect(await ask(a, "next@example.test", "not the password")).toEqual({ status: 403, json: { error: "wrong_password" } });
    expect(await ask(a, a.email.toUpperCase())).toEqual({ status: 400, json: { error: "same_email" } });
    expect((await ask(a, "no address")).status).toBe(400);
    expect((await api(app, null, "POST", "/api/me/email", { email: "next@example.test", password: a.password })).status).toBe(401);
    expect(await waiting(a)).toEqual([]);
    expect((await db.query("select 1 from mail_outbox where kind like 'email_%'")).rowCount).toBe(0);
  });

  it("a wrong code is counted across requests, and the fifth ends the change", async () => {
    const a = await signUp(app, "guesser");
    await ask(a, "guess@example.test");
    const code = await codeTo("guess@example.test");
    for (let n = 1; n <= 4; n++) {
      expect(await confirm(a, not(code))).toEqual(WRONG);
      expect((await waiting(a))[0]!.tries).toBe(n);
    }
    // (The fourth has not ended it: the right one would still do. The fifth has.)
    expect(await confirm(a, not(code))).toEqual(WRONG);
    expect(await confirm(a, code)).toEqual(WRONG);
    expect((await emailOf(a))!.email).toBe(a.email);
    // A new code starts again.
    expect((await change(a, "guess@example.test")).status).toBe(200);
  });

  it("the right code after four wrong ones still works", async () => {
    const a = await signUp(app, "slow_typer");
    await ask(a, "typed@example.test");
    const code = await codeTo("typed@example.test");
    for (let n = 0; n < 4; n++) await confirm(a, not(code));
    expect((await confirm(a, code)).status).toBe(200);
  });

  it("a code is over after ten minutes, and belongs to whoever asked for it", async () => {
    const [a, b] = [await signUp(app, "late"), await signUp(app, "not_late")];
    await ask(a, "late.new@example.test");
    const code = await codeTo("late.new@example.test");
    expect(await confirm(b, code)).toEqual(WRONG);
    const left = (await db.query<{ s: number }>("select extract(epoch from code_until - now())::float8 as s from email_changes")).rows[0]!.s;
    expect(left).toBeGreaterThan(590);
    expect(left).toBeLessThanOrEqual(600);
    await db.query("update email_changes set code_until = now()");
    expect(await confirm(a, code)).toEqual(WRONG);
    expect((await emailOf(a))!.email).toBe(a.email);
  });

  it("asking again takes the place of the one before: its code is void, its tries are forgotten", async () => {
    const a = await signUp(app, "again");
    await ask(a, "first@example.test");
    const first = await codeTo("first@example.test");
    await confirm(a, not(first));
    await ask(a, "second@example.test");
    expect(await waiting(a)).toEqual([{ new_email: "second@example.test", tries: 0 }]);
    const second = await codeTo("second@example.test");
    if (first !== second) expect(await confirm(a, first)).toEqual(WRONG);
    expect(await confirm(a, second)).toEqual({ status: 200, json: { email: "second@example.test" } });
  });

  it("an address with an account is answered like any other, and its codes are never right: its owner hears of it, once an hour", async () => {
    const [a, b] = [await signUp(app, "prober"), await signUp(app, "holder")];
    const free = await ask(a, "nobody@example.test");
    const taken = await ask(a, b.email);
    expect(taken).toEqual(free);
    expect(await waiting(a)).toEqual([{ new_email: b.email, tries: 0 }]);
    expect(await mails(b.email, "email_code")).toEqual([]);
    expect(await mails(b.email, "registration_attempt")).toHaveLength(1);
    expect(await confirm(a, "123456")).toEqual(WRONG);
    expect((await waiting(a))[0]!.tries).toBe(1);
    await ask(a, b.email);
    expect(await mails(b.email, "registration_attempt")).toHaveLength(1);
    expect([(await emailOf(a))!.email, (await emailOf(b))!.email]).toEqual([a.email, b.email]);
  });

  it("an address somebody verified while its code was on the way is refused as a wrong code", async () => {
    const [a, b] = [await signUp(app, "was_first"), await signUp(app, "was_quicker")];
    await ask(a, "wanted@example.test");
    const code = await codeTo("wanted@example.test");
    await db.query(`update "user" set email = 'wanted@example.test' where email = $1`, [b.email]);
    expect(await confirm(a, code)).toEqual(WRONG);
    expect((await waiting(a))[0]!.tries).toBe(1);
    expect((await emailOf(a))!.email).toBe(a.email);
  });

  it("a registration at the new address whose e-mail was never verified makes room", async () => {
    const a = await signUp(app, "rightful");
    await registered("squatted@example.test", "squatter");
    expect((await change(a, "squatted@example.test")).status).toBe(200);
    expect(await accountsAt("squatted@example.test")).toBe(1);
    expect(await signsIn("squatted@example.test", a.password)).toBe(200);
  });

  it("whoever had asked the removed registration to be friends is told of it", async () => {
    const [a, b] = [await signUp(app, "room_maker"), await signUp(app, "hopeful")];
    await registered("leaving@example.test", "leaving");
    const gone = (await db.query<{ id: string }>("select id from principals where handle = 'leaving'")).rows[0]!.id;
    await db.query("insert into friend_requests (from_id, to_id, expires_at) values ($1, $2, now() + interval '1 day')", [b.id, gone]);
    const told = vi.spyOn(app.deps.social, "emit");
    expect((await change(a, "leaving@example.test")).status).toBe(200);
    expect(told.mock.calls.map(([ids]) => ids)).toEqual([[b.id]]);
    told.mockRestore();
  });

  it("a session ended before the code was typed changes nothing", async () => {
    const a = await signUp(app, "ended");
    await ask(a, "thief@example.test");
    const code = await codeTo("thief@example.test");
    // The owner sets a new password: that ends every session, here while the confirm waits for the account.
    const confirming = await behind(async (t) => {
      await t.query(`select 1 from "user" where email = $1 for update`, [a.email]);
      await t.query(`delete from "session" where "userId" = (select id from "user" where email = $1)`, [a.email]);
    }, () => confirm(a, code));
    expect(confirming).toEqual({ status: 401, json: { error: "unauthenticated" } });
    expect((await emailOf(a))!.email).toBe(a.email);
  });

  it("without the mail that takes it back there is no change, and the same code works later", async () => {
    const a = await signUp(app, "no_mail");
    await ask(a, "silent@example.test");
    const code = await codeTo("silent@example.test");
    await db.query("insert into mail_outbox (recipient, kind, subject, body, deliver) select $1, 'email_changed', 's', 'b', false from generate_series(1, 5)", [a.email]);
    expect(await confirm(a, code)).toEqual({ status: 503, json: { error: "busy" } });
    expect((await emailOf(a))!.email).toBe(a.email);
    expect(await waiting(a)).toEqual([{ new_email: "silent@example.test", tries: 0 }]);
    expect(await resetLinks()).toEqual([]);
    await db.query("delete from mail_outbox where kind = 'email_changed'");
    expect((await confirm(a, code)).status).toBe(200);
  });

  it("an address over its cap of mails: the last code sent there stays good, one sent elsewhere does not", async () => {
    const a = await signUp(app, "capped");
    await ask(a, "full@example.test");
    const code = await codeTo("full@example.test");
    await db.query("insert into mail_outbox (recipient, kind, subject, body, deliver) select e, 'email_code', 's', 'b', false from unnest(array['full@example.test', 'fuller@example.test']) e, generate_series(1, 5)");
    expect(await ask(a, "full@example.test")).toEqual({ status: 200, json: { ok: true } });
    expect(await waiting(a)).toEqual([{ new_email: "full@example.test", tries: 0 }]);
    expect((await confirm(a, code)).status).toBe(200);

    const b = await signUp(app, "capped_too");
    await ask(b, "roomy@example.test");
    const other = await codeTo("roomy@example.test");
    expect(await ask(b, "fuller@example.test")).toEqual({ status: 200, json: { ok: true } });
    expect(await confirm(b, other)).toEqual(WRONG);
    expect((await emailOf(b))!.email).toBe(b.email);
  });

  it("an unused reset link of the old address is void once the e-mail has changed", async () => {
    const a = await signUp(app, "old_link");
    await forgot(a.email);
    const token = await tokenTo(a.email, "reset_password");
    await change(a, "link.new@example.test");
    expect(await reset(token)).toEqual({ status: 400, json: { error: "invalid_token" } });
    expect(await signsIn("link.new@example.test", a.password)).toBe(200);
  });

  it("App Review's account keeps its e-mail", async () => {
    const a = await signUp(app, "reviewed");
    await db.query("insert into demo_principals (role, principal_id) values ('reviewer', $1)", [a.id]);
    expect((await api(app, a, "GET", "/api/me")).json.emailChangeable).toBe(false);
    expect(await ask(a, "mine.now@example.test")).toEqual({ status: 403, json: { error: "forbidden" } });
    expect(await waiting(a)).toEqual([]);
  });

  it("of two confirms at once one makes the change and the other finds no code", async () => {
    const a = await signUp(app, "twice");
    await ask(a, "twice.new@example.test");
    const code = await codeTo("twice.new@example.test");
    const both = await behind((t) => lockAccountEmail(t, "twice.new@example.test"), () => Promise.all([confirm(a, code), confirm(a, code)]), 2);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await mails(a.email, "email_changed")).toHaveLength(1);
  });

  it("of two people who confirm the same address at once one has it", async () => {
    const [a, b] = [await signUp(app, "racer_a"), await signUp(app, "racer_b")];
    await ask(a, "prize@example.test");
    const codeA = await codeTo("prize@example.test");
    await ask(b, "prize@example.test");
    const codeB = await codeTo("prize@example.test");
    const both = await behind((t) => lockAccountEmail(t, "prize@example.test"), () => Promise.all([confirm(a, codeA), confirm(b, codeB)]), 2);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await accountsAt("prize@example.test")).toBe(1);
  });

  it("two people who take each other's address at once do not wait for each other for good: both are refused", async () => {
    const [a, b] = [await signUp(app, "swap_a"), await signUp(app, "swap_b")];
    // (Each asked while the other's address was free; the addresses are theirs by now.)
    await ask(a, "swap.b@example.test");
    const codeA = await codeTo("swap.b@example.test");
    await ask(b, "swap.a@example.test");
    const codeB = await codeTo("swap.a@example.test");
    await db.query(`update "user" set email = 'swap.a@example.test' where email = $1`, [a.email]);
    await db.query(`update "user" set email = 'swap.b@example.test' where email = $1`, [b.email]);
    const both = await behind((t) => t.query(`select 1 from "user" where email like 'swap.%' for update`), () => Promise.all([confirm(a, codeA), confirm(b, codeB)]), 2);
    expect(both).toEqual([WRONG, WRONG]);
  });

  it("a registration and a confirm of the same address at once leave one account there", async () => {
    const a = await signUp(app, "against_reg");
    await ask(a, "contested@example.test");
    const code = await codeTo("contested@example.test");
    const both = await behind((t) => lockAccountEmail(t, "contested@example.test"), () => Promise.all([confirm(a, code), registered("contested@example.test", "contender")]), 2);
    expect(both[0].status).toBe(200);
    expect((await emailOf(a))!.email).toBe("contested@example.test");
    expect(await accountsAt("contested@example.test")).toBe(1);
  });
});

describe("the link to the address that was left", () => {
  it("changes the e-mail back with a new password: every session ends, the address that was left is told, the page learns which it is now", async () => {
    const a = await signUp(app, "owner_of");
    await change(a, "intruder@example.test");
    const token = await tokenTo(a.email, "email_changed");
    expect(await reset(token)).toEqual({ status: 200, json: { status: true, email: a.email } });
    expect(await emailOf(a)).toEqual({ email: a.email, emailVerified: true });
    expect((await api(app, a, "GET", "/api/me")).status).toBe(401);
    expect(await signsIn(a.email, NEW_PASSWORD)).toBe(200);
    expect(await signsIn("intruder@example.test", NEW_PASSWORD)).toBe(401);
    const [notice] = await mails("intruder@example.test", "email_changed");
    expect(notice!.body).toContain("o***@example.test");
    expect(notice!.body).not.toMatch(/https?:/);
    // Once.
    expect(await reset(token)).toEqual({ status: 400, json: { error: "invalid_token" } });
    expect(await resetLinks()).toEqual([]);
  });

  it("ends what was connected to the account, as any reset does", async () => {
    const a = await signUp(app, "connected");
    await change(a, "connects@example.test");
    await db.query("insert into external_connections (owner_id, kind, machine, public_key, product) values ($1, 'connector', 'a laptop', 'a key', 'deepseek_harness')", [a.id]);
    expect((await reset(await tokenTo(a.email, "email_changed"))).json).toEqual({ status: true, disconnected: true, email: a.email });
    expect((await db.query("select 1 from external_connections where revoked_at is null")).rowCount).toBe(0);
  });

  it("works for seven days, and outlives an ordinary reset made from the new address", async () => {
    const a = await signUp(app, "survivor");
    await change(a, "taken.over@example.test");
    const token = await tokenTo(a.email, "email_changed");
    const left = (await db.query<{ d: number }>(`select extract(epoch from "expiresAt" - now())::float8 / 86400 as d from verification where ${RESET_LINKS}`)).rows[0]!.d;
    expect(left).toBeGreaterThan(6.99);
    expect(left).toBeLessThanOrEqual(7);

    await forgot("taken.over@example.test");
    expect(await reset(await tokenTo("taken.over@example.test", "reset_password"), "the password of an intruder")).toEqual({ status: 200, json: { status: true } });
    expect((await emailOf(a))!.email).toBe("taken.over@example.test");
    expect((await reset(token)).json).toEqual({ status: true, email: a.email });
    expect(await signsIn(a.email, NEW_PASSWORD)).toBe(200);
  });

  it("one that has run out is refused and changes nothing", async () => {
    const a = await signUp(app, "too_late");
    await change(a, "kept.new@example.test");
    await db.query(`update verification set "expiresAt" = now() - interval '1 second' where ${RESET_LINKS}`);
    expect(await reset(await tokenTo(a.email, "email_changed"))).toEqual({ status: 400, json: { error: "invalid_token" } });
    expect((await emailOf(a))!.email).toBe("kept.new@example.test");
  });

  it("a password it refuses leaves everything as it was, and the link unspent", async () => {
    const a = await signUp(app, "too_short");
    await change(a, "short.new@example.test");
    const token = await tokenTo(a.email, "email_changed");
    expect((await reset(token, "short")).status).toBe(400);
    expect((await emailOf(a))!.email).toBe("short.new@example.test");
    expect((await api(app, a, "GET", "/api/me")).status).toBe(200);
    expect((await reset(token)).status).toBe(200);
  });

  it("A, B, C: the mail to B leads back to B, and after it the mail to A still leads back to A", async () => {
    const a = await signUp(app, "chain");
    await change(a, "b@example.test");
    await change(a, "c@example.test");
    const toB = await tokenTo("b@example.test", "email_changed");
    const toA = await tokenTo(a.email, "email_changed");
    expect((await reset(toB)).json).toEqual({ status: true, email: "b@example.test" });
    expect((await emailOf(a))!.email).toBe("b@example.test");
    expect((await reset(toA, "yet another password")).json).toEqual({ status: true, email: a.email });
    expect((await emailOf(a))!.email).toBe(a.email);
  });

  it("A, B, C: straight back to A ends the link to B, which came later", async () => {
    const a = await signUp(app, "leap");
    await change(a, "b@example.test");
    await change(a, "c@example.test");
    const toB = await tokenTo("b@example.test", "email_changed");
    expect((await reset(await tokenTo(a.email, "email_changed"))).json).toEqual({ status: true, email: a.email });
    expect(await reset(toB)).toEqual({ status: 400, json: { error: "invalid_token" } });
    expect((await emailOf(a))!.email).toBe(a.email);
  });

  it("changing back in the app ends the link, and the address left then gets a notice without one", async () => {
    const a = await signUp(app, "returner");
    await change(a, "away@example.test");
    const token = await tokenTo(a.email, "email_changed");
    expect(await change(a, a.email)).toEqual({ status: 200, json: { email: a.email } });
    const [notice, ...more] = await mails("away@example.test", "email_changed");
    expect(more).toEqual([]);
    expect(notice!.body).not.toMatch(/https?:/);
    expect(await reset(token)).toEqual({ status: 400, json: { error: "invalid_token" } });
    expect(await resetLinks()).toEqual([]);
  });

  it("A, B, C and back to A in the app: the link to B is void as well", async () => {
    const a = await signUp(app, "round_trip");
    await change(a, "b@example.test");
    await change(a, "c@example.test");
    const toB = await tokenTo("b@example.test", "email_changed");
    expect((await change(a, a.email)).json).toEqual({ email: a.email });
    expect(await reset(toB)).toEqual({ status: 400, json: { error: "invalid_token" } });
    expect(await resetLinks()).toEqual([]);
  });

  it("whose address is somebody else's by now says so, changes nothing, and works once they have left it", async () => {
    const [a, b] = [await signUp(app, "first_owner"), await signUp(app, "next_owner")];
    await change(a, "gone.on@example.test");
    const token = await tokenTo(a.email, "email_changed");
    await change(b, a.email);
    expect(await reset(token)).toEqual({ status: 400, json: { error: "email_taken" } });
    expect([(await emailOf(a))!.email, (await emailOf(b))!.email]).toEqual(["gone.on@example.test", a.email]);
    expect((await api(app, a, "GET", "/api/me")).status).toBe(200);
    expect(await signsIn("gone.on@example.test", a.password)).toBe(200);
    await change(b, "elsewhere@example.test");
    expect((await reset(token)).json).toEqual({ status: true, email: a.email });
  });

  it("an unverified registration at the old address makes room", async () => {
    const a = await signUp(app, "long_standing");
    await change(a, "moved@example.test");
    await registered(a.email, "newcomer");
    expect((await reset(await tokenTo(a.email, "email_changed"))).json).toEqual({ status: true, email: a.email });
    expect(await accountsAt(a.email)).toBe(1);
    expect(await signsIn(a.email, NEW_PASSWORD)).toBe(200);
  });

  it("brings back an account that was asked to be deleted from the new address", async () => {
    // (The worst that somebody with the password can do: the account's e-mail changed, and then the account given up.)
    const a = await signUp(app, "given_up");
    await change(a, "taken@example.test");
    expect((await api(app, a, "POST", "/api/me/delete", { password: a.password })).status).toBe(200);
    expect((await reset(await tokenTo(a.email, "email_changed"))).status).toBe(200);
    const back = await signIn(app, a.email, NEW_PASSWORD);
    expect(back.statusCode).toBe(200);
    expect((await api(app, { cookie: cookieHeaderFrom(back.headers["set-cookie"]) }, "GET", "/api/me")).json.email).toBe(a.email);
    expect((await db.query("select 1 from principals where id = $1 and deletion_requested_at is null", [a.id])).rowCount).toBe(1);
  });

  it("ends a change that still waited for its code", async () => {
    const a = await signUp(app, "pending_too");
    await change(a, "now@example.test");
    await ask(a, "after@example.test");
    await reset(await tokenTo(a.email, "email_changed"));
    expect(await waiting(a)).toEqual([]);
  });


  it("a further change made meanwhile does not stop it: the e-mail goes back", async () => {
    const a = await signUp(app, "meanwhile");
    await change(a, "one@example.test");
    const token = await tokenTo(a.email, "email_changed");
    await ask(a, "two@example.test");
    const code = await codeTo("two@example.test");
    const both = await behind((t) => t.query(`select 1 from "user" where email = 'one@example.test' for update`), () => Promise.all([confirm(a, code), reset(token)]), 2);
    const [confirmed, back] = both;
    expect([200, 401]).toContain(confirmed.status);
    expect(back.json).toEqual({ status: true, email: a.email });
    expect((await emailOf(a))!.email).toBe(a.email);
    expect(await waiting(a)).toEqual([]);
  });

  it("voided while it waited, it is refused: never an ordinary reset of the account at its e-mail of now", async () => {
    const a = await signUp(app, "voided");
    await change(a, "stays@example.test");
    const token = await tokenTo(a.email, "email_changed");
    const late = await behind(async (t) => {
      await t.query(`select 1 from "user" where email = 'stays@example.test' for update`);
      await t.query(`update email_changes set undo_link = null where principal_id = $1`, [a.id]);
    }, () => reset(token));
    expect(late).toEqual({ status: 400, json: { error: "invalid_token" } });
    expect(await signsIn("stays@example.test", a.password)).toBe(200);
  });
});

describe("a forgotten password while the e-mail changes", () => {
  it("an e-mail that changed between the asking and the mail: nothing is mailed to the old address, and no link is left", async () => {
    const a = await signUp(app, "crossing");
    const asking = await behind((t) => t.query(`update "user" set email = 'crossed@example.test' where email = $1`, [a.email]), () => forgot(a.email));
    expect(asking.status).toBe(200);
    await vi.waitFor(async () => expect(await resetLinks()).toEqual([]));
    expect(await mails(a.email, "reset_password")).toEqual([]);
    expect(await mails("crossed@example.test", "reset_password")).toEqual([]);
  });
});

describe("what is kept of a change", () => {
  it("goes when its code has run out, and a made one seven days after", async () => {
    const [a, b] = [await signUp(app, "swept"), await signUp(app, "swept_too")];
    await ask(a, "unfinished@example.test");
    await change(b, "finished@example.test");
    const left = async () => (await db.query<{ new_email: string }>("select new_email from email_changes order by id")).rows.map((r) => r.new_email);
    const at = (ms: number) => sweepMail(db, new Date(Date.now() + ms));
    await at(9 * 60_000);
    expect(await left()).toEqual(["unfinished@example.test", "finished@example.test"]);
    await at(11 * 60_000);
    expect(await left()).toEqual(["finished@example.test"]);
    await at(7 * 86_400_000 - 60_000);
    expect(await left()).toEqual(["finished@example.test"]);
    await at(7 * 86_400_000 + 60_000);
    expect(await left()).toEqual([]);
  });
});

describe("limits", () => {
  const limited = useApp({ env: { ...MAIL, RATE_LIMIT_SCALE: "1", MAIL_PER_ADDRESS_HOUR: "100" }, config: { clientIpHeader: "x-real-ip" }, agentWorker: false });
  const on = (who: Actor, email: string, password = who.password) => api(limited.app, who, "POST", "/api/me/email", { email, password });

  it("five passwords a minute, right or wrong", async () => {
    const a = await signUp(limited.app, "hasty");
    for (let n = 0; n < 5; n++) expect((await on(a, "x@example.test", "not the password")).status).toBe(403);
    expect((await on(a, "x@example.test")).status).toBe(429);
  });

  it("five changes an hour: a wrong password and one's own address are none", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const a = await signUp(limited.app, "restless");
      const minute = () => vi.setSystemTime(Date.now() + 61_000);
      for (let n = 0; n < 2; n++) expect((await on(a, "x@example.test", "not the password")).status).toBe(403);
      for (let n = 0; n < 2; n++) expect((await on(a, a.email)).status).toBe(400);
      for (let n = 0; n < 5; n++) {
        minute();
        expect((await on(a, `x${n}@example.test`)).status).toBe(200);
      }
      minute();
      expect((await on(a, "x6@example.test")).status).toBe(429);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the failed sign-ins of an address are forgotten when the link changes the e-mail back to it, as after any reset", async () => {
    const a = await signUp(limited.app, "locked_out");
    await on(a, "other.end@example.test");
    expect((await api(limited.app, a, "POST", "/api/me/email/confirm", { code: await codeTo("other.end@example.test") })).status).toBe(200);
    let from = 0;
    const attempt = async (password: string) =>
      (await limited.app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers: { "x-real-ip": `198.51.100.${++from}` }, payload: { email: a.email, password } })).statusCode;
    for (let n = 0; n < 10; n++) expect(await attempt("a guess at the password")).toBe(401);
    expect(await attempt(NEW_PASSWORD)).toBe(429);
    const token = await tokenTo(a.email, "email_changed");
    expect((await api(limited.app, null, "POST", "/api/auth/reset-password", { newPassword: NEW_PASSWORD, token })).status).toBe(200);
    expect(await attempt(NEW_PASSWORD)).toBe(200);
  });
});

describe("how long the answer takes", () => {
  const FLOOR = 400;
  const held = useApp({ env: MAIL, answerFloor: { ms: FLOOR, jitterMs: 0 }, agentWorker: false });
  it("is the same for a free address and for one with an account: both wait out the floor", async () => {
    const [a, b] = [await signUp(held.app, "timed"), await signUp(held.app, "timed_other")];
    for (const email of ["timed.new@example.test", b.email]) {
      const started = performance.now();
      expect((await api(held.app, a, "POST", "/api/me/email", { email, password: a.password })).status).toBe(200);
      // (Timers fire on whole milliseconds.)
      expect(performance.now() - started).toBeGreaterThanOrEqual(FLOOR - 2);
    }
  });
});

describe("a site that sends no mail", () => {
  const quiet = useApp({ env: { MAIL_MODE: "outbox" }, agentWorker: false });
  it("offers no change", async () => {
    const a = await signUp(quiet.app, "no_post");
    expect((await api(quiet.app, a, "GET", "/api/me")).json.emailChangeable).toBe(false);
    expect(await api(quiet.app, a, "POST", "/api/me/email", { email: "x@example.test", password: a.password })).toEqual({ status: 403, json: { error: "forbidden" } });
  });
});

describe("a friend", () => {
  it("sees nothing of it", async () => {
    const [a, b] = [await signUp(app, "changes"), await signUp(app, "watches")];
    await befriend(app, a, b);
    await change(a, "unseen@example.test");
    expect(JSON.stringify((await api(app, b, "GET", "/api/social")).json)).not.toContain("unseen@example.test");
  });
});
