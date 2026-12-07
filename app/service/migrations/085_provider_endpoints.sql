-- Up Migration
-- One provider, several interfaces (docs/design/2026-12-04-provider-endpoints.md §1, §2, §5, §8). DEPLOY RULE: the instance and
-- its workers are stopped before this runs and started on the new code after it; no old binary ever reads this schema, so nothing
-- here keeps a compatibility shape. Every existing provider keeps exactly its interface and its effective request URL, byte for
-- byte, with no stored override: the last statement checks it and raises otherwise.

-- The rules of §2 as SQL, for this migration only (session-temporary, dropped at the end). They mirror
-- src/providers/base-url.ts `namesVersion` and src/providers/interfaces.ts `legacyMainAddress` / `derivedBaseUrl`, which
-- tests/migration-085-provider-endpoints.test.ts holds them to.
--   path: what the URL parser calls the pathname (no query, no fragment); null for a text that is no URL.
create function pg_temp.pe_path(url text) returns text language sql immutable as $$
  select substring(url from '^[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*([^?#]*)')
$$;
--   whether a whole path segment names an API version: v1, v4, v1beta, v1alpha2…
create function pg_temp.pe_names_version(url text) returns boolean language sql immutable as $$
  select exists (select 1 from regexp_split_to_table(pg_temp.pe_path(url), '/') as s where s ~ '^v[0-9]+([a-z]+[0-9]*)?$')
$$;
--   the version an interface appends to a main address that names none.
create function pg_temp.pe_version(protocol text) returns text language sql immutable as $$
  select case protocol when 'gemini' then '/v1beta' else '/v1' end
$$;
--   §2 `derivedBaseUrl`.
create function pg_temp.pe_derived(main text, as_typed boolean, protocol text) returns text language sql immutable as $$
  select case when as_typed or pg_temp.pe_names_version(main) then main else main || pg_temp.pe_version(protocol) end
$$;
--   §1 the main address of an old row: its URL without its protocol's version when what remains names no version; else the
--   URL, not as typed, when a segment names a version; else the URL as typed (it was typed with `#`).
create function pg_temp.pe_without(protocol text, url text) returns text language sql immutable as $$
  select case
    when pg_temp.pe_path(url) is not null
     and right(pg_temp.pe_path(url), char_length(pg_temp.pe_version(protocol))) = pg_temp.pe_version(protocol)
     and right(url, char_length(pg_temp.pe_version(protocol))) = pg_temp.pe_version(protocol)
    then left(url, char_length(url) - char_length(pg_temp.pe_version(protocol)))
  end
$$;
create function pg_temp.pe_main(protocol text, url text) returns text language sql immutable as $$
  select case
    when pg_temp.pe_without(protocol, url) is not null and not pg_temp.pe_names_version(pg_temp.pe_without(protocol, url))
    then pg_temp.pe_without(protocol, url)
    else url
  end
$$;
create function pg_temp.pe_as_typed(protocol text, url text) returns boolean language sql immutable as $$
  select not (
    (pg_temp.pe_without(protocol, url) is not null and not pg_temp.pe_names_version(pg_temp.pe_without(protocol, url)))
    or pg_temp.pe_names_version(url)
  )
$$;
--   the origin of an http(s) URL as stored (normalised: lower-case host, no default port).
create function pg_temp.pe_origin(url text) returns text language sql immutable as $$
  select substring(url from '^(https?://[^/?#@]+)')
$$;

-- Each interface a provider has; `base_url` null: derived from the main address (providers.base_url).
create table provider_endpoints (
  provider_id uuid not null references providers (id) on delete cascade,
  protocol text not null check (protocol in ('openai_chat', 'openai_responses', 'anthropic', 'gemini')),
  base_url text,
  primary key (provider_id, protocol)
);

-- providers.base_url is the main address from now on.
alter table providers
  add column base_as_typed boolean not null default false,
  -- The origins the saved key was entered for (§2): no request carries it anywhere else.
  add column key_origins text[] not null default '{}',
  -- The last listing's snapshot (§5: what applying a sync takes `sources` from), and its revision.
  add column listing jsonb,
  add column listing_rev integer not null default 0;

