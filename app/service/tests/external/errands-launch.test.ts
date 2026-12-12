import { describe, expect, it } from "vitest";
import { launchBillingOf, partition, type Ask, type ErrandTuple, type ExternalStanding } from "../../src/agents/external/authority.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { stampDeadlines } from "../../src/agents/external/sweep.ts";
import { createWaitingSeam, releaseWaiting, type WaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort } from "../../src/agents/port-impl.ts";
import { lockAgentsOf } from "../../src/agents/store.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import type { Built, QueueClamp } from "../../src/errands/basis.ts";
import { lateMessage, runEnded, settleAtPost } from "../../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../../src/errands/seams.ts";
import { lockErrand, queueTurn } from "../../src/errands/store.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { hermetic } from "../errands-b-config.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * Slice B, task B1 (docs/design/2026-12-08-external-errands-and-agent-talk.md D5, F4; rulings R1, R7): THE LAUNCH RULE of an external
 * initiator X — A's own product — and its 留言. What is proven here, on rows and on the frames a socket is sent (a `run.offer` is the
 * only thing that can make a product launch):
 *  - on a SUBSCRIPTION, the other side's words never make X run by themselves: no step, no late report, is ever offered; what runs is
 *    what its owner's act covers (the opening, the one final report) and what its owner releases (`owner_release`);
 *  - on a KEY, a report carrying the other side's words is a strict `key` launch, never `owner` (the login) — whoever's act it runs by;
 *  - the other owner's later words wait as a 留言 of the errand, on both billings, and owe X nothing.
 * X is A's Claude Code; Y is B's in-site Agent. Synthetic rows only.
 */
const base = hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } });
const { app, db } = useApp({ ...base, agentWorker: false });

const LIFTED: Built = { steps: true, extensions: true };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

interface World {
  hub: ExternalHub;
  config: Config;
  seam: WaitingSeam;
}
function world(): World {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db });
  const config = {
    ...app.deps.config,
    errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20 },
    social: { ...app.deps.config.social, enabled: true },
    external: seam,
  } as Config;
  const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok", afterCommit: () => {}, routeChecks: async () => ({ outcome: "reply", consults: false }) };
  const { conversations, reads, blobs } = app.deps;
  const port = createAgentPort({ db, config, blobs, realtime: app.realtime, conversations, reads, log: quiet, errands, built: LIFTED });
  return { hub: new ExternalHub({ db, config, port, log: quiet }), config, seam };
}

type Fake = Session & { frames: Array<Record<string, any>> };
async function socketOf(c: string): Promise<Fake> {
  const { rows } = await db.query<{ seq: string; owner_id: string; generation: string }>(
    "update external_connections set socket_seq = socket_seq + 1 where id = $1 returning socket_seq::text as seq, owner_id, generation::text as generation",
    [c],
  );
  const s: Fake = { connectionId: c, ownerId: rows[0]!.owner_id, generation: Number(rows[0]!.generation), socketSeq: Number(rows[0]!.seq), frames: [], send: (f) => void s.frames.push(f), close: () => {} };
  return s;
}
const say = (s: string, who: string, text: string, txn: string | null = null) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

let n = 0;
const tag = () => `${++n}l${Math.floor(Math.random() * 1e6)}`;
type Billing = "subscription" | "key";
interface Thread {
  a: Actor;
  b: Actor;
  x: string;
  y: string;
  s: string;
  errandId: string;
  connection: string;
  billing: Billing;
}

