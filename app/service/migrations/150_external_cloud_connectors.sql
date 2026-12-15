-- Up Migration
-- An assistant in a vendor's cloud, connected by URL (docs/design/2026-12-13-haiyo-mcp-connector.md, "First slice, 2026-12-16"): what the
-- sign-in Haiyo serves it needs, and an external Agent that is hosted AND on its owner's own subscription.
--  - The products `claude_app` (Claude's apps) and `chatgpt` (ChatGPT, dots among it) join the two checks that list them (103, 125).
--    `grok`, `dots` and `muse` are there since 103.
--  - 103 held a hosted Agent to be the vendor's to pay for, and that standing answers strangers by itself. An assistant its owner
--    connected spends the owner's own allowance and answers only the owner. So a hosted Agent may now be on a subscription too, only
--    through MCP, and then only ever in the form that answers its owner alone: that row cannot say otherwise, whoever writes it.
--  - `external_oauth_clients`: a client registered by itself (RFC 7591) with the one address a code may be sent to. Nothing the client
--    said of itself is kept: neither its name nor a link. The product is read from the address.
--  - `external_oauth_requests`: one sign-in, from the vendor's request to the code it is exchanged for. Its handle and its code are kept
--    as hashes only. It belongs to the one session that opened it first.
-- The tokens themselves are 103's `external_tokens` (`access`, `refresh`), one family per connection.
alter table external_agents drop constraint external_agents_product_check;
alter table external_agents add constraint external_agents_product_check
  check (product in ('claude_code', 'codex', 'opencode', 'antigravity', 'deepseek_harness', 'hermes', 'dots', 'grok', 'muse', 'claude_app', 'chatgpt'));
alter table external_connections drop constraint external_connections_product_check;
alter table external_connections add constraint external_connections_product_check
  check (product in ('claude_code', 'codex', 'opencode', 'antigravity', 'deepseek_harness', 'hermes', 'dots', 'grok', 'muse', 'claude_app', 'chatgpt'));

alter table external_agents drop constraint external_agents_hosted_vendor;
alter table external_agents add constraint external_agents_hosted_vendor check (
  case when family = 'hosted' then billing = 'vendor' or (billing = 'subscription' and route = 'mcp' and form = 'owner_only')
       else billing <> 'vendor' end
);

create table external_oauth_clients (
  id uuid primary key default gen_random_uuid(),
  product text not null,
  redirect_uri text not null,
  created_at timestamptz not null default now()
);

create table external_oauth_requests (
  handle_hash text primary key,
  client_id uuid not null references external_oauth_clients (id) on delete cascade,
  state text,
  code_challenge text not null,
  created_at timestamptz not null default now(),
  -- Ten minutes to sign in and choose.
  expires_at timestamptz not null,
  -- The person and the one session that opened it. No key to the session: signing out deletes that row, and the exchange finds it gone.
  owner_id uuid references principals (id) on delete cascade,
  login text,
  -- What the owner chose, and the binding the Agent had then: a code never replaces a connection made after the choice.
  agent_id uuid references principals (id) on delete cascade,
  replaces uuid,
  replaces_generation bigint,
  code_hash text unique,
  code_expires_at timestamptz,
  -- Answered: refused by the owner, or its code presented (once, whatever came of it).
  ended_at timestamptz,
  -- What the code was exchanged for: the code shown again ends it.
  connection_id uuid,
  constraint external_oauth_requests_opened check ((owner_id is null) = (login is null)),
  constraint external_oauth_requests_code check ((code_hash is null) = (code_expires_at is null) and (code_hash is null) = (agent_id is null) and (code_hash is null or owner_id is not null))
);
create index external_oauth_requests_client on external_oauth_requests (client_id);

-- Down Migration
-- (Refused while an assistant is connected this way, or an Agent made for one is not deleted: the code before 150 reads a hosted Agent as
-- one its vendor pays for and lets it answer strangers by itself. Disconnect and delete those Agents first. Every registration and
-- every sign-in under way is lost: the vendor's app signs in again. The rows of deleted Agents keep what they say, so the old checks
-- come back for new rows only.)
lock table external_connections, external_agents in access exclusive mode;
do $$
declare
  live bigint;
  kept bigint;
begin
  select count(*) into live from external_connections where kind = 'oauth' and revoked_at is null;
  select count(*) into kept from external_agents xa join agents a on a.principal_id = xa.agent_id
   where xa.family = 'hosted' and xa.billing = 'subscription' and a.deleted_at is null;
  if live > 0 or kept > 0 then
    raise exception '150 down refused: % assistant(s) connected by URL, % Agent(s) of that kind not deleted; disconnect and delete them first', live, kept;
  end if;
end $$;
drop table external_oauth_requests;
drop table external_oauth_clients;
alter table external_agents drop constraint external_agents_hosted_vendor;
alter table external_agents add constraint external_agents_hosted_vendor check ((family = 'hosted') = (billing = 'vendor')) not valid;
alter table external_agents drop constraint external_agents_product_check;
alter table external_agents add constraint external_agents_product_check
  check (product in ('claude_code', 'codex', 'opencode', 'antigravity', 'deepseek_harness', 'hermes', 'dots', 'grok', 'muse')) not valid;
alter table external_connections drop constraint external_connections_product_check;
alter table external_connections add constraint external_connections_product_check
  check (product in ('claude_code', 'codex', 'opencode', 'antigravity', 'deepseek_harness', 'hermes', 'dots', 'grok', 'muse')) not valid;