-- What every row was, for the final check.
create temp table pe_old on commit drop as select id, protocol, base_url as old_url from providers;

insert into provider_endpoints (provider_id, protocol, base_url) select id, protocol, null from providers;

update providers
   set base_url = pg_temp.pe_main(protocol, base_url),
       base_as_typed = pg_temp.pe_as_typed(protocol, base_url),
       key_origins = coalesce(array_remove(array[pg_temp.pe_origin(base_url)], null), '{}');

-- Every model is pinned to its provider's interface by the migration (a pin that yields once another interface is enabled), and
-- a `tools` it holds — observed, or set, on that interface — becomes what was learned there.
update providers p
   set models = (
     select coalesce(jsonb_agg(
              case when jsonb_typeof(e) = 'object' then
                (e - 'tools')
                || jsonb_build_object('interface', p.protocol, 'interfaceBy', 'migration')
                || case when e ? 'tools' then jsonb_build_object('learned', jsonb_build_object(p.protocol, jsonb_build_object('tools', e -> 'tools'))) else '{}'::jsonb end
              else e end
              order by o), '[]'::jsonb)
       from jsonb_array_elements(p.models) with ordinality as t (e, o))
 where jsonb_typeof(p.models) = 'array';

-- Token ratios are per interface (§8): provider:<id>:<model> → provider:<id>:<protocol>:<model>; also the key a reply not yet
-- settled was held by (agent_runs.ratio_key: what its settlement learns into). A new key may be another row's old one (a Chat
-- provider's `m` and `openai_chat:m`), so every row is staged, every original deleted, and only then are the new rows inserted
-- and checked value for value.
create temp table pe_ratios on commit drop as
  select 'provider:' || p.id || ':' || p.protocol || ':' || substr(r.key, char_length('provider:' || p.id || ':') + 1) as key,
         r.key as old_key, r.ratio, r.samples, r.updated_at
    from token_ratios r
    join providers p on left(r.key, char_length('provider:' || p.id || ':')) = 'provider:' || p.id || ':';
delete from token_ratios r using pe_ratios s where r.key = s.old_key;
insert into token_ratios (key, ratio, samples, updated_at) select key, ratio, samples, updated_at from pe_ratios;
do $$
begin
  if exists (
    select 1 from pe_ratios s left join token_ratios r on r.key = s.key
     where r.key is null or r.ratio is distinct from s.ratio or r.samples is distinct from s.samples or r.updated_at is distinct from s.updated_at
  ) then
    raise exception '085_provider_endpoints: a token ratio was not carried to its new key; nothing was changed';
  end if;
end $$;
drop table pe_ratios;
update agent_runs r
   set ratio_key = 'provider:' || p.id || ':' || p.protocol || ':' || substr(r.ratio_key, char_length('provider:' || p.id || ':') + 1)
  from providers p
 where r.status in ('queued', 'running')
   and left(r.ratio_key, char_length('provider:' || p.id || ':')) = 'provider:' || p.id || ':';

-- The rule that wins: every provider's effective request URL is what it was, byte for byte, with no override. Every original
-- row is counted: one without its provider row or its interface row fails the check too.
do $$
declare
  bad integer;
begin
  select count(*) into bad
    from pe_old o
    left join providers p on p.id = o.id
    left join provider_endpoints e on e.provider_id = o.id and e.protocol = o.protocol
   where p.id is null
      or e.provider_id is null
      or e.base_url is not null
      or pg_temp.pe_derived(p.base_url, p.base_as_typed, o.protocol) is distinct from o.old_url
      or (select count(*) from provider_endpoints x where x.provider_id = o.id) <> 1;
  if bad > 0 then
    raise exception '085_provider_endpoints: % provider(s) would not keep their request URL; nothing was changed', bad;
  end if;
end $$;

alter table providers drop column protocol;

