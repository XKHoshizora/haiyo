import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { deliver } from "../src/errands/deliver.ts";
import { addDelivery } from "../src/errands/store.ts";
import type { ErrandState } from "../src/errands/types.ts";
import type { Tx } from "../src/db.ts";
import { applyPolicy, endGrants, removeContact, setBar } from "../src/social/agent-contacts.ts";
import { blockPrincipal, unblockPrincipal } from "../src/social/blocks.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { endDeferred } from "../src/errands/deferred.ts";
import { postFinal, owedColumn, type SeededErrand, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";


/**
 * Errands, lane A, A13a (docs/design/2026-11-28-errands-plan.md, A13a and its added sentence; T14; v2 §3.7 "`endGrants`: the Agents in id
 * order → contacts → errands → runs"): every ending of access ends the live errands it is about `declined`, in its own transaction — 停止往来,
 * a block, B's removal of X, a narrowing, X's leaving — whether the errand is `drafting`, `holding` or `open`: A's line once, B told
 * nothing before `open`; the errand's runs (in S, and the opening run in A's own conversation) cancelled with it. A person's block of Y
 * ends that person's errands toward Y, which stay ended after the unblock (D22). A narrowing takes no call out of a group reply (D23).
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false, config: SOCIAL_ON });
const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;

let a: Actor;
let b: Actor;
beforeEach(async () => {
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  await befriend(app, a, b);
});

const row = async (id: string) => (await db.query(`select state, end_reason, ${owedColumn("initiator")}, ${owedColumn("target")}, listening_until from errands where id = $1`, [id])).rows[0];
const deliveries = async (id: string) =>
  (await db.query<{ owner_id: string; kind: string; code: string }>("select owner_id, kind, code from errand_deliveries where errand_id = $1 order by created_at, id", [id])).rows;
const runStatus = async (id: string) => (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where id = $1", [id])).rows[0];

/** X's errand toward Y in `state`, X's row on Y live (`basis`), and one queued run of the errand where it would be (the opening in A's own conversation; Y's answer in S). */
async function errandIn(state: ErrandState, basis: "approved" | "contacts" = "approved"): Promise<SeededErrand & { runId: string }> {
  const s = await seedErrand(app, { a, b, state, ...(state === "open" ? { nextSide: "target" as const } : {}) });
  await db.query(
    `insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', $4)
     on conflict (agent_id, subject_id) do update set state = 'live', basis = excluded.basis`,
    [s.y, s.x, a.id, basis],
  );
  if (state === "holding") await db.query("update errands set opening_text = '你好', hold_until = now() + interval '10 seconds' where id = $1", [s.errand.id]);
  const run =
    state === "open"
      ? await db.query<{ id: string }>(
          `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_turn, errand_revision)
           values ('reply', 'queued', $1, $2, $3, $4, 'others', 'agent', 0, '{}', $5, 'answer', 1, 0) returning id`,
          [s.s, s.y, b.id, a.id, s.errand.id],
        )
      : await db.query<{ id: string }>(
          `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_revision)
           values ('reply', 'queued', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'opening', 0) returning id`,
          [s.own, s.x, a.id, s.errand.id],
        );
  return { ...s, runId: run.rows[0]!.id };
}

type Ending = (t: Tx, s: SeededErrand) => Promise<{ errands?: string[] } | null | unknown>;
const ENDINGS: Record<string, { end: Ending; basis?: "contacts" }> = {
  "停止往来 (B stops A)": { end: (t) => setBar(t, b.id, a.id, "stop") },
  "a block (B blocks A)": { end: (t) => blockPrincipal(t, b.id, a.id) },
  "B's removal of X": { end: (t, s) => removeContact(t, b.id, s.y, s.x) },
  "a narrowing of Y's policy": { end: (t, s) => applyPolicy(t, b.id, s.y, { policy: "ask", picked: false, picks: [] }, { dryRun: false }), basis: "contacts" },
  "X's leaving": { end: (t, s) => endGrants(t, { agentId: s.y, subjectIds: [s.x] }, "left") },
};

describe("every ending of access ends the errand declined, at each state", () => {
  for (const [name, { end, basis }] of Object.entries(ENDINGS)) {
    for (const state of ["drafting", "holding", "open"] as const) {
      test(`${name}, ${state} → ended (declined), A's line once, B nothing before open; the errand's run cancelled`, async () => {
        const s = await errandIn(state, basis);
        const result = await db.tx((t) => end(t, s));
        await endDeferred({ db }, s.errand.id);
        expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "declined", initiator_owed: state === "open" ? "final" : null, target_owed: state === "open" ? "final" : null, listening_until: null });
        expect(await deliveries(s.errand.id)).toEqual([{ owner_id: a.id, kind: "line", code: "declined" }]);
        expect(await runStatus(s.runId)).toEqual({ status: "cancelled", error: "errand_ended" });
        // The ids for AfterCommit (a block's are inside its result's `ended`).
        const ids = (result as { errands?: string[]; ended?: { errands?: string[] } }).errands ?? (result as { ended?: { errands?: string[] } }).ended?.errands;
        expect(ids).toEqual([s.errand.id]);
      });
    }
  }
});

