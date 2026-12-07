import { describe, expect, it } from "vitest";
import { standingSql } from "../../src/agents/external/kind.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { recoverRuns, staleAfterMs, sweepStaleRuns } from "../../src/agents/port-impl.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * External Agents, task S1 (design 2026-12-01 revision 4, §1 The seam, §2.4): the site's worker never works on an external Agent's run —
 * its product produces the reply (S2's hub delivers it). `claimNext` never claims one (migration 103's frozen `agent_runs.producer`),
 * and start-up recovery and the stale-run sweep pass a running one by: its outcome is the hub's (lease, deadline), never "lost mid-call".
 * An in-site run beside it is claimed, recovered and swept exactly as before.
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
let n = 0;
const person = (): Promise<Actor> => signUp(app, `exws${++n}x${Math.floor(Math.random() * 1e6)}`);
const silent = { error: () => {}, warn: () => {}, info: () => {} };

/** An Agent of a new owner: in-site on a site model, or external as migration 103 records one (producer `external`, no model). */
async function agentOf(kind: "site" | "external"): Promise<{ owner: Actor; id: string; conversationId: string }> {
  const owner = await person();
  const a = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  await db.query(
    kind === "site"
      ? "update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = $1"
      : "update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1",
    [a.id],
  );
  return { owner, ...a };
}
/** A reply run of the Agent's in its own conversation: `queued`, or `running` since `startedMsAgo`. */
async function runOf(a: { owner: Actor; id: string; conversationId: string }, status: "queued" | "running", startedMsAgo = 0): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, triggered_by, started_at)
     values ('reply', $1, $2, $3, $4, 'own', $3, 'human', case when $4 = 'running' then now() - ($5::bigint * interval '1 millisecond') end) returning id`,
    [a.conversationId, a.id, a.owner.id, status, startedMsAgo],
  );
  return rows[0]!.id;
}
const statusOf = async (id: string) => (await db.query<{ status: string; producer: string }>("select status, producer from agent_runs where id = $1", [id])).rows[0];

describe("the site's worker passes an external Agent's run by", () => {
  it("claimNext never claims an external run, queued first; the in-site run queued after it is claimed", async () => {
    const x = await runOf(await agentOf("external"), "queued");
    expect(await app.agentPort.claimNext()).toBeNull();
    expect(await statusOf(x)).toEqual({ status: "queued", producer: "external" });
    const s = await runOf(await agentOf("site"), "queued");
    expect((await app.agentPort.claimNext())?.id).toBe(s);
    expect(await app.agentPort.claimNext()).toBeNull();
    expect(await statusOf(x)).toEqual({ status: "queued", producer: "external" });
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = any($1::uuid[])", [[x, s]]);
  });

  it("an owner's external runs RUNNING (the product's slots, §4.4) take none of the site's slots: the owner's in-site run is claimed beside as many as the site's numbers (fix round 1, I8)", async () => {
    const x = await agentOf("external");
    const s = (await mustCreateAgent(app, x.owner)) as { id: string; conversationId: string };
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = $1", [s.id]);
    const busy: string[] = [];
    for (let i = 0; i < Math.max(app.deps.config.agentMaxConcurrentRuns, app.deps.config.agentMaxConcurrentOthersRuns); i++) {
      // (One active run per Agent and conversation: each running run another external Agent of the owner's.)
      const e = (await mustCreateAgent(app, x.owner)) as { id: string; conversationId: string };
      await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [e.id]);
      const { rows } = await db.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, triggered_by, started_at)
         values ('reply', $1, $2, $3, 'running', 'others', $3, 'human', now()) returning id`,
        [e.conversationId, e.id, x.owner.id],
      );
      busy.push(rows[0]!.id);
    }
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, triggered_by) values ('reply', $1, $2, $3, 'queued', 'others', $3, 'human') returning id`,
      [s.conversationId, s.id, x.owner.id],
    );
    expect((await app.agentPort.claimNext())?.id).toBe(rows[0]!.id);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = any($1::uuid[])", [[...busy, rows[0]!.id]]);
  });

  it("start-up recovery leaves an external running run as it is; an in-site one is recovered", async () => {
    const x = await runOf(await agentOf("external"), "running");
    const s = await runOf(await agentOf("site"), "running");
    // (Catch-up merge, 2026-12-07: recovery passes an external run by while the external seam is on — with a hub to end it. Without the
    // seam its statement is as it always was, so that start-up can run on a schema from before the external Agents' migrations.)
    const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: { warn: () => {} } as never, db });
    expect(await recoverRuns(db, { ...app.deps.config, external: seam } as typeof app.deps.config, silent)).toBe(1);
    expect(await statusOf(x)).toEqual({ status: "running", producer: "external" });
    expect((await statusOf(s))!.status).not.toBe("running");
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [x]);
  });

  it("the stale-run sweep leaves an external run running past the bound as it is; an in-site one is released", async () => {
    const past = staleAfterMs(app.deps.config) + 60_000;
    const x = await runOf(await agentOf("external"), "running", past);
    const s = await runOf(await agentOf("site"), "running", past);
    expect(await sweepStaleRuns(app.agentPort, db, app.deps.config, silent, () => false)).toBe(1);
    expect(await statusOf(x)).toEqual({ status: "running", producer: "external" });
    expect((await statusOf(s))!.status).not.toBe("running");
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [x]);
  });
});
