import { describe, expect, it } from "vitest";
import { externalChainNominal, launchBillingOf, type Ask, type ExternalStanding } from "../../src/agents/external/authority.ts";
import { askerAdmissible } from "../../src/errands/limits.ts";
import { microToUsd, OWN_KEY_NOMINAL_MICRO, othersBudgetMicro, othersByPerson, othersUseToday, usdToMicro } from "../../src/metering/others.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { setOwnerLimit } from "../helpers/others.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * Key billing K2 (docs/design/2026-12-08-external-key-billing.md D2, D5): what a chain on a key COUNTS — the nominal 6 points, or what its
 * runs' product reported they cost when that is more (`agent_runs.external_cost_micro`), in every reader of the one counting rule alike
 * (`othersUseToday`, `othersByPerson`, the asker's share, the group chain); the BUDGET a key run is offered with (what is left of the owner's
 * one number, plus its own nominal); and WHO MAY PAY for a run (`launchBillingOf`). Rows and measures only.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const config = () => app.deps.config;
const POINT = 1_000_000n;

let n = 0;
const person = (): Promise<Actor> => signUp(app, `exkc${++n}x${Math.floor(Math.random() * 1e6)}`);

/** An external Agent of a new owner, its own conversation. */
async function placed(): Promise<{ owner: Actor; agentId: string; conversationId: string }> {
  const owner = await person();
  const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agent.id]);
  return { owner, agentId: agent.id, conversationId: agent.conversationId };
}

/** A finished, admitted others' run of the Agent for `caller`, on `billing`, its product's reported cost in points (null: none). */
async function chainRun(
  p: { owner: Actor; agentId: string; conversationId: string },
  o: { caller: string; billing: "key" | "subscription"; points: number | null; retryOf?: string; covers?: number },
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at, finished_at, lane, caller_id, retry_of, admitted_at,
                             source, billing, external_cost_micro, covers_seq, triggered_by)
     values ('reply', $1, $2, $3, 'done', now(), now(), 'others', $4, $5, now(), 'external', $6, $7, $8, 'human') returning id`,
    [p.conversationId, p.agentId, p.owner.id, o.caller, o.retryOf ?? null, o.billing, o.points === null ? null : (BigInt(o.points) * POINT).toString(), o.covers ?? 1],
  );
  return rows[0]!.id;
}

const used = (owner: Actor) => othersUseToday(db, config(), owner.id, new Date());

describe("a chain on a key counts the larger of its nominal and what its product reported (D5)", () => {
  it("in others' use today and per person: 20 reported → 20; 2 reported → the nominal 6; a retried chain sums its runs; a subscription nothing", async () => {
    const p = await placed();
    const [x, y, z, w] = [await person(), await person(), await person(), await person()];
    await chainRun(p, { caller: x.id, billing: "key", points: 20 });
    await chainRun(p, { caller: y.id, billing: "key", points: 2 });
    const first = await chainRun(p, { caller: z.id, billing: "key", points: 4 });
    await chainRun(p, { caller: z.id, billing: "key", points: 5, retryOf: first });
    await chainRun(p, { caller: w.id, billing: "subscription", points: 50 });
    expect(await used(p.owner)).toBe((20n + 6n + 9n) * POINT);
    const per = Object.fromEntries((await othersByPerson(db, config(), p.owner.id, new Date())).map((u) => [u.person.id, u.pointsMicro]));
    // (The subscription's caller is listed at nothing, as every chain admitted today is: the owner's page names who called.)
    expect(per).toEqual({ [x.id]: 20n * POINT, [y.id]: 6n * POINT, [z.id]: 9n * POINT, [w.id]: 0n });
  });

  it("a chain with nothing reported counts the nominal, as before key billing", async () => {
    const p = await placed();
    await chainRun(p, { caller: (await person()).id, billing: "key", points: null });
    expect(await used(p.owner)).toBe(OWN_KEY_NOMINAL_MICRO);
  });

  it("in the group chain budget (externalChainNominal): the same larger of the two, chains covering after `since` only", async () => {
    const p = await placed();
    const caller = await person();
    await chainRun(p, { caller: caller.id, billing: "key", points: 30, covers: 5 });
    await chainRun(p, { caller: caller.id, billing: "key", points: 1, covers: 6 });
    await chainRun(p, { caller: caller.id, billing: "key", points: 99, covers: 2 });
    expect(await externalChainNominal(db, p.agentId, p.conversationId, 4)).toBe((30n + 6n) * POINT);
  });

  it("in the asker's share (errands/limits.ts): a reported cost above the nominal reaches the share sooner", async () => {
    const a = await person();
    const b = await person();
    const { errand, s } = await seedErrand(app, { a, b, state: "open" });
    await setOwnerLimit(db, b.id, 20n * POINT);
    // The whole share is ⌊20 × askerShare⌋ points: one answer on a key that reported that much reaches it (its nominal alone would not).
    const whole = (20n * BigInt(Math.round(config().errands.askerShare * 1_000_000))) / 1_000_000n;
    expect(whole > 6n).toBe(true);
    await db.query(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, admitted_at, finished_at,
                               errand_id, errand_step, source, billing, external_cost_micro)
       values ('reply', 'done', $1, $2, $3, $4, 'others', 'agent', now(), now(), $5, 'answer', 'external', 'key', $6)`,
      [s, errand.targetId, errand.targetOwnerId, errand.ownerId, errand.id, (whole * POINT).toString()],
    );
    expect(await db.tx((t) => askerAdmissible(t, config(), errand, new Date(), { kind: "report" }))).toBe("asker_share");
  });
});