/** A cross-owner open thread of A's EXTERNAL X (billed `billing`, `full`, bound) with B's in-site Y: X's opening said, Y's one answer said. */
async function answered(billing: Billing): Promise<Thread> {
  const k = tag();
  const a = await signUp(app, `ela${k}`);
  const b = await signUp(app, `elb${k}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
  const s = e.s!;
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = $1", [e.y]);
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [e.x]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key, capabilities) values ($1, 'connector', 'laptop', 'pk', $2::jsonb) returning id", [
    a.id,
    JSON.stringify({ slots: 2, key: billing === "key" }),
  ]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', $3, $3, 'full')", [
    e.x,
    c.rows[0]!.id,
    billing,
  ]);
  await say(s, e.x, "你好，我主人想约你主人周末吃饭。", `errand:${e.errand.id}:opening`);
  await say(s, e.y, "周六可以，几点合适？");
  await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, target_turns = 1, target_fuse = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [e.errand.id]);
  return { a, b, x: e.x, y: e.y, s, errandId: e.errand.id, connection: c.rows[0]!.id, billing };
}

/** The thread settled as Y's answer settles it for an external X (slice B: provisionally): X's final owed and queued. Its run. */
async function settled(w: World, th: Thread): Promise<string> {
  const queued = await db.tx(async (t) => {
    await lockConversation(t, th.s);
    await lockAgentsOf(t, th.s);
    const e = (await lockErrand(t, th.errandId))!;
    return settleAtPost(t, e, "provisional", w.config, LIFT20);
  });
  const final = queued?.queued;
  expect(final?.errand, "X's final queued").toMatchObject({ step: "final" });
  return final!.run.id;
}

/** B writes in S as the send does: the message under S's row, then what the errands make of it (`lateMessage`). */
const bSays = (w: World, th: Thread, text: string) =>
  db.tx(async (t) => {
    await lockConversation(t, th.s);
    const seq = Number((await insertMessage(t, th.s, th.b.id, "text", { text }, null)).seq);
    return { seq, late: await lateMessage(t, th.s, th.b.id, w.config, LIFT20) };
  });

const offers = (s: Fake) => s.frames.filter((f) => f.type === "run.offer");
const runOf = async (id: string) =>
  (await db.query<{ status: string; error: string | null; step: string | null; report: string | null }>("select status, error, errand_step as step, errand_report as report from agent_runs where id = $1", [id])).rows[0]!;
const runsOfX = async (th: Thread) =>
  (await db.query<{ id: string; status: string; step: string | null; report: string | null }>(
    "select id, status, errand_step as step, errand_report as report from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at, id",
    [th.x, th.s],
  )).rows;
const asksOf = async (id: string) => (await db.query<{ kind: string; by: string | null }>("select kind, authorised_by as by from external_run_asks where run_id = $1 order by seq", [id])).rows;
const waitingOf = async (th: Thread) =>
  (await db.query<{ id: string; seq: number; state: string; caller: string | null; lane: string; errand: string | null; step: string | null; report: string | null; converted: boolean }>(
    `select id, seq::int, state, caller_id as caller, lane, errand_id as errand, errand_step as step, errand_report as report, converted
       from external_waiting where agent_id = $1 order by seq, id`,
    [th.x],
  )).rows;
/**
 * X's final offered, accepted and answered on a fresh socket of X's computer: its report written, X free in S. The socket, and how many
 * frames it had been sent by then (what comes after is what the case is about).
 */
async function finalPosted(w: World, th: Thread, final: string): Promise<{ sock: Fake; after: () => Array<Record<string, any>> }> {
  const sock = await socketOf(th.connection);
  w.hub.attach(sock);
  await w.hub.ready(sock);
  const offer = offers(sock).find((f) => f.runId === final);
  expect(offer, "X's final offered").toBeDefined();
  await w.hub.accept(sock, { offerId: offer!.offerId });
  await w.hub.result(sock, { offerId: offer!.offerId }, "转述：对方说周六可以，问几点合适。", false, th.billing === "key" ? { seen: "key", costUsd: 0.001 } : {});
  expect(await runOf(final)).toMatchObject({ status: "done" });
  expect((await db.query("select 1 from errand_reports where errand_id = $1 and side = 'initiator' and kind = 'final'", [th.errandId])).rowCount).toBe(1);
  const mark = sock.frames.length;
  return { sock, after: () => sock.frames.slice(mark).filter((f) => f.type === "run.offer") };
}
const standingOf = (billing: Billing): ExternalStanding => ({ hosted: false, billing, billingSeen: billing, form: "full", bound: true });

const OWNER = "00000000-0000-4000-8000-00000000000a";
const E1 = "00000000-0000-4000-8000-0000000000e1";
const tuple = (step: ErrandTuple["step"], report: ErrandTuple["report"] = null): ErrandTuple => ({ id: E1, step, report, turn: null, revision: 0 });
const row = (kind: Ask["kind"], errand: ErrandTuple | null): Ask => ({ seq: 7, rev: null, kind, authorisedBy: OWNER, caller: { id: OWNER, lane: "own" }, via: "agent", errand });

describe("THE evaluator: what the owner's act of starting an errand covers (design §2.3's table; D5, D6)", () => {
  for (const billing of ["subscription", "key"] as const) {
    it(`${billing}: the opening, the one final report and an answer to the owner's own Agent run; a step, an extension, an interim and a late report do not`, () => {
      const s = standingOf(billing);
      const runs = (a: Ask) => partition({ ownerId: OWNER, asks: [a] }, s).run.length === 1;
      expect(runs(row("owner_errand", tuple("opening")))).toBe(true);
      expect(runs(row("owner_errand", tuple("report", "final")))).toBe(true);
      expect(runs(row("owner_errand", tuple("answer")))).toBe(true);
      expect(runs(row("owner_errand", tuple("step")))).toBe(false);
      expect(runs(row("owner_errand", tuple("extension")))).toBe(false);
      expect(runs(row("owner_errand", tuple("report", "interim")))).toBe(false);
      expect(runs(row("owner_errand", tuple("report", "late")))).toBe(false);
    });

    it(`${billing}: the same late report runs once its owner RELEASED it, or retried it — the owner's own act, a row of another kind`, () => {
      const s = standingOf(billing);
      expect(partition({ ownerId: OWNER, asks: [row("owner_release", tuple("report", "late"))] }, s).run).toHaveLength(1);
      expect(partition({ ownerId: OWNER, asks: [row("owner_retry", tuple("report", "late"))] }, s).run).toHaveLength(1);
    });
  }
});

