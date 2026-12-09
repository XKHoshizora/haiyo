-- Up Migration
-- The site's keys for outside services, kept in the back office (docs/design/2026-12-09-admin-external-services.md, with its
-- revision 2): one row per key the owner has put there, under the NAME the configuration already uses for it (`apiKeyEnv`: the
-- deployment variable's name, at most 64 characters as an audit row's token is). `sealed` is the key encrypted as a person's own
-- provider key is (src/providers/crypto.ts `sealSiteKey`: under `PROVIDER_KEY_SECRET`, with a derivation of its own and this row's
-- name bound in, so a value moved to another row does not open). `last4` is the key's last four characters for the page, kept only
-- for a key of 12 characters or more. `audit_id` names the audit row of the `secret.set` that wrote it (no foreign key, as
-- `balance_ledger.audit_id` has none, migration 116: the row is written before its audit row, in the same transaction). A name with
-- no row is read from the deployment variable of that name, as before: an empty table changes nothing. A new table: no existing row
-- changes.

create table site_secrets (
  name text primary key check (length(name) between 1 and 64),
  sealed bytea not null,
  last4 text check (last4 is null or length(last4) = 4),
  updated_at timestamptz not null default now(),
  audit_id bigint not null
);

-- Down Migration
-- Drops the table: every key kept in the back office is lost, and each outside service is called with the deployment variable of
-- its name again (one that has none stops working until its variable is set). No other row changes.

drop table site_secrets;
