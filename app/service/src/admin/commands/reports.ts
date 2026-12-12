import { z } from "zod";
import { announceEnded } from "../../agents/group-leave.ts";
import type { Queryable } from "../../db.ts";
import { closeReport, enableAgent } from "../../social/reports.ts";
import { CommandRefused, type Command } from "../registry.ts";

/**
 * The Agent report queue (docs/design/2026-12-07-admin-foundation.md §2d, §2f, §3 B, Revision 4; task B4), through the dispatcher
 * (src/admin/commands.ts), each in ONE transaction with its receipt and audit row:
 *  - `agent.disable {reportId}`: closes that report `disabled` and disables its Agent in the same transaction (social/reports.ts
 *    `closeReport`, the one path `agent:disable` and `reports:close` take: the replies others asked of it stop); a stop of someone, so it
 *    needs a factor proof. After commit what it stopped is announced.
 *  - `report.dismiss {reportId}`: closes it `dismissed`; nothing else. Ordinary, but it needs a factor proof all the same (`proof`).
 *  - `report.material {reportId}` (查看举报材料): records that this operator opens a report's material — an Agent report's note, a look
 *    report's note and the reported look picture — and returns no word of it. It needs a factor proof (`proof`). The material is handed out only AFTER that row committed, by
 *    `GET /api/admin/reports/:id/material` and `…/picture` naming that operation (`materialGrant`): the note as text in JSON (the admin app
 *    escapes it), the picture as the site's own re-encoded WebP of the reported revision while it is still the Agent's picture. Nothing of
 *    the material is ever in a receipt, an audit row, the security log or a log line.
 * Lists (§2f) keep today's projection elsewhere (`listReports`: `hasNote`, never the note).
 */

const REPORT = z.strictObject({ reportId: z.uuid() });
type ReportInput = z.infer<typeof REPORT>;

/** A decision about a report: a test, or anything else, with a case reference (§2g's top-up reasons do not apply). */
const REASONS = ["test", "other"] as const;

/** `closeReport`'s refusals for a whole id (a full id is never short or ambiguous). */
function refusedOf(refused: "short" | "not_found" | "ambiguous" | "already"): CommandRefused {
  return refused === "already" ? new CommandRefused(409, "already_handled") : refused === "not_found" ? new CommandRefused(404, "not_found") : new CommandRefused(400, "invalid_input");
}

export const agentDisable: Command<ReportInput> = {
  name: "agent.disable",
  permission: "agents.moderate",
  danger: "stops-someone",
  input: REPORT,
  reasons: REASONS,
  target: (input) => `report:${input.reportId}`,
  audit: { agentGone: "bool", wasDisabled: "bool", queued: "int", running: "int" },
  async run(t, ctx, input) {
    const r = await closeReport(t, input.reportId, "disabled");
    if ("refused" in r) throw refusedOf(r.refused);
    const disabled = r.disabled ?? null;
    const runs = ctx.services?.runs ?? null;
    if (disabled !== null && runs !== null) ctx.afterCommit(() => announceEnded(runs, disabled.ended));
    const queued = disabled?.ended.cancelled.length ?? 0;
    const running = disabled?.ended.running.length ?? 0;
    return {
      // `agentGone`: the Agent was deleted already — the report is closed, there is nothing to disable.
      result: { reportId: r.closed, agentId: r.agentId, outcome: "disabled", agentGone: disabled === null, wasDisabled: disabled?.wasDisabled ?? false, ended: { queued, running } },
      targetIds: [`report:${r.closed}`, `principal:${r.agentId}`],
      fields: { agentGone: disabled === null, wasDisabled: disabled?.wasDisabled ?? false, queued, running },
    };
  },
};

/**
 * 恢复 Agent: lift the Agent's own ban, never reopen a report or enable the owner. The page names only the stable id, not a
 * handle (which can change). Hold the live Agent, take the handle here for the CLI's enableAgent, and insist it enabled exactly
 * that id or roll the whole transaction back. A restore stops nobody (`normal`), but both sides of this moderation switch require the
 * operation's own proof (`proof`).
 */
export const agentEnable: Command<{ agentId: string }> = {
  name: "agent.enable",
  permission: "agents.moderate",
  danger: "normal",
  proof: true,
  input: z.strictObject({ agentId: z.uuid() }),
  reasons: REASONS,
  target: (input) => `principal:${input.agentId}`,
  audit: { wasDisabled: "bool" },
  async run(t, _ctx, input) {
    const { rows } = await t.query<{ id: string; handle: string; disabled: boolean }>(
      `select p.id, o.handle::text || '.' || p.handle::text as handle, a.disabled_at is not null as disabled
         from agents a join principals p on p.id = a.principal_id join principals o on o.id = p.owner_id
        where a.principal_id = $1 and a.deleted_at is null for update of a`,
      [input.agentId],
    );
    const agent = rows[0];
    if (!agent || (await enableAgent(t, agent.handle))?.agentId !== agent.id) throw new CommandRefused(404, "not_found");
    return { result: { agentId: agent.id, wasDisabled: agent.disabled }, targetIds: [`principal:${agent.id}`], fields: { wasDisabled: agent.disabled } };
  },
};

