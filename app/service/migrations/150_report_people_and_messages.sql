-- Up Migration
-- Reporting a person, a group and a message inside the app (docs/design/2026-12-16-public-trial-readiness.md, C4; the owner's rulings of
-- 2026-12-16), beside the reports of an Agent (075) and of a look (089), in the same table: `agent_reports` holds every report but a look's.
--
-- 1. What a report is of: an Agent (075's only kind), a person, a group, or one message. `person_id`: the person reported — or, for a
--    message, the person who wrote it (an Agent's message names its Agent in `agent_id`, as an Agent report does). A group's report names
--    the group (`conversation_id`); a message's names its conversation and the message (`message_id`, 075's column).
--    `message_attached`: the reporter attached the message reported — only then does the operator see its words (report.material).
-- 2. One open report per reporter and target, for each kind: the Agent one becomes the Agent kind's own (a message of an Agent is another
--    target than the Agent itself).
-- 3. A report closed by removing its message (`hidden`).
-- 4. `messages.removed_at`: an operator removed the message for everybody (message.hide); its body is then gone (src/admin/commands/reports.ts).
alter table agent_reports
  drop constraint agent_reports_target_kind_check,
  add constraint agent_reports_target_kind_check check (target_kind in ('agent', 'person', 'group', 'message')),
  add column person_id uuid references principals (id) on delete set null,
  add column message_attached boolean not null default false,
  add constraint agent_reports_person_shape check (target_kind <> 'person' or person_id is not null),
  add constraint agent_reports_group_shape check (target_kind <> 'group' or conversation_id is not null),
  add constraint agent_reports_message_shape check (target_kind <> 'message' or (message_id is not null and conversation_id is not null)),
  add constraint agent_reports_attached_message check (not message_attached or target_kind = 'message'),
  drop constraint agent_reports_outcome_check,
  add constraint agent_reports_outcome_check check (outcome in ('disabled', 'dismissed', 'hidden'));
drop index agent_reports_one_open_idx;
create unique index agent_reports_one_open_idx on agent_reports (reporter_id, agent_id) where handled_at is null and target_kind = 'agent';
create unique index agent_reports_one_open_person on agent_reports (reporter_id, person_id) where handled_at is null and target_kind = 'person';
create unique index agent_reports_one_open_group on agent_reports (reporter_id, conversation_id) where handled_at is null and target_kind = 'group';
create unique index agent_reports_one_open_message on agent_reports (reporter_id, message_id) where handled_at is null and target_kind = 'message';
create index agent_reports_person_idx on agent_reports (person_id) where person_id is not null;

alter table messages add column removed_at timestamptz;

-- Down Migration
-- Refused while any report is of a person, a group or a message, or closed `hidden`, or any message was removed: the code before 157 can
-- read none of them (and a removed message's words are gone, so there is nothing to put back).
do $$
declare
  n integer;
begin
  select count(*) into n from agent_reports where target_kind <> 'agent' or outcome = 'hidden';
  if n > 0 then
    raise exception '157 down refused: % report(s) are of a person, a group or a message, or removed a message', n;
  end if;
  select count(*) into n from messages where removed_at is not null;
  if n > 0 then
    raise exception '157 down refused: % message(s) were removed by an operator', n;
  end if;
end
$$;
alter table messages drop column removed_at;
drop index agent_reports_person_idx;
drop index agent_reports_one_open_message;
drop index agent_reports_one_open_group;
drop index agent_reports_one_open_person;
drop index agent_reports_one_open_idx;
create unique index agent_reports_one_open_idx on agent_reports (reporter_id, agent_id) where handled_at is null;
alter table agent_reports
  drop constraint agent_reports_outcome_check,
  add constraint agent_reports_outcome_check check (outcome in ('disabled', 'dismissed')),
  drop constraint agent_reports_attached_message,
  drop constraint agent_reports_message_shape,
  drop constraint agent_reports_group_shape,
  drop constraint agent_reports_person_shape,
  drop column message_attached,
  drop column person_id,
  drop constraint agent_reports_target_kind_check,
  add constraint agent_reports_target_kind_check check (target_kind in ('agent'));
