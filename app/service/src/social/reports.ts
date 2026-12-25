import { z } from "zod";
import type { EndedRuns } from "../agents/group-leave.ts";
import { signalLookAccess } from "../agents/look-signal.ts";
import type { Config } from "../config.ts";
import type { Queryable, Tx } from "../db.ts";
import { agentSeenSql } from "../principals/store.ts";
import { interruptOthersRuns } from "./agent-contacts.ts";

// Reports of an Agent, and the operator's two switches on one (plan A10; design §1.3). Reports reuse `agent_reports` (075, whose
// `target_kind` check admits a message-level report later by an additive migration). Nothing here reads a message: a report holds the
// reporter's own notes (at most 500 characters each) and a pointer to the social conversation they share with the Agent, if any; the
// operator's commands print ids and prefixes, never that note.

export const REPORT_REASONS = ["spam", "harassment", "privacy", "other"] as const;
/** The limit applies to each submission. Migration 168 lets the operator read them together. */
export const REPORT_NOTE_MAX = 500;
export type ReportReason = (typeof REPORT_REASONS)[number];
/** `handled`: justified, and nothing more to do from the report itself (a person's account is stopped from their page). */
export type ReportOutcome = "disabled" | "dismissed" | "hidden" | "handled";

/**
 * What a report statement answers: the report's id, and whether this call made it (`fresh`) or met the open one of the same reporter and
 * target (`false`). Only a fresh report is news to the operators (src/admin/report-notice.ts).
 */
export const reported = z.object({ id: z.string(), fresh: z.boolean() });
export type Reported = z.infer<typeof reported>;
/** SQL: the report `r` is of what its reporter's own Agent said. */
export const ownAgentSql = (r: string): string => `exists (select 1 from principals own where own.id = ${r}.agent_id and own.owner_id = ${r}.reporter_id)`;

// Keep the original queue category. A new reason belongs beside the new note, even if the reporter wrote nothing.
// Append inside the upsert so two submissions arriving together cannot overwrite one another. The notes are locked, and so is what
// stands over the new one: `$heading`, the number of the parameter that carries `evidenceHeading` (words/statement.ts locks it).
export const addReportEvidence = (heading: number): string => `do update set
  message_attached = agent_reports.message_attached or excluded.message_attached,
  note = case when excluded.note is null and excluded.reason = agent_reports.reason then agent_reports.note
              else coalesce(agent_reports.note || E'\\n\\n', '') || $${heading}::text || coalesce(E'\\n' || excluded.note, '') end`;
const REASON_SAID: Record<ReportReason, string> = { spam: "垃圾信息或广告", harassment: "骚扰", privacy: "泄露隐私", other: "其他" };
export const evidenceHeading = (reason: ReportReason): string => `补充（${REASON_SAID[reason]}）`;

/**
 * A report of the Agent `agentId` by `reporterId`: the new row (`fresh`), or the open one met again; null when the Agent is not one the reporter can see
 * (`agentSeenSql`, the avatar rule: it is theirs, shares a conversation with them now, they block it, or it is discoverable to them;
 * never a deleted or disabled one for a stranger) or is no Agent, which the route answers as an Agent that is not there. The row
 * keeps the social conversation the reporter shares with the Agent, when they have one.
 */
