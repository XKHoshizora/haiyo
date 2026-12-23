import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import type { Tx } from "../src/db.ts";
import { deliver } from "../src/errands/deliver.ts";
import { startNotesPass, notesPass, type NotesDeps } from "../src/errands/notes.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery, endErrand, readErrand } from "../src/errands/store.ts";
import { sweep } from "../src/errands/sweep.ts";
import type { ErrandState } from "../src/errands/types.ts";
import type { Judge } from "../src/judge/client.ts";
import type { StoredMessage } from "../src/messages/model.ts";
import { applyPolicy, interruptOthersRuns, removeContact, setBar } from "../src/social/agent-contacts.ts";
import { blockPrincipal } from "../src/social/blocks.ts";
import { unfriend } from "../src/social/friends.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { endDeferred } from "../src/errands/deferred.ts";
import { postFinal, type SeededErrand, seedErrand, setOwed } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";


/**
 * Errands, lane A, fix round 5 (the review of block 4, findings 1, 4, 5, 8).
 *  1. The asking owner learns only `unavailable` (R2): an errand that ends because the OTHER side ended access reads, to its owner, exactly
 *     what an `unavailable` of the other side reads — the line (its text and code, on the page and as published), the card's `reason` —
 *     while the stored reason stays `declined`; the owner's own endings of access keep `declined`.
 *  2. The post re-checks the operator's disable: X or Y disabled during the hold → nothing posted, `declined` (the outcome a disable gives an
 *     errand, social/agent-contacts.ts `interruptOthersRuns`) — Y's the other side's (A reads `unavailable`); the sweep's post the same.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 100_000,
};
const judge = scriptedJudge();
const { app, db } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  judge,
  agentWorker: false,
  config: { ...SOCIAL_ON, judge: JUDGE },
});
const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;

let a: Actor;
let b: Actor;
beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({}));
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  await befriend(app, a, b);
});

/** What `deliver` published (the hub's input: the stored messages as they go to the sockets). */
let published: StoredMessage[] = [];
const deliverAll = (id: string) => deliver({ db, log, conversations: { publish: (p) => void published.push(...p.messages) } }, id);

/**
 * X's errand toward Y in `state` with A's card delivered, X's row on Y live (`basis`), and — open — Y's answer queued in S (lane `others`,
 * what an operator's disable of Y cancels).
 */
