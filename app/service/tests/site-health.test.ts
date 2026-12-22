import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { forgetHealthCheck, healthMail, mailSiteHealth, readHealth, troubles, type SiteHealth } from "../src/admin/health.ts";
import type { MailPolicy } from "../src/auth/mailer.ts";
import { befriend, signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { ADMIN_ENV, OWNER_EMAIL, clearOperators, enrolledOwner } from "./helpers/operators.ts";

/**
 * The daily health mail (src/admin/health.ts; the owner's ruling of 2026-12-16): to the active owners, only when something is wrong or on
 * Mondays, once a site day, numbers only.
 */
const dir = mkdtempSync(path.join(tmpdir(), "af-health-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { app, db } = useApp({ env: { ...SITE_ENV, ...ADMIN_ENV, BLOB_DIR: dir }, agentWorker: false });
/** The app as the people's helpers reach it: on the user host (the admin host answers only the back office). */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});
const policy: MailPolicy = { deliver: false, perAddressHour: 100 } as MailPolicy;
const log = { info: () => {} };
/** Noon UTC of a day: the site day is UTC in these tests (SITE_TIMEZONE unset). 2026-12-14 is a Monday. */
const at = (day: string) => new Date(`${day}T12:00:00Z`);
const healthMails = async () => (await db.query<{ recipient: string; subject: string; body: string }>("select recipient, subject, body from mail_outbox where kind = 'site_health' order by id")).rows;

beforeEach(async () => {
  await clearOperators(db);
  await db.query("delete from mail_outbox");
  await db.query("delete from judge_usage");
  forgetHealthCheck();
});
const owner = () => enrolledOwner(app, db);
// A low disk on the test host must not trigger a mail in tests of other warnings. The disk itself is tested below.
const withoutDisk = () => ({ ...app.deps.config, blobDir: path.join(dir, "missing") });

describe("when it is sent", () => {
  it("a quiet Tuesday: nothing; a quiet Monday: the weekly one, once that day, to the owner", async () => {
    await owner();
    expect(await mailSiteHealth(db, withoutDisk(), policy, log, at("2026-12-15"))).toBe(0);
    expect(await healthMails()).toEqual([]);
    expect(await mailSiteHealth(db, withoutDisk(), policy, log, at("2026-12-14"))).toBe(1);
    // Asked again the same day — in this process, or in a new one — nothing more.
    expect(await mailSiteHealth(db, withoutDisk(), policy, log, at("2026-12-14"))).toBe(0);
    forgetHealthCheck();
    expect(await mailSiteHealth(db, withoutDisk(), policy, log, at("2026-12-14"))).toBe(0);
    const mails = await healthMails();
    expect(mails.map((m) => m.recipient)).toEqual([OWNER_EMAIL]);
    expect(mails[0]!.subject).toContain("2026-12-13");
    expect(mails[0]!.body).toContain("一切正常，这是每周一的例行汇报。");
  }, 60_000);

  it("full attachment storage triggers the daily mail and counts originals even without disk statistics", async () => {
    await owner();
    const a = await signUp(people, "storagea");
    const b = await signUp(people, "storageb");
    const { conversationId } = await befriend(people, a, b);
    const gib = 1024 ** 3;
    await db.query(
      `insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline, original_key, original_size, original_mime)
       values ($1, $2, 'att-preview', 'a.webp', $3, 'image/webp', true, 'att-original', $3, 'image/png')`,
      [conversationId, a.id, gib / 2],
    );
    const config = { ...withoutDisk(), attachmentSiteQuotaBytes: gib };
    expect(await mailSiteHealth(db, config, policy, log, at("2026-12-15"))).toBe(1);
    const [mail] = await healthMails();
    expect(mail?.body.includes("已用存储 1.0 GB / 上限 1.0 GB")).toBe(true);
  }, 60_000);

  it("a Tuesday with a mail that failed the day before: sent, saying what to look at", async () => {
    await owner();
    await db.query(
      "insert into mail_outbox (recipient, kind, subject, body, deliver, status, created_at) values ('x@example.test', 'verify_email', 's', 'b', true, 'failed', '2026-12-14T08:00:00Z')",
    );
    expect(await mailSiteHealth(db, withoutDisk(), policy, log, at("2026-12-15"))).toBe(1);
    const [mail] = await healthMails();
    expect(mail!.subject).toContain("有需要注意的地方");
    expect(mail!.body).toContain("需要注意：有邮件发送失败。");
    expect(mail!.body).toContain("邮件：发送失败 1 封");
  }, 60_000);

  it("the owner's warning for the closed day uses upstream model spend even when the person paid much less", async () => {
    await owner();
    const person = await signUp(people, "warningcost");
    const config = { ...app.deps.config, siteModelsWarnUsdPerDay: 1 };
    await db.query(
      `insert into usage_records (owner_id, purpose, source, model, cost_micro, free_micro, site_cost_micro_points, outcome, created_at, estimated)
       values ($1, 'reply', 'site', 'fast', 1000000, 1000000, 850000000, 'done', '2026-12-14T12:00:00Z', false)`,
      [person.id],
    );
    expect(await mailSiteHealth(db, config, policy, log, at("2026-12-15"))).toBe(1);
    const [mail] = await healthMails();
    expect(mail?.body.includes("站点的花费已达到提醒金额的 80%")).toBe(true);
    expect(mail?.body.includes("站点一共花了 0.85 美元：聊天和记忆 0.85。")).toBe(true);
  });

  it("what the closed day's searches, pictures and judgements cost is in the day's money, and in its warning", async () => {
    await owner();
    const config = { ...withoutDisk(), siteModelsWarnUsdPerDay: 1 };
    await db.query("insert into web_search_days (scope, day, searches, spent_micro_usd) values ('site', '2026-12-14', 40, 280000)");
    await db.query("insert into image_days (day, dispatched, spent_micro_usd) values ('2026-12-14', 40, 560000)");
    expect(await mailSiteHealth(db, config, policy, log, at("2026-12-15"))).toBe(1);
    const [mail] = await healthMails();
    expect(mail!.body).toContain("需要注意：站点的花费已达到提醒金额的 80%。");
    expect(mail!.body).toContain("站点一共花了约 0.84 美元：联网搜索 0.28，画图约 0.56。");
  }, 60_000);

  it("the judgement model near its day's limit is something wrong", async () => {
    await owner();
    const judge = { model: "test", channels: [], timeoutMs: 1000, dailyLimit: 100 };
    await db.query("insert into judge_usage (day, calls) values ('2026-12-14', 90)");
    const now = at("2026-12-15");
    expect(await mailSiteHealth(db, { ...withoutDisk(), judge: null }, policy, log, now)).toBe(0);
    forgetHealthCheck();
    expect(await mailSiteHealth(db, { ...withoutDisk(), judge }, policy, log, now)).toBe(1);
    expect((await healthMails())[0]!.body).toContain("判断模型的每日次数快用完了");
  }, 60_000);

  it("no active owner: nothing is written, even on a Monday", async () => {
    expect(await mailSiteHealth(db, withoutDisk(), policy, log, at("2026-12-14"))).toBe(0);
    expect(await healthMails()).toEqual([]);
  }, 60_000);
});

describe("what it says", () => {
  it("numbers only: a new account counts, but no name, handle or address of anyone is in it", async () => {
    await owner();
    const person = await signUp(people, `health${Math.random().toString(36).slice(2, 7)}`);
    await db.query("update principals set created_at = '2026-12-13T10:00:00Z' where id = $1", [person.id]);
    const h = await readHealth(db, app.deps.config, at("2026-12-14"));
    expect(h.day).toBe("2026-12-13");
    expect(h.newAccounts).toBeGreaterThanOrEqual(1);
    expect(h.databaseBytes).toBeGreaterThan(0);
    expect(h.disk?.totalBytes ?? 0).toBeGreaterThan(0);
    const { body } = healthMail(h);
    for (const secret of [person.handle, person.email, OWNER_EMAIL]) expect(body).not.toContain(secret);
    expect(body).toContain(`新账号：${h.newAccounts} 个`);
    expect(body).toContain("推送：失败次数只记在日志里，这里看不到");
    expect(body).toContain("备份：在托管商那里");
  }, 60_000);

  it("what counts as wrong", () => {
    const quiet: SiteHealth = {
      day: "2026-12-13", monday: false, replies: { ended: 100, failed: 4, byReason: [["rate_limited", 4]] }, waiting: { replies: 0, mails: 0 },
      judge: { calls: 10, limit: 100 }, search: { searches: 3, spentMicroUsd: 100_000n, fuseMicroUsd: 1_000_000n }, mailFailed: 0,
      spend: { microUsd: 0n, estimated: false, parts: { models: 0n, searches: 0n, pictures: 0n, judgements: 0n } }, spendWarning: undefined,
      databaseBytes: 1, storage: { used: 0, limit: 100 }, disk: { freeBytes: 50, totalBytes: 100 }, newAccounts: 0, freeMicro: 0n,
    };
    expect(troubles(quiet)).toEqual([]);
    const small = healthMail({ ...quiet, storage: { used: 1024 ** 2, limit: 2 * 1024 ** 2 }, disk: null });
    expect(small.body.includes("已用存储 1 MB / 上限 2 MB")).toBe(true);
    expect(small.body.includes("看不到用量")).toBe(false);
    expect(troubles({ ...quiet, replies: { ended: 20, failed: 5, byReason: [] } })).toEqual(["失败的回复偏多"]);
    expect(troubles({ ...quiet, waiting: { replies: 1, mails: 0 } })).toEqual(["有回复排队超过 10 分钟还没开始"]);
    expect(troubles({ ...quiet, search: { searches: 1, spentMicroUsd: 800_000n, fuseMicroUsd: 1_000_000n } })).toEqual(["联网搜索的每日花费快到上限了"]);
    expect(troubles({ ...quiet, storage: { used: 101, limit: 100 } })).toEqual(["附件空间已满"]);
    expect(troubles({ ...quiet, disk: { freeBytes: 5, totalBytes: 100 } })).toEqual(["存文件的磁盘快满了"]);
    expect(healthMail({ ...quiet, replies: { ended: 100, failed: 4, byReason: [["rate_limited", 3], ["busy", 1]] } }).body).toContain("失败 4 条（rate_limited 3、busy 1）");
  });
});
