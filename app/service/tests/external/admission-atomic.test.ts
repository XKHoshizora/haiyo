import pg from "pg";
import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { profileOf, type ExternalProfile } from "../../src/agents/external/profile.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import type { BlobStore } from "../../src/attachments/blob.ts";
import type { Config } from "../../src/config.ts";
import type { Db } from "../../src/db.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { MULTIPART, multipart } from "../helpers/multipart.ts";
import { setOwnerLimit } from "../helpers/others.ts";
import { seedSocial, SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S1, fix round 2 (re-review `extagents-S1-rereview-codex.md`: C2, C3, I3, I5). THE ADMISSION STEP of an external
 * run is ONE atomic step, run again in full on every attempt (agents/port-impl.ts `admitExternalRun`): the row this preparer's and not
 * offered; the connection read under lock; every call of the plan re-authorised by S3's evaluator and the plan's basis revalidated — on a
 * retry too, before any stored billing is returned; only then points counted, once a run; a refusal ends only an unadmitted row of this
 * preparer's; the owner's notice of a refusal recorded in that same transaction. Each sequence is the reviewer's, on real rows, read back on
 * a connection of its own; where a race is claimed, the other side is a second connection.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const POINT = 1_000_000n;

/** A port of its own (a preparer: its own identity), with the external seam wired as it is once external Agents are switched on. */
function port(o: { db?: Db; blobs?: BlobStore; timeoutMs?: number } = {}): DbAgentPort {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db: app.deps.db });
  const config: Config = { ...app.deps.config, ...(o.timeoutMs !== undefined ? { agentRunTimeoutMs: o.timeoutMs } : {}), external: seam } as Config;
  const { conversations, reads } = app.deps;
  return createAgentPort({ db: o.db ?? app.deps.db, config, blobs: o.blobs ?? app.deps.blobs, realtime: app.realtime, conversations, reads, log: quiet });
}
/** A profile shown images: its plan READS an image's bytes (`buildContext`). */
const SEEING: ExternalProfile = { contextTokens: 64_000, vision: true, pdf: true, call: { maxOutputTokens: 4_000 } };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==", "base64");

let n = 0;
const person = (): Promise<Actor> => signUp(app, `exat${++n}x${Math.floor(Math.random() * 1e6)}`);

async function makeExternal(id: string, owner: Actor): Promise<string> {
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
    id,
    c.rows[0]!.id,
  ]);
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

