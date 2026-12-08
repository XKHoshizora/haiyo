import { describe, expect, test } from "vitest";
import { postHeldSupplement } from "../src/errands/extension.ts";
import { isHalted, readErrand } from "../src/errands/store.ts";
import { disableAgent } from "../src/social/reports.ts";
import { api, type Actor } from "./helpers/actors.ts";
import { oneLife } from "./errands-one-life-harness.ts";

/**
 * A person card has one life — every caller closes through it (docs/design/2026-12-08-person-card-one-life.md §1, §10 task 3): the endings
 * from outside (an unfriending, a block, a bar; X paused, deleted, disabled) halt the card at once and close it through `closePerson`
 * (H1 — also an IDLE card and one with a held supplement); P's 不回答 closes for good (H2); A's 结束, P's reply finding the way lost, X's step
 * finding it lost, the hold's timer — each closes through the one close; past the deadline and before the sweep every act finds the card
 * closed. ⚠ (task 3): after a halt commits nothing posts — X's step admitted before the halt, whose run the halt did not reach, posts
 * nothing (`errandRefusal` reads R-open). Synthetic data.
 */
const h = oneLife({ tag: "ole" });
const { w } = h;
const db = w.db;

const finalsOf = async (id: string) => (await h.owedOf(id)).filter((o) => o.kind === "final");
const markedHalted = (id: string) => db.query("insert into errand_marks (key) values ($1)", [`errand-halted:${id}|unavailable|unreachable|target`]);
const cutFriendship = () => db.query("delete from friendships where (a_id = $1 and b_id = $2) or (a_id = $2 and b_id = $1)", [w.a.id, w.zhou.id]);

/** A supplement of A's at revision 1 held on the card (its text on A's card, its hold running), as the acceptance leaves it. */
async function heldSupplement(id: string, until = "now() + interval '10 seconds'"): Promise<void> {
  const seq = await h.ownSay(w.a.id, "跟小周说带上三脚架", `ole-sup-${id}`);
  const run = (await db.query<{ id: string }>(
    "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
    [w.x.own, w.x.id, w.a.id],
  )).rows[0]!.id;
  await db.query(
    "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id) values ($1, $2, array[$2::bigint], $3, 'extended', $4, 1, $5)",
    [w.x.own, seq, run, id, w.zhou.id],
  );
  await db.query(
    `insert into errand_extensions (errand_id, revision, call_seqs, state, held_text, held_run, hold_until) values ($1, 1, array[$2::bigint], 'passed', 't', $3, ${until})`,
    [id, seq, run],
  );
}

/** P has replied, X has answered, and P has said something more no report covers. */
async function talked(): Promise<{ id: string; s: string }> {
  const c = await h.openCard();
  await h.reply(c.id, c.s, "周六可以，几点？");
  expect(await h.runWith("上午九点在山脚见，可以吗？")).toBe(true);
  await h.reply(c.id, c.s, "好的，我带水");
  return c;
}

