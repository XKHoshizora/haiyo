-- Up Migration
-- External Agents, the wiring pass's fix round (review #31; wiring 2026-12-08 §3 "The `init` assertion"): a computer whose connector's
-- own check of the product did NOT pass (`run.failed {code: self_check_failed}`: nothing was sent to the model) is kept so, for its
-- owner, until a check passes — read and written only by src/agents/external/hub.ts (set with the failed run's end, cleared by a result
-- the product sent after its check) and read by the owner's view of the Agent (agents/routes.ts `external.checkFailed`): bound and
-- online, it still cannot reply. Only a code of the allowlist is kept (contracts.ts `CHECK_FAILURES`); never the product's words.
--
-- Depends on 103 (`external_connections`). Nothing else changes.
alter table external_connections
  add column check_failed text check (check_failed in ('self_check_failed'));

-- Down Migration
-- (Whether a computer's last check of its product failed is lost: until its next run the owner's card can read 可回复 again.)
alter table external_connections drop column check_failed;
