-- Up Migration
-- A direct mention can be refused before any limit applies. Only its sender reads this reason.
alter table call_refusals drop constraint call_refusals_reason_check,
  add constraint call_refusals_reason_check check (reason in ('others_limit', 'too_often', 'owner_only', 'paused', 'unavailable'));

-- Down Migration
-- Older clients can show only the two limit reasons. Leave the messages and those refusals intact.
delete from call_refusals where reason in ('owner_only', 'paused', 'unavailable');
alter table call_refusals drop constraint call_refusals_reason_check,
  add constraint call_refusals_reason_check check (reason in ('others_limit', 'too_often'));
