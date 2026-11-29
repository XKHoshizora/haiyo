import { describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { queueTurn } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Errands, integration part 3, item 2, the run paths: Y's answer refused by `reach` at its begin (port-impl.ts `errandAdmits`) or at its
 * post (conversation.ts `errandRefusal`) ends the errand `declined` with the side of whoever closed the way — B's stop → `target` (A reads
 * `unavailable`), A's own stop → no side (A reads `declined`). (X's report's post, port-impl.ts `postReport`, uses the same `endClosed`.)
 */
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true }) }, { social: { enabled: true } }), agentWorker: false });
const config = () => ({ ...app.deps.config, errands: { ...app.deps.config.errands, enabled: true }, social: { ...app.deps.config.social, enabled: true } });
const log = { info: () => {}, warn: () => {}, error: () => {} };
const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok" };

function rig() {
  const c = config();
  const gateway = scriptedGateway();
  const { db: pool, blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db: pool, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
  return { worker, gateway };
}

async function answerDue(a: Actor, b: Actor): Promise<SeededErrand> {
  const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[s.x, s.y]]);
  await db.tx(async (t) => {
    await lockConversation(t, s.s!);
    await insertMessage(t, s.s!, s.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${s.errand.id}:opening`);
  });
  await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [s.errand.id]);
  await db.tx((t) => queueTurn(t, s.errand.id, "target", "answer"));
  return s;
}
const stored = async (s: SeededErrand) => (await db.query("select state, end_reason, end_side from errands where id = $1", [s.errand.id])).rows[0];
const stop = (setter: Actor, other: Actor) => db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [setter.id, other.id]);

describe("item 2, the run paths: whose stop closed the way decides the side", () => {
  for (const [who, expected] of [
    ["B", "target"],
    ["A", null],
  ] as const) {
    it(`at Y's begin: ${who}'s stop → declined, end side ${expected}`, async () => {
      const { worker, gateway } = rig();
      const a = await signUp(app, `Ba${who}`);
      const b = await signUp(app, `Bb${who}`);
      const s = await answerDue(a, b);
      await (who === "B" ? stop(b, a) : stop(a, b));
      gateway.reply("周六可以。");
      await worker.runOnce();
      expect(await stored(s)).toEqual({ state: "ended", end_reason: "declined", end_side: expected });
    });

    it(`at Y's post: ${who}'s stop while Y wrote → declined, end side ${expected}`, async () => {
      const { worker, gateway } = rig();
      const a = await signUp(app, `Pa${who}`);
      const b = await signUp(app, `Pb${who}`);
      const s = await answerDue(a, b);
      const held = gateway.hang();
      const running = worker.runOnce();
      await held.reached;
      await (who === "B" ? stop(b, a) : stop(a, b));
      held.release("周六可以。");
      await running;
      expect(await stored(s)).toEqual({ state: "ended", end_reason: "declined", end_side: expected });
    });
  }
});