describe("the scope", () => {
  test("an ending of another pair's access leaves the errand alone; an errand already ended is not ended again", async () => {
    const s = await errandIn("open");
    const c = await signUp(app, "carol");
    await befriend(app, a, c);
    await db.tx((t) => setBar(t, c.id, a.id, "stop"));
    expect((await row(s.errand.id)).state).toBe("open");
    await db.tx((t) => endGrants(t, { agentId: s.y, subjectIds: [s.x] }, "left"));
    await endDeferred({ db }, s.errand.id);
    await db.tx((t) => setBar(t, b.id, a.id, "stop"));
    expect(await deliveries(s.errand.id)).toEqual([{ owner_id: a.id, kind: "line", code: "declined" }]);
  });

  test("B's errand toward A's Agent ends with 停止往来 too (between two people: both directions)", async () => {
    const s = await seedErrand(app, { a: b, b: a, state: "drafting" });
    await db.tx((t) => setBar(t, a.id, b.id, "stop"));
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "declined" });
    expect(await deliveries(s.errand.id)).toEqual([{ owner_id: b.id, kind: "line", code: "declined" }]);
  });
});

describe("a person's block of Y (D22)", () => {
  test("ends that person's errands toward Y, whichever of their Agents asked; they stay ended after the unblock", async () => {
    const s = await errandIn("holding");
    await db.tx((t) => blockPrincipal(t, a.id, s.y));
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "declined" });
    await db.tx((t) => unblockPrincipal(t, a.id, s.y));
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "declined" });
    expect(await deliveries(s.errand.id)).toEqual([{ owner_id: a.id, kind: "line", code: "declined" }]);
    // Decided so (see the lane report): the rows of the blocker's Agents on Y are left as they were (with errands off nothing of a
    // non-errand ending may change); the block itself makes Y unreachable for them meanwhile.
    expect((await db.query("select state from agent_contacts where agent_id = $1 and subject_id = $2", [s.y, s.x])).rows).toEqual([{ state: "live" }]);
  });
});

describe("a narrowing takes no call out of a group reply (D23)", () => {
  test("X's row on Y narrowed away: the errand ends; Y's queued group reply to X's call keeps its call", async () => {
    const s = await errandIn("open", "contacts");
    const g = (await db.query<{ id: string }>("insert into conversations (type, creator_id, title) values ('group', $1, 'g') returning id", [b.id])).rows[0]!.id;
    for (const p of [s.y, s.x]) await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', 0)", [g, p]);
    const seq = Number(
      (await db.query<{ seq: string }>("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, 1, $2, 'text', '{\"text\":\"hi\"}'::jsonb) returning seq::text as seq", [g, s.x])).rows[0]!.seq,
    );
    const reply = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, asker_ids)
         values ('reply', 'queued', $1, $2, $3, $4, 'others', 'agent', $5, array[$5::bigint], array[$4::uuid]) returning id`,
        [g, s.y, b.id, s.x, seq],
      )
    ).rows[0]!.id;
    await db.tx((t) => applyPolicy(t, b.id, s.y, { policy: "ask", picked: false, picks: [] }, { dryRun: false }));
    await endDeferred({ db }, s.errand.id);
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "declined" });
    expect((await db.query("select status, call_seqs::text[] as calls from agent_runs where id = $1", [reply])).rows[0]).toEqual({ status: "queued", calls: [String(seq)] });
  });
});

describe("through the route", () => {
  test("停止往来 by B on an open thread: after commit A's declined line is delivered and B's card reads ended", async () => {
    const s = await errandIn("open");
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
    await deliver({ db, log }, s.errand.id);
    expect((await api(app, b, "PUT", `/api/bars/${a.id}`)).status).toBe(200);
    await app.deps.errands.idle();
    await postFinal(db, s.errand.id);
    await deliver({ db, log }, s.errand.id);
    const line = (await db.query<{ message_id: string | null }>("select message_id from errand_deliveries where errand_id = $1 and kind = 'line'", [s.errand.id])).rows;
    expect(line).toHaveLength(1);
    expect(line[0]!.message_id).not.toBeNull();
    const yOwn = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [s.y])).rows[0]!.c;
    const card = (await api(app, b, "GET", `/api/conversations/${yOwn}/messages?limit=100`)).json.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand_received");
    expect(card.system.card).toMatchObject({ state: "ended", endedBy: null });
  });
});
