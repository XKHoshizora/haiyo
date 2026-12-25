-- Up Migration
-- A report that was justified and needs nothing more here — of a person, whose account is acted on from their page, of a group, of an
-- Agent that is gone — closes as handled. Until this only `dismissed` was left for it, which says the opposite.
alter table agent_reports
  drop constraint agent_reports_outcome_check,
  add constraint agent_reports_outcome_check check (outcome in ('disabled', 'dismissed', 'hidden', 'handled'));

-- Down Migration
update agent_reports set outcome = 'dismissed' where outcome = 'handled';
alter table agent_reports
  drop constraint agent_reports_outcome_check,
  add constraint agent_reports_outcome_check check (outcome in ('disabled', 'dismissed', 'hidden'));
