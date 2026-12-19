import { describe, expect, test } from "vitest";
import { postOpening } from "../src/errands/opening.ts";
import { HOLD, oneLife } from "./errands-one-life-harness.ts";

// Each burst that needs another model call spends one turn, even when the previous draft never posted.
const h = oneLife({ tag: "olm", turnsPerSide: 4 });
const { w } = h;
const db = w.db;

const counters = async (id: string) => {
  const r = await h.errandRow(id);
  return { if: r.initiator_fuse as number, tf: r.target_fuse as number };
};
const stepRuns = async (id: string) => (await h.runsOf(id)).filter((r) => r.step === "step");
const usage = { inputTokens: 100, outputTokens: 20 };
const charges = async (id: string, step: "step" | "extension" = "step") =>
  (await db.query<{ paid: number; micro: number }>(
    `select count(*)::int as paid, coalesce(sum(u.free_micro + u.balance_micro), 0)::int as micro
       from usage_records u join agent_runs r on r.id = u.run_id
      where r.errand_id = $1 and r.errand_step = $3 and u.owner_id = $2 and u.free_micro + u.balance_micro > 0`,
    [id, w.a.id, step],
  )).rows[0]!;
/** These runs are caused only by P's replies. A stale draft also uses A's points. */
const bounded = async (id: string) => {
  const runs = (await stepRuns(id)).length;
  const { tf } = await counters(id);
  expect(runs).toBeLessThanOrEqual(tf);
  return { runs, tf };
};
/** What a test leaves queued is not the next test's to run. */
const dropQueued = (id: string) => db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [id]);
async function runPaid(text: string): Promise<void> {
  w.gateway.reply(text, { usage });
  expect(await w.app.agentWorker.runOnce()).toBe(true);
  await h.idle();
}
/** P writes while X drafts a step or supplement. */
async function writeWhileX(id: string, s: string, text: string): Promise<void> {
  const hold = w.gateway.hang();
  const running = w.app.agentWorker.runOnce();
  await hold.reached;
  await h.reply(id, s, text);
  hold.release("上午九点见，可以吗？", { usage });
  await running;
  await h.idle();
}
type Method = (...a: unknown[]) => Promise<unknown>;
/** The port's `name` replaced for one act by `wrap` of the original (the worker calls the port's methods on that same object). */
async function patched(name: "post" | "begin" | "stepSnapshot", wrap: (original: Method) => Method, act: () => Promise<void>): Promise<void> {
  const port = w.app.agentPort as unknown as Record<string, unknown>;
  const original = (port[name] as Method).bind(w.app.agentPort);
  port[name] = wrap(original);
  try {
    await act();
  } finally {
    delete port[name];
  }
}

