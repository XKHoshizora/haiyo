-- Up Migration
-- A copy of the database could not be brought back once the back office's audit held a row: `pg_restore` works with an empty search path, and two of
-- the functions that check such a row (092) called a third by its bare name. They name it whole now. Nothing else changes, and no row is looked at.
create or replace function public.admin_audit_ids_ok(ids text[]) returns boolean language sql immutable as $$
  select coalesce(cardinality(ids) <= 16, true) and coalesce(bool_and(public.admin_audit_id_ok(i)), true) from unnest(ids) as i
$$;

create or replace function public.admin_audit_fields_ok(f jsonb) returns boolean language sql immutable as $$
  select jsonb_typeof(f) = 'object'
     and (select count(*) <= 16 from jsonb_object_keys(f))
     and coalesce((select bool_and(k ~ '^[a-z][A-Za-z0-9]{0,39}$'
                               and (jsonb_typeof(v) in ('number', 'boolean', 'null')
                                    or (jsonb_typeof(v) = 'string' and public.admin_audit_id_ok(v #>> '{}'))))
                     from jsonb_each(f) as e(k, v)), true)
$$;

-- Down Migration
create or replace function public.admin_audit_fields_ok(f jsonb) returns boolean language sql immutable as $$
  select jsonb_typeof(f) = 'object'
     and (select count(*) <= 16 from jsonb_object_keys(f))
     and coalesce((select bool_and(k ~ '^[a-z][A-Za-z0-9]{0,39}$'
                               and (jsonb_typeof(v) in ('number', 'boolean', 'null')
                                    or (jsonb_typeof(v) = 'string' and admin_audit_id_ok(v #>> '{}'))))
                     from jsonb_each(f) as e(k, v)), true)
$$;

create or replace function public.admin_audit_ids_ok(ids text[]) returns boolean language sql immutable as $$
  select coalesce(cardinality(ids) <= 16, true) and coalesce(bool_and(admin_audit_id_ok(i)), true) from unnest(ids) as i
$$;
