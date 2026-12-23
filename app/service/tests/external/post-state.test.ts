import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { profileOf } from "../../src/agents/external/profile.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import { NOTHING, type RunTicket } from "../../src/agents/runtime/port.ts";
import type { Config } from "../../src/config.ts";
import type { Db } from "../../src/db.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../../src/errands/seams.ts";
import { hermetic } from "../errands-b-config.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { holding } from "../helpers/holding.ts";
import { seedSocial } from "../helpers/social.ts";

/**
 * External Agents, task S1, fix round 2, F2 (re-review I1), and S2's carried K4: what a run's post and finish go by when this process holds
 * no flags of it — an external run is posted by S2's hub (`postExternal`), possibly after a restart, never by the process that planned it —
 * and the cleanup of a ticket the plan refuses: no flags of another's are ever forgotten. An in-site post reads its flags alone (no
 * statement of its own); an external one reads what it is routed by — the group mark among it — from its row.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });
const errands: ErrandsDeps = { ...errandsNotBuilt, acceptOpening: async () => "held", afterCommit: () => {} };
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
let noted = 0;
function port(o: { db?: Db } = {}): DbAgentPort {
  const config: Config = { ...app.deps.config, errands: { ...app.deps.config.errands, enabled: true }, social: { ...app.deps.config.social, enabled: true } };
  const { db: pool, blobs, conversations, reads } = app.deps;
  const memory = { noted: () => void (noted += 1), summarise: () => {} };
  return createAgentPort({ db: o.db ?? pool, config, blobs, realtime: app.realtime, conversations, reads, log: quiet, errands, memory });
}
let n = 0;
const person = (): Promise<Actor> => signUp(app, `exps${++n}x${Math.floor(Math.random() * 1e6)}`);
const flagsOf = (p: DbAgentPort): Map<string, unknown> => (p as unknown as { flags: Map<string, unknown> }).flags;
const SAID = (text: string) => ({ text, reasoning: "", stopped: false, truncated: false });
/** The hub's fence, as it holds for a run it delivered: always (the hub's own fences are its tests'). */
const HOLDS = async () => true;

async function makeExternal(agentId: string, ownerId: string): Promise<void> {
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agentId]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [ownerId]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [agentId, c.rows[0]!.id]);
}

