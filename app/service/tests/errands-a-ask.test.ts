import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { askAgent, type AskDeps } from "../src/errands/ask.ts";
import { readErrand } from "../src/errands/store.ts";
import { lockPairs } from "../src/social/pair.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { pinMilestone1 } from "./helpers/errands.ts";

// I3's flip: milestone 1's suite, written against the constants as shipped then — pinned to the clamp for this file (helpers/errands.ts).
pinMilestone1();

/**
 * Errands, lane A, A3 (docs/design/2026-11-28-errands-plan.md; "The opening run in A's own conversation", 1): `askAgent`, the one
 * transaction an ask writes in. It writes the errand `drafting` with the opening owed and nothing else anywhere: no conversation, no
 * membership, no row for X on Y, no run — B's every response is as it was.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;

const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, ...errands },
});
const deps = (c: Config = config()): AskDeps => ({ db, config: c, log });

let a: Actor;
let b: Actor;

interface AgentOf {
  id: string;
  own: string;
}
async function agentOf(owner: Actor, part: string): Promise<AgentOf> {
  const created = await mustCreateAgent(app, owner, { handle: part, name: part, model: { source: "site", id: "fast" } });
  return { id: created.id as string, own: created.conversationId as string };
}

/** A's message in X's own conversation and the run answering it (lane own, called by A, still running): the asking reply. */
async function askingRun(owner: Actor, x: AgentOf, text = "让对方帮忙看看"): Promise<{ runId: string; seq: number }> {
  // The reply before it has ended (one active run per Agent per conversation).
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x.id]);
  const seq = Number(
    (await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [x.own])).rows[0]!.seq,
  );
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', jsonb_build_object('text', $4::text))", [
    x.own,
    seq,
    owner.id,
    text,
  ]);
  const run = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [x.own, x.id, owner.id, seq],
  );
  return { runId: run.rows[0]!.id, seq };
}

async function ask(owner: Actor, x: AgentOf, y: AgentOf, o: { deps?: AskDeps; strong?: boolean } = {}) {
  const r = await askingRun(owner, x);
  return askAgent(o.deps ?? deps(), {
    ownerId: owner.id,
    agentId: x.id,
    targetId: y.id,
    ownConversationId: x.own,
    runId: r.runId,
    maxSeq: r.seq,
    callSeqs: [r.seq],
    strong: o.strong ?? true,
  });
}

/** The row for `subject` on Agent `agent`, live: what lets X reach Y today (A5 builds the other arms). */
const liveRow = (agent: string, subject: string, person: string) =>
  db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [agent, subject, person]);

const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;

beforeEach(async () => {
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});

