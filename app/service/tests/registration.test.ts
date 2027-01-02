import { describe, expect, test } from "vitest";
import { signJWT } from "better-auth/crypto";
import { lockAccountEmail } from "../src/auth/accounts.ts";
import { makeInvite, hashInviteCode } from "../src/auth/invites.ts";
import { api, cookieHeaderFrom, mailLink, signIn, signUp, TERMS } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

const PASSWORD = "correct horse battery";
const CREATED = { status: 201, json: { ok: true } };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the verification mail's link in the browser that registered", () => {
  const { app, db } = useApp();
  let made = 0;
  /** Registers as a browser does; its answer's `set-cookie`, as the browser would hold it and as it was sent. */
  async function register(body: Record<string, unknown> = {}) {
    const handle = `first_${++made}`;
    const email = `${handle}@example.test`;
    const inviteCode = (await makeInvite(db, { ttlHours: 1 })).code;
    const res = await app.inject({ method: "POST", url: "/api/register", payload: { inviteCode, email, handle, password: PASSWORD, displayName: "First", ...TERMS, ...body } });
    expect(res.statusCode).toBe(201);
    return { handle, email, inviteCode, cookie: cookieHeaderFrom(res.headers["set-cookie"]), sent: String(res.headers["set-cookie"]) };
  }
  const open = async (email: string, cookie?: string) => app.inject({ method: "GET", url: await mailLink(app, email, "verify_email"), ...(cookie ? { headers: { cookie } } : {}) });
  const origin = () => app.deps.config.appOrigin;
  /** Who the answer's cookies are signed in as, or null. */
  const whoIsIn = async (res: { headers: Record<string, unknown> }) => {
    if (!res.headers["set-cookie"]) return null;
    const me = await api<{ handle: string }>(app, { cookie: cookieHeaderFrom(res.headers["set-cookie"] as string[]) }, "GET", "/api/me");
    return me.status === 200 ? me.json.handle : null;
  };

  test("signs them in at once: no password asked; the secret counts once and is stored as a hash", async () => {
    const p = await register();
    const secret = p.cookie.split("=")[1]!;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const notes = await db.query<{ row: string }>("select v::text as row from verification v");
    expect(notes.rows.length).toBeGreaterThan(0);
    for (const { row } of notes.rows) expect(row).not.toContain(secret);

    const res = await open(p.email, p.cookie);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${origin()}/verify?verified=1`);
    expect(await whoIsIn(res)).toBe(p.handle);
    // An ordinary session, as a sign-in makes one: ninety days, not a browser session.
    expect(String(res.headers["set-cookie"])).toMatch(/Max-Age=7776000/);

    // The link again, the secret again: verified already, nobody signed in by it.
    const again = await open(p.email, p.cookie);
    expect([again.statusCode, await whoIsIn(again)]).toEqual([302, null]);
  });

  test("any other browser only verifies, and is sent to the sign-in with the address after the #", async () => {
    const p = await register();
    const res = await open(p.email);
    expect(res.statusCode).toBe(302);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers.location).toBe(`${origin()}/verify?verified=1#${encodeURIComponent(p.email)}`);
    expect((await signIn(app, p.email, PASSWORD)).statusCode).toBe(200);
  });

  test("used, the secret leaves the browser as its record leaves the site; a link that does not use it leaves both", async () => {
    const taken = (res: { headers: Record<string, unknown> }) => [res.headers["set-cookie"] ?? []].flat().map(String).filter((c) => c.startsWith("signup_browser="));
    const p = await register();
    const theirs = await register();
    expect(taken(await open(p.email))).toEqual([]);
    expect(taken(await open(theirs.email, p.cookie))).toEqual([]);
    const res = await open(p.email, p.cookie);
    expect(taken(res)).toEqual(["signup_browser=; Path=/api; Max-Age=0; HttpOnly; SameSite=Lax"]);
    expect([res.headers.location, await whoIsIn(res)]).toEqual([`${origin()}/verify?verified=1`, p.handle]);
    // Also where the link fails for its invitation: the account is gone, and its record with it.
    const late = await register();
    await db.query("update invites set revoked_at = now() where code_hash = $1", [hashInviteCode(late.inviteCode)]);
    const refused = await open(late.email, late.cookie);
    expect([refused.headers.location, taken(refused).length]).toEqual([`${origin()}/verify?error=INVITE_USED_UP`, 1]);
  });

  test("somebody else's registration of an address never opens a session for whoever owns the mailbox, nor for them without the link", async () => {
    const theirs = await register();
    const mine = await register();
    // My browser holds the secret of my own sign-up, and opens the link of the account they made with my other address.
    const res = await open(theirs.email, mine.cookie);
    expect([res.statusCode, await whoIsIn(res)]).toEqual([302, null]);
    // My own secret is not used up by it.
    expect(await whoIsIn(await open(mine.email, mine.cookie))).toBe(mine.handle);
  });

  test("a mail scanner that opened the link first takes nothing from the browser that registered", async () => {
    const p = await register();
    expect(await whoIsIn(await open(p.email))).toBeNull();
    expect(await whoIsIn(await open(p.email, p.cookie))).toBe(p.handle);
  });

  test("a link that fails opens no session: the invitation used up meanwhile; the note of a removed sign-up is gone with it", async () => {
    const p = await register();
    await db.query("update invites set revoked_at = now() where code_hash = $1", [hashInviteCode(p.inviteCode)]);
    const res = await open(p.email, p.cookie);
    expect(res.headers.location).toBe(`${origin()}/verify?error=INVITE_USED_UP`);
    expect(await whoIsIn(res)).toBeNull();
    expect((await db.query("select 1 from session s join \"user\" u on u.id = s.\"userId\" where u.email = $1", [p.email])).rowCount).toBe(0);
    expect((await db.query("select 1 from verification v where v.identifier like 'signup-browser:%' and not exists (select 1 from \"user\" u where u.id = v.value)")).rowCount).toBe(0);
  });

  test("a day later the secret is worth nothing", async () => {
    const p = await register();
    await db.query(`update verification set "expiresAt" = now() - interval '1 second' where identifier like 'signup-browser:%'`);
    const res = await open(p.email, p.cookie);
    expect([res.statusCode, await whoIsIn(res)]).toEqual([302, null]);
  });

  test("the cookie is the same for every address, for no script, and lives as long as the link", async () => {
    const owner = await signUp(app, "cookie_owner");
    const fresh = await register();
    const taken = await register({ email: owner.email });
    const shape = (sent: string) => sent.replace(/=[A-Za-z0-9_-]{43};/, "=…;");
    expect(shape(fresh.sent)).toBe("signup_browser=…; Path=/api; Max-Age=86400; HttpOnly; SameSite=Lax");
    expect(shape(taken.sent)).toBe(shape(fresh.sent));
  });
});

