-- Up Migration
-- Only the target receives an asks_you line. The initiator's question can be answered before there is
-- even an interim report, so date it with the routing decision and keep its time past the counter reset.
-- There is no trustworthy time to backfill from the current counter or the opening of an older visit.
alter table errands add column initiator_asked_at timestamptz;

create function mark_initiator_question() returns trigger language plpgsql as $$
begin
  new.initiator_asked_at := now();
  -- As in 143, move only forward. This question belongs to one home, even when one person owns both Agents.
  update agent_conversations set last_visit_at = new.initiator_asked_at
   where agent_id = new.initiator_id and (last_visit_at is null or last_visit_at < new.initiator_asked_at);
  return new;
end $$;

create trigger activity_question before update of consulting on errands
  for each row when (new.opened_at is not null and new.consulting = 'initiator'
                     and (old.consulting is distinct from new.consulting or new.initiator_consults > old.initiator_consults))
  execute function mark_initiator_question();

-- Down Migration
drop trigger activity_question on errands;
drop function mark_initiator_question();
alter table errands drop column initiator_asked_at;
