import { describe, expect, it } from "vitest";
import type { ExternalStanding } from "../../src/agents/external/authority.ts";
import { admitExternal, billingOf } from "../../src/agents/external/admit.ts";
import type { Tx } from "../../src/db.ts";
import { askerAdmissible } from "../../src/errands/limits.ts";
import { OWN_KEY_NOMINAL_MICRO, othersByPerson, OthersLimit, othersUseToday } from "../../src/metering/others.ts";
import { settle } from "../../src/metering/settle.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { setOwnerLimit } from "../helpers/others.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S6 (design 2026-12-01 revision 4, §2.7 ruling F, §2.1): ADMISSION of an external Agent's run
 * (agents/external/admit.ts `admitExternal`: under the owner's account lock, as `admitRun`, lane `others` held to the owner's one number
 * by `othersAdmissible`, an errand answer by the caller's hook — `askerAdmissible` —; it persists `source = 'external'` and the run's
 * `billing`) and THE ONE COUNTING RULE (metering/others.ts `countsNominalSql`): a chain counts the nominal 6 points when its lane is
 * `others` and its source is `provider`, or `external` with billing `key` or `vendor` — in `othersUseToday`, `othersByPerson` and the
 * per-asker share (errands/limits.ts). Every assertion is on rows and on the measures themselves.
 */

const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const config = () => app.deps.config;
const POINT = 1_000_000n;

const standing = (over: Partial<ExternalStanding> = {}): ExternalStanding => ({ hosted: false, billing: "subscription", billingSeen: "subscription", form: "full", bound: true, ...over });
const KEY = standing({ billing: "key", billingSeen: "key" });
const HOSTED = standing({ hosted: true, billing: "vendor", billingSeen: "unknown" });
const SUBSCRIPTION = standing();

let n = 0;
const person = (): Promise<Actor> => signUp(app, `exad${++n}x${Math.floor(Math.random() * 1e6)}`);

interface Placed {
  owner: Actor;
  agentId: string;
  conversationId: string;
}
/** An Agent of a new owner, and its own conversation (the run's place: admission reads nothing of it). */
async function placed(): Promise<Placed> {
  const owner = await person();
  const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  return { owner, agentId: agent.id, conversationId: agent.conversationId };
}

/**
 * A reply run of the Agent, not admitted, in `lane`, for `caller` (a chain of its own unless `retryOf`). The Agent's earlier runs still
 * open in the place end `done` first (one open run per Agent and conversation): what they were admitted as stays.
 */
