-- Up Migration

-- All pending migrations run in one transaction. In particular 097 can have inserted a late report for an
-- older person card. PostgreSQL refuses ALTER TABLE with its deferred triggers still pending. Check those
-- references here, then give later migrations the same deferral they would have at a fresh start.
set constraints errand_owed_line, errand_owed_line_key, errand_owed_report, errand_owed_report_message, errand_owed_refusal_line, errand_owed_refusal_line_key immediate;

-- The same interim that asks the initiating owner can be owed to the other owner. Keep it in the ordinary
-- queue so a restart between the Agent's post and its report loses neither the question nor a turn beside it.
alter table errand_obligations drop constraint errand_owed_side_kind,
  add constraint errand_owed_side_kind check (case when side = 'target' then kind in ('answer', 'interim', 'final', 'late') else kind <> 'answer' end);

set constraints errand_owed_line, errand_owed_line_key, errand_owed_report, errand_owed_report_message, errand_owed_refusal_line, errand_owed_refusal_line_key deferred;

-- Down Migration

-- Restoring the check refuses a downgrade with a question still owed. Never discard the owner's report.
alter table errand_obligations drop constraint errand_owed_side_kind,
  add constraint errand_owed_side_kind check (case when side = 'target' then kind in ('answer', 'final', 'late') else kind <> 'answer' end);
