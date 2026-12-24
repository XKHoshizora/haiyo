import type { BlobStore } from "../attachments/blob.ts";
import type { BlobLog } from "../attachments/pending.ts";
import type { Config } from "../config.ts";
import type { Db, Queryable } from "../db.ts";
import { AppError } from "../errors.ts";
import { lookSeenSql, socialOnSql } from "../social/reach.ts";
import { liveAgentByHandle, REPORT_PREFIX_MIN, type Reported } from "../social/reports.ts";
import { signalLookChanged } from "./look-signal.ts";
import { discardLookFiles, releaseHeldLook, takeDownLook, type LookState } from "./look-store.ts";
import { lockAgent } from "./store.ts";

/**
 * Reports of an Agent's look and the operator's moderation (design docs/design/2026-12-07-agent-look.md §5; tasks L5 and L6;
 * `look_reports`, migration 089). A report is bound to the revision its reporter was shown, and only someone who may see that revision
 * now (`lookSeenSql`) can make one. The operator's commands (cli.ts `look:*`) read the reporter's note and the reported file's
 * reference — never a conversation — and a takedown removes the reported revision only. Logs carry ids and outcome codes only.
 */

/**
 * A report of revision `revision` of Agent `agentId`'s look by `reporterId` (`note`: already checked, possibly empty): the report, made
 * now (`fresh`) or the open one met again (social/reports.ts `Reported`), or null — the same for everything else alike — when that is not the current revision of a look the reporter may see now
 * (`lookSeenSql`: its owner, or a co-member or discoverer with no block either way), or there is no such look or Agent. ONE statement:
 * a repeat while the first report of that revision is open adds the new note to that report, as an
 * Agent's report is (`reportAgent`); once handled, a report is a new row. Not gated by the social switch (it only widens who may see).
 * The look's row is read `for share`: a takedown, replacement or removal under way (its lock `for update`) is waited for and then
 * found — that revision gone, no report — so no report is left open on a revision a takedown already closed (review LOOK-13).
 */
export async function reportLook(
  q: Queryable,
  config: Pick<Config, "social">,
  o: { reporterId: string; agentId: string; revision: number; note: string },
): Promise<Reported | null> {
  const { rows } = await q.query<Reported>(
    `insert into look_reports (reporter_id, agent_id, revision, note)
     select $1::uuid, lk.agent_id, lk.revision, $4::text
       from agent_looks lk
      where lk.agent_id = $2::uuid and lk.revision = $3::int and ${lookSeenSql({ look: "lk", viewer: "$1::uuid", socialOn: socialOnSql(config) })}
      for share of lk
     on conflict (reporter_id, agent_id, revision) where handled_at is null do update
       set note = case when excluded.note = '' then look_reports.note
                       when look_reports.note = '' then excluded.note
                       else look_reports.note || $5::text || excluded.note end
     returning id, (xmax = 0) as fresh`,
    // (What stands between two notes is a parameter: only that is locked with them, words/statement.ts.)
    [o.reporterId, o.agentId, o.revision, o.note, "\n\n补充\n"],
  );
  return rows[0] ? { id: rows[0].id, fresh: rows[0].fresh } : null;
}

export type LookReportOutcome = "hidden" | "dismissed" | "superseded";

export interface LookReportLine {
  id: string;
  createdAt: Date;
  agentId: string;
  agentHandle: string;
  /** The revision reported. */
  revision: number;
  /** The look's revision and state now. */
  currentRevision: number;
  currentState: LookState;
  reporterId: string;
  /** The reporter's note ('' for none): for the operator's eyes only, never logged. */
  note: string;
  /** The reported picture's `full` file while it is still the current one; null once replaced, removed or hidden. */
  fileKey: string | null;
  outcome: LookReportOutcome | null;
  handledAt: Date | null;
}

