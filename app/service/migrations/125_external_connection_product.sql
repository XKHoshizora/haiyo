-- Up Migration
-- One connector, several products (docs/design/2026-12-10-connector-several-products.md §2, Order step 1): the product a connection is
-- BOUND to at pairing — the owner's choice on the card, checked against what the connector said it found installed — stored with the
-- connection (`external_connections.product`). Every external Agent made on the connection is of that product (agents/external/pairing.ts
-- refuses another, under the connection's lock), the site's authenticated `ready` names it (hub.ts), and the connector checks it against
-- the one it stored before it accepts anything.
--  - Every connection there is was paired for Claude Code (the one product offered before): it becomes `claude_code`, and so does any row
--    a writer makes without naming one (the default: the pairing route names it; a test's row, or a writer from before, does not).
--  - A connection's product never changes (trigger `external_connections_product_fixed`): pairing another product is a new connection.
-- Depends on 103 (`external_connections`, the products of §9 in `external_agents.product`'s check). Nothing else changes.
alter table external_connections add column product text not null default 'claude_code';
alter table external_connections
  add constraint external_connections_product_check
  check (product in ('claude_code', 'codex', 'opencode', 'antigravity', 'deepseek_harness', 'hermes', 'dots', 'grok', 'muse'));

create function external_connections_product_fixed() returns trigger language plpgsql as $$
begin
  if new.product is distinct from old.product then
    raise exception 'external_connections: a connection''s product never changes';
  end if;
  return new;
end $$;
create trigger external_connections_product_fixed before update of product on external_connections
  for each row execute function external_connections_product_fixed();

-- Down Migration
-- (Refused while a live connection is bound to any product but Claude Code: the code before 125 reads every connection as Claude Code's,
-- so a connector from before would be offered another product's runs. 断开 those first. Otherwise every connection's product is lost —
-- all of them were Claude Code's.)
do $$
begin
  if exists (select 1 from external_connections where product <> 'claude_code' and revoked_at is null) then
    raise exception '125 down: a live connection is bound to a product other than Claude Code; disconnect it first';
  end if;
end $$;
drop trigger external_connections_product_fixed on external_connections;
drop function external_connections_product_fixed();
alter table external_connections drop constraint external_connections_product_check;
alter table external_connections drop column product;
