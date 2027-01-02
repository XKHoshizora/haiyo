/**
 * A read can be behind a join, and a person can see history from before they were a member. Neither
 * changes the other. Use the same lower bound for a message asking for attention at posting and when
 * counting later. Reading the optional field by key keeps the statement valid even with 132 taken back
 * (the sync and badge reads in the 113 and 123 rollback tests). PostgreSQL's greatest ignores nulls.
 */
export const attentionAfterSql = (seat: "me" | "ms"): string =>
  `greatest(${seat}.joined_seq, (to_jsonb(${seat}) ->> 'attention_after_seq')::bigint)`;

/** The seq up to which this person cleared the chat on their own side (清空聊天记录, 196), read the same way; null: never. Which messages that leaves them is `visibleAfterSql`'s to say (store.ts). */
export const clearedSeqSql = (seat: "vis" | "me" | "ms"): string => `(to_jsonb(${seat}) ->> 'cleared_seq')::bigint`;
/** When they last cleared it, read the same way. */
export const clearedAtSql = (seat: "me"): string => `(to_jsonb(${seat}) ->> 'cleared_at')::timestamptz`;
/**
 * The same for what takes no seq of its own but stands under a message, a whisper or the line of a reply that came to nothing, and was there at
 * `at`: up to which seq it went with the chat. Null: it did not, for it came after they cleared it. To the millisecond, as a client is told
 * both times: it goes by the same rule.
 */
export const clearedAsOfSql = (seat: "me", at: string): string =>
  `case when date_trunc('milliseconds', ${at}) <= ${clearedAtSql(seat)} then ${clearedSeqSql(seat)} end`;

/** (What was cleared is not there to be read: none of it is unread, though the read marker, which the others see, stays where it was.) */
export const unreadAfterSql = (seat: "me" | "ms"): string => `greatest(${seat}.read_seq, ${attentionAfterSql(seat)}, ${clearedSeqSql(seat)})`;

/** Whether the mentions stored with message `m` name `who` (SQL of an id). Only the ids: the words are never read again. */
const namesSql = (who: string): string => `m.mentions @> jsonb_build_array(jsonb_build_object('id', ${who}::text))`;
/** …everybody: @所有人 is the mention of the conversation itself (shared/everybody.mjs). */
const everybodySql = namesSql("m.conversation_id");

/** The seats a message can ring: those who speak there, and by @所有人 (`everybody`) also those who only watch. */
const alertSeats = (stay: string, everybody: string): string => `array(
  select ms.id from memberships ms join principals p on p.id = ms.principal_id and p.kind = 'human'
   where ms.conversation_id = m.conversation_id and ms.principal_id <> m.sender_id
     and (ms.role = 'speaker' or ${everybody}) and m.seq > ${unreadAfterSql("ms")} and ${stay}
)`;

/**
 * Current stays only, for `insertMessage` under the conversation lock: `m.seq` is newly allocated
 * past every ended stay's `left_seq`, so `ms.left_seq is null` is exact and lets Postgres use the
 * partial index `memberships_one_current` instead of scanning past stays while holding the lock.
 */
export const currentAlertSeatsSql = alertSeats("ms.left_seq is null", everybodySql);

/**
 * Fallback for a stored message announced without the insert result (for example a recovered post),
 * where someone who held a seat at `m.seq` may have left since. The exit notice ends a stay, and
 * cannot itself ring. A later stay must never stand in for the one that saw the post.
 * (`m` is there the event as the push lists it, with the ids it names as `mentioned`: push/notify.ts `messageTargets`.)
 */
export const alertSeatsSql = alertSeats("(ms.left_seq is null or m.seq <= ms.left_seq)", "m.conversation_id = any(m.mentioned)");

/** As with the seat's floor, a reading on an older schema (138 taken back) means the old behaviour.
 * A mute never changes whether something is unread inside the chat. It changes only what rings and
 * what is added to the icon. A call is a stored mention of this person, or of everybody (`callsSql`), once even if named twice. */
export const mutedSql = (seat: "me" | "ms" | "r"): string => `coalesce((to_jsonb(${seat}) ->> 'muted')::boolean, false)`;

/** Whether message `m` calls `who` (SQL of a person's id): their own mention, or @所有人. */
export const callsSql = (who: string): string => `${namesSql(`(${who})`)} or ${everybodySql}`;

/** 标为未读 and 不显示该聊天 (189), read the same way: the mark, and the seq the chat was taken off the list at (null: it is on it). */
export const markedUnreadSql = (seat: "me"): string => `coalesce((to_jsonb(${seat}) ->> 'marked_unread')::boolean, false)`;
export const hiddenSeqSql = (seat: "me"): string => `(to_jsonb(${seat}) ->> 'hidden_seq')::bigint`;

/** Read the same way, so that a sync survives 157 taken back: nobody was then taken out and left watching. */
export const removedSql = (seat: "me"): string => `coalesce((to_jsonb(${seat}) ->> 'removed')::boolean, false)`;