/** The look reports, oldest first (`open`: only those not handled). */
export async function listLookReports(q: Queryable, o: { open: boolean }): Promise<LookReportLine[]> {
  const { rows } = await q.query<{
    id: string;
    created_at: Date;
    agent_id: string;
    handle: string;
    revision: number;
    current_revision: number | null;
    current_state: LookState | null;
    reporter_id: string;
    note: string;
    file_key: string | null;
    outcome: LookReportOutcome | null;
    handled_at: Date | null;
  }>(
    `select r.id, r.created_at, r.agent_id, o.handle::text || '.' || a.handle::text as handle, r.revision, lk.revision as current_revision,
            lk.state as current_state, r.reporter_id, r.note,
            case when lk.revision = r.revision and lk.state <> 'none' then lk.full_key end as file_key, r.outcome, r.handled_at
       from look_reports r join principals a on a.id = r.agent_id join principals o on o.id = a.owner_id
       left join agent_looks lk on lk.agent_id = r.agent_id
      where (not $1::boolean or r.handled_at is null)
      order by r.created_at, r.id`,
    [o.open],
  );
  return rows.map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    agentId: r.agent_id,
    agentHandle: r.handle,
    revision: r.revision,
    currentRevision: r.current_revision ?? 0,
    currentState: r.current_state ?? "none",
    reporterId: r.reporter_id,
    note: r.note,
    fileKey: r.file_key,
    outcome: r.outcome,
    handledAt: r.handled_at,
  }));
}

export interface HeldLook {
  agentId: string;
  agentHandle: string;
  revision: number;
  state: LookState;
}

/**
 * The Agents whose looks an operator holds (`look:list --held`): later uploads stay `private` until `look:release`. A deleted Agent is
 * not one (its look went with it, and no handle names it to release: review LOOK-25).
 */
export async function listHeldLooks(q: Queryable): Promise<HeldLook[]> {
  const { rows } = await q.query<{ agent_id: string; handle: string; revision: number; state: LookState }>(
    `select lk.agent_id, o.handle::text || '.' || a.handle::text as handle, lk.revision, lk.state
       from agent_looks lk join principals a on a.id = lk.agent_id join principals o on o.id = a.owner_id
       join agents ag on ag.principal_id = lk.agent_id and ag.deleted_at is null
      where lk.held
      order by lk.updated_at, lk.agent_id`,
  );
  return rows.map((r) => ({ agentId: r.agent_id, agentHandle: r.handle, revision: r.revision, state: r.state }));
}

type Refused = { refused: "short" | "not_found" | "ambiguous" };

interface ReportRow {
  id: string;
  agent_id: string;
  revision: number;
}

/** The one report whose id starts with `prefix` (at least `REPORT_PREFIX_MIN` hex digits, as `reports:close` takes them); not locked. */
async function reportByPrefix(q: Queryable, prefix: string): Promise<ReportRow | Refused> {
  const p = prefix.toLowerCase();
  if (!/^[0-9a-f-]+$/.test(p) || p.replace(/-/g, "").length < REPORT_PREFIX_MIN) return { refused: "short" };
  const { rows } = await q.query<ReportRow>("select id, agent_id, revision from look_reports where id::text like $1 || '%' order by id", [p]);
  if (rows.length === 0) return { refused: "not_found" };
  if (rows.length > 1) return { refused: "ambiguous" };
  return rows[0]!;
}

/**
 * The reported file (`look:save`): the `full` file of the report's revision while it is still the Agent's current picture; `not_current`
 * once replaced, removed or hidden (there is nothing of it left to save).
 */
export async function reportedLookFile(
  q: Queryable,
  prefix: string,
): Promise<{ reportId: string; agentId: string; revision: number; key: string } | Refused | { refused: "not_current" }> {
  const report = await reportByPrefix(q, prefix);
  if ("refused" in report) return report;
  const { rows } = await q.query<{ full_key: string | null }>(
    "select full_key from agent_looks where agent_id = $1 and revision = $2 and state <> 'none'",
    [report.agent_id, report.revision],
  );
  const key = rows[0]?.full_key;
  return key ? { reportId: report.id, agentId: report.agent_id, revision: report.revision, key } : { refused: "not_current" };
}

/**
 * The held Agent's current picture (`look:save --held <full handle>`; review finding 4): the `full` file of the `private` picture its
 * owner uploaded while it is held — what `look:release` would show — so the operator can look at it first. `no_agent`: no live Agent
 * has that handle; `not_held`: it is not held; `no_picture`: held, with no picture uploaded since.
 */
export async function heldLookFile(q: Queryable, handle: string): Promise<{ agentId: string; revision: number; key: string } | { refused: "no_agent" | "not_held" | "no_picture" }> {
  const agentId = await liveAgentByHandle(q, handle);
  if (agentId === null) return { refused: "no_agent" };
  const { rows } = await q.query<{ revision: number; held: boolean; state: LookState; full_key: string | null }>(
    "select revision, held, state, full_key from agent_looks where agent_id = $1",
    [agentId],
  );
  const look = rows[0];
  if (!look?.held) return { refused: "not_held" };
  return look.state === "private" && look.full_key ? { agentId, revision: look.revision, key: look.full_key } : { refused: "no_picture" };
}

