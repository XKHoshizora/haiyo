import { TRIAL_LINES } from "../../../shared/admin-copy.mjs";
import { addDays, siteDay } from "../accounts/store.ts";
import type { MailPolicy } from "../auth/mailer.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { siteSpend, spendWarnings } from "../metering/site-spend.ts";
import type { ModelErrorCode } from "../models/gateway.ts";
import type { JudgeFailure } from "../judge/client.ts";
import type { JudgeWatch } from "../judge/watch.ts";
import { judgeAlertMail, modelAlertMail, spendAlertMail } from "./mail.ts";
import { mailOwners } from "./owners.ts";

/**
 * The gateway's ModelErrorCode set: the failures that are the model's side. A stop, a person's limits and the worker's own deadline are
 * not evidence against the provider. A reply that never reached a model (no key: `model_gone`, with no model recorded on the run) is not
 * counted: the page shows a missing key, and clearing one mails its own notice. Nor is content its vendor refused: the model is well.
 */
export const MODEL_FAILURES = {
  provider_rejected: TRIAL_LINES.key_refused,
  provider_unpaid: TRIAL_LINES.unpaid,
  provider_unavailable: TRIAL_LINES.unreachable,
  address_not_allowed: TRIAL_LINES.address_refused,
  model_refused: TRIAL_LINES.model_refused,
  thinking_exhausted: "模型把可用的篇幅都用在了思考上，没能给出回答",
} satisfies Record<Exclude<ModelErrorCode, "content_refused" | "answer_refused">, string>;

export async function mailModelAlerts(q: Queryable, config: Config, policy: MailPolicy, now?: Date): Promise<number> {
  // Use the clock that writes finished_at for both ends of the window and for the notice's day. A failed reply whose automatic retry
  // was answered (by a stand-in, or by the model itself a moment later) or is still on its way failed nobody, and is not counted.
  const { rows } = await q.query<{ id: string; observed_at: Date; failed: number; reason: keyof typeof MODEL_FAILURES }>(
    `select r.model as id, observed_at, count(*)::int as failed, mode() within group (order by r.error) as reason
       from agent_runs r cross join (select coalesce($1::timestamptz, now()) as observed_at) sweep
      where r.finished_at > observed_at - interval '15 minutes' and r.finished_at <= observed_at
        and r.source = 'site' and r.model is not null
        and (r.status = 'done' or (r.status = 'failed' and r.error = any($2::text[])
             and not exists (select 1 from agent_runs n where n.retry_of = r.id and n.status <> 'failed')))
      group by 1, observed_at having count(*) >= 3 and not bool_or(r.status = 'done')`,
    [now ?? null, Object.keys(MODEL_FAILURES)],
  );
  let written = 0;
  for (const { id, failed, reason, observed_at } of rows) {
    const day = siteDay(observed_at, config.siteTimezone);
    written += await mailOwners(q, "site_alert", modelAlertMail(id, failed, MODEL_FAILURES[reason]), { ...policy, day }, `model:${id}:${day}`);
  }
  return written;
}

/** Why a channel of the judgement model gave no answer, in the mail's words. */
const JUDGE_FAILURES = {
  auth: "对方不认这个密钥",
  unpaid: "账户余额不足，需要充值",
  status: "对方返回了错误",
  timeout: "等不到回答",
  oversize: "对方的回答不合规格",
  shape: "对方的回答不合规格",
  network: "连不上",
  busy: "正忙",
  key_unset: "还没有密钥",
} satisfies Record<JudgeFailure, string>;

/**
 * Tells the operators that channels of the judgement model have stopped answering (judge/watch.ts), once a site day for "some" and once
 * for "none left": without it group talk and memory's sorting stop in silence, as nobody's reply fails.
 */
export async function mailJudgeAlert(q: Queryable, config: Config, watch: Pick<JudgeWatch, "down" | "someLeft">, policy: MailPolicy, now = new Date()): Promise<number> {
  const channels = config.judge?.channels ?? [];
  const down = watch.down(now.getTime()).flatMap(({ channel, reason }) => (channels[channel] ? [{ host: new URL(channels[channel].url).host, reason: JUDGE_FAILURES[reason] }] : []));
  if (down.length === 0) return 0;
  const day = siteDay(now, config.siteTimezone);
  const none = !watch.someLeft(channels.length, now.getTime());
  return mailOwners(q, "site_alert", judgeAlertMail(down, none), { ...policy, day }, `judge:${none ? "none" : "some"}:${day}`);
}

// Read the closed day on the first sweep after midnight or a restart. Only a successful sweep can skip it next time.
// Notice keys still decide whether to mail, even when two processes check the same day.
const checkedThrough = new WeakMap<Queryable, string>();

export async function mailSpendAlert(q: Queryable, config: Config, policy: MailPolicy, now = new Date()): Promise<number> {
  const amount = config.siteModelsWarnUsdPerDay;
  if (amount === null) return 0;
  const day = siteDay(now, config.siteTimezone);
  const yesterday = addDays(day, -1);
  const days = checkedThrough.get(q) === yesterday ? 1 : 2;
  const totals = await siteSpend(q, config, now, days);
  let written = 0;
  for (const spent of totals) {
    if (spent.day !== day && spent.day !== yesterday) continue;
    const share = spendWarnings(spent.microUsd, amount).at(-1);
    if (share === undefined) continue;
    const mail = spendAlertMail(share, amount, spent, spent.day === day ? undefined : spent.day);
    written += await mailOwners(q, "site_alert", mail, { ...policy, day }, `spend:${spent.day}:${share}`);
  }
  checkedThrough.set(q, yesterday);
  return written;
}
