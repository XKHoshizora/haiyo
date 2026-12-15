import { noActivity } from "../helpers/no-activity.ts";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { profileOf } from "../../src/agents/external/profile.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { seedSocial, SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S1, fix round 1 (review `extagents-S1-review-codex.md`): the guards of an external run's plan (`planRun`) and its
 * admission step (`admitExternalRun`, `prepareExternalRun`), each on real rows of migration 103 and read back on a connection of its own.
 *  - C1: the ticket a caller hands in is the run's row (Agent, owner, conversation, external producer), or nothing is planned or admitted.
 *  - C2: a plan its admission finds stale (a call taken out since) is never admitted; it is planned again.
 *  - C3: a connection of another owner is no connection; an Agent not bound (revoked) is planned and admitted on nothing.
 *  - I3: a second admission of an admitted run returns the admission its row holds.
 *  - I5: a run ended at its plan by `planIn` itself (every call refused) settles its released 留言 too.
 *  - I2: an errand's opening of an external Agent is planned (no longer thrown, leaving the run queued).
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
let n = 0;
const person = (): Promise<Actor> => signUp(app, `expg${++n}x${Math.floor(Math.random() * 1e6)}`);

interface External {
  id: string;
  conversationId: string;
  connectionId: string;
}
/** Makes Agent `id` of `owner`'s external as migration 103 records one, on a connection of `connectionOwner` (the owner by default). */
async function makeExternal(id: string, owner: Actor, connectionOwner: Actor = owner): Promise<string> {
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [connectionOwner.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
    id,
    c.rows[0]!.id,
  ]);
  return c.rows[0]!.id;
}
async function externalAgent(owner: Actor, connectionOwner: Actor = owner): Promise<External> {
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  return { ...made, connectionId: await makeExternal(made.id, owner, connectionOwner) };
}

async function said(c: string, sender: string, text: string): Promise<number> {
  const { rows } = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', $3::jsonb from c returning seq::text as seq`,
    [c, sender, JSON.stringify({ text })],
  );
  return Number(rows[0]!.seq);
}

