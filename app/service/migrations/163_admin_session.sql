-- Up Migration
-- The session's factor_at alone opens the six-hour window. Keep all three clocks across the upgrade.
alter table operator_sessions
  drop column proof_operation_id,
  drop column proof_hash;

-- Down Migration
-- Old commands must ask again. No session can recover a pending operation from its factor timestamp.
alter table operator_sessions
  add column proof_operation_id uuid,
  add column proof_hash text check (proof_hash ~ '^[0-9a-f]{64}$'),
  add check (proof_operation_id is null or factor_at is not null),
  add constraint operator_sessions_proof_whole check ((proof_hash is null) = (proof_operation_id is null));
