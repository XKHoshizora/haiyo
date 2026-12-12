-- Up Migration
-- Owner's ruling 2026-12-13: while anything is left of a person's points the next spend goes through. A web search may now be held
-- for less than its price (the last of the pots: `web_micro`), while `web_charge_micro` stays its charge as recorded (the price, then
-- the actual) — so the charge may be above what is held; settlement charges the lesser and forgives the rest.
-- `usage_records.web_charged_micro`: what the record's searches were charged of `free_micro + balance_micro` (null: a record written
-- before this, read by the old formula).
alter table agent_runs drop constraint agent_runs_web_charge;
alter table agent_runs add constraint agent_runs_web_charge check (web_charge_micro >= 0);
alter table usage_records add column web_charged_micro bigint check (web_charged_micro >= 0);

-- Down Migration
alter table usage_records drop column web_charged_micro;
alter table agent_runs drop constraint agent_runs_web_charge;
update agent_runs set web_charge_micro = web_micro where web_charge_micro > web_micro;
alter table agent_runs add constraint agent_runs_web_charge check (web_charge_micro >= 0 and web_charge_micro <= web_micro);