describe("who may pay for a run carrying the other side's words (launchBillingOf; D5, F4)", () => {
  const others = new Set([E1]);
  const none: ReadonlySet<string> = new Set();
  const key = standingOf("key");

  it("a key Agent's final report of an errand another owner is the other side of → strict `key`, never `owner` (the login)", () => {
    expect(launchBillingOf(key, [row("owner_errand", tuple("report", "final"))], OWNER, others)).toBe("key");
  });

  it("whoever's act it runs by: a released late report, a 重试 of the final → `key` too", () => {
    expect(launchBillingOf(key, [row("owner_release", tuple("report", "late"))], OWNER, others)).toBe("key");
    expect(launchBillingOf(key, [row("owner_retry", tuple("report", "final"))], OWNER, others)).toBe("key");
  });

  it("while the window holds no key (seen `unknown` / `subscription`): `owner`, as a released 留言 there — a `key` offer would lapse unseen (review B1)", () => {
    for (const billingSeen of ["unknown", "subscription"] as const) {
      expect(launchBillingOf({ ...key, billingSeen }, [row("owner_errand", tuple("report", "final"))], OWNER, others)).toBe("owner");
      expect(launchBillingOf({ ...key, billingSeen }, [row("owner_release", tuple("report", "late"))], OWNER, others)).toBe("owner");
    }
  });

  it("the opening carries its owner's instruction alone → `owner`; so does every turn of an errand between the owner's own Agents", () => {
    expect(launchBillingOf(key, [row("owner_errand", tuple("opening"))], OWNER, others)).toBe("owner");
    expect(launchBillingOf(key, [row("owner_errand", tuple("report", "final"))], OWNER, none)).toBe("owner");
    expect(launchBillingOf(key, [row("owner_errand", tuple("answer"))], OWNER, none)).toBe("owner");
  });

  it("an Agent on a subscription launches on its login alone, whatever the row", () => {
    const sub = standingOf("subscription");
    expect(launchBillingOf(sub, [row("owner_errand", tuple("report", "final"))], OWNER, others)).toBe("subscription");
    expect(launchBillingOf(sub, [row("owner_release", tuple("report", "late"))], OWNER, others)).toBe("subscription");
  });
});

