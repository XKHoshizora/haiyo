import pg from "pg";
import { describe, expect, it } from "vitest";
import { profileOf } from "../../src/agents/external/profile.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import { runEnded } from "../../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../../src/errands/seams.ts";
import { queueTurn } from "../../src/errands/store.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { hermetic } from "../errands-b-config.ts";
import { signUp } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * External Agents, task S1, fix round 1 (review I2): an errand's OPENING of an external Agent is planned by its own loader
 * (`openingPlan`: `loadOpening`, `openingSystemText`, the instruction as the one turn) from the product's profile — never thrown, which
 * left the run queued for good. The in-site plan of the same errand is the parity it is held to (the same system text and turn).
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });
const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, acceptOpening: async () => "held" };
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
function port(): DbAgentPort {
  const config: Config = { ...app.deps.config, errands: { ...app.deps.config.errands, enabled: true }, social: { ...app.deps.config.social, enabled: true } };
  const { db: pool, blobs, conversations, reads } = app.deps;
  return createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: quiet, errands });
}
let n = 0;

/** A drafting errand of A's X toward Y, its instruction recorded, its opening queued: the run's ticket. */
async function opening(external: boolean): Promise<RunTicket & { instruction: string }> {
  const a = await signUp(app, `exop${++n}x${Math.floor(Math.random() * 1e6)}`);
  const e = await seedErrand(app, { a });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null, persona = 'A careful helper.' where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  await db.query("update errands set notes_revision = 0 where id = $1", [e.errand.id]);
  if (external) {
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null where principal_id = $1", [e.x]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [a.id]);
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [e.x, c.rows[0]!.id]);
  }
  const instruction = "OPENING-INSTRUCTION 帮我问问他周六有没有空";
  const seq = await db.tx(async (t) => {
    await lockConversation(t, e.own);
    return (await insertMessage(t, e.own, a.id, "text", { text: instruction }, null)).seq;
  });
  const asked = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, finished_at)
     values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [e.own, e.x, a.id, seq],
  );
  await db.query(
    `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, array[$2::bigint], $3, 'started', $4, 0)`,
    [e.own, seq, asked.rows[0]!.id, e.errand.id],
  );
  const q = await db.tx((t) => queueTurn(t, e.errand.id, "initiator", "opening"));
  if (q === "deferred") throw new Error("the opening stayed owed");
  return { id: q.run.id, agentId: e.x, ownerId: a.id, conversationId: e.own, instruction };
}

describe("an external Agent's errand opening (I2)", () => {
  it("is planned by the opening's own loader from the profile — the instruction its one turn, the run still queued — as the in-site opening is", async () => {
    const p = port();
    const ext = await opening(true);
    const planned = await p.planRun(ext, profileOf("claude_code"));
    if (!planned.planned) throw new Error(`not planned: ${JSON.stringify(planned.end)}`);
    expect(planned.messages).toHaveLength(1);
    expect(JSON.stringify(planned.messages[0])).toContain(ext.instruction);
    expect(planned.system).toContain("A careful helper.");
    expect(planned.mayAsk).toBe(false);
    const c = new pg.Client({ connectionString: testDatabaseUrl() });
    await c.connect();
    try {
      expect((await c.query("select status, source from agent_runs where id = $1", [ext.id])).rows).toEqual([{ status: "queued", source: null }]);
    } finally {
      await c.end();
    }
    // The in-site opening of an errand made alike: its request is the same shape — one turn, the instruction.
    const site = await opening(false);
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [site.id]);
    const prepared = await p.begin(site);
    if (!("call" in prepared)) throw new Error(`not begun: ${JSON.stringify(prepared)}`);
    expect(prepared.call.messages).toHaveLength(1);
    expect(JSON.stringify(prepared.call.messages[0])).toBe(JSON.stringify(planned.messages[0]));
    await p.releaseRun(site.id);
  });
});
