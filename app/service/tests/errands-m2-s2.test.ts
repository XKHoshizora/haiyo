import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { ERRAND_LINES } from "../src/conversations/system.ts";
import type { Built } from "../src/errands/basis.ts";
import { addAsksYou, addTargetLine, deliver, errandWireOf, ownerCardOf, type DeliverDeps } from "../src/errands/deliver.ts";
import { addDelivery, addReport, claimTurn, endErrand, queueSummary, readErrand } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { insertMessage, MESSAGE_COLUMNS, toStored, type MessageRow, type StoredMessage } from "../src/messages/model.ts";
import { syncConversation, syncView } from "../src/sync/read.ts";
import { conversationEntrySchema } from "../src/sync/routes.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands milestone 2, S2 (docs/design/2026-12-01-errands-m2-plan.md, the task table's row S2; D2, D3, D4, D8, D12; §4): the wire. A's card
 * `{turns, nextSide, consulting, provisional, fuse, summary}`; B's card `{asking, endReport, summary}`; the vault card's notes with their
 * `version`; a line's `conversationId`; B's lines only once the thread opened; `asks_you` with `n` = the S message seq; the cards pushed again
 * after every claim; S's `consulting` in sync. Every one of them only with the clamp lifted (`built`): as shipped the wire is milestone 1's,
 * key for key (the last describe pins it), until I3's flip.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, config: SOCIAL_ON, agentWorker: false });

