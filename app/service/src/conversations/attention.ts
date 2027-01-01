/**
 * A read can be behind a join, and a person can see history from before they were a member. Neither
 * changes the other. Use the same lower bound for a message asking for attention at posting and when
 * counting later. Reading the optional field by key keeps the statement valid even with 132 taken back
 * (the sync and badge reads in the 113 and 123 rollback tests). PostgreSQL's greatest ignores nulls.
 */
export const attentionAfterSql = (seat: "me" | "ms"): string =>
  `greatest(${seat}.joined_seq, (to_jsonb(${seat}) ->> 'attention_after_seq')::bigint)`;

export const unreadAfterSql = (seat: "me" | "ms"): string => `greatest(${seat}.read_seq, ${attentionAfterSql(seat)})`;

const alertSeats = (stay: string): string => `array(
  select ms.id from memberships ms join principals p on p.id = ms.principal_id and p.kind = 'human'
   where ms.conversation_id = m.conversation_id and ms.principal_id <> m.sender_id
     and ms.role = 'speaker' and m.seq > ${unreadAfterSql("ms")} and ${stay}
)`;

/**
 * Current stays only, for `insertMessage` under the conversation lock: `m.seq` is newly allocated
 * past every ended stay's `left_seq`, so `ms.left_seq is null` is exact and lets Postgres use the
 * partial index `memberships_one_current` instead of scanning past stays while holding the lock.
 */
export const currentAlertSeatsSql = alertSeats("ms.left_seq is null");

/**
 * Fallback for a stored message announced without the insert result (for example a recovered post),
 * where someone who held a seat at `m.seq` may have left since. The exit notice ends a stay, and
 * cannot itself ring. A later stay must never stand in for the one that saw the post.
 */
export const alertSeatsSql = alertSeats("(ms.left_seq is null or m.seq <= ms.left_seq)");

/** As with the seat's floor, a reading on an older schema (138 taken back) means the old behaviour.
 * A mute never changes whether something is unread inside the chat. It changes only what rings and
 * what is added to the icon. A call is a stored mention of this person, or of everybody (`callsSql`), once even if named twice. */
export const mutedSql = (seat: "me" | "ms" | "r"): string => `coalesce((to_jsonb(${seat}) ->> 'muted')::boolean, false)`;

/**
 * Whether message `m` calls `who` (SQL of a person's id): their own mention, or @所有人, which is the mention of the conversation itself
 * (shared/everybody.mjs). Only from the ids stored with the message: the words are never read again.
 */
export const callsSql = (who: string): string =>
  ["(" + who + ")", "m.conversation_id"].map((id) => `m.mentions @> jsonb_build_array(jsonb_build_object('id', ${id}::text))`).join(" or ");

/** 标为未读 and 不显示该聊天 (189), read the same way: the mark, and the seq the chat was taken off the list at (null: it is on it). */
export const markedUnreadSql = (seat: "me"): string => `coalesce((to_jsonb(${seat}) ->> 'marked_unread')::boolean, false)`;
export const hiddenSeqSql = (seat: "me"): string => `(to_jsonb(${seat}) ->> 'hidden_seq')::bigint`;

/** Read the same way, so that a sync survives 157 taken back: nobody was then taken out and left watching. */
export const removedSql = (seat: "me"): string => `coalesce((to_jsonb(${seat}) ->> 'removed')::boolean, false)`;