export async function reportAgent(
  q: Queryable,
  config: Pick<Config, "social">,
  reporterId: string,
  agentId: string,
  reason: ReportReason,
  note: string | null,
): Promise<Reported | null> {
  // One open report per reporter and Agent (fix round 1, m7). A repeat appends evidence to that report.
  // Once it is handled, a new report is a new row.
  // (Only for an Agent the reporter can see now: for any other the answer stays the one of an Agent that is not there.)
  // ONE statement, with no read before it (fix round 4, F7): a first report and a repeated one alike.
  const { rows } = await q.query<Reported>(
    `insert into agent_reports (reporter_id, target_kind, agent_id, conversation_id, reason, note)
     select $1::uuid, 'agent', p.id,
            (select sp.conversation_id from social_pairs sp where sp.a_id = least($1::uuid, p.id) and sp.b_id = greatest($1::uuid, p.id)),
            $3::text, $4::text
       from principals p
      where p.id = $2::uuid and p.kind = 'agent' and ${agentSeenSql("p", "$1::uuid", config)}
     on conflict (reporter_id, agent_id) where handled_at is null and target_kind = 'agent' ${addReportEvidence(5)}
     returning id, (xmax = 0) as fresh`,
    [reporterId, agentId, reason, note, evidenceHeading(reason)],
  );
  // One statement decides and answers (fix round 3, point 9): the row it inserted, or the open report it met (`agent_reports_one_open_idx`,
  // migration 076; the conflict's own row, returned by the same statement, so nothing can close it between the meeting and the answer:
  // there is no second read). No row: the Agent is not one the reporter can see. `xmax = 0`: the row version this statement inserted, not
  // the one its conflict clause rewrote (a met report's version carries this transaction's id there).
  return rows[0] ? { id: rows[0].id, fresh: rows[0].fresh } : null;
}

/** The id of the live (not deleted) Agent with this full handle, `<owner's handle>.<name part>`, case ignored; null for anything else. */
export async function liveAgentByHandle(q: Queryable, handle: string): Promise<string | null> {
  const dot = handle.indexOf(".");
  if (dot < 1 || dot === handle.length - 1) return null;
  const { rows } = await q.query<{ id: string }>(
    `select p.id from principals o join principals p on p.owner_id = o.id and p.kind = 'agent' join agents a on a.principal_id = p.id and a.deleted_at is null
      where o.kind = 'human' and o.handle = $1 and p.handle = $2`,
    [handle.slice(0, dot), handle.slice(dot + 1)],
  );
  return rows[0]?.id ?? null;
}

/**
 * The operator disables an Agent, in the caller's transaction (`agent:disable`; the back office's `agent.disable`, src/admin/commands/
 * reports.ts): `disabled_at` is set (to non-owners it is `gone` everywhere: `reach` step 1, the lookup, the discoverability of its
 * avatar), and in the same transaction the replies others asked of it stop (`interruptOthersRuns`). Rows are untouched. Again, it only
 * stops what has started since. Null: no live Agent has that handle. The caller announces `ended` after commit (`announceEnded`).
 */
export async function disableAgent(t: Tx, handle: string): Promise<{ agentId: string; ended: EndedRuns } | null> {
  const id = await liveAgentByHandle(t, handle);
  if (id === null) return null;
  return { agentId: id, ended: await disableAgentIn(t, id) };
}

/**
 * The one path of a disable (`agent:disable`, `reports:close --outcome disabled`, the back office's `agent.disable`): `disabled_at`, and
 * the replies others asked of it stop. `wasDisabled`: it was disabled already (nothing more is set). Its look is no one's to see but its
 * owner's from then on: whoever has it open is told so once this commits (`signalLookAccess`, review LOOK-9; from another process too).
 */
export async function disableAgentIn(t: Tx, agentId: string): Promise<EndedRuns & { wasDisabled: boolean }> {
  // (The Agent's row first: the lock `interruptOthersRuns` then takes again.)
  const before = await t.query<{ was: boolean }>("select disabled_at is not null as was from agents where principal_id = $1 for no key update", [agentId]);
  const wasDisabled = before.rows[0]?.was === true;
  await t.query("update agents set disabled_at = coalesce(disabled_at, now()) where principal_id = $1", [agentId]);
  if (!wasDisabled) await signalLookAccess(t, agentId);
  return { ...(await interruptOthersRuns(t, agentId)), wasDisabled };
}

/**
 * The operator lifts the disable, in the caller's transaction: `disabled_at` is null again, nothing else changes — but whoever was served
 * its look is told what they may see again once this commits (`signalLookAccess`). Null: no live Agent has that handle.
 */
export async function enableAgent(t: Tx, handle: string): Promise<{ agentId: string } | null> {
  const id = await liveAgentByHandle(t, handle);
  if (id === null) return null;
  await t.query("update agents set disabled_at = null where principal_id = $1", [id]);
  await signalLookAccess(t, id);
  return { agentId: id };
}

