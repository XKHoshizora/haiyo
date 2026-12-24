import { describe, expect, it } from "vitest";
import { changeSweep } from "../src/app.ts";
import { MAIL_KEEP_DAYS, sweepMail } from "../src/auth/mailer.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Security review S1-2 (2026-12-08): nothing ever deleted from `mail_outbox` (every typed address and mail body was kept for ever) nor
 * Better Auth's `verification` rows of reset requests. Now the changes' sweep deletes mail rows queued `MAIL_KEEP_DAYS` (30) days ago —
 * all but one still to be delivered — and verification rows past their expiry.
 */

const { app, db } = useApp();
const DAY = 86_400_000;

async function mailRow(daysAgo: number, status: string, deliver: boolean, expiresInDays = -daysAgo + 1): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into mail_outbox (recipient, kind, subject, body, deliver, status, created_at, expires_at)
     values ('someone@example.test', 'reset_password', 's', 'b', $1, $2, now() - make_interval(days => $3), now() + make_interval(days => $4))
     returning id::text`,
    [deliver, status, daysAgo, expiresInDays],
  );
  return rows[0]!.id;
}

async function link(id: string, expiresInMinutes: number): Promise<void> {
  await db.query(`insert into verification (id, identifier, value, "expiresAt") values ($1, $2, 'u1', now() + make_interval(mins => $3))`, [id, `reset-password:${id}`, expiresInMinutes]);
}

const ids = async (sql: string) => (await db.query<{ id: string }>(sql)).rows.map((r) => r.id).sort();

describe("the mail's retention", () => {
  it("deletes mail rows queued 30 days ago, whatever became of them, but not a newer one nor one still to be delivered", async () => {
    expect(MAIL_KEEP_DAYS).toBe(30);
    const gone = [await mailRow(31, "sent", true), await mailRow(31, "failed", true), await mailRow(40, "expired", true), await mailRow(31, "capped", false), await mailRow(31, "queued", false)];
    const kept = [await mailRow(29, "sent", true), await mailRow(29, "queued", false), await mailRow(31, "queued", true, 1)];
    expect(await sweepMail(db)).toEqual({ mails: gone.length, links: 0 });
    expect(await ids("select id::text as id from mail_outbox")).toEqual([...kept].sort());
  });

  it("a last letter to a deleted account that nobody sends (mail only written, or no longer sent) loses its address once its three days are over", async () => {
    const letter = async (deliver: boolean, daysAgo: number) => {
      const id = await mailRow(daysAgo, "queued", deliver, 3 - daysAgo);
      await db.query("update mail_outbox set kind = 'account_erased' where id = $1", [id]);
      return id;
    };
    const waiting = await letter(false, 2);
    const over = [await letter(false, 4), await letter(true, 4)];
    const other = await mailRow(4, "queued", false, -1);
    await sweepMail(db);
    const left = async (id: string) => (await db.query<{ recipient: string }>("select recipient from mail_outbox where id = $1", [id])).rows[0]!.recipient;
    expect([await left(waiting), await left(over[0]!), await left(over[1]!), await left(other)]).toEqual(["someone@example.test", "", "", "someone@example.test"]);
  });

  it("deletes Better Auth's verification rows past their expiry and keeps the live ones", async () => {
    await link("old-a", -1);
    await link("old-b", -60 * 24 * 40);
    await link("live", 30);
    expect(await sweepMail(db)).toEqual({ mails: 0, links: 2 });
    expect(await ids("select id from verification")).toEqual(["live"]);
  });

  it("works in bounded batches, oldest first: what is left waits for the next run", async () => {
    for (let i = 0; i < 5; i++) await mailRow(31 + i, "sent", true);
    expect(await sweepMail(db, new Date(), { batch: 2, batches: 2 })).toEqual({ mails: 4, links: 0 });
    expect((await db.query("select count(*)::int as n from mail_outbox")).rows[0].n).toBe(1);
    expect(await sweepMail(db, new Date(Date.now() + DAY), { batch: 2, batches: 2 })).toEqual({ mails: 1, links: 0 });
  });

  it("runs on the changes' sweep and logs only counts", async () => {
    await mailRow(31, "sent", true);
    await link("old-c", -5);
    const lines: Array<Record<string, unknown>> = [];
    const log = { info: (d: Record<string, unknown>) => void lines.push(d), warn: (d: Record<string, unknown>) => void lines.push(d), error: () => {} };
    await changeSweep(app.deps, app.deps.config, log as never, null);
    expect((await db.query("select count(*)::int as n from mail_outbox")).rows[0].n).toBe(0);
    expect((await db.query("select count(*)::int as n from verification")).rows[0].n).toBe(0);
    expect(lines).toContainEqual({ metric: "mail_rows_removed", mails: 1, links: 1 });
    expect(JSON.stringify(lines)).not.toContain("someone@example.test");
  });
});