/**
 * `look:hide <report>`: the operator's takedown of the revision that report names (`takeDownLook`). Still the current picture: it goes
 * (files and text purged, the files deleted after commit), the Agent is held, and every open report of that revision is closed
 * `hidden`. No longer current (replaced or removed since): nothing changes — a replacement survives — and the open reports of that
 * revision are closed `superseded`. Either way the server is told (`signalLookChanged`) when the look changed. `already`: that report
 * was handled. The report is read first without a lock, then the Agent and the look are locked, and only then the report itself,
 * handled or not now: two takedowns of two reports of one revision never each hold their report while waiting for the other's
 * (review LOOK-14), and a report of it made meanwhile waits for the look's lock (`reportLook`).
 */
export async function hideLook(
  deps: { db: Db; blobs: BlobStore },
  prefix: string,
  log: BlobLog,
): Promise<
  | { hidden: { reportId: string; agentId: string; revision: number; closed: number } }
  | { superseded: { reportId: string; agentId: string; revision: number; current: number; closed: number } }
  | Refused
  | { refused: "already" }
> {
  type Done = Refused | { refused: "already" } | { report: ReportRow; taken: { taken: string[] } | { current: number }; closed: number };
  const done = await deps.db.tx(async (t): Promise<Done> => {
    const report = await reportByPrefix(t, prefix);
    if ("refused" in report) return report;
    // The lock order of every look write: the Agent's (its conversation, then its row), then the look's; a report's after them. A
    // deleted Agent's look is gone already (`setAgentState` drops it), so a missing lock leaves nothing to take down.
    await lockAgent(t, report.agent_id).catch((err: unknown) => {
      if (!(err instanceof AppError && err.status === 404)) throw err;
    });
    await t.query("select agent_id from agent_looks where agent_id = $1 for update", [report.agent_id]);
    const { rows: locked } = await t.query<{ handled_at: Date | null }>("select handled_at from look_reports where id = $1 for update", [report.id]);
    if (locked[0]?.handled_at !== null) return { refused: "already" as const };
    const taken = await takeDownLook(t, report.agent_id, report.revision);
    const outcome: LookReportOutcome = "taken" in taken ? "hidden" : "superseded";
    const closed = await t.query(
      "update look_reports set handled_at = now(), outcome = $3 where agent_id = $1 and revision = $2 and handled_at is null",
      [report.agent_id, report.revision, outcome],
    );
    if ("taken" in taken) await signalLookChanged(t, report.agent_id, { state: taken.was, revision: report.revision });
    return { report, taken, closed: closed.rowCount ?? 0 };
  });
  if ("refused" in done) return done;
  const { report, taken, closed } = done;
  if (!("taken" in taken)) return { superseded: { reportId: report.id, agentId: report.agent_id, revision: report.revision, current: taken.current, closed } };
  await discardLookFiles(deps, taken.taken, log);
  return { hidden: { reportId: report.id, agentId: report.agent_id, revision: report.revision, closed } };
}

/**
 * `look:release <agent> <revision>` (its full handle, `<owner>.<name>`, and the look's revision the operator reviewed): the hold of a
 * takedown lifted (`releaseHeldLook`); a `private` picture uploaded meanwhile is shown now. Another revision current now (uploaded since
 * the review): `refused` with the current one, and nothing changes ("LOOK-4 rest"). The server is told when there was a hold. Null: no
 * live Agent has that handle.
 */
export async function releaseLook(
  db: Db,
  handle: string,
  revision: number,
): Promise<{ agentId: string; wasHeld: boolean; shown: boolean } | { agentId: string; refused: "look_changed"; current: number } | null> {
  return db.tx(async (t) => {
    const agentId = await liveAgentByHandle(t, handle);
    if (agentId === null) return null;
    await lockAgent(t, agentId);
    const released = await releaseHeldLook(t, agentId, revision);
    if ("changed" in released) return { agentId, refused: "look_changed" as const, current: released.changed };
    if (!released.wasHeld) return { agentId, wasHeld: false, shown: false };
    await signalLookChanged(t, agentId, released.was);
    return { agentId, wasHeld: true, shown: released.shown };
  });
}
