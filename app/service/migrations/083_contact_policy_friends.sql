-- Up Migration
-- An Agent's friends may use it directly (the owner's decision, 2026-12-05): a new Agent's 「谁可以添加<Agent 名>」 is
-- 「我的好友可以直接添加」 (`contacts`, no picks) — every friend of the owner is let in at once, anyone else still asks (agent-contacts.ts
-- `addContact`, rules 5 to 7, unchanged). agents/conversation.ts `createAgent` writes the same value (DEFAULT_CONTACT_POLICY).
alter table agents alter column contact_policy set default 'contacts';
-- An Agent on `ask` moves to it only when nothing tells its `ask` from 075's default (the site has no real users yet; the owner
-- accepted that those follow the new default). An `ask` the owner demonstrably wrote keeps: a contact row ended `narrowed` (the owner
-- narrowed from `contacts` to it), `contact_picked` true, or saved picks (only the setting writes either). The outcome for a moved
-- Agent is that of the owner pressing 「我的好友可以直接添加」 (applyPolicy, `ask` -> `contacts` with no picks): no row ends, none is
-- created — a request waiting on such an Agent, a friend's too, stays a request for the owner to answer.
update agents a set contact_policy = 'contacts', contact_picked = false
where a.contact_policy = 'ask' and not a.contact_picked
  and not exists (select 1 from agent_contact_picks p where p.agent_id = a.principal_id)
  and not exists (select 1 from agent_contacts c where c.agent_id = a.principal_id and c.end_reason = 'narrowed');

-- Down Migration
-- Only the default goes back: the Agents the Up moved stay on `contacts` (nothing tells them from an owner's own choice since).
alter table agents alter column contact_policy set default 'ask';
