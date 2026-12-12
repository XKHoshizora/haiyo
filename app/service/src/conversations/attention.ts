/**
 * A read can be behind a join, and a person can see history from before they were a member. Neither
 * changes the other. Use the same lower bound for a message asking for attention at posting and when
 * counting later. Reading the optional field by key keeps the statement valid even with 132 taken back
 * (the sync and badge reads in the 113 and 123 rollback tests). PostgreSQL's greatest ignores nulls.
 */
export const attentionAfterSql = (seat: "me" | "ms"): string =>
  `greatest(${seat}.joined_seq, (to_jsonb(${seat}) ->> 'attention_after_seq')::bigint)`;

export const unreadAfterSql = (seat: "me" | "ms"): string => `greatest(${seat}.read_seq, ${attentionAfterSql(seat)})`;
