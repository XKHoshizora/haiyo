-- Up Migration
-- A reply nobody asked for is thought over as long as the Agent's other replies, unless its owner set a level of its own for it (null: as the
-- others). `none` was what every Agent started with, so nobody can have meant it more than the level they did choose.
alter table agents alter column proactive_reasoning drop not null, alter column proactive_reasoning drop default;
update agents set proactive_reasoning = null where proactive_reasoning = 'none';

-- Down Migration
update agents set proactive_reasoning = 'none' where proactive_reasoning is null;
alter table agents alter column proactive_reasoning set default 'none', alter column proactive_reasoning set not null;
