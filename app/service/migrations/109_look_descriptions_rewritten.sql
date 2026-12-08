-- Up Migration
-- The Agent's look (design 2026-12-07 §3; the owner's correction of 2026-12-07): the writer's instruction used to ask for an account of
-- the PICTURE (art style, framing, background, the pose of the moment); it now asks for the character's own appearance, which the Agent
-- says about itself. A description the writer wrote under the earlier instruction is written again: its look is queued, the writer
-- (agents/look-writer.ts) claims it as any queued job and replaces the text when its call ends — until then the earlier text stays.
-- An owner's own text (`description_source = 'owner'`) is never touched, nor a look with a job already under way.
--
-- Depends on the look's table (`agent_looks`). Nothing else changes.
update agent_looks
   set job = 'queued', job_lease_until = null, updated_at = now()
 where state <> 'none' and description_source = 'writer' and job = 'idle';

-- Down Migration
-- Nothing to undo: a queued job only writes the description again.
