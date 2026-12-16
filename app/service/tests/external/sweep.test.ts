import pg from "pg";
import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { stampDeadlines } from "../../src/agents/external/sweep.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort } from "../../src/agents/port-impl.ts";
import type { Config } from "../../src/config.ts";
import type { ReceiptTarget } from "../../src/messages/read.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { seedSocial, SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S2: DEADLINES AS STORED OUTCOMES (agents/external/sweep.ts, §2.4 ruling G). A queued external run's deadline is
 * stamped by its class, absolute from its queueing; the sweep — every 30 s and first at boot, before any offer — applies each overdue row's
 * stored outcome, so a restart changes none. On real rows, read back on a connection of its own.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

/** A hub as a process has it (a restart: a new one); `receipts`: where its seam's changed receipts are pushed (wiring EI-9). */
function hubOf(receipts: ReceiptTarget[] = []): ExternalHub {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {}, receipt: (r) => void receipts.push(r) }, log: quiet as never, db: app.deps.db });
  const config = { ...app.deps.config, external: seam } as Config & { external: typeof seam };
  const { conversations, reads } = app.deps;
  const port = createAgentPort({ db: app.deps.db, config, blobs: app.deps.blobs, realtime: app.realtime, conversations, reads, log: quiet });
  return new ExternalHub({ db: app.deps.db, config, port, log: quiet });
}

let n = 0;
const person = (): Promise<Actor> => signUp(app, `exsw${++n}x${Math.floor(Math.random() * 1e6)}`);

async function external(agentId: string, owner: Actor, family: "local" | "hosted" = "local"): Promise<string> {
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agentId]);
  const c =
    family === "local"
      ? await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id])
      : await db.query<{ id: string }>("insert into external_connections (owner_id, kind, oauth_client) values ($1, 'oauth', 'vendor-client') returning id", [owner.id]);
  await db.query(
    "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, $3, $4, $5, $6, 'key', 'full')",
    [agentId, c.rows[0]!.id, family === "local" ? "claude_code" : "muse", family, family === "local" ? "cli" : "mcp", family === "local" ? "key" : "vendor"],
  );
  return c.rows[0]!.id;
}

async function said(c: string, sender: string, text: string): Promise<number> {
  const { rows } = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', $3::jsonb from c returning seq::text as seq`,
    [c, sender, JSON.stringify({ text })],
  );
  return Number(rows[0]!.seq);
}

