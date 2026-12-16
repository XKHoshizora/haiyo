import { z } from "zod";
import { REASONING_LEVELS } from "../config.ts";
import type { Queryable } from "../db.ts";

/**
 * What one reply was planned to receive and what it saw (docs/design/2026-12-13-run-diagnostics.md). The keys are as private as the values:
 * a map keyed by tool, for instance, could keep words somebody wrote. No open strings or keys, even in a nested object. Validate at both
 * doors, including a read of a row written by another version of the service. An absent or unreadable record says nothing.
 */
const count = z.int().nonnegative();
const fields = z.strictObject({
  version: z.literal(1),
  window_tokens: count,
  window_basis: z.enum(["site", "saved", "catalogue", "default"]),
  output_cap: count,
  thinking_allowance: count,
  reasoning_asked: z.enum(REASONING_LEVELS),
  reasoning_sent: z.enum(REASONING_LEVELS).nullable(),
  system_tokens: count,
  history_budget: count,
  tool_reservation: count,
  shown_entries: count.nullable(),
  summary_backlog: count,
  summary_carried: z.boolean(),
  tools_offered: count.nullable(),
  tools_removed_for_room: z.boolean(),
  drawing: z.enum(["unavailable", "removed_for_room", "offered", "omitted_by_gateway", "invoked", "unknown"]).nullable(),
  tool_rounds: count.nullable(),
  forced_final: z.enum(["spend", "rounds", "repeat", "malformed", "room"]).nullable(),
  plain_fallback: z.boolean().nullable(),
});

function consistent(r: Omit<z.infer<typeof fields>, "version">): boolean {
  // No first stream means no observations at all. Once it opens only the reason may still be null: most
  // replies finish without being forced, including a reply with no tools to begin with.
  const opened = r.shown_entries !== null;
  return [r.reasoning_sent, r.tools_offered, r.drawing, r.tool_rounds, r.plain_fallback].every((v) => (v !== null) === opened)
    && (opened || r.forced_final === null);
}

// Replies made before this change remain readable for the balance of their thirty days. Do not add a
// guessed answer to an old record or allow a newer field on an older version: all shapes stay closed.
const second = fields.extend({ version: z.literal(2), window_retry: z.boolean() });
const third = second.extend({ version: z.literal(3), floor_kept: z.boolean() });
const fourth = third.extend({ version: z.literal(4), gist_outcome: z.enum(["made", "no_allowance", "busy", "failed", "timeout"]).nullable() });
const fifth = fourth.extend({
  version: z.literal(5),
  reasoning_basis: z.enum(["site", "saved", "catalogue", "default"]).nullable(),
});
const observed = (r: Omit<z.infer<typeof fifth>, "version">) => consistent(r) && (r.reasoning_basis !== null) === (r.reasoning_sent !== null);

// One closed outcome per clip in the addressed turn. Neither a file id nor a label belongs here,
// and a mixed album must be able to say that only some of its clips went through.
const sixth = fifth.extend({
  version: z.literal(6),
  audio: z.array(z.enum(["sent", "no_audio", "audio_format", "audio_size", "audio_length", "budget", "read_failed"])).nonempty().nullable(),
});
const heard = (r: Omit<z.infer<typeof sixth>, "version">) => observed(r) && (r.audio === null || r.shown_entries !== null);

// Three events of this run, each possible once. Even an unanswered question counts as asked. Nothing
// from the judgement (the two speakers' words, the abilities or the probability) belongs to the record.
const seventh = sixth.extend({
  version: z.literal(7),
  promise: z.strictObject({ asked: z.boolean(), continued: z.boolean(), acted: z.boolean() }),
}).refine((r) => heard(r) && (!r.promise.asked || (r.tools_offered ?? 0) > 0)
  && (!r.promise.continued || r.promise.asked) && (!r.promise.acted || (r.promise.continued && (r.tool_rounds ?? 0) > 0)));