export const reportDismiss: Command<ReportInput> = {
  name: "report.dismiss",
  permission: "agents.moderate",
  danger: "normal",
  proof: true,
  input: REPORT,
  reasons: REASONS,
  target: (input) => `report:${input.reportId}`,
  audit: {},
  async run(t, _ctx, input) {
    const r = await closeReport(t, input.reportId, "dismissed");
    if ("refused" in r) throw refusedOf(r.refused);
    return { result: { reportId: r.closed, agentId: r.agentId, outcome: "dismissed" }, targetIds: [`report:${r.closed}`, `principal:${r.agentId}`], fields: {} };
  },
};

/** What a report's material is: of an Agent report or a look report (migration 089), its Agent, and whether it has a note and a picture. */
interface MaterialHead {
  kind: "agent" | "look";
  agentId: string;
  hasNote: boolean;
  /** A look report: the reported revision's `full` file while it is still the Agent's picture; null otherwise. */
  pictureKey: string | null;
}

/** The report `reportId` — an Agent report, else a look report — as `report.material` records it; null for neither. */
async function materialHead(q: Queryable, reportId: string): Promise<MaterialHead | null> {
  const { rows } = await q.query<{ kind: "agent" | "look"; agent_id: string; has_note: boolean; picture_key: string | null }>(
    `select 'agent' as kind, r.agent_id, r.note is not null and r.note <> '' as has_note, null::text as picture_key from agent_reports r where r.id = $1
     union all
     select 'look', r.agent_id, r.note <> '', case when lk.revision = r.revision and lk.state <> 'none' then lk.full_key end
       from look_reports r left join agent_looks lk on lk.agent_id = r.agent_id where r.id = $1`,
    [reportId],
  );
  const r = rows[0];
  return r ? { kind: r.kind, agentId: r.agent_id, hasNote: r.has_note, pictureKey: r.picture_key } : null;
}

export const reportMaterial: Command<ReportInput> = {
  name: "report.material",
  permission: "reports.material",
  danger: "normal",
  // A note is more than metadata: a signed-in browser alone never opens one (design Revision 5).
  proof: true,
  input: REPORT,
  reasons: REASONS,
  target: (input) => `report:${input.reportId}`,
  audit: { kind: "id", hasNote: "bool", hasPicture: "bool" },
  async run(t, _ctx, input) {
    const head = await materialHead(t, input.reportId);
    if (head === null) throw new CommandRefused(404, "not_found");
    const hasPicture = head.pictureKey !== null;
    return {
      result: { reportId: input.reportId, kind: head.kind, agentId: head.agentId, hasNote: head.hasNote, hasPicture },
      targetIds: [`report:${input.reportId}`, `principal:${head.agentId}`],
      fields: { kind: head.kind, hasNote: head.hasNote, hasPicture },
    };
  },
};

/** How long after its `report.material` an operator may fetch that report's material: the factor proof's window (§2d), 5 minutes. */
export const MATERIAL_GRANT_SECONDS = 5 * 60;

/**
 * Whether operator `operatorId` holds a grant to report `reportId`'s material: an operation of theirs, `report.material` of that report,
 * whose audit row and receipt committed within `MATERIAL_GRANT_SECONDS`. One statement.
 */
export async function materialGrant(q: Queryable, operatorId: string, operationId: string, reportId: string): Promise<boolean> {
  const { rows } = await q.query<{ ok: boolean }>(
    `select exists (select 1 from admin_operations o
                     where o.id = $1 and o.operator_id = $2 and o.command = 'report.material' and o.target = $3 and o.audit_id is not null
                       and o.created_at > now() - make_interval(secs => $4)) as ok`,
    [operationId, operatorId, `report:${reportId}`, MATERIAL_GRANT_SECONDS],
  );
  return rows[0]!.ok;
}

/** The report's note ('' for none) and, for a look report, the reported picture's file key while it is still current; null for no report. */
export async function reportMaterialOf(q: Queryable, reportId: string): Promise<{ kind: "agent" | "look"; note: string; pictureKey: string | null } | null> {
  const { rows } = await q.query<{ kind: "agent" | "look"; note: string | null; picture_key: string | null }>(
    `select 'agent' as kind, r.note, null::text as picture_key from agent_reports r where r.id = $1
     union all
     select 'look', r.note, case when lk.revision = r.revision and lk.state <> 'none' then lk.full_key end
       from look_reports r left join agent_looks lk on lk.agent_id = r.agent_id where r.id = $1`,
    [reportId],
  );
  const r = rows[0];
  return r ? { kind: r.kind, note: r.note ?? "", pictureKey: r.picture_key } : null;
}
