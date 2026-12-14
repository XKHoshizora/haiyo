-- Up Migration

-- The same interim that asks the initiating owner can be owed to the other owner. Keep it in the ordinary
-- queue so a restart between the Agent's post and its report loses neither the question nor a turn beside it.
alter table errand_obligations drop constraint errand_owed_side_kind,
  add constraint errand_owed_side_kind check (case when side = 'target' then kind in ('answer', 'interim', 'final', 'late') else kind <> 'answer' end);

-- Down Migration

-- Restoring the check refuses a downgrade with a question still owed. Never discard the owner's report.
alter table errand_obligations drop constraint errand_owed_side_kind,
  add constraint errand_owed_side_kind check (case when side = 'target' then kind in ('answer', 'final', 'late') else kind <> 'answer' end);
