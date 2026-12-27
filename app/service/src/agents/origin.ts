/**
 * A zero-call run made from a message, its origin (`agent_runs.origin_seq`; T2 fix 2, R1): a reply nobody asked for (its seed, the
 * message it was decided on: agents/proactive/decide.ts; runs.ts `queueRun` states it for every lane `proactive` row), or its owner's
 * 重试 of one (runs.ts `retryRun`, which copies it). STATED on the row as it is made, never inferred from its shape: a call reply with
 * every call refused is no origin run (and is never queued: runs.ts `scheduleAutoRetry`, `retryRun`). It answers no call: nothing is
 * refused for its origin (`begin` holds no call of it to the access decision, its post none), its system text is an unasked reply's
 * (no line about calls, no instruction to answer whoever wrote @ it), its post quotes nothing, and its context shows the origin as a
 * call's message is shown (context.ts `callsSeen`). `r`: an `agent_runs` alias.
 */
export const originOnlySql = (r: string): string => `(${r}.origin_seq is not null)`;

/** `originOnlySql` of a run as it is read (`origin_seq`). */
export const originOnly = (run: { origin_seq: string | number | null }): boolean => run.origin_seq !== null;

/**
 * SQL: the people's lines a turn of a group of Agents answers itself: its cause's own and those kept under it (friends/groups.ts
 * `GroupCause`, `older`), never the ones it only inherits (`asked`: a person's question somebody else answered). Null for every other run,
 * and for a turn no person's line caused. `r`: an `agent_runs` alias.
 */
export const personLinesSql = (r: string): string =>
  `case when ${r}.agent_group_revision is not null and ${r}.group_cause ->> 'writer' = 'person' then array(
    select (line #>> '{}')::bigint from jsonb_path_query(${r}.group_cause, 'strict $.**.seq') line) end`;

/**
 * Whether a run spoke unasked — although nobody addressed it: no @, no question to it or to everybody that counted as addressing it,
 * no errand, no follow-up of an action it announced itself. THE one reading of 「主动」, for the 「主动回复」 on its owner's copy of
 * the reply (messages/read.ts) and for 「其中主动说了」 in what the Agent did (agents/activity.ts), so that the two never disagree.
 * Read from the run's recorded cause, never from its lane alone: every turn in a friend chat or an Agent group travels in the
 * proactive lane, an answer to a direct mention too. So a friend chat's turn is unasked only as its opener (the hello, or START's), an
 * Agent group's only when its recorded cause says it adds something, opens the room or brings something up into a quiet one (an opening recorded before migration 142 has
 * no cause but its notice as its origin, and still counts; a turn of unknown cause never does), and any other reply when nobody called
 * for it (lane `proactive`) or it is its owner's 重试 of such a reply (its origin). `r`: an `agent_runs` alias.
 */
export const unaskedSql = (r: string): string =>
  `(case when ${r}.errand_id is not null or ${r}.follow_up_of is not null then false
         when ${r}.friendship_id is not null then coalesce(${r}.opener in ('hello', 'start'), false)
         when ${r}.agent_group_revision is not null
           then coalesce(${r}.group_cause ->> 'why' in ('adds', 'opening', 'start'), ${r}.group_cause is null and ${originOnlySql(r)})
         else ${r}.lane = 'proactive' or ${originOnlySql(r)} end)`;

/**
 * The columns `unaskedSql` reads, with their types, for a reader that must still serve a schema rolled back before some of them
 * (messages/read.ts: `group_cause` is 142's, `follow_up_of` 146's): `jsonb_to_record(to_jsonb(<run>)) as <alias> (UNASKED_COLUMNS)` has
 * each of them, null where the schema has none, and `unaskedSql(<alias>)` reads them there. A column `unaskedSql` comes to read that is
 * not listed here fails every such read at once (no column of that name on the alias).
 */
export const UNASKED_COLUMNS =
  "errand_id uuid, follow_up_of uuid, friendship_id uuid, opener text, agent_group_revision integer, group_cause jsonb, lane text, origin_seq bigint";
