import { beforeEach, describe, expect, it } from "vitest";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, M1_ERRANDS, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Errands, integration part 2, seam 3: an ending of access reaches both owners at once — not at the sweep's next pass. The block route
 * (`PUT /api/blocks/:id`) and the unfriend route (`DELETE /api/friends/:id`) hand the errands their ending ended to `errands.afterCommit`
 * after commit, so A's ending line is delivered before the route answers settle; an unfriend passes its actor to `endGrants`, so the owner
 * who unfriended reads `declined` and the other reads `unavailable` (`unavailable_other`); and an ending that cancels an errand's queued run
 * ends that errand. The sweep is not run here: whatever is delivered is the route's.
 */
// (I3's flip: milestone 1's endings — A's line at once, nothing owed — so pinned to the clamp; lifted, an ending owes both finals and
// holds each closing line until its side's final, errands-m2-i3-* and the M2 suites.)
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, sweepMs: 3_600_000, ...M1_ERRANDS }) }, { social: { enabled: true } }),
  agentWorker: false,
  errandsBuilt: CLAMPED,
});

let a: Actor;
let b: Actor;
let e: SeededErrand;
beforeEach(async () => {
  a = await signUp(app, "Ena");
  b = await signUp(app, "Enb");
  e = await seedErrand(app, { a, b, state: "open" });
});

/** A's lines for the errand: [code, delivered] (`message_id` set by a delivery). */
const lines = async () =>
  (await db.query<{ code: string; delivered: boolean }>("select code, message_id is not null as delivered from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at", [e.errand.id])).rows.map(
    (r) => [r.code, r.delivered],
  );
/** What A reads of the line: the code as delivered into A's own conversation (`system.card.code` on the wire). */
const lineRead = async () => {
  const page = await api(app, a, "GET", `/api/conversations/${e.own}/messages?limit=50`);
  const got = (page.json.messages as Array<{ system?: { event: string; card?: { code?: string } } }>).filter((m) => m.system?.event === "errand_line");
  return got.map((m) => m.system!.card?.code);
};
const state = async () => (await db.query<{ state: string; end_reason: string | null; end_side: string | null }>("select state, end_reason, end_side from errands where id = $1", [e.errand.id])).rows[0];

describe("the routes that end access deliver the errands' lines at once", () => {
  it("B blocks X: A's errand ends and A's line is delivered by the route", async () => {
    expect((await api(app, b, "PUT", `/api/blocks/${e.x}`)).status).toBe(200);
    await app.deps.errands.idle();
    expect(await state()).toMatchObject({ state: "ended", end_reason: "declined", end_side: "target" });
    expect(await lines()).toEqual([["declined", true]]);
    expect(await lineRead()).toEqual(["unavailable_other"]);
  });

  it("A blocks B (a person): A's own act — the line reads declined, delivered by the route", async () => {
    expect((await api(app, a, "PUT", `/api/blocks/${b.id}`)).status).toBe(200);
    await app.deps.errands.idle();
    expect(await state()).toMatchObject({ state: "ended", end_reason: "declined" });
    expect(await lines()).toEqual([["declined", true]]);
    expect(await lineRead()).toEqual(["declined"]);
  });
});

describe("an unfriend ends the errands its rows carried, by whose act it is", () => {
  beforeEach(async () => {
    await befriend(app, a, b);
    // X's row on Y was let in because the two are friends (basis `contacts`): the unfriend ends it.
    await db.query("update agent_contacts set basis = 'contacts' where agent_id = $1 and subject_id = $2", [e.y, e.x]);
  });

  it("A unfriends B: A's own act — A reads declined, delivered at once", async () => {
    expect((await api(app, a, "DELETE", `/api/friends/${b.id}`)).status).toBe(200);
    await app.deps.errands.idle();
    expect(await state()).toMatchObject({ state: "ended", end_reason: "declined", end_side: null });
    expect(await lineRead()).toEqual(["declined"]);
  });

  it("B unfriends A: the other side's act — A reads unavailable, delivered at once", async () => {
    expect((await api(app, b, "DELETE", `/api/friends/${a.id}`)).status).toBe(200);
    await app.deps.errands.idle();
    expect(await state()).toMatchObject({ state: "ended", end_reason: "declined", end_side: "target" });
    expect(await lineRead()).toEqual(["unavailable_other"]);
  });
});

describe("an ending that cancels an errand's queued run ends that errand", () => {
  it("B's 停止往来 with Y's answer queued: the run cancelled, the errand ended, the line delivered", async () => {
    await db.query(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, errand_id, errand_step, errand_turn, errand_revision)
       values ('reply', 'queued', $1, $2, $3, $4, 'others', 'human', 1, $5, 'answer', 1, 0)`,
      [e.s, e.y, b.id, a.id, e.errand.id],
    );
    expect((await api(app, b, "PUT", `/api/bars/${a.id}`)).status).toBe(200);
    await app.deps.errands.idle();
    expect((await db.query("select status from agent_runs where errand_id = $1", [e.errand.id])).rows).toEqual([{ status: "cancelled" }]);
    expect(await state()).toMatchObject({ state: "ended", end_reason: "declined", end_side: "target" });
    expect(await lineRead()).toEqual(["unavailable_other"]);
  });
});