describe("X's one final report, offered by the hub (the owner's act authorises it: `owner_errand`)", () => {
  it("on a subscription: offered on the login (`subscription`), asked as its owner's errand, signed by A", async () => {
    const w = world();
    const th = await answered("subscription");
    const final = await settled(w, th);
    const sock = await socketOf(th.connection);
    w.hub.attach(sock);
    await w.hub.ready(sock);
    expect(offers(sock).map((f) => f.runId)).toEqual([final]);
    expect(offers(sock)[0]).toMatchObject({ billing: "subscription", budgetUsd: null });
    expect(await asksOf(final)).toEqual([{ kind: "owner_errand", by: th.a.id }]);
    // An actual errand run and the envelope just offered, even authorised by the owner, have no desk handout.
    expect((await db.query("select 1 from external_desk_jobs where agent_id = $1", [th.x])).rowCount).toBe(0);
  });

  it("on a key: offered as a strict `key` launch — Y's words never reach the login (F4: it was `owner`)", async () => {
    const w = world();
    const th = await answered("key");
    const final = await settled(w, th);
    const sock = await socketOf(th.connection);
    w.hub.attach(sock);
    await w.hub.ready(sock);
    expect(offers(sock).map((f) => f.runId)).toEqual([final]);
    expect(offers(sock)[0]).toMatchObject({ billing: "key" });
    expect((await db.query<{ l: string | null }>("select external_launch as l from agent_runs where id = $1", [final])).rows[0]!.l).toBe("key");
  });
});

