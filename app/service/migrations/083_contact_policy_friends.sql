-- Up Migration
-- An Agent's friends may use it directly (the owner's decision, 2026-12-05): a new Agent's 「谁可以添加<Agent 名>」 is
-- 「我的好友可以直接添加」 (`contacts`, no picks) — every friend of the owner is let in at once, anyone else still asks (agent-contacts.ts
-- `addContact`, rules 5 to 7, unchanged). agents/conversation.ts `createAgent` writes the same value (DEFAULT_CONTACT_POLICY).
alter table agents alter column contact_policy set default 'contacts';
-- Every Agent on `ask` moves to it. Nothing records whether an owner chose `ask` or left 075's default (applyPolicy writes the column
-- and no trace of who set it), so every `ask` row moves (the site has no real users yet; the owner accepted it). The outcome is that of
-- the owner pressing 「我的好友可以直接添加」 on the setting (applyPolicy, `ask` -> `contacts` with no picks): the picks are replaced by none,
-- no row ends, and none is created — a request waiting on such an Agent, a friend's too, stays a request for the owner to answer.
delete from agent_contact_picks p using agents a where a.principal_id = p.agent_id and a.contact_policy = 'ask';
update agents set contact_policy = 'contacts', contact_picked = false where contact_policy = 'ask';

-- Down Migration
-- Only the default goes back: the Agents the Up moved stay on `contacts` (nothing tells them from an owner's own choice since).
alter table agents alter column contact_policy set default 'ask';
