-- Up Migration
-- External Agents (design 2026-12-01 revision 4, §2.1 Records; task S1 — the design's "081", the next free number here). An external
-- Agent is an ordinary Agent row whose replies its owner's own product produces (`agents.producer = 'external'`): the site's worker
-- never claims its runs (src/agents/port-impl.ts `claimNext`, recovery and the stale-run sweep pass them by), and it has no model of
-- its own. What this adds, nothing switched on (no route makes an external Agent yet):
--  - `agents.producer` ('site' | 'external'; no route changes it: §9 "turning a site Agent external" is not in v1), an external Agent
--    without a model (`agents_external_no_model`);
--  - `agent_runs.producer`, the run's Agent's producer frozen as the run is made (trigger `agent_runs_producer`: no writer names it), and
--    the delivery and claim columns of §2.4, §4.2 and §5.1 (`offered_at`, `offer_id`, `attempt`, `offers`, `generation`, `socket_seq`,
--    `accepted_at`, `lease_until`, `deadline_at` with `outcome_at_deadline`, `claimed_by`, `claimed_at`) and `fetched` (§3.2: what of the
--    run's plan was served, its cumulative allowance), each null or 0 on every run there is and on every in-site run;
--  - the tables `external_connections` (a paired computer, a plugin or a hosted assistant's OAuth client: its generation and socket
--    fence), `external_pairings` (a pairing code, 10 minutes, single use), `external_agents` (what the Agent is: product, family, route,
--    declared and seen billing, the form its experiment earned, the processor, the doorbell, the schedule) and `external_sessions`
--    (§3.4: one product session per Agent and conversation, its epoch and prefix digest).
--  - (S1 fix round 1, I7) §2.1's `external_tokens` (run tokens; a hosted Agent's access and refresh tokens, by refresh family, sender-bound
--    by `dpop_jkt`, `rotated_from`; hashed at rest) and `external_wakes` (one row a run: a wake is deduplicated before any spend, §5.1) —
--    the records M1's handler writes.
-- Already elsewhere: `agent_runs.billing` and the `source` checks (102), the asks (100), the 留言 (101).
alter table agents add column producer text not null default 'site';
alter table agents
  add constraint agents_producer_check check (producer in ('site', 'external')),
  -- The site cannot see the product's model: an external Agent has none of its own (S3 report, round 4 need: the relay's in-site
  -- query finds an Agent by its model, so an external one must never have one).
  add constraint agents_external_no_model check (producer = 'site' or model_source is null);

-- `offered_at` only when it is absent: S3's and S4's tests (authority-runs, waiting) add it to a test database themselves when this
-- migration is not there; no released database has it. 103 records that IT added the column (a comment on it, as 102 does for
-- `billing`), and its Down drops only a column so marked (S1 fix round 1, I7).
do $$
begin
  if not exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'agent_runs' and column_name = 'offered_at') then
    alter table agent_runs add column offered_at timestamptz;
    comment on column agent_runs.offered_at is '103_external_agents';
  end if;
end $$;
alter table agent_runs
  add column producer text not null default 'site',
  add column offer_id uuid,
  add column attempt integer not null default 0,
  add column offers integer not null default 0,
  add column generation bigint,
  add column socket_seq bigint,
  add column accepted_at timestamptz,
  add column lease_until timestamptz,
  add column deadline_at timestamptz,
  add column outcome_at_deadline text,
  add column claimed_by text,
  add column claimed_at timestamptz,
  add column fetched jsonb;
alter table agent_runs
  add constraint agent_runs_producer_check check (producer in ('site', 'external')),
  add constraint agent_runs_attempts_counted check (attempt >= 0 and offers >= 0),
  -- §2.4: a deadline is stored with its outcome, both absolute, at queue time.
  add constraint agent_runs_deadline_outcome check ((deadline_at is null) = (outcome_at_deadline is null)),
  add constraint agent_runs_claimed check ((claimed_by is null) = (claimed_at is null));

-- The run's producer is its Agent's, as the run is made (a persona draft has no Agent: `site`). Never written by any statement.
create function agent_runs_producer() returns trigger language plpgsql as $$
begin
  new.producer := coalesce((select a.producer from agents a where a.principal_id = new.agent_id), 'site');
  return new;
