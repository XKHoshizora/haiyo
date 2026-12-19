import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyBaseLogger } from "fastify";
import { lockConversation } from "../src/conversations/store.ts";
import { addDelivery, queueTurn } from "../src/errands/store.ts";
import { sweep } from "../src/errands/sweep.ts";
import { postOpening } from "../src/errands/opening.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedDone, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Endings through the real routes and sweep.
 * Each ending is committed through its own route (or the sweep) at each moment of a thread's life — the opening run queued, the opening run
 * running, the opening held in its window, Y's answer queued, Y's answer running, X's final report running — and then, whatever the moment:
 *  - each errand has reached its closing state,
 *  - a lifetime deadline leaves an answer for the worker to refuse at admission or at its post. Other endings stop the exchange immediately,
 *  - nothing is posted in S after the ending, also once the sweep has run twice;
 *  - A and B each have at most one closing line, held until the report when required,
 * and the lock order holds (no deadlock: every ending answers). The restart matrix and the races are the lanes' own (errands-b-endings,
 * errands-b-fix3, errands-a-sweep, errands-a-fix3: listed in the integration report); here, after every ending, the sweep is run twice as
 * a restart would run it, and must change nothing more.
 */
const ERRANDS = { enabled: true, crossOwner: true, sweepMs: 3_600_000, holdSeconds: 10, threadSearchesPerSide: 3 };
const gateway = scriptedGateway();
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify(ERRANDS) }, { social: { enabled: true } }), models: gateway, agentWorker: false });
const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;

type Moment = "opening queued" | "opening running" | "in the window" | "answer queued" | "answer running" | "report running";
const MOMENTS: Moment[] = ["opening queued", "opening running", "in the window", "answer queued", "answer running", "report running"];

let a: Actor;
let b: Actor;
beforeEach(async () => {
  a = await signUp(app, "Tha");
  b = await signUp(app, "Thb");
  await befriend(app, a, b);
});

/** An errand of A's X toward B's Y at `moment`, with A's card (and, once posted, B's card) delivered. */
async function at(moment: Moment): Promise<SeededErrand> {
  const posted = moment.startsWith("answer") || moment === "report running";
  const e = await seedErrand(app, { a, b, state: posted ? "open" : moment === "in the window" ? "holding" : "drafting", ...(posted ? { nextSide: "target" as const } : {}) });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  await db.query("update errands set notes_revision = 0 where id = $1", [e.errand.id]);
  if (moment === "in the window") await db.query("update errands set opening_text = '你好。', hold_until = now() + interval '1 hour' where id = $1", [e.errand.id]);
  if (posted) {
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await t.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, (select seq + 1 from conversations where id = $1), $2, 'text', '{\"text\":\"你好。\"}')", [e.s, e.x]);
      await t.query("update conversations set seq = seq + 1 where id = $1", [e.s]);
      await t.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [e.errand.id]);
    });
  }
  await db.tx(async (t) => {
    await addDelivery(t, { errandId: e.errand.id, ownerId: a.id, agentId: e.x, kind: "card" });
    if (posted) await addDelivery(t, { errandId: e.errand.id, ownerId: b.id, agentId: e.y, kind: "received" });
  });
  if (moment.startsWith("opening")) {
    const q = await db.tx(async (t) => {
      await lockConversation(t, e.own);
      return queueTurn(t, e.errand.id, "initiator", "opening", { turnsPerSide: 1 });
    });
    expect(q).not.toBe("deferred");
  }
  if (moment.startsWith("answer")) {
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      expect(await queueTurn(t, e.errand.id, "target", "answer", { turnsPerSide: 1 })).not.toBe("deferred");
    });
  }
  if (moment === "report running") {
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await t.query("update errands set target_turns = 1, thread_seq = 2, next_side = null where id = $1", [e.errand.id]);
      expect(await seedDone(t, e.errand.id)).toBe(true);
      expect(await queueTurn(t, e.errand.id, "initiator", "final", { turnsPerSide: 1 })).not.toBe("deferred");
    });
  }
  if (moment.endsWith("running")) await db.query("update agent_runs set status = 'running', started_at = now() where errand_id = $1 and status = 'queued'", [e.errand.id]);
  app.deps.errands.afterCommit(e.errand.id);
  await app.deps.errands.idle();
  return e;
}