/** A queued run of `agentId` answering `seq` for `caller` in `lane`, queued `agoMinutes` ago, with its asks as S3's writer writes them. */
async function queued(agentId: string, owner: Actor, c: string, caller: string, seq: number, lane: "own" | "others", agoMinutes = 0): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by, created_at)
     values ('reply', $1, $2, $3, 'queued', $4, $5, array[$6::bigint], $6, 'human', now() - make_interval(mins => $7)) returning id`,
    [c, agentId, owner.id, lane, caller, seq, agoMinutes],
  );
  const id = rows[0]!.id;
  const ask: Ask =
    lane === "own"
      ? { seq, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: caller, lane }, via: "human", errand: null }
      : { seq, rev: null, kind: "key", authorisedBy: null, caller: { id: caller, lane }, via: "human", errand: null };
  await db.tx((t) => writeAsks(t, id, [ask], "new"));
  return id;
}

async function ownRun(agoMinutes = 0): Promise<{ id: string; owner: Actor; connection: string; agentId: string }> {
  const owner = await person();
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  const connection = await external(made.id, owner);
  const seq = await said(made.conversationId, owner.id, "在吗");
  return { id: await queued(made.id, owner, made.conversationId, owner.id, seq, "own", agoMinutes), owner, connection, agentId: made.id };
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
const rowOf = async (id: string) =>
  (
    await fresh<{ status: string; error: string | null; outcome: string | null; after_s: number | null }>(
      "select status, error, outcome_at_deadline as outcome, round(extract(epoch from deadline_at - created_at))::int as after_s from agent_runs where id = $1",
      [id],
    )
  )[0]!;

function fake(connectionId: string, ownerId: string, socketSeq: number): Session & { frames: Array<Record<string, any>> } {
  const s = { connectionId, ownerId, generation: 1, socketSeq, frames: [] as Array<Record<string, any>>, send: (f: Record<string, unknown>) => void s.frames.push(f), close: () => {} };
  return s;
}

describe("the deadline stamped by its class (§2.4), absolute from queueing", () => {
  it("the owner's own run: 12 h, agent_offline; others' run on the key alone: 10 min, a 留言; a hosted Agent's run: 30 min, agent_no_answer", async () => {
    const own = await ownRun(5);
    const owner = await person();
    const visitor = await person();
    const made = (await mustCreateAgent(app, owner)) as { id: string };
    await external(made.id, owner);
    const { conversationId: s } = await seedSocial(app, { owner, agentId: made.id, visitor });
    const key = await queued(made.id, owner, s, visitor.id, await said(s, visitor.id, "在吗？"), "others", 5);
    const hostedOwner = await person();
    const hosted = (await mustCreateAgent(app, hostedOwner)) as { id: string; conversationId: string };
    await external(hosted.id, hostedOwner, "hosted");
    const h = await queued(hosted.id, hostedOwner, hosted.conversationId, hostedOwner.id, await said(hosted.conversationId, hostedOwner.id, "在吗"), "own", 5);
    for (const id of [own.id, key, h]) await stampDeadlines(db, id);
    expect(await rowOf(own.id)).toMatchObject({ status: "queued", outcome: "agent_offline", after_s: 12 * 3600 });
    expect(await rowOf(key)).toMatchObject({ status: "queued", outcome: "waiting", after_s: 10 * 60 });
    expect(await rowOf(h)).toMatchObject({ status: "queued", outcome: "agent_no_answer", after_s: 30 * 60 });
    // Stamped once: a later stamp changes nothing.
    await db.query("update agent_runs set created_at = created_at - interval '1 hour' where id = $1", [own.id]);
    await stampDeadlines(db, own.id);
    expect((await rowOf(own.id)).after_s).toBe(12 * 3600 + 3600);
  });
});

describe("the sweep applies each stored outcome — and a restart changes none", () => {
  it("the owner's own run queued 13 h ago: failed agent_offline at the first sweep; a restarted hub's boot sweep leaves it so", async () => {
    const own = await ownRun(13 * 60);
    await hubOf().sweep();
    expect(await rowOf(own.id)).toMatchObject({ status: "failed", error: "agent_offline" });
    await hubOf().sweep();
    expect(await rowOf(own.id)).toMatchObject({ status: "failed", error: "agent_offline" });
  });

  it("a run whose deadline has not come is left queued (and an in-site run is never touched)", async () => {
    const own = await ownRun(11 * 60);
    await hubOf().sweep();
    expect(await rowOf(own.id)).toMatchObject({ status: "queued", outcome: "agent_offline" });
  });

  it("others' run on the key, not accepted in 10 min: cancelled, and its call is ONE 留言 of its sender", async () => {
    const owner = await person();
    const visitor = await person();
    const made = (await mustCreateAgent(app, owner)) as { id: string };
    await external(made.id, owner);
    const { conversationId: s } = await seedSocial(app, { owner, agentId: made.id, visitor });
    const seq = await said(s, visitor.id, "VISITOR 在吗？");
    const id = await queued(made.id, owner, s, visitor.id, seq, "others", 11);
    const receipts: ReceiptTarget[] = [];
    await hubOf(receipts).sweep();
    expect(await rowOf(id)).toMatchObject({ status: "cancelled", error: null });
    expect(await fresh("select state from external_waiting where agent_id = $1 and seq = $2", [made.id, seq])).toEqual([{ state: "waiting" }]);
    // (Review BLOCK 5) The sender is told at that moment, without a reload: their message, which now carries the 留言's receipt, pushed to
    // them once more — to them alone.
    for (let i = 0; i < 100 && receipts.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(receipts).toEqual([{ conversationId: s, readerId: visitor.id, seq }]);
  });

  it("accepted, its lease lost: failed agent_lost — never retried by itself — and the product, if here, told run.cancel {lost}", async () => {
    const own = await ownRun();
    await db.query(
      `update agent_runs set status = 'running', started_at = now(), accepted_at = now() - interval '2 minutes', offer_id = gen_random_uuid(), attempt = 1,
              lease_until = now() - interval '1 second', deadline_at = now() + interval '3 minutes', outcome_at_deadline = 'agent_no_answer' where id = $1`,
      [own.id],
    );
    const hub = hubOf();
    const s = fake(own.connection, own.owner.id, 0);
    hub.attach(s);
    await hub.sweep();
    expect(await rowOf(own.id)).toMatchObject({ status: "failed", error: "agent_lost" });
    expect((await fresh("select 1 from agent_runs where agent_id = $1 and status in ('queued', 'running')", [own.agentId])).length).toBe(0);
    await new Promise((r) => setTimeout(r, 200));
    expect(s.frames.some((f) => f.type === "run.cancel" && f.reason === "lost")).toBe(true);
  });

  it("accepted, its lease held, past its reply time (300 s): failed agent_no_answer, the product told run.cancel {timeout}", async () => {
    const own = await ownRun();
    await db.query(
      `update agent_runs set status = 'running', started_at = now(), accepted_at = now() - interval '6 minutes', offer_id = gen_random_uuid(), attempt = 1,
              lease_until = now() + interval '40 seconds', deadline_at = now() - interval '1 minute', outcome_at_deadline = 'agent_no_answer' where id = $1`,
      [own.id],
    );
    const hub = hubOf();
    const s = fake(own.connection, own.owner.id, 0);
    hub.attach(s);
    await hub.sweep();
    expect(await rowOf(own.id)).toMatchObject({ status: "failed", error: "agent_no_answer" });
    await new Promise((r) => setTimeout(r, 200));
    expect(s.frames.some((f) => f.type === "run.cancel" && f.reason === "timeout")).toBe(true);
  });

  it("boot: the sweep comes BEFORE any offer — an overdue run is ended, never offered to the socket that is already there", async () => {
    const own = await ownRun(13 * 60);
    const hub = hubOf();
    const { rows } = await db.query<{ seq: string }>("update external_connections set socket_seq = socket_seq + 1 where id = $1 returning socket_seq::text as seq", [own.connection]);
    const s = fake(own.connection, own.owner.id, Number(rows[0]!.seq));
    hub.attach(s);
    await hub.start();
    hub.stop();
    expect(await rowOf(own.id)).toMatchObject({ status: "failed", error: "agent_offline" });
    expect(s.frames.filter((f) => f.type === "run.offer")).toEqual([]);
  });
});
