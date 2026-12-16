import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { triggerInSocial } from "../src/agents/runs.ts";
import type { Config } from "../src/config.ts";
import { lockConversation, lockForWrite } from "../src/conversations/store.ts";
import type { Built, QueueClamp } from "../src/errands/basis.ts";
import { deliver, summaryState } from "../src/errands/deliver.ts";
import { reportEnded, takeFinals } from "../src/errands/engine.ts";
import { stopByLimit } from "../src/errands/limits.ts";
import { addReport, endErrand, queueSummary, queueTurn, settleErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { refuseFinal, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, parked findings closed on the night of 2026-12-08 (lane errhard; hardening.md): the outbox's count and order of A's lines when
 * X's final is refused for A's points, the card's summary decision (and the press reading it), and the announcement of an owner's
 * message that both queued and cancelled a replacement. Lifted (milestone 2, as shipped).
 */
const LIFTED = { steps: true, extensions: true } as const satisfies Built;
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20, lifetimeHours: 72 };
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false, config: SOCIAL_ON, built: LIFTED });

const quiet = { info: () => {}, error: () => {}, debug: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;
const counting = (metrics: Array<Record<string, unknown>>) => ({ ...quiet, info: (o: Record<string, unknown>) => void metrics.push(o) }) as unknown as FastifyBaseLogger;
const config = (): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20 },
});

let a: Actor;
let b: Actor;
beforeEach(async () => {
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});

/** What `ownerId` was shown of errand `errandId`, in the order of their chat: a line's code, or `report`. */
const shownTo = async (errandId: string, ownerId: string) =>
  (
    await db.query<{ what: string }>(
      `select case when d.kind = 'report' then 'report' else d.code end as what
         from errand_deliveries d join messages m on m.id = d.message_id
        where d.errand_id = $1 and d.owner_id = $2 and d.kind in ('line', 'report') order by m.seq`,
      [errandId, ownerId],
    )
  ).rows.map((r) => r.what);

/** A cross-owner thread closed by `close` (settled, or ended by A's End) — both finals owed, X's queued — whose X's final run is returned. */
async function closed(close: "settled" | "provisional" | "ended"): Promise<SeededErrand & { s: string; xFinal: string }> {
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  const s = e.s!;
  await db.tx(async (t) => {
    await lockConversation(t, s);
    if (close !== "ended") expect(await settleErrand(t, e.errand.id, 72, { built: LIFTED, provisional: close === "provisional" })).toBe(true);
    else expect(await endErrand(t, e.errand.id, "cancelled", { by: a.id, built: LIFTED })).not.toBeNull();
    await takeFinals(t, e.errand.id, LIFT20);
  });
  const run = await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and agent_id = $2 and errand_report = 'final' and status = 'queued'", [e.errand.id, e.x]);
  expect(run.rowCount).toBe(1);
  return { ...e, s, xFinal: run.rows[0]!.id };
}