describe("H1: every ending from outside closes an open card at once — halted in its own transaction, closed through closePerson after it", () => {
  const OUTSIDE: Array<[string, () => Promise<{ status: number }>]> = [
    ["A unfriends P", () => api(w.app, w.a, "DELETE", `/api/friends/${w.zhou.id}`)],
    ["P unfriends A", () => api(w.app, w.zhou, "DELETE", `/api/friends/${w.a.id}`)],
    ["A blocks P", () => api(w.app, w.a, "PUT", `/api/blocks/${w.zhou.id}`)],
    ["P blocks X", () => api(w.app, w.zhou, "PUT", `/api/blocks/${w.x.id}`)],
    ["P stops A (a bar)", () => api(w.app, w.zhou, "PUT", `/api/bars/${w.a.id}`)],
  ];
  test.each(OUTSIDE)("%s after X answered and P said more: unreachable (A reads 联系不上), one final, the card closed for P", async (_name, act) => {
    const { id, s } = await talked();
    expect((await act()).status).toBeLessThan(300);
    await h.idle();
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable", end_side: "target" });
    expect(await h.linesOf(id)).toEqual(["unreachable"]);
    expect((await finalsOf(id)).length).toBe(1);
    expect(await isHalted(db, id)).toBe(false);
    expect((await h.send(id, s, "还在吗")).status).toBe(409);
  });

  test("X paused, its card idle (nothing owed, no run): closed on X's side — unavailable (paused), A reads unavailable_self, no final", async () => {
    const { id } = await h.openCard();
    expect(await h.queuedOf(id)).toEqual([]);
    expect((await api(w.app, w.a, "POST", `/api/agents/${w.x.id}/pause`, {})).status).toBe(200);
    await h.idle();
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "paused", end_side: "initiator" });
    expect(await h.linesOf(id)).toEqual(["unavailable_self"]);
    expect(await finalsOf(id)).toEqual([]);
  });

  test("X deleted with a held supplement: closed deleted, the supplement removed and told once", async () => {
    const { id } = await h.openCard();
    await heldSupplement(id);
    expect((await api(w.app, w.a, "DELETE", `/api/agents/${w.x.id}`)).status).toBe(200);
    await h.idle();
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "deleted", end_side: "initiator" });
    expect((await h.linesOf(id)).sort()).toEqual(["supplement_unsent", "unavailable_self"]);
    expect((await db.query("select 1 from errand_extensions where errand_id = $1", [id])).rowCount).toBe(0);
  });

  test("X disabled by the operator (no hub, no AfterCommit): halted at once — P's reply refused — and closed by the sweep on X's side", async () => {
    const { id, s } = await h.openCard();
    const handle = (await db.query<{ h: string }>("select o.handle::text || '.' || p.handle::text as h from principals p join principals o on o.id = p.owner_id where p.id = $1", [w.x.id])).rows[0]!.h;
    expect(await db.tx((t) => disableAgent(t, handle))).not.toBeNull();
    expect(await isHalted(db, id)).toBe(true);
    expect((await h.send(id, s, "周六可以")).status).toBe(409);
    await h.sweepNow();
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "declined", end_side: "initiator" });
    expect(await h.linesOf(id)).toEqual(["unavailable_self"]);
  });
});

describe("H2: P's 不回答 closes the card for good", () => {
  test("after P replied: declined by P, A reads ended_other (never 「没有回答」), one final; P's next reply, a second 不回答 and A's 结束 all find it closed", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    expect(await h.decline(id)).toBe(200);
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "declined", end_cause: "declined", end_side: "target" });
    expect(await h.linesOf(id)).toEqual(["ended_other"]);
    expect((await finalsOf(id)).length).toBe(1);
    expect((await h.send(id, s, "还是说一下")).status).toBe(409);
    expect(await h.decline(id)).toBe(409);
    expect(await h.end(id)).toBe(404);
    expect((await h.errandRow(id)).state).toBe("ended");
  });

  test("never replied: A reads declined_by_person, no final", async () => {
    const { id } = await h.openCard();
    expect(await h.decline(id)).toBe(200);
    expect(await h.linesOf(id)).toEqual(["declined_by_person"]);
    expect(await finalsOf(id)).toEqual([]);
  });
});

describe("each close from each caller goes through closePerson", () => {
  test("A's 结束 with P's words unreported and a held supplement: cancelled by A, both lines, one final queued", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    await heldSupplement(id);
    expect(await h.end(id)).toBe(200);
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "cancelled" });
    expect((await h.linesOf(id)).sort()).toEqual(["ended_self", "supplement_unsent"]);
    expect((await finalsOf(id)).length).toBe(1);
    expect((await h.runsOf(id)).filter((r) => r.report === "final").map((r) => r.status)).toEqual(["queued"]);
  });

  test("P's reply finding P's way lost (no ending told the card): 409, and the card closed unreachable after the rollback, its final owed", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    await cutFriendship();
    expect((await h.send(id, s, "还在吗")).status).toBe(409);
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable", end_side: "target" });
    expect(await h.linesOf(id)).toEqual(["unreachable"]);
    expect((await finalsOf(id)).length).toBe(1);
  });

  test("X's step finding P's way lost at its admission: nothing posted, the card closed unreachable, its final owed", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    const before = (await h.xPosts(s)).length;
    await cutFriendship();
    // (Refused at its admission: no model call is made — none is scripted.)
    expect(await w.app.agentWorker.runOnce()).toBe(true);
    await h.idle();
    expect(w.gateway.calls).toHaveLength(0);
    expect((await h.xPosts(s)).length).toBe(before);
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_cause: "unreachable" });
    expect((await finalsOf(id)).length).toBe(1);
  });

  test("the hold's timer past the deadline: nothing posted, the card closed by its deadline (no_reply), the supplement told", async () => {
    const { id, s } = await h.openCard();
    await heldSupplement(id, "now() - interval '1 second'");
    await h.age(id, h.lifetimeMs() + 60_000);
    const before = (await h.xPosts(s)).length;
    // One clock: the hold's deadline was written on PostgreSQL's, so the timer is given that deadline itself — due, never `early` by
    // how far the database host's clock runs ahead of this process's — and the card, aged a minute past its lifetime on that same
    // clock, is past it then too.
    const due = (await db.query<{ at: Date }>("select hold_until as at from errand_extensions where errand_id = $1", [id])).rows[0]!.at.getTime();
    expect(await postHeldSupplement(h.postDeps(due), (await readErrand(db, id))!)).toBe("unavailable");
    expect((await h.xPosts(s)).length).toBe(before);
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", end_cause: "no_reply" });
    expect((await h.linesOf(id)).sort()).toEqual(["no_reply", "supplement_unsent"]);
  });
});

