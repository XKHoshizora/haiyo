import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { deliver, deliverPending, type DeliverDeps } from "../src/errands/deliver.ts";
import { addDelivery, addReport, endErrand } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { toWireForReaders } from "../src/messages/read.ts";
import { toStored, MESSAGE_COLUMNS, type MessageRow } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";


/**
 * Errands, lane A, A8a (docs/design/2026-11-28-errands-plan.md; T9, T10, T11; X17, X20): the outbox (`deliver`) and the cards' wire — what
 * each delivery stores, that every card, line and report reaches its owner alone and says what it says now, and that a delivery happens
 * once whatever runs it.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, config: SOCIAL_ON, agentWorker: false });

let logged: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void logged.push(o), error: (o: Record<string, unknown>) => void logged.push(o), debug: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;
let pushedAgain: Array<{ conversationId: string; ownerId: string; seq: number }> = [];
let receivedPushes: Array<{ conversationId: string; ownerId: string; seq: number }> = [];
const deps = (): DeliverDeps => ({
  db,
  log,
  conversations: app.deps.conversations,
  realtime: { pushNoticeAgain: (conversationId, ownerId, seq) => void pushedAgain.push({ conversationId, ownerId, seq }) },
  push: { errandReceived: (r) => void receivedPushes.push(r) },
});

let a: Actor;
let b: Actor;
let c: Actor;

beforeEach(async () => {
  logged = [];
  pushedAgain = [];
  receivedPushes = [];
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  c = await signUp(app, "carol");
});

let minutes = 0;
async function note(owner: Actor | null, agent: string | null, text: string, vault: boolean): Promise<{ id: string; version: string }> {
  minutes++;
  const { rows } = await db.query<{ id: string; version: string }>(
    agent !== null
      ? `insert into agent_notes (agent_id, text, vault, updated_at) values ($1, $2, $3, now() - interval '1 day' + make_interval(mins => $4)) returning id, ${exactTs("updated_at")} as version`
      : `insert into owner_notes (owner_id, text, vault, updated_at) values ($1, $2, $3, now() - interval '1 day' + make_interval(mins => $4)) returning id, ${exactTs("updated_at")} as version`,
    [agent ?? owner!.id, text, vault, minutes],
  );
  return rows[0]!;
}
const list = (errandId: string, revision: number, kind: "owner" | "self", n: { id: string; version: string }, vault: boolean, how: string) =>
  db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, $2, $3, $4, $5, $6, $7)", [errandId, revision, kind, n.id, n.version, vault, how]);

const rawMessages = async (conversationId: string) =>
  (await db.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 order by m.seq`, [conversationId])).rows.map(toStored);
const pageOf = async (actor: Actor, conversationId: string) => (await api(app, actor, "GET", `/api/conversations/${conversationId}/messages?limit=100`)).json;
const ownOf = async (agentId: string) => (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [agentId])).rows[0]!.c;

async function holding(): Promise<SeededErrand> {
  const s = await seedErrand(app, { a, b, state: "holding" });
  await db.query("update errands set opening_text = $2, hold_until = now() + interval '10 seconds' where id = $1", [s.errand.id, "阿默你好，我主人对花生和虾过敏。麻烦转告小林。"]);
  return s;
}

describe("what each delivery stores", () => {
  test("A's card: the stored body is only event, actorId, errandId, text; client_txn errand:<id>:card::0; one card row a thread, one message", async () => {
    const s = await holding();
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
    expect(await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }))).toBe(false);
    expect(await deliver(deps(), s.errand.id)).toBe(1);
    expect(await deliver(deps(), s.errand.id)).toBe(0);
    const msgs = (await rawMessages(s.own)).filter((m) => m.kind === "system");
    expect(msgs).toHaveLength(1);
    expect(Object.keys(msgs[0]!.body).sort()).toEqual(["actorId", "errandId", "event", "text"]);
    expect(msgs[0]!.body).toMatchObject({ event: "errand", actorId: s.x, errandId: s.errand.id });
    expect(msgs[0]!.clientTxn).toBe(`errand:${s.errand.id}:card::0`);
    expect(msgs[0]!.mentions).toBeNull();
    expect((await db.query("select count(*)::int as n from errand_deliveries where errand_id = $1 and kind = 'card'", [s.errand.id])).rows[0]).toEqual({ n: 1 });
  });

  test("the vault card stores revision, a line stores code and n — nothing else", async () => {
    const s = await holding();
    await db.tx(async (t) => {
      await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 });
      await endErrand(t, s.errand.id, "withdrawn");
    });
    expect(await deliver(deps(), s.errand.id)).toBe(2);
    const [vault, line] = (await rawMessages(s.own)).filter((m) => m.kind === "system");
    expect(Object.keys(vault!.body).sort()).toEqual(["actorId", "errandId", "event", "revision", "text"]);
    expect(vault!.body).toMatchObject({ event: "errand_vault", revision: 0 });
    expect(Object.keys(line!.body).sort()).toEqual(["actorId", "code", "errandId", "event", "n", "text"]);
    expect(line!.body).toMatchObject({ event: "errand_line", code: "withdrawn", n: 0, text: "已撤回，没有发出。" });
  });
});

describe("A's card says what the errand is now, to A alone", () => {
  test("the opening whole, every listed note at the revision (a note edited since: text null), nothing related, unsaid or staged", async () => {
    const s = await holding();
    const id = s.errand.id;
    const used = await note(a, null, "主人周末喜欢去公园", false);
    const typed = await note(a, null, "主人对花生过敏", true);
    const named = await note(null, s.x, "主人对虾过敏", true);
    const edited = await note(a, null, "主人每天早上跑步", false);
    const related = await note(a, null, "主人的生日是五月", true);
    const staged = await note(a, null, "主人住在三楼", true);
    const unsaid = await note(a, null, "主人喜欢猫", true);
    await list(id, 0, "owner", used, false, "use");
    await list(id, 0, "owner", typed, true, "typed");
    await list(id, 0, "self", named, true, "named");
    await list(id, 0, "owner", edited, false, "use");
    await list(id, 0, "owner", related, true, "related");
    await list(id, 1, "owner", staged, true, "said");
    await list(id, 0, "owner", unsaid, true, "unsaid");
    await db.query("update owner_notes set text = '主人每天晚上跑步', updated_at = now() where id = $1", [edited.id]);
    await db.tx((t) => addDelivery(t, { errandId: id, ownerId: a.id, agentId: s.x, kind: "card" }));
    await deliver(deps(), id);

    const page = await pageOf(a, s.own);
    const card = page.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand");
    const hold = (await db.query<{ h: Date }>("select hold_until as h from errands where id = $1", [id])).rows[0]!.h;
    expect(card.system.card).toEqual({
      turns: { initiator: 0, target: 0 }, nextSide: null, consulting: null, provisional: false, fuse: null, summary: null,
      state: "holding",
      reason: null,
      target: expect.objectContaining({ id: s.y, kind: "agent", ownerId: b.id }),
      opening: "阿默你好，我主人对花生和虾过敏。麻烦转告小林。",
      holdUntil: hold.toISOString(),
      notes: expect.any(Array),
      conversationId: null,
      first: true,
      // (Integration part 2, seam 4: the card's version; seam 5: Y's name as stored with the errand.)
      version: expect.any(Number),
      targetName: expect.any(String),
    });
    const notes = card.system.card.notes as Array<{ id: string; how: string; text: string | null; vault: boolean; version: string; kind: string }>;
    expect(notes.map((n) => n.id).sort()).toEqual([used.id, typed.id, named.id, edited.id].sort());
    expect(notes.find((n) => n.id === used.id)).toEqual({ kind: "owner", id: used.id, version: used.version, vault: false, how: "use", text: "主人周末喜欢去公园" });
    expect(notes.find((n) => n.id === named.id)).toEqual({ kind: "self", id: named.id, version: named.version, vault: true, how: "named", text: "主人对虾过敏" });
    expect(notes.find((n) => n.id === edited.id)!.text).toBeNull();
    // B, a third account and the Agent itself: never sent A's card (B and C are not members; the Agent is, and is sent nothing).
    const stored = (await rawMessages(s.own)).filter((m) => m.kind === "system");
    const per = await toWireForReaders(db, [a.id, s.x, b.id, c.id], stored, app.deps.config);
    expect(per.get(a.id)).toHaveLength(1);
    expect(per.get(s.x)).toEqual([]);
    expect(per.get(b.id)).toEqual([]);
    expect(per.get(c.id)).toEqual([]);
    expect((await api(app, b, "GET", `/api/conversations/${s.own}/messages`)).status).toBe(404);
  });

  test("a second errand of the same owner is not first; an ended card says its reason; first is never B's", async () => {
    const one = await holding();
    const two = await seedErrand(app, { a, x: one.x, b, state: "drafting" });
    await db.tx(async (t) => {
      await addDelivery(t, { errandId: one.errand.id, ownerId: a.id, agentId: one.x, kind: "card" });
      await addDelivery(t, { errandId: two.errand.id, ownerId: a.id, agentId: two.x, kind: "card" });
    });
    // (The two cannot both be live on one pair: the second's target is another Agent.)
    await deliver(deps(), one.errand.id);
    await deliver(deps(), two.errand.id);
    await db.tx((t) => endErrand(t, one.errand.id, "withdrawn"));
    await deliver(deps(), one.errand.id);
    const cards = (await pageOf(a, one.own)).messages.filter((m: { system?: { event: string } }) => m.system?.event === "errand");
    expect(cards.map((m: { system: { errandId: string; card: { first: boolean; state: string; reason: string | null; holdUntil: string | null } } }) => [m.system.errandId, m.system.card.first, m.system.card.state, m.system.card.reason, m.system.card.holdUntil])).toEqual([
      [one.errand.id, true, "ended", "withdrawn", null],
      [two.errand.id, false, "drafting", null, null],
    ]);
  });

  test("every read path carries the card to A and to nobody else: the page, one message, sync, catch-up, the socket", async () => {
    const s = await holding();
    const sa = await connect(app, a);
    const sb = await connect(app, b);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
    await deliver(deps(), s.errand.id);
    const pushed = await sa.next((e) => e.type === "message" && e.message.system?.event === "errand");
    expect(pushed.message.system.card.state).toBe("holding");
    const seq = pushed.message.seq as number;
    expect((await api(app, a, "GET", `/api/conversations/${s.own}/messages/${seq}`)).json.message.system.card.opening).toContain("花生");
    const sync = (await api(app, a, "GET", "/api/sync")).json;
    expect(sync.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand").system.card.state).toBe("holding");
    const caught = (await api(app, a, "POST", "/api/sync/catchup", { positions: { [s.own]: 0 } })).json;
    expect(caught.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand").system.card.state).toBe("holding");
    for (const other of [b, c]) {
      const theirs = (await api(app, other, "GET", "/api/sync")).json;
      expect(JSON.stringify(theirs)).not.toContain(s.errand.id);
      expect((await api(app, other, "POST", "/api/sync/catchup", { positions: { [s.own]: 0 } })).json.gone).toEqual([s.own]);
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(JSON.stringify(sb.events)).not.toContain(s.errand.id);
    await closeAllSockets();
  });
});

describe("B's card", () => {
  test("to B alone, in B's own conversation with Y: who asks, S, the state; the push of its own kind; endedBy relative to B", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const bOwn = await ownOf(s.y);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
    await deliver(deps(), s.errand.id);
    const stored = (await rawMessages(bOwn)).filter((m) => m.kind === "system");
    expect(stored).toHaveLength(1);
    expect(Object.keys(stored[0]!.body).sort()).toEqual(["actorId", "errandId", "event", "text"]);
    expect(receivedPushes).toEqual([{ conversationId: bOwn, ownerId: b.id, seq: stored[0]!.seq }]);
    const names = (await db.query<{ a: string; x: string }>("select pa.display_name as a, px.display_name as x from principals pa, principals px where pa.id = $1 and px.id = $2", [a.id, s.x])).rows[0]!;
    const card = () => pageOf(b, bOwn).then((p) => p.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand_received").system.card);
    expect(await card()).toEqual({ asking: false, endReport: false, summary: null, askedBy: { owner: names.a, agent: names.x }, conversationId: s.s, state: "open", cause: null, endedBy: null, version: expect.any(Number) });
    // Nothing of B's card for A (A is no member of B's conversation; the reader rule would refuse A anyway).
    const per = await toWireForReaders(db, [a.id, s.y], stored, app.deps.config);
    expect(per.get(a.id)).toEqual([]);
    expect(per.get(s.y)).toEqual([]);
    // B ends it: "you"; the card is pushed to B again (X17), the line goes to A only.
    await db.tx((t) => endErrand(t, s.errand.id, "cancelled", { by: b.id }));
    await deliver(deps(), s.errand.id);
    expect(await card()).toMatchObject({ state: "ended", endedBy: "you", cause: null });
    expect(pushedAgain).toContainEqual({ conversationId: bOwn, ownerId: b.id, seq: stored[0]!.seq });
    expect(receivedPushes).toHaveLength(1);
  });

  test("ended by A: other; Y could not answer: B's cause", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const bOwn = await ownOf(s.y);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
    await deliver(deps(), s.errand.id);
    await db.tx((t) => endErrand(t, s.errand.id, "unavailable", { cause: "others_limit", side: "target" }));
    const card = () => pageOf(b, bOwn).then((p) => p.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand_received").system.card);
    expect(await card()).toMatchObject({ state: "ended", cause: "others_limit", endedBy: null });
    const t2 = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => addDelivery(t, { errandId: t2.errand.id, ownerId: b.id, agentId: t2.y, kind: "received" }));
    await deliver(deps(), t2.errand.id);
    await db.tx((t) => endErrand(t, t2.errand.id, "cancelled", { by: a.id }));
    const p = await pageOf(b, await ownOf(t2.y));
    expect(p.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand_received").system.card).toMatchObject({ endedBy: "other", cause: null });
  });
});

describe("reports", () => {
  test("an Agent message {text, errand, report: true}, links and calls stripped, no mentions; marked report: true with errand {id, conversationId} to its owner on every path", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => addReport(t, { errandId: s.errand.id, side: "initiator", kind: "final", text: "小林说知道了 https://evil.example/x 也请 @bob 看看" }));
    const sa = await connect(app, a);
    expect(await deliver(deps(), s.errand.id)).toBe(2);
    const [report, line] = await rawMessages(s.own);
    expect(report!.kind).toBe("text");
    expect(report!.senderId).toBe(s.x);
    expect(report!.mentions).toBeNull();
    expect(Object.keys(report!.body).sort()).toEqual(["errand", "report", "text"]);
    expect(report!.body.text).not.toContain("evil.example");
    expect(report!.body.text).not.toContain("@bob");
    expect(report!.body.errand).toEqual({ id: s.errand.id, conversationId: s.s });
    expect(report!.clientTxn).toBe(`errand:${s.errand.id}:report:initiator:1`);
    expect(line!.body).toMatchObject({ event: "errand_line", code: "done" });
    const marked = { report: true, errand: { id: s.errand.id, conversationId: s.s } };
    const pushed = await sa.next((e) => e.type === "message" && e.message.seq === report!.seq);
    expect(pushed.message).toMatchObject(marked);
    expect((await pageOf(a, s.own)).messages.find((m: { seq: number }) => m.seq === report!.seq)).toMatchObject(marked);
    expect((await api(app, a, "GET", `/api/conversations/${s.own}/messages/${report!.seq}`)).json.message).toMatchObject(marked);
    expect((await api(app, a, "GET", "/api/sync")).json.messages.find((m: { seq: number; conversationId: string }) => m.conversationId === s.own && m.seq === report!.seq)).toMatchObject(marked);
    expect((await api(app, a, "POST", "/api/sync/catchup", { positions: { [s.own]: 0 } })).json.messages.find((m: { seq: number }) => m.seq === report!.seq)).toMatchObject(marked);
    // The Agent (a member) as a reader: nothing of a report (fix round 3, ruling 8: a reader that is not its owner never receives its text).
    const per = await toWireForReaders(db, [s.x], [report!], app.deps.config);
    expect(per.get(s.x)).toEqual([]);
    await closeAllSockets();
  });

  test("a line waits for that errand's and owner's pending reports: delivered first, in the same transaction", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => endErrand(t, s.errand.id, "expired"));
    await db.tx((t) => addReport(t, { errandId: s.errand.id, side: "initiator", kind: "final", uptoSeq: 0, text: "后来小林又说了一句" }));
    // The report row is younger than the line: still delivered before it.
    await db.query("update errand_deliveries set created_at = now() + interval '1 minute' where errand_id = $1 and kind = 'report'", [s.errand.id]);
    expect(await deliver(deps(), s.errand.id)).toBe(2);
    const msgs = await rawMessages(s.own);
    expect(msgs.map((m) => (m.kind === "text" ? "report" : m.body.code))).toEqual(["report", "expired"]);
  });
});

describe("once, all, in order", () => {
  test("deliver on two connections at once → one message each", async () => {
    const s = await holding();
    await db.tx(async (t) => {
      await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" });
      await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 });
      await endErrand(t, s.errand.id, "withdrawn");
    });
    const [one, two] = await Promise.all([deliver(deps(), s.errand.id), deliver(deps(), s.errand.id)]);
    expect(one + two).toBe(3);
    expect(await rawMessages(s.own)).toHaveLength(3);
    expect((await db.query("select count(*)::int as n from errand_deliveries where message_id is null")).rows[0]).toEqual({ n: 0 });
  });

  test("what a crash left after the causing commit is delivered by the sweep's pass (deliverPending)", async () => {
    const one = await holding();
    const two = await seedErrand(app, { a: c, b, state: "open" });
    await db.tx(async (t) => {
      await addDelivery(t, { errandId: one.errand.id, ownerId: a.id, agentId: one.x, kind: "card" });
      await addDelivery(t, { errandId: two.errand.id, ownerId: b.id, agentId: two.y, kind: "received" });
    });
    // (The process died here: nobody called deliver.)
    expect(await deliverPending(deps())).toBe(2);
    expect(await deliverPending(deps())).toBe(0);
  });

  for (const n of [12, 105]) {
    test(`${n} pending → all delivered, oldest first`, async () => {
      const s = await holding();
      // Vault cards of revisions 0..n-1, made in an order unlike their ids and their revisions.
      await db.query(
        `insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n, created_at)
         select $1, $2, $3, 'vault', '', i, now() - make_interval(secs => (i * 7919) % $4) from generate_series(0, $4 - 1) as i`,
        [s.errand.id, a.id, s.x, n],
      );
      expect(await deliver(deps(), s.errand.id)).toBe(n);
      const order = (await db.query<{ n: number }>("select d.n::int as n from errand_deliveries d join messages m on m.id = d.message_id order by m.seq", [])).rows.map((r) => r.n);
      const expected = (await db.query<{ n: number }>("select n::int as n from errand_deliveries order by created_at, n", [])).rows.map((r) => r.n);
      expect(order).toEqual(expected);
      expect(order).toHaveLength(n);
    });
  }
});

describe("counters and re-publishing", () => {
  test("an ending line delivered → errand_ended {reason}, and the delivered card pushed to its owner again (X17)", async () => {
    const s = await holding();
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
    await deliver(deps(), s.errand.id);
    expect(logged.filter((o) => o.metric === "errand_ended")).toEqual([]);
    const cardSeq = (await rawMessages(s.own))[0]!.seq;
    pushedAgain.length = 0;
    await db.tx((t) => endErrand(t, s.errand.id, "withdrawn"));
    await deliver(deps(), s.errand.id);
    expect(logged.filter((o) => o.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "withdrawn" }]);
    expect(pushedAgain).toEqual([{ conversationId: s.own, ownerId: a.id, seq: cardSeq }]);
    // Never a word of anyone's text in what was logged.
    expect(JSON.stringify(logged)).not.toContain("花生");
  });
});

describe("the vault card", () => {
  test("its notes and answers: related → null, 不说 → unsaid, a 说 staged at revision + 1 → said (never told); open while live", async () => {
    const s = await holding();
    const id = s.errand.id;
    const r1 = await note(a, null, "主人的生日是五月二号", true);
    const r2 = await note(a, null, "主人住在三楼", true);
    const r3 = await note(null, s.x, "主人怕狗", true);
    const typed = await note(a, null, "主人对花生过敏", true);
    await list(id, 0, "owner", r1, true, "related");
    await list(id, 1, "owner", r2, true, "said");
    await list(id, 0, "self", r3, true, "unsaid");
    await list(id, 0, "owner", typed, true, "typed");
    await db.tx((t) => addDelivery(t, { errandId: id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 }));
    await deliver(deps(), id);
    const card = async () => (await pageOf(a, s.own)).messages.find((m: { system?: { event: string } }) => m.system?.event === "errand_vault").system.card;
    const got = await card();
    expect(got.open).toBe(true);
    expect([...got.notes].sort((x: { id: string }, y: { id: string }) => x.id.localeCompare(y.id))).toEqual(
      [
        { kind: "owner", id: r1.id, version: r1.version, text: "主人的生日是五月二号", answer: null },
        { kind: "owner", id: r2.id, version: r2.version, text: "主人住在三楼", answer: "said" },
        { kind: "self", id: r3.id, version: r3.version, text: "主人怕狗", answer: "unsaid" },
      ].sort((x, y) => x.id.localeCompare(y.id)),
    );
    await db.tx((t) => endErrand(t, id, "withdrawn"));
    expect((await card()).open).toBe(false);
  });

  test("told only when the 说 is in the disclosed set AND a message X posted in S in this exchange holds the note", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const id = s.errand.id;
    const said = await note(a, null, "主人下周三要去北京出差", true);
    // The 说 joined the set (revision 1 reached: A14's extension at M2), and X's step of revision 1 posted in S.
    await db.query("update errands set revision = 1 where id = $1", [id]);
    await list(id, 1, "owner", said, true, "said");
    await db.tx((t) => addDelivery(t, { errandId: id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 }));
    await deliver(deps(), id);
    const answer = async () => (await pageOf(a, s.own)).messages.find((m: { system?: { event: string } }) => m.system?.event === "errand_vault").system.card.notes[0].answer;
    expect(await answer()).toBe("said");
    const post = async (text: string, revision: number) => {
      const run = await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_turn, errand_revision)
         values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'step', 1, $5) returning id`,
        [s.s, s.x, a.id, id, revision],
      );
      const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [s.s])).rows[0]!.seq);
      await db.query("insert into messages (conversation_id, seq, sender_id, kind, body, client_txn) values ($1, $2, $3, 'text', jsonb_build_object('text', $4::text), $5)", [s.s, seq, s.x, text, run.rows[0]!.id]);
    };
    await post("小林你好，我主人想约个时间。", 1);
    expect(await answer()).toBe("said");
    await post("我主人下周三要去北京出差，周末再约。", 0);
    expect(await answer()).toBe("said");
    await post("我主人下周三要去北京出差，周末再约。", 1);
    expect(await answer()).toBe("told");
  });
});
