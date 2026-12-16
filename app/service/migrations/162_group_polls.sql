-- Up Migration
-- Undo 162 before 161. Only the question is a message. Its removal cascades to
-- the answers and their retry keys through 161's forget_message_card trigger.
alter table message_cards
  drop constraint message_cards_kind_check,
  drop constraint message_cards_closed_why_check,
  add constraint message_cards_kind_check check (kind in ('choices','vote','signup')),
  add constraint message_cards_closed_why_check check (
    case when kind = 'choices' then closed_why in ('answered','moved_on')
         else answer_id is null and (closed_why is null or closed_why in ('time','replaced')
              or (kind = 'vote' and closed_why = 'all_voted')) end),
  add column version integer not null default 0;
create unique index message_cards_one_poll on message_cards(conversation_id,agent_id)
  where kind <> 'choices' and closed_at is null;

create table card_answers (
  message_id bigint references message_cards on delete cascade,
  person_id uuid references principals,
  options smallint[] not null check (
    cardinality(options) between 1 and 6 and array_position(options, null) is null
    and 0 <= all(options) and 6 > all(options)
  ),
  at timestamptz not null default clock_timestamp(),
  primary key (message_id,person_id)
);

-- An old retry after a later change or withdrawal must not toggle the item again.
create table card_answer_retries (
  message_id bigint references message_cards on delete cascade,
  request_hash text not null,
  option smallint not null check (option between 0 and 5),
  primary key (message_id,request_hash)
);

-- Down Migration
drop table card_answer_retries, card_answers;
update messages set body = body - 'card'
  where id in (select message_id from message_cards where kind <> 'choices');
drop index message_cards_one_poll;
alter table message_cards
  drop column version,
  drop constraint message_cards_kind_check,
  drop constraint message_cards_closed_why_check,
  add constraint message_cards_kind_check check (kind = 'choices'),
  add constraint message_cards_closed_why_check check (closed_why in ('answered','moved_on'));