describe("askAgent", () => {
  test("started: the errand drafting, the opening owed, the instruction and A's card; no S, no pair, no membership, no row, no run — B's responses unchanged", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    await liveRow(y.id, x.id, a.id);
    const before = {
      contacts: await api(app, b, "GET", `/api/agents/${y.id}/contacts`),
      lists: await api(app, b, "GET", "/api/agent-contacts"),
      sync: await api(app, b, "GET", "/api/sync"),
      conversations: await count("conversations"),
      memberships: await count("memberships"),
      rows: await count("agent_contacts"),
      pairs: await count("social_pairs"),
    };
    const got = await ask(a, x, y);
    expect(got.state).toBe("started");
    const e = (await readErrand(db, got.errandId!))!;
    expect(e).toMatchObject({
      ownerId: a.id,
      initiatorId: x.id,
      targetId: y.id,
      targetOwnerId: b.id,
      ownConversationId: x.own,
      conversationId: null,
      strong: true,
      state: "drafting",
      initiatorOwed: "opening",
      targetOwed: null,
      notesRevision: -1,
      revision: 0,
    });
    expect(await count("agent_runs where errand_id = $1", [e.id])).toBe(0);
    expect((await db.query("select outcome, revision, errand_id, matched_id, max_seq::int as max_seq from errand_instructions")).rows).toEqual([
      { outcome: "started", revision: 0, errand_id: e.id, matched_id: y.id, max_seq: expect.any(Number) },
    ]);
    expect((await db.query("select owner_id, agent_id, kind, code, n::int as n from errand_deliveries")).rows).toEqual([
      { owner_id: a.id, agent_id: x.id, kind: "card", code: "", n: 0 },
    ]);
    expect({
      contacts: await api(app, b, "GET", `/api/agents/${y.id}/contacts`),
      lists: await api(app, b, "GET", "/api/agent-contacts"),
      sync: await api(app, b, "GET", "/api/sync"),
      conversations: await count("conversations"),
      memberships: await count("memberships"),
      rows: await count("agent_contacts"),
      pairs: await count("social_pairs"),
    }).toEqual(before);
  });

  test("the same owner: no cross-owner step (crossOwner off asks nothing of it), and nothing written but the errand", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(a, "ya");
    const got = await ask(a, x, y, { deps: deps(config({ crossOwner: false })) });
    expect(got.state).toBe("started");
    expect((await readErrand(db, got.errandId!))!.targetOwnerId).toBe(a.id);
    expect(await count("agent_contacts")).toBe(0);
    expect(await count("social_pairs")).toBe(0);
  });

  test("another owner's Agent with crossOwner off: not_named, nothing written", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    await liveRow(y.id, x.id, a.id);
    expect((await ask(a, x, y, { deps: deps(config({ crossOwner: false })) })).state).toBe("not_named");
    expect(await count("errands")).toBe(0);
    expect(await count("errand_instructions")).toBe(0);
  });

  test("Y paused, with no model, or deleted; another owner's Y hidden from A and X; X paused", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(a, "ya");
    await db.query("update agents set paused = true where principal_id = $1", [y.id]);
    expect((await ask(a, x, y)).state).toBe("unavailable");
    await db.query("update agents set paused = false, model_source = null, site_model_id = null where principal_id = $1", [y.id]);
    expect((await ask(a, x, y)).state).toBe("unavailable");
    await db.query("update agents set deleted_at = now() where principal_id = $1", [y.id]);
    expect((await ask(a, x, y)).state).toBe("not_named");

    const z = await agentOf(b, "zb");
    await liveRow(z.id, x.id, a.id);
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [z.id]);
    expect((await ask(a, x, z)).state).toBe("not_named");
    expect(await count("errands")).toBe(0);
    expect(await count("errand_instructions")).toBe(0);

    const w = await agentOf(a, "wa");
    await db.query("update agents set paused = true where principal_id = $1", [x.id]);
    await expect(ask(a, x, w)).rejects.toThrow();
    expect(await count("errands")).toBe(0);
  });

  test("a target hidden from A (or hidden since it was resolved) and an unknown id (fix round 1, I-5): the same state, the same statements, no lock waited for", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    await liveRow(y.id, x.id, a.id);
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [y.id]);
    // Everything the hidden target's ask would lock, held by another transaction.
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    let locked!: () => void;
    const holding = new Promise<void>((done) => (locked = done));
    const blocker = db.tx(async (t) => {
      await lockPairs(t, [
        [a.id, b.id],
        [x.id, y.id],
      ]);
      await t.query("select 1 from agents where principal_id = any($1::uuid[]) for update", [[x.id, y.id]]);
      locked();
      await held;
    });
    await holding;
    const counting = (): { d: AskDeps; n: () => number } => {
      let n = 0;
      const counted = <Q extends object>(q: Q): Q =>
        new Proxy(q, {
          get: (o, k) => {
            const v = (o as Record<string | symbol, unknown>)[k];
            if (k === "query") return (...args: unknown[]) => (n++, (v as (...a: unknown[]) => unknown).apply(o, args));
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(o) : v;
          },
        });
      const d: AskDeps = { ...deps(), db: { ...db, query: counted(db).query, tx: (fn) => db.tx((t) => fn(counted(t))) } };
      return { d, n: () => n };
    };
    const within = <T>(p: Promise<T>): Promise<T | "waited"> => Promise.race([p, new Promise<"waited">((done) => setTimeout(() => done("waited"), 1500))]);
    const run = await askingRun(a, x);
    const asking = (targetId: string) => ({ ownerId: a.id, agentId: x.id, targetId, ownConversationId: x.own, runId: run.runId, maxSeq: run.seq, callSeqs: [run.seq], strong: true });
    const hidden = counting();
    const unknown = counting();
    const got = [await within(askAgent(hidden.d, asking(y.id))), await within(askAgent(unknown.d, asking("00000000-0000-4000-8000-000000000000")))];
    release();
    await blocker;
    expect(got).toEqual([{ state: "not_named" }, { state: "not_named" }]);
    expect(hidden.n()).toBe(unknown.n());
    expect(await count("errand_instructions")).toBe(0);
  });

  test("blocked either way: declined; a live thread on the pair: busy to its owner, and to the other owner unavailable until it is posted (fix round 4, A7)", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    await liveRow(y.id, x.id, a.id);
    await liveRow(x.id, y.id, b.id);
    expect((await ask(a, x, y)).state).toBe("started");
    expect((await ask(a, x, y)).state).toBe("busy");
    const yx = await ask(b, y, x);
    expect(yx.state).toBe("unavailable");
    expect(await count("errands")).toBe(1);

    const z = await agentOf(b, "zb");
    await liveRow(z.id, x.id, a.id);
    // B's stop: the other side's (unavailable, integration part 4, item 2); A's own: declined.
    await db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [b.id, a.id]);
    expect((await ask(a, x, z)).state).toBe("unavailable");
    await db.query("update access_bars set setter_id = $1, other_id = $2", [a.id, b.id]);
    expect((await ask(a, x, z)).state).toBe("declined");
  });

  test("two asks for (X, Y) and (Y, X) on two connections: they wait for each other, one is started, the other unavailable, no deadlock", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    await liveRow(y.id, x.id, a.id);
    await liveRow(x.id, y.id, b.id);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const blocker = db.tx(async (t) => {
      await lockPairs(t, [
        [a.id, b.id],
        [x.id, y.id],
      ]);
      locked();
      await held;
    });
    await holding;
    const both = Promise.all([ask(a, x, y), ask(b, y, x)]);
    // Both wait on the pair's lock (a real wait), then go one after the other.
    for (let i = 0; i < 200; i++) {
      const waiting = await count("pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'");
      if (waiting >= 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(await count("pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'")).toBe(2);
    release();
    await blocker;
    const states = (await both).map((r) => r.state).sort();
    // The second learns nothing of the first's errand before its post (fix round 4, A7): unavailable.
    expect(states).toEqual(["started", "unavailable"]);
    expect(await count("errands")).toBe(1);
  });

  test("an ask and a pause of the asking Agent on two connections (fix round 1, I-1): the lock order holds — no deadlock, the ask sees X paused", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(a, "ya");
    const r = await askingRun(a, x);
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    let locked!: () => void;
    const holding = new Promise<void>((done) => (locked = done));
    // The pause, as `lockAgent` takes its locks: X's own conversation for update, then X's row.
    const pause = db.tx(async (t) => {
      await lockConversation(t, x.own);
      locked();
      await held;
      await t.query("select 1 from agents where principal_id = $1 for update", [x.id]);
      await t.query("update agents set paused = true where principal_id = $1", [x.id]);
    });
    await holding;
    const asked = askAgent(deps(), { ownerId: a.id, agentId: x.id, targetId: y.id, ownConversationId: x.own, runId: r.runId, maxSeq: r.seq, callSeqs: [r.seq], strong: true }).then(
      (out) => ({ out, err: null as Error | null }),
      (err: Error) => ({ out: null, err }),
    );
    // The ask waits on the pause (a real wait) before the pause asks for X's row.
    const waiting = () => count("pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
    for (let i = 0; i < 200 && (await waiting()) < 1; i++) await new Promise((done) => setTimeout(done, 25));
    expect(await waiting()).toBe(1);
    release();
    await expect(pause).resolves.toBeUndefined();
    const got = await asked;
    expect(got.err?.message).toMatch(/cannot ask now/);
    expect(await count("errands")).toBe(0);
  });

  test("a done thread of the pair that listens keeps listening after the ask", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(a, "ya");
    const s = await db.query<{ id: string }>("insert into conversations (type, creator_id) values ('agent_social', $1) returning id", [x.id]);
    const old = await db.query<{ id: string }>(
      `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at, listening_until)
       values ($1, $2, $3, $1, $4, $5, true, 'done', now() - interval '1 hour', now() + interval '71 hours') returning id`,
      [a.id, x.id, y.id, x.own, s.rows[0]!.id],
    );
    const before = (await readErrand(db, old.rows[0]!.id))!.listeningUntil;
    expect((await ask(a, x, y)).state).toBe("started");
    expect((await readErrand(db, old.rows[0]!.id))!.listeningUntil).toEqual(before);
  });

  test("too often: the owner's own minute (same owner), the caller's minute on others' Agents (another owner)", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(a, "ya");
    const own = { ...config(), agentRunsPerMinute: 1 };
    expect((await ask(a, x, y, { deps: deps(own) })).state).toBe("too_often");

    const z = await agentOf(b, "zb");
    await liveRow(z.id, x.id, a.id);
    await db.query(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, finished_at)
       values ('reply', 'done', $1, $2, $3, $4, 'others', now())`,
      [z.own, z.id, b.id, a.id],
    );
    expect((await ask(a, x, z, { deps: deps({ ...config(), agentCallerRunsPerMinute: 1 }) })).state).toBe("too_often");
    expect(await count("errands")).toBe(0);
  });

  test("two copies of one instruction at once (fix round 1, I-3): one errand, and the notes pass is started by the copy that made it only", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(a, "ya");
    const r = await askingRun(a, x);
    let starts = 0;
    const counting: AskDeps = { ...deps(), started: () => void starts++ };
    const one = { ownerId: a.id, agentId: x.id, targetId: y.id, ownConversationId: x.own, runId: r.runId, maxSeq: r.seq, callSeqs: [r.seq], strong: true };
    const both = await Promise.all([askAgent(counting, one), askAgent(counting, one)]);
    expect(both.map((o) => o.state)).toEqual(["started", "started"]);
    expect(await count("errands")).toBe(1);
    expect(starts).toBe(1);
  });

  test("the same instruction asked again: its stored outcome, nothing new", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(a, "ya");
    const r = await askingRun(a, x);
    const one = { ownerId: a.id, agentId: x.id, targetId: y.id, ownConversationId: x.own, runId: r.runId, maxSeq: r.seq, callSeqs: [r.seq], strong: true };
    const first = await askAgent(deps(), one);
    expect(await askAgent(deps(), one)).toEqual(first);
    expect(await count("errands")).toBe(1);
    expect(await count("errand_instructions")).toBe(1);
  });
});
