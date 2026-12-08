import { describe, expect, it } from "vitest";
import { AppError } from "../src/errors.ts";
import { admitRun } from "../src/metering/admit.ts";
import { api, signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { ESTIMATE, METER_ENV, meteredAgent, runningRun } from "./helpers/metering.ts";

/**
 * Security review S2, finding 2 (security-S2-money.md): a persona draft that did not fit beside the owner's other running calls was
 * "promised what fits, the rest over" even when another run held all the room — promised nothing, its whole cost forgiven, the day's
 * allowance never used up. The invariant: a draft takes more than the pots cover only as a reply does — alone on its pots; beside a
 * call that holds the room it is answered 503 `busy` at once (its owner waits at the page: it never waits). On the meter models (3 free
 * points a day; a call at `ESTIMATE` holds 2 points, one at 30 000 input tokens 4). Synthetic data.
 */
const { app, db } = useApp({ env: METER_ENV });
const FREE = { source: "site", id: "meter_free" } as const;
let n = 0;
const tag = () => `s2d${++n}x${Math.floor(Math.random() * 1e6)}`;

/** An owner whose free-tier reply runs alone holding all 3 points of the day's allowance (promised 3, over 1). */
async function anchored() {
  const owner = await signUp(app, tag());
  const agent = await meteredAgent(app, db, owner, FREE);
  const reply = await runningRun(db, owner.id, agent);
  expect(await db.tx((t) => admitRun(t, app.deps.config, reply, owner.id, agent.resolved, 30_000, new Date()))).toMatchObject({ holdMicro: 4_000_000n, overMicro: 1_000_000n });
  return { owner, agent, reply };
}

describe("a persona draft takes more than the pots cover only alone", () => {
  it("beside a reply that holds all the room: 503 busy, nothing held — never promised nothing and forgiven whole", async () => {
    const { owner, agent } = await anchored();
    const draft = await runningRun(db, owner.id);
    const refused = await db.tx((t) => admitRun(t, app.deps.config, draft, owner.id, agent.resolved, ESTIMATE, new Date())).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(AppError);
    expect(refused).toMatchObject({ status: 503, code: "busy" });
    expect((await db.query("select hold_micro::text as hold, source from agent_runs where id = $1", [draft])).rows[0]).toEqual({ hold: "0", source: null });
  });

  it("through the route: POST /api/agents/draft-persona beside such a reply → 503 busy, nothing recorded, no call", async () => {
    const { owner } = await anchored();
    const res = await api(app, owner, "POST", "/api/agents/draft-persona", { name: "草稿", model: FREE });
    expect([res.status, res.json.error]).toEqual([503, "busy"]);
    expect((await db.query("select count(*)::int as n from agent_runs where owner_id = $1 and purpose = 'draft'", [owner.id])).rows[0].n).toBe(0);
  });

  it("alone on its pots: it still starts whatever its hold — promised what fits, the rest over", async () => {
    const owner = await signUp(app, tag());
    const agent = await meteredAgent(app, db, owner, FREE);
    const draft = await runningRun(db, owner.id);
    expect(await db.tx((t) => admitRun(t, app.deps.config, draft, owner.id, agent.resolved, 30_000, new Date()))).toEqual({ chargeTo: "free", holdMicro: 4_000_000n, overMicro: 1_000_000n });
  });
});
