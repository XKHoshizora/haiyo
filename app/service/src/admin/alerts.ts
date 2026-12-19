import { TRIAL_LINES } from "../../../shared/admin-copy.mjs";
import { siteDay } from "../accounts/store.ts";
import type { MailPolicy } from "../auth/mailer.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { siteModelSpend, spendWarnings } from "../metering/site-spend.ts";
import type { ModelErrorCode } from "../models/gateway.ts";
import { modelAlertMail, spendAlertMail } from "./mail.ts";
import { mailOwners } from "./owners.ts";

/**
 * The gateway's ModelErrorCode set: the failures that are the model's side. A stop, a person's limits and the worker's own deadline are
 * not evidence against the provider. A reply that never reached a model (no key: `model_gone`, with no model recorded on the run) is not
 * counted: the page shows a missing key, and clearing one mails its own notice.
 */
export const MODEL_FAILURES = {
  provider_rejected: TRIAL_LINES.key_refused,
  provider_unavailable: TRIAL_LINES.unreachable,
  address_not_allowed: TRIAL_LINES.address_refused,
  model_refused: TRIAL_LINES.model_refused,
  thinking_exhausted: "模型把可用的篇幅都用在了思考上，没能给出回答",
} satisfies Record<ModelErrorCode, string>;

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

/** The log's watcher can stop at 100%. Mail still retries a failed write on the next sweep. */
export async function mailSpendAlert(q: Queryable, config: Config, policy: MailPolicy, now = new Date()): Promise<number> {
  const amount = config.siteModelsWarnUsdPerDay;
  if (amount === null) return 0;
  const day = siteDay(now, config.siteTimezone);
  const spent = (await siteModelSpend(q, config, now)).find(d => d.day === day);
  if (!spent) return 0;
  const share = spendWarnings(spent.microUsd, amount).at(-1);
  if (share === undefined) return 0;
  return mailOwners(q, "site_alert", spendAlertMail(share, amount, spent), { ...policy, day }, `spend:${day}:${share}`);
}