end $$;
create trigger agent_runs_producer before insert on agent_runs for each row execute function agent_runs_producer();
create function agent_runs_producer_fixed() returns trigger language plpgsql as $$
begin
  if new.producer is distinct from old.producer then
    raise exception 'agent_runs: a run''s producer never changes';
  end if;
  return new;
end $$;
create trigger agent_runs_producer_fixed before update of producer on agent_runs for each row execute function agent_runs_producer_fixed();

create table external_connections (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references principals (id) on delete cascade,
  kind text not null check (kind in ('connector', 'plugin', 'oauth')),
  label text not null default '',
  -- A local connection: the machine the owner named at pairing, and its Ed25519 public key. A hosted one: its OAuth client.
  machine text,
  public_key text,
  oauth_client text,
  -- Raised at every 断开, delete and re-pair: a run, an offer or a token of an older generation is dead (§2.2).
  generation bigint not null default 1 check (generation >= 1),
  -- Raised for each authenticated socket (§4.2 fences).
  socket_seq bigint not null default 0 check (socket_seq >= 0),
  client_version text,
  capabilities jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  revoked_at timestamptz,
  constraint external_connections_local check (kind = 'oauth' or (public_key is not null and machine is not null and oauth_client is null)),
  constraint external_connections_hosted check (kind <> 'oauth' or (oauth_client is not null and public_key is null))
);
create index external_connections_owner on external_connections (owner_id);

create table external_pairings (
  -- 8 characters, 10 minutes, single use, bound to the signed-in owner (§4.1).
  code text primary key check (char_length(code) = 8),
  owner_id uuid not null references principals (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  claimed_key text,
  claimed_machine text,
  claimed_at timestamptz,
  confirmed_at timestamptz,
  constraint external_pairings_ten_minutes check (expires_at <= created_at + interval '10 minutes'),
  constraint external_pairings_claim check ((claimed_key is null) = (claimed_at is null) and (claimed_key is null) = (claimed_machine is null)),
  constraint external_pairings_confirmed_after_claim check (confirmed_at is null or claimed_at is not null)
);
create index external_pairings_owner on external_pairings (owner_id);

create table external_agents (
  agent_id uuid primary key references principals (id) on delete cascade,
  connection_id uuid not null references external_connections (id) on delete cascade,
  product text not null check (product in ('claude_code', 'codex', 'opencode', 'antigravity', 'deepseek_harness', 'hermes', 'dots', 'grok', 'muse')),
  family text not null check (family in ('local', 'hosted')),
  route text not null check (route in ('cli', 'acp', 'plugin', 'mcp', 'pap')),
  -- Declared at connect (§8.2); a hosted assistant's is the vendor's.
  billing text not null check (billing in ('subscription', 'key', 'vendor')),
  -- What the latest self-check read (§4.5).
  billing_seen text not null default 'unknown' check (billing_seen in ('subscription', 'key', 'unknown')),
  -- What the product's experiment earned (§4.5); every product starts reduced.
  form text not null check (form in ('full', 'owner_only', 'unconfined')),
  form_why text,
  -- The owner's choice at connection for the unconfined form only (§4.5).
  context_choice text check (context_choice in ('all', 'owner_words')),
  -- The company that processes what it reads (§3.5), and when it was last read.
  processor text,
  processor_at timestamptz,
  -- A hosted doorbell key (§5.1): encrypted (providers/crypto.ts), never shown.
  doorbell text,
  doorbell_rotated_at timestamptz,
  schedule jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint external_agents_hosted_vendor check ((family = 'hosted') = (billing = 'vendor')),
  constraint external_agents_hosted_route check ((family = 'hosted') = (route in ('mcp', 'pap'))),
  constraint external_agents_choice check ((form = 'unconfined') = (context_choice is not null)),
  constraint external_agents_doorbell check (doorbell is not null or doorbell_rotated_at is null)
);
create index external_agents_connection on external_agents (connection_id);

create table external_sessions (
  agent_id uuid not null references principals (id) on delete cascade,
  conversation_id uuid not null references conversations (id) on delete cascade,
  epoch integer not null default 1 check (epoch >= 1),
  prefix_digest text,
  prefix_upto bigint,
  updated_at timestamptz not null default now(),
  primary key (agent_id, conversation_id),
  constraint external_sessions_prefix check ((prefix_digest is null) = (prefix_upto is null))
);

-- §5.1: a run token (`run`: of one run, dead once the run leaves `running`) or a hosted Agent's OAuth token (`access`, `refresh`: of a
-- refresh family — a reused refresh token revokes its whole family; `agent_runs.claimed_by` names the family). Bound to (owner, Agent,
-- connection) and the connection's generation at issue (void at 断开); sender-bound by `dpop_jkt` where the client supports it. Only a
-- hash of the token is kept.
create table external_tokens (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('run', 'access', 'refresh')),
  owner_id uuid not null references principals (id) on delete cascade,
  agent_id uuid not null references principals (id) on delete cascade,
  connection_id uuid not null references external_connections (id) on delete cascade,
  run_id uuid references agent_runs (id) on delete cascade,
  family uuid,
  token_hash text not null unique,
  dpop_jkt text,
  rotated_from uuid references external_tokens (id) on delete set null,
  generation bigint not null check (generation >= 1),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  revoked_at timestamptz,
  constraint external_tokens_run check ((kind = 'run') = (run_id is not null)),
  constraint external_tokens_family check (kind = 'run' or family is not null)
);
create index external_tokens_agent on external_tokens (agent_id) where revoked_at is null;
create index external_tokens_family on external_tokens (family) where family is not null;
create index external_tokens_run on external_tokens (run_id) where run_id is not null;

