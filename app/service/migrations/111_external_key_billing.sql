-- Up Migration
-- External Agents, Claude Code on the owner's own API key (docs/design/2026-12-08-external-key-billing.md D5, D6; task K1):
--  - `external_connections.check_failed` also keeps `key_refused`: Anthropic did not accept the key the computer's window holds (wrong, or
--    no credit left) — kept for the owner's card from that run's end until a result clears it, as `self_check_failed` is (migration 108);
--  - `agent_runs.external_cost_micro`: what the owner's own product reported an external run cost (its `total_cost_usd`, in micro-points at
--    the site's conversion: one point is $0.001 of list price) — what the one counting rule counts for a chain on a key when it is more than
--    the nominal (metering/others.ts `chainsCountSql`). Written by the hub once the run ended (src/agents/external/hub.ts), on an external
--    run only; null: nothing reported (a subscription's run, a connector that does not say, a run that never launched).
--
-- Depends on 103 (`agent_runs.producer`), 102 (`agent_runs.source`) and 108 (`check_failed`). Nothing else changes.
alter table external_connections drop constraint if exists external_connections_check_failed_check;
alter table external_connections
  add constraint external_connections_check_failed_check check (check_failed in ('self_check_failed', 'key_refused'));

alter table agent_runs add column external_cost_micro bigint;
alter table agent_runs
  add constraint agent_runs_external_cost check (external_cost_micro is null or (external_cost_micro >= 0 and source is not distinct from 'external'));

-- Down Migration
-- (What external runs on a key reported they cost is lost: each of their chains counts the nominal 6 points again, as before 111. A computer
-- whose key Anthropic refused reads 可回复 again on its owner's card until its next run.)
alter table agent_runs drop constraint agent_runs_external_cost;
alter table agent_runs drop column external_cost_micro;
update external_connections set check_failed = null where check_failed = 'key_refused';
alter table external_connections drop constraint if exists external_connections_check_failed_check;
alter table external_connections
  add constraint external_connections_check_failed_check check (check_failed in ('self_check_failed'));
