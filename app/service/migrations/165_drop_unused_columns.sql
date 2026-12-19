-- Up Migration
-- Only the erasure sweep still touches this storage. Its replacement clears the live fields alone.
-- The revision on the wire comes from whisper state (058), and summary items carry their own speakers (059).
alter table agent_runs drop column pending_seq, drop column owner_call_seqs, drop column withheld_notes;
alter table agents drop column others_budget_micro, drop column proactive_budget_micro, drop column others_answers;
alter table accounts drop column others_answers;
alter table conversation_summaries drop column speakers;
alter table whispers drop column revision;
-- Dropping the two columns also drops the three checks that depend on them. The enrolment check stays.
alter table operator_sessions drop column proof_operation_id, drop column proof_hash;

drop table refused_agent_calls;
-- Migration 155 copied these overrides into site_versions. Keep all other settings, including site_numbers.
delete from site_settings where name = 'site_model_overrides';

-- Down Migration
-- Restore the schema at 164, without the discarded history. As in 124, no override means no row.
alter table agent_runs
  add column pending_seq bigint,
  add column owner_call_seqs bigint[] not null default '{}',
  add column withheld_notes jsonb;
-- Migration 074 changed both defaults.
alter table agents
  add column others_budget_micro bigint check (others_budget_micro is null or others_budget_micro between 1000000 and 100000000000),
  add column proactive_budget_micro bigint not null default 70000000 check (proactive_budget_micro between 1000000 and 100000000000),
  add column others_answers integer check (others_answers between 1 and 1000);
alter table accounts add column others_answers integer check (others_answers between 1 and 1000);
alter table conversation_summaries add column speakers jsonb;
alter table whispers add column revision integer not null default 0;
alter table operator_sessions
  add column proof_operation_id uuid,
  add column proof_hash text check (proof_hash ~ '^[0-9a-f]{64}$'),
  add constraint operator_sessions_check1 check (proof_operation_id is null or factor_at is not null),
  add constraint operator_sessions_proof_whole check ((proof_hash is null) = (proof_operation_id is null));

-- Migration 023 moved the Agent foreign key from agents to principals.
create table refused_agent_calls (
  conversation_id uuid not null,
  seq bigint not null,
  agent_id uuid not null references principals (id) on delete cascade,
  primary key (conversation_id, seq, agent_id),
  foreign key (conversation_id, seq) references messages (conversation_id, seq) on delete cascade
);
