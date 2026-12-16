-- Up Migration
-- Undo 161 before 160. The two kinds of message share the room's sequence and retry key.
-- The old check already proves every existing row meets the wider one. Avoid a table scan under the DDL lock.
alter table messages drop constraint messages_kind_check,
  add constraint messages_kind_check check (kind in ('text','file','system','tap')) not valid,
  add constraint messages_tap_body check (kind <> 'tap' or body = '{"removed":true}' or body = '{"erased":true}' or
    (body ?& array['card','option'] and body - 'card' - 'option' = '{}'
      and jsonb_typeof(body->'card') = 'number' and jsonb_typeof(body->'option') = 'number')) not valid;

create table message_cards (
  message_id bigint primary key references messages on delete cascade,
  conversation_id uuid not null references conversations on delete cascade,
  agent_id uuid not null references agents(principal_id),
  asked_id uuid not null references principals,
  source_seq bigint not null,
  kind text not null check (kind = 'choices'),
  closes_at timestamptz not null,
  closed_at timestamptz,
  closed_why text check (closed_why in ('answered','moved_on')),
  answer_id bigint unique references messages on delete set null,
  continuation_run_id uuid,
  search_text text not null,
  check ((closed_at is null) = (closed_why is null))
);
create index message_cards_open on message_cards(conversation_id,agent_id,asked_id) where closed_at is null;
create index message_cards_search on message_cards using gin (search_text gin_trgm_ops);

-- Removal and erasure also forget the searchable copy. This holds even after the switch is turned off.
create function forget_message_card() returns trigger language plpgsql as $$
begin
  delete from message_cards where message_id = new.id;
  update message_cards set answer_id = null where answer_id = new.id;
  return new;
end $$;
create trigger forget_message_card after update of body on messages for each row
  when (old.body ? 'card' and not (new.body ? 'card')) execute function forget_message_card();

-- Down Migration
-- Preserve gapless sequence numbers, without turning a tap into typed authority.
drop trigger forget_message_card on messages;
drop function forget_message_card();
update messages set body = body - 'card' where id in (select message_id from message_cards);
drop table message_cards;
update messages set kind = 'system', body = '{"removed":true}', removed_at = coalesce(removed_at, now()) where kind = 'tap';
alter table messages drop constraint messages_tap_body, drop constraint messages_kind_check,
  add constraint messages_kind_check check (kind in ('text','file','system')) not valid;
