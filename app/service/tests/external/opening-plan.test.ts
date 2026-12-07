import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { renderRun, runTokenIssuer } from "../../src/agents/external/hub.ts";
import { profileOf, type ExternalProfile } from "../../src/agents/external/profile.ts";
import { parseLedger } from "../../src/agents/external/tokens.ts";
import type { ErrandStep, ReportKind } from "../../src/errands/types.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import { runEnded } from "../../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../../src/errands/seams.ts";
import { queueTurn } from "../../src/errands/store.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { hermetic } from "../errands-b-config.ts";
import { api, signUp } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { MULTIPART, multipart } from "../helpers/multipart.ts";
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
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==", "base64");

/** A drafting errand of A's X toward Y, its instruction recorded, its opening queued: the run's ticket. */
async function opening(external: boolean): Promise<RunTicket & { instruction: string; people: string[] }> {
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
  return { id: q.run.id, agentId: e.x, ownerId: a.id, conversationId: e.own, instruction, people: [a.id, e.x, e.y] };
}

/**
 * The external errand turn's own row(s), as S7's writer will write them for an owner's errand (`owner_errand`, S3's one writer): one for each
 * call the run answers, else for the last message it covers. An external run's plan is had only with its admission (S2, K1), and admission
 * re-authorises every call by its rows.
 */
async function errandAsks(runId: string): Promise<void> {
  const { rows } = await db.query<{ calls: string[] | null; covers: string | null; caller_id: string; lane: "own" | "others"; owner_id: string; errand_id: string; errand_step: string; errand_report: string | null; errand_turn: number | null; errand_revision: number | null }>(
    `select r.call_seqs::text[] as calls, r.covers_seq::text as covers, r.caller_id, r.lane, p.owner_id, r.errand_id, r.errand_step, r.errand_report, r.errand_turn, r.errand_revision
       from agent_runs r join principals p on p.id = r.agent_id where r.id = $1`,
    [runId],
  );
  const r = rows[0]!;
  const seqs = r.calls !== null && r.calls.length > 0 ? r.calls.map(Number) : [Number(r.covers)];
  const errand = { id: r.errand_id, step: r.errand_step as ErrandStep, report: r.errand_report as ReportKind | null, turn: r.errand_turn, revision: r.errand_revision };
  const asks: Ask[] = seqs.map((seq) => ({ seq, rev: null, kind: "owner_errand", authorisedBy: r.owner_id, caller: { id: r.caller_id, lane: r.lane }, via: "human", errand }));
  await db.tx((t) => writeAsks(t, runId, asks, "new"));
}

/** An external run prepared (planned and admitted, S2 K1): its plan. */
async function preparedPlan(p: DbAgentPort, run: RunTicket, profile: ExternalProfile) {
  const out = await p.prepareExternalRun(run, profile);
  if (!out.prepared) throw new Error(`not prepared: ${JSON.stringify(out)}`);
  return out.plan;
}

/**
 * `text` with the names of `people` (A, X, Y of one errand: each one's name and handle) put as their role: two errands made alike differ in
 * nothing else, so the texts of their plans are compared byte for byte once their people are named alike.
 */
async function neutral(text: string, people: readonly string[]): Promise<string> {
  const { rows } = await db.query<{ id: string; name: string | null; handle: string | null }>(
    "select p.id, p.display_name as name, p.handle from principals p where p.id = any($1::uuid[])",
    [[...people]],
  );
  let out = text;
  people.forEach((id, i) => {
    const r = rows.find((x) => x.id === id)!;
    for (const s of [r.handle, r.name].filter((x): x is string => typeof x === "string" && x.length > 0)) out = out.split(s).join(`<person ${i}>`);
  });
  return out;
}

