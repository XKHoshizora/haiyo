import { describe, expect, test } from "vitest";
import { personCloseSql } from "../src/errands/store.ts";
import { oneLife } from "./errands-one-life-harness.ts";

/**
 * A person card has one life — the fuse (docs/design/2026-12-08-person-card-one-life.md §3 "The fuse", §10 task 4), with
 * `ERRANDS.turnsPerSide` 2 to reach it quickly (the code path is the one at 20). `initiator_fuse` counts X's POSTS to P after the opening
 * (a step's answer, a posted supplement); `target_fuse` counts the steps P causes — + 1 only where P's reply INSERTS the step while no step
 * run of the errand is queued or running. The opening, A's words and an interim count nothing. Either side at the cap → closed `fuse_turns`
 * in the transaction that reached it. B3 (the cap really closes; a burst counted once; replies while X writes counted once; the opening
 * and A's words nothing), H3 (the deadline after an answer: no line, `answered`), H4 (the sweep leaves an idle open card; X's lost step
 * requeued once, then closed). ⚠ MONEY: the counters asserted after every act. Synthetic data.
 */
const h = oneLife({ tag: "olf", turnsPerSide: 2 });
const { w } = h;
const db = w.db;

const counters = async (id: string) => {
  const r = await h.errandRow(id);
  return { it: r.initiator_turns, if: r.initiator_fuse, tt: r.target_turns, tf: r.target_fuse };
};
const finalsOf = async (id: string) => (await h.owedOf(id)).filter((o) => o.kind === "final");
const closeOf = async (id: string) => (await db.query<{ c: string | null }>(`select ${personCloseSql("e")} as c from errands e where e.id = $1`, [id])).rows[0]!.c;

describe("B3: the turns' fuse closes the card — and counts only what it says", () => {
  test("the opening and A's words count nothing; P's burst before X starts is ONE step, counted once", async () => {
    const { id, s } = await h.openCard();
    expect(await counters(id)).toEqual({ it: 0, if: 0, tt: 0, tf: 0 });
    expect(await h.aSend(s, "小周，周六天气不错")).toBe(201);
    expect(await counters(id)).toEqual({ it: 0, if: 0, tt: 0, tf: 0 });
    await h.reply(id, s, "好啊");
    expect(await counters(id)).toEqual({ it: 0, if: 0, tt: 1, tf: 1 });
    await h.reply(id, s, "几点");
    await h.reply(id, s, "在哪");
    expect(await counters(id)).toEqual({ it: 0, if: 0, tt: 1, tf: 1 });
    expect((await h.queuedOf(id)).filter((r) => r.step === "step")).toHaveLength(1);
  });

  test("ten replies while X's step is being written count nothing (X answers them once more, free)", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "好啊");
    expect(await counters(id)).toEqual({ it: 0, if: 0, tt: 1, tf: 1 });
    const hold = w.gateway.hang();
    const running = w.app.agentWorker.runOnce();
    await hold.reached;
    for (let i = 0; i < 10; i++) {
      await h.reply(id, s, `第${i}句`);
      expect(await counters(id)).toEqual({ it: 0, if: 0, tt: 1, tf: 1 });
    }
    // (One step owed for them all — what X answers once its running step ends; never counted: P's step was counted once.)
    expect((await h.owedOf(id)).filter((o) => o.kind === "step")).toHaveLength(1);
    hold.release("上午九点见");
    await running;
    await h.idle();
    expect((await counters(id)).tf).toBe(1);
    expect((await h.errandRow(id)).state).toBe("open");
  });

  test("P at the cap: P's cap-making reply is stored (201) and closes the card fuse_turns — X does not answer it; P's next reply is errand_closed", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "好啊");
    expect(await h.runWith("上午九点见，可以吗？")).toBe(true);
    expect(await counters(id)).toEqual({ it: 1, if: 1, tt: 1, tf: 1 });
    const posts = (await h.xPosts(s)).length;
    expect((await h.send(id, s, "可以，我带水")).status).toBe(201);
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", fuse: "turns" });
    expect((await counters(id)).tf).toBe(2);
    expect(await h.linesOf(id)).toEqual(["fuse_turns"]);
    expect(await closeOf(id)).toBe("fuse_turns");
    expect((await finalsOf(id)).length).toBe(1);
    expect((await h.runsOf(id)).filter((r) => r.step === "step" && r.status === "queued")).toEqual([]);
    expect((await h.send(id, s, "还有一件事")).status).toBe(409);
    expect((await h.xPosts(s)).length).toBe(posts);
  });

  test("X at the cap: the post that reaches it stands and closes the card fuse_turns in its own commit; P's next reply is errand_closed", async () => {
    const { id, s } = await h.openCard();
    await db.query("update errands set initiator_turns = 1, initiator_fuse = 1 where id = $1", [id]);
    await h.reply(id, s, "好啊");
    const posts = (await h.xPosts(s)).length;
    expect(await h.runWith("上午九点见，可以吗？")).toBe(true);
    expect((await h.xPosts(s)).length).toBe(posts + 1);
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", fuse: "turns" });
    expect((await counters(id)).if).toBe(2);
    expect(await h.linesOf(id)).toEqual(["fuse_turns"]);
    expect((await finalsOf(id)).length).toBe(1);
    expect((await h.send(id, s, "好的")).status).toBe(409);
  });
});