/** The endings, each through its own route (or the sweep), and the moments it applies at. */
const ENDINGS: Array<{ name: string; when: (m: Moment) => boolean; end: (e: SeededErrand) => Promise<void> }> = [
  { name: "B's 停止往来 of A", when: () => true, end: async () => void expect((await api(app, b, "PUT", `/api/bars/${a.id}`)).status).toBe(200) },
  { name: "B blocks X", when: () => true, end: async (e) => void expect((await api(app, b, "PUT", `/api/blocks/${e.x}`)).status).toBe(200) },
  { name: "A blocks B", when: () => true, end: async () => void expect((await api(app, a, "PUT", `/api/blocks/${b.id}`)).status).toBe(200) },
  // (Before the post there is no row for X on Y to end: the post makes it by B's policy as it then stands — lane A fix round 5, "unfriend
  // inside the hold" — so an unfriend meets the errand only once it is posted.)
  { name: "A unfriends B", when: (m) => m.startsWith("answer") || m === "report running", end: async () => {
    await db.query("update agent_contacts set basis = 'contacts' where basis = 'approved'");
    expect((await api(app, a, "DELETE", `/api/friends/${b.id}`)).status).toBe(200);
  } },
  { name: "B removes X's row", when: (m) => m.startsWith("answer") || m === "report running", end: async (e) => void expect((await api(app, b, "DELETE", `/api/agent-contacts/${e.y}/${e.x}`)).status).toBe(200) },
  { name: "B narrows Y to none", when: (m) => m.startsWith("answer") || m === "report running", end: async (e) => {
    expect((await api(app, b, "PUT", `/api/agents/${e.y}/contact-policy`, { policy: "none", picked: false, picks: [] })).status).toBe(200);
  } },
  { name: "A's 结束", when: (m) => m.startsWith("answer"), end: async (e) => void expect((await api(app, a, "POST", `/api/errands/${e.errand.id}/end`, {})).status).toBe(200) },
  { name: "B's 结束", when: (m) => m.startsWith("answer"), end: async (e) => void expect((await api(app, b, "POST", `/api/errands/${e.errand.id}/end`, {})).status).toBe(200) },
  { name: "A's 撤回", when: (m) => m === "in the window" || m.startsWith("opening"), end: async (e) => void expect((await api(app, a, "POST", `/api/errands/${e.errand.id}/withdraw`, {})).status).toBe(200) },
  { name: "B pauses Y", when: (m) => m.startsWith("answer"), end: async (e) => void expect((await api(app, b, "POST", `/api/agents/${e.y}/pause`, {})).status).toBe(200) },
  { name: "A pauses X", when: (m) => m.startsWith("opening") || m === "report running", end: async (e) => void expect((await api(app, a, "POST", `/api/agents/${e.x}/pause`, {})).status).toBe(200) },
  { name: "the switch off (the sweep)", when: () => true, end: async () => void (await sweepWith({ enabled: false })) },
  { name: "the deadline (the sweep, 73 hours on)", when: (m) => m === "report running", end: async () => void (await sweepWith({}, 73 * 3_600_000)) },
];

async function sweepWith(errands: Record<string, unknown> = {}, laterMs = 0): Promise<void> {
  const config = { ...app.deps.config, errands: { ...app.deps.config.errands, ...errands } };
  const now = () => Date.now() + laterMs;
  await sweep({ db, config, log, now, post: (id) => postOpening({ db, config, log, now, afterCommit: app.deps.errands.afterCommit }, id), notesPass: () => {}, afterCommit: app.deps.errands.afterCommit });
  await app.deps.errands.idle();
}

