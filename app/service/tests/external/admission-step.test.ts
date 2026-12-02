import pg from "pg";
import { describe, expect, it } from "vitest";
import { writeAsks } from "../../src/agents/external/authority.ts";
import { profileOf } from "../../src/agents/external/profile.ts";
import type { ExternalAdmitPlan } from "../../src/agents/port-impl.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { setOwnerLimit } from "../helpers/others.ts";
import { seedSocial, SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S1: the SHARED ADMISSION STEP of an external Agent's run (design 2026-12-01 revision 4, §1 The seam, §2.7, §7;
 * agents/port-impl.ts `DbAgentPort.admitExternalRun`), on real rows of migration 086 — an Agent whose persisted producer is `external`,
 * its `external_agents` row and its connection (the standing is the one expression, agents/external/kind.ts `standingSql`). Every
 * assertion is on rows, read on a connection of its own after commit where the claim is that something survives.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const POINT = 1_000_000n;
let n = 0;
const person = (): Promise<Actor> => signUp(app, `exas${++n}x${Math.floor(Math.random() * 1e6)}`);

interface External {
  id: string;
  conversationId: string;
  connectionId: string;
}
/** An external Agent of `owner`'s as migration 086 records one: producer `external`, no model, its connection and its `external_agents` row. */
async function externalAgent(owner: Actor, o: { billing?: "key" | "subscription"; billingSeen?: "key" | "subscription" | "unknown" } = {}): Promise<External> {
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query(
    "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', $3, $4, 'full')",
    [made.id, c.rows[0]!.id, o.billing ?? "key", o.billingSeen ?? "key"],
  );
  return { id: made.id, conversationId: made.conversationId, connectionId: c.rows[0]!.id };
}

/** A message of `sender` in conversation `c`, at its next seq. */
async function said(c: string, sender: string, text: string): Promise<number> {
  const { rows } = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', $3::jsonb from c returning seq::text as seq`,
    [c, sender, JSON.stringify({ text })],
  );
  return Number(rows[0]!.seq);
}

/** A queued reply run of Agent `a` in `c`, answering `seq` for `caller` (lane `others`). */
async function queued(a: External, ownerId: string, c: string, caller: string, seq: number): Promise<RunTicket> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
     values ('reply', $1, $2, $3, 'queued', 'others', $4, array[$5::bigint], $5, 'human') returning id`,
    [c, a.id, ownerId, caller, seq],
  );
  // Its ask, as S3's writer writes one on a key standing (fix round 2: admission re-authorises every call by it).
  await db.tx((t) => writeAsks(t, rows[0]!.id, [{ seq, rev: null, kind: "key", authorisedBy: null, caller: { id: caller, lane: "others" }, via: "human", errand: null }], "new"));
  return { id: rows[0]!.id, agentId: a.id, ownerId, conversationId: c };
}

/** The admission part of the run's plan (`planRun` with Claude Code's profile); the plan must be made. */
async function planOf(run: RunTicket): Promise<ExternalAdmitPlan> {
  const planned = await app.agentPort.planRun(run, profileOf("claude_code"));
  if (!planned.planned) throw new Error(`not planned: ${JSON.stringify(planned)}`);
  return planned.admit;
}

/** One statement on a connection of its own (what another process, or the service after a restart, reads). */
async function fresh<T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]> {
  const c = new pg.Client({ connectionString: testDatabaseUrl() });
  await c.connect();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

describe("the shared admission step of an external run (admitExternalRun)", () => {
  it("K1: refused on an already QUEUED run, it never throws — ONE transaction cancels the run and records its sender's refusal, and both survive (a second connection reads them after commit)", async () => {
    const owner = await person();
    const visitor = await person();
    const x = await externalAgent(owner);
    await setOwnerLimit(db, owner.id, 6n * POINT);
    // One key chain of others' admitted today: the owner's number (6 points) is reached.
    await db.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, source, billing, admitted_at, started_at, finished_at)
       values ('reply', $1, $2, $3, 'done', 'others', $4, 'external', 'key', now(), now(), now())`,
      [x.conversationId, x.id, owner.id, visitor.id],
    );
    const { conversationId: s } = await seedSocial(app, { owner, agentId: x.id, visitor });
    const seq = await said(s, visitor.id, "在吗？");
    const run = await queued(x, owner.id, s, visitor.id, seq);
    const out = await app.agentPort.admitExternalRun(run, await planOf(run));
    expect(out).toMatchObject({ admitted: false, end: { status: "cancelled" } });
    expect(
      await fresh<{ status: string; error: string | null; source: string | null; admitted: boolean; finished: boolean }>(
        "select status, error, source, admitted_at is not null as admitted, finished_at is not null as finished from agent_runs where id = $1",
        [run.id],
      ),
    ).toEqual([{ status: "cancelled", error: null, source: null, admitted: false, finished: true }]);
    expect(await fresh<{ seq: string; sender: string; reason: string }>("select seq::text as seq, sender_id as sender, reason from call_refusals where conversation_id = $1 and agent_id = $2", [s, x.id])).toEqual([
      { seq: String(seq), sender: visitor.id, reason: "others_limit" },
    ]);
  });

  it("below the owner's number the queued run is admitted in that step — external, on the key, the run still queued for its offer", async () => {
    const owner = await person();
    const visitor = await person();
    const x = await externalAgent(owner);
    const { conversationId: s } = await seedSocial(app, { owner, agentId: x.id, visitor });
    const seq = await said(s, visitor.id, "你好");
    const run = await queued(x, owner.id, s, visitor.id, seq);
    expect(await app.agentPort.admitExternalRun(run, await planOf(run))).toMatchObject({ admitted: true, billing: "key" });
    expect(
      await fresh<{ status: string; source: string | null; billing: string | null; admitted: boolean }>(
        "select status, source, billing, admitted_at is not null as admitted from agent_runs where id = $1",
        [run.id],
      ),
    ).toEqual([{ status: "queued", source: "external", billing: "key", admitted: true }]);
    expect((await db.query("select 1 from call_refusals where conversation_id = $1", [s])).rowCount).toBe(0);
  });
});

