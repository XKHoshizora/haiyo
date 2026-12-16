-- Up Migration
-- A recording goes to an Agent's model once. Whatever brings it back into a later turn (a quote from far above, 重新生成,
-- a retry), the Agent was already given it with a posted answer: this is that one fact, written with the post.
create table agent_heard (
  agent_id uuid not null references principals (id) on delete cascade,
  attachment_id uuid not null references attachments (id) on delete cascade,
  primary key (agent_id, attachment_id)
);
create index agent_heard_attachment on agent_heard (attachment_id);

-- Down Migration
drop table agent_heard;