/** X's final run `run` (Y's with `side` target) refused at its admission for its owner's points, ended as the port ends it (engine.ts `reportEnded`, the money cause). */
async function refusedForPoints(e: SeededErrand & { s: string; xFinal: string }, side: "initiator" | "target" = "initiator"): Promise<void> {
  const run =
    side === "initiator"
      ? e.xFinal
      : (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and agent_id = $2 and errand_report = 'final' and status = 'queued'", [e.errand.id, e.y])).rows[0]!.id;
  await db.tx(async (t) => {
    await lockConversation(t, e.s);
    await t.query("update agent_runs set status = 'failed', error = 'no_quota', finished_at = now() where id = $1", [run]);
    const ran = { errandId: e.errand.id, step: "report" as const, report: "final" as const, side, turn: null, revision: 0, threadSeq: null, id: run };
    await reportEnded(t, ran, { status: "failed", error: "no_quota" }, LIFT20);
  });
}

describe("a thread settled with things open whose summary will not be written: no line says the summary has them (hardening 62, 94)", () => {
  test("X's final refused for A's points: A reads 先谈到这里，还有没定的 (`unsettled`), then points_self, then no_summary — never `provisional`; one ending counted", async () => {
    const e = await closed("provisional");
    await refusedForPoints(e);
    const metrics: Array<Record<string, unknown>> = [];
    await deliver({ db, log: counting(metrics), built: LIFTED }, e.errand.id);
    expect(await shownTo(e.errand.id, a.id)).toEqual(["unsettled", "points_self", "no_summary"]);
    expect(metrics.filter((m) => m.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "done" }]);
    const text = (await db.query<{ t: string }>("select m.body ->> 'text' as t from errand_deliveries d join messages m on m.id = d.message_id where d.errand_id = $1 and d.code = 'unsettled'", [e.errand.id])).rows[0]!.t;
    expect(text).toBe("先谈到这里，还有没定的。");
  });

  test("Y's final refused for its owner's points: B reads `unsettled_b`, then no_summary_b — never `provisional_b`", async () => {
    const e = await closed("provisional");
    await refusedForPoints(e, "target");
    await deliver({ db, log: quiet, built: LIFTED }, e.errand.id);
    expect(await shownTo(e.errand.id, b.id)).toEqual(["unsettled_b", "no_summary_b"]);
  });

  test("both finals refused otherwise (lost, a pause, an access ending): each owner reads the one closing line, without the summary", async () => {
    const e = await closed("provisional");
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [e.errand.id]);
    await refuseFinal(db, e.errand.id, ["initiator", "target"]);
    await deliver({ db, log: quiet, built: LIFTED }, e.errand.id);
    expect([await shownTo(e.errand.id, a.id), await shownTo(e.errand.id, b.id)]).toEqual([["unsettled"], ["unsettled_b"]]);
  });

  test("a summary written keeps the line that names it", async () => {
    const e = await closed("provisional");
    await db.tx((t) => addReport(t, { errandId: e.errand.id, side: "initiator", kind: "final", text: "（总结）", byObligation: true }));
    await deliver({ db, log: quiet, built: LIFTED }, e.errand.id);
    expect(await shownTo(e.errand.id, a.id)).toEqual(["report", "provisional"]);
  });
});

describe("flip review / I3 step 4: X's final refused for A's points", () => {
  test("a settled thread: A reads done, then points_self, then no_summary — and errand_ended is counted once, `done`", async () => {
    // (Several threads: the order of two lines of one moment must never be left to their random ids.)
    for (let i = 0; i < 4; i++) {
      const e = await closed("settled");
      await refusedForPoints(e);
      const metrics: Array<Record<string, unknown>> = [];
      await deliver({ db, log: counting(metrics), built: LIFTED }, e.errand.id);
      expect(await shownTo(e.errand.id, a.id)).toEqual(["done", "points_self", "no_summary"]);
      expect(metrics.filter((m) => m.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "done" }]);
    }
  });

  test("an ended thread (A's End): its own ending line first, no_summary after points_self, errand_ended counted once with the errand's reason", async () => {
    for (let i = 0; i < 2; i++) {
      const e = await closed("ended");
      await refusedForPoints(e);
      const metrics: Array<Record<string, unknown>> = [];
      await deliver({ db, log: counting(metrics), built: LIFTED }, e.errand.id);
      const shown = await shownTo(e.errand.id, a.id);
      expect(shown.slice(-2)).toEqual(["points_self", "no_summary"]);
      expect(shown.length).toBe(3);
      expect(metrics.filter((m) => m.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "cancelled" }]);
    }
  });
});