describe("⚠ MONEY: target_fuse rises only on the step's insertion", () => {
  test("a step OWED and not yet queued (X busy in S): P's further replies insert nothing and count nothing", async () => {
    const { id, s } = await h.openCard();
    // X busy in S with an ordinary run: the step is owed and left for that run's end.
    await db.query(
      "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, started_at) values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', now())",
      [s, w.x.id, w.a.id],
    );
    await h.reply(id, s, "好啊");
    expect(await counters(id)).toEqual({ it: 0, if: 0, tt: 1, tf: 1 });
    expect((await h.owedOf(id)).map((o) => o.kind)).toEqual(["step"]);
    expect(await h.queuedOf(id)).toEqual([]);
    await h.reply(id, s, "几点");
    await h.reply(id, s, "在哪");
    expect(await counters(id)).toEqual({ it: 0, if: 0, tt: 1, tf: 1 });
    expect((await h.errandRow(id)).state).toBe("open");
    await db.query("update agent_runs set status = 'done', finished_at = now() where conversation_id = $1 and errand_id is null", [s]);
  });
});

describe("H3: the deadline after an answer is the card's normal end", () => {
  test("P replied, X answered, the deadline passes: the sweep closes it expired — no line, A reads answered (已办完), one final", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "好啊，几点？");
    expect(await h.runWith("上午九点见")).toBe(true);
    await h.age(id, h.lifetimeMs() + 60_000);
    await h.sweepNow();
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", end_cause: null, fuse: null });
    expect(await h.linesOf(id)).toEqual([]);
    expect(await closeOf(id)).toBe("answered");
    expect((await finalsOf(id)).length).toBe(1);
  });
});

describe("H4: the sweep and an idle open card", () => {
  test("an open card waiting for P (X answered, nothing owed, no run): the sweep leaves it open, its counters as they were", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "好啊，几点？");
    expect(await h.runWith("上午九点见")).toBe(true);
    const before = await counters(id);
    await h.sweepNow();
    await h.sweepNow();
    expect((await h.errandRow(id)).state).toBe("open");
    expect(await counters(id)).toEqual(before);
  });

  test("X's lost step: requeued once by the sweep, then closed on X's side (lost) through the one close — its final owed", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "好啊，几点？");
    const lose = () => db.query("update agent_runs set status = 'failed', error = 'lost', finished_at = now() where errand_id = $1 and status = 'queued'", [id]);
    await lose();
    await h.sweepNow();
    expect((await h.errandRow(id)).state).toBe("open");
    expect((await h.queuedOf(id)).filter((r) => r.step === "step")).toHaveLength(1);
    expect((await counters(id)).tf).toBe(1);
    await lose();
    await h.sweepNow();
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "lost", end_side: "initiator" });
    expect(await h.linesOf(id)).toEqual(["unavailable_self"]);
    expect((await finalsOf(id)).length).toBe(1);
  });
});
