import { describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import type { RunEnd, RunTicket } from "../src/agents/runtime/port.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { queueTurn, readErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import type { Owed, Side } from "../src/errands/types.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand, pinMilestone1 } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { holdThen, someoneWaits } from "./helpers/locks.ts";
import { seedSocial } from "./helpers/social.ts";

// I3's flip: milestone 1's suite, written against the constants as shipped then — pinned to the clamp for this file (helpers/errands.ts).
pinMilestone1();

/**
 * Errands lane B, B2a (T14): the claim at a run's begin. A run that serves an errand (`agent_runs.errand_id`) is admitted only for
 * exactly the turn its errand is at — its state, side, turn, lane, caller, conversation and errand — with both switches on and, once S
 * exists, `reach(X, Y, 'social')`; else `access_ended` before anything is read or called. At begin it records the revision and the
 * thread position it read. `lockRun` takes the errand's row after the Agent's and before the run's.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });

const ACCESS_ENDED: RunEnd = { status: "cancelled", error: "access_ended" };

const configWith = (o: { errands?: boolean; social?: boolean } = {}): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: o.errands ?? true },
  social: { ...app.deps.config.social, enabled: o.social ?? true },
});

function port(config: Config = configWith()) {
  const { db: pool, blobs, conversations, reads } = app.deps;
  return createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log });
}

/** A run of `side` owed `what` on the errand, queued by the store; null when it stayed owed. */
async function queued(errandId: string, side: Side, what: Owed): Promise<string> {
  const q = await db.tx((t) => queueTurn(t, errandId, side, what));
  if (q === "deferred") throw new Error("queued: deferred");
  return q.run.id;
}

/** Run `runId` claimed (as `claimNext` leaves it) and its ticket. */
async function claimed(runId: string): Promise<RunTicket> {
  const { rows } = await db.query<{ agent_id: string; owner_id: string; conversation_id: string }>(
    "update agent_runs set status = 'running', started_at = now() where id = $1 returning agent_id, owner_id, conversation_id",
    [runId],
  );
  const r = rows[0]!;
  return { id: runId, agentId: r.agent_id, ownerId: r.owner_id, conversationId: r.conversation_id };
}

/** An open errand of A's X toward Y (B's when `b`), Y's turn due: its answer run queued. */
async function answerDue(a: Actor, b?: Actor): Promise<SeededErrand & { run: string }> {
  const seeded = await seedErrand(app, { a, ...(b ? { b } : {}), state: "open", nextSide: "target" });
  await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [seeded.errand.id]);
  return { ...seeded, run: await queued(seeded.errand.id, "target", "answer") };
}

/** A drafting errand whose notes pass finished, its opening run queued in A's own conversation. */
async function openingDue(a: Actor): Promise<SeededErrand & { run: string }> {
  const seeded = await seedErrand(app, { a });
  await db.query("update errands set notes_revision = 0 where id = $1", [seeded.errand.id]);
  return { ...seeded, run: await queued(seeded.errand.id, "initiator", "opening") };
}

const begun = async (runId: string, config?: Config) => port(config).begin(await claimed(runId));
const isAccessEnded = (end: unknown) => JSON.stringify(end) === JSON.stringify(ACCESS_ENDED);

