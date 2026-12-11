-- Up Migration
-- The Haiyo page in DeepSeek Harness shows and writes the owner's own chat with the Agent (docs/design/2026-12-11-dsh-plugin-own-chat.md
-- revision 2, §How 1): `external_agents.owner_chat`, THE GRANT — whether the page on the computer this Agent is bound to may read and
-- write the owner's one-to-one conversation with it (agents/external/chat.ts: two signed requests, each checked fresh against this row).
-- Set only by the owner on the web, by a request that says so, for a product connected through a plugin (profile.ts `routeOf`): at the
-- Agent's creation, or at the 确认 of pairing it again — the new binding takes what that 确认 carried, never the old value. 断开 and a delete
-- clear it (pairing.ts `detach`). Every row there is, and every row a writer makes without naming it: false.
-- Depends on 103 (`external_agents`). Nothing else changes.
alter table external_agents add column owner_chat boolean not null default false;

-- Down Migration
-- Drops the column: every grant is lost, and the plugin page's chat is refused (the code before 126 has no such routes). No other row
-- changes.
alter table external_agents drop column owner_chat;
