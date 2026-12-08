-- Up Migration
-- External Agents (design 2026-12-01 §4.5 Forms; wiring 2026-12-08 "Form", as changed 2026-12-07): Claude Code on a subscription earns
-- `full` — the E1 addendum (.superpowers/sdd/2026-11-22-polish/ext-exp-E1b-claude.md) showed, through the connector's own launch beside
-- a privileged personal session and with a widened configuration, that no tool but the site's is reachable and nothing of the owner's is
-- loaded. New Agents take it from `FORMS` (src/agents/external/profile.ts); this moves the ones made before, in `owner_only`, with it,
-- so their owner can now 让它处理 the 留言 others left. Nothing else of theirs changes: on a subscription others' calls are still 留言
-- (the standing is read from billing, not from the form), and no Agent of another product or billing is touched.
--
-- Depends on 103 (`external_agents`). `form_why` is written by nothing and left as it is.
update external_agents
   set form = 'full', updated_at = now()
 where product = 'claude_code' and billing = 'subscription' and form = 'owner_only';

-- Down Migration
-- Every Claude Code Agent on a subscription goes back to `owner_only` — also one made after the Up, as the code before it made them all:
-- its owner can no longer release its 留言 (the release routes refuse 409 owner_only); the 留言 themselves stay, and expire or are
-- ignored as before. A released call whose run was not offered yet waits again at that offer (a successor 留言, as when a form drops
-- meanwhile); a run already offered ends as it would have.
update external_agents
   set form = 'owner_only', updated_at = now()
 where product = 'claude_code' and billing = 'subscription' and form = 'full';
