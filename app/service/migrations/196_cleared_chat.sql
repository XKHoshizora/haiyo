-- Up Migration
-- 清空聊天记录: the seq up to which a person cleared a chat on their own side, in one stay, as the mute (138), the pin (183) and the rest of a chat's
-- row are. No message changes: what is at it or before it is no longer this person's to see (src/conversations/store.ts `visibleAfterSql`), and
-- everybody else reads on. Only a person clears a chat, so an Agent's row never has one. Null: never cleared. `cleared_at`: when they last did.
-- What takes no seq of its own, a whisper or the line of a reply that came to nothing, stands under a message, and may have come after that one
-- was cleared: then it is still to be seen.
alter table memberships add column cleared_seq bigint, add column cleared_at timestamptz;

-- Down Migration
alter table memberships drop column cleared_seq, drop column cleared_at;