/** A queued reply run answering `seqs` for `caller` in `lane`, with its asks as S3's writer writes them (a key standing's rows for others). */
async function queued(agentId: string, owner: Actor, c: string, caller: string, seqs: number[], lane: "own" | "others"): Promise<RunTicket> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
     values ('reply', $1, $2, $3, 'queued', $4, $5, $6::bigint[], $7, 'human') returning id`,
    [c, agentId, owner.id, lane, caller, seqs, Math.max(...seqs)],
  );
  const id = rows[0]!.id;
  const asks: Ask[] = seqs.map((seq) =>
    lane === "own"
      ? { seq, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: caller, lane }, via: "human", errand: null }
      : { seq, rev: null, kind: "key", authorisedBy: null, caller: { id: caller, lane }, via: "human", errand: null },
  );
  await db.tx((t) => writeAsks(t, id, asks, "new"));
  return { id, agentId, ownerId: owner.id, conversationId: c };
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
const runRow = async (id: string) =>
  (
    await fresh<{ status: string; error: string | null; source: string | null; admitted_at: string | null }>(
      "select status, error, source, admitted_at::text as admitted_at from agent_runs where id = $1",
      [id],
    )
  )[0]!;

/** A group of `owner`'s with mia and ned, `owner`'s external Agent in it, and a run answering mia's and ned's words for mia. */
async function groupRun(o: { photo?: boolean } = {}): Promise<{ owner: Actor; mia: Actor; run: RunTicket; ned: number }> {
  const owner = await person();
  const mia = await person();
  const ned = await person();
  const g = await group(app, owner, "楼里的群", [mia, ned]);
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
  await makeExternal(made.id, owner);
  let m: number;
  if (o.photo) {
    // Mia's words with a photo (sent as she would; the Agent, external now, is called by nothing in-site).
    const uploaded = await app.inject({
      method: "POST",
      url: `/api/conversations/${g}/attachments`,
      headers: { cookie: mia.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "mia-photo.png", type: "image/png", data: PNG }]),
    });
    expect(uploaded.statusCode).toBe(201);
    const sent = await api(app, mia, "POST", `/api/conversations/${g}/messages`, { attachmentId: uploaded.json().id, clientTxn: `exat-p-${n}` });
    expect(sent.status).toBe(201);
    m = sent.json.message.seq as number;
  } else m = await said(g, mia.id, "MIA-WORDS 账对了吗？");
  const nd = await said(g, ned.id, "NED-WORDS 我也问");
  return { owner, mia, run: await queued(made.id, owner, g, mia.id, [m, nd], "others"), ned: nd };
}

describe("C2: a RETRY of an admitted run is admission again, in full, before its billing is returned", () => {
  it("admitted, then one caller blocked: the retry finds the plan stale (never the stored billing); prepared again, the blocked caller's words are in nothing served, and nothing is counted again", async () => {
    const p = port();
    const { owner, mia, run, ned } = await groupRun();
    const prepared = await p.prepareExternalRun(run, profileOf("claude_code"));
    if (!prepared.prepared) throw new Error(`not prepared: ${JSON.stringify(prepared)}`);
    const first = prepared.plan;
    expect(JSON.stringify(first.messages)).toContain("MIA-WORDS");
    expect(prepared.billing).toBe("key");
    const at = (await runRow(run.id)).admitted_at;
    expect((await api(app, owner, "PUT", `/api/blocks/${mia.id}`)).status).toBe(200);
    // The retry (a restart before the offer): the call taken out, so the plan is stale — not the stored `key`.
    expect(await p.admitExternalRun(run, first.admit)).toEqual({ admitted: false, stale: true });
    const again = await p.prepareExternalRun(run, profileOf("claude_code"));
    if (!again.prepared) throw new Error(`not prepared: ${JSON.stringify(again)}`);
    // The plan served is the one made for the calls left (ned's alone), never the one made for mia's call; what of the group's history
    // it shows is `loadContext`'s, as in-site (plan-admit-guards C2).
    expect(again.plan.admit.basis.calls).toBe(String(ned));
    expect((await fresh<{ calls: string[] }>("select call_seqs::text[] as calls from agent_runs where id = $1", [run.id]))[0]!.calls).toEqual([String(ned)]);
    expect(again.billing).toBe("key");
    expect(await runRow(run.id)).toEqual({ status: "queued", error: null, source: "external", admitted_at: at });
  });
});

describe("C3: the connection is read under lock, and every call is authorised before anything is counted", () => {
  it("a 断开 in flight on another connection: admission waits for it and admits nothing (model_gone), no key chain counted", async () => {
    const p = port();
    const owner = await person();
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const connection = await makeExternal(made.id, owner);
    const seq = await said(made.conversationId, owner.id, "在吗");
    const run = await queued(made.id, owner, made.conversationId, owner.id, [seq], "own");
    const other = new pg.Client({ connectionString: testDatabaseUrl() });
    await other.connect();
    try {
      await other.query("begin");
      await other.query("update external_connections set revoked_at = now() where id = $1", [connection]);
      let done = false;
      // (S2, K1: planned and admitted only together.) The plan reads the committed standing (bound); its admission waits for the 断开.
      const admitting = p.prepareExternalRun(run, profileOf("claude_code")).finally(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(done).toBe(false);
      await other.query("commit");
      expect(await admitting).toEqual({ prepared: false, end: { status: "failed", error: "model_gone" } });
    } finally {
      await other.end();
    }
    expect(await runRow(run.id)).toMatchObject({ status: "failed", error: "model_gone", source: null, admitted_at: null });
  });

  it("the standing changed after the plan (the self-check no longer sees a key): the visitor's call is not authorised — never counted, it becomes a 留言 and the run ends unadmitted", async () => {
    const p = port();
    const owner = await person();
    const visitor = await person();
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    await makeExternal(made.id, owner);
    const { conversationId: s } = await seedSocial(app, { owner, agentId: made.id, visitor });
    const seq = await said(s, visitor.id, "VISITOR-WORDS 在吗？");
    const run = await queued(made.id, owner, s, visitor.id, [seq], "others");
    // The self-check reads otherwise before the admission (S2, K1: a plan is never had without its admission; the plan reads no ask).
    await db.query("update external_agents set billing_seen = 'unknown' where agent_id = $1", [made.id]);
    const out = await p.prepareExternalRun(run, profileOf("claude_code"));
    expect(out).toMatchObject({ prepared: false, end: { status: "cancelled" } });
    expect(await runRow(run.id)).toMatchObject({ status: "cancelled", source: null, admitted_at: null });
    expect(await fresh<{ state: string }>("select state from external_waiting where agent_id = $1 and seq = $2", [made.id, seq])).toEqual([{ state: "waiting" }]);
  });
});

describe("I3: a refusal ends only an unadmitted row of this preparer's", () => {
  it("preparer B still reading the run's attachments (the run B's from its plan, S2 K3); preparer A meanwhile is taken: A ends nothing and serves nothing; B admits", async () => {
    const a = port();
    const { run } = await groupRun({ photo: true });
    // B's attachment read waits for A's whole attempt (S2, K1: no plan is had but through `prepareExternalRun`).
    const real = app.deps.blobs;
    let held = false;
    let byA: unknown = null;
    let meanwhile: unknown = null;
    const b = port({
      blobs: {
        ...real,
        get: async (key, range) => {
          if (!held) {
            held = true;
            byA = await a.prepareExternalRun(run, profileOf("claude_code"));
            meanwhile = await runRow(run.id);
          }
          return real.get(key, range);
        },
      },
    });
    const byB = await b.prepareExternalRun(run, SEEING);
    expect(held).toBe(true);
    expect(byA).toEqual({ prepared: false, taken: true });
    expect(meanwhile).toMatchObject({ status: "queued", error: null, source: null });
    expect(byB.prepared).toBe(true);
    expect(await runRow(run.id)).toMatchObject({ status: "queued", error: null, source: "external" });
    // Admitted by B: A, asked again, is told it is taken — it serves nothing and writes nothing.
    expect(await a.prepareExternalRun(run, profileOf("claude_code"))).toEqual({ prepared: false, taken: true });
    expect(await runRow(run.id)).toMatchObject({ status: "queued", error: null, source: "external" });
  });

  it("(S2, carried K3) a competing preparer's TIMEOUT cannot end a still-loading run: A reads the photo; B, whose own read fails, is taken at its plan and ends nothing; A admits", async () => {
    const real = app.deps.blobs;
    const { run } = await groupRun({ photo: true });
    // B's read never answers within B's time: were B to load, its timeout would give up and end the run `busy` (the I3 sequence).
    const b = port({
      timeoutMs: 100,
      blobs: {
        ...real,
        get: async (key, range) => {
          await new Promise((r) => setTimeout(r, 1_000));
          return real.get(key, range);
        },
      },
    });
    // (Read back outside the double: a failure inside a blob read is the read's.)
    let byB: unknown = null;
    let meanwhile: unknown = null;
    const a = port({
      blobs: {
        ...real,
        get: async (key, range) => {
          if (byB === null) {
            byB = await b.prepareExternalRun(run, SEEING);
            meanwhile = await runRow(run.id);
          }
          return real.get(key, range);
        },
      },
    });
    const byA = await a.prepareExternalRun(run, SEEING);
    expect(byB).toEqual({ prepared: false, taken: true });
    expect(meanwhile).toMatchObject({ status: "queued", error: null, source: null });
    expect(byA.prepared).toBe(true);
    expect(await runRow(run.id)).toMatchObject({ status: "queued", error: null, source: "external" });
  });
});

describe("I5: the owner's notice of a refusal is recorded with the refusal", () => {
  it("refused at the owner's number, the process dies before the notice is appended: a second connection reads it due; after the restart it is appended once", async () => {
    let armed = false;
    const real = app.deps.db;
    const crashing: Db = {
      pool: real.pool,
      query: real.query.bind(real) as Db["query"],
      close: () => real.close(),
      tx: (fn) => (armed ? Promise.reject(new Error("the process died")) : real.tx(fn).finally(() => void (armed = true))),
    };
    const owner = await person();
    const visitor = await person();
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    await makeExternal(made.id, owner);
    await setOwnerLimit(db, owner.id, 6n * POINT);
    await db.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, source, billing, admitted_at, started_at, finished_at)
       values ('reply', $1, $2, $3, 'done', 'others', $4, 'external', 'key', now(), now(), now())`,
      [made.conversationId, made.id, owner.id, visitor.id],
    );
    const { conversationId: s } = await seedSocial(app, { owner, agentId: made.id, visitor });
    const seq = await said(s, visitor.id, "在吗？");
    const run = await queued(made.id, owner, s, visitor.id, [seq], "others");
    // Armed once the plan's own transaction has committed: the admission's transaction commits; every one after it fails (the process is
    // gone). (S2, K1: a plan is had only with its admission, so the dying port plans too.)
    let txs = 0;
    const dying = port({
      db: { ...crashing, tx: (fn) => (++txs === 1 ? real.tx(fn) : crashing.tx(fn)) },
    });
    await dying.prepareExternalRun(run, profileOf("claude_code")).catch(() => null);
    expect(await runRow(run.id)).toMatchObject({ status: "cancelled", source: null });
    expect(await fresh<{ owner_id: string; agent_id: string }>("select owner_id, agent_id from external_notices_due where run_id = $1", [run.id])).toEqual([
      { owner_id: owner.id, agent_id: made.id },
    ]);
    const told = () => fresh<{ n: number }>("select count(*)::int as n from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'others_limit_reached'", [made.conversationId]);
    expect(await told()).toEqual([{ n: 0 }]);
    // The restart: what is due is appended, once.
    await port().deliverDueNotices();
    await port().deliverDueNotices();
    expect(await told()).toEqual([{ n: 1 }]);
    expect(await fresh("select 1 from external_notices_due where run_id = $1", [run.id])).toEqual([]);
  });
});