describe("past the deadline and before the sweep, every act finds the card closed — and closes it by its deadline", () => {
  const pastIt = async () => {
    const c = await h.openCard();
    await h.reply(c.id, c.s, "周六可以，几点？");
    expect(await h.runWith("上午九点见")).toBe(true);
    await h.age(c.id, h.lifetimeMs() + 60_000);
    return c;
  };
  const closedByDeadline = async (id: string) => {
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", end_cause: null });
    // (P replied: no line — what reaches A is X's final, the card reads 已办完.)
    expect(await h.linesOf(id)).toEqual([]);
  };

  test("P's reply: 409, closed by the deadline", async () => {
    const { id, s } = await pastIt();
    expect((await h.send(id, s, "还在吗")).status).toBe(409);
    await closedByDeadline(id);
  });

  test("A's 结束: answered as done (review #7: the card IS closed, no error to A), closed by the deadline (never cancelled)", async () => {
    const { id } = await pastIt();
    expect(await h.end(id)).toBe(200);
    await closedByDeadline(id);
    // (Closed now: a second 结束 finds nothing to close.)
    expect(await h.end(id)).toBe(404);
  });

  test("P's 不回答: refused, closed by the deadline", async () => {
    const { id } = await pastIt();
    expect(await h.decline(id)).toBe(409);
    await closedByDeadline(id);
  });

  test("a card P never answered: P's late reply refused; closed no_reply, A reads no_reply", async () => {
    const { id, s } = await h.openCard();
    await h.age(id, h.lifetimeMs() + 60_000);
    expect((await h.send(id, s, "抱歉才看到")).status).toBe(409);
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", end_cause: "no_reply" });
    expect(await h.linesOf(id)).toEqual(["no_reply"]);
  });
});

describe("⚠ after a halt commits nothing posts (task 3's silent mistake)", () => {
  test("X's step admitted BEFORE the halt, its run not reached by it (the mark alone): its post is refused under the post's locks — no word of X's reaches P", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    const before = (await h.xPosts(s)).length;
    const hold = w.gateway.hang();
    const running = w.app.agentWorker.runOnce();
    await hold.reached;
    await markedHalted(id);
    hold.release("上午九点在山脚见");
    await running;
    await h.idle();
    expect((await h.xPosts(s)).length).toBe(before);
    expect((await h.runsOf(id)).filter((r) => r.step === "step").map((r) => r.status)).not.toContain("done");
    // The halt's own close then comes from the sweep (as after a crash between the two commits): unreachable, the final owed.
    await h.sweepNow();
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_cause: "unreachable" });
    expect((await finalsOf(id)).length).toBe(1);
  });

  test("the real halt (P unfriends A) while X's step is being written: nothing posted, the card closed unreachable, one final", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    const before = (await h.xPosts(s)).length;
    const hold = w.gateway.hang();
    const running = w.app.agentWorker.runOnce();
    await hold.reached;
    expect((await api(w.app, w.zhou as Actor, "DELETE", `/api/friends/${w.a.id}`)).status).toBe(200);
    hold.release("上午九点在山脚见");
    await running;
    await h.idle();
    expect((await h.xPosts(s)).length).toBe(before);
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_cause: "unreachable" });
    expect((await finalsOf(id)).length).toBe(1);
  });
});
