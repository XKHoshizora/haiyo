import { expect, it } from "vitest";
import { sweepMail } from "../src/auth/mailer.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, mailLink, signIn, signUp, type Actor } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { app, db } = useApp({
  env: { MAIL_MODE: "resend", RESEND_API_KEY: "re_test_key_that_must_never_be_printed", MAIL_FROM: "Haiyo <no-reply@mail.example>" },
  agentWorker: false,
});
const url = testDatabaseUrl();
const NAME = "194_email_changes";

const tokenTo = async (email: string, kind: string) => new URLSearchParams((await mailLink(app, email, kind)).split("?")[1]).get("token")!;
const reset = (token: string, newPassword: string) => api(app, null, "POST", "/api/auth/reset-password", { newPassword, token });

/** `who` changes to `email`, and the token of the link back. */
async function change(who: Actor, email: string): Promise<string> {
  await api(app, who, "POST", "/api/me/email", { email, password: who.password });
  const { rows } = await db.query<{ body: string }>("select body from mail_outbox where recipient = $1 and kind = 'email_code'", [email]);
  expect((await api(app, who, "POST", "/api/me/email/confirm", { code: /^\d{6}$/m.exec(rows[0]!.body)![0] })).status).toBe(200);
  return tokenTo(who.email, "email_changed");
}

it("without the table signing in, a reset, the sync and the sweep work as before it, no change is offered, and no link back is left to be an ordinary reset", async () => {
  const a = await signUp(app, "mig_changed");
  const b = await signUp(app, "mig_reset");
  const back = await change(a, "mig.new@example.test");
  await api(app, null, "POST", "/api/auth/request-password-reset", { email: b.email });
  const ordinary = await tokenTo(b.email, "reset_password");
  try {
    await undoAfter(url, NAME);
    await undoMigration(url, NAME, { quiet: true, confirmed: true });

    expect(await reset(back, "the password of whoever reads it")).toEqual({ status: 400, json: { error: "invalid_token" } });
    expect((await signIn(app, "mig.new@example.test", a.password)).statusCode).toBe(200);
    expect((await api(app, a, "GET", "/api/me")).json).toMatchObject({ email: "mig.new@example.test", emailChangeable: false });
    expect((await api(app, a, "POST", "/api/me/email", { email: "one.more@example.test", password: a.password })).status).toBe(403);
    expect((await api(app, a, "GET", "/api/sync")).status).toBe(200);

    expect(await reset(ordinary, "a new password for b")).toEqual({ status: 200, json: { status: true } });
    expect((await signIn(app, b.email, "a new password for b")).statusCode).toBe(200);
    await api(app, null, "POST", "/api/auth/request-password-reset", { email: b.email });
    expect((await reset(await tokenTo(b.email, "reset_password"), "and one after that")).status).toBe(200);
    expect(await sweepMail(db)).toEqual({ mails: 0, links: 0 });
  } finally {
    await runMigrations(url, { quiet: true });
  }
  // And the Up after it takes a change again.
  expect(await reset(await change({ ...a, email: "mig.new@example.test" }, "mig.last@example.test"), "an entirely new password")).toEqual({
    status: 200,
    json: { status: true, email: "mig.new@example.test" },
  });
  expect(DOWN_REMOVES[NAME]).toMatch(/^194's Down drops the table email_changes/);
}, 120_000);