describe("the claim at begin", () => {
  it("the turn the errand is at is admitted: the run keeps the revision it was queued for and records the thread position it read", async () => {
    const a = await signUp(app, "Ann");
    const seeded = await seedErrand(app, { a, state: "open", nextSide: "target" });
    await db.query("update errands set initiator_turns = 1, thread_seq = 1, revision = 3, notes_revision = 3 where id = $1", [seeded.errand.id]);
    const run = await queued(seeded.errand.id, "target", "answer");
    const end = await begun(run);
    expect(isAccessEnded(end)).toBe(false);
    const row = (await db.query<{ errand_revision: number; errand_thread_seq: string }>("select errand_revision, errand_thread_seq::text from agent_runs where id = $1", [run])).rows[0]!;
    expect([row.errand_revision, row.errand_thread_seq]).toEqual([3, "1"]);
    const opening = await openingDue(await signUp(app, "Abe"));
    expect(isAccessEnded(await begun(opening.run))).toBe(false);
  });

  it("a run queued for an older revision is never relabelled: begun after the errand moved on, it is refused before any call (fix round 1, ruling d)", async () => {
    const due = await answerDue(await signUp(app, "Rel"));
    await db.query("update errands set revision = 1, notes_revision = 1 where id = $1", [due.errand.id]);
    expect(await begun(due.run)).toEqual(ACCESS_ENDED);
    const row = (await db.query<{ errand_revision: number }>("select errand_revision from agent_runs where id = $1", [due.run])).rows[0]!;
    expect(row.errand_revision).toBe(0);
    // An opening queued for revision 0 whose errand is at revision 1 (its notes pass done for it): refused too, not relabelled.
    const opening = await openingDue(await signUp(app, "Reo"));
    await db.query("update errands set revision = 1, notes_revision = 1 where id = $1", [opening.errand.id]);
    expect(await begun(opening.run)).toEqual(ACCESS_ENDED);
  });

  it("the revision moving between begin's first step and its admission refuses the run there: no model call (ruling d)", async () => {
    const due = await answerDue(await signUp(app, "Mid"));
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = $1", [due.y]);
    await db.tx(async (t) => {
      await lockConversation(t, due.s!);
      await insertMessage(t, due.s!, due.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${due.errand.id}:opening`);
    });
    await db.query("update agent_runs set covers_seq = (select max(seq) from messages where conversation_id = $2), call_seqs = array[(select max(seq) from messages where conversation_id = $2)] where id = $1", [due.run, due.s]);
    const p = port();
    const ticket = await claimed(due.run);
    // The first step plans; the revision moves while its attachments are read (between the two locked steps).
    const read = (p as unknown as { lockRun: (t: unknown, r: RunTicket) => Promise<unknown> }).lockRun.bind(p);
    let calls = 0;
    (p as unknown as { lockRun: (t: unknown, r: RunTicket) => Promise<unknown> }).lockRun = async (t, r) => {
      if (++calls === 2) await db.query("update errands set revision = 1, notes_revision = 1 where id = $1", [due.errand.id]);
      return read(t, r);
    };
    expect(await p.begin(ticket)).toEqual(ACCESS_ENDED);
    expect(calls).toBe(2);
  });

  it("a run of an errand it is no party to, refused at begin, leaves that errand's retry and state untouched when it ends (ruling e)", async () => {
    const mine = await answerDue(await signUp(app, "Pty"));
    const theirs = await seedErrand(app, { a: await signUp(app, "Pth"), state: "open" });
    await db.query("update errands set next_side = 'target', initiator_turns = 1, thread_seq = 1 where id = $1", [theirs.errand.id]);
    await db.query("update agent_runs set errand_id = $2 where id = $1", [mine.run, theirs.errand.id]);
    const p = port();
    const ticket = await claimed(mine.run);
    const end = await p.begin(ticket);
    expect(end).toEqual(ACCESS_ENDED);
    await p.finish(ticket, end as RunEnd, null, { inputChars: 0, outputChars: 0 });
    const e = (await readErrand(db, theirs.errand.id))!;
    expect([e.state, e.requeued, e.nextSide, e.targetTurns, e.targetOwed]).toEqual(["open", false, "target", 0, null]);
    expect((await db.query("select 1 from agent_runs where errand_id = $1 and id <> $2", [theirs.errand.id, mine.run])).rowCount).toBe(0);
  });

  it("a run off by one in state, side, turn, lane, caller, conversation or errand is refused (access_ended), nothing read", async () => {
    const rows: Array<[string, (d: SeededErrand & { run: string }) => Promise<unknown>]> = [
      ["state", (d) => db.query("update errands set state = 'done', listening_until = now() + interval '1 hour' where id = $1", [d.errand.id])],
      ["side", (d) => db.query("update errands set next_side = 'initiator' where id = $1", [d.errand.id])],
      ["turn", (d) => db.query("update agent_runs set errand_turn = 2 where id = $1", [d.run])],
      ["lane", (d) => db.query("update agent_runs set lane = 'others' where id = $1", [d.run])],
      ["caller", (d) => db.query("update agent_runs set caller_id = $2 where id = $1", [d.run, d.y])],
      ["conversation", (d) => db.query("update agent_runs set conversation_id = (select conversation_id from agent_conversations where agent_id = $2) where id = $1", [d.run, d.y])],
    ];
    let n = 0;
    for (const [name, offByOne] of rows) {
      const due = await answerDue(await signUp(app, `Off${++n}`));
      await offByOne(due);
      expect([name, await begun(due.run)]).toEqual([name, ACCESS_ENDED]);
    }
    // The errand: a run of X's naming an errand of two other Agents.
    const mine = await answerDue(await signUp(app, "Mine"));
    const theirs = await seedErrand(app, { a: await signUp(app, "Theirs"), state: "open" });
    await db.query("update errands set next_side = 'target', initiator_turns = 1, thread_seq = 1 where id = $1", [theirs.errand.id]);
    await db.query("update agent_runs set errand_id = $2 where id = $1", [mine.run, theirs.errand.id]);
    expect(["errand", await begun(mine.run)]).toEqual(["errand", ACCESS_ENDED]);
    // And an opening: not in the errand's own conversation (moved into S), or the errand past drafting, or its notes pass not done.
    const moved = await openingDue(await signUp(app, "Moved"));
    const s = await seedErrand(app, { a: await signUp(app, "Other"), state: "open" });
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', 0) on conflict do nothing", [s.s, moved.x]);
    await db.query("update agent_runs set conversation_id = $2 where id = $1", [moved.run, s.s]);
    expect(await begun(moved.run)).toEqual(ACCESS_ENDED);
    const held = await openingDue(await signUp(app, "Held"));
    await db.query("update errands set state = 'holding' where id = $1", [held.errand.id]);
    expect(await begun(held.run)).toEqual(ACCESS_ENDED);
    const early = await openingDue(await signUp(app, "Early"));
    await db.query("update errands set notes_revision = -1 where id = $1", [early.errand.id]);
    expect(await begun(early.run)).toEqual(ACCESS_ENDED);
  });

  it("a social run with lane own and no errand is still refused", async () => {
    const owner = await signUp(app, "Own");
    const agent = await mustCreateAgent(app, owner, { handle: "own", name: "小欧", model: { source: "site", id: "fast" } });
    const visitor = await signUp(app, "Vis");
    const s = (await seedSocial(app, { owner, agentId: agent.id, visitor })).conversationId;
    expect((await api(app, visitor, "POST", `/api/conversations/${s}/messages`, { text: "你好", clientTxn: "ebb1" })).status).toBe(201);
    const run = (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 and status = 'queued'", [s])).rows[0]!.id;
    await db.query("update agent_runs set lane = 'own' where id = $1", [run]);
    expect(await begun(run)).toEqual(ACCESS_ENDED);
  });

  it("a run of a finished errand, reused once a new thread opened on the pair, is refused", async () => {
    const a = await signUp(app, "Reuse");
    const old = await answerDue(a);
    await db.query("update errands set state = 'ended', end_reason = 'cancelled', next_side = null where id = $1", [old.errand.id]);
    const fresh = await seedErrand(app, { a, x: old.x, y: old.y, state: "open", nextSide: "target" });
    expect(fresh.s).toBe(old.s);
    await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [fresh.errand.id]);
    expect(await begun(old.run)).toEqual(ACCESS_ENDED);
  });

  it("reach not ok at begin → access_ended and the errand ended declined", async () => {
    const due = await answerDue(await signUp(app, "Ra"), await signUp(app, "Rb"));
    await db.query("delete from agent_contacts where agent_id = $1 and subject_id = $2", [due.y, due.x]);
    expect(await begun(due.run)).toEqual(ACCESS_ENDED);
    const e = (await readErrand(db, due.errand.id))!;
    expect([e.state, e.endReason]).toEqual(["ended", "declined"]);
  });

  it("either switch off at begin → access_ended and the errand ended unavailable (switch), in that transaction", async () => {
    let n = 0;
    for (const off of [configWith({ errands: false }), configWith({ social: false })]) {
      const due = await answerDue(await signUp(app, `Sw${++n}`));
      expect(await begun(due.run, off)).toEqual(ACCESS_ENDED);
      const e = (await readErrand(db, due.errand.id))!;
      expect([e.state, e.endReason, e.endCause]).toEqual(["ended", "unavailable", "switch"]);
      const opening = await openingDue(await signUp(app, `Sw${++n}`));
      expect(await begun(opening.run, off)).toEqual(ACCESS_ENDED);
      expect((await readErrand(db, opening.errand.id))!.endCause).toBe("switch");
    }
  });

  it("lockRun takes the errand's row before the run's: begin waits on the errand holding no run row, and both commit", async () => {
    const due = await answerDue(await signUp(app, "Lk"));
    const ticket = await claimed(due.run);
    const holder = holdThen(db, ["select 1 from errands where id = $1 for update", [due.errand.id]], ["select 1 from agent_runs where id = $1 for update", [due.run]]);
    await holder.locked;
    const begin = port().begin(ticket);
    let free: number | null = null;
    try {
      await someoneWaits(db, ["%from errands e where e.id = $1 for update%"]);
      // Begin waits on the errand and holds no run row yet: the run's row is free.
      free = await db.tx(async (t) => (await t.query("select 1 from agent_runs where id = $1 for update nowait", [due.run])).rowCount);
    } finally {
      holder.release();
    }
    await holder.done;
    expect(free).toBe(1);
    expect(isAccessEnded(await begin)).toBe(false);
  });
});