-- The route a run's call was admitted on (src/models/resolve.ts `routeOf`: upstream, interface and address, protocol, model name;
-- no key): a run its upstream refused there (`model_refused`, §7) is tried again only on another route. Null for a run never
-- admitted, and for every run from before 083 (such a refused run stays refused).
alter table agent_runs add column route text;

drop table pe_old;
drop function pg_temp.pe_origin(text);
drop function pg_temp.pe_as_typed(text, text);
drop function pg_temp.pe_main(text, text);
drop function pg_temp.pe_without(text, text);
drop function pg_temp.pe_derived(text, boolean, text);
drop function pg_temp.pe_version(text);
drop function pg_temp.pe_names_version(text);
drop function pg_temp.pe_path(text);

-- Down Migration
-- Back to one protocol and one URL per provider (design §1, Down). It REFUSES, unless the session says
-- `app.provider_endpoints_force = 'on'` (PGOPTIONS='-c app.provider_endpoints_force=on'), while anything exists that it cannot
-- restore: a provider with more than one interface, a stored override other than what would be derived, a model the owner
-- pinned to an interface, a model with sources, or a model with something learned on an interface other than its provider's
-- first. Forced, those are lost (src/migrate.ts DOWN_REMOVES).
create function pg_temp.pe_path(url text) returns text language sql immutable as $$
  select substring(url from '^[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*([^?#]*)')
$$;
create function pg_temp.pe_names_version(url text) returns boolean language sql immutable as $$
  select exists (select 1 from regexp_split_to_table(pg_temp.pe_path(url), '/') as s where s ~ '^v[0-9]+([a-z]+[0-9]*)?$')
$$;
create function pg_temp.pe_derived(main text, as_typed boolean, protocol text) returns text language sql immutable as $$
  select case when as_typed or pg_temp.pe_names_version(main) then main
              else main || case protocol when 'gemini' then '/v1beta' else '/v1' end end
$$;
-- Each provider's first interface in ENDPOINT_ORDER, with its override.
create temp table pe_first on commit drop as
  select distinct on (provider_id) provider_id, protocol, base_url as override
    from provider_endpoints
   order by provider_id, array_position(array['openai_chat', 'openai_responses', 'anthropic', 'gemini'], protocol);

do $$
begin
  if coalesce(current_setting('app.provider_endpoints_force', true), '') = 'on' then
    return;
  end if;
  if exists (select 1 from provider_endpoints group by provider_id having count(*) > 1) then
    raise exception '085_provider_endpoints Down refused: a provider has more than one interface (the others would be lost). Nothing was undone. To undo anyway: PGOPTIONS=''-c app.provider_endpoints_force=on''';
  end if;
  if exists (
    select 1 from provider_endpoints e join providers p on p.id = e.provider_id
     where e.base_url is not null and e.base_url is distinct from pg_temp.pe_derived(p.base_url, p.base_as_typed, e.protocol)
  ) then
    raise exception '085_provider_endpoints Down refused: an interface has its own address (it would be lost). Nothing was undone. To undo anyway: PGOPTIONS=''-c app.provider_endpoints_force=on''';
  end if;
  if exists (
    select 1
      from providers p
      join pe_first f on f.provider_id = p.id
      cross join lateral jsonb_array_elements(case when jsonb_typeof(p.models) = 'array' then p.models else '[]'::jsonb end) as e
     where jsonb_typeof(e) = 'object'
       and (e ->> 'interfaceBy' = 'owner'
            or (jsonb_typeof(e -> 'sources') = 'array' and jsonb_array_length(e -> 'sources') > 0)
            or (jsonb_typeof(e -> 'learned') = 'object' and exists (select 1 from jsonb_object_keys(e -> 'learned') as k where k <> f.protocol)))
  ) then
    raise exception '085_provider_endpoints Down refused: a model has an interface chosen by its owner, a declaration, or something learned on another interface (they would be lost). Nothing was undone. To undo anyway: PGOPTIONS=''-c app.provider_endpoints_force=on''';
  end if;
end $$;