async function run(p: Placed, o: { lane?: "own" | "others" | "proactive"; caller?: string | null; status?: string; retryOf?: string } = {}): Promise<string> {
  const lane = o.lane ?? "others";
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running')", [
    p.agentId,
    p.conversationId,
  ]);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at, finished_at, lane, caller_id, retry_of)
     values ('reply', $1, $2, $3, $4, case when $4 <> 'queued' then now() end, case when $4 in ('done', 'failed', 'cancelled') then now() end, $5, $6, $7)
     returning id`,
    [p.conversationId, p.agentId, p.owner.id, o.status ?? "queued", lane, o.caller === undefined ? (lane === "own" ? p.owner.id : null) : o.caller, o.retryOf ?? null],
  );
  return rows[0]!.id;
}

interface Admitted {
  source: string | null;
  billing: string | null;
  model: string | null;
  admitted: boolean;
  charge: string | null;
  hold: string;
}
const rowOf = async (id: string): Promise<Admitted> =>
  (
    await db.query<Admitted>(
      "select source, billing, model, admitted_at is not null as admitted, charge_to as charge, hold_micro::text as hold from agent_runs where id = $1",
      [id],
    )
  ).rows[0]!;
const NOT_ADMITTED: Admitted = { source: null, billing: null, model: null, admitted: false, charge: null, hold: "0" };

const admit = (p: Placed, id: string, s: ExternalStanding, hook?: (at: Date) => Promise<void>) =>
  db.tx((t: Tx) => admitExternal(t, config(), id, p.owner.id, s, () => new Date(), hook));
/** What the call throws, or null. */
const thrown = async (fn: () => Promise<unknown>): Promise<unknown> => fn().then(() => null, (err: unknown) => err);
const balance = async (ownerId: string) => (await db.query<{ b: string }>("select coalesce((select balance_micro::text from accounts where principal_id = $1), '0') as b", [ownerId])).rows[0]!.b;
/** Others' use today by THE counting rule (`all`); `site`: as an in-site Agent's path reads it, unchanged. */
const used = (owner: Actor, counting: "site" | "all" = "all") => othersUseToday(db, config(), owner.id, new Date(), undefined, counting);

describe("admission (admitExternal)", () => {
  it("others' run on a key, below the owner's number: admitted as external on the key — no model, nothing held or charged, no usage row — and counted 6 points, for its caller", async () => {
    const p = await placed();
    const caller = await person();
    const before = await balance(p.owner.id);
    const id = await run(p, { caller: caller.id });
    expect(await admit(p, id, KEY)).toMatchObject({ billing: "key" });
    expect(await rowOf(id)).toEqual({ source: "external", billing: "key", model: null, admitted: true, charge: null, hold: "0" });
    expect((await db.query("select 1 from usage_records where run_id = $1", [id])).rowCount).toBe(0);
    expect(await used(p.owner)).toBe(OWN_KEY_NOMINAL_MICRO);
    expect((await othersByPerson(db, config(), p.owner.id, new Date(), "all")).map((x) => [x.person.id, x.pointsMicro])).toEqual([[caller.id, OWN_KEY_NOMINAL_MICRO]]);
    expect(await balance(p.owner.id)).toBe(before);
    // The in-site reading (`site`, every in-site Agent's path) makes the statement it made before: an external chain is not in it.
    expect(await used(p.owner, "site")).toBe(0n);
    expect((await othersByPerson(db, config(), p.owner.id, new Date())).map((x) => [x.person.id, x.pointsMicro])).toEqual([[caller.id, 0n]]);
  });

  it("the billing persisted is what pays the product: a hosted vendor; the self-check's reading once it has one; the declared billing until then — and only key and vendor count", async () => {
    const cases: Array<[ExternalStanding, "subscription" | "key" | "vendor", bigint]> = [
      [KEY, "key", OWN_KEY_NOMINAL_MICRO],
      [HOSTED, "vendor", OWN_KEY_NOMINAL_MICRO],
      [SUBSCRIPTION, "subscription", 0n],
      [standing({ billing: "key", billingSeen: "subscription" }), "subscription", 0n],
      [standing({ billing: "subscription", billingSeen: "key" }), "key", OWN_KEY_NOMINAL_MICRO],
      [standing({ billing: "key", billingSeen: "unknown" }), "key", OWN_KEY_NOMINAL_MICRO],
      [standing({ billing: "subscription", billingSeen: "unknown", form: "owner_only" }), "subscription", 0n],
    ];
    for (const [s, billing, counted] of cases) {
      expect(billingOf(s)).toBe(billing);
      const p = await placed();
      const id = await run(p, { caller: (await person()).id });
      await admit(p, id, s);
      expect([billing, await rowOf(id)]).toEqual([billing, { source: "external", billing, model: null, admitted: true, charge: null, hold: "0" }]);
      expect([billing, await used(p.owner)]).toEqual([billing, counted]);
    }
  });

  it("at the owner's number others' run is refused OthersLimit and nothing is written; the owner's own run is admitted then, and counts nothing", async () => {
    const p = await placed();
    await setOwnerLimit(db, p.owner.id, 12n * POINT);
    const first = await run(p, { caller: (await person()).id });
    await admit(p, first, KEY);
    const second = await run(p, { caller: (await person()).id });
    await admit(p, second, KEY);
    expect(await used(p.owner)).toBe(12n * POINT);
    const third = await run(p, { caller: (await person()).id });
    expect(await thrown(() => admit(p, third, KEY))).toBeInstanceOf(OthersLimit);
    expect(await rowOf(third)).toEqual(NOT_ADMITTED);
    // Hosted too (the vendor pays, but the owner's number holds it as a key's).
    expect(await thrown(() => admit(p, third, HOSTED))).toBeInstanceOf(OthersLimit);
    // A subscription's run of others' (a released 留言: the owner's act) is held to the number as in-site; it would count nothing.
    expect(await thrown(() => admit(p, third, SUBSCRIPTION))).toBeInstanceOf(OthersLimit);
    expect(await rowOf(third)).toEqual(NOT_ADMITTED);
    const own = await run(p, { lane: "own" });
    await admit(p, own, KEY);
    expect(await rowOf(own)).toEqual({ source: "external", billing: "key", model: null, admitted: true, charge: null, hold: "0" });
    expect(await used(p.owner)).toBe(12n * POINT);
  });

  it("a 重试 of others' run on a key is the same chain: counted once with what it retries; the owner's 重试 counts (authority never enters)", async () => {
    const p = await placed();
    const caller = await person();
    const first = await run(p, { caller: caller.id });
    await admit(p, first, KEY);
    await db.query("update agent_runs set status = 'failed', error = 'agent_lost', finished_at = now() where id = $1", [first]);
    const again = await run(p, { caller: caller.id, retryOf: first });
    await admit(p, again, KEY);
    expect(await used(p.owner)).toBe(OWN_KEY_NOMINAL_MICRO);
    expect((await othersByPerson(db, config(), p.owner.id, new Date(), "all")).map((x) => x.pointsMicro)).toEqual([OWN_KEY_NOMINAL_MICRO]);
  });

  it("the hook (an errand answer's asker numbers) is asked with the moment of admission; when it refuses, nothing is written", async () => {
    const p = await placed();
    const id = await run(p, { caller: (await person()).id });
    let at: Date | null = null;
    const before = Date.now();
    const refused = new Error("asker_turns");
    expect(
      await thrown(() =>
        admit(p, id, KEY, async (moment) => {
          at = moment;
          throw refused;
        }),
      ),
    ).toBe(refused);
    expect(await rowOf(id)).toEqual(NOT_ADMITTED);
    expect(at).not.toBeNull();
    expect(at!.getTime()).toBeGreaterThanOrEqual(before);
    await admit(p, id, KEY, async () => {});
    expect((await rowOf(id)).admitted).toBe(true);
  });

  it("admits a run once, of its owner, not ended, and never a reply nobody asked for (an external Agent has none): each refused with nothing written", async () => {
    const p = await placed();
    const id = await run(p, { caller: (await person()).id, status: "running" });
    await admit(p, id, KEY);
    expect(await thrown(() => admit(p, id, KEY))).toBeInstanceOf(Error);
    const other = await placed();
    const theirs = await run(other, { caller: (await person()).id });
    expect(await thrown(() => admit(p, theirs, KEY))).toBeInstanceOf(Error);
    const ended = await run(p, { caller: (await person()).id, status: "cancelled" });
    expect(await thrown(() => admit(p, ended, KEY))).toBeInstanceOf(Error);
    const proactive = await run(p, { lane: "proactive" });
    expect(await thrown(() => admit(p, proactive, KEY))).toBeInstanceOf(Error);
    for (const r of [theirs, ended, proactive]) expect(await rowOf(r)).toEqual(NOT_ADMITTED);
  });

  it("an admitted external run settles at its end as §7 says (settle with no usage): one usage row, source external and no model, nothing charged", async () => {
    const p = await placed();
    const id = await run(p, { caller: (await person()).id, status: "running" });
    await admit(p, id, KEY);
    const before = await balance(p.owner.id);
    const settled = await db.tx((t) => settle(t, config(), id, null, { inputChars: 0, outputChars: 0 }, "done", new Date(), { log: app.log }));
    expect(settled).toMatchObject({ cls: null, balanceMicro: 0n, debtMicro: 0n });
    const usage = await db.query("select source, model, cost_micro::text as cost, free_micro::text as free, balance_micro::text as bal, memory_micro::text as mem from usage_records where run_id = $1", [id]);
    expect(usage.rows).toEqual([{ source: "external", model: null, cost: "0", free: "0", bal: "0", mem: "0" }]);
    expect(await balance(p.owner.id)).toBe(before);
    // Counted once still (the nominal), charged nothing.
    expect(await used(p.owner)).toBe(OWN_KEY_NOMINAL_MICRO);
    // Only an external row may go without a model.
    await expect(db.query("update usage_records set source = 'site' where run_id = $1", [id])).rejects.toThrow();
  });

  it("the table holds it: billing is set on exactly the external runs (migration 085), and an external run has no model", async () => {
    const p = await placed();
    const id = await run(p);
    const refused = (sql: string) => thrown(() => db.query(sql, [id]));
    expect(await refused("update agent_runs set source = 'external' where id = $1")).toBeInstanceOf(Error);
    expect(await refused("update agent_runs set billing = 'key' where id = $1")).toBeInstanceOf(Error);
    expect(await refused("update agent_runs set source = 'external', billing = 'free' where id = $1")).toBeInstanceOf(Error);
    expect(await refused("update agent_runs set source = 'external', billing = 'key', model = 'x' where id = $1")).toBeInstanceOf(Error);
    expect(await refused("update agent_runs set source = 'site', billing = 'key', model = 'x', charge_to = 'free' where id = $1")).toBeInstanceOf(Error);
    expect(await rowOf(id)).toEqual(NOT_ADMITTED);
  });
});

describe("the one counting rule, per asker (errands/limits.ts)", () => {
  it("Y's answers for A's errand on an external Agent on a key count 6 points a chain against A's share of B's number; on a subscription nothing", async () => {
    const a = await person();
    const b = await person();
    const { errand, s } = await seedErrand(app, { a, b, state: "open" });
    // B's number of 20 points: A's share is ⌊20 × askerShare⌋ points.
    await setOwnerLimit(db, b.id, 20n * POINT);
    const answer = async (billing: "key" | "subscription") =>
      db.query(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, admitted_at, finished_at,
                                 errand_id, errand_step, source, billing)
         values ('reply', 'done', $1, $2, $3, $4, 'others', 'agent', now(), now(), $5, 'answer', 'external', $6)`,
        [s, errand.targetId, errand.targetOwnerId, errand.ownerId, errand.id, billing],
      );
    const share = (await db.tx((t) => askerAdmissible(t, config(), errand, new Date(), { kind: "report", counting: "all" })));
    expect(share).toBe("ok");
    // A report is refused only at the whole share: subscriptions never reach it, however many.
    for (let i = 0; i < 3; i++) await answer("subscription");
    expect(await db.tx((t) => askerAdmissible(t, config(), errand, new Date(), { kind: "report", counting: "all" }))).toBe("ok");
    const whole = (20n * BigInt(Math.round(config().errands.askerShare * 1_000_000))) / 1_000_000n;
    const chains = Number((whole + 5n) / 6n);
    for (let i = 0; i < chains; i++) await answer("key");
    expect(await db.tx((t) => askerAdmissible(t, config(), errand, new Date(), { kind: "report", counting: "all" }))).toBe("asker_share");
    // The in-site reading leaves them out (an in-site Y's statement as before).
    expect(await db.tx((t) => askerAdmissible(t, config(), errand, new Date(), { kind: "report" }))).toBe("ok");
  });
});
