-- Up Migration
-- The back office's audit and operations (docs/design/2026-12-07-admin-foundation.md §2c, §2e, §2g, §4.1 "Migration N+1"), task A3.
-- The ledger's part of "N+1" (`balance_ledger.audit_id`, `reverses_id`, the reason `reverse`) is NOT here: it comes with the money
-- commands (B1). Nothing of the people's site reads or writes any of this.
--
-- 1. The field list an audit row may hold (§2e "What is never written"): ids and codes, never free text or an address. An id is a short
--    token of letters, digits and `._:-` (no space, no `@`); `fields` is a flat object of declared names whose values are numbers,
--    booleans, null or such tokens (amounts in micro-points are digit strings: a bigint does not fit a JSON number).
create function admin_audit_id_ok(v text) returns boolean language sql immutable as $$
  select v ~ '^[A-Za-z0-9._:-]{1,64}$'
$$;

create function admin_audit_ids_ok(ids text[]) returns boolean language sql immutable as $$
  select coalesce(cardinality(ids) <= 16, true) and coalesce(bool_and(admin_audit_id_ok(i)), true) from unnest(ids) as i
$$;

create function admin_audit_fields_ok(f jsonb) returns boolean language sql immutable as $$
  select jsonb_typeof(f) = 'object'
     and (select count(*) <= 16 from jsonb_object_keys(f))
     and coalesce((select bool_and(k ~ '^[a-z][A-Za-z0-9]{0,39}$'
                               and (jsonb_typeof(v) in ('number', 'boolean', 'null')
                                    or (jsonb_typeof(v) = 'string' and admin_audit_id_ok(v #>> '{}'))))
                     from jsonb_each(f) as e(k, v)), true)
$$;

-- 2. One row per command attempt (§2e): the common fields — id, time, operation id, actor (an operator's stable id, or `maintenance`),
--    role, command, outcome code (`ok`, `replayed`, or the refusal's code), target ids — the reason category and optional case reference,
--    the command's declared fields, and the row's own SHA-256 over all of these (src/admin/audit.ts `auditHash`). No foreign key: a row
--    outlives whatever it names (an erased person's tombstone, a disabled operator).
create table admin_audit (
  id bigint primary key,
  at timestamptz not null,
  operation_id uuid,
  actor text not null check (actor = 'maintenance' or actor ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  role text check (role in ('owner', 'support', 'moderator', 'finance', 'readonly')),
  command text not null check (command ~ '^[a-z][A-Za-z]*(\.[a-z][A-Za-z]*)+$' and char_length(command) <= 64),
  outcome text not null check (outcome ~ '^[a-z][a-z_]{1,39}$'),
  target_ids text[] not null default '{}' check (admin_audit_ids_ok(target_ids)),
  reason_category text check (reason_category in ('trial', 'compensation', 'test', 'other')),
  case_ref text check (case_ref ~ '^[A-Za-z0-9-]{1,32}$'),
  fields jsonb not null default '{}' check (admin_audit_fields_ok(fields)),
  hash text not null check (hash ~ '^[0-9a-f]{64}$')
);
create sequence admin_audit_id_seq owned by admin_audit.id;
alter table admin_audit alter column id set default nextval('admin_audit_id_seq');
create index admin_audit_at on admin_audit (at);
create index admin_audit_operation on admin_audit (operation_id) where operation_id is not null;

-- 3. The daily checkpoint (§2e "The witness"): after each UTC day closes, its row count and one hash over its rows' hashes, mailed to the
--    owners. One row per day mailed, so each day is mailed once.
create table admin_checkpoints (
  day date primary key,
  row_count integer not null check (row_count >= 0),
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  made_at timestamptz not null default now()
);

-- 4. Insert-only for the service. The target is a non-owner database role without update, delete or truncate; that comes with moving
--    migrations out of the service start (§2e, §4.4). UNTIL THEN, THIS TRIGGER IS THE INTERIM: it refuses the three statements on the
--    audit and its checkpoints. Whoever holds the database owner credential can still set it aside; that is detectable only against
--    the log lines, the checkpoint mails and backups.
create function admin_audit_insert_only() returns trigger language plpgsql as $$
begin
  raise exception '% is insert-only: % refused (the interim guard of docs/design/2026-12-07-admin-foundation.md §2e)', tg_table_name, tg_op
    using errcode = 'insufficient_privilege';
end $$;
create trigger admin_audit_insert_only before update or delete on admin_audit for each row execute function admin_audit_insert_only();
create trigger admin_audit_insert_only_truncate before truncate on admin_audit for each statement execute function admin_audit_insert_only();
create trigger admin_checkpoints_insert_only before update or delete on admin_checkpoints for each row execute function admin_audit_insert_only();
create trigger admin_checkpoints_insert_only_truncate before truncate on admin_checkpoints for each statement execute function admin_audit_insert_only();

-- 5. The operation ids (§2g): made when a dialog first submits, bound atomically to operator, command, target and the hash of the
--    validated input; the receipt is stored with the audit row of the command's one transaction. A retry returns it; a mismatch is refused.
create table admin_operations (
  id uuid primary key,
  operator_id uuid not null references operators (id) on delete restrict,
  command text not null,
  target text check (target is null or admin_audit_id_ok(target)),
  input_hash text not null check (input_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  audit_id bigint references admin_audit (id),
  receipt jsonb,
  check ((audit_id is null) = (receipt is null))
);

-- 6. The security log (§2d, §2e): every operator sign-in failure and every command attempt with the address and a coarse browser family,
--    kept 30 days (src/admin/audit.ts `sweepSecurityLog`, the site's existing month). Never an e-mail.
create table security_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  event text not null check (event in ('auth', 'command')),
  code text not null check (code ~ '^[a-z][a-z0-9_]{1,63}$'),
  operator_id uuid,
  audit_id bigint,
  ip text check (char_length(ip) <= 64),
  browser text not null check (browser in ('chrome', 'edge', 'firefox', 'safari', 'cli', 'other', 'none'))
);
create index security_log_at on security_log (at);

-- Down Migration
-- REFUSES, saying how many and changing nothing, while an audit row exists: a take-back must not drop the record of what operators did.
-- With the log lines and the checkpoint mails kept elsewhere, the owner may force it: PGOPTIONS='-c app.admin_audit_force=on'.
do $$
declare
  n bigint;
begin
  select count(*) into n from admin_audit;
  if n > 0 and coalesce(current_setting('app.admin_audit_force', true), '') <> 'on' then
    raise exception '092 Down refused: % audit row(s) would be dropped — keep them (export them first), or force it with PGOPTIONS=''-c app.admin_audit_force=on''', n;
  end if;
end $$;

drop table security_log;
drop table admin_operations;
drop table admin_checkpoints;
drop table admin_audit;
drop function admin_audit_insert_only();
drop function admin_audit_fields_ok(jsonb);
drop function admin_audit_ids_ok(text[]);
drop function admin_audit_id_ok(text);
