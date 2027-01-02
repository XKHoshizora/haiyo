-- Up Migration
-- 清空聊天记录: the seq up to which a person cleared a chat on their own side, in one stay, as the mute (138), the pin (183) and the rest of a chat's
-- row are. No message changes: what is at it or before it is no longer this person's to see (src/conversations/store.ts `visibleAfterSql`), and
-- everybody else reads on. Only a person clears a chat, so an Agent's row never has one. Null: never cleared.
alter table memberships add column cleared_seq bigint;

-- Down Migration
alter table memberships drop column cleared_seq;
