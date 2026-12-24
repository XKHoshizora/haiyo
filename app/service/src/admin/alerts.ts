import { TRIAL_LINES } from "../../../shared/admin-copy.mjs";
import { addDays, siteDay } from "../accounts/store.ts";
import type { MailPolicy } from "../auth/mailer.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { siteSpend, spendWarnings } from "../metering/site-spend.ts";
import type { ModelErrorCode } from "../models/gateway.ts";
import type { JudgeFailure } from "../judge/client.ts";
import type { JudgeWatch } from "../judge/watch.ts";
import { siteModelSlot } from "../site-keys.ts";
import { OTHER_VENDOR, vendorName, vendorOfHost } from "../site-vendors.ts";
import { judgeAlertMail, modelAlertMail, spendAlertMail, vendorAlertMail } from "./mail.ts";
import { mailOwners } from "./owners.ts";

/**
 * The gateway's ModelErrorCode set: the failures that are the model's side. A stop, a person's limits and the worker's own deadline are
 * not evidence against the provider. A reply that never reached a model (no key: `model_gone`, with no model recorded on the run) is not
 * counted: the page shows a missing key, and clearing one mails its own notice. Content its vendor refused is counted by people (`REFUSALS`).
 */
export const MODEL_FAILURES = {
  provider_rejected: TRIAL_LINES.key_refused,
  provider_unpaid: TRIAL_LINES.unpaid,
  provider_unavailable: TRIAL_LINES.unreachable,
  address_not_allowed: TRIAL_LINES.address_refused,
  model_refused: TRIAL_LINES.model_refused,
  thinking_exhausted: "模型把可用的篇幅都用在了思考上，没能给出回答",
} satisfies Record<Exclude<ModelErrorCode, "content_refused" | "answer_refused">, string>;

/** Content the vendor refused, sent or written: one person's matter, until it meets several (`mailModelAlerts`). */
const REFUSALS: readonly ModelErrorCode[] = ["content_refused", "answer_refused"];
/** From how many it is no longer chance: failed replies of a model in a row, or people its vendor refused. */
const ALERT_FROM = 3;

/**
 * Mails the operators, once a site day for each site model, when nothing on it has succeeded for a quarter of an hour and either its last
 * replies failed by the model's side, or its vendor refused what several people sent: a filter gone wrong meets everybody. People are
 * counted by whose calls they were, and no more of them than places: one line in a group can have everyone's calls there refused.
 *
 * A vendor that refuses every call for the site's key or its account is told once for all its models, and not again until it has
 * answered (models/site-rest.ts `refusals`): when its models' replies fail so, and also when nobody's does, as a stand-in answers them.
 */
export async function mailModelAlerts(q: Queryable, config: Config, policy: MailPolicy, now?: Date): Promise<number> {
  // Use the clock that writes finished_at for both ends of the window and for the notice's day. A failed reply whose automatic retry
  // was answered (by a stand-in, or by the model itself a moment later) or is still on its way failed nobody, and is not counted.
  const { rows } = await q.query<{ id: string; observed_at: Date; failed: number; reason: keyof typeof MODEL_FAILURES; refused: number; people: number }>(
    `select * from (select r.model as id, observed_at, bool_or(r.status = 'done') as answered,
            count(*) filter (where r.error = any($2::text[]))::int as failed,
            mode() within group (order by r.error) filter (where r.error = any($2::text[])) as reason,
            count(*) filter (where r.error = any($3::text[]))::int as refused,
            least(count(distinct coalesce(r.caller_id, r.owner_id)) filter (where r.error = any($3::text[])),
                  count(distinct coalesce(r.conversation_id, r.id)) filter (where r.error = any($3::text[])))::int as people
       from agent_runs r cross join (select coalesce($1::timestamptz, now()) as observed_at) sweep
      where r.finished_at > observed_at - interval '15 minutes' and r.finished_at <= observed_at
        and r.source = 'site' and r.model is not null
        and (r.status = 'done' or (r.status = 'failed' and r.error = any($2::text[] || $3::text[])
             and not exists (select 1 from agent_runs n where n.retry_of = r.id and n.status <> 'failed')))
      group by 1, observed_at) m where not answered and (failed >= $4 or people >= $4)`,
    [now ?? null, Object.keys(MODEL_FAILURES), REFUSALS, ALERT_FROM],
  );
  let written = 0;
  const refusals = config.siteRest?.refusals;
  const refusing = new Set(refusals?.down(now?.getTime()).map((s) => s.key));
  for (const { id, failed, reason, refused, people, observed_at } of rows) {
    const model = config.siteModels.find((m) => m.id === id);
    const slot = model && siteModelSlot(model);
    if (slot && failed >= ALERT_FROM && (reason === "provider_rejected" || reason === "provider_unpaid") && (refusals?.get(slot)?.failures ?? 0) >= ALERT_FROM) {
      refusing.add(slot);
      continue;
    }
    const day = siteDay(observed_at, config.siteTimezone);
    const mail = failed >= ALERT_FROM
      ? modelAlertMail(id, failed, MODEL_FAILURES[reason])
      : modelAlertMail(id, refused, `对方以内容为由，拒绝了 ${people} 个人，多半是对方的内容过滤出了问题，不是谁写了什么`);
    written += await mailOwners(q, "site_alert", mail, { ...policy, day }, `model:${id}:${day}`);
  }
  for (const slot of refusing) {
    const models = config.siteModels.filter((m) => siteModelSlot(m) === slot);
    if (!models[0]) continue;
    const { failures, reason, since } = refusals!.get(slot)!;
    const vendor = vendorOfHost(models[0].baseUrl);
    const mail = vendorAlertMail(vendor === OTHER_VENDOR ? new URL(models[0].baseUrl).host : vendorName(vendor), failures, MODEL_FAILURES[reason], models.map((m) => m.id));
    // By the moment it began: however many days it lasts it is one notice, and the next one, on the same day too, is another.
    written += await mailOwners(q, "site_alert", mail, { ...policy, day: siteDay(now ?? new Date(), config.siteTimezone) }, `vendor:${slot}:${new Date(since).toISOString()}`);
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