describe("registering an e-mail that already has an account", () => {
  const { app, db } = useApp();

  const invite = async () => (await makeInvite(db, { ttlHours: 1 })).code;
  const register = (body: Record<string, unknown>) =>
    api(app, null, "POST", "/api/register", { password: PASSWORD, displayName: "Probe", ...TERMS, ...body });
  const count = async (sql: string, params: unknown[] = []) => Number((await db.query<{ n: string }>(sql, params)).rows[0]!.n);
  /** `used`: consumed; `usedBy`: the principal it made, if one exists. */
  const inviteState = async (code: string) =>
    (
      await db.query<{ usedBy: string | null; used: boolean }>(
        `select used_by as "usedBy", used_at is not null as used from invites where code_hash = $1`,
        [hashInviteCode(code)],
      )
    ).rows[0];
  /** The account of an e-mail: its auth user and principal. */
  const accountOf = async (email: string) =>
    (
      await db.query<{ userId: string; verified: boolean; principalId: string; handle: string; displayName: string }>(
        `select u.id as "userId", u."emailVerified" as verified, p.id as "principalId", p.handle::text as handle, p.display_name as "displayName"
           from "user" u join principals p on p.auth_user_id = u.id where u.email = $1`,
        [email.toLowerCase()],
      )
    ).rows;
  /** Registers `email` without following the verification link: an unverified account. */
  async function pending(email: string, handle: string, extra: Record<string, unknown> = {}) {
    expect(await register({ inviteCode: await invite(), email, handle, ...extra })).toEqual(CREATED);
    return (await accountOf(email))[0]!;
  }
  const notices = async (email: string) =>
    (await db.query<{ subject: string; body: string; html: string | null }>("select subject, body, html from mail_outbox where kind = 'registration_attempt' and recipient = $1", [email])).rows;

  test("an invite holder learns nothing: whatever the e-mail, the invite is untouched and every answer is the same", async () => {
    const verified = await signUp(app, "has_account");
    await pending("pending@example.test", "pending_one");
    const seen = [];
    for (const [i, email] of [verified.email, "pending@example.test", "nobody@example.test"].entries()) {
      const code = await invite();
      const probe = await register({ inviteCode: code, email, handle: `probe_${i}` });
      // The adversarial review's check: the same invite again, with a taken handle. A sign-up takes no use, so it
      // is still usable whatever the first e-mail was: the answer says nothing about that e-mail.
      const check = await register({ inviteCode: code, email: `check${i}@example.test`, handle: verified.handle });
      seen.push({ probe, check, used: (await inviteState(code))!.used });
    }
    expect(seen[0]).toEqual({ probe: CREATED, check: { status: 409, json: { error: "handle_taken" } }, used: false });
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  });

  test("a verified account is left as it is; its owner gets at most one notice an hour; the invite is untouched", async () => {
    const owner = await signUp(app, "the_owner");
    const snapshot = () =>
      db.query(
        `select u.*, a.password, p.id as pid, p.handle::text, p.display_name
           from "user" u join account a on a."userId" = u.id join principals p on p.auth_user_id = u.id order by u.id`,
      );
    const before = (await snapshot()).rows;

    const code = await invite();
    expect(await register({ inviteCode: code, email: owner.email.toUpperCase(), handle: "squatter" })).toEqual(CREATED);
    expect((await snapshot()).rows).toEqual(before);
    expect(await count("select count(*) n from principals")).toBe(1);
    expect(await inviteState(code)).toEqual({ usedBy: null, used: false });
    const [notice, ...more] = await notices(owner.email);
    expect(more).toEqual([]);
    expect(notice!.subject).toBe("有人想把你的邮箱用在另一个 Haiyo 账号上");
    expect(notice!.html).toContain("有人想用你的邮箱");
    expect(notice!.body.split("\n")).toEqual(expect.arrayContaining(["http://localhost:5173/signin", "http://localhost:5173/forgot"]));
    // No verification mail: nothing was created.
    expect(await count("select count(*) n from mail_outbox where kind = 'verify_email' and recipient = $1", [owner.email])).toBe(1);

    // More attempts within the hour: still answered, and their invites still untouched, but no more mail.
    for (const handle of ["squatter_2", "squatter_3"]) {
      const next = await invite();
      expect(await register({ inviteCode: next, email: owner.email, handle })).toEqual(CREATED);
      expect((await inviteState(next))!.used).toBe(false);
    }
    expect(await notices(owner.email)).toHaveLength(1);
    // An hour after the last notice there may be another.
    await db.query("update mail_outbox set created_at = now() - interval '61 minutes' where kind = 'registration_attempt'");
    expect(await register({ inviteCode: await invite(), email: owner.email, handle: "squatter_4" })).toEqual(CREATED);
    expect(await notices(owner.email)).toHaveLength(2);

    expect((await snapshot()).rows).toEqual(before);
    expect((await signIn(app, owner.email, owner.password)).statusCode).toBe(200);
  });

  test("an unverified account is replaced: the new password, handle and name apply, the old handle is free, old links are dead", async () => {
    const firstCode = await invite();
    expect(
      await register({ inviteCode: firstCode, email: "claim@example.test", password: "the squatter's password", displayName: "Squatter", handle: "squat_handle" }),
    ).toEqual(CREATED);
    const old = (await accountOf("claim@example.test"))[0]!;
    const staleLink = await mailLink(app, "claim@example.test", "verify_email");
    expect((await api(app, null, "POST", "/api/auth/request-password-reset", { email: "claim@example.test" })).status).toBe(200);
    const staleReset = new URLSearchParams((await mailLink(app, "claim@example.test", "reset_password")).split("?")[1]).get("token")!;

    const code = await invite();
    expect(
      await register({ inviteCode: code, email: "Claim@Example.test", password: "the owner's own password", displayName: "Owner", handle: "real_owner" }),
    ).toEqual(CREATED);

    const [now, ...others] = await accountOf("claim@example.test");
    expect(others).toEqual([]);
    expect(now).toMatchObject({ verified: false, handle: "real_owner", displayName: "Owner" });
    expect(now!.userId).not.toBe(old.userId);
    expect(now!.principalId).not.toBe(old.principalId);
    expect(await count("select count(*) n from principals where id = $1", [old.principalId])).toBe(0);
    for (const table of [`"user" where id`, `"account" where "userId"`, `"session" where "userId"`, `"verification" where value`]) {
      expect([table, await count(`select count(*) n from ${table} = $1`, [old.userId])]).toEqual([table, 0]);
    }
    // Replacing costs the code nothing and leaves one note: the old account's note went with it.
    expect(await inviteState(firstCode)).toEqual({ usedBy: null, used: false });
    expect(await inviteState(code)).toEqual({ usedBy: null, used: false });
    expect(await count("select count(*) n from pending_invites where principal_id = $1", [now!.principalId])).toBe(1);
    expect(await count("select count(*) n from pending_invites where code_hash = $1", [hashInviteCode(firstCode)])).toBe(0);

    // The replaced account's verification and reset links do nothing.
    const stale = await app.inject({ method: "GET", url: staleLink });
    expect(stale.headers.location).toBe("http://localhost:5173/verify?error=INVALID_TOKEN");
    expect(await api(app, null, "POST", "/api/auth/reset-password", { newPassword: "a takeover password", token: staleReset })).toEqual({
      status: 400,
      json: { error: "invalid_token" },
    });
    expect((await accountOf("claim@example.test"))[0]!.verified).toBe(false);

    // The fresh mail's link verifies the new account, which signs in with the new password only.
    const freshLink = await mailLink(app, "claim@example.test", "verify_email");
    expect(freshLink).not.toBe(staleLink);
    expect((await app.inject({ method: "GET", url: freshLink })).headers.location).toBe("http://localhost:5173/verify?verified=1#claim%40example.test");
    expect((await signIn(app, "claim@example.test", "the squatter's password")).statusCode).toBe(401);
    expect((await signIn(app, "claim@example.test", "the owner's own password")).statusCode).toBe(200);

    // Nobody holds the old handle any more.
    expect(await register({ inviteCode: await invite(), email: "someone@example.test", handle: "squat_handle" })).toEqual(CREATED);
  });

  test("a replaced account's handle is not the new registration's to reuse: 409 handle_taken, as for any taken handle", async () => {
    await pending("again@example.test", "same_handle");
    const code = await invite();
    expect(await register({ inviteCode: code, email: "again@example.test", handle: "same_handle" })).toEqual({ status: 409, json: { error: "handle_taken" } });
    expect((await inviteState(code))!.used).toBe(false);
    expect(await accountOf("again@example.test")).toHaveLength(1);
  });

  test("a mistyped address does not cost the name: the same code for one account again, with the right address, takes the first try's place", async () => {
    const code = await invite();
    expect(await register({ inviteCode: code, email: "mistyped@example.test", handle: "own_name" })).toEqual(CREATED);
    const deadLink = await mailLink(app, "mistyped@example.test", "verify_email");
    expect(await register({ inviteCode: code, email: "right@example.test", handle: "own_name" })).toEqual(CREATED);
    expect(await accountOf("mistyped@example.test")).toEqual([]);
    expect(await accountOf("right@example.test")).toMatchObject([{ verified: false, handle: "own_name" }]);
    // Again with the same address (another password, say): the newest try is the one that counts.
    expect(await register({ inviteCode: code, email: "right@example.test", handle: "own_name", displayName: "Newest" })).toEqual(CREATED);
    expect(await accountOf("right@example.test")).toMatchObject([{ handle: "own_name", displayName: "Newest" }]);
    expect(await count("select count(*) n from pending_invites where code_hash = $1", [hashInviteCode(code)])).toBe(1);
    // Whoever reads the mail at the mistyped address gets nothing by it; the right one's link makes the account and takes the code's use.
    expect((await app.inject({ method: "GET", url: deadLink })).headers.location).toMatch(/\/verify\?error=/);
    expect((await app.inject({ method: "GET", url: await mailLink(app, "right@example.test", "verify_email") })).headers.location).toBe("http://localhost:5173/verify?verified=1#right%40example.test");
    expect((await inviteState(code))!.used).toBe(true);
    expect((await signIn(app, "right@example.test", PASSWORD)).statusCode).toBe(200);
  });

  describe("the address was wrong, says the page of the browser that registered (`replaces`)", () => {
    /** Registers in a browser that holds `cookie`; what it holds afterwards. */
    const registerIn = async (cookie: string, body: Record<string, unknown>) => {
      const res = await app.inject({ method: "POST", url: "/api/register", headers: { cookie }, payload: { password: PASSWORD, displayName: "Probe", ...TERMS, ...body } });
      return { answer: { status: res.statusCode, json: res.json() as unknown }, cookie: cookieHeaderFrom(res.headers["set-cookie"]) };
    };

    test.each([
      { what: "a code for several people, the same name", uses: 3, second: "way_back" },
      { what: "a code for one, another name", uses: 1, second: "way_back_2" },
    ])("$what: the first try is gone, and its mail opens nothing", async ({ uses, second }) => {
      const { code } = await makeInvite(db, { ttlHours: 1, uses });
      const first = await registerIn("", { inviteCode: code, email: "Wrong@example.test", handle: "way_back" });
      expect(first.answer).toEqual(CREATED);
      const deadLink = await mailLink(app, "wrong@example.test", "verify_email");
      const again = await registerIn(first.cookie, { inviteCode: code, email: "right@example.test", handle: second, replaces: "Wrong@example.test" });
      expect(again.answer).toEqual(CREATED);
      expect(await accountOf("wrong@example.test")).toEqual([]);
      const dead = await app.inject({ method: "GET", url: deadLink, headers: { cookie: again.cookie } });
      expect([dead.headers.location, dead.headers["set-cookie"]]).toEqual([expect.stringMatching(/\/verify\?error=/), undefined]);
      const right = await app.inject({ method: "GET", url: await mailLink(app, "right@example.test", "verify_email"), headers: { cookie: again.cookie } });
      expect(right.headers.location).toBe("http://localhost:5173/verify?verified=1");
      expect(await accountOf("right@example.test")).toMatchObject([{ verified: true, handle: second }]);
      // The first try mailed somebody all the same: it counts against the code as every replaced one does.
      expect(await count("select count(*) n from verification where identifier = $1", [`invite-replaced:${hashInviteCode(code)}`])).toBe(1);
    });

    test("only the sign-up this browser made, and only at the address it names: anybody else's stays, and so does the name it holds", async () => {
      const TAKEN = { status: 409, json: { error: "handle_taken" } };
      const { code } = await makeInvite(db, { ttlHours: 1, uses: 5 });
      const mine = await registerIn("", { inviteCode: code, email: "mine@example.test", handle: "mine_name" });
      const [account] = await accountOf("mine@example.test");
      const elsewhere = await registerIn("", { inviteCode: code, email: "else@example.test", handle: "else_name" });
      // Another browser, or none, that names my address.
      for (const cookie of ["", elsewhere.cookie]) {
        expect((await registerIn(cookie, { inviteCode: code, email: "taker@example.test", handle: "mine_name", replaces: "mine@example.test" })).answer).toEqual(TAKEN);
      }
      // Somebody else registers in my browser after me, their page naming nothing or an address of their own.
      for (const [i, replaces] of [undefined, "theirs@example.test"].entries()) {
        expect((await registerIn(mine.cookie, { inviteCode: code, email: `housemate${i}@example.test`, handle: `mate_name${i}`, replaces })).answer).toEqual(CREATED);
      }
      expect(await accountOf("mine@example.test")).toEqual([account]);
      // One that is verified is an account: it stays, whoever made it.
      await app.inject({ method: "GET", url: await mailLink(app, "mine@example.test", "verify_email") });
      expect((await registerIn(mine.cookie, { inviteCode: code, email: "later@example.test", handle: "mine_name", replaces: "mine@example.test" })).answer).toEqual(TAKEN);
      expect(await accountOf("mine@example.test")).toMatchObject([{ verified: true, handle: "mine_name" }]);
    });

    test("a name somebody else holds is refused, and the first try stands as it was", async () => {
      const person = await signUp(app, "name_holder");
      const code = await invite();
      const first = await registerIn("", { inviteCode: code, email: "stands@example.test", handle: "stands_name" });
      const [account] = await accountOf("stands@example.test");
      expect((await registerIn(first.cookie, { inviteCode: code, email: "moved@example.test", handle: person.handle, replaces: "stands@example.test" })).answer).toEqual({ status: 409, json: { error: "handle_taken" } });
      expect(await accountOf("stands@example.test")).toEqual([account]);
    });
  });

  test("one code for one account and one name mail seven addresses at most: the 8th is refused until a day has passed, and one address again and again is one", async () => {
    const code = await invite();
    const mails = (email: string) => count("select count(*) n from mail_outbox where recipient = $1 and kind = 'verify_email'", [email]);
    const tryAt = (n: number) => register({ inviteCode: code, email: `spread${n}@example.test`, handle: "one_name" });
    // The third address three times over: that mails nobody else, so it is one try (its own mails have their hourly cap).
    for (const n of [1, 2, 3, 3, 3, 4, 5, 6, 7]) expect([n, await tryAt(n)]).toEqual([n, CREATED]);
    const seventh = await accountOf("spread7@example.test");
    expect(await tryAt(8)).toEqual({ status: 400, json: { error: "invalid_invite" } });
    expect(await mails("spread8@example.test")).toBe(0);
    expect(await accountOf("spread8@example.test")).toEqual([]);
    // The refusal takes nothing from the try that stands: its link still makes the account.
    expect(await accountOf("spread7@example.test")).toEqual(seventh);
    // The replaced tries count as long as a waiting one does: a day, from when each was made.
    await db.query(`update verification set "expiresAt" = "expiresAt" - interval '24 hours' where identifier = $1`, [`invite-replaced:${hashInviteCode(code)}`]);
    expect(await tryAt(8)).toEqual(CREATED);
    expect((await app.inject({ method: "GET", url: await mailLink(app, "spread8@example.test", "verify_email") })).headers.location).toBe("http://localhost:5173/verify?verified=1#spread8%40example.test");
  });

  test("trying again takes and tells nobody else's name: another code, a code for several people, and an account that is verified all answer 409, and the holder stays", async () => {
    const TAKEN = { status: 409, json: { error: "handle_taken" } };
    const held = await pending("holder@example.test", "held_name");
    expect(await register({ inviteCode: await invite(), email: "other@example.test", handle: "held_name" })).toEqual(TAKEN);
    // A code for several people: whoever holds the name may be another of them.
    const { code: shared } = await makeInvite(db, { ttlHours: 1, uses: 2 });
    expect(await register({ inviteCode: shared, email: "first@example.test", handle: "shared_name" })).toEqual(CREATED);
    const first = (await accountOf("first@example.test"))[0]!;
    expect(await register({ inviteCode: shared, email: "second@example.test", handle: "shared_name" })).toEqual(TAKEN);
    const person = await signUp(app, "real_person");
    expect(await register({ inviteCode: await invite(), email: "third@example.test", handle: person.handle })).toEqual(TAKEN);
    expect(await accountOf("holder@example.test")).toEqual([held]);
    expect(await accountOf("first@example.test")).toEqual([first]);
    expect(await accountOf(person.email)).toMatchObject([{ verified: true, handle: person.handle }]);
    for (const email of ["other@example.test", "second@example.test", "third@example.test"]) expect(await accountOf(email)).toEqual([]);
  });

  test("tries with one code racing for one name, their addresses crossed: every one is answered, and one account holds the name", async () => {
    for (let round = 0; round < 4; round++) {
      const code = await invite();
      const [a, b] = [`cross_a${round}@example.test`, `cross_b${round}@example.test`];
      const handle = `cross_${round}`;
      expect(await register({ inviteCode: code, email: a, handle })).toEqual(CREATED);
      const answers = await Promise.all([b, a, b, a].map((email) => register({ inviteCode: code, email, handle })));
      for (const r of answers) expect([201, 409]).toContain(r.status);
      expect(answers.some((r) => r.status === 201)).toBe(true);
      expect(await count("select count(*) n from principals where handle = $1", [handle])).toBe(1);
      expect(await count("select count(*) n from pending_invites where code_hash = $1", [hashInviteCode(code)])).toBe(1);
    }
  });

  test("friend requests to and blocks of a replaced account go with it, and the people who made them are told", async () => {
    const old = await pending("wanted@example.test", "wanted_one");
    const asker = await signUp(app, "asker");
    const blocker = await signUp(app, "blocker");
    expect((await api(app, asker, "POST", "/api/friend-requests", { handle: "wanted_one" })).status).toBe(201);
    expect((await api(app, blocker, "PUT", `/api/blocks/${old.principalId}`)).status).toBe(200);

    const told: string[][] = [];
    const off = app.deps.social.on((ids) => void told.push(ids));
    try {
      expect(await register({ inviteCode: await invite(), email: "wanted@example.test", handle: "wanted_two" })).toEqual(CREATED);
    } finally {
      off();
    }
    expect(told.flat().sort()).toEqual([asker.id, blocker.id].sort());
    expect((await api(app, asker, "GET", "/api/social")).json.outgoing).toEqual([]);
    expect((await api(app, blocker, "GET", "/api/social")).json.blocked).toEqual([]);
    expect(await count("select count(*) n from friend_requests")).toBe(0);
  });

  test("an unverified account that holds anything only a signed-in person can make is never replaced", async () => {
    const friend = await signUp(app, "a_friend");
    const traces: Array<[string, (pid: string) => Promise<unknown>]> = [
      ["friendship", (pid) => db.query("insert into friendships (a_id, b_id) values (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid))", [pid, friend.id])],
      ["block it made", (pid) => db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [pid, friend.id])],
      ["friend request it sent", (pid) => db.query("insert into friend_requests (from_id, to_id, expires_at) values ($1, $2, now() + interval '1 day')", [pid, friend.id])],
    ];
    for (const [i, [what, make]] of traces.entries()) {
      const email = `traced${i}@example.test`;
      const old = await pending(email, `traced_${i}`);
      await make(old.principalId);
      const code = await invite();
      const res = await register({ inviteCode: code, email, handle: `retry_${i}` });
      expect([what, res]).toEqual([what, { status: 500, json: { error: "internal" } }]);
      expect([what, await accountOf(email)]).toEqual([what, [old]]);
      expect([what, (await inviteState(code))!.used]).toEqual([what, false]);
      // Nothing of the refused registration is left: the old account keeps its note, the new code has none.
      expect([what, await count("select count(*) n from pending_invites where principal_id = $1", [old.principalId])]).toEqual([what, 1]);
      expect([what, await count("select count(*) n from pending_invites where code_hash = $1", [hashInviteCode(code)])]).toEqual([what, 0]);
    }
  });

  test("eight registrations racing on one invite all answer 201 and none takes it; each new address gets one account", async () => {
    const owner = await signUp(app, "race_owner");
    await pending("race_pending@example.test", "race_pending");
    for (let round = 0; round < 4; round++) {
      const { code } = await makeInvite(db, { ttlHours: 1, uses: 8 });
      const emails = [owner.email, "race_pending@example.test", ...Array.from({ length: 6 }, (_, i) => `race${round}_${i}@example.test`)];
      const handles = emails.map((_, i) => `race${round}_${i}`);
      const results = await Promise.all(emails.map((email, i) => register({ inviteCode: code, email, handle: handles[i] })));
      expect(results).toEqual(emails.map(() => CREATED));
      expect((await inviteState(code))!.used).toBe(false);
      // The verified owner's address makes nothing; every other one makes exactly one account.
      const made = await count("select count(*) n from principals where handle = any($1::text[])", [handles]);
      expect(made).toBe(emails.length - 1);
    }
    expect(await accountOf(owner.email)).toMatchObject([{ verified: true, handle: owner.handle }]);
    expect(await accountOf("race_pending@example.test")).toHaveLength(1);
  });

  test("two registrations of one e-mail at once both answer 201 and leave exactly one account", async () => {
    for (let round = 0; round < 4; round++) {
      const email = `twin${round}@example.test`;
      const codes = [await invite(), await invite()];
      const handles = [`twin_a${round}`, `twin_b${round}`];
      const results = await Promise.all(codes.map((inviteCode, i) => register({ inviteCode, email, handle: handles[i] })));
      expect(results).toEqual([CREATED, CREATED]);
      const accounts = await accountOf(email);
      expect(accounts).toHaveLength(1);
      expect(handles).toContain(accounts[0]!.handle);
      expect(await count("select count(*) n from principals where handle = any($1::text[])", [handles])).toBe(1);
      for (const code of codes) expect((await inviteState(code))!.used).toBe(false);
      expect(await count("select count(*) n from pending_invites where code_hash = any($1::text[])", [codes.map(hashInviteCode)])).toBe(1);
    }
  });

  test("a forged or expired verification link is answered at once: no transaction, no wait for the address's lock", async () => {
    await pending("forged@example.test", "forged_one");
    const realLink = await mailLink(app, "forged@example.test", "verify_email");
    const realToken = new URL(realLink, "http://x").searchParams.get("token")!;
    const [head, , signature] = realToken.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({ email: "forged@example.test", userId: "someone" })).toString("base64url");
    const forged = `${head}.${forgedPayload}.${signature}`;
    const expired = await signJWT({ email: "forged@example.test" }, app.deps.config.authSecret, -60);
    const holder = await db.pool.connect();
    try {
      await holder.query("begin");
      await lockAccountEmail(holder, "forged@example.test");
      for (const [label, token, error] of [["forged", forged, "INVALID_TOKEN"], ["expired", expired, "TOKEN_EXPIRED"]] as const) {
        const url = `/api/auth/verify-email?token=${encodeURIComponent(token)}&callbackURL=${encodeURIComponent("http://localhost:5173/verify")}`;
        const answer = app.inject({ method: "GET", url });
        const inTime = await Promise.race([answer.then(() => true), sleep(1000).then(() => false)]);
        expect([label, inTime]).toEqual([label, true]);
        expect([label, (await answer).headers.location]).toEqual([label, `http://localhost:5173/verify?error=${error}`]);
      }
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect((await accountOf("forged@example.test"))[0]!.verified).toBe(false);
  });

  test("a verification link waits while a registration of the same e-mail is deciding", async () => {
    await pending("wait@example.test", "wait_one");
    const link = await mailLink(app, "wait@example.test", "verify_email");
    const holder = await db.pool.connect();
    try {
      await holder.query("begin");
      await lockAccountEmail(holder, "WAIT@example.test");
      let answered = false;
      const verifying = app.inject({ method: "GET", url: link }).then((res) => {
        answered = true;
        return res;
      });
      await sleep(300);
      expect(answered).toBe(false);
      await holder.query("commit");
      expect((await verifying).headers.location).toBe("http://localhost:5173/verify?verified=1#wait%40example.test");
    } finally {
      holder.release();
    }
    expect((await accountOf("wait@example.test"))[0]!.verified).toBe(true);
  });
});
