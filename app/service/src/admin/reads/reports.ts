import type { Tx } from "../../db.ts";
import { operatorDisabledSql } from "../../principals/active.ts";
import { handleOf } from "../../principals/store.ts";
import { ownAgentSql, type ReportOutcome, type ReportReason } from "../../social/reports.ts";
import type { Page } from "./people.ts";

/**
 * 举报 (§1.2, §2f): the queue needs the ids, the time and the category. A report's decision is history; whether the Agent is disabled
 * NOW is a separate question (a second report, a later 恢复 Agent, a deletion). The two flags are what the page needs to offer recovery.
 *
 * 2026-12-12, the owner's ruling (§1.2, revision 2 item 14): for an operator who also holds `people.read` — the permission that already
 * opens a person's page, display name and all — each row also says WHO: the Agent, its owner and the reporter, each a display name and a
 * handle (the owner with their id, whose page an Agent's name opens). Without `people.read` the row carries the ids alone, as before
 * (the three fields absent). A principal that is gone — an Agent deleted (its name part is free at once: the full handle may name
 * another Agent now), a person erased (`erasures`, §3 C) — is null; the ids stay. Reading the list writes no audit row: it is metadata
 * that `people.read` opens anyway. No note, conversation, picture or file key is read here, even for someone with reports.material:
 * those come only through 查看举报材料, recorded.
 */
interface Who {
  name: string;
  handle: string;
}
interface ReportRow {
  id: string;
  /** What it is of (migration 150): an Agent, a person, a group or a message; `look` in the looks' queue. */
  kind: "agent" | "person" | "group" | "message" | "look";
  /** The Agent reported, or the Agent that wrote the message reported; null for a person's or a group's report. */
  agentId: string | null;
  /** The person reported, or the person who wrote the message reported; null otherwise. */
  personId: string | null;
  /** The group reported, or the conversation of the message reported; null otherwise. */
  conversationId: string | null;
  /** Whether the reporter attached the message (its words are material: 查看举报材料). */
  attached: boolean;
  /** Whether it is of what the reporter's own Agent said: disabling that Agent changes nothing for its owner. */
  ownAgent: boolean;
  reporterId: string;
  createdAt: string;
  reason: ReportReason | "look";
  /** `files`: closed by removing some files of the message, which stands (stored `hidden`, as the message's own removal is). */
  outcome: ReportOutcome | "files" | null;
  disabled: boolean;
  agentGone: boolean;
  /** Only with `people.read`. */
  agent?: Who | null;
  owner?: (Who & { id: string }) | null;
  reporter?: Who | null;
  /** Only with `people.read`: the person reported (with their id, whose page their name opens), and whether their account is stopped now. */
  person?: (Who & { id: string; disabled: boolean }) | null;
  /** Only with `people.read`: the group's title, for a group's report. */
  groupTitle?: string | null;
}

export const REPORT_QUEUES = ["open", "handled", "looks"] as const;

/** SQL: principal `p` (a `principals` alias of a left join) is there to be named: its row exists and the person was not erased. */
const present = (p: string): string => `${p}.id is not null and not exists (select 1 from erasures e where e.principal_id = ${p}.id)`;
/** SQL: `{name, handle}` of principal `p`, the handle as everyone is shown it (`handleOf`). */
const who = (p: string, id = false, state = false): string =>
  `json_build_object(${id ? `'id', ${p}.id, ` : ""}${state ? `'disabled', ${operatorDisabledSql(p)}, ` : ""}'name', ${p}.display_name, 'handle', ${handleOf(p)})`;

/**
 * As listReports, oldest waiting first; the handled queue starts at the last decision so its Agent can be restored from there.
 * The cursor is a whole report id. Compare the times in Postgres (no rounding to a millisecond), breaking ties by id, and find
 * the cursor even when the report at it has since been closed. A look report belongs to its own queue: it can be opened through
 * the same recorded action, but an Agent decision cannot close one (migration 089). `names`: the operator holds `people.read` (above);
 * the names are joined in the same statement, never read row by row.
 */
export async function reportPage(
  t: Tx,
  queue: (typeof REPORT_QUEUES)[number],
  after: string | null,
  limit: number,
  { names }: { names: boolean },
): Promise<Page<ReportRow>> {
  const looks = queue === "looks";
  const handled = queue === "handled";
  const table = looks ? "look_reports" : "agent_reports";
  const time = handled ? "handled_at" : "created_at";
  const order = handled ? "desc" : "asc";
  const gone = "a.principal_id is null or a.deleted_at is not null";
  const { rows } = await t.query<Omit<ReportRow, "createdAt"> & { createdAt: Date }>(
    `select r.id, ${looks ? "'look'" : "r.target_kind"} as kind, r.agent_id as "agentId", ${looks ? "null::uuid" : "r.person_id"} as "personId",
            ${looks ? "null::uuid" : "r.conversation_id"} as "conversationId", ${looks ? "false" : "r.message_attached"} as attached, ${ownAgentSql("r")} as "ownAgent",
            r.reporter_id as "reporterId", r.created_at as "createdAt",
            ${looks ? "'look' as reason, null::text as outcome" : "r.reason, case when r.outcome = 'hidden' and exists (select 1 from messages fm where fm.id = r.message_id and fm.removed_at is null) then 'files' else r.outcome end as outcome"},
            a.disabled_at is not null as disabled, r.agent_id is not null and (${gone}) as "agentGone"
            ${names ? `,
            case when not (${gone}) and ${present("ap")} then ${who("ap")} end as agent,
            case when ${present("op")} then ${who("op", true)} end as owner,
            case when ${present("rp")} then ${who("rp")} end as reporter,
            ${looks ? "null::json" : `case when ${present("pp")} then ${who("pp", true, true)} end`} as person,
            ${looks ? "null::text" : "case when r.target_kind = 'group' then (select c.title from conversations c where c.id = r.conversation_id) end"} as "groupTitle"` : ""}
       from ${table} r left join agents a on a.principal_id = r.agent_id
       ${names ? `left join principals ap on ap.id = r.agent_id
       left join principals op on op.id = ap.owner_id
       left join principals rp on rp.id = r.reporter_id
       ${looks ? "" : "left join principals pp on pp.id = r.person_id"}` : ""}
      where r.handled_at is ${handled ? "not null" : "null"}
        and ($1::uuid is null or (r.${time}, r.id) ${handled ? "<" : ">"} (select c.${time}, c.id from ${table} c where c.id = $1))
      order by r.${time} ${order}, r.id ${order} limit $2`,
    [after, limit + 1],
  );
  const page = rows.slice(0, limit);
  return { rows: page.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })), next: rows.length > limit ? page.at(-1)!.id : null };
}
