-- Up Migration
-- The back office's money commands (docs/design/2026-12-07-admin-foundation.md §2d, §2e, §2g, §4.1 "Migration N+1" — the ledger's part,
-- which 092 left to them; task B1) and the person page's 操作记录 (task B2).
--
-- 1. A manual entry made by the back office names its audit row (`audit_id`: the entry is written before its audit row, in the same
--    transaction — src/admin/commands.ts takes the row's id first), and 撤销这笔 is one entry of the new reason `reverse` naming the entry
--    it reverses (`reverses_id`, at most once per entry: the unique constraint). Historical and automatic rows stay as they are (no audit
--    id). No foreign key to the audit: like the audit's own rows, it names and never holds (an insert-only table that a key would pin
--    with deferred checks); that every manual entry has its `ok` audit row naming it back is the reconciliation's first finding
--    (src/admin/audit.ts `reconcile`, `ledgerWithoutAudit`).
alter table balance_ledger add column audit_id bigint;
alter table balance_ledger add column reverses_id bigint references balance_ledger (id);
alter table balance_ledger add constraint balance_ledger_reverses_once unique (reverses_id);
alter table balance_ledger drop constraint balance_ledger_reason_check;
alter table balance_ledger add constraint balance_ledger_reason_check check (reason in ('grant', 'adjust', 'usage', 'reverse'));
alter table balance_ledger add constraint balance_ledger_reverse_whole check ((reason = 'reverse') = (reverses_id is not null));
alter table balance_ledger add constraint balance_ledger_reverse_audited check (reason <> 'reverse' or audit_id is not null);
create index balance_ledger_audit on balance_ledger (audit_id) where audit_id is not null;

-- 2. The cut-over (§2e "Reconciliation"): the last ledger entry before the back office's money commands. A manual entry (grant, adjust,
--    reverse) after it without its `ok` audit row naming it is a finding of the reconciliation (src/admin/audit.ts `reconcile`). One row.
create table admin_ledger_cutover (
  one boolean primary key default true check (one),
  ledger_id bigint not null,
  at timestamptz not null default now()
);
insert into admin_ledger_cutover (ledger_id) select coalesce(max(id), 0) from balance_ledger;

-- 3. The personal-account link (§2d: "Money commands need a confirmed link to the operator's personal account (a one-time link mailed to
--    that account's verified address), and grants to that account are refused"): at most one pending request per operator — the person,
--    the SHA-256 of the one-time token mailed to that person's verified address, and when it stops working. Confirmed, it becomes
--    `operators.linked_principal_id` + `link_confirmed_at` (091) and the request goes.
create table operator_link_requests (
  operator_id uuid primary key references operators (id) on delete cascade,
  principal_id uuid not null references principals (id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null
);

-- 4. The person page's 操作记录 (§3 B; task B2): the audit rows naming a person among their target ids (`principal:<id>`).
create index admin_audit_targets on admin_audit using gin (target_ids);

-- Down Migration
-- (Every pending link request is forgotten. A reversal entry becomes an `adjust` entry of the same amount — the sums, so every balance,
-- stay as they are; which entry it reversed stays in its audit row's `reversesId`. Manual entries lose the id of their audit row.)
drop index admin_audit_targets;
drop table operator_link_requests;
drop table admin_ledger_cutover;
drop index balance_ledger_audit;
alter table balance_ledger drop constraint balance_ledger_reverse_audited;
alter table balance_ledger drop constraint balance_ledger_reverse_whole;
update balance_ledger set reason = 'adjust' where reason = 'reverse';
alter table balance_ledger drop constraint balance_ledger_reason_check;
alter table balance_ledger add constraint balance_ledger_reason_check check (reason in ('grant', 'adjust', 'usage'));
alter table balance_ledger drop constraint balance_ledger_reverses_once;
alter table balance_ledger drop column reverses_id;
alter table balance_ledger drop column audit_id;
