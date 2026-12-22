import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { acceptedPrefix } from "../src/errands/basis.ts";
import { deliver } from "../src/errands/deliver.ts";
import { postOpening, recordAccepted, withdraw, type PostDeps } from "../src/errands/opening.ts";
import type { AfterCommit } from "../src/errands/seams.ts";
import { createErrands } from "../src/errands/service.ts";
import { addDelivery } from "../src/errands/store.ts";
import { recallMessage } from "../src/messages/recall.ts";
import { setBar } from "../src/social/agent-contacts.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * Errands, lane A, A9 (docs/design/2026-11-28-errands-plan.md; T14; X1, X18; PA-C1, PA-I1, PA2-N10, PA2-N14): the hold, 撤回 and the
 * service's post. Before the post nothing of the errand exists on B's side — no S, no membership, no row for X on Y —; 撤回 in the window
 * leaves nothing behind (under 需要我同意 only the request the design names); the window is the service's clock; a 撤回 after the post
 * answers `not_found` and changes nothing.
 */
const judge = scriptedJudge();
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, judge, agentWorker: false, config: SOCIAL_ON });
const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (o: { errands?: Partial<Config["errands"]>; social?: boolean } = {}): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: o.social ?? true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, ...o.errands },
});
const T0 = Date.parse("2026-11-29T03:00:00.000Z");
let clockMs = T0;
let after: Array<Parameters<AfterCommit>> = [];
let requested: Array<{ agentId: string; subjectId: string }> = [];
const deps = (c: Config = config()): PostDeps => ({
  db,
  config: c,
  log,
  now: () => clockMs,
  conversations: app.deps.conversations,
  social: app.deps.social,
  push: { requestWaiting: (r) => void requested.push(r as { agentId: string; subjectId: string }) },
  afterCommit: (...args) => void after.push(args),
});

let a: Actor;
let b: Actor;
let c: Actor;
beforeEach(async () => {
  after = [];
  requested = [];
  clockMs = T0;
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  c = await signUp(app, "carol");
});
afterEach(async () => {
  await closeAllSockets();
});

