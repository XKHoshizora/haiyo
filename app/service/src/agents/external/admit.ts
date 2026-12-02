import { lockAccount } from "../../accounts/store.ts";
import type { Config } from "../../config.ts";
import type { Tx } from "../../db.ts";
import { othersAdmissible, OthersLimit } from "../../metering/others.ts";
import type { ExternalStanding } from "./authority.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §2.7 Admission, ruling F; task S6): the ADMISSION of an external Agent's run — what
 * `metering/admit.ts admitRun` is for an in-site one, minus everything only a site model needs (no model, no hold, no charge, no pool:
 * the reply is produced by the owner's own product and never paid by the site).
 *
 * The rule is the in-site one, called, never restated (§3.0): a reply somebody other than the owner caused (lane `others`) meets the
 * owner's ONE number for others' use (`othersAdmissible`, metering/others.ts), and an errand's answer meets its asker's numbers through the
 * caller's `hook` (`askerAdmissible`, errands/limits.ts, asked with `{ counting: "all" }`) — exactly as `admitRun` asks them. A refusal throws (`OthersLimit`, or the hook's
 * own error: port-impl's `AskerRefused`) and writes nothing; the shared admission step (S1) ends the run `others_limit` as in-site.
 * Admitted, the run is marked `source = 'external'` with its BILLING persisted (`billingOf`) and `admitted_at` — what the one counting rule
 * (metering/others.ts `countsNominalSql`) reads: a chain on a key or a hosted vendor counts the nominal 6 points, one on a subscription
 * nothing.
 *
 * Lock order (the caller already holds the run's conversation row, then the Agent's row, as `begin` does): the run's row `for update`,
 * then the owner's account (`lockAccount`), then the clock is read (`now()`), so the site day is the one the run is admitted in. No model
 * call, no guard; nothing logged.
 */

/** What pays the product for a run (`agent_runs.billing`). */
export type Billing = ExternalStanding["billing"];

/**
 * The billing a run is admitted on (§2.3 Billing verified, §2.7): `vendor` for a hosted assistant (the vendor pays); else what the latest
 * self-check saw once it has a reading (`key` or `subscription`: what the product actually logs in with); else, before any reading, the
 * billing the owner declared.
 */
export function billingOf(s: ExternalStanding): Billing {
  if (s.hosted) return "vendor";
  return s.billingSeen === "unknown" ? s.billing : s.billingSeen;
}

export interface ExternalAdmission {
  billing: Billing;
  /** The moment of admission (read under the owner's account lock). */
  at: Date;
}

/**
 * Admits the external run `runId` of `ownerId` under `standing` (the Agent's, read with its row): the run must be the owner's, `queued`
 * or `running`, not admitted yet, and a reply somebody asked for — an external Agent has no proactive replies (§2.7), so a `proactive` run
 * is refused. `hook`: what else the run is held to, asked with the moment of admission before the owner's number (an errand answer's
 * `askerAdmissible`), throwing to refuse. Throws `OthersLimit` when lane `others` finds the owner's number reached; writes nothing on any
 * refusal.
 */
export async function admitExternal(
  t: Tx,
  config: Pick<Config, "others" | "siteTimezone">,
  runId: string,
  ownerId: string,
  standing: ExternalStanding,
  now: () => Date,
  hook?: (at: Date) => Promise<void>,
): Promise<ExternalAdmission> {
  const { rows } = await t.query<{ owner_id: string; status: string; source: string | null; purpose: string; lane: string; agent_id: string | null }>(
    "select owner_id, status, source, purpose, lane, agent_id from agent_runs where id = $1 for update",
    [runId],
  );
  const run = rows[0];
  if (!run || run.owner_id !== ownerId || (run.status !== "queued" && run.status !== "running")) {
    throw new Error(`admitExternal: ${runId} is not an open run of ${ownerId}`);
  }
  if (run.source !== null) throw new Error(`admitExternal: ${runId} is already admitted`);
  if (run.purpose !== "reply" || run.agent_id === null) throw new Error(`admitExternal: ${runId} is not an Agent's reply`);
  if (run.lane === "proactive") throw new Error(`admitExternal: ${runId} is a reply nobody asked for, which an external Agent never makes`);
  await lockAccount(t, ownerId);
  const at = now();
  if (hook) await hook(at);
  // Somebody other than the owner caused it: the owner's one number, as in-site (`othersAdmissible` takes the same account lock, held),
  // by THE counting rule (`all`: the owner's external key and vendor chains count too).
  if (run.lane === "others" && !(await othersAdmissible(t, config, ownerId, at, "all"))) throw new OthersLimit();
  const billing = billingOf(standing);
  await t.query("update agent_runs set source = 'external', billing = $2, admitted_at = $3 where id = $1", [runId, billing, at]);
  return { billing, at };
}