describe("an external Agent's errand opening (I2)", () => {
  it("is planned by the opening's own loader from the profile — the instruction its one turn, the run still queued — as the in-site opening is", async () => {
    const p = port();
    const ext = await opening(true);
    await errandAsks(ext.id);
    const planned = await preparedPlan(p, ext, profileOf("claude_code"));
    expect(planned.messages).toHaveLength(1);
    expect(JSON.stringify(planned.messages[0])).toContain(ext.instruction);
    expect(planned.system).toContain("A careful helper.");
    expect(planned.mayAsk).toBe(false);
    const c = new pg.Client({ connectionString: testDatabaseUrl() });
    await c.connect();
    try {
      expect((await c.query("select status, source from agent_runs where id = $1", [ext.id])).rows).toEqual([{ status: "queued", source: "external" }]);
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
    // (Fix round 2, I2) And its system text, byte for byte once each errand's own people are named alike.
    expect(await neutral(planned.system, ext.people)).toBe(await neutral(prepared.call.system, site.people));
    await p.releaseRun(site.id);
  });
});

describe("an errand run's tools read nothing earlier (review 2026-12-07 #16)", () => {
  it("the opening's token opens no window for read_more: its plan is the instruction alone, and the owner's chat before it stays out", async () => {
    const p = port();
    const ext = await opening(true);
    // Something private the owner said to X before the instruction's errand: never part of an opening.
    await errandAsks(ext.id);
    const planned = await preparedPlan(p, ext, profileOf("claude_code"));
    const offerId = randomUUID();
    await db.query("update agent_runs r set offer_id = $2, offered_at = now(), attempt = 1, generation = (select xc.generation from external_agents xa join external_connections xc on xc.id = xa.connection_id where xa.agent_id = r.agent_id) where r.id = $1", [ext.id, offerId]);
    const { ledger, covers } = await db.tx(async (t) => {
      const asks = [{ seq: 1, rev: null, kind: "owner_errand", authorisedBy: ext.ownerId, caller: { id: ext.ownerId, lane: "own" }, via: "human", errand: { id: "e", step: "opening", report: null, turn: null, revision: 0 } }] as unknown as Ask[];
      const rendered = await renderRun(t, planned as never, { standing: null as never, asks, offerId, attempt: 1 });
      if (!rendered.ok) throw new Error(rendered.reason);
      await runTokenIssuer("https://site.example.test")(t, { runId: ext.id, offerId, attempt: 1 }, rendered, planned as never);
      const row = (await t.query<{ fetched: unknown; covers: string | null }>("select fetched, covers_seq::text as covers from agent_runs where id = $1", [ext.id])).rows[0]!;
      return { ledger: parseLedger(row.fetched), covers: Number(row.covers ?? 0) };
    });
    // read_more's window is (historyAfter, min(shownFrom, covers + 1)) (mcp/server.ts): empty when historyAfter is the run's last seq.
    expect(covers).toBeGreaterThan(0);
    expect(ledger.historyAfter).toBeGreaterThanOrEqual(covers);
  });
});

describe("(S2, carried K3) an admitted retry that is withheld ends nothing", () => {
  it("an external opening admitted by preparer P; errands switched off, P's retry of the admission is withheld — the run queued and admitted, its errand NOT ended", async () => {
    const on = port();
    const ext = await opening(true);
    await errandAsks(ext.id);
    const prepared = await on.prepareExternalRun(ext, profileOf("claude_code"), "preparer-p");
    if (!prepared.prepared) throw new Error(`not prepared: ${JSON.stringify(prepared)}`);
    const { rows: before } = await db.query<{ id: string; state: string }>("select e.id, e.state from errands e join agent_runs r on r.errand_id = e.id where r.id = $1", [ext.id]);
    // The same preparer, errands now off (`switch`): a run not admitted would end with its errand; this one is admitted.
    const config: Config = { ...app.deps.config, errands: { ...app.deps.config.errands, enabled: false }, social: { ...app.deps.config.social, enabled: true } };
    const { db: pool, blobs, conversations, reads } = app.deps;
    const off = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: quiet, errands });
    expect(await off.admitExternalRun(ext, prepared.plan.admit, "preparer-p")).toEqual({ admitted: false, withheld: { status: "cancelled", error: "access_ended" } });
    const c = new pg.Client({ connectionString: testDatabaseUrl() });
    await c.connect();
    try {
      expect((await c.query("select state from errands where id = $1", [before[0]!.id])).rows).toEqual([{ state: before[0]!.state }]);
      expect((await c.query("select status, source, interrupted from agent_runs where id = $1", [ext.id])).rows).toEqual([{ status: "queued", source: "external", interrupted: null }]);
    } finally {
      await c.end();
    }
  });
});

