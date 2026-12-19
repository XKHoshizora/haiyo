import { TRIAL_LINES } from "../../../shared/admin-copy.mjs";
import { siteDay } from "../accounts/store.ts";
import type { MailPolicy } from "../auth/mailer.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { siteModelSpend, spendWarnings } from "../metering/site-spend.ts";
import type { ModelErrorCode } from "../models/gateway.ts";
import { siteKey, siteModelSlot } from "../site-keys.ts";
import { destination } from "../site-takeovers.ts";
import { modelAlertMail, spendAlertMail } from "./mail.ts";
import { mailOwners } from "./owners.ts";

/**
 * The gateway's complete ModelErrorCode set, plus model_gone for a missing site key before admission.
 * A stop, a person's limits and the worker's own deadline are not evidence against the provider.
 */
export const MODEL_FAILURES = {
  provider_rejected: TRIAL_LINES.key_refused,
  provider_unavailable: TRIAL_LINES.unreachable,
  address_not_allowed: TRIAL_LINES.address_refused,
  model_refused: TRIAL_LINES.model_refused,
  thinking_exhausted: "模型把可用的篇幅都用在了思考上，没能给出回答",
  model_gone: TRIAL_LINES.no_key,
} satisfies Record<ModelErrorCode | "model_gone", string>;

export async function mailModelAlerts(q: Queryable, config: Config, policy: MailPolicy, now?: Date): Promise<number> {
  // admitRun stores the called site id in model. With no key, resolution ends earlier (model_gone, no
  // source or model). Use the Agent's current choice only if its permanent destination still lacks a key.
  const missing: Record<string, string> = {};
  for (const choice of config.siteModels) {
    const site = destination(config.siteModels, choice, choice.instead) ?? choice;
    if (siteKey(config, siteModelSlot(site)) === null) missing[choice.id] = site.id;
  }
  // Use the clock that writes finished_at for both ends of the window and for the notice's day.
  const { rows } = await q.query<{ id: string; observed_at: Date; failed: number; reason: keyof typeof MODEL_FAILURES }>(
    `select coalesce(r.model, $3::jsonb ->> a.site_model_id) as id, observed_at, count(*)::int as failed,
            mode() within group (order by r.error) as reason
       from agent_runs r left join agents a on r.source is null and a.principal_id = r.agent_id
      cross join (select coalesce($1::timestamptz, now()) as observed_at) sweep
      where r.finished_at > observed_at - interval '15 minutes' and r.finished_at <= observed_at
        and (r.source = 'site' or (r.source is null and r.error = 'model_gone'
             and a.model_source = 'site' and $3::jsonb ? a.site_model_id))
        and (r.status = 'done' or (r.status = 'failed' and r.error = any($2::text[])))
      group by 1, observed_at having count(*) >= 3 and not bool_or(r.status = 'done')`,
    [now ?? null, Object.keys(MODEL_FAILURES), missing],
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
