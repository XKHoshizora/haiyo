import { z } from "zod";
import { REASONING_LEVELS } from "../config.ts";
import type { Queryable } from "../db.ts";
import type { RunTicket } from "./runtime/port.ts";

/**
 * What one admitted reply was given (docs/design/2026-12-13-run-diagnostics.md). The keys are as private as the values:
 * a map keyed by tool, for instance, could keep words somebody wrote. No open strings or nested records. Validate at both
 * doors, including a read of a row written by another version of the service. An absent or unreadable record says nothing.
 */
const count = z.int().nonnegative();
export const runDiagnostics = z.strictObject({
  version: z.literal(1),
  window_tokens: count,
  window_basis: z.enum(["site", "saved", "catalogue", "default"]),
  output_cap: count,
  thinking_allowance: count,
  reasoning_asked: z.enum(REASONING_LEVELS),
  reasoning_sent: z.enum(REASONING_LEVELS),
  system_tokens: count,
  history_budget: count,
  tool_reservation: count,
  shown_entries: count,
  summary_backlog: count,
  summary_carried: z.boolean(),
  tools_offered: count,
  tools_removed_for_room: z.boolean(),
  drawing: z.enum(["unavailable", "removed_for_room", "offered", "omitted_by_gateway", "invoked"]),
  tool_rounds: count,
  forced_final: z.enum(["spend", "rounds", "repeat", "malformed", "room"]).nullable(),
  plain_fallback: z.boolean(),
});
export type RunDiagnostics = z.infer<typeof runDiagnostics>;

/** One small object shared by the port and the worker, never the model call. Only the last four observations can change. */
export function diagnosticsOf(plan: Omit<RunDiagnostics, "version" | "tool_rounds" | "forced_final" | "plain_fallback">): RunDiagnostics {
  return {
    version: 1,
    window_tokens: plan.window_tokens,
    window_basis: plan.window_basis,
    output_cap: plan.output_cap,
    thinking_allowance: plan.thinking_allowance,
    reasoning_asked: plan.reasoning_asked,
    reasoning_sent: plan.reasoning_sent,
    system_tokens: plan.system_tokens,
    history_budget: plan.history_budget,
    tool_reservation: plan.tool_reservation,
    shown_entries: plan.shown_entries,
    summary_backlog: plan.summary_backlog,
    summary_carried: plan.summary_carried,
    tools_offered: plan.tools_offered,
    tools_removed_for_room: plan.tools_removed_for_room,
    drawing: plan.drawing,
    tool_rounds: 0,
    forced_final: null,
    plain_fallback: false,
  };
}

/**
 * Called without awaiting it, after the settlement and all its announcements. Only the very row version the settlement
 * returned may take the record. Even clearing a conversation's runs while their diagnostics are still null changes xmin,
 * so a late update cannot undo that clearing. Losing a record to another edit is harmless. Nothing here can retry a
 * settlement or a call. Never log a validation issue (even its path), a database error or a code taken from one.
 */
export async function writeDiagnostics(db: Queryable, log: { warn(details: { code: string }): void }, run: RunTicket, revision: string, value: unknown): Promise<void> {
  try {
    const record = runDiagnostics.parse(value);
    await db.query(
      `update agent_runs set diagnostics = $1::jsonb
        where id = $2 and owner_id = $3 and conversation_id = $4 and agent_id = $5 and xmin::text = $6
          and diagnostics is null and finished_at > now() - interval '30 days'
          and not exists (select 1 from erasures where principal_id = $3)`,
      [JSON.stringify(record), run.id, run.ownerId, run.conversationId, run.agentId, revision],
    );
  } catch {
    log.warn({ code: "run_diagnostics_failed" });
  }
}

/** The same thirty days the writer observes, from the run's end. The usage and the run stay as they were. */
export async function sweepDiagnostics(db: Queryable): Promise<number> {
  const cleared = await db.query("update agent_runs set diagnostics = null where diagnostics is not null and finished_at <= now() - interval '30 days'");
  return cleared.rowCount ?? 0;
}