// Both records describe the same one question, turn and action. The announcing run need never
// have had a tool round of its own. Keep reading the former single-run record by its old rules.
const eighth = sixth.extend({
  version: z.literal(8),
  promise: z.strictObject({ asked: z.boolean(), followed_up: z.boolean(), acted: z.boolean() }),
});
const promised = (r: Omit<z.infer<typeof eighth>, "version">) => heard(r) && (!r.promise.asked || (r.tools_offered ?? 0) > 0)
  && (!r.promise.followed_up || r.promise.asked) && (!r.promise.acted || r.promise.followed_up);

/** The record a reply writes on a deployment that does not cache prompts (`REPLY.promptCache` off): what it wrote before there was one. */
export const runDiagnostics = eighth.refine(promised);
// What the vendor says came from a prompt cache and went into one, over all of the reply's rounds: written only with the deployment's
// cache on, so that with it off every record, and every reader and writer of an older release beside this one, stays as it was. Null:
// no call reported it.
export const cachedDiagnostics = eighth.extend({
  version: z.literal(9),
  cache_read_tokens: count.nullable(),
  cache_write_tokens: count.nullable(),
}).refine((r) => promised(r) && (r.shown_entries !== null || (r.cache_read_tokens === null && r.cache_write_tokens === null)));
const writtenDiagnostics = z.union([cachedDiagnostics, runDiagnostics]);
export const storedDiagnostics = z.union([cachedDiagnostics, runDiagnostics, seventh, sixth.refine(heard), fifth.refine(observed), fourth.refine(consistent), third.refine(consistent), second.refine(consistent), fields.refine(consistent)]);
export type StoredDiagnostics = z.infer<typeof storedDiagnostics>;
/** A record this release writes: version 8, or 9 on a deployment that caches prompts. */
export type RunDiagnostics = z.infer<typeof writtenDiagnostics>;
type Plan = Omit<z.infer<typeof runDiagnostics>, "version" | "promise" | "audio" | "gist_outcome" | "window_retry" | "reasoning_sent" | "reasoning_basis" | "shown_entries" | "tools_offered" | "drawing" | "tool_rounds" | "forced_final" | "plain_fallback">;

/**
 * An owner can stop the reply between admission and its first call. Even zero tools or rounds would claim
 * something about a call that never took place. Only the worker opening the stream can fill those fields in.
 * `cached`: the deployment caches prompts, and the record is version 9, its cache counts unknown so far.
 */
export function diagnosticsOf(plan: Plan, cached = false): RunDiagnostics {
  const record = {
    version: 8 as const,
    promise: { asked: false, followed_up: false, acted: false },
    audio: null,
    gist_outcome: null,
    floor_kept: plan.floor_kept,
    window_retry: false,
    window_tokens: plan.window_tokens,
    window_basis: plan.window_basis,
    output_cap: plan.output_cap,
    thinking_allowance: plan.thinking_allowance,
    reasoning_asked: plan.reasoning_asked,
    reasoning_sent: null,
    reasoning_basis: null,
    system_tokens: plan.system_tokens,
    history_budget: plan.history_budget,
    tool_reservation: plan.tool_reservation,
    shown_entries: null,
    summary_backlog: plan.summary_backlog,
    summary_carried: plan.summary_carried,
    tools_offered: null,
    tools_removed_for_room: plan.tools_removed_for_room,
    drawing: null,
    tool_rounds: null,
    forced_final: null,
    plain_fallback: null,
  };
  return cached ? { ...record, version: 9, cache_read_tokens: null, cache_write_tokens: null } : record;
}

/**
 * Called without awaiting it, after the settlement and all its announcements. Only the very row version the settlement
 * returned may take the record. A rewrite can leave even the owner and the time of settlement unchanged; xmin still
 * changes. Losing a record to another edit is harmless. Nothing here can retry a settlement or a call. Never log
 * a validation issue (even its path), a database error or a code taken from one.
 */
export async function writeDiagnostics(db: Queryable, log: { warn(details: { code: string }): void }, id: string, revision: string, value: unknown): Promise<void> {
  try {
    const record = writtenDiagnostics.parse(value);
    await db.query(
      `update agent_runs set diagnostics = $3::jsonb
        where id = $1 and xmin::text = $2 and finished_at > now() - interval '30 days'`,
      [id, revision, JSON.stringify(record)],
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