/** An open errand of A's X toward Y, and a RUNNING final report run of X in their social conversation; X external with `external`. */
async function reportRun(external = false): Promise<RunTicket & { errandId: string; s: string }> {
  const a = await person();
  const e = await seedErrand(app, { a, state: "open" });
  if (external) await makeExternal(e.x, a.id);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, errand_id, errand_step, errand_report, started_at${external ? ", producer, source, billing, admitted_at" : ""})
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, 'report', 'final', now()${external ? ", 'external', 'external', 'key', now()" : ""}) returning id`,
    [e.s, e.x, a.id, e.errand.id],
  );
  return { id: rows[0]!.id, agentId: e.x, ownerId: a.id, conversationId: e.s!, errandId: e.errand.id, s: e.s! };
}

describe("I1 / K4: a ticket the plan refuses leaves another run's flags alone", () => {
  it("an in-site run live in this process (an errand's report): its ticket refused, its flags are the very ones it had", async () => {
    const p = port();
    const run = await reportRun();
    const live = { errand: "report", errandId: run.errandId, place: "social" };
    flagsOf(p).set(run.id, live);
    await expect(p.prepareExternalRun(run, profileOf("claude_code"))).rejects.toThrow();
    expect(flagsOf(p).get(run.id)).toBe(live);
  });

  it("(S2, carried K4) flags an in-site worker installs WHILE the refused ticket is planned are the worker's: kept, by identity", async () => {
    const real = app.deps.db;
    const run = await reportRun();
    const live = { errand: "report", errandId: run.errandId, place: "social" };
    let p: DbAgentPort | null = null;
    // The worker claims the run (its flags installed) while the plan's transaction runs.
    const racing: Db = {
      ...real,
      tx: async (fn) => {
        flagsOf(p!).set(run.id, live);
        return real.tx(fn);
      },
    } as Db;
    p = port({ db: racing });
    expect(flagsOf(p).has(run.id)).toBe(false);
    await expect(p.prepareExternalRun(run, profileOf("claude_code"))).rejects.toThrow();
    expect(flagsOf(p).get(run.id)).toBe(live);
  });
});

describe("I1 / K4: post and finish without flags (a restart between plan and post)", () => {
  it("an in-site errand report posted with no flags here is STILL the report's row (never a message, never marked errand_ended) and makes no agent_conversations routing join", async () => {
    const run = await reportRun();
    const statements: string[] = [];
    const real = app.deps.db;
    const counting: Db = {
      ...real,
      query: (sql: string, params?: unknown[]) => {
        statements.push(sql);
        return real.query(sql as never, params as never);
      },
      tx: (fn) =>
        real.tx((t) =>
          fn({
            ...t,
            query: (sql: string, params?: unknown[]) => {
              statements.push(sql);
              return t.query(sql as never, params as never);
            },
          } as typeof t),
        ),
    } as Db;
    const p = port({ db: counting });
    expect(flagsOf(p).has(run.id)).toBe(false);
    expect(await p.post(run, SAID("REPORT-IN-SITE 周六可以"))).toBe("posted");
    expect(await holding(db, "REPORT-IN-SITE", "select body as words from messages where conversation_id = $1", [run.s])).toBe(0);
    expect((await db.query("select 1 from errand_reports where errand_id = $1", [run.errandId])).rowCount).toBe(1);
    expect((await db.query<{ interrupted: string | null }>("select interrupted from agent_runs where id = $1", [run.id])).rows[0]!.interrupted).toBeNull();
    expect(statements.some((s) => /join agent_conversations ac on ac\.agent_id = r\.agent_id/.test(s))).toBe(false);
  });

  it("an in-site ordinary post makes ZERO errand reads with flags and AT MOST ONE (never two) without flags — no extra statement", async () => {
    const owner = await person();
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const makeRunning = async (): Promise<RunTicket> => {
      const sent = await api(app, owner, "POST", `/api/conversations/${made.conversationId}/messages`, { text: `hi ${++n}`, clientTxn: `exps-o-${n}` });
      const seq = sent.json.message.seq as number;
      await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status in ('queued', 'running')", [made.conversationId]);
      const { rows } = await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
         values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
        [made.conversationId, made.id, owner.id, seq],
      );
      return { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: made.conversationId };
    };
    const countPost = async (run: RunTicket, withFlags: boolean) => {
      const statements: string[] = [];
      const real = app.deps.db;
      const counting: Db = {
        ...real,
        query: (sql: string, params?: unknown[]) => {
          statements.push(sql);
          return real.query(sql as never, params as never);
        },
        tx: (fn) =>
          real.tx((t) =>
            fn({
              ...t,
              query: (sql: string, params?: unknown[]) => {
                statements.push(sql);
                return t.query(sql as never, params as never);
              },
            } as typeof t),
          ),
      } as Db;
      const p = port({ db: counting });
      if (withFlags) flagsOf(p).set(run.id, { stop: false, silenced: false, place: "own", mark: null, money: null, model: null, leftOut: null, tools: null, shownNotes: 0, roundsWithResults: 0, material: false, toldMaterial: false, errand: null, errandId: null, asked: false });
      expect(await p.post(run, SAID(`ORDINARY-${withFlags ? "FLAGGED" : "FLAGLESS"}`))).toBe("posted");
      return statements;
    };
    const flagged = await countPost(await makeRunning(), true);
    const flagless = await countPost(await makeRunning(), false);
    const isErrandRead = (s: string) => /select\s+errand_id\b.*from agent_runs\b/i.test(s);
    expect(flagged.filter(isErrandRead)).toHaveLength(0);
    expect(flagless.filter(isErrandRead)).toHaveLength(1);
    expect(flagless.length - flagged.length).toBe(1);
    expect(flagless.some((s) => /join agent_conversations ac on ac\.agent_id = r\.agent_id/i.test(s))).toBe(false);
  });

  it("an external errand's report posted by a process holding no flags of it (postExternal) is the report's row — never a message in the thread", async () => {
    const p = port();
    const run = await reportRun(true);
    expect(flagsOf(p).has(run.id)).toBe(false);
    expect(await p.postExternal(run, SAID("REPORT-AFTER-RESTART 周六可以"), HOLDS)).toBe("posted");
    expect(await holding(db, "REPORT-AFTER-RESTART", "select body as words from messages where conversation_id = $1", [run.s])).toBe(0);
    expect((await db.query("select 1 from errand_reports where errand_id = $1", [run.errandId])).rowCount).toBe(1);
  });

  it("(S2, carried K4) an external GROUP run admitted by one process is posted by a fresh one (a restart): its stored mark is taken out of the reply", async () => {
    const owner = await person();
    const mia = await person();
    const ned = await person();
    const g = await group(app, owner, "楼里的群", [mia, ned]);
    // Two of the group have one name: the plan calls them with their handles, in the width an external Agent is shown an @ in, and it writes them so.
    await db.query("update principals set display_name = '米娅' where id = any($1::uuid[])", [[mia.id, ned.id]]);
    const made = (await mustCreateAgent(app, owner)) as { id: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
    await makeExternal(made.id, owner.id);
    const sent = await api(app, owner, "POST", `/api/conversations/${g}/messages`, { text: "OWNER-WORDS 帮我看看", clientTxn: `exps-g-${n}` });
    const seq = sent.json.message.seq as number;
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by, producer)
       values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint], $4, 'human', 'external') returning id`,
      [g, made.id, owner.id, seq],
    );
    const run: RunTicket = { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: g };
    const asks: Ask[] = [{ seq, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }];
    await db.tx((t) => writeAsks(t, run.id, asks, "new"));
    const prepared = await port().prepareExternalRun(run, profileOf("claude_code"));
    if (!prepared.prepared) throw new Error(`not prepared: ${JSON.stringify(prepared)}`);
    const mark = prepared.plan.mark!;
    expect(mark).toBeTruthy();
    // Accepted (the hub's), and the process restarts: a fresh port, no flags.
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run.id]);
    const fresh = port();
    const said = `REPLY-IN-GROUP 米娅（＠${mia.handle}）看过了，＠米娅（＠${ned.handle}） 你呢`;
    expect(await fresh.postExternal(run, SAID(`${mark}\n${said}`), HOLDS)).toBe("posted");
    const { rows: posted } = await db.query<{ text: string; mentions: Array<{ id: string }> | null }>(
      "select body ->> 'text' as text, mentions from messages where conversation_id = $1 and sender_id = $2", [g, made.id],
    );
    expect(posted).toHaveLength(1);
    // Its words are its own, and it calls the one it wrote as called.
    expect(posted[0]!.text).toContain(said);
    expect((posted[0]!.mentions ?? []).map((m) => m.id)).toEqual([ned.id]);
    expect(posted[0]!.text).not.toContain(mark);
  });

  it("(S2) a post whose fence no longer holds is stale: nothing posted", async () => {
    const p = port();
    const run = await reportRun(true);
    expect(await p.postExternal(run, SAID("REPORT-STALE"), async () => false)).toBe("stale");
    expect((await db.query("select 1 from errand_reports where errand_id = $1", [run.errandId])).rowCount).toBe(0);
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

describe("K4: endExternalRun validates producer and ticket under lock before any settlement", () => {
  it("refuses an in-site running run ticket without ending it or recording zero usage", async () => {
    const p = port();
    const owner = await person();
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, source, model, charge_to, hold_micro, started_at, admitted_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 'site', 'fast', 'free', 500000, now(), now()) returning id`,
      [made.conversationId, made.id, owner.id],
    );
    const run: RunTicket = { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: made.conversationId };
    await expect(p.endExternalRun(run, { status: "done" }, "running")).rejects.toThrow(/ticket is not its row/);
    expect((await db.query<{ status: string; hold: string }>("select status, hold_micro::text as hold from agent_runs where id = $1", [run.id])).rows).toEqual([
      { status: "running", hold: "500000" },
    ]);
    expect((await db.query("select 1 from usage_records where run_id = $1", [run.id])).rowCount).toBe(0);
  });

  it("refuses an external run with a forged ticket (wrong owner or conversation) without settling it", async () => {
    const p = port();
    const stranger = await person();
    const run = await reportRun(true);
    const own = (await db.query<{ conversation_id: string }>("select conversation_id from agent_conversations where agent_id = $1", [run.agentId])).rows[0]!.conversation_id;
    await expect(p.endExternalRun({ ...run, ownerId: stranger.id }, { status: "done" }, "running")).rejects.toThrow(/ticket is not its row/);
    await expect(p.endExternalRun({ ...run, conversationId: own }, { status: "done" }, "running")).rejects.toThrow(/ticket is not its row/);
    expect((await db.query<{ status: string }>("select status from agent_runs where id = $1", [run.id])).rows).toEqual([{ status: "running" }]);
    expect((await db.query("select 1 from usage_records where run_id = $1", [run.id])).rowCount).toBe(0);
  });
});
