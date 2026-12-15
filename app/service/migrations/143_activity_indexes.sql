-- Up Migration
-- The live-pair and current-member indexes deliberately forget an ended visit or stay. History needs both,
-- including for an Agent with no recent activity. Only index the identities already on the facts; no copy of
-- any doing, name or note is kept. Messages already have (sender_id, created_at) and (conversation_id, seq).
create index errands_activity_in on errands (target_id, opened_at) where opened_at is not null;
create index errands_activity_out on errands (initiator_id, opened_at) where opened_at is not null;
create index memberships_activity on memberships (principal_id, conversation_id) where role = 'speaker';

-- A queued asks_you may have NO message at home. The marker lives on the existing one-to-one conversation
-- and says only whether to look. A successful post, its end, the request to ask, and the two kinds of delivery
-- move it in the same transaction. Neither a draft nor a failed transaction can make the next turn look.
-- greatest also handles two conversations committing out of order. Lock the two homes in the same order.
alter table agent_conversations add column last_visit_at timestamptz;

create function mark_agent_visit() returns trigger language plpgsql as $$
declare
  stamp timestamptz;
  ids uuid[];
begin
  if tg_table_name = 'errands' then
    stamp := greatest(new.opened_at, new.ended_at);
    ids := array[new.initiator_id, new.target_id];
  else
    stamp := greatest(new.created_at, (select created_at from messages where id = new.message_id));
    ids := array[new.agent_id];
  end if;
  update agent_conversations set last_visit_at = stamp
   where agent_id in (select agent_id from agent_conversations where agent_id = any(ids)
                        and (last_visit_at is null or last_visit_at < stamp) order by agent_id for no key update);
  return null;
end $$;

create trigger activity_visit after insert or update of opened_at, ended_at on errands
  for each row when (new.opened_at is not null) execute function mark_agent_visit();
create trigger activity_delivery after insert or update of message_id on errand_deliveries
  for each row when ((new.kind = 'line' and new.code = 'asks_you') or (new.kind = 'report' and new.message_id is not null))
  execute function mark_agent_visit();

-- A consultation just before the upgrade must still be visible on the first reply after it.
with events as (
  select unnest(array[initiator_id, target_id]) as agent, greatest(opened_at, ended_at) as at from errands where opened_at is not null
  union all
  select d.agent_id, greatest(d.created_at, m.created_at) from errand_deliveries d left join messages m on m.id = d.message_id
   where (d.kind = 'line' and d.code = 'asks_you') or (d.kind = 'report' and d.message_id is not null)
)
update agent_conversations a set last_visit_at = latest.at
  from (select agent, max(at) as at from events group by agent) latest where latest.agent = a.agent_id;

-- Down Migration
drop trigger activity_delivery on errand_deliveries;
drop trigger activity_visit on errands;
drop function mark_agent_visit();
alter table agent_conversations drop column last_visit_at;
drop index memberships_activity;
drop index errands_activity_out;
drop index errands_activity_in;