describe("ONELIFE-4: the fuse counts each step P's replies cause", () => {
  test("a reply between planning and admission leaves the lost step retry for a real failure", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "part-1-end");
    let plans = 0;
    await patched(
      "stepSnapshot",
      (snapshot) => async (...args) => {
        const plan = await snapshot(...args);
        if (++plans === 1) await h.reply(id, s, "part-2-end");
        return plan;
      },
      async () => {
        w.gateway.fail("provider_unavailable");
        expect(await w.app.agentWorker.runOnce()).toBe(true);
        await h.idle();
      },
    );
    expect(plans).toBe(2);
    expect(w.gateway.calls.length).toBe(1);
    const call = w.gateway.calls[0]!;
    expect(JSON.stringify([call.system, call.messages]).includes("part-2-end")).toBe(true);
    expect(await charges(id)).toEqual({ paid: 0, micro: 0 });
    expect(await counters(id)).toEqual({ if: 0, tf: 1 });
    expect(await h.errandRow(id)).toMatchObject({ state: "open" });
    expect((await stepRuns(id)).map((r) => r.status)).toEqual(["failed", "queued"]);
    await runPaid("好");
    expect(await charges(id)).toEqual({ paid: 1, micro: 140 });
    expect(await counters(id)).toEqual({ if: 1, tf: 1 });
    expect((await h.xPosts(s)).length).toBe(2);
    expect(await h.queuedOf(id)).toEqual([]);
    expect(await h.owedOf(id)).toEqual([]);
  });

  test("ten replies during one step buy one more counted step that reads all ten and answers once", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "好啊");
    const hold = w.gateway.hang();
    const running = w.app.agentWorker.runOnce();
    await hold.reached;
    const burst = Array.from({ length: 10 }, (_, i) => `part-${i}-end`);
    try {
      for (const part of burst) {
        await h.reply(id, s, part);
        expect(await counters(id)).toEqual({ if: 0, tf: 2 });
      }
      expect((await h.owedOf(id)).map((o) => o.kind)).toEqual(["step"]);
    } finally {
      hold.release("上午九点见", { usage });
      await running;
    }
    await h.idle();
    expect((await h.queuedOf(id)).map((r) => r.step)).toEqual(["step"]);
    expect(await h.xPosts(s)).toHaveLength(1);
    expect(await charges(id)).toEqual({ paid: 1, micro: 140 });
    await runPaid("下午两点见");
    await h.sweepNow();
    const call = w.gateway.calls.at(-1)!;
    const input = JSON.stringify([call.system, call.messages]);
    expect(burst.every((part) => input.includes(part))).toBe(true);
    expect(w.gateway.calls).toHaveLength(2);
    expect(await stepRuns(id)).toHaveLength(2);
    expect(await charges(id)).toEqual({ paid: 2, micro: 280 });
    expect(await h.xPosts(s)).toHaveLength(2);
    expect(await h.errandRow(id)).toMatchObject({ initiator_fuse: 1, target_turns: 2, target_fuse: 2 });
    expect(await h.queuedOf(id)).toEqual([]);
    expect(await h.owedOf(id)).toEqual([]);
  });

  test("after two stale drafts the sweep takes the counted step once and X answers without another message from P", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "好啊");
    await writeWhileX(id, s, "几点？");
    expect(await bounded(id)).toEqual({ runs: 2, tf: 2 });
    await writeWhileX(id, s, "在哪？");
    expect(await bounded(id)).toEqual({ runs: 2, tf: 3 });
    expect((await h.owedOf(id)).map((o) => o.kind)).toEqual(["step"]);
    expect(await h.queuedOf(id)).toEqual([]);
    expect((await h.sweepNow()).owed).toBe(1);
    expect((await h.sweepNow()).owed).toBe(0);
    expect(await bounded(id)).toEqual({ runs: 3, tf: 3 });
    await runPaid("上午九点见，可以吗？");
    expect(await charges(id)).toEqual({ paid: 3, micro: 420 });
    expect((await h.xPosts(s)).length).toBe(2);
    expect(await h.owedOf(id)).toEqual([]);
    expect(await h.queuedOf(id)).toEqual([]);
    expect(await counters(id)).toEqual({ if: 1, tf: 3 });

    // The next reply reaches the existing cap. There is no fourth step.
    await h.reply(id, s, "好的");
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", fuse: "turns" });
    expect(await bounded(id)).toEqual({ runs: 3, tf: 4 });
    expect(await h.linesOf(id)).toEqual(["fuse_turns"]);
    expect((await h.owedOf(id)).filter((o) => o.kind === "final")).toHaveLength(1);
    expect((await h.send(id, s, "还在吗")).status).toBe(409);
    await dropQueued(id);
  });

  test("replies during every draft reach the fuse even when X starts with a supplement", async () => {
    const { id, s } = await h.openCard();
    expect((await h.ask("跟小周说顺便带上三脚架")).state).toBe("extended");
    for (let i = 1; i <= 4; i++) {
      await h.sweepNow();
      expect(await h.queuedOf(id)).toHaveLength(1);
      await writeWhileX(id, s, `part-${i}-end`);
      expect(await counters(id)).toEqual({ if: 0, tf: i });
      expect(await charges(id, "extension")).toEqual({ paid: 1, micro: 140 });
      // The cap can abort the last call before it reports usage, so that charge is estimated.
      expect((await charges(id)).paid).toBe(i - 1);
    }
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", fuse: "turns" });
    await dropQueued(id);
  });

  test("each stale supplement yields to the counted step and is delivered after the replies stop", async () => {
    const { id, s } = await h.openCard();
    expect((await h.ask("跟小周说顺便带上三脚架")).state).toBe("extended");
    for (let i = 1; i <= 2; i++) {
      expect((await h.queuedOf(id)).map((r) => r.step)).toEqual(["extension"]);
      await writeWhileX(id, s, `part-${i}-end`);
      await h.sweepNow();
      expect((await h.queuedOf(id)).map((r) => r.step)).toEqual(["step"]);
      expect((await h.owedOf(id)).map((o) => o.kind)).toEqual(["extension"]);
      await runPaid("好的。");
      const { tf } = await counters(id);
      expect(tf).toBe(i);
      expect(await charges(id)).toEqual({ paid: tf, micro: 140 * tf });
      expect(await charges(id, "extension")).toEqual({ paid: tf, micro: 140 * tf });
    }
    await runPaid("记得带上三脚架。");
    expect(await postOpening(h.postDeps(Date.now() + (HOLD + 1) * 1000), id)).toBe("posted");
    await h.idle();
    expect(await charges(id, "extension")).toEqual({ paid: 3, micro: 420 });
    expect(await h.errandRow(id)).toMatchObject({ state: "open", revision: 1, initiator_fuse: 3, target_fuse: 2 });
    expect(await h.owedOf(id)).toEqual([]);
    expect(await h.queuedOf(id)).toEqual([]);
  });

  test("P's reply landing between X's post and the end of X's run is counted as any reply after X's answer: one step, paid for", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "好啊");
    await patched(
      "post",
      (post) => async (...a) => {
        const r = await post(...a);
        if (r === "posted") await h.reply(id, s, "那我带水");
        return r;
      },
      () => runPaid("上午九点见，可以吗？"),
    );
    expect(await counters(id)).toEqual({ if: 1, tf: 2 });
    expect((await h.queuedOf(id)).filter((r) => r.step === "step").map((r) => r.turn)).toEqual([2]);
    await bounded(id);
    expect(await charges(id)).toEqual({ paid: 1, micro: 140 });
    await runPaid("好的。");
    expect(await charges(id)).toEqual({ paid: 2, micro: 280 });
    expect(await h.queuedOf(id)).toEqual([]);
  });

  test("P's reply landing after X's run was claimed and before it read the thread: X's answer covers it — nothing more is owed or queued, and P's next reply is a step of its own", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "好啊");
    let sent = false;
    await patched(
      "begin",
      (begin) => async (...a) => {
        if (!sent) {
          sent = true;
          await h.reply(id, s, "几点都行");
        }
        return begin(...a);
      },
      async () => void expect(await h.runWith("上午九点见，可以吗？")).toBe(true),
    );
    expect((await h.xPosts(s)).filter((p) => p.tag === id)).toHaveLength(2);
    expect(await counters(id)).toEqual({ if: 1, tf: 1 });
    expect((await h.owedOf(id)).filter((o) => o.kind === "step")).toEqual([]);
    expect((await stepRuns(id)).filter((r) => r.status === "queued")).toEqual([]);
    await bounded(id);
    await h.reply(id, s, "好");
    expect(await counters(id)).toEqual({ if: 1, tf: 2 });
    await bounded(id);
    await dropQueued(id);
  });
});