-- §5.1 Wakes: `insert … on conflict do nothing` — only an inserted row rings the door.
create table external_wakes (
  run_id uuid primary key references agent_runs (id) on delete cascade,
  sent_at timestamptz not null default now()
);

-- (S1 fix round 2, I3) Which preparer admitted an external run (src/agents/port-impl.ts `admitExternalRun`): set with its admission, in
-- that transaction. Only that preparer may serve it or end it; another finds it `taken` and does nothing. Null on every in-site run.
alter table agent_runs add column prepared_by text;

-- (S1 fix round 2, I5) The owner's notice that others' use reached their number (`others_limit_reached`), DUE: written in the very
-- transaction that refused an external run at its admission (that transaction holds the owner's account, so the notice itself — which
-- takes the Agent's own conversation — is appended after commit, from this row, and the row deleted with it). A crash between the two
-- leaves the row: `deliverDueNotices` appends it then. One row a run.
create table external_notices_due (
  run_id uuid primary key references agent_runs (id) on delete cascade,
  owner_id uuid not null references principals (id) on delete cascade,
  agent_id uuid not null references principals (id) on delete cascade,
  points_micro bigint not null check (points_micro >= 0),
  due_at timestamptz not null default now()
);

-- Down Migration
-- (Every external Agent's connection, pairing, product, form, sessions, tokens and wakes are lost for good, and so are its runs'
-- delivery and claim state; an external Agent left behind becomes an ordinary Agent with no model, which replies to nothing until its
-- owner chooses one. `offered_at` goes only when 103's Up added it. The two tables fix round 1 added are dropped `if exists`: a lane
-- database ran this migration before they were in it; so are fix round 2's table and column, and for the same reason. A notice still
-- due is lost with its table.)
drop table if exists external_notices_due;
alter table agent_runs drop column if exists prepared_by;
drop table if exists external_wakes;
drop table if exists external_tokens;
drop table external_sessions;
drop table external_agents;
drop table external_pairings;
drop table external_connections;
drop trigger agent_runs_producer_fixed on agent_runs;
drop function agent_runs_producer_fixed();
drop trigger agent_runs_producer on agent_runs;
drop function agent_runs_producer();
alter table agent_runs
  drop constraint agent_runs_claimed,
  drop constraint agent_runs_deadline_outcome,
  drop constraint agent_runs_attempts_counted,
  drop constraint agent_runs_producer_check;
alter table agent_runs
  drop column fetched,
  drop column claimed_at,
  drop column claimed_by,
  drop column outcome_at_deadline,
  drop column deadline_at,
  drop column lease_until,
  drop column accepted_at,
  drop column socket_seq,
  drop column generation,
  drop column offers,
  drop column attempt,
  drop column offer_id,
  drop column producer;
do $$
begin
  if exists (
    select 1 from pg_attribute a
     where a.attrelid = 'agent_runs'::regclass and a.attname = 'offered_at' and not a.attisdropped
       and col_description(a.attrelid, a.attnum) = '103_external_agents'
  ) then
    alter table agent_runs drop column offered_at;
  end if;
end $$;
alter table agents
  drop constraint agents_external_no_model,
  drop constraint agents_producer_check;
alter table agents drop column producer;