alter table providers add column protocol text;

-- The first interface, at its effective URL as it is now: its override; else the main address as typed; else the main address
-- when a segment names a version; else the main address with the version. An as-typed address is stored without `#`, as the
-- old schema stored it.
update providers p
   set protocol = f.protocol,
       base_url = coalesce(f.override, pg_temp.pe_derived(p.base_url, p.base_as_typed, f.protocol))
  from pe_first f
 where f.provider_id = p.id;

-- `tools` back from what was learned on that interface (the owner's own word, when there is one, wins), and every key the old
-- strict parser would refuse taken off.
update providers p
   set models = (
     select coalesce(jsonb_agg(
              case when jsonb_typeof(e) = 'object' then
                (e - 'interface' - 'interfaceBy' - 'sources' - 'learned' - 'tools')
                || case
                     when e ? 'tools' then jsonb_build_object('tools', e -> 'tools')
                     when jsonb_typeof(e -> 'learned' -> p.protocol) = 'object' and (e -> 'learned' -> p.protocol) ? 'tools'
                       then jsonb_build_object('tools', e -> 'learned' -> p.protocol -> 'tools')
                     else '{}'::jsonb
                   end
              else e end
              order by o), '[]'::jsonb)
       from jsonb_array_elements(p.models) with ordinality as t (e, o))
 where jsonb_typeof(p.models) = 'array';

-- Ratios: those learned on the first interface get their old key back; those of the other interfaces go.
delete from token_ratios r
 using providers p
 where left(r.key, char_length('provider:' || p.id || ':')) = 'provider:' || p.id || ':'
   and split_part(substr(r.key, char_length('provider:' || p.id || ':') + 1), ':', 1) in ('openai_chat', 'openai_responses', 'anthropic', 'gemini')
   and split_part(substr(r.key, char_length('provider:' || p.id || ':') + 1), ':', 1) <> p.protocol;
-- As in Up: staged, every original deleted, then inserted (a key that is still taken raises: nothing is dropped silently) and
-- checked value for value.
create temp table pe_ratios on commit drop as
  select 'provider:' || p.id || ':' || substr(r.key, char_length('provider:' || p.id || ':' || p.protocol || ':') + 1) as key,
         r.key as old_key, r.ratio, r.samples, r.updated_at
    from token_ratios r
    join providers p on left(r.key, char_length('provider:' || p.id || ':' || p.protocol || ':')) = 'provider:' || p.id || ':' || p.protocol || ':';
delete from token_ratios r using pe_ratios s where r.key = s.old_key;
insert into token_ratios (key, ratio, samples, updated_at) select key, ratio, samples, updated_at from pe_ratios;
do $$
begin
  if exists (
    select 1 from pe_ratios s left join token_ratios r on r.key = s.key
     where r.key is null or r.ratio is distinct from s.ratio or r.samples is distinct from s.samples or r.updated_at is distinct from s.updated_at
  ) then
    raise exception '085_provider_endpoints Down: a token ratio was not carried back to its old key; nothing was undone';
  end if;
end $$;
drop table pe_ratios;
update agent_runs r
   set ratio_key = 'provider:' || p.id || ':' || substr(r.ratio_key, char_length('provider:' || p.id || ':' || p.protocol || ':') + 1)
  from providers p
 where r.status in ('queued', 'running')
   and left(r.ratio_key, char_length('provider:' || p.id || ':' || p.protocol || ':')) = 'provider:' || p.id || ':' || p.protocol || ':';

alter table providers
  alter column protocol set not null,
  add constraint providers_protocol_check check (protocol in ('openai_chat', 'openai_responses', 'anthropic', 'gemini'));

drop table provider_endpoints;
alter table agent_runs drop column route;
alter table providers
  drop column listing_rev,
  drop column listing,
  drop column key_origins,
  drop column base_as_typed;

drop table pe_first;
drop function pg_temp.pe_derived(text, boolean, text);
drop function pg_temp.pe_names_version(text);
drop function pg_temp.pe_path(text);