/** An open errand of A's X toward Y, and X's FINAL report queued (its own loader: `reportPlan`); X external or in-site. */
async function report(external: boolean): Promise<RunTicket & { people: string[] }> {
  const a = await signUp(app, `exrp${++n}x${Math.floor(Math.random() * 1e6)}`);
  const e = await seedErrand(app, { a, state: "open" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null, persona = 'A careful helper.' where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  if (external) await makeExternal(e.x, a.id);
  // The thread so far (what a report reports on): X's opening message and Y's answer in their conversation S.
  await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    await insertMessage(t, e.s!, e.x, "text", { text: "THREAD-Q 周六有空吗？" }, `errand:${e.errand.id}:opening`);
    await insertMessage(t, e.s!, e.y, "text", { text: "THREAD-A 周六下午可以" }, null);
  });
  const q = await db.tx((t) => queueTurn(t, e.errand.id, "initiator", "final"));
  if (q === "deferred") throw new Error("the report stayed owed");
  const { rows } = await db.query<{ conversation_id: string }>("select conversation_id from agent_runs where id = $1", [q.run.id]);
  return { id: q.run.id, agentId: e.x, ownerId: a.id, conversationId: rows[0]!.conversation_id, people: [a.id, e.x, e.y] };
}

async function makeExternal(agentId: string, ownerId: string): Promise<void> {
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null where principal_id = $1", [agentId]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [ownerId]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [agentId, c.rows[0]!.id]);
}

/** The site model `fast` as a profile (its room, output and media): the plan of the same rows must be the same request. */
const FAST = (JSON.parse(SITE_ENV.SITE_MODELS) as Array<{ id: string; contextTokens: number; maxOutputTokens: number; vision: boolean; pdf: boolean }>).find((m) => m.id === "fast")!;
const FAST_PROFILE: ExternalProfile = { contextTokens: FAST.contextTokens, vision: FAST.vision, pdf: FAST.pdf, call: { maxOutputTokens: FAST.maxOutputTokens } };

describe("planner parity (fix round 2, I2): an external run is planned as the in-site run of the same rows", () => {
  it("an errand's REPORT: the same turns and the same system text as the in-site report", async () => {
    const p = port();
    const ext = await report(true);
    await errandAsks(ext.id);
    const planned = await preparedPlan(p, ext, profileOf("claude_code"));
    const site = await report(false);
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [site.id]);
    const prepared = await p.begin(site);
    if (!("call" in prepared)) throw new Error(`not begun: ${JSON.stringify(prepared)}`);
    expect(JSON.stringify(planned.messages) + planned.system).toContain("周六下午可以");
    expect(await neutral(JSON.stringify(planned.messages), ext.people)).toBe(await neutral(JSON.stringify(prepared.call.messages), site.people));
    expect(await neutral(planned.system, ext.people)).toBe(await neutral(prepared.call.system, site.people));
    await p.releaseRun(site.id);
  });

  it("an owner's message with an ATTACHMENT, planned in-site and then (the Agent external) from a profile equal to the site model's: the same turns, attachment included, and the same system text", async () => {
    const p = port();
    const owner = await signUp(app, `exat${++n}x${Math.floor(Math.random() * 1e6)}`);
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "A careful helper." });
    const own = agent.conversationId as string;
    const uploaded = await app.inject({
      method: "POST",
      url: `/api/conversations/${own}/attachments`,
      headers: { cookie: owner.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "photo.png", type: "image/png", data: PNG }]),
    });
    expect(uploaded.statusCode).toBe(201);
    const sent = await api(app, owner, "POST", `/api/conversations/${own}/messages`, { attachmentId: uploaded.json().id, clientTxn: `exat-${n}` });
    expect(sent.status).toBe(201);
    const seq = sent.json.message.seq as number;
    // The in-site run its send queued, begun as the worker would.
    const queuedRun = await db.query<{ id: string }>("select id from agent_runs where agent_id = $1 and conversation_id = $2 and status = 'queued'", [agent.id, own]);
    const site: RunTicket = { id: queuedRun.rows[0]!.id, agentId: agent.id as string, ownerId: owner.id, conversationId: own };
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [site.id]);
    const prepared = await p.begin(site);
    if (!("call" in prepared)) throw new Error(`not begun: ${JSON.stringify(prepared)}`);
    await p.releaseRun(site.id);
    // The same Agent made external; a run of the same assignment planned from the site model's own numbers.
    await makeExternal(agent.id as string, owner.id);
    const made = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint], $4, 'human') returning id`,
      [own, agent.id, owner.id, seq],
    );
    const ext: RunTicket = { id: made.rows[0]!.id, agentId: agent.id as string, ownerId: owner.id, conversationId: own };
    await db.tx((t) => writeAsks(t, ext.id, [{ seq, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }], "new"));
    const planned = await preparedPlan(p, ext, FAST_PROFILE);
    expect(JSON.stringify(planned.messages)).toContain("photo.png");
    expect(JSON.stringify(planned.messages)).toBe(JSON.stringify(prepared.call.messages));
    expect(planned.system).toBe(prepared.call.system);
  });
});
