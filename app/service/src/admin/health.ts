import { statfs } from "node:fs/promises";
import { formatPoints, siteDay, siteDayStart } from "../accounts/store.ts";
import { fuseMicroUsd, SITE_SCOPE } from "../agents/tools/web/hold.ts";
import { usedBytes } from "../attachments/store.ts";
import type { MailPolicy } from "../auth/mailer.ts";
import type { Config } from "../config.ts";
import type { Db, Queryable } from "../db.ts";
import { PRODUCT_NAME } from "../brand.ts";
import { siteSpend, spendWarnings, type DaySpend } from "../metering/site-spend.ts";
import { spentWords } from "./mail.ts";
import { mailOwners } from "./owners.ts";

/**
 * The daily health mail to the site's active owners (docs/design/2026-12-16-public-trial-readiness.md; the owner's ruling of 2026-12-16):
 * sent only when something is wrong, or on Mondays, so a quiet week costs one mail and a bad day is never silent. Numbers only — no name,
 * address, handle, message or id of anyone — about the site day that just closed (`SITE_TIMEZONE`'s, the day every daily count uses) and
 * the queues as they are now. What the service does not know (push failures live only in the log lines; backups are the host's) is said
 * to be unknown rather than left out, so silence is never read as "fine".
 *
 * Asked once a site day per process, at the first sweep after the day begins (`checked`): the numbers are of a closed day, so asking
 * again would say the same; after a restart it is asked again, and the day's mail, if one went out, is not sent twice (the outbox is asked).
 */

/** A reply still queued this long after it could start: the worker is stuck or overwhelmed. */
export const WAIT_REPLY_MINUTES = 10;
/** A mail still waiting this long: the mail provider refuses or is down. */
export const WAIT_MAIL_MINUTES = 60;
/** A daily allowance of the site's (the judgement model's calls, web search's money) this full is near its end. */
export const NEAR_LIMIT = 0.8;
/** Failed replies of the day, this share of those that ended, and at least `FAILED_MIN` of them: more than people's own keys explain. */
export const FAILED_SHARE = 0.2;
export const FAILED_MIN = 5;
/** The file disk with less free than this share. */
export const DISK_FREE_MIN = 0.1;

export interface SiteHealth {
  /** The site day reported (`YYYY-MM-DD`), the one that just closed. */
  day: string;
  /** Today's site day is a Monday: the mail goes out whatever the numbers. */
  monday: boolean;
  replies: { ended: number; failed: number; byReason: Array<[string, number]> };
  waiting: { replies: number; mails: number };
  judge: { calls: number; limit: number } | null;
  search: { searches: number; spentMicroUsd: bigint; fuseMicroUsd: bigint } | null;
  /** Everything the site paid that day (metering/site-spend.ts), and the line of the operators' warning it reached. */
  spend: Omit<DaySpend, "day">;
  spendWarning: number | undefined;
  mailFailed: number;
  databaseBytes: number;
  storage: { used: number; limit: number };
  disk: { freeBytes: number; totalBytes: number } | null;
  newAccounts: number;
  freeMicro: bigint;
}

/** The lines that are wrong, in the mail's words (empty: nothing is). */
export function troubles(h: SiteHealth): string[] {
  const out: string[] = [];
  if (h.waiting.replies > 0) out.push("有回复排队超过 10 分钟还没开始");
  if (h.waiting.mails > 0) out.push("有邮件超过 1 小时还没发出");
  if (h.mailFailed > 0) out.push("有邮件发送失败");
  if (h.replies.failed >= FAILED_MIN && h.replies.failed >= FAILED_SHARE * h.replies.ended) out.push("失败的回复偏多");
  if (h.judge && h.judge.calls >= NEAR_LIMIT * h.judge.limit) out.push("判断模型的每日次数快用完了");
  if (h.search && h.search.spentMicroUsd * 10n >= h.search.fuseMicroUsd * BigInt(Math.round(NEAR_LIMIT * 10))) out.push("联网搜索的每日花费快到上限了");
  if (h.spendWarning) out.push(`站点的花费已达到提醒金额的 ${h.spendWarning}%`);
  if (h.storage.used >= h.storage.limit) out.push("附件空间已满");
  if (h.disk && h.disk.freeBytes < DISK_FREE_MIN * h.disk.totalBytes) out.push("存文件的磁盘快满了");
  return out;
}

