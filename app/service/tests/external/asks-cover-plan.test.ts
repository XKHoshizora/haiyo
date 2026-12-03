import pg from "pg";
import { describe, expect, it } from "vitest";
import { writeAsks } from "../../src/agents/external/authority.ts";
import { profileOf } from "../../src/agents/external/profile.ts";
import type { ExternalAdmitPlan } from "../../src/agents/port-impl.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S2, carried K2 (S1 re-review 2, C3): admission compares EVERY sequence the plan was made for with the asks that may
 * run now — also when no ask waits (none left the run): a planned sequence no runnable ask authorises refuses the run. Nothing is counted,
 * and the refusal is recorded (read on a connection of its own).
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
let n = 0;
const person = (): Promise<Actor> => signUp(app, `exk2${++n}x${Math.floor(Math.random() * 1e6)}`);

async function said(c: string, sender: string, text: string): Promise<number> {
  const { rows } = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', $3::jsonb from c returning seq::text as seq`,
    [c, sender, JSON.stringify({ text })],
  );
  return Number(rows[0]!.seq);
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

describe("K2: every planned sequence is an authorised one", () => {
  it("a run whose plan covers two of the owner's messages but only ONE has a row (none waiting): refused, never admitted nor counted", async () => {
    const owner = await person();
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [made.id, c.rows[0]!.id]);
    const a = await said(made.conversationId, owner.id, "ASKED 明天几点？");
    const b = await said(made.conversationId, owner.id, "NOT-ASKED 顺便看看这个");
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint, $5::bigint], $5, 'human') returning id`,
      [made.conversationId, made.id, owner.id, a, b],
    );
    const run: RunTicket = { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: made.conversationId };
    // Only `a` is authorised (the owner's act on it); `b` has no row at all.
    await db.tx((t) => writeAsks(t, run.id, [{ seq: a, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }], "new"));
    const out = await app.agentPort.prepareExternalRun(run, profileOf("claude_code"));
    expect(out).toEqual({ prepared: false, end: { status: "cancelled" } });
    expect(
      await fresh<{ status: string; source: string | null; billing: string | null; admitted: boolean }>(
        "select status, source, billing, admitted_at is not null as admitted from agent_runs where id = $1",
        [run.id],
      ),
    ).toEqual([{ status: "cancelled", source: null, billing: null, admitted: false }]);
  });

  it("every planned sequence authorised: admitted (the same run, its rows whole)", async () => {
    const owner = await person();
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [made.id, c.rows[0]!.id]);
    const a = await said(made.conversationId, owner.id, "ASKED 明天几点？");
    const b = await said(made.conversationId, owner.id, "ASKED-TOO 顺便看看这个");
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint, $5::bigint], $5, 'human') returning id`,
      [made.conversationId, made.id, owner.id, a, b],
    );
    const run: RunTicket = { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: made.conversationId };
    await db.tx((t) =>
      writeAsks(
        t,
        run.id,
        [a, b].map((seq) => ({ seq, rev: null, kind: "owner_message" as const, authorisedBy: owner.id, caller: { id: owner.id, lane: "own" as const }, via: "human" as const, errand: null })),
        "new",
      ),
    );
    expect(await app.agentPort.prepareExternalRun(run, profileOf("claude_code"))).toMatchObject({ prepared: true, billing: "key" });
  });

  it("with null call_seqs in a group, planning pins covers_seq: a runnable ask for ANOTHER sequence refuses the run (never admitted or counted)", async () => {
    const owner = await person();
    const mia = await person();
    const g = await group(app, owner, "楼里的群", [mia, await person()]);
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [made.id, c.rows[0]!.id]);
    const a = await said(g, owner.id, "OWNER-A 这条授权了");
    const b = await said(g, mia.id, "MIA-B 这条没授权");
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'own', $3, null, $4, 'human') returning id`,
      [g, made.id, owner.id, b],
    );
    const run: RunTicket = { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: g };
    // Only `a` has a runnable ask; `covers_seq` (`b`), which `callsSeen` pins when `call_seqs` is null, has none.
    await db.tx((t) => writeAsks(t, run.id, [{ seq: a, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }], "new"));
    const out = await app.agentPort.prepareExternalRun(run, profileOf("claude_code"));
    expect(out).toEqual({ prepared: false, end: { status: "cancelled" } });
    expect(
      await fresh<{ status: string; source: string | null; billing: string | null; admitted: boolean }>(
        "select status, source, billing, admitted_at is not null as admitted from agent_runs where id = $1",
        [run.id],
      ),
    ).toEqual([{ status: "cancelled", source: null, billing: null, admitted: false }]);
  });

  it("with null call_seqs in a group, when covers_seq IS authorised by a runnable ask, preparation admits it", async () => {
    const owner = await person();
    const mia = await person();
    const g = await group(app, owner, "楼里的群", [mia, await person()]);
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [made.id, c.rows[0]!.id]);
    const a = await said(g, owner.id, "OWNER-A 帮我看看");
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'own', $3, null, $4, 'human') returning id`,
      [g, made.id, owner.id, a],
    );
    const run: RunTicket = { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: g };
    await db.tx((t) => writeAsks(t, run.id, [{ seq: a, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }], "new"));
    expect(await app.agentPort.prepareExternalRun(run, profileOf("claude_code"))).toMatchObject({ prepared: true, billing: "key" });
  });

  it("public re-admission via admitExternalRun ignores caller-supplied mayAsk and mark: both are derived from the private plan / locked row", async () => {
    const owner = await person();
    const mia = await person();
    const g = await group(app, owner, "楼里的群", [mia, await person()]);
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [made.id, c.rows[0]!.id]);
    const a = await said(g, owner.id, "OWNER-GROUP 帮我看下");
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint], $4, 'human') returning id`,
      [g, made.id, owner.id, a],
    );
    const run: RunTicket = { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: g };
    await db.tx((t) => writeAsks(t, run.id, [{ seq: a, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }], "new"));
    const prepared = await app.agentPort.prepareExternalRun(run, profileOf("claude_code"));
    if (!prepared.prepared) throw new Error(`not prepared: ${JSON.stringify(prepared)}`);
    const realMark = prepared.plan.mark;
    expect(realMark).toBeTruthy();
    expect(
      await fresh<{ external_mark: string | null; may_ask: boolean | null }>("select external_mark, may_ask from agent_runs where id = $1", [run.id]),
    ).toEqual([{ external_mark: realMark, may_ask: false }]);
    // Tampered caller-supplied mark & mayAsk on public re-admission must NOT overwrite the stored private-plan mark or forge may_ask=true.
    const tampered = { ...prepared.plan.admit, mark: "FORGED-MARK", mayAsk: true } as unknown as ExternalAdmitPlan;
    expect(await app.agentPort.admitExternalRun(run, tampered)).toEqual({ admitted: true, billing: "key" });
    expect(
      await fresh<{ external_mark: string | null; may_ask: boolean | null }>("select external_mark, may_ask from agent_runs where id = $1", [run.id]),
    ).toEqual([{ external_mark: realMark, may_ask: false }]);
    // Nulling mark on public re-admission must ALSO leave the private-plan mark intact.
    const nulled = { ...prepared.plan.admit, mark: null, mayAsk: true } as unknown as ExternalAdmitPlan;
    expect(await app.agentPort.admitExternalRun(run, nulled)).toEqual({ admitted: true, billing: "key" });
    expect(
      await fresh<{ external_mark: string | null; may_ask: boolean | null }>("select external_mark, may_ask from agent_runs where id = $1", [run.id]),
    ).toEqual([{ external_mark: realMark, may_ask: false }]);
  });
});