async function errandIn(state: ErrandState, o: { basis?: "approved" | "contacts"; x?: string; y?: string; owner?: Actor; other?: Actor } = {}): Promise<SeededErrand> {
  const owner = o.owner ?? a;
  const other = o.other ?? b;
  const s = await seedErrand(app, { a: owner, b: other, state, ...(o.x ? { x: o.x } : {}), ...(o.y ? { y: o.y } : {}), ...(state === "open" ? { nextSide: "target" as const } : {}) });
  await db.query(
    `insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', $4)
     on conflict (agent_id, subject_id) do update set state = 'live', basis = excluded.basis, end_reason = null`,
    [s.y, s.x, owner.id, o.basis ?? "approved"],
  );
  if (state === "holding") await db.query("update errands set opening_text = '你好', hold_until = now() + interval '10 seconds' where id = $1", [s.errand.id]);
  if (state === "open") {
    await db.query(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_turn, errand_revision)
       values ('reply', 'queued', $1, $2, $3, $4, 'others', 'agent', 0, '{}', $5, 'answer', 1, 0)`,
      [s.s, s.y, other.id, owner.id, s.errand.id],
    );
  }
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: owner.id, agentId: s.x, kind: "card" }));
  await deliverAll(s.errand.id);
  return s;
}

/** What the errand's owner reads of its ending: the line (text, and its notice without the errand's id) as the page serves it, and the card's state and reason. */
async function ownerReads(s: SeededErrand, owner: Actor = a) {
  const page = (await api(app, owner, "GET", `/api/conversations/${s.own}/messages?limit=100`)).json.messages as Array<{ text: string; system?: Record<string, unknown> & { card?: Record<string, unknown> } }>;
  const mine = page.filter((m) => m.system?.errandId === s.errand.id);
  const line = mine.filter((m) => m.system!.event === "errand_line");
  expect(line).toHaveLength(1);
  const card = mine.find((m) => m.system!.event === "errand")!.system!.card!;
  const { errandId: _id, ...notice } = line[0]!.system!;
  const sent = published.filter((m) => m.body.errandId === s.errand.id && m.body.event === "errand_line").map((m) => ({ code: m.body.code, text: m.body.text }));
  return { text: line[0]!.text, notice, card: { state: card.state, reason: card.reason }, published: sent };
}

/** What the owner reads of an errand of the same pair that ended `unavailable` on the other side (Y could not answer): the reference. */
async function unavailableReads(s: SeededErrand, owner: Actor = a, other: Actor = b) {
  const ref = await seedErrand(app, { a: owner, b: other, x: s.x, y: s.y, state: "drafting" });
  await db.tx((t) => addDelivery(t, { errandId: ref.errand.id, ownerId: owner.id, agentId: s.x, kind: "card" }));
  await deliverAll(ref.errand.id);
  await db.tx((t) => endErrand(t, ref.errand.id, "unavailable", { cause: "paused", side: "target" }));
  await deliverAll(ref.errand.id);
  return ownerReads(ref, owner);
}

const stored = async (id: string) => (await db.query("select state, end_reason from errands where id = $1", [id])).rows[0];

type Ending = (t: Tx, s: SeededErrand) => Promise<unknown>;
/** Endings of access by the OTHER side (B, or the operator on B's Agent), each with the errand states it ends. */
const OTHER_SIDE: Record<string, { end: Ending; states: readonly ErrandState[]; basis?: "contacts" }> = {
  "B stops A (停止往来)": { end: (t) => setBar(t, b.id, a.id, "stop"), states: ["drafting", "holding", "open"] },
  "B blocks A": { end: (t) => blockPrincipal(t, b.id, a.id), states: ["drafting", "holding", "open"] },
  "B blocks X": { end: (t, s) => blockPrincipal(t, b.id, s.x), states: ["drafting", "holding", "open"] },
  "B removes X": { end: (t, s) => removeContact(t, b.id, s.y, s.x), states: ["drafting", "holding", "open"] },
  "B narrows Y's policy": { end: (t, s) => applyPolicy(t, b.id, s.y, { policy: "ask", picked: false, picks: [] }, { dryRun: false }), states: ["drafting", "holding", "open"], basis: "contacts" },
  "B unfriends A": { end: (t) => unfriend(t, b.id, a.id), states: ["drafting", "holding", "open"], basis: "contacts" },
  "the operator disables Y": {
    end: async (t, s) => {
      await t.query("update agents set disabled_at = now() where principal_id = $1", [s.y]);
      return interruptOthersRuns(t, s.y);
    },
    states: ["open"],
  },
};

describe("1. an ending of access by the other side reads, to the asking owner, exactly as unavailable", () => {
  beforeEach(() => {
    published = [];
  });
  for (const [name, { end, states, basis }] of Object.entries(OTHER_SIDE)) {
    for (const state of states) {
      test(`${name}, ${state} → stored declined; A's line, its published copy and A's card read as unavailable`, async () => {
        const s = await errandIn(state, basis ? { basis } : {});
        await db.tx((t) => end(t, s));
        await endDeferred({ db }, s.errand.id);
        expect(await stored(s.errand.id)).toEqual({ state: "ended", end_reason: "declined" });
        if (state === "open") await postFinal(db, s.errand.id);
        await deliverAll(s.errand.id);
        const got = await ownerReads(s);
        expect(got.notice).toMatchObject({ event: "errand_line", code: "unavailable_other", card: { code: "unavailable_other" } });
        expect(got.card).toEqual({ state: "ended", reason: "unavailable" });
        const expected = await unavailableReads(s);
        // Only an already open thread has a conversation to link to.
        if (state === "open") expected.notice.card!.conversationId = s.s;
        expect(got).toEqual(expected);
      });
    }
  }

  test("B's errand toward A's Agent, A stops B: B reads unavailable (the other side for B)", async () => {
    const s = await errandIn("drafting", { owner: b, other: a });
    await db.tx((t) => setBar(t, a.id, b.id, "stop"));
    await deliverAll(s.errand.id);
    const got = await ownerReads(s, b);
    expect(got.card.reason).toBe("unavailable");
    expect(got).toEqual(await unavailableReads(s, b, a));
  });

  test("B's card is as before: ended, no cause, no endedBy", async () => {
    const s = await errandIn("open");
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
    await deliverAll(s.errand.id);
    await db.tx((t) => setBar(t, b.id, a.id, "stop"));
    await endDeferred({ db }, s.errand.id);
    await deliverAll(s.errand.id);
    const yOwn = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [s.y])).rows[0]!.c;
    const card = (await api(app, b, "GET", `/api/conversations/${yOwn}/messages?limit=100`)).json.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand_received");
    expect(card.system.card).toEqual({ asking: false, endReport: false, summary: "running", askedBy: expect.any(Object), conversationId: s.s, state: "ended", cause: null, endedBy: null, version: expect.any(Number) });
  });
});

/** A's own endings of access: what the design gives them, `declined` (「发不出去：现在不能和〈Y〉往来。」). */
const OWN: Record<string, Ending> = {
  "A stops B": (t) => setBar(t, a.id, b.id, "stop"),
  "A blocks B": (t) => blockPrincipal(t, a.id, b.id),
  "A blocks Y": (t, s) => blockPrincipal(t, a.id, s.y),
};

describe("1. the asking owner's own endings of access keep declined", () => {
  beforeEach(() => {
    published = [];
  });
  for (const [name, end] of Object.entries(OWN)) {
    test(`${name} → A's line declined, A's card reason declined`, async () => {
      const s = await errandIn("holding");
      await db.tx((t) => end(t, s));
      await deliverAll(s.errand.id);
      const got = await ownerReads(s);
      expect(got.notice).toMatchObject({ code: "declined", card: { code: "declined" } });
      expect(got.text).toMatch(/^发不出去：现在不能和\S.*\S往来。$/);
      expect(got.card).toEqual({ state: "ended", reason: "declined" });
      expect(got.published).toEqual([{ code: "declined", text: got.text }]);
    });
  }

  test("B's 结束 of an open thread keeps ended_other", async () => {
    const s = await errandIn("open");
    await db.tx((t) => endErrand(t, s.errand.id, "cancelled", { by: b.id }));
    await postFinal(db, s.errand.id);
    await deliverAll(s.errand.id);
    const got = await ownerReads(s);
    expect(got.notice).toMatchObject({ code: "ended_other" });
    expect(got.text).toBe("对方结束了这次对话。");
    expect(got.card).toEqual({ state: "ended", reason: "cancelled" });
  });
});

const T0 = Date.parse("2026-11-29T03:00:00.000Z");
let clockMs = T0;
const postDeps = (): PostDeps => ({ db, config: app.deps.config, log, now: () => clockMs, conversations: app.deps.conversations, social: app.deps.social });
const OPENING = "阿默你好，我主人想约小林周末一起吃饭。";

/** A held opening due at T0 + 10 s (cross-owner unless `same`: B's friend A let in by Y's `contacts`), its acceptance recorded, A's card delivered. */
async function held(o: { same?: boolean } = {}): Promise<SeededErrand> {
  const s = await seedErrand(app, { a, ...(o.same ? {} : { b }), state: "holding" });
  await db.query("update errands set opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [s.errand.id, OPENING, new Date(T0 + 10_000)]);
  await db.tx((t) => recordAccepted(t, s.errand.id, new Date(T0)));
  if (!o.same) await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [s.y]);
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
  await deliverAll(s.errand.id);
  return s;
}
const nothingPosted = async (s: SeededErrand) => {
  expect((await db.query("select count(*)::int as n from messages where client_txn = $1", [`errand:${s.errand.id}:opening`])).rows[0]!.n).toBe(0);
  expect((await db.query("select conversation_id from errands where id = $1", [s.errand.id])).rows[0]!.conversation_id).toBeNull();
  expect((await db.query("select count(*)::int as n from agent_runs where errand_id = $1", [s.errand.id])).rows[0]!.n).toBe(0);
};
const ending = async (id: string) => (await db.query("select state, end_reason, end_side from errands where id = $1", [id])).rows[0];
const disable = (agentId: string) => db.query("update agents set disabled_at = now() where principal_id = $1", [agentId]);

describe("2. the post re-checks the operator's disable under its locks", () => {
  beforeEach(() => {
    published = [];
    clockMs = T0;
  });
  for (const same of [false, true]) {
    const kind = same ? "same owner" : "cross-owner";
    // (Integration part 2, seam 5: the operator's disable of X itself is X's side — A reads 「〈X〉现在没法继续」, `unavailable_self`, and the
    // card's reason `unavailable` — never `declined`, which would tell A that the other side refused.)
    test(`${kind}: X disabled during the hold → nothing posted, declined on X's side (A reads unavailable_self)`, async () => {
      const s = await held({ same });
      await disable(s.x);
      clockMs = T0 + 10_000;
      expect(await postOpening(postDeps(), s.errand.id)).toBe("declined");
      await nothingPosted(s);
      expect(await ending(s.errand.id)).toEqual({ state: "ended", end_reason: "declined", end_side: "initiator" });
      await deliverAll(s.errand.id);
      const got = await ownerReads(s);
      expect(got.notice).toMatchObject({ code: "unavailable_self" });
      expect(got.card).toEqual({ state: "ended", reason: "unavailable" });
    });

    test(`${kind}: Y disabled during the hold → nothing posted, declined on the other side (A reads unavailable)`, async () => {
      const s = await held({ same });
      await disable(s.y);
      clockMs = T0 + 10_000;
      expect(await postOpening(postDeps(), s.errand.id)).toBe("declined");
      await nothingPosted(s);
      expect(await ending(s.errand.id)).toEqual({ state: "ended", end_reason: "declined", end_side: "target" });
      await deliverAll(s.errand.id);
      const got = await ownerReads(s);
      expect(got.notice).toMatchObject({ code: "unavailable_other" });
      expect(got.card).toEqual({ state: "ended", reason: "unavailable" });
    });
  }

  test("the sweep's post of a hold that fell due: X disabled → nothing posted, declined; Y disabled → the same, on the other side", async () => {
    const sx = await held();
    await disable(sx.x);
    const c = await signUp(app, "carol");
    await befriend(app, a, c);
    const b0 = b;
    b = c;
    const sy = await held();
    b = b0;
    await disable(sy.y);
    clockMs = T0 + 30_000;
    const swept = await sweep({ db, config: app.deps.config, log, now: () => clockMs, post: (id) => postOpening(postDeps(), id), notesPass: () => {} });
    expect(swept.posted).toBe(2);
    await nothingPosted(sx);
    await nothingPosted(sy);
    expect(await ending(sx.errand.id)).toEqual({ state: "ended", end_reason: "declined", end_side: "initiator" });
    expect(await ending(sy.errand.id)).toEqual({ state: "ended", end_reason: "declined", end_side: "target" });
  });

  test("control: nothing disabled → posted", async () => {
    const s = await held();
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), s.errand.id)).toBe("posted");
  });
});

