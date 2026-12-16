-- Up Migration
-- 每日额度 (docs/design/2026-12-16-free-allowance.md §4; src/site-numbers.ts): the back office may change what one web search and one
-- picture cost their owner, and the free points a day. A reply keeps what it started with, as it keeps its model's prices (migration
-- 124): admission writes on the run, in the statement that admits it (metering/admit.ts `admitRun`):
--  - `agent_runs.search_price_micro`: what each web search of the run costs, in micro-points;
--  - `agent_runs.picture_price_micro`: what its picture costs, in micro-points; null while the site prices no picture;
--  - `agent_runs.free_daily_micro`: the free allowance of the site day it was admitted on, in micro-points. What it was promised under
--    that allowance stays covered by it when it settles (or its picture is captured) on a later day with a smaller one
--    (metering/wallet.ts `lockPots`): lowering the amount never turns a promise into a debt.
-- Null on every run admitted before this migration: those are charged at the prices in effect when they search or draw, and settle on
-- the allowance of the day they settle, as before. No existing row changes.
alter table agent_runs
  add column search_price_micro bigint check (search_price_micro is null or search_price_micro >= 0),
  add column picture_price_micro bigint check (picture_price_micro is null or picture_price_micro >= 0),
  add column free_daily_micro bigint check (free_daily_micro is null or free_daily_micro >= 0);

-- Down Migration
-- The runs forget the prices and the allowance they were admitted at: one still running is charged for a later search or picture at the
-- price in effect then, and settles on the allowance of the day it settles. No other row changes.
alter table agent_runs drop column free_daily_micro, drop column picture_price_micro, drop column search_price_micro;
