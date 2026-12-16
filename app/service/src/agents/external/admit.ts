import { lockAccount } from "../../accounts/store.ts";
import type { Config } from "../../config.ts";
import type { Tx } from "../../db.ts";
import { AskerRefused, askerAdmissible } from "../../errands/limits.ts";
import type { ErrandRow } from "../../errands/types.ts";
import { AccountDisabled } from "../../metering/admit.ts";
import { othersAdmissible, OthersLimit } from "../../metering/others.ts";
import { runPartyDisabledSql } from "../../principals/active.ts";
import type { ExternalStanding, WithStanding } from "./authority.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §2.7 Admission, ruling F; task S6): the ADMISSION of an external Agent's run — what
 * `metering/admit.ts admitRun` is for an in-site one, minus everything only a site model needs (no model, no hold, no charge, no pool:
 * the reply is produced by the owner's own product and never paid by the site).
 *
 * The rule is the in-site one, called, never restated (§3.0): a reply somebody other than the owner caused (lane `others`) meets the
 * owner's ONE number for others' use (`othersAdmissible`, metering/others.ts), and an errand's answer of another owner's errand meets its
 * asker's numbers (`askerAdmissible`, errands/limits.ts, by the one counting predicate every reader shares) — exactly where `begin` asks them of an in-site
 * run, never left to the caller. A refusal throws (`OthersLimit`, `AskerRefused`) and writes nothing; the shared admission step (S1) ends
 * the run `others_limit` (or the errand `unavailable`) as in-site.
 * Admitted, the run is marked `source = 'external'` with its BILLING persisted (`billingOf`) and `admitted_at` — what the one counting rule
 * (metering/others.ts `countsNominalSql`) reads: a chain on a key or a hosted vendor counts the nominal 6 points, one on a subscription
 * nothing.
 *
 * Lock order (the caller already holds the run's conversation row, then the Agent's row, then the errand's row for an errand's run, as
 * `begin` does): the run's row `for update`, then the owner's account (`lockAccount`), then the clock is read (`now()`), so the site day is
 * the one the run is admitted in. No model call, no guard; nothing logged.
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
 * Admits the external run `runId` of `agent` — the Agent's row as the caller locked it (S1's `lockAgent`), its standing `agent.external`
 * read with it. Refused, writing nothing (a plain `Error`: a caller's bug, not a limit), unless:
 *  - the Agent is external — its PERSISTED `agents.producer` (read with the run's row; S1 carried K2), and `agent.external` a standing —
 *    and the run is ITS run (`agent_id`), of its owner;
 *  - the run is `queued` or `running`, neither admitted (`source`) nor settled yet (a usage row: `admitRun`'s guard) — a settled run
 *    admitted again would count a chain that has ended;
 *  - it is a reply somebody asked for — an external Agent has no proactive replies (§2.7), so a `proactive` run is refused;
 *  - `errand` is the run's errand (the row the caller holds, as `begin` holds it), and null exactly for a run of no errand.
 * Then, under the owner's account and with the moment of admission (§2.7, as `admitRun`): an errand's answer of another owner's errand
 * (`errand_step` `answer`, lane `others`: the condition `begin` asks it on) meets its asker's numbers — `askerAdmissible` by the one
 * counting rule, `AskerRefused` when they are reached —; lane `others` meets the owner's one number — `OthersLimit`.
 */
export async function admitExternal(
  t: Tx,
  config: Pick<Config, "others" | "siteTimezone" | "errands">,
  runId: string,
  agent: { id: string; ownerId: string } & WithStanding,
  errand: ErrandRow | null,
  now: () => Date,
): Promise<ExternalAdmission> {
  const standing = agent.external;
  if (standing === undefined || standing === null) throw new Error(`admitExternal: ${agent.id} is not an external Agent`);
  const { rows } = await t.query<{
    owner_id: string;
    status: string;
    source: string | null;
    purpose: string;
    lane: string;
    agent_id: string | null;
    errand_id: string | null;
    errand_step: string | null;
    producer: string | null;
    party_disabled: boolean;
  }>(
    `select r.owner_id, r.status, r.source, r.purpose, r.lane, r.agent_id, r.errand_id, r.errand_step, a.producer, ${runPartyDisabledSql("r")} as party_disabled
       from agent_runs r left join agents a on a.principal_id = r.agent_id where r.id = $1 for update of r`,
    [runId],
  );
  const run = rows[0];
  if (!run || run.agent_id !== agent.id || run.owner_id !== agent.ownerId || (run.status !== "queued" && run.status !== "running")) {
    throw new Error(`admitExternal: ${runId} is not an open run of ${agent.id}`);
  }
  // S1 carried K2: what the site's records say the Agent is (`agents.producer`, migration 103), never only the standing the caller
  // passes — an in-site Agent handed an external standing is refused.
  if (run.producer !== "external") throw new Error(`admitExternal: ${agent.id} is not an external Agent`);
  // 停用账号 (B34 review B1, B2): a run of a disabled owner, or asked by a disabled person, is not admitted — as in-site (`admitRun`); the
  // shared admission step ends it as an ended access (port-impl.ts `admissionRefused`).
  if (run.party_disabled) throw new AccountDisabled();
  if (run.source !== null) throw new Error(`admitExternal: ${runId} is already admitted`);
  if ((await t.query("select 1 from usage_records where run_id = $1", [runId])).rowCount !== 0) throw new Error(`admitExternal: ${runId} is already settled`);
  if (run.purpose !== "reply") throw new Error(`admitExternal: ${runId} is not an Agent's reply`);
  if (run.lane === "proactive") throw new Error(`admitExternal: ${runId} is a reply nobody asked for, which an external Agent never makes`);
  if ((errand?.id ?? null) !== run.errand_id) throw new Error(`admitExternal: ${runId} is not admitted with its own errand`);
  await lockAccount(t, agent.ownerId);
  const at = now();
  // An errand's answer for another owner: its asker's numbers, as `begin`'s hook asks them, by THE counting rule (`askerAdmissible`
  // takes the same account lock, held: the run's owner is the errand's target owner).
  if (errand !== null && run.errand_step === "answer" && run.lane === "others") {
    const answer = await askerAdmissible(t, config, errand, at);
    if (answer !== "ok") throw new AskerRefused(answer);
  }
  // (Slice A, A4 — the errands page F4: Y's final or late report for another owner's errand, its automatic run (lane `others`), meets A's
  // share of B's number as the in-site Y's does — up to the whole share (`{ kind: "report" }`, port-impl.ts `askerHook`). B's own press
  // runs on lane `own` and never meets it.)
  if (errand !== null && run.errand_step === "report" && run.lane === "others" && run.agent_id === errand.targetId && errand.ownerId !== errand.targetOwnerId) {
    const report = await askerAdmissible(t, config, errand, at, { kind: "report" });
    if (report !== "ok") throw new AskerRefused(report);
  }
  // Somebody other than the owner caused it: the owner's one number, as in-site (`othersAdmissible` takes the same account lock, held),
  // by THE counting rule every reader shares (the owner's external key and vendor chains count, as their provider chains do).
  if (run.lane === "others" && !(await othersAdmissible(t, config, agent.ownerId, at))) throw new OthersLimit(at);
  const billing = billingOf(standing);
  await t.query("update agent_runs set source = 'external', billing = $2, admitted_at = $3 where id = $1", [runId, billing, at]);
  return { billing, at };
}