describe("the plan of an external run (planRun with the product's profile)", () => {
  it("plans the queued run as an in-site one is planned — the system text and the owner's words as its last turn — and changes nothing of the run; then admitted on that plan", async () => {
    const owner = await person();
    const x = await externalAgent(owner);
    await db.query("update agents set persona = 'A careful helper.' where principal_id = $1", [x.id]);
    const seq = await said(x.conversationId, owner.id, "明天提醒我买牛奶");
    const run = await queued(x, owner.id, x.conversationId, owner.id, seq);
    await db.query("update agent_runs set lane = 'own' where id = $1", [run.id]);
    const planned = await app.agentPort.planRun(run, profileOf("claude_code"));
    if (!planned.planned) throw new Error(`not planned: ${JSON.stringify(planned)}`);
    expect(planned.admit).toMatchObject({ covers: seq, social: null, forOthers: false });
    expect(planned.system.length).toBeGreaterThan(0);
    expect(JSON.stringify(planned.messages.at(-1))).toContain("明天提醒我买牛奶");
    expect(
      await fresh<{ status: string; source: string | null; admitted: boolean; settled: boolean }>(
        "select status, source, admitted_at is not null as admitted, exists (select 1 from usage_records u where u.run_id = r.id) as settled from agent_runs r where id = $1",
        [run.id],
      ),
    ).toEqual([{ status: "queued", source: null, admitted: false, settled: false }]);
    expect(await app.agentPort.admitExternalRun(run, planned.admit)).toMatchObject({ admitted: true, billing: "key" });
  });

  it("a run that ends at its plan (its Agent paused) is ended from queued in that transaction, never thrown: a second connection reads it", async () => {
    const owner = await person();
    const x = await externalAgent(owner);
    const seq = await said(x.conversationId, owner.id, "在吗");
    const run = await queued(x, owner.id, x.conversationId, owner.id, seq);
    await db.query("update agent_runs set lane = 'own' where id = $1", [run.id]);
    await db.query("update agents set paused = true where principal_id = $1", [x.id]);
    expect(await app.agentPort.planRun(run, profileOf("codex"))).toEqual({ planned: false, end: { status: "cancelled", error: "agent_paused" } });
    expect(await fresh<{ status: string; error: string | null; finished: boolean }>("select status, error, finished_at is not null as finished from agent_runs where id = $1", [run.id])).toEqual([
      { status: "cancelled", error: "agent_paused", finished: true },
    ]);
  });
});