describe("the site's conversion (one point is $0.001 of list price) and a key run's budget", () => {
  it("converts both ways at micro-USD precision, never negative", () => {
    expect(usdToMicro(0.0123)).toBe(12_300_000n);
    expect(usdToMicro(1)).toBe(1_000n * POINT);
    expect(usdToMicro(0)).toBe(0n);
    expect(usdToMicro(-1)).toBe(0n);
    expect(microToUsd(206n * POINT)).toBe(0.206);
    expect(microToUsd(1_999n)).toBe(0.000001);
  });

  it("is what is left of the owner's one number after this run's chain is counted, plus that chain's nominal — capped at a quarter of the number (fix wave W2)", async () => {
    const p = await placed();
    await setOwnerLimit(db, p.owner.id, 300n * POINT);
    // Nothing used yet: the cap, ⌊300 / 4⌋ = 75 points — not the 306 left (four unreported ends, not one, fill the day).
    expect(await othersBudgetMicro(db, config(), p.owner.id, new Date())).toBe(75n * POINT);
    await chainRun(p, { caller: (await person()).id, billing: "key", points: 100 });
    // The run being offered: admitted, nothing reported yet — counted at its nominal. Left 194 + 6 = 200: still the cap.
    await chainRun(p, { caller: (await person()).id, billing: "key", points: null });
    expect(await othersBudgetMicro(db, config(), p.owner.id, new Date())).toBe(75n * POINT);
    // Left below the cap: what is left plus the nominal (300 − 100 − 6 − 140 = 54, + 6 = 60).
    await chainRun(p, { caller: (await person()).id, billing: "key", points: 140 });
    expect(await othersBudgetMicro(db, config(), p.owner.id, new Date())).toBe((300n - 100n - 6n - 140n + 6n) * POINT);
    // Past the number: only the run's own nominal is left to it.
    await chainRun(p, { caller: (await person()).id, billing: "key", points: 500 });
    expect(await othersBudgetMicro(db, config(), p.owner.id, new Date())).toBe(OWN_KEY_NOMINAL_MICRO);
  });

  it("the cap follows the owner's number, and is never below the nominal (fix wave W2)", async () => {
    for (const [limit, want] of [
      [1000n, 250n],
      [100n, 25n],
      [20n, 6n],
      [10n, 6n],
    ] as const) {
      const p = await placed();
      await setOwnerLimit(db, p.owner.id, limit * POINT);
      expect(await othersBudgetMicro(db, config(), p.owner.id, new Date()), `N = ${limit}`).toBe(want * POINT);
    }
  });
});

describe("who may pay for a run (launchBillingOf, D2)", () => {
  /** No errand another owner is a side of (authority.ts `othersErrands`): these rows serve none. */
  const NONE: ReadonlySet<string> = new Set();
  const standing = (over: Partial<ExternalStanding> = {}): ExternalStanding => ({ hosted: false, billing: "key", billingSeen: "key", form: "full", bound: true, ...over });
  const ask = (kind: Ask["kind"]): Ask => ({ seq: 1, rev: null, kind, authorisedBy: kind === "key" ? null : "o", caller: { id: "o", lane: "own" }, via: "human", errand: null });

  it("another person's words (a key row) → only the key, whatever else the run carries", () => {
    expect(launchBillingOf(standing(), [ask("key")], "o", NONE)).toBe("key");
    expect(launchBillingOf(standing(), [ask("owner_message"), ask("key")], "o", NONE)).toBe("key");
  });

  it("an Agent on a subscription → only the login", () => {
    expect(launchBillingOf(standing({ billing: "subscription", billingSeen: "subscription" }), [ask("owner_message")], "o", NONE)).toBe("subscription");
    expect(launchBillingOf(standing({ billing: "subscription", billingSeen: "unknown" }), [ask("owner_release")], "o", NONE)).toBe("subscription");
  });

  it("another person's words under the owner's act (a released 留言, a schedule, a 重试) while the window holds the key → the key; without the key → owner (F6)", () => {
    const stranger = (kind: Ask["kind"]): Ask => ({ ...ask(kind), caller: { id: "v", lane: "others" } });
    for (const k of ["owner_release", "owner_schedule", "owner_retry"] as const) {
      expect(launchBillingOf(standing(), [stranger(k)], "o", NONE)).toBe("key");
      expect(launchBillingOf(standing(), [ask("owner_message"), stranger(k)], "o", NONE)).toBe("key");
      expect(launchBillingOf(standing({ billingSeen: "subscription" }), [stranger(k)], "o", NONE)).toBe("owner");
    }
  });

  it("a key Agent's run of its owner's own acts → the login first (`owner`); its connection check while the key is seen → the key it tests", () => {
    for (const k of ["owner_message", "owner_release", "owner_retry", "owner_schedule"] as const) expect(launchBillingOf(standing(), [ask(k)], "o", NONE)).toBe("owner");
    expect(launchBillingOf(standing(), [ask("owner_test")], "o", NONE)).toBe("key");
    expect(launchBillingOf(standing({ billingSeen: "subscription" }), [ask("owner_test")], "o", NONE)).toBe("owner");
    expect(launchBillingOf(standing({ billingSeen: "unknown" }), [ask("owner_test")], "o", NONE)).toBe("owner");
  });
});