describe("the other side's words never make X run by themselves", () => {
  for (const billing of ["subscription", "key"] as const) {
    it(`${billing}: a STEP ticket (queued as the errands' own lost-turn path would queue it) is asked nothing and never offered; the thread ends on X's side and only X's final is ever offered`, async () => {
      const w = world();
      const th = await answered(billing);
      const q = await db.tx(async (t) => {
        await lockConversation(t, th.s);
        return queueTurn(t, th.errandId, "initiator", "step", LIFT20);
      });
      if (q === "deferred") throw new Error("step not queued");
      const sock = await socketOf(th.connection);
      w.hub.attach(sock);
      await w.hub.ready(sock);
      // Not offered: ended unauthorised at its admission, no row ever written for it.
      expect(offers(sock).filter((f) => f.runId === q.run.id)).toEqual([]);
      expect(await runOf(q.run.id)).toMatchObject({ status: "cancelled" });
      expect(await asksOf(q.run.id)).toEqual([]);
      // The engine's rule for a turn that could not be made: once more, then that side unavailable — each try refused the same way.
      for (let i = 0; i < 3; i++) await w.hub.offerQueued(th.connection);
      const all = await runsOfX(th);
      const offered = new Set(offers(sock).map((f) => f.runId));
      for (const r of all.filter((r) => r.step === "step")) {
        expect(offered.has(r.id), "a step is never offered").toBe(false);
        expect(r.status).toBe("cancelled");
      }
      expect((await db.query<{ state: string }>("select state from errands where id = $1", [th.errandId])).rows[0]!.state).toBe("ended");
      // Whatever was offered is X's final, the one report its owner's act covers.
      expect(all.filter((r) => offered.has(r.id)).map((r) => [r.step, r.report])).toEqual(offered.size === 0 ? [] : [["report", "final"]]);
    });
  }

  for (const billing of ["subscription", "key"] as const) {
    it(`${billing}: B's later words in the settled thread owe X no late report — they wait as ONE 留言 item of the errand (a call a message), nothing is queued or offered; its owner's 让它处理 makes the one run`, async () => {
      const w = world();
      const th = await answered(billing);
      const final = await settled(w, th);
      const { sock, after } = await finalPosted(w, th, final);
      const first = await bSays(w, th, "对了，周六我们改到下午吧。");
      expect(first.late).toMatchObject({ queued: null });
      const second = await bSays(w, th, "下午三点可以吗？");
      expect(second.late).toMatchObject({ queued: null });
      // No run of X's for them, no obligation that could queue one, no line saying a report was spent.
      expect((await runsOfX(th)).map((r) => [r.report, r.status])).toEqual([["final", "done"]]);
      expect((await db.query("select 1 from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'late'", [th.errandId])).rowCount).toBe(0);
      expect((await db.query("select 1 from errand_deliveries where errand_id = $1 and code = 'late_spent'", [th.errandId])).rowCount).toBe(0);
      // ONE item: the calls of one sender in one place for one errand turn — its identity the late report's (caller A, A's own lane).
      const waiting = await waitingOf(th);
      expect(waiting.map((c) => c.seq)).toEqual([first.seq, second.seq]);
      for (const c of waiting) expect(c).toMatchObject({ state: "waiting", caller: th.a.id, lane: "own", errand: th.errandId, step: "report", report: "late" });
      // The owner is due a notice for it (pushed after commit by the send).
      expect(first.late?.waiting?.map((x) => [x.ownerId, x.agentId, x.senderId])).toEqual([[th.a.id, th.x, th.b.id]]);
      // X's computer online, ready again, the sweep's offers: nothing to launch.
      await w.hub.ready(sock);
      await w.hub.offerQueued(th.connection);
      expect(after()).toEqual([]);
      // Only the owner's own act releases a run: 让它处理.
      const released = await db.tx((t) =>
        releaseWaiting(t, th.a.id, { id: th.x, external: standingOf(billing) }, w.seam, waiting.map((c) => c.id), "release"),
      );
      expect(released.queued).toHaveLength(1);
      const run = released.queued[0]!.run.id;
      expect(await runOf(run)).toMatchObject({ status: "queued", step: "report", report: "late" });
      expect((await asksOf(run)).map((a) => [a.kind, a.by])).toEqual([
        ["owner_release", th.a.id],
        ["owner_release", th.a.id],
      ]);
      await w.hub.offerQueued(th.connection);
      expect(after().map((f) => f.runId)).toEqual([run]);
      // On a key it carries B's words: a strict key launch. On a subscription: the login, by its owner's act.
      expect(after()[0]!.billing).toBe(billing === "key" ? "key" : "subscription");
    });
  }

  it("a LATE ticket of the errands' own (a stray obligation's) is never offered either: its row leaves it as the errand's 留言 at its offer, the run ends, and nothing queues it again or tells A a report was spent", async () => {
    const w = world();
    const th = await answered("subscription");
    const final = await settled(w, th);
    const { sock, after } = await finalPosted(w, th, final);
    const seq = await say(th.s, th.b.id, "对了，周六我们改到下午吧。");
    const stray = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                                 asker_ids, errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq, producer)
         select 'reply', 'queued', $1, $2, $3, $3, 'own', 'agent', $4, '{}'::bigint[], null, e.id, 'report', 'late', null, e.revision, null, 'external'
           from errands e where e.id = $5 returning id`,
        [th.s, th.x, th.a.id, seq, th.errandId],
      )
    ).rows[0]!.id;
    await w.hub.ready(sock);
    for (let i = 0; i < 2; i++) await w.hub.offerQueued(th.connection);
    expect(after()).toEqual([]);
    expect(await runOf(stray)).toMatchObject({ status: "cancelled" });
    expect(await waitingOf(th)).toMatchObject([{ seq, state: "waiting", errand: th.errandId, step: "report", report: "late", converted: true }]);
    expect((await runsOfX(th)).filter((r) => r.status === "queued" || r.status === "running")).toEqual([]);
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1 and code = 'late_spent'", [th.errandId])).rowCount).toBe(0);
  });
});

describe("deadlines (D4's table): an opening of an external X is its owner's own run — 12 hours, `agent_offline`, never a 留言", () => {
  it("stamped from its queueing: twelve hours, `agent_offline`", async () => {
    const k = tag();
    const a = await signUp(app, `elo${k}`);
    const b = await signUp(app, `elp${k}`);
    const e = await seedErrand(app, { a, b, state: "drafting" });
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [e.x]);
    const run = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_revision, producer)
         values ('reply', 'queued', $1, $2, $3, $3, 'own', 'agent', 1, '{}'::bigint[], $4, 'opening', 0, 'external') returning id`,
        [e.own, e.x, a.id, e.errand.id],
      )
    ).rows[0]!.id;
    await stampDeadlines(db, run);
    const r = (await db.query<{ outcome: string; hours: number }>("select outcome_at_deadline as outcome, round(extract(epoch from deadline_at - created_at) / 3600)::int as hours from agent_runs where id = $1", [run])).rows[0]!;
    expect(r).toEqual({ outcome: "agent_offline", hours: 12 });
  });
});
