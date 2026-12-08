import { describe, expect, it } from "vitest";
import { admitRun, HeldBack, type Admission } from "../src/metering/admit.ts";
import { OthersLimit, othersUseToday } from "../src/metering/others.ts";
import { settle } from "../src/metering/settle.ts";
import { signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { ESTIMATE, FULL_USAGE, grant, MAX_COST, METER_ENV, meteredAgent, paidReply, type MeteredAgent } from "./helpers/metering.ts";

/**
 * The owner's one number for others' use, N, against replies IN FLIGHT (hardening.md, 2026-12-07, "from the Agent-social design attack":
 * admission checked settled use only and reserved nothing, so replies admitted at once could together pass N by what each costs).
 * Real transactions on the real Postgres; N is 10 points, others' use settled today 9, each reply holds `MAX_COST` (2 points).
 * The invariant: a reply for others is admitted only while settled use PLUS what the owner's other replies for others in flight hold is
 * below N; while only what is in flight stands in the way it waits (`HeldBack`, behind those runs — never a refusal anyone is told of),
 * and once they have settled it is decided on what they cost. So a day passes N by at most one reply, however many arrive at once.
 * Synthetic data.
 */
const { app, db } = useApp({ env: METER_ENV });
const config = () => app.deps.config;
/** The wall clock: settlement writes its usage at the database's own time, which the measure reads by the site day. */
const now = () => new Date();
const POINT = 1_000_000n;

type Attempt = { run: string; admission: Admission } | { run: string; held: HeldBack } | { run: string; limit: true };

async function tryAdmit(run: string, ownerId: string, agent: MeteredAgent): Promise<Attempt> {
  try {
    return { run, admission: await db.tx((t) => admitRun(t, config(), run, ownerId, agent.resolved, ESTIMATE, now())) };
  } catch (err) {
    if (err instanceof HeldBack) return { run, held: err };
    if (err instanceof OthersLimit) return { run, limit: true };
    throw err;
  }
}

/** A running reply of `agent` (of `ownerId`) in `lane`, not yet admitted. */
async function running(ownerId: string, agent: MeteredAgent, lane: "own" | "others"): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, caller_id, status, started_at, lane, triggered_by)
     values ('reply', $1, $2, $3, $3, 'running', now(), $4, 'human') returning id`,
    [agent.conversationId, agent.agentId, ownerId, lane],
  );
  return rows[0]!.id;
}

const quiet = { warn: () => {} };
const settleFull = (run: string) => db.tx((t) => settle(t, config(), run, FULL_USAGE, { inputChars: 0, outputChars: 0 }, "done", now(), { log: quiet }));

let n = 0;
/** An owner with N = 10 points, 9 of it used by others today (settled), 100 points of balance, and three Agents on a paid model. */
async function owner() {
  const o = await signUp(app, `oif${++n}x${Math.floor(Math.random() * 1e6)}`);
  await grant(db, o.id, 100n * POINT);
  await db.query("update accounts set others_points_micro = $2 where principal_id = $1", [o.id, (10n * POINT).toString()]);
  const agents = [
    await meteredAgent(app, db, o, { source: "site", id: "meter_paid" }),
    await meteredAgent(app, db, o, { source: "site", id: "meter_paid" }),
    await meteredAgent(app, db, o, { source: "site", id: "meter_paid" }),
  ];
  await paidReply(db, { agentId: agents[0]!.agentId, ownerId: o.id, conversationId: agents[0]!.conversationId, lane: "others", micro: 9n * POINT });
  return { o, agents };
}

describe("N against replies in flight", () => {
  it("a lone reply below N is admitted whatever it may cost (nothing in flight: as before)", async () => {
    const { o, agents } = await owner();
    const a = await tryAdmit(await running(o.id, agents[0]!, "others"), o.id, agents[0]!);
    expect("admission" in a).toBe(true);
  });

  it("a second reply while the first is in flight waits behind it; once the first has settled past N it is refused — N passed by one reply, not two", async () => {
    const { o, agents } = await owner();
    const first = await running(o.id, agents[0]!, "others");
    expect("admission" in (await tryAdmit(first, o.id, agents[0]!))).toBe(true);
    const second = await running(o.id, agents[1]!, "others");
    const waited = await tryAdmit(second, o.id, agents[1]!);
    expect("held" in waited && waited.held.behind).toEqual([first]);
    await settleFull(first);
    expect("limit" in (await tryAdmit(second, o.id, agents[1]!))).toBe(true);
    expect(await othersUseToday(db, config(), o.id, now())).toBe(9n * POINT + MAX_COST);
  });

  it("three replies admitted AT ONCE (parallel transactions): exactly one is admitted, the others wait behind it", async () => {
    const { o, agents } = await owner();
    const runs = await Promise.all(agents.map((a) => running(o.id, a, "others")));
    const attempts = await Promise.all(runs.map((r, i) => tryAdmit(r, o.id, agents[i]!)));
    const admitted = attempts.filter((a) => "admission" in a).map((a) => a.run);
    expect(admitted).toHaveLength(1);
    for (const a of attempts.filter((a) => !("admission" in a))) expect("held" in a && a.held.behind).toEqual(admitted);
    await Promise.all(admitted.map(settleFull));
    expect(await othersUseToday(db, config(), o.id, now())).toBeLessThanOrEqual(10n * POINT + MAX_COST);
  });

  it("what the owner's own replies hold is not others' use: a reply for others beside one of the owner's own in flight is admitted", async () => {
    const { o, agents } = await owner();
    expect("admission" in (await tryAdmit(await running(o.id, agents[0]!, "own"), o.id, agents[0]!))).toBe(true);
    expect("admission" in (await tryAdmit(await running(o.id, agents[1]!, "others"), o.id, agents[1]!))).toBe(true);
  });

  it("an in-flight reply whose hold leaves settled use below N does not stand in the way", async () => {
    const { o, agents } = await owner();
    await db.query("update accounts set others_points_micro = $2 where principal_id = $1", [o.id, (20n * POINT).toString()]);
    expect("admission" in (await tryAdmit(await running(o.id, agents[0]!, "others"), o.id, agents[0]!))).toBe(true);
    expect("admission" in (await tryAdmit(await running(o.id, agents[1]!, "others"), o.id, agents[1]!))).toBe(true);
  });
});
