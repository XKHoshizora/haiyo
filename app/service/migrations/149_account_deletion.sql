-- Up Migration
-- Deleting one's own account (docs/design/2026-12-16-public-trial-readiness.md, "Deleting an account"): the person asks in 设置, proves it
-- is them, and is signed out everywhere; for 14 days a sign-in brings everything back; then the account is erased for good.
--
-- 1. `principals.deletion_requested_at`: when the person asked (a person's row only); cleared by the sign-in that brings it back. From
--    that moment the person and their Agents are not there to anyone (principals/active.ts `principalDisabledSql` reads it too).
-- 2. `principals.erased_at`: when the erasure ran (accounts/erase.ts). The row stays as a tombstone: messages others can still read, the
--    usage and ledger rows (the site's cost and points records) and errands with another owner reference it. A person's tombstone has
--    no login, so the rule "a person has a login" now reads "a person has a login or was erased".
alter table principals
  add column deletion_requested_at timestamptz,
  add column erased_at timestamptz,
  add constraint principals_deletion_human check (deletion_requested_at is null or kind = 'human');
alter table principals drop constraint principals_check1;
alter table principals add constraint principals_person_login check (kind = 'agent' or auth_user_id is not null or erased_at is not null);
-- The erasure sweep's own question: whose 14 days are over.
create index principals_deletion_due on principals (deletion_requested_at) where deletion_requested_at is not null and erased_at is null;
-- 3. The handles of erased accounts (the owner's ruling of 2026-12-16): nobody may ever take the name of a deleted account, and the name
--    itself is gone — only its SHA-256 (of the lower-cased handle) is kept, for principals/store.ts `handleFree` to refuse it.
create table erased_handles (
  hash text primary key check (hash ~ '^[0-9a-f]{64}$'),
  erased_at timestamptz not null default now()
);

-- Down Migration
-- Refused while anyone has asked to delete their account or has been erased: dropping the columns would bring a leaving person back to
-- everyone, and an erased tombstone (no login) cannot satisfy the older rule.
do $$
declare
  n integer;
begin
  select count(*) into n from principals where deletion_requested_at is not null or erased_at is not null;
  if n > 0 then
    raise exception '156 down refused: % account(s) are being deleted or were erased', n;
  end if;
end
$$;
drop table erased_handles;
drop index principals_deletion_due;
alter table principals drop constraint principals_person_login;
alter table principals add constraint principals_check1 check (kind = 'agent' or auth_user_id is not null);
alter table principals drop constraint principals_deletion_human, drop column erased_at, drop column deletion_requested_at;
