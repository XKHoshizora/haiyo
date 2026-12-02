import { describe, expect, it } from "vitest";
import { profileOf } from "../../src/agents/external/profile.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import { NOTHING, type RunTicket } from "../../src/agents/runtime/port.ts";
import type { Config } from "../../src/config.ts";
import { runEnded } from "../../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../../src/errands/seams.ts";
import { hermetic } from "../errands-b-config.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { seedSocial } from "../helpers/social.ts";

/**
 * External Agents, task S1, fix round 2, F2 (re-review I1): what a run's post and finish go by when this process holds no flags of it — an
 * external run is posted by S2, possibly after a restart, never by the process that planned it — and the cleanup of a ticket `planRun`
 * refuses: only flags THAT call made are forgotten. An errand's report is the report's row (`postReport`), whoever posts it.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });
const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, acceptOpening: async () => "held", afterCommit: () => {} };
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
let noted = 0;
function port(): DbAgentPort {
  const config: Config = { ...app.deps.config, errands: { ...app.deps.config.errands, enabled: true }, social: { ...app.deps.config.social, enabled: true } };
  const { db: pool, blobs, conversations, reads } = app.deps;
  const memory = { noted: () => void (noted += 1), summarise: () => {} };
  return createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: quiet, errands, memory });
}
let n = 0;
const person = (): Promise<Actor> => signUp(app, `exps${++n}x${Math.floor(Math.random() * 1e6)}`);
const flagsOf = (p: DbAgentPort): Map<string, unknown> => (p as unknown as { flags: Map<string, unknown> }).flags;

/** An open errand of A's X toward Y, and a RUNNING final report run of X in their social conversation. */
async function reportRun(): Promise<RunTicket & { errandId: string; s: string }> {
  const a = await person();
  const e = await seedErrand(app, { a, state: "open" });
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, errand_id, errand_step, errand_report, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, 'report', 'final', now()) returning id`,
    [e.s, e.x, a.id, e.errand.id],
  );
  return { id: rows[0]!.id, agentId: e.x, ownerId: a.id, conversationId: e.s!, errandId: e.errand.id, s: e.s! };
}

describe("I1: a ticket planRun refuses leaves another run's flags alone", () => {
  it("an in-site run live in this process (an errand's report): planRun refuses its ticket and its flags are the very ones it had", async () => {
    const p = port();
    const run = await reportRun();
    const live = { errand: "report", errandId: run.errandId, place: "social" };
    flagsOf(p).set(run.id, live);
    await expect(p.prepareExternalRun(run, profileOf("claude_code"))).rejects.toThrow();
    expect(flagsOf(p).get(run.id)).toBe(live);
  });
});

describe("I1: post and finish without flags (a restart between plan and post)", () => {
  it("an errand's report posted by a process holding no flags of it is the report's row (postReport) — never a message in the thread", async () => {
    const p = port();
    const run = await reportRun();
    expect(flagsOf(p).has(run.id)).toBe(false);
    expect(await p.post(run, { text: "REPORT-AFTER-RESTART 周六可以", reasoning: "", stopped: false, truncated: false })).toBe("posted");
    expect((await db.query("select 1 from messages where conversation_id = $1 and body ->> 'text' like 'REPORT-AFTER-RESTART%'", [run.s])).rowCount).toBe(0);
    expect((await db.query("select 1 from errand_reports where errand_id = $1", [run.errandId])).rowCount).toBe(1);
  });

  it("a social reply finished by a process holding no flags of it is never handed to memory (its row says social)", async () => {
    const p = port();
    const owner = await person();
    const visitor = await person();
    const made = (await mustCreateAgent(app, owner)) as { id: string };
    const { conversationId: s } = await seedSocial(app, { owner, agentId: made.id, visitor });
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, started_at)
       values ('reply', 'running', $1, $2, $3, $4, 'others', 'human', now()) returning id`,
      [s, made.id, owner.id, visitor.id],
    );
    const run: RunTicket = { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: s };
    // Its reply, posted (by whoever served it): a message of the Agent's with the run's id.
    await db.query(
      `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body, client_txn) select $1, c.seq, $2, 'text', '{"text":"你好"}'::jsonb, $3 from c`,
      [s, made.id, run.id],
    );
    const before = noted;
    await p.finish(run, { status: "done" }, null, NOTHING);
    expect((await db.query<{ status: string }>("select status from agent_runs where id = $1", [run.id])).rows[0]!.status).toBe("done");
    expect(noted).toBe(before);
  });
});