describe("S6 #5 (evidence: no longer reachable)", () => {
  test("a points stop whose X's final is written after the outbox's cleanup ran: A reads the report and points_self — no second ending `done`, one count", async () => {
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      expect(await stopByLimit(t, e.errand.id, "points", LIFTED)).not.toBeNull();
    });
    // The outbox runs (its cleanup first) while X's final is still to come: A's closing line is held.
    await deliver({ db, log: quiet, built: LIFTED }, e.errand.id);
    expect(await shownTo(e.errand.id, a.id)).toEqual([]);
    // X's final written as its post writes it once reports go by obligation (port-impl.ts `postReport`): A's closing line is there, so no `done`.
    await db.tx((t) => addReport(t, { errandId: e.errand.id, side: "initiator", kind: "final", text: "（总结）", byObligation: true }));
    const metrics: Array<Record<string, unknown>> = [];
    await deliver({ db, log: counting(metrics), built: LIFTED }, e.errand.id);
    expect(await shownTo(e.errand.id, a.id)).toEqual(["report", "points_self"]);
    expect(metrics.filter((m) => m.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "unavailable" }]);
  });
});

describe("I3 step 3 review: the summary the card shows is the one decision the press reads", () => {
  test("an automatic final queued or running shows `running`; merely owed (no run) shows nothing", async () => {
    const e = await closed("settled");
    expect(await summaryState(db, e.errand.id, "initiator")).toBe("running");
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [e.xFinal]);
    expect(await summaryState(db, e.errand.id, "initiator")).toBe("running");
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [e.xFinal]);
    expect(await summaryState(db, e.errand.id, "initiator")).toBeNull();
  });

  test("a refused final of a thread with no frozen endpoint (settled before migration 082): no button, and the press queues nothing", async () => {
    const e = await seedErrand(app, { a, b, state: "done" });
    expect(e.errand.endSeq).toBeNull();
    await refuseFinal(db, e.errand.id, ["initiator"], { create: true });
    expect(await summaryState(db, e.errand.id, "initiator")).toBeNull();
    expect(
      await db.tx(async (t) => {
        await lockConversation(t, e.s!);
        return queueSummary(t, e.errand.id, "initiator");
      }),
    ).toBeNull();
    // The same refusal with the endpoint frozen: the button, and the press queues the owner's run.
    await db.query("update errands set end_seq = 0 where id = $1", [e.errand.id]);
    expect(await summaryState(db, e.errand.id, "initiator")).toBe("refused");
    expect(
      await db.tx(async (t) => {
        await lockConversation(t, e.s!);
        return queueSummary(t, e.errand.id, "initiator");
      }),
    ).not.toBeNull();
    expect(await summaryState(db, e.errand.id, "initiator")).toBe("running");
  });
});

describe("errm2 R4: an owner's message announces only the net result", () => {
  test("one owner of both Agents speaks at turn 19 with Y's answer queued: the replacement the interjection queued and the fuse cancelled is announced once, cancelled", async () => {
    const e = await seedErrand(app, { a, state: "open", nextSide: "target" });
    const s = e.s!;
    await db.query("update errands set initiator_turns = 19, initiator_fuse = 19, target_turns = 18, target_fuse = 18, thread_seq = 37, next_side = 'target' where id = $1", [e.errand.id]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, s);
      return queueTurn(t, e.errand.id, "target", "answer", LIFT20);
    });
    if (q === "deferred") throw new Error("Y's answer not queued");
    const triggered = await db.tx(async (t) => {
      const lock = await lockForWrite(t, s, a.id);
      const message = await insertMessage(t, s, a.id, "text", { text: "就这样吧。" }, "erh-r4-a");
      return triggerInSocial(t, lock, message, config(), LIFTED);
    });
    const e2 = (await db.query<{ state: string; fuse: string | null }>("select state, fuse from errands where id = $1", [e.errand.id])).rows[0]!;
    expect(e2).toEqual({ state: "done", fuse: "turns" });
    const ids = triggered.runs.map((r) => r.run.id);
    expect(new Set(ids).size).toBe(ids.length);
    const steps = await db.query<{ id: string; step: string; status: string }>("select id, errand_step as step, status from agent_runs where id = any($1::uuid[])", [ids]);
    const stepOf = new Map(steps.rows.map((r) => [r.id, r.step]));
    expect(triggered.runs.map((r) => [r.run.id === q.run.id ? "original" : stepOf.get(r.run.id), r.run.status])).toEqual([
      ["original", "cancelled"],
      ["answer", "cancelled"],
      ["report", "queued"],
    ]);
  });
});
