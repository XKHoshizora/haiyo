-- Up Migration
-- One connector, several products (docs/design/2026-12-10-connector-several-products.md §2, Order step 1): the product a connection is
-- BOUND to at pairing — the owner's choice on the card, checked against what the connector said it found installed — stored with the
-- connection (`external_connections.product`). Every external Agent made on the connection is of that product (agents/external/pairing.ts
-- refuses another, under the connection's lock), the site's authenticated `ready` names it (hub.ts), and the connector checks it against
-- the one it stored before it accepts anything.
--  - A connection there is takes the product of its Agents (`external_agents.product`) when they are all of one: the schema before
--    allowed an Agent of any product on a connection, and a connection bound to another product than its Agents' would have a connector
--    of that other product offered their runs (review, BLOCK 1). A connection with no Agent is `claude_code` (the one product offered
--    before), and so is any row a writer makes without naming one (the default: the pairing route names it; a test's row, or a writer
--    from before, does not).
--  - A connection whose Agents are of more than one product is bound to none truly: the Up REFUSES (the count said, nothing changed).
--    Move or delete those Agents first. (The column's lock, taken by the `alter` below, holds every writer of a connection or of an
--    Agent's connection off until the end: an Agent's row names its connection, so it is checked against the locked table.)
--  - A connection's product never changes (trigger `external_connections_product_fixed`, made after the fill): pairing another product
--    is a new connection.
-- Depends on 103 (`external_connections`, `external_agents` and the products of §9 in `external_agents.product`'s check). Nothing else
-- changes.
alter table external_connections add column product text not null default 'claude_code';
alter table external_connections
  add constraint external_connections_product_check
  check (product in ('claude_code', 'codex', 'opencode', 'antigravity', 'deepseek_harness', 'hermes', 'dots', 'grok', 'muse'));

do $$
declare
  mixed bigint;
begin
  select count(*) into mixed from (select 1 from external_agents group by connection_id having count(distinct product) > 1) m;
  if mixed > 0 then
    raise exception '125 up refused: % connection(s) have Agents of more than one product (a connection is bound to one); move or delete those Agents first', mixed;
  end if;
end $$;
update external_connections xc set product = a.product
  from (select connection_id, min(product) as product from external_agents group by connection_id) a
 where a.connection_id = xc.id and xc.product <> a.product;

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
-- (Refused while a live connection is bound to any product but Claude Code, or while any Agent of another product is not deleted — its
-- connection revoked or not: the code before 125 reads every connection as Claude Code's, and pairs an Agent again without asking its
-- product, so a connector from before would be offered that product's runs (review, BLOCK 2). 断开 those connections and delete those
-- Agents first. The table's lock is taken BEFORE the check, so no confirmation binds a connection between the check and the drop (an
-- Agent's row names its connection: it waits on the same lock). Otherwise every connection's product is lost — all of them were Claude
-- Code's.)
lock table external_connections in access exclusive mode;
do $$
declare
  live bigint;
  kept bigint;
begin
  select count(*) into live from external_connections where product <> 'claude_code' and revoked_at is null;
  select count(*) into kept from external_agents xa join agents a on a.principal_id = xa.agent_id where xa.product <> 'claude_code' and a.deleted_at is null;
  if live > 0 or kept > 0 then
    raise exception '125 down refused: % live connection(s) bound to a product other than Claude Code, % Agent(s) of another product not deleted; disconnect those connections and delete those Agents first', live, kept;
  end if;
end $$;
drop trigger external_connections_product_fixed on external_connections;
drop function external_connections_product_fixed();
alter table external_connections drop constraint external_connections_product_check;
alter table external_connections drop column product;