const notesConfig = (): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  errands: { ...app.deps.config.errands, enabled: true, useAt: 0.5, typedAt: 0.5, namedAt: 0.5, relatedAt: 0.5 },
});
/** Every batched question answered 0.9 (`use` of an ordinary note, `related` of a vault note); the vault note question left unanswered. */
const allYes = (state: string, questions: readonly { key: string }[]): ScriptedAnswers =>
  state.startsWith("{") ? Object.fromEntries(questions.map((q) => [q.key, 0.9])) : {};
/** A judge that waits at its first call until `release()`; `entered` resolves once a call is waiting. */
function gatedJudge() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const inside = new Promise<void>((r) => (entered = r));
  const j: Judge = {
    async ask(state, questions, signal) {
      entered();
      await gate;
      return judge.answer(allYes).ask(state, questions, signal);
    },
  };
  return { j, release, inside };
}
let queuedTold: unknown[] = [];
const notesDeps = (j: Judge): NotesDeps => ({ db, judge: j, config: notesConfig(), log, afterCommit: (_id, o) => void queuedTold.push(o?.queued) });

/** A drafting errand with the opening owed, an ordinary note and a vault note of A's (each would be listed: `use`, `related` with a vault card). */
async function drafting(): Promise<SeededErrand> {
  const s = await seedErrand(app, { a, b });
  await setOwed(db, s.errand.id, "initiator", "opening");
  await db.query("insert into owner_notes (owner_id, text, vault, updated_at) values ($1, '周六有空', false, now() - interval '1 day')", [a.id]);
  await db.query("insert into owner_notes (owner_id, text, vault, updated_at) values ($1, '第一件事', true, now() - interval '1 day')", [a.id]);
  return s;
}
const wroteNothing = async (s: SeededErrand) => {
  expect((await db.query("select count(*)::int as n from errand_notes where errand_id = $1", [s.errand.id])).rows[0]!.n).toBe(0);
  expect((await db.query("select kind from errand_deliveries where errand_id = $1 and kind = 'vault'", [s.errand.id])).rows).toEqual([]);
  const e = (await readErrand(db, s.errand.id))!;
  expect(e.notesRevision).toBe(-1);
  expect([e.initiatorOwed, e.targetOwed]).toEqual([null, null]);
  expect((await db.query("select count(*)::int as n from agent_runs where errand_id = $1", [s.errand.id])).rows[0]!.n).toBe(0);
  expect(queuedTold).toEqual([]);
};