export interface ReportLine {
  id: string;
  createdAt: Date;
  agentHandle: string;
  reporterId: string;
  reason: ReportReason;
  hasNote: boolean;
  hasConversation: boolean;
  outcome: ReportOutcome | null;
  handledAt: Date | null;
}

/** The reports, oldest first (`open`: only those not handled). Nothing the reporter wrote is returned but whether they wrote a note. */
export async function listReports(q: Queryable, o: { open: boolean }): Promise<ReportLine[]> {
  const { rows } = await q.query<{
    id: string;
    created_at: Date;
    handle: string;
    reporter_id: string;
    reason: ReportReason;
    has_note: boolean;
    has_conversation: boolean;
    outcome: ReportOutcome | null;
    handled_at: Date | null;
  }>(
    `select r.id, r.created_at, o.handle::text || '.' || a.handle::text as handle, r.reporter_id, r.reason, r.note is not null as has_note,
            r.conversation_id is not null as has_conversation, r.outcome, r.handled_at
       from agent_reports r join principals a on a.id = r.agent_id join principals o on o.id = a.owner_id
      where (not $1::boolean or r.handled_at is null)
      order by r.created_at, r.id`,
    [o.open],
  );
  return rows.map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    agentHandle: r.handle,
    reporterId: r.reporter_id,
    reason: r.reason,
    hasNote: r.has_note,
    hasConversation: r.has_conversation,
    outcome: r.outcome,
    handledAt: r.handled_at,
  }));
}

/** At least this many characters of a report's id name it (`reports:list` prints that many). */
export const REPORT_PREFIX_MIN = 8;

/**
 * Closes the report whose id starts with `prefix`, once, in the caller's transaction (`reports:close`; the back office's `agent.disable
 * {reportId}`, `report.dismiss` and `report.handle` give the whole id, which is its own prefix). `closed` carries the full id and the report's Agent; the
 * others say why not. The outcome `disabled` also disables the report's Agent, in the same transaction and by the same path as
 * `agent:disable` (A-4 review m1: an outcome that only records would be a trap); `disabled` then carries what stopped (none when the
 * Agent is deleted already: it is gone). The caller announces what stopped after commit (`announceEnded`).
 */
export async function closeReport(
  t: Tx,
  prefix: string,
  outcome: ReportOutcome,
): Promise<
  | { closed: string; agentId: string | null; disabled?: { agentId: string; ended: EndedRuns; wasDisabled: boolean } }
  | { refused: "short" | "not_found" | "ambiguous" | "already" | "not_an_agent" }
> {
  const p = prefix.toLowerCase();
  if (!/^[0-9a-f-]+$/.test(p) || p.replace(/-/g, "").length < REPORT_PREFIX_MIN) return { refused: "short" };
  const { rows } = await t.query<{ id: string; handled_at: Date | null; agent_id: string | null; target_kind: string }>(
    "select id, handled_at, agent_id, target_kind from agent_reports where id::text like $1 || '%' order by id for update",
    [p],
  );
  if (rows.length === 0) return { refused: "not_found" };
  if (rows.length > 1) return { refused: "ambiguous" };
  const report = rows[0]!;
  if (report.handled_at !== null) return { refused: "already" };
  // Disabling an Agent closes only a report OF that Agent (a person's, a group's or a message's report is closed otherwise: migration 150).
  if (outcome === "disabled" && (report.target_kind !== "agent" || report.agent_id === null)) return { refused: "not_an_agent" };
  await t.query("update agent_reports set handled_at = now(), outcome = $2 where id = $1", [report.id, outcome]);
  if (outcome !== "disabled" || report.agent_id === null) return { closed: report.id, agentId: report.agent_id };
  const agentId = report.agent_id;
  const live = await t.query("select 1 from agents where principal_id = $1 and deleted_at is null", [agentId]);
  if ((live.rowCount ?? 0) === 0) return { closed: report.id, agentId };
  const { wasDisabled, ...ended } = await disableAgentIn(t, agentId);
  return { closed: report.id, agentId, disabled: { agentId, ended, wasDisabled } };
}
