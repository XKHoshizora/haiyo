-- Up Migration
-- The back office's money (docs/design/2026-12-07-admin-foundation.md §2d, §2g, §4.3 B1).
--
-- 1. A factor proof is for ONE command as asked, not for an operation id alone: `operator_sessions.proof_hash` is the SHA-256 of the
--    canonical command name, input, reason category and case reference the dialog named at its proof (src/admin/operations.ts
--    `proofHash`). A money command spends the proof only when both the operation id and this hash are its own (src/admin/sessions.ts
--    `consumeProof`), so a proof made for "500 points to @mika" can never pay another amount, another person or another command — not
--    even after a refusal rolled the operation's binding back. A proof made without naming a command names nothing. A proof pending
--    at the deploy (named by an operation id alone) is forgotten: it is made again in the dialog.
update operator_sessions set proof_operation_id = null where proof_operation_id is not null;
alter table operator_sessions add column proof_hash text check (proof_hash ~ '^[0-9a-f]{64}$');
alter table operator_sessions add constraint operator_sessions_proof_whole check ((proof_hash is null) = (proof_operation_id is null));

-- Down Migration
-- (Every pending proof is forgotten: an operator about to send a money command makes the proof again. The code before 115 would spend
-- one by its operation id alone — any amount to anyone — so its operation id goes too, not only its hash.)
update operator_sessions set proof_operation_id = null, proof_hash = null where proof_operation_id is not null;
alter table operator_sessions drop constraint operator_sessions_proof_whole;
alter table operator_sessions drop column proof_hash;
