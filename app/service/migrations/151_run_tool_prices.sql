-- Up Migration
-- 每日额度 (docs/design/2026-12-16-free-allowance.md §4; src/site-numbers.ts): the back office may change what one web search and one
-- picture cost their owner. A reply keeps the prices it started with, as it keeps its model's (migration 124): admission writes the
-- two prices in effect on the run (metering/admit.ts `admitRun`), and the reply's searches and its picture are charged at them.
--  - `agent_runs.search_price_micro`: what each web search of the run costs, in micro-points;
--  - `agent_runs.picture_price_micro`: what its picture costs, in micro-points; null while the site prices no picture.
-- Null on every run admitted before this migration: those are charged at the price in effect when they search or draw, as before.
-- No existing row changes.
alter table agent_runs
  add column search_price_micro bigint check (search_price_micro is null or search_price_micro >= 0),
  add column picture_price_micro bigint check (picture_price_micro is null or picture_price_micro >= 0);

-- Down Migration
-- The runs forget the prices they were admitted at: one still running is charged for a later search or picture at the price in effect
-- then. No other row changes.
alter table agent_runs drop column picture_price_micro, drop column search_price_micro;