/** A queued reply run of Agent `agentId` in `c`, answering `seqs` for `caller` in `lane`. */
async function queued(agentId: string, ownerId: string, c: string, caller: string, seqs: number[], lane: "own" | "others"): Promise<RunTicket> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
     values ('reply', $1, $2, $3, 'queued', $4, $5, $6::bigint[], $7, 'human') returning id`,
    [c, agentId, ownerId, lane, caller, seqs, Math.max(...seqs)],
  );
  // Its asks, as S3's writer writes them (fix round 2: admission re-authorises every call by them).
  const asks: Ask[] = seqs.map((seq) =>
    lane === "own"
      ? { seq, rev: null, kind: "owner_message", authorisedBy: ownerId, caller: { id: caller, lane }, via: "human", errand: null }
      : { seq, rev: null, kind: "key", authorisedBy: null, caller: { id: caller, lane }, via: "human", errand: null },
  );
  await db.tx((t) => writeAsks(t, rows[0]!.id, asks, "new"));
  return { id: rows[0]!.id, agentId, ownerId, conversationId: c };
}

async function fresh<T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]> {
  const c = new pg.Client({ connectionString: testDatabaseUrl() });
  await c.connect();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}
const runRow = (id: string) =>
  fresh<{ status: string; error: string | null; source: string | null; admitted: boolean }>(
    "select status, error, source, admitted_at is not null as admitted from agent_runs where id = $1",
    [id],
  );

describe("C1: an external run's ticket is its row", () => {
  it("a visitor's social run handed in with the Agent's OWN conversation: nothing planned (the owner's history never read into it), nothing admitted, the run left queued", async () => {
    const owner = await person();
    const visitor = await person();
    const x = await externalAgent(owner);
    await said(x.conversationId, owner.id, "PRIVATE-OWN-WORDS 我的银行卡密码提示");
    const { conversationId: s } = await seedSocial(app, { owner, agentId: x.id, visitor });
    const seq = await said(s, visitor.id, "在吗？");
    const run = await queued(x.id, owner.id, s, visitor.id, [seq], "others");
    const forged: RunTicket = { ...run, conversationId: x.conversationId };
    let planned: unknown = null;
    await expect(
      (async () => {
        planned = await app.agentPort.prepareExternalRun(forged, profileOf("claude_code"));
      })(),
    ).rejects.toThrow(/ticket is not its row/);
    expect(JSON.stringify(planned)).not.toContain("PRIVATE-OWN-WORDS");
    expect(await runRow(run.id)).toEqual([{ status: "queued", error: null, source: null, admitted: false }]);
    const honest = await app.agentPort.prepareExternalRun(run, profileOf("claude_code"));
    if (!honest.prepared) throw new Error("the honest ticket is prepared");
    const at = await fresh<{ at: string }>("select admitted_at::text as at from agent_runs where id = $1", [run.id]);
    await expect(app.agentPort.admitExternalRun(forged, honest.plan.admit)).rejects.toThrow(/ticket is not its row/);
    // Another owner named on the ticket: refused alike.
    await expect(app.agentPort.admitExternalRun({ ...run, ownerId: visitor.id }, honest.plan.admit)).rejects.toThrow(/ticket is not its row/);
    expect(await runRow(run.id)).toEqual([{ status: "queued", error: null, source: "external", admitted: true }]);
    expect(await fresh<{ at: string }>("select admitted_at::text as at from agent_runs where id = $1", [run.id])).toEqual(at);
  });
});

describe("C3: bound means the owner's own live connection", () => {
  it("an external_agents row naming ANOTHER owner's connection gives no standing: the run ends model_gone at its plan, never admitted", async () => {
    const owner = await person();
    const stranger = await person();
    const x = await externalAgent(owner, stranger);
    const seq = await said(x.conversationId, owner.id, "在吗");
    const run = await queued(x.id, owner.id, x.conversationId, owner.id, [seq], "own");
    expect(await app.agentPort.prepareExternalRun(run, profileOf("claude_code"))).toEqual({ prepared: false, end: { status: "failed", error: "model_gone" } });
    expect(await runRow(run.id)).toEqual([{ status: "failed", error: "model_gone", source: null, admitted: false }]);
  });

  it("a connection revoked after the admission: its retry is withheld (nothing served, nothing counted again); revoked before the plan: model_gone", async () => {
    const owner = await person();
    const x = await externalAgent(owner);
    const seq = await said(x.conversationId, owner.id, "在吗");
    const first = await queued(x.id, owner.id, x.conversationId, owner.id, [seq], "own");
    const prepared = await app.agentPort.prepareExternalRun(first, profileOf("claude_code"));
    if (!prepared.prepared) throw new Error("prepared while bound");
    noActivity(prepared.plan);
    await db.query("update external_connections set revoked_at = now() where id = $1", [x.connectionId]);
    expect(await app.agentPort.admitExternalRun(first, prepared.plan.admit)).toEqual({ admitted: false, withheld: { status: "failed", error: "model_gone" } });
    expect(await runRow(first.id)).toEqual([{ status: "queued", error: null, source: "external", admitted: true }]);
    // (The first stays queued for its deadline: another Agent of the owner's, its connection revoked before its run is planned.)
    const y = await externalAgent(owner);
    await db.query("update external_connections set revoked_at = now() where id = $1", [y.connectionId]);
    const second = await queued(y.id, owner.id, y.conversationId, owner.id, [await said(y.conversationId, owner.id, "在吗")], "own");
    expect(await app.agentPort.prepareExternalRun(second, profileOf("claude_code"))).toEqual({ prepared: false, end: { status: "failed", error: "model_gone" } });
    expect(await runRow(second.id)).toEqual([{ status: "failed", error: "model_gone", source: null, admitted: false }]);
  });
});

describe("C2: admission admits only the plan of the row as it is", () => {
  it("the next worker can tell from the admitted run that a group prompt carried the look", async () => {
    const owner = await person();
    const caller = await person();
    const g = await group(app, owner, "小组", [caller, await person()]);
    const made = (await mustCreateAgent(app, owner)) as { id: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
    await makeExternal(made.id, owner);
    await db.query(
      `insert into agent_looks (agent_id, revision, state, full_key, card_key, description, description_source, job)
       values ($1::uuid, 1, 'shown', 'look-full-' || $1::text, 'look-card-' || $1::text, '蓝色', 'owner', 'idle')`,
      [made.id],
    );
    const seq = await said(g, caller.id, "你好");
    const run = await queued(made.id, owner.id, g, caller.id, [seq], "others");
    const prepared = await app.agentPort.prepareExternalRun(run, profileOf("claude_code"));
    expect(prepared.prepared).toBe(true);
    expect(await fresh<{ shown: boolean }>("select group_look_shown as shown from agent_runs where id = $1", [run.id])).toEqual([{ shown: true }]);
  });

  it("a group run, one caller blocked after its admission: the old plan is STALE at its retry (the call taken out); planned again it is admitted on the calls left, counted once", async () => {
    const owner = await person();
    const mia = await person();
    const ned = await person();
    const g = await group(app, owner, "楼里的群", [mia, ned]);
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
    await makeExternal(made.id, owner);
    const m = await said(g, mia.id, "MIA-WORDS-c2 账对了吗？");
    const nd = await said(g, ned.id, "NED-WORDS-c2 我也问");
    const run = await queued(made.id, owner.id, g, mia.id, [m, nd], "others");
    const first = await app.agentPort.prepareExternalRun(run, profileOf("claude_code"));
    if (!first.prepared) throw new Error(`not prepared: ${JSON.stringify(first)}`);
    const planned = first.plan;
    expect(JSON.stringify(planned.messages)).toContain("MIA-WORDS-c2");
    const at = await fresh<{ at: string }>("select admitted_at::text as at from agent_runs where id = $1", [run.id]);
    expect((await api(app, owner, "PUT", `/api/blocks/${mia.id}`)).status).toBe(200);
    expect(await app.agentPort.admitExternalRun(run, planned.admit)).toEqual({ admitted: false, stale: true });
    expect(await runRow(run.id)).toEqual([{ status: "queued", error: null, source: "external", admitted: true }]);
    expect((await fresh<{ calls: string[] }>("select call_seqs::text[] as calls from agent_runs where id = $1", [run.id]))[0]!.calls).toEqual([String(nd)]);
    const again = await app.agentPort.prepareExternalRun(run, profileOf("claude_code"));
    if (!again.prepared) throw new Error(`not prepared: ${JSON.stringify(again)}`);
    // The plan admitted is the one made for the calls left (ned's alone); what of the group's history it shows is `loadContext`'s, as in-site.
    expect(again.plan.admit.basis.calls).toBe(String(nd));
    expect(JSON.stringify(again.plan.messages)).toContain("NED-WORDS-c2");
    expect(again.plan.place).toBe("group");
    expect(await runRow(run.id)).toEqual([{ status: "queued", error: null, source: "external", admitted: true }]);
    expect(await fresh<{ at: string }>("select admitted_at::text as at from agent_runs where id = $1", [run.id])).toEqual(at);
  });
});

describe("I3: an admitted run admitted again (a restart before its offer)", () => {
  it("returns the admission its row holds — never throws, nothing written again", async () => {
    const owner = await person();
    const visitor = await person();
    const x = await externalAgent(owner);
    const { conversationId: s } = await seedSocial(app, { owner, agentId: x.id, visitor });
    const seq = await said(s, visitor.id, "你好");
    const run = await queued(x.id, owner.id, s, visitor.id, [seq], "others");
    const prepared = await app.agentPort.prepareExternalRun(run, profileOf("claude_code"));
    if (!prepared.prepared) throw new Error("prepared");
    const planned = prepared.plan;
    expect(prepared.billing).toBe("key");
    const at = (await fresh<{ at: string }>("select admitted_at::text as at from agent_runs where id = $1", [run.id]))[0]!.at;
    expect(await app.agentPort.admitExternalRun(run, planned.admit)).toEqual({ admitted: true, billing: "key" });
    expect((await fresh<{ at: string }>("select admitted_at::text as at from agent_runs where id = $1", [run.id]))[0]!.at).toBe(at);
  });
});

describe("I5: an end planIn records itself settles the run's released 留言", () => {
  it("a group run whose every call is refused at its plan (BLOCKED_SINCE): its released call is no longer released", async () => {
    const owner = await person();
    const mia = await person();
    const ned = await person();
    const g = await group(app, owner, "楼里的群", [mia, ned]);
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
    await makeExternal(made.id, owner);
    const m = await said(g, mia.id, "MIA-ASK-i5");
    const run = await queued(made.id, owner.id, g, mia.id, [m], "others");
    const release = await db.query<{ id: string }>("insert into external_releases (owner_id, agent_id, act) values ($1, $2, 'release') returning id", [owner.id, made.id]);
    const w = await db.query<{ id: string }>(
      "insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, receipt_to, converted) values ($1, $2, $3, $4, $5, 'others', 'human', $5, false) returning id",
      [made.id, owner.id, g, m, mia.id],
    );
    await db.query("update external_waiting set state = 'released', release_id = $2, run_id = $3 where id = $1", [w.rows[0]!.id, release.rows[0]!.id, run.id]);
    expect((await api(app, owner, "PUT", `/api/blocks/${mia.id}`)).status).toBe(200);
    expect(await app.agentPort.prepareExternalRun(run, profileOf("claude_code"))).toMatchObject({ prepared: false, end: { status: "cancelled" } });
    expect((await runRow(run.id))[0]).toMatchObject({ status: "cancelled", admitted: false });
    expect((await fresh<{ state: string }>("select state from external_waiting where id = $1", [w.rows[0]!.id]))[0]!.state).not.toBe("released");
  });
});