describe("3. a notes pass that finishes after the errand ended writes nothing", () => {
  beforeEach(() => {
    queuedTold = [];
    clockMs = T0;
  });

  test("control: the same pass on a live errand lists both notes, offers the vault card and queues the opening", async () => {
    const s = await drafting();
    expect(await notesPass(notesDeps(judge.answer(allYes)), s.errand.id, 0, { full: "让阿默去商量一下" })).toBe("done");
    expect((await db.query("select how from errand_notes where errand_id = $1 order by how", [s.errand.id])).rows).toEqual([{ how: "related" }, { how: "use" }]);
    expect((await db.query("select count(*)::int as n from errand_deliveries where errand_id = $1 and kind = 'vault'", [s.errand.id])).rows[0]!.n).toBe(1);
    expect(queuedTold).toHaveLength(1);
  });

  test("withdrawn while the pass waits on the judge → the pass is lost: no note listed, no vault card, nothing owed or queued", async () => {
    const s = await drafting();
    const { j, release, inside } = gatedJudge();
    const pass = notesPass(notesDeps(j), s.errand.id, 0, { full: "让阿默去商量一下" });
    await inside;
    await db.tx((t) => endErrand(t, s.errand.id, "withdrawn", { by: a.id }));
    release();
    expect(await pass).toBe("lost");
    await wroteNothing(s);
  });

  test("a pass the sweep started, the errand ended (lost) meanwhile → nothing written", async () => {
    const s = await drafting();
    const { j, release, inside } = gatedJudge();
    const started: Array<Promise<unknown>> = [];
    await sweep({ db, config: notesConfig(), log, now: () => clockMs, post: async () => {}, notesPass: (id) => void started.push(startNotesPass(notesDeps(j), id)) });
    expect(started).toHaveLength(1);
    await inside;
    await db.tx((t) => endErrand(t, s.errand.id, "unavailable", { cause: "lost", side: "initiator" }));
    release();
    expect(await started[0]).toBe("lost");
    await wroteNothing(s);
  });

  test("the sweep: an open thread past its lifetime with Y's answer owed and Y idle → settles at the hours fuse without an answer run", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await db.query("update errands set opened_at = $2 where id = $1", [s.errand.id, new Date(T0 - 72 * 3_600_000)]);
    await setOwed(db, s.errand.id, "target", "answer");
    const told: unknown[] = [];
    const swept = await sweep({ db, config: notesConfig(), log, now: () => clockMs, post: async () => {}, notesPass: () => {}, afterCommit: (_id, o) => void told.push(o?.queued) });
    expect(swept).toMatchObject({ fused: 1 });
    expect(await ending(s.errand.id)).toMatchObject({ state: "done", end_reason: null });
    expect((await db.query("select count(*)::int as n from agent_runs where errand_id = $1 and errand_step <> 'report'", [s.errand.id])).rows[0]!.n).toBe(0);
    for (const q of told) if (q != null) expect(q).toMatchObject({ errand: { step: "final" } });
  });
});