const pct = (part: number, whole: number): string => (whole > 0 ? `${Math.round((100 * part) / whole)}%` : "—");
const usd = (micro: bigint): string => `$${(Number(micro) / 1_000_000).toFixed(2)}`;
const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(0)} MB`;
const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

// With a small configured quota, rounding both figures to tenths of a GB could show zero even when full.
const storageSize = (bytes: number): string => bytes >= 1024 ** 3 ? gb(bytes) : bytes >= 1024 ** 2 ? mb(bytes) : `${bytes} B`;

/** The mail (plain text, Chinese, numbers only). */
export function healthMail(h: SiteHealth): { subject: string; body: string } {
  const wrong = troubles(h);
  const reasons = h.replies.byReason.map(([why, n]) => `${why} ${n}`).join("、");
  return {
    subject: `${PRODUCT_NAME} 每日情况 ${h.day}${wrong.length > 0 ? "：有需要注意的地方" : ""}`,
    body: [
      "你好，",
      `这是 ${PRODUCT_NAME} ${h.day} 的情况（按站点时区的一天；排队是发信时的数字）。`,
      wrong.length > 0 ? `需要注意：${wrong.join("；")}。` : "一切正常，这是每周一的例行汇报。",
      "",
      `回复：结束 ${h.replies.ended} 条，失败 ${h.replies.failed} 条${reasons ? `（${reasons}）` : ""}`,
      `排队：超过 ${WAIT_REPLY_MINUTES} 分钟没开始的回复 ${h.waiting.replies} 条，超过 ${WAIT_MAIL_MINUTES} 分钟没发出的邮件 ${h.waiting.mails} 封`,
      h.judge ? `判断模型：${h.judge.calls} / ${h.judge.limit} 次（${pct(h.judge.calls, h.judge.limit)}）` : "判断模型：没有配置",
      h.search
        ? `联网搜索：${h.search.searches} 次，花费 ${usd(h.search.spentMicroUsd)} / ${usd(h.search.fuseMicroUsd)}（${pct(Number(h.search.spentMicroUsd), Number(h.search.fuseMicroUsd))}）`
        : "联网搜索：这一天没有",
      `邮件：发送失败 ${h.mailFailed} 封`,
      "推送：失败次数只记在日志里，这里看不到",
      `数据库：${mb(h.databaseBytes)}`,
      `已用存储 ${storageSize(h.storage.used)} / 上限 ${storageSize(h.storage.limit)}`,
      h.disk ? `存文件的磁盘：剩 ${gb(h.disk.freeBytes)} / 共 ${gb(h.disk.totalBytes)}（剩 ${pct(h.disk.freeBytes, h.disk.totalBytes)}）` : "存文件的磁盘：这里看不到磁盘余量",
      "备份：在托管商那里，这里看不到最近一次是什么时候",
      `新账号：${h.newAccounts} 个`,
      `站点一共${spentWords(h.spend)}。`,
      `免费额度：大家用掉 ${formatPoints(h.freeMicro)} 点`,
    ].join("\n"),
  };
}

/** The numbers of the site day before `now`'s, and the queues now. Read-only. */
export async function readHealth(q: Queryable, config: Config, now: Date): Promise<SiteHealth> {
  const tz = config.siteTimezone;
  const from = siteDayStart(now, tz, 1);
  const to = siteDayStart(now, tz, 0);
  const day = siteDay(from, tz);
  const today = siteDay(now, tz);
  const [y, m, d] = today.split("-").map(Number) as [number, number, number];
  const runs = await q.query<{ error: string | null; status: string; n: number }>(
    `select status, error, count(*)::int as n from agent_runs
      where finished_at >= $1 and finished_at < $2 and status in ('done', 'stopped', 'failed') group by status, error`,
    [from, to],
  );
  const failed = runs.rows.filter((r) => r.status === "failed");
  const byReason = failed.map((r): [string, number] => [r.error ?? "unknown", r.n]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const { rows: [w] } = await q.query<{ replies: number; mails: number }>(
    `select (select count(*)::int from agent_runs
              where status = 'queued' and producer = 'site' and greatest(created_at, coalesce(not_before, created_at)) < $1::timestamptz - make_interval(mins => $2)) as replies,
            (select count(*)::int from mail_outbox where status = 'queued' and deliver and created_at < $1::timestamptz - make_interval(mins => $3)) as mails`,
    [now, WAIT_REPLY_MINUTES, WAIT_MAIL_MINUTES],
  );
  const judgeRow = (await q.query<{ calls: number }>("select calls from judge_usage where day = $1::date", [day])).rows[0];
  const searchRow = (await q.query<{ searches: number; spent: string }>(
    "select searches, spent_micro_usd::text as spent from web_search_days where scope = $1 and day = $2::date",
    [SITE_SCOPE, day],
  )).rows[0];
  const { rows: [counts] } = await q.query<{ mail_failed: number; db_bytes: string; accounts: number; free_micro: string }>(
    `select (select count(*)::int from mail_outbox where status in ('failed', 'expired') and created_at >= $1 and created_at < $2) as mail_failed,
            pg_database_size(current_database())::text as db_bytes,
            (select count(*)::int from principals where kind = 'human' and created_at >= $1 and created_at < $2) as accounts,
            (select coalesce(sum(used_micro), 0)::text from free_usage where day = $3::date) as free_micro`,
    [from, to, day],
  );
  const spend = (await siteSpend(q, config, now, 2)).find((row) => row.day === day) ?? { microUsd: 0n, estimated: false, parts: { models: 0n, searches: 0n, pictures: 0n, judgements: 0n } };
  return {
    day,
    spend,
    spendWarning: spendWarnings(spend.microUsd, config.siteModelsWarnUsdPerDay).at(-1),
    monday: new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 1,
    replies: { ended: runs.rows.reduce((s, r) => s + r.n, 0), failed: failed.reduce((s, r) => s + r.n, 0), byReason },
    waiting: { replies: w!.replies, mails: w!.mails },
    judge: config.judge ? { calls: judgeRow?.calls ?? 0, limit: config.judge.dailyLimit } : null,
    search: searchRow ? { searches: searchRow.searches, spentMicroUsd: BigInt(searchRow.spent), fuseMicroUsd: fuseMicroUsd(config.tools.web) } : null,
    mailFailed: counts!.mail_failed,
    databaseBytes: Number(counts!.db_bytes),
    storage: { used: (await usedBytes(q)).site, limit: config.attachmentSiteQuotaBytes },
    disk: config.s3 ? null : await diskOf(config.blobDir),
    newAccounts: counts!.accounts,
    freeMicro: BigInt(counts!.free_micro),
  };
}

/** The free and total bytes of the volume the files are kept on; null when it cannot be read. */
async function diskOf(dir: string): Promise<{ freeBytes: number; totalBytes: number } | null> {
  try {
    const s = await statfs(dir);
    return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
  } catch {
    return null;
  }
}

/** The site day already asked about in this process (see above). */
let checked: string | null = null;

/**
 * The sweep's step (app.ts `changeSweep`, with the back office only): once a site day, reads the numbers and, when something is wrong or
 * today is a Monday, writes one `site_health` mail to every active owner — unless the day's went out already (another process, or before a
 * restart). Returns how many mails were written. Nothing of the numbers is logged but the count of troubles.
 */
export async function mailSiteHealth(db: Db, config: Config, policy: MailPolicy, log: { info: (o: object, m: string) => void }, now = new Date()): Promise<number> {
  const today = siteDay(now, config.siteTimezone);
  if (checked === today) return 0;
  const health = await readHealth(db, config, now);
  const wrong = troubles(health);
  // (Marked only once the step got through: a failure is asked again at the next sweep.)
  if (wrong.length === 0 && !health.monday) {
    checked = today;
    return 0;
  }
  const mail = healthMail(health);
  const written = await db.tx(async (t) => {
    // One mail a site day, whichever process gets here first (the lock), whatever was sent before a restart (the outbox).
    await t.query("select pg_advisory_xact_lock(hashtextextended('site_health', 0))");
    const sent = await t.query("select 1 from mail_outbox where kind = 'site_health' and created_at >= $1 limit 1", [siteDayStart(now, config.siteTimezone, 0)]);
    if ((sent.rowCount ?? 0) > 0) return 0;
    return mailOwners(t, "site_health", mail, { ...policy, day: today });
  });
  checked = today;
  log.info({ metric: "site_health", troubles: wrong.length, mails: written }, "the daily health mail was considered");
  return written;
}

/** For tests: forget the day asked about, as a new process would. */
export function forgetHealthCheck(): void {
  checked = null;
}