const OPENING = "阿默你好，我主人想约小林周末一起吃饭。";
/** A held opening (cross-owner unless `same`), due at T0 + 10 s, A's card delivered. Y lets A's Agents in (`contacts`, A a friend of B) unless `policy`. */
async function holding(o: { same?: boolean; policy?: "ask" | "contacts"; x?: string; y?: string } = {}): Promise<SeededErrand> {
  const s = await seedErrand(app, { a, ...(o.same ? {} : { b }), state: "holding", ...(o.x ? { x: o.x } : {}), ...(o.y ? { y: o.y } : {}) });
  await db.query("update errands set opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [s.errand.id, OPENING, new Date(T0 + 10_000)]);
  // What acceptOpening records with `holding`: the basis the post checks again (fix round 3, ruling 1).
  await db.tx((t) => recordAccepted(t, s.errand.id, new Date(T0)));
  if (!o.same) {
    await db.query("update agents set contact_policy = $2 where principal_id = $1", [s.y, o.policy ?? "contacts"]);
  }
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
  await deliver({ db, log }, s.errand.id);
  return s;
}
const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const errandRow = async (id: string) => (await db.query("select state, end_reason, end_cause, ended_by, conversation_id, opened_at, initiator_turns, next_side from errands where id = $1", [id])).rows[0];
/** Everything B is answered on the routes B reads, as text. */
async function whatBSees(y: string): Promise<string> {
  const reads = await Promise.all([
    api(app, b, "GET", "/api/sync"),
    api(app, b, "GET", "/api/agent-contacts"),
    api(app, b, "GET", `/api/agents/${y}/contacts`),
    api(app, b, "GET", "/api/social"),
  ]);
  return JSON.stringify(reads.map((r) => [r.status, r.json]));
}
const at = (ms: number) => {
  clockMs = T0 + ms;
};

describe("the hold and the post", () => {
  test("at 9.9 s nothing exists and B's every answer is as before; at 10.0 s S (X, Y speakers; A, B observers), social_opened before the opening, the row live, Y's answer queued, B's card", async () => {
    await befriend(app, a, b);
    const s = await holding();
    const before = await whatBSees(s.y);
    at(9_900);
    expect(await postOpening(deps(), s.errand.id)).toBe("early");
    expect(await count("social_pairs")).toBe(0);
    expect(await count("agent_contacts")).toBe(0);
    expect(await count("conversations where type = 'agent_social'")).toBe(0);
    expect(await whatBSees(s.y)).toBe(before);

    at(10_000);
    expect(await postOpening(deps(), s.errand.id)).toBe("posted");
    const row = await errandRow(s.errand.id);
    expect(row).toMatchObject({ state: "open", initiator_turns: 1, next_side: "target" });
    const sId = row.conversation_id as string;
    expect((await db.query("select principal_id, role from memberships where conversation_id = $1 order by role, principal_id", [sId])).rows).toEqual(
      [
        { principal_id: a.id, role: "observer" },
        { principal_id: b.id, role: "observer" },
        { principal_id: s.x, role: "speaker" },
        { principal_id: s.y, role: "speaker" },
      ].sort((p, q) => (p.role === q.role ? p.principal_id.localeCompare(q.principal_id) : p.role.localeCompare(q.role))),
    );
    const msgs = (await db.query<{ seq: string; kind: string; sender_id: string; body: { event?: string; text: string }; client_txn: string | null }>("select seq, kind, sender_id, body, client_txn from messages where conversation_id = $1 order by seq", [sId])).rows;
    expect(msgs.map((m) => [m.kind, m.body.event ?? m.body.text])).toEqual([
      ["system", "social_opened"],
      ["text", OPENING],
    ]);
    expect(msgs[1]).toMatchObject({ sender_id: s.x, client_txn: `errand:${s.errand.id}:opening` });
    expect((await db.query("select state from agent_contacts where agent_id = $1 and subject_id = $2", [s.y, s.x])).rows).toEqual([{ state: "live" }]);
    expect((await db.query("select errand_step, agent_id, conversation_id, status, lane from agent_runs where errand_id = $1", [s.errand.id])).rows).toEqual([
      { errand_step: "answer", agent_id: s.y, conversation_id: sId, status: "queued", lane: "others" },
    ]);
    expect(after).toHaveLength(1);
    expect(after[0]![1]!.queued).toMatchObject({ errand: { step: "answer", own: false, errandId: s.errand.id } });
    expect((await db.query("select owner_id, kind from errand_deliveries where errand_id = $1 and kind = 'received'", [s.errand.id])).rows).toEqual([{ owner_id: b.id, kind: "received" }]);
    // Again: nothing more (one message).
    expect(await postOpening(deps(), s.errand.id)).toBe("not_holding");
    expect(await count("messages where conversation_id = $1", [sId])).toBe(2);
  });

  test("撤回 at 5 s → withdrawn, still no S and no row, B unchanged; the post then does nothing; a 撤回 after a post answers not_found and changes nothing", async () => {
    await befriend(app, a, b);
    const s = await holding();
    const before = await whatBSees(s.y);
    at(5_000);
    expect(await withdraw(deps(), s.errand.id, b.id)).toBe("not_found");
    expect(await withdraw(deps(), s.errand.id, a.id)).toBe("withdrawn");
    expect(await errandRow(s.errand.id)).toMatchObject({ state: "ended", end_reason: "withdrawn", ended_by: a.id, conversation_id: null });
    at(10_000);
    expect(await postOpening(deps(), s.errand.id)).toBe("not_holding");
    expect(await count("social_pairs")).toBe(0);
    expect(await count("agent_contacts")).toBe(0);
    expect(await count("memberships m join conversations c on c.id = m.conversation_id where c.type = 'agent_social'")).toBe(0);
    expect(await whatBSees(s.y)).toBe(before);
    expect((await db.query("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [s.errand.id])).rows).toEqual([{ code: "withdrawn" }]);

    const t2 = await holding({ x: s.x, y: s.y });
    at(10_000);
    expect(await postOpening(deps(), t2.errand.id)).toBe("posted");
    const posted = JSON.stringify(await errandRow(t2.errand.id));
    expect(await withdraw(deps(), t2.errand.id, a.id)).toBe("not_found");
    expect(JSON.stringify(await errandRow(t2.errand.id))).toBe(posted);
  });

  test.each([
    ["when it falls due", false],
    ["long after, when it would have been lost", true],
  ])("an opening whose ask was recalled, the service stopping before it was withdrawn, ends as 撤回 ends it — %s", async (_when, late) => {
    await befriend(app, a, b);
    const s = await holding();
    const sent = await api(app, a, "POST", `/api/conversations/${s.own}/messages`, { clientTxn: `ask-${s.errand.id}`, text: "帮我约小林周末吃饭" });
    const seq = sent.json.message.seq as number;
    const asked = await db.query(
      `with r as (insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at)
                  values ('reply', 'done', $1, $5, $6, $6, 'own', 'human', now()) returning id)
       insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id)
       select $1, $2::bigint, array[$2::bigint], r.id, 'started', $3, 0, $4 from r`,
      [s.own, seq, s.errand.id, s.y, s.x, a.id],
    );
    expect(asked.rowCount).toBe(1);
    // (The recall's commit alone: what the route does after it never came.)
    await db.tx((t) => recallMessage(t, a.id, s.own, seq));
    const before = await whatBSees(s.y);
    at(late ? app.deps.config.errands.sweepMs + 80_000 : 10_000);
    expect(await postOpening(deps(), s.errand.id)).toBe("not_holding");
    expect(await errandRow(s.errand.id)).toMatchObject({ state: "ended", end_reason: "withdrawn", end_cause: null, ended_by: a.id, conversation_id: null });
    expect((await db.query("select opening_text from errands where id = $1", [s.errand.id])).rows).toEqual([{ opening_text: null }]);
    expect(await count("errand_marks where starts_with(key, $1)", [acceptedPrefix(s.errand.id)])).toBe(0);
    expect(await count("social_pairs")).toBe(0);
    expect(await whatBSees(s.y)).toBe(before);
    expect((await db.query("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [s.errand.id])).rows).toEqual([{ code: "withdrawn" }]);
    expect(after).toHaveLength(1);
    expect(after[0]![1]!.ended).toBeTruthy();
  });

  test("撤回 and the post at hold_until on two connections → exactly one wins", async () => {
    await befriend(app, a, b);
    const s = await holding();
    at(10_000);
    const [w, p] = await Promise.all([withdraw(deps(), s.errand.id, a.id), postOpening(deps(), s.errand.id)]);
    expect([w === "withdrawn", p === "posted"].filter(Boolean)).toHaveLength(1);
    const row = await errandRow(s.errand.id);
    if (w === "withdrawn") {
      expect(row.state).toBe("ended");
      expect(await count("social_pairs")).toBe(0);
    } else {
      expect(row.state).toBe("open");
      expect(await count("messages where client_txn = $1", [`errand:${s.errand.id}:opening`])).toBe(1);
    }
  });

  test("the timer and the sweep posting on two connections → one message", async () => {
    await befriend(app, a, b);
    const s = await holding();
    at(10_000);
    const outs = await Promise.all([postOpening(deps(), s.errand.id), postOpening(deps(), s.errand.id)]);
    expect(outs.sort()).toEqual(["not_holding", "posted"]);
    expect(await count("messages where client_txn = $1", [`errand:${s.errand.id}:opening`])).toBe(1);
    expect(await count("agent_runs where errand_id = $1", [s.errand.id])).toBe(1);
  });

  test("B's policy changed during the window (需要我同意) → a request, needs_approval, nothing posted: the request is the one trace", async () => {
    await befriend(app, a, b);
    const s = await holding({ policy: "ask" });
    at(10_000);
    expect(await postOpening(deps(), s.errand.id)).toBe("needs_approval");
    expect(await errandRow(s.errand.id)).toMatchObject({ state: "ended", end_reason: "needs_approval", conversation_id: null });
    expect((await db.query("select agent_id, subject_id, state from agent_contacts")).rows).toEqual([{ agent_id: s.y, subject_id: s.x, state: "requested" }]);
    expect(await count("social_pairs")).toBe(0);
    expect(requested).toEqual([{ agentId: s.y, subjectId: s.x }]);
    expect((await db.query("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [s.errand.id])).rows).toEqual([{ code: "needs_approval" }]);
    expect(after[0]![1]!.ended).not.toBeUndefined();
  });

  test("a stop during the window → declined, nothing posted", async () => {
    await befriend(app, a, b);
    const s = await holding();
    expect((await api(app, b, "PUT", `/api/bars/${a.id}`)).status).toBe(200);
    // A13a: the stop's own transaction ends the held errand `declined` (endGrants step 3); the post then finds nothing to post.
    expect(await errandRow(s.errand.id)).toMatchObject({ state: "ended", end_reason: "declined", conversation_id: null });
    at(10_000);
    expect(await postOpening(deps(), s.errand.id)).toBe("not_holding");
    expect(await errandRow(s.errand.id)).toMatchObject({ state: "ended", end_reason: "declined", conversation_id: null });
    expect(await count("social_pairs")).toBe(0);
    expect(await count("agent_contacts where state = 'live'")).toBe(0);
  });

  test("an approve after an earlier withdrawn errand yields a complete S (PA-C1)", async () => {
    const s = await holding({ policy: "ask" });
    expect(await withdraw(deps(), s.errand.id, a.id)).toBe("withdrawn");
    // X asks for access the ordinary way, B approves: S is made whole by the approval, nothing of the withdrawn errand is in it.
    await db.tx(async (t) => {
      const { addContact } = await import("../src/social/agent-contacts.ts");
      await addContact(t, config(), s.x, s.y);
    });
    const approved = await api(app, b, "POST", `/api/agent-contacts/${s.y}/${s.x}/approve`);
    expect(approved.status).toBe(200);
    const sId = approved.json.conversationId as string;
    expect(await count("memberships where conversation_id = $1", [sId])).toBe(4);
    expect((await db.query<{ e: string }>("select body ->> 'event' as e from messages where conversation_id = $1 order by seq", [sId])).rows).toEqual([{ e: "social_opened" }]);
  });

  test("SOCIAL off → unavailable (switch), nothing posted", async () => {
    await befriend(app, a, b);
    const s = await holding();
    at(10_000);
    expect(await postOpening(deps(config({ social: false })), s.errand.id)).toBe("unavailable");
    expect(await errandRow(s.errand.id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "switch" });
    expect(await count("social_pairs")).toBe(0);
  });

  test("Y paused during the window → unavailable (paused, Y's side), nothing posted: it ends at the post, not after the thread's lifetime (hardening 61)", async () => {
    await befriend(app, a, b);
    const s = await holding();
    await db.query("update agents set paused = true where principal_id = $1", [s.y]);
    at(10_000);
    expect(await postOpening(deps(), s.errand.id)).toBe("unavailable");
    expect(await errandRow(s.errand.id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "paused", conversation_id: null });
    expect((await db.query("select end_side from errands where id = $1", [s.errand.id])).rows).toEqual([{ end_side: "target" }]);
    expect(await count("social_pairs")).toBe(0);
    expect(await count("errand_deliveries where errand_id = $1 and kind = 'line' and code = 'unavailable_other'", [s.errand.id])).toBe(1);
  });

  test("held past sweepMs + 60 s → unavailable (lost), nothing posted", async () => {
    await befriend(app, a, b);
    const s = await holding();
    at(10_000 + 60_000 + 60_000 + 1);
    expect(await postOpening(deps(), s.errand.id)).toBe("unavailable");
    expect(await errandRow(s.errand.id)).toMatchObject({ state: "ended", end_cause: "lost" });
  });

  test("the same owner: posted at once, A an observer once (one membership), no card for B, the turn lane own", async () => {
    const s = await holding({ same: true });
    await db.query("update errands set hold_until = $2 where id = $1", [s.errand.id, new Date(T0)]);
    at(0);
    expect(await postOpening(deps(), s.errand.id)).toBe("posted");
    const sId = (await errandRow(s.errand.id)).conversation_id as string;
    expect((await db.query("select principal_id, role from memberships where conversation_id = $1 and role = 'observer'", [sId])).rows).toEqual([{ principal_id: a.id, role: "observer" }]);
    expect(await count("errand_deliveries where errand_id = $1 and kind = 'received'", [s.errand.id])).toBe(0);
    expect(await count("agent_contacts")).toBe(0);
    expect((await db.query("select lane from agent_runs where errand_id = $1", [s.errand.id])).rows).toEqual([{ lane: "own" }]);
  });

  test("an older done thread of the pair stops listening at this post and not before", async () => {
    await befriend(app, a, b);
    const old = await seedErrand(app, { a, b, state: "done" });
    await db.query("update errands set listening_until = now() + interval '1 day' where id = $1", [old.errand.id]);
    const s = await holding({ x: old.x, y: old.y });
    at(9_900);
    await postOpening(deps(), s.errand.id);
    expect((await db.query("select listening_until is not null as l from errands where id = $1", [old.errand.id])).rows).toEqual([{ l: true }]);
    at(10_000);
    expect(await postOpening(deps(), s.errand.id)).toBe("posted");
    expect((await db.query("select listening_until is not null as l from errands where id = $1", [old.errand.id])).rows).toEqual([{ l: false }]);
    // The pair's S as it stood: the opening joins it.
    expect((await errandRow(s.errand.id)).conversation_id).toBe(old.s);
  });

  test("A's and B's sockets receive S, social_opened and the opening, and both are told to refetch their contact lists", async () => {
    await befriend(app, a, b);
    const s = await holding();
    const sa = await connect(app, a);
    const sb = await connect(app, b);
    at(10_000);
    expect(await postOpening(deps(), s.errand.id)).toBe("posted");
    const sId = (await errandRow(s.errand.id)).conversation_id as string;
    for (const sock of [sa, sb]) {
      const conv = await sock.waitFor((e) => e.type === "conversation" && e.id === sId);
      const opened = await sock.waitFor((e) => e.type === "message" && e.message.conversationId === sId && e.message.system?.event === "social_opened");
      const opening = await sock.waitFor((e) => e.type === "message" && e.message.conversationId === sId && e.message.text === OPENING);
      expect(opened).toBeLessThan(opening);
      expect(conv).toBeGreaterThanOrEqual(0);
      await sock.waitFor((e) => e.type === "social");
    }
    // A third account hears nothing of it.
    const sc = await connect(app, c);
    expect(sc.events.filter((e) => JSON.stringify(e).includes(sId))).toEqual([]);
  });

  test("postOpening and setBar on two connections both commit (PA-I1: one lock order)", async () => {
    await befriend(app, a, b);
    const s = await holding();
    at(10_000);
    const results = await Promise.allSettled([postOpening(deps(), s.errand.id), db.tx((t) => setBar(t, b.id, a.id, "stop"))]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  });
});

describe("the service's hold timer", () => {
  test("acceptOpening's hold is posted by the timer at hold_until; 撤回 inside the window: the timer then does nothing", async () => {
    await befriend(app, a, b);
    const c1 = config({ errands: { holdSeconds: 1, revealsAt: 0.5 } });
    judge.answer(() => ({}));
    const errands = createErrands({ db, judge, config: { ...c1, judge: c1.judge }, log, conversations: app.deps.conversations, social: app.deps.social });
    const s = await seedErrand(app, { a, b, state: "drafting" });
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [s.y]);
    await db.query("update errands set notes_revision = 0 where id = $1", [s.errand.id]);
    const run = async () =>
      (
        await db.query<{ id: string }>(
          `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_revision, started_at)
           values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'opening', 0, now()) returning id`,
          [s.own, s.x, a.id, s.errand.id],
        )
      ).rows[0]!.id;
    expect(await errands.acceptOpening(await run(), OPENING)).toBe("held");
    await new Promise((r) => setTimeout(r, 1_300));
    await errands.idle();
    expect((await errandRow(s.errand.id)).state).toBe("open");
    await db.query("update agent_runs set status = 'done' where errand_id = $1", [s.errand.id]);

    const t2 = await seedErrand(app, { a, b, state: "drafting" });
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [t2.y]);
    await db.query("update errands set notes_revision = 0 where id = $1", [t2.errand.id]);
    const r2 = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_revision, started_at)
         values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'opening', 0, now()) returning id`,
        [t2.own, t2.x, a.id, t2.errand.id],
      )
    ).rows[0]!.id;
    expect(await errands.acceptOpening(r2, OPENING)).toBe("held");
    expect(await errands.withdraw(t2.errand.id, a.id)).toBe("withdrawn");
    await new Promise((r) => setTimeout(r, 1_300));
    await errands.idle();
    expect(await errandRow(t2.errand.id)).toMatchObject({ state: "ended", end_reason: "withdrawn", conversation_id: null });
    expect(await count("social_pairs where a_id in ($1, $2) or b_id in ($1, $2)", [t2.x, t2.y])).toBe(0);
  });
});