const facts = async (e: SeededErrand) => ({
  errand: (await db.query<{ state: string; listening: boolean }>("select state, listening_until is not null as listening from errands where id = $1", [e.errand.id])).rows[0]!,
  queued: Number((await db.query<{ n: string }>("select count(*) as n from agent_runs where errand_id = $1 and status = 'queued' and errand_report is distinct from 'final'", [e.errand.id])).rows[0]!.n),
  runningUnmarked: Number((await db.query<{ n: string }>("select count(*) as n from agent_runs where errand_id = $1 and status = 'running' and interrupted is null", [e.errand.id])).rows[0]!.n),
  inS: e.s === null ? 0 : Number((await db.query<{ n: string }>("select count(*) as n from messages where conversation_id = $1", [e.s])).rows[0]!.n),
  linesA: (await db.query<{ code: string; delivered: boolean }>("select code, message_id is not null as delivered from errand_deliveries where errand_id = $1 and kind = 'line' and owner_id = $2", [e.errand.id, a.id])).rows,
  linesB: Number((await db.query<{ n: string }>("select count(*) as n from errand_deliveries where errand_id = $1 and kind = 'line' and owner_id = $2", [e.errand.id, b.id])).rows[0]!.n),
});

async function checkEnding(e: SeededErrand, moment: Moment, messages: number, state: "done" | "ended") {
  await app.deps.errands.idle();
  const after = await facts(e);
  expect(after.errand.state).toBe(state);
  // Closure may queue a final. No further exchange between the Agents is allowed.
  expect(after.queued).toBe(0);
  if (moment !== "report running") expect(after.runningUnmarked).toBe(0);
  // Nothing posted in S.
  expect(after.inS).toBe(messages);
  // Closing notices wait for a final after opening. Earlier endings are delivered immediately.
  expect(after.linesA.length).toBeLessThanOrEqual(1);
  for (const l of after.linesA) {
    if (!l.delivered) {
      expect(moment.startsWith("answer")).toBe(true);
      expect((await db.query("select 1 from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'final'", [e.errand.id])).rowCount).toBe(1);
    }
  }
  if (moment.startsWith("answer")) expect(after.linesB).toBeLessThanOrEqual(1);
  else expect(after.linesB).toBe(0);
  // A restart's sweeps change nothing more.
  await sweepWith();
  await sweepWith();
  const again = await facts(e);
  expect(again).toEqual(after);
}

describe("the endings matrix: every ending at every stage", () => {
  for (const ending of ENDINGS) {
    for (const moment of MOMENTS.filter(ending.when)) {
      it(`${ending.name}, ${moment}`, async () => {
        const e = await at(moment);
        const before = await facts(e);
        await ending.end(e);
        await checkEnding(e, moment, before.inS, moment === "report running" ? "done" : "ended");
      });
    }
  }
});

describe("the lifetime deadline during an answer", () => {
  const answer = async (e: SeededErrand) =>
    (await db.query("select status, error, interrupted from agent_runs where errand_id = $1 and errand_step = 'answer'", [e.errand.id])).rows;

  async function expire(e: SeededErrand, status: "queued" | "running") {
    await sweepWith({}, 73 * 3_600_000);
    expect((await db.query("select state, fuse from errands where id = $1", [e.errand.id])).rows).toEqual([{ state: "done", fuse: "hours" }]);
    expect(await answer(e)).toEqual([{ status, error: null, interrupted: null }]);
  }

  it("refuses the queued answer at admission without a model call or a new message", async () => {
    const e = await at("answer queued");
    const before = await facts(e);
    const calls = gateway.calls.length;
    await expire(e, "queued");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls);
    expect(await answer(e)).toEqual([{ status: "cancelled", error: "access_ended", interrupted: null }]);
    await checkEnding(e, "answer queued", before.inS, "done");
  });

  it("lets an admitted answer finish but refuses its post on the settled thread", async () => {
    const e = await at("answer queued");
    const before = await facts(e);
    const calls = gateway.calls.length;
    const held = gateway.hang();
    const running = app.agentWorker.runOnce();
    try {
      await held.reached;
      await expire(e, "running");
    } finally {
      held.release("OK");
      expect(await running).toBe(true);
    }
    expect(gateway.calls.length).toBe(calls + 1);
    expect(await answer(e)).toEqual([{ status: "cancelled", error: "errand_ended", interrupted: "errand_ended" }]);
    await checkEnding(e, "answer running", before.inS, "done");
  });
});
