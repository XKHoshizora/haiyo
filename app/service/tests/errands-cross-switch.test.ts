import { describe, expect, test } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { deliverPending } from "../src/errands/deliver.ts";
import { oweFinals, oweTargetFinal, runEnded } from "../src/errands/engine.ts";
import { askerAdmissible } from "../src/errands/limits.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { oweds, settleErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * I3 step 4 review (2026-12-04), first bullet (hardening.md): with cross-owner errands switched off (`ERRANDS.crossOwner` false) after a
 * thread between two owners' Agents closed, Y's queued final was still admitted and posted — B's points spent on a feature the operator
 * turned off. The invariant: while `crossOwner` is off, nothing of a cross-owner errand that B pays for (Y's runs) is admitted or written
 * — at its admission and, for one admitted before the switch, at its report's post — and it is refused as any run whose switch is off is
 * (recorded, B told); X's own final (A's points, to A alone) still runs, as every closing owes it. Synthetic data.
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const LIFTED = { steps: true, extensions: true };
const LIFT20 = { built: LIFTED, turnsPerSide: 20, lifetimeHours: 72 };
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

const config = (o: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20, ...o },
});
const errandsDeps = (): ErrandsDeps => ({ ...errandsNotBuilt, runEnded, askerAdmissible, afterCommit: () => {} });

function rig(cfg: Config) {
  const gateway = scriptedGateway();
  const { blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db, config: cfg, blobs, realtime: app.realtime, conversations, reads, log, errands: errandsDeps(), built: LIFTED });
  const byHand = createAgentWorker({ port, models: gateway, runTimeoutMs: cfg.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: cfg.tools });
  const worker = {
    runOnce: async () => {
      const ran = await byHand.runOnce();
      if (ran) await deliverPending({ db, config: cfg, log });
      return ran;
    },
  };
  return { worker, gateway };
}

async function say(s: string, who: string, text: string, txn: string): Promise<number> {
  return db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });
}

type Thread = SeededErrand & { s: string; a: Actor; b: Actor };
let n = 0;
/** A settled thread between A's X and B's Y (fast, free-tier), Y's final owed and queued (`y`), or X's (`x`). */
async function settled(whose: "x" | "y"): Promise<Thread> {
  const tag = `cs${++n}x${Math.floor(Math.random() * 1e6)}`;
  const a = await signUp(app, `${tag}a`);
  const b = await signUp(app, `${tag}b`);
  const seeded = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  const s = seeded.s!;
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[seeded.x, seeded.y]]);
  await say(s, seeded.x, "你好，想商量一下周六的事。", `errand:${seeded.errand.id}:opening`);
  await say(s, seeded.y, "周六下午可以。", `${tag}-y`);
  await db.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2, next_side = null where id = $1", [seeded.errand.id]);
  await db.tx(async (t) => {
    await lockConversation(t, s);
    expect(await settleErrand(t, seeded.errand.id, 72)).toBe(true);
    const q = whose === "y" ? await oweTargetFinal(t, seeded.errand.id, LIFT20) : await oweFinals(t, seeded.errand.id, LIFT20);
    expect(q?.errand.step).toBe("final");
  });
  return { ...seeded, s, a, b };
}

const reportsOf = async (errandId: string) =>
  (await db.query<{ side: string; kind: string }>("select side, kind from errand_reports where errand_id = $1 order by side, n", [errandId])).rows;
const linesOf = async (t0: Thread) =>
  (await db.query<{ owner_id: string; code: string }>("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [t0.errand.id])).rows.map(
    (l) => [l.owner_id === t0.b.id ? "B" : "A", l.code],
  );
const runsOf = async (errandId: string) =>
  (await db.query<{ status: string; error: string | null; hold: string }>("select status, error, hold_micro::text as hold from agent_runs where errand_id = $1 and errand_step = 'report' order by created_at, id", [errandId])).rows;
const chargedTo = async (ownerId: string) =>
  BigInt((await db.query<{ n: string }>("select coalesce(sum(free_micro + balance_micro), 0)::text as n from usage_records where owner_id = $1", [ownerId])).rows[0]!.n);

describe("cross-owner errands switched off: B's points are not spent on them", () => {
  test("Y's final queued before the switch went off: refused at its admission — no call, nothing held or charged to B; refused and told (done_b)", async () => {
    const t0 = await settled("y");
    const r = rig(config({ crossOwner: false }));
    r.gateway.reply("不应发出");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    expect(await runsOf(t0.errand.id)).toEqual([{ status: "cancelled", error: "access_ended", hold: "0" }]);
    expect(await chargedTo(t0.b.id)).toBe(0n);
    expect(await reportsOf(t0.errand.id)).toEqual([]);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect(await linesOf(t0)).toEqual([["B", "done_b"]]);
    r.gateway.calls.splice(0);
  });

  test("the switch turned off while Y's final is being written: its post writes nothing, refused and told (done_b)", async () => {
    const t0 = await settled("y");
    const cfg = config();
    const r = rig(cfg);
    const hold = r.gateway.hang();
    const running = r.worker.runOnce();
    await hold.reached;
    cfg.errands = { ...cfg.errands, crossOwner: false };
    hold.release("Y的总结。");
    expect(await running).toBe(true);
    expect(await reportsOf(t0.errand.id)).toEqual([]);
    expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.error])).toEqual([["cancelled", "access_ended"]]);
    expect(await linesOf(t0)).toEqual([["B", "done_b"]]);
  });

  test("X's own final (A's points, written to A alone) still runs with the switch off, as every closing owes it", async () => {
    const t0 = await settled("x");
    const r = rig(config({ crossOwner: false }));
    r.gateway.reply("X的总结。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(1);
    expect(await reportsOf(t0.errand.id)).toEqual([{ side: "initiator", kind: "final" }]);
  });
});
