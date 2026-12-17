-- Up Migration
-- A takeover's upstream tariff must survive a restart or another publication before settlement.
-- Both tariffs are in micro-points per token. Only a difference in model cost needs its own total.
alter table agent_runs add column site_price jsonb;
alter table usage_records add column site_cost_micro_points bigint check (site_cost_micro_points >= 0);

-- Down Migration
alter table usage_records drop column site_cost_micro_points;
alter table agent_runs drop column site_price;
