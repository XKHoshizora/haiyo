-- Up Migration
-- The operator's fresh accounting day (`accounting:fresh-day`, src/accounts/store.ts `freshAccountingDay`; README "Metering", The
-- accounting day changes with SITE_TIMEZONE): one row a run, keyed by the accounting date it started afresh — today's date in the
-- SITE_TIMEZONE it ran under —, written in the run's own transaction before anything is deleted. A second run on that date finds it and
-- changes nothing (a second successful run had forgiven what was spent since the first). `time_zone`: the SITE_TIMEZONE it ran under;
-- `removed`: how many counter rows it deleted; `ran_at`: when. For the operator to read; nothing of the site reads it but the command.
-- A new table: no existing row changes, and the code before it never reads it.

create table accounting_fresh_days (
  day date primary key,
  time_zone text not null check (length(time_zone) between 1 and 64),
  removed integer not null default 0 check (removed >= 0),
  ran_at timestamptz not null default now()
);

-- Down Migration
-- Drops the table: which accounting dates were started afresh is lost, so `accounting:fresh-day` may run again on a date it already
-- ran on (and forgive again what was spent since). No other row changes.

drop table accounting_fresh_days;
