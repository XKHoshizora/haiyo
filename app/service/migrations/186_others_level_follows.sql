-- Up Migration
-- A reply somebody else called for is thought over as its owner chose for the Agent, unless they set a level of its own for it (null: as the
-- Agent's own; the owner, 2026-12-24). `none` was what every Agent started with, and one that says the very level its owner chose follows it.
alter table agents alter column others_reasoning drop not null, alter column others_reasoning drop default;
update agents set others_reasoning = null where others_reasoning = 'none' or others_reasoning = reasoning;

-- Down Migration
update agents set others_reasoning = 'none' where others_reasoning is null;
alter table agents alter column others_reasoning set default 'none', alter column others_reasoning set not null;
