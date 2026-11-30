import { describe, expect, test } from "vitest";
import { useApp } from "./helpers/harness.ts";

/**
 * `GET /api/site` (README "Health", Site): what a page needs of the site's setup — whether mail is really delivered
 * (`MAIL_MODE=resend`), so the page after registering and the forgot-password page say the truth; whether registration asks
 * for the terms (`LEGAL.required`; the harness has it on, tests/terms.test.ts tries it off); and how many attachments one
 * message may carry (`attachmentsPerMessage`: step 0 of several attachments in one message answers the literal 1, whatever
 * is set — it has no setting to read, so a rollback to it never advertises albums it would refuse; design 2026-12-01 §3).
 * Nothing else about the setup; the same for every caller, signed in or not.
 */
describe("site: mail not delivered (MAIL_MODE=outbox)", () => {
  const { app } = useApp();

  test("answers without a session: mailDelivered false, termsRequired, one attachment a message, and nothing else", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ mailDelivered: false, termsRequired: true, attachmentsPerMessage: 1 });
  });
});

describe("site: mail delivered (MAIL_MODE=resend)", () => {
  const { app } = useApp({ env: { MAIL_MODE: "resend", RESEND_API_KEY: "re_test_key_that_must_never_be_printed", MAIL_FROM: "Haiyo <no-reply@mail.example>" } });

  test("mailDelivered true, and no word of the key, the sender or the provider", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ mailDelivered: true, termsRequired: true, attachmentsPerMessage: 1 });
    expect(r.body).not.toMatch(/re_test|mail\.example|resend/i);
  });
});

describe("site: step 0 with ATTACHMENTS_PER_MESSAGE=10 set (a setting only step 1 reads)", () => {
  const { app } = useApp({ env: { ATTACHMENTS_PER_MESSAGE: "10" } });

  test("still says one attachment a message: the literal 1, never the setting", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ mailDelivered: false, termsRequired: true, attachmentsPerMessage: 1 });
  });
});
