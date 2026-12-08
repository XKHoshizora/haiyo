import { describe, expect, test } from "vitest";
import { oneLife } from "./errands-one-life-harness.ts";

/**
 * ONELIFE-4 (hardening before the trial, money; hardening.md "One life review 2026-12-07"): the person card's bound — "one step per counted
 * reply (plus one free regeneration when P writes again while X writes)" (docs/design/2026-12-08-person-card-one-life.md §3) — whatever
 * the timing of P's messages against X's step runs. The invariant every test asserts after its acts: the step runs of the card (any
 * status) are at most twice `target_fuse` — each counted step's run and its one free regeneration — so what P can make A pay for is
 * bounded by `ERRANDS.turnsPerSide` (3 here, to reach it quickly). Synthetic data.
 */
const h = oneLife({ tag: "olm", turnsPerSide: 3 });
const { w } = h;
const db = w.db;

const counters = async (id: string) => {
  const r = await h.errandRow(id);
  return { if: r.initiator_fuse as number, tf: r.target_fuse as number };
};
const stepRuns = async (id: string) => (await h.runsOf(id)).filter((r) => r.step === "step");
/** The money bound: every step run is a counted step's or its one free regeneration. */
const bounded = async (id: string) => {
  const runs = (await stepRuns(id)).length;
  const { tf } = await counters(id);
  expect(runs).toBeLessThanOrEqual(2 * tf);
  return { runs, tf };
};
/** What a test leaves queued is not the next test's to run. */
const dropQueued = (id: string) => db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [id]);
/** X's queued step run is claimed and its model call held; P writes `text` meanwhile; the call then answers. */
async function writeWhileX(id: string, s: string, text: string): Promise<void> {
  const hold = w.gateway.hang();
  const running = w.app.agentWorker.runOnce();
  await hold.reached;
  await h.reply(id, s, text);
  hold.release("上午九点见，可以吗？");
  await running;
  await h.idle();
}
type Method = (...a: unknown[]) => Promise<unknown>;
/** The port's `name` replaced for one act by `wrap` of the original (the worker calls the port's methods on that same object). */
async function patched(name: "post" | "begin", wrap: (original: Method) => Method, act: () => Promise<void>): Promise<void> {
  const port = w.app.agentPort as unknown as Record<string, unknown>;
  const original = (port[name] as Method).bind(w.app.agentPort);
  port[name] = wrap(original);
  try {
    await act();
  } finally {
    delete port[name];
  }
}

describe("ONELIFE-4: P's messages while X writes buy no run beyond the one free regeneration", () => {
  test("the regeneration refused again (an even chain): the step P's newer words left owed is counted — the sweep's run of it is paid for; at the cap the card closes fuse_turns, X answering nothing", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "好啊");
    expect(await counters(id)).toEqual({ if: 0, tf: 1 });
    // X's first attempt; P writes again → refused at its post, regenerated once, free.
    await writeWhileX(id, s, "几点？");
    expect(await counters(id)).toEqual({ if: 0, tf: 1 });
    expect((await h.queuedOf(id)).filter((r) => r.step === "step")).toHaveLength(1);
    await bounded(id);
    // The regeneration; P writes again → refused again: no free run is left, so what P's words owe is a step of P's, counted.
    await writeWhileX(id, s, "在哪？");
    expect(await counters(id)).toEqual({ if: 0, tf: 2 });
    expect((await h.owedOf(id)).map((o) => o.kind)).toEqual(["step"]);
    expect(await h.queuedOf(id)).toEqual([]);
    // Whoever takes it (here the sweep) runs a step that was paid for.
    await h.sweepNow();
    expect((await h.queuedOf(id)).filter((r) => r.step === "step")).toHaveLength(1);
    expect(await bounded(id)).toEqual({ runs: 3, tf: 2 });
    // That attempt has its own one free regeneration …
    await writeWhileX(id, s, "带水吗？");
    expect(await bounded(id)).toEqual({ runs: 4, tf: 2 });
    // … and the one after it is P's third step: the cap — closed in that run's end, X answers nothing, A gets the final.
    const before = (await h.xPosts(s)).length;
    await writeWhileX(id, s, "好的");
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", fuse: "turns" });
    expect((await counters(id)).tf).toBe(3);
    expect(await h.linesOf(id)).toEqual(["fuse_turns"]);
    expect((await h.owedOf(id)).filter((o) => o.kind === "final")).toHaveLength(1);
    expect((await stepRuns(id)).filter((r) => r.status === "queued")).toEqual([]);
    expect((await h.xPosts(s)).length).toBe(before);
    expect((await h.send(id, s, "还在吗")).status).toBe(409);
    await bounded(id);
    await dropQueued(id);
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
      async () => void expect(await h.runWith("上午九点见，可以吗？")).toBe(true),
    );
    expect(await counters(id)).toEqual({ if: 1, tf: 2 });
    expect((await h.queuedOf(id)).filter((r) => r.step === "step").map((r) => r.turn)).toEqual([2]);
    await bounded(id);
    await dropQueued(id);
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
