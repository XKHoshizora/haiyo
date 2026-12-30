import { describe, expect, test, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * `GET /api/site` (README "Health", Site): what a page needs of the site's setup — whether mail is really delivered
 * (`MAIL_MODE=resend` and a key to send with), so the page after registering and the forgot-password page say the truth; whether registration asks
 * for the terms (`LEGAL.required`; the harness has it on, tests/terms.test.ts tries it off); and how many attachments one
 * message may carry (`attachmentsPerMessage`: from step 1 of several attachments in one message, the switch
 * `ATTACHMENTS_PER_MESSAGE` — 1 or 10, default 10 — advertised as set; design 2026-12-01 §3, S23) and the per-file limit in bytes; the
 * public key a browser subscribes to notifications with (`webPushKey`: src/push/web.ts).
 * Nothing else about the setup; the same for every caller, signed in or not.
 */
const webPushKey = expect.stringMatching(/^B[\w-]{86}$/);
describe("site: mail not delivered (MAIL_MODE=outbox)", () => {
  const { app } = useApp();

  test("advertises the default file limit even without a session", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ mailDelivered: false, termsRequired: true, attachmentsPerMessage: 10, attachmentMaxBytes: app.deps.config.attachmentMaxBytes, webPushKey });
  });
});

describe("site: mail delivered (MAIL_MODE=resend)", () => {
  const { app } = useApp({ env: { MAIL_MODE: "resend", RESEND_API_KEY: "re_test_key_that_must_never_be_printed", MAIL_FROM: "Haiyo <no-reply@mail.example>" } });

  test("mailDelivered true, and no word of the key, the sender or the provider", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ mailDelivered: true, termsRequired: true, attachmentsPerMessage: 10, attachmentMaxBytes: app.deps.config.attachmentMaxBytes, webPushKey });
    expect(r.body).not.toMatch(/re_test|mail\.example|resend/i);
  });
});

describe("site: MAIL_MODE=resend with no key anywhere", () => {
  const { app } = useApp({ env: { MAIL_MODE: "resend", RESEND_API_KEY: "", MAIL_FROM: "Haiyo <no-reply@mail.example>" } });

  test("mailDelivered false while no key is there, so no page says a mail was sent; true from the moment one is, with no restart", async () => {
    const delivered = async () => (await app.inject({ method: "GET", url: "/api/site" })).json().mailDelivered;
    expect(await delivered()).toBe(false);
    const there = vi.spyOn(app.deps.siteKeys, "siteKey").mockImplementation((slot) => (slot === "mail" ? "re_test_key_set_in_the_back_office" : null));
    expect(await delivered()).toBe(true);
    there.mockRestore();
    expect(await delivered()).toBe(false);
  });
});

describe("site: albums switched off (ATTACHMENTS_PER_MESSAGE=1)", () => {
  const { app } = useApp({ env: { ATTACHMENTS_PER_MESSAGE: "1", ATTACHMENT_MAX_BYTES: "209715200" } });

  test("advertises one attachment a message and the configured file size", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ mailDelivered: false, termsRequired: true, attachmentsPerMessage: 1, attachmentMaxBytes: 209715200, webPushKey });
  });
});

describe("the switch ATTACHMENTS_PER_MESSAGE", () => {
  const base = { DATABASE_URL: "postgres://x/y", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "x".repeat(32), PROVIDER_KEY_SECRET: "p".repeat(32) };

  test("10 (unset or empty: the shipped value) or 1; any other value stops the start, naming the variable", () => {
    expect(loadConfig(base).attachmentsPerMessage).toBe(10);
    expect(loadConfig({ ...base, ATTACHMENTS_PER_MESSAGE: "" }).attachmentsPerMessage).toBe(10);
    expect(loadConfig({ ...base, ATTACHMENTS_PER_MESSAGE: "1" }).attachmentsPerMessage).toBe(1);
    expect(loadConfig({ ...base, ATTACHMENTS_PER_MESSAGE: "10" }).attachmentsPerMessage).toBe(10);
    for (const bad of ["0", "2", "5", "11", "01", "10.0", " 10", "ten", "-1"]) {
      expect(() => loadConfig({ ...base, ATTACHMENTS_PER_MESSAGE: bad }), bad).toThrow(/ATTACHMENTS_PER_MESSAGE/);
    }
  });
});
