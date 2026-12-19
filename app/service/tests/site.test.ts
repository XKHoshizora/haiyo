import { describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * `GET /api/site` (README "Health", Site): what a page needs of the site's setup — whether mail is really delivered
 * (`MAIL_MODE=resend`), so the page after registering and the forgot-password page say the truth; whether registration asks
 * for the terms (`LEGAL.required`; the harness has it on, tests/terms.test.ts tries it off); and how many attachments one
 * message may carry (`attachmentsPerMessage`: from step 1 of several attachments in one message, the switch
 * `ATTACHMENTS_PER_MESSAGE` — 1 or 10, default 1 — advertised as set; design 2026-12-01 §3, S23) and the per-file limit in bytes.
 * Nothing else about the setup; the same for every caller, signed in or not.
 */
describe("site: mail not delivered (MAIL_MODE=outbox)", () => {
  const { app } = useApp();

  test("advertises the default file limit even without a session", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ mailDelivered: false, termsRequired: true, attachmentsPerMessage: 1, attachmentMaxBytes: app.deps.config.attachmentMaxBytes });
  });
});

describe("site: mail delivered (MAIL_MODE=resend)", () => {
  const { app } = useApp({ env: { MAIL_MODE: "resend", RESEND_API_KEY: "re_test_key_that_must_never_be_printed", MAIL_FROM: "Haiyo <no-reply@mail.example>" } });

  test("mailDelivered true, and no word of the key, the sender or the provider", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ mailDelivered: true, termsRequired: true, attachmentsPerMessage: 1, attachmentMaxBytes: app.deps.config.attachmentMaxBytes });
    expect(r.body).not.toMatch(/re_test|mail\.example|resend/i);
  });
});

describe("site: step 1 with the switch on (ATTACHMENTS_PER_MESSAGE=10)", () => {
  const { app } = useApp({ env: { ATTACHMENTS_PER_MESSAGE: "10", ATTACHMENT_MAX_BYTES: "209715200" } });

  test("advertises ten attachments a message and the configured file size", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ mailDelivered: false, termsRequired: true, attachmentsPerMessage: 10, attachmentMaxBytes: 209715200 });
  });
});

describe("the switch ATTACHMENTS_PER_MESSAGE", () => {
  const base = { DATABASE_URL: "postgres://x/y", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "x".repeat(32), PROVIDER_KEY_SECRET: "p".repeat(32) };

  test("1 (unset or empty: the shipped value) or 10; any other value stops the start, naming the variable", () => {
    expect(loadConfig(base).attachmentsPerMessage).toBe(1);
    expect(loadConfig({ ...base, ATTACHMENTS_PER_MESSAGE: "" }).attachmentsPerMessage).toBe(1);
    expect(loadConfig({ ...base, ATTACHMENTS_PER_MESSAGE: "1" }).attachmentsPerMessage).toBe(1);
    expect(loadConfig({ ...base, ATTACHMENTS_PER_MESSAGE: "10" }).attachmentsPerMessage).toBe(10);
    for (const bad of ["0", "2", "5", "11", "01", "10.0", " 10", "ten", "-1"]) {
      expect(() => loadConfig({ ...base, ATTACHMENTS_PER_MESSAGE: bad }), bad).toThrow(/ATTACHMENTS_PER_MESSAGE/);
    }
  });
});