const LIFTED: Built = { steps: true, extensions: true };
const log = { info: () => {}, error: () => {}, debug: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;
let pushedAgain: Array<{ conversationId: string; ownerId: string; seq: number }> = [];
const deps = (built?: Built): DeliverDeps => ({
  db,
  log,
  conversations: app.deps.conversations,
  realtime: { pushNoticeAgain: (conversationId, ownerId, seq) => void pushedAgain.push({ conversationId, ownerId, seq }) },
  ...(built ? { built } : {}),
});

let a: Actor;
let b: Actor;
beforeEach(async () => {
  pushedAgain = [];
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});

const ownOf = async (agentId: string) => (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [agentId])).rows[0]!.c;
const rawMessages = async (conversationId: string): Promise<StoredMessage[]> =>
  (await db.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 order by m.seq`, [conversationId])).rows.map(toStored);
const noticeIn = async (conversationId: string, event: string): Promise<StoredMessage> => (await rawMessages(conversationId)).find((m) => m.kind === "system" && m.body.event === event)!;
const cardOf = async (m: StoredMessage, built?: Built) => (await errandWireOf(db, [m], { errandsOn: true, socialOn: true, ...(built ? { built } : {}) })).get(m.id)!.card as unknown as Record<string, unknown>;

/** An open thread with A's card and B's card delivered. */
async function delivered(o: { nextSide?: "initiator" | "target" } = {}): Promise<SeededErrand & { bOwn: string }> {
  const s = await seedErrand(app, { a, b, state: "open", nextSide: o.nextSide ?? "target" });
  await db.tx(async (t) => {
    await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" });
    await addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" });
  });
  await deliver(deps(), s.errand.id);
  return { ...s, bOwn: await ownOf(s.y) };
}
const aCard = (s: SeededErrand, built?: Built) => noticeIn(s.own, "errand").then((m) => cardOf(m, built));
const bCard = (s: SeededErrand & { bOwn: string }, built?: Built) => noticeIn(s.bOwn, "errand_received").then((m) => cardOf(m, built));

/** Y's (or X's) text message in S, at S's next seq. */
async function said(s: SeededErrand, by: string, text: string): Promise<number> {
  return db.tx(async (t) => (await insertMessage(t, s.s!, by, "text", { text }, null, null)).seq);
}

describe("A's card at milestone 2 (lifted)", () => {
  test("turns, nextSide, consulting, provisional and fuse as the row stands", async () => {
    const s = await delivered();
    await db.query("update errands set initiator_turns = 2, target_turns = 1, consulting = 'initiator' where id = $1", [s.errand.id]);
    expect(await aCard(s, LIFTED)).toMatchObject({ turns: { initiator: 2, target: 1 }, nextSide: "target", consulting: "initiator", provisional: false, fuse: null, summary: null });
    await db.query("update errands set state = 'done', next_side = null, consulting = null, provisional = true, fuse = 'turns' where id = $1", [s.errand.id]);
    expect(await aCard(s, LIFTED)).toMatchObject({ state: "done", nextSide: null, consulting: null, provisional: true, fuse: "turns" });
    // What 立即发送 answers with is the same card.
    expect(await ownerCardOf(db, s.errand.id, { errandsOn: true, socialOn: true, built: LIFTED })).toMatchObject({ provisional: true, fuse: "turns", turns: { initiator: 2, target: 1 } });
  });

  test("summary: refused while X's final is refused, running while the owner's press runs, null once the final is written; B's own side is B's", async () => {
    const s = await delivered();
    const e = s.errand.id;
    await db.tx((t) => endErrand(t, e, "cancelled", { by: a.id }));
    await db.query("insert into errand_owed (errand_id, side, kind, revision, upto_seq, tries, refused_at) values ($1, 'initiator', 'final', 0, 0, 1, now())", [e]);
    expect((await aCard(s, LIFTED)).summary).toBe("refused");
    expect((await bCard(s, LIFTED)).summary).toBeNull();
    const queued = await db.tx((t) => queueSummary(t, e, "initiator"));
    expect(queued).not.toBeNull();
    expect((await aCard(s, LIFTED)).summary).toBe("running");
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [queued!.run.id]);
    expect((await aCard(s, LIFTED)).summary).toBe("refused");
    await db.tx((t) => addReport(t, { errandId: e, side: "initiator", kind: "final", text: "谈到这里" }));
    expect((await aCard(s, LIFTED)).summary).toBeNull();
    // B's: the target's refused final, never the initiator's.
    await db.query("insert into errand_owed (errand_id, side, kind, revision, upto_seq, tries, refused_at) values ($1, 'target', 'final', 0, 0, 1, now())", [e]);
    expect((await bCard(s, LIFTED)).summary).toBe("refused");
    expect((await aCard(s, LIFTED)).summary).toBeNull();
  });
});

describe("B's card at milestone 2 (lifted)", () => {
  test("asking while Y consults B (not while X consults A); endReport once Y's final is written; summary of the target's side", async () => {
    const s = await delivered();
    expect(await bCard(s, LIFTED)).toMatchObject({ asking: false, endReport: false, summary: null });
    await db.query("update errands set consulting = 'target' where id = $1", [s.errand.id]);
    expect((await bCard(s, LIFTED)).asking).toBe(true);
    await db.query("update errands set consulting = 'initiator' where id = $1", [s.errand.id]);
    expect((await bCard(s, LIFTED)).asking).toBe(false);
    await db.tx(async (t) => {
      await t.query("update errands set state = 'done', consulting = null where id = $1", [s.errand.id]);
      await addReport(t, { errandId: s.errand.id, side: "initiator", kind: "final", text: "X 的总结" });
    });
    expect((await bCard(s, LIFTED)).endReport).toBe(false);
    await db.tx((t) => addReport(t, { errandId: s.errand.id, side: "target", kind: "final", text: "Y 的总结" }));
    expect((await bCard(s, LIFTED)).endReport).toBe(true);
  });
});

describe("the vault card's notes carry their version (D8, lifted)", () => {
  test("each note's version is the version it was listed at, also once the note changed since", async () => {
    const s = await seedErrand(app, { a, b, state: "holding" });
    const { rows } = await db.query<{ id: string; version: string }>(
      `insert into owner_notes (owner_id, text, vault, updated_at) values ($1, '主人的生日是五月', true, now() - interval '1 day') returning id, ${exactTs("updated_at")} as version`,
      [a.id],
    );
    const n = rows[0]!;
    await db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', $2, $3, true, 'related')", [s.errand.id, n.id, n.version]);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 }));
    await deliver(deps(), s.errand.id);
    const vault = await noticeIn(s.own, "errand_vault");
    expect(((await cardOf(vault, LIFTED)).notes as unknown[])[0]).toEqual({ kind: "owner", id: n.id, version: n.version, text: "主人的生日是五月", answer: null });
    await db.query("update owner_notes set text = '主人的生日是六月', updated_at = now() where id = $1", [n.id]);
    expect(((await cardOf(vault, LIFTED)).notes as unknown[])[0]).toEqual({ kind: "owner", id: n.id, version: n.version, text: null, answer: null });
  });
});

describe("B's lines (D8: only once opened) and asks_you (D4: n = the S message seq)", () => {
  test("a B line before the thread opened is never written; once opened it reaches B alone, in B's conversation with Y, named as asked", async () => {
    const held = await seedErrand(app, { a, b, state: "holding" });
    expect(await db.tx((t) => addTargetLine(t, held.errand.id, "ended_b"))).toBe(false);
    expect((await db.query("select count(*)::int as n from errand_deliveries where errand_id = $1", [held.errand.id])).rows[0]).toEqual({ n: 0 });

    const s = await delivered();
    await db.query("update errands set owner_name = 'Alice', target_owner_name = 'Bob', initiator_name = '小记', target_name = '阿默' where id = $1", [s.errand.id]);
    expect(await db.tx((t) => addTargetLine(t, s.errand.id, "ended_b"))).toBe(true);
    expect(await db.tx((t) => addTargetLine(t, s.errand.id, "ended_b"))).toBe(false);
    await deliver(deps(), s.errand.id);
    const line = await noticeIn(s.bOwn, "errand_line");
    expect(line.body).toMatchObject({ event: "errand_line", actorId: s.y, code: "ended_b", n: 0, text: ERRAND_LINES.ended_b!.replace("{A}", "Alice") });
    const wire = (await errandWireOf(db, [line], { errandsOn: true, built: LIFTED })).get(line.id)!;
    expect(wire).toEqual({ ownerId: b.id, card: { code: "ended_b", conversationId: s.s } });
    // Nothing for A in A's own conversation.
    expect((await rawMessages(s.own)).filter((m) => m.body.event === "errand_line")).toEqual([]);
  });

  test("a same-owner thread has no B lines (A reads A's own)", async () => {
    const s = await seedErrand(app, { a, state: "open" });
    expect(await db.tx((t) => addTargetLine(t, s.errand.id, "done_b"))).toBe(false);
  });

  test("asks_you: n is Y's message's seq in S (past smallint), only for a message of Y's in S, once; delivered to B with S on the line", async () => {
    const s = await delivered();
    await db.query("update conversations set seq = 40000 where id = $1", [s.s]);
    const ySeq = await said(s, s.y, "我问问 Bob 哪天有空");
    const xSeq = await said(s, s.x, "好的");
    expect(ySeq).toBeGreaterThan(32767);
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, xSeq))).toBe(false);
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, xSeq + 100))).toBe(false);
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, ySeq))).toBe(true);
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, ySeq))).toBe(false);
    const rows = (await db.query<{ owner_id: string; agent_id: string; code: string; n: string }>("select owner_id, agent_id, code, n::text from errand_deliveries where errand_id = $1 and kind = 'line'", [s.errand.id])).rows;
    expect(rows).toEqual([{ owner_id: b.id, agent_id: s.y, code: "asks_you", n: String(ySeq) }]);
    await deliver(deps(), s.errand.id);
    const line = await noticeIn(s.bOwn, "errand_line");
    expect(line.body).toMatchObject({ code: "asks_you", n: ySeq });
    expect((await errandWireOf(db, [line], { errandsOn: true, built: LIFTED })).get(line.id)).toEqual({ ownerId: b.id, card: { code: "asks_you", conversationId: s.s } });
    // The page B reads carries n as a number.
    const page = (await api(app, b, "GET", `/api/conversations/${s.bOwn}/messages?limit=100`)).json;
    expect(page.messages.find((m: { system?: { code?: string } }) => m.system?.code === "asks_you").system.n).toBe(ySeq);
  });

  test("asks_you before the thread opened: nothing", async () => {
    const s = await seedErrand(app, { a, b, state: "holding" });
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, 1))).toBe(false);
  });
});

describe("the cards pushed again after every claim (lifted)", () => {
  test("Y's turn claimed, then the outbox's run after commit: A's and B's cards pushed again, read with the claim", async () => {
    const s = await delivered();
    const e = (await readErrand(db, s.errand.id))!;
    expect(await db.tx((t) => claimTurn(t, { errandId: e.id, side: "target", turn: 1, revision: e.revision, threadSeq: e.threadSeq, next: "initiator", idle: false }))).toBe(true);
    pushedAgain = [];
    await deliver(deps(LIFTED), e.id);
    const aSeq = (await noticeIn(s.own, "errand")).seq;
    const bSeq = (await noticeIn(s.bOwn, "errand_received")).seq;
    expect(pushedAgain).toEqual(expect.arrayContaining([{ conversationId: s.own, ownerId: a.id, seq: aSeq }, { conversationId: s.bOwn, ownerId: b.id, seq: bSeq }]));
    expect(await aCard(s, LIFTED)).toMatchObject({ turns: { initiator: 0, target: 1 }, nextSide: "initiator" });
  });
});

describe("S's consulting in sync (lifted)", () => {
  test("each owner observing S reads who is being consulted; the schema keeps it", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await db.query("update errands set consulting = 'target' where id = $1", [s.errand.id]);
    for (const who of [a, b]) {
      const entry = await syncConversation(db, who.id, s.s!, app.deps.config, LIFTED);
      expect(entry!.errand).toEqual({ id: s.errand.id, state: "open", initiatorId: s.x, targetId: s.y, nextSide: "target", idle: false, listening: false, consulting: "target" });
      expect(conversationEntrySchema.parse(entry).errand).toMatchObject({ consulting: "target" });
      const view = await syncView(db, who.id, app.deps.config, LIFTED);
      expect(view.conversations.find((c) => c.id === s.s)!.errand!.consulting).toBe("target");
    }
    const entry = await syncConversation(db, a.id, s.s!, app.deps.config, LIFTED);
    expect(() => conversationEntrySchema.parse({ ...entry, errand: { id: "e", state: "open", initiatorId: "x", targetId: "y", nextSide: null, idle: false, listening: false, consulting: "both" } })).toThrow();
  });
});

describe("as shipped (the clamp not lifted): milestone 1's wire, key for key", () => {
  const A_KEYS = ["conversationId", "first", "holdUntil", "notes", "opening", "reason", "state", "target", "targetName", "version"];
  const B_KEYS = ["askedBy", "cause", "conversationId", "endedBy", "state", "version"];

  test("A's card, B's card, the vault card, a line: no milestone-2 key, through errandWireOf and through the page", async () => {
    const s = await delivered();
    await db.query("update errands set consulting = 'target', provisional = true where id = $1", [s.errand.id]);
    expect(Object.keys(await aCard(s)).sort()).toEqual(A_KEYS);
    expect(Object.keys(await bCard(s)).sort()).toEqual(B_KEYS);
    expect(Object.keys((await ownerCardOf(db, s.errand.id, { errandsOn: true, socialOn: true }))!).sort()).toEqual(A_KEYS);
    const page = (await api(app, a, "GET", `/api/conversations/${s.own}/messages?limit=100`)).json;
    expect(Object.keys(page.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand").system.card).sort()).toEqual(A_KEYS);
    const bPage = (await api(app, b, "GET", `/api/conversations/${s.bOwn}/messages?limit=100`)).json;
    expect(Object.keys(bPage.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand_received").system.card).sort()).toEqual(B_KEYS);

    const { rows } = await db.query<{ id: string; version: string }>(`insert into owner_notes (owner_id, text, vault) values ($1, '主人的生日', true) returning id, ${exactTs("updated_at")} as version`, [a.id]);
    await db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', $2, $3, true, 'related')", [s.errand.id, rows[0]!.id, rows[0]!.version]);
    await db.tx(async (t) => {
      await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 });
      await endErrand(t, s.errand.id, "withdrawn");
    });
    await deliver(deps(), s.errand.id);
    expect(Object.keys(((await cardOf(await noticeIn(s.own, "errand_vault"))).notes as Array<Record<string, unknown>>)[0]!).sort()).toEqual(["answer", "id", "kind", "text"]);
    expect(await cardOf(await noticeIn(s.own, "errand_line"))).toEqual({ code: "withdrawn" });
  });

  test("a claim then the outbox's run: nothing pushed again", async () => {
    const s = await delivered();
    const e = (await readErrand(db, s.errand.id))!;
    await db.tx((t) => claimTurn(t, { errandId: e.id, side: "target", turn: 1, revision: e.revision, threadSeq: e.threadSeq, next: "initiator", idle: false }));
    pushedAgain = [];
    await deliver(deps(), e.id);
    expect(pushedAgain).toEqual([]);
  });

  test("S's errand in sync: no consulting", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await db.query("update errands set consulting = 'target' where id = $1", [s.errand.id]);
    expect((await syncConversation(db, a.id, s.s!, app.deps.config))!.errand).toEqual({ id: s.errand.id, state: "open", initiatorId: s.x, targetId: s.y, nextSide: "target", idle: false, listening: false });
    expect((await api(app, a, "GET", `/api/conversations/${s.s}`)).json.errand).not.toHaveProperty("consulting");
  });
});
