import type { Tx } from "../../db.ts";
import type { ReportOutcome, ReportReason } from "../../social/reports.ts";
import type { Page } from "./people.ts";

/**
 * 举报 (§1.2, §2f): the queue needs the ids, the time and the category alone. A report's decision is history; whether the Agent
 * is disabled NOW is a separate question (a second report, a later 恢复 Agent, a deletion). The two flags are what the page needs
 * to offer recovery. No handle, note, conversation, picture or file key is read here, even for someone with reports.material.
 */
interface ReportRow {
  id: string;
  agentId: string;
  reporterId: string;
  createdAt: string;
  reason: ReportReason | "look";
  outcome: ReportOutcome | null;
  disabled: boolean;
  agentGone: boolean;
}

export const REPORT_QUEUES = ["open", "handled", "looks"] as const;

/**
 * As listReports, oldest waiting first; the handled queue starts at the last decision so its Agent can be restored from there.
 * The cursor is a whole report id. Compare the times in Postgres (no rounding to a millisecond), breaking ties by id, and find
 * the cursor even when the report at it has since been closed. A look report belongs to its own queue: it can be opened through
 * the same recorded action, but an Agent decision cannot close one (migration 089).
 */
export async function reportPage(t: Tx, queue: (typeof REPORT_QUEUES)[number], after: string | null, limit: number): Promise<Page<ReportRow>> {
  const looks = queue === "looks";
  const handled = queue === "handled";
  const table = looks ? "look_reports" : "agent_reports";
  const time = handled ? "handled_at" : "created_at";
  const order = handled ? "desc" : "asc";
  const { rows } = await t.query<Omit<ReportRow, "createdAt"> & { createdAt: Date }>(
    `select r.id, r.agent_id as "agentId", r.reporter_id as "reporterId", r.created_at as "createdAt",
            ${looks ? "'look' as reason, null::text as outcome" : "r.reason, r.outcome"},
            a.disabled_at is not null as disabled, a.principal_id is null or a.deleted_at is not null as "agentGone"
       from ${table} r left join agents a on a.principal_id = r.agent_id
      where r.handled_at is ${handled ? "not null" : "null"}
        and ($1::uuid is null or (r.${time}, r.id) ${handled ? "<" : ">"} (select c.${time}, c.id from ${table} c where c.id = $1))
      order by r.${time} ${order}, r.id ${order} limit $2`,
    [after, limit + 1],
  );
  const page = rows.slice(0, limit);
  return { rows: page.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })), next: rows.length > limit ? page.at(-1)!.id : null };
}
