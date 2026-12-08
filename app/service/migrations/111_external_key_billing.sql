-- Up Migration
-- External Agents, Claude Code on the owner's own API key (docs/design/2026-12-08-external-key-billing.md D5, D6; task K1):
--  - `external_connections.check_failed` also keeps `key_refused`: Anthropic did not accept the key the computer's window holds (wrong, or
--    no credit left) — kept for the owner's card from that run's end until a result clears it, as `self_check_failed` is (migration 108);
--  - `agent_runs.external_cost_micro`: what the owner's own product reported an external run cost (its `total_cost_usd`, in micro-points at
--    the site's conversion: one point is $0.001 of list price) — what the one counting rule counts for a chain on a key when it is more than
--    the nominal (metering/others.ts `chainsCountSql`). Written by the hub once the run ended (src/agents/external/hub.ts), on an external
--    run only; null: nothing reported (a subscription's run, a connector that does not say, a run that never launched);
--  - `agent_runs.external_launch` and `external_budget_micro`: who the run was offered to be paid by (`key` / `subscription` / `owner`, D2)
--    and, for a key run, its budget in micro-points (D5) — written with each offer, read at its end: only an `owner` run's billing follows
--    the payer its launch reported (F4), and a reported cost is never counted above the run's own budget (F3).
--
-- Depends on 103 (`agent_runs.producer`), 102 (`agent_runs.source`) and 108 (`check_failed`). Nothing else changes.
alter table external_connections drop constraint if exists external_connections_check_failed_check;
alter table external_connections
  add constraint external_connections_check_failed_check check (check_failed in ('self_check_failed', 'key_refused'));

alter table agent_runs
  add column external_cost_micro bigint,
  add column external_launch text,
  add column external_budget_micro bigint;
alter table agent_runs
  add constraint agent_runs_external_cost check (external_cost_micro is null or (external_cost_micro >= 0 and source is not distinct from 'external')),
  add constraint agent_runs_external_launch check (
    (external_launch is null or (external_launch in ('key', 'subscription', 'owner') and producer = 'external'))
    and (external_budget_micro is null or (external_budget_micro > 0 and external_launch = 'key')));

-- Down Migration
-- (What external runs on a key reported they cost, who each was offered to be paid by and its budget are lost: each of their chains counts the
-- nominal 6 points again, as before 111, and a run offered before the Down ends with its billing as admitted. A computer
-- whose key Anthropic refused reads 可回复 again on its owner's card until its next run.)
alter table agent_runs drop constraint agent_runs_external_launch;
alter table agent_runs drop constraint agent_runs_external_cost;
alter table agent_runs drop column external_budget_micro, drop column external_launch, drop column external_cost_micro;
update external_connections set check_failed = null where check_failed = 'key_refused';
alter table external_connections drop constraint if exists external_connections_check_failed_check;
alter table external_connections
  add constraint external_connections_check_failed_check check (check_failed in ('self_check_failed'));
