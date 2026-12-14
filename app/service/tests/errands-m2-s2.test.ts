import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { ERRAND_LINES } from "../src/conversations/system.ts";
import type { Built } from "../src/errands/basis.ts";
import type { Db } from "../src/db.ts";
import { addAsksYou, addTargetLine, bumpCard, cardPushKey, closeOpenedErrand, deliver, deliverPending, errandWireOf, isEndingLine, markCardPush, ownerCardOf, type DeliverDeps } from "../src/errands/deliver.ts";
import { addDelivery, addReport, claimTurn, endErrand, oweFinal, queueSummary, readErrand } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { insertMessage, MESSAGE_COLUMNS, toStored, type MessageRow, type StoredMessage } from "../src/messages/model.ts";
import { syncConversation, syncView } from "../src/sync/read.ts";
import { conversationEntrySchema } from "../src/sync/routes.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, refuseFinal, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands milestone 2, S2 (docs/design/2026-12-01-errands-m2-plan.md, the task table's row S2; D2, D3, D4, D8, D12; §4): the wire. A's card
 * `{turns, nextSide, consulting, provisional, fuse, summary}`; B's card `{asking, endReport, summary}`; the vault card's notes with their
 * `version`; a line's `conversationId`; B's lines only once the thread opened; `asks_you` with `n` = the S message seq; the cards pushed again
 * after every claim; S's `consulting` in sync. Every one of them only with the clamp lifted (`built`): as shipped the wire is milestone 1's,
 * key for key (the last describe pins it), until I3's flip.
 * I3's flip: the constants are lifted, so what this file called "as shipped" — no `built` named — is pinned to the clamp (`CLAMPED`: the
 * app, the outbox's deps, the cards read); the lifted wire through the app's own routes is errands-m2-s2-lifted.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, config: SOCIAL_ON, agentWorker: false, errandsBuilt: CLAMPED });

const LIFTED = { steps: true, extensions: true } as const satisfies Built;
const log = { info: () => {}, error: () => {}, debug: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;
let pushedAgain: Array<{ conversationId: string; ownerId: string; seq: number }> = [];
const deps = (built?: Built): DeliverDeps => ({
  db,
  log,
  conversations: app.deps.conversations,
  // A hub double that completes each push it is handed (S4 fix round 1, #1: only an affirmative completion lets the card-push mark go).
  realtime: { pushNoticeAgain: async (conversationId, ownerId, seq) => (pushedAgain.push({ conversationId, ownerId, seq }), true) },
  built: built ?? CLAMPED,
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
/** The card-push mark's generation (`errand_marks.at`, exact), or null when there is none. */
const pushMark = async (errandId: string): Promise<string | null> =>
  (await db.query<{ g: string }>(`select ${exactTs("at")} as g from errand_marks where key = $1`, [cardPushKey(errandId)])).rows[0]?.g ?? null;
const cardOf = async (m: StoredMessage, built?: Built) => (await errandWireOf(db, [m], { errandsOn: true, socialOn: true, built: built ?? CLAMPED })).get(m.id)!.card as unknown as Record<string, unknown>;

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

/** Y's (or X's) text message in S, at S's next seq — posted by a run of errand `s` (its `client_txn` the run's id, as a run posts). */
async function said(s: SeededErrand, by: string, text: string): Promise<number> {
  const target = by === s.y;
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, lane, caller_id, started_at, finished_at,
                             errand_id, errand_step, errand_turn)
     select 'reply', e.conversation_id, $2, case when $3 then e.target_owner_id else e.owner_id end, 'done', 0, case when $3 then 'agent' else 'human' end,
            case when $3 and e.target_owner_id <> e.owner_id then 'others' else 'own' end, e.owner_id, now(), now(), e.id, case when $3 then 'answer' else 'step' end, 1
       from errands e where e.id = $1
     returning id`,
    [s.errand.id, by, target],
  );
  return db.tx(async (t) => (await insertMessage(t, s.s!, by, "text", { text }, rows[0]!.id, null)).seq);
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
    // I3: the ending as production makes it once built — its closing owes both finals; X's refused as production records a refusal (told).
    await db.tx((t) => endErrand(t, e, "cancelled", { by: a.id, built: LIFTED }));
    await refuseFinal(db, e, ["initiator"]);
    expect((await aCard(s, LIFTED)).summary).toBe("refused");
    expect((await bCard(s, LIFTED)).summary).toBeNull();
    const queued = await db.tx((t) => queueSummary(t, e, "initiator"));
    expect(queued).not.toBeNull();
    expect((await aCard(s, LIFTED)).summary).toBe("running");
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [queued!.run.id]);
    expect((await aCard(s, LIFTED)).summary).toBe("refused");
    // The final written as the report's post writes it once reports go by obligation (port-impl.ts: `byObligation`; the refused row
    // stays, migration 084) — the summary is written.
    await db.tx((t) => addReport(t, { errandId: e, side: "initiator", kind: "final", text: "谈到这里", byObligation: true }));
    expect((await aCard(s, LIFTED)).summary).toBeNull();
    // B's: the target's refused final, never the initiator's.
    expect((await bCard(s, LIFTED)).summary).toBeNull();
    await refuseFinal(db, e, ["target"]);
    expect((await bCard(s, LIFTED)).summary).toBe("refused");
    expect((await aCard(s, LIFTED)).summary).toBeNull();
  });
});

describe("B's card at milestone 2 (lifted)", () => {
  test("B's question stays on the card when X also asks A and goes away when the thread closes", async () => {
    const s = await delivered();
    await db.query("update errands set consulting = 'initiator', target_consults = 1, initiator_consults = 1 where id = $1", [s.errand.id]);
    expect((await bCard(s, LIFTED)).asking).toBe(true);
    await db.query("update errands set state = 'done', consulting = null where id = $1", [s.errand.id]);
    expect((await bCard(s, LIFTED)).asking).toBe(false);
  });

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

describe("fix round 2, #8: errandWireOf with lifted flags is typed with every vault note's version required", () => {
  test("a lifted consumer reads version as a string; as shipped it is optional (a compile error to read it as one) and absent", async () => {
    const s = await seedErrand(app, { a, b, state: "holding" });
    const { rows } = await db.query<{ id: string; version: string }>(`insert into owner_notes (owner_id, text, vault) values ($1, '主人的生日', true) returning id, ${exactTs("updated_at")} as version`, [a.id]);
    await db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', $2, $3, true, 'related')", [s.errand.id, rows[0]!.id, rows[0]!.version]);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 }));
    await deliver(deps(), s.errand.id);
    const vault = await noticeIn(s.own, "errand_vault");

    const lifted = (await errandWireOf(db, [vault], { errandsOn: true, built: LIFTED })).get(vault.id)!.card!;
    if (!("open" in lifted)) throw new Error("not the vault card");
    const version: string = lifted.notes[0]!.version;
    expect(version).toBe(rows[0]!.version);
    const shipped = (await errandWireOf(db, [vault], { errandsOn: true, built: CLAMPED })).get(vault.id)!.card!;
    if (!("open" in shipped)) throw new Error("not the vault card");
    // @ts-expect-error — as shipped the note's version is optional: no consumer can read it as a string.
    const none: string = shipped.notes[0]!.version;
    expect(none).toBeUndefined();
  });
});

describe("B's lines (D8: only once opened) and asks_you (D4: n = the S message seq)", () => {
  test("a B line before the thread opened is never written; once opened it reaches B alone, in B's conversation with Y, named as asked", async () => {
    const held = await seedErrand(app, { a, b, state: "holding" });
    expect(await db.tx((t) => addTargetLine(t, held.errand.id, "ended_b", LIFTED))).toBe(false);
    expect((await db.query("select count(*)::int as n from errand_deliveries where errand_id = $1", [held.errand.id])).rows[0]).toEqual({ n: 0 });

    const s = await delivered();
    await db.query("update errands set owner_name = 'Alice', target_owner_name = 'Bob', initiator_name = '小记', target_name = '阿默' where id = $1", [s.errand.id]);
    expect(await db.tx((t) => addTargetLine(t, s.errand.id, "ended_b", LIFTED))).toBe(true);
    expect(await db.tx((t) => addTargetLine(t, s.errand.id, "ended_b", LIFTED))).toBe(false);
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
    expect(await db.tx((t) => addTargetLine(t, s.errand.id, "done_b", LIFTED))).toBe(false);
  });

  test("asks_you: n is Y's message's seq in S (past smallint), only for a message of Y's in S, once; delivered to B with S on the line", async () => {
    const s = await delivered();
    await db.query("update conversations set seq = 40000 where id = $1", [s.s]);
    const ySeq = await said(s, s.y, "我问问 Bob 哪天有空");
    const xSeq = await said(s, s.x, "好的");
    expect(ySeq).toBeGreaterThan(32767);
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, xSeq, LIFTED))).toBe(false);
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, xSeq + 100, LIFTED))).toBe(false);
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, ySeq, LIFTED))).toBe(true);
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, ySeq, LIFTED))).toBe(false);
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
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, 1, LIFTED))).toBe(false);
  });

  test("fix round 1, finding 6: asks_you only for a message of Y's posted by a run of THIS errand (two errands share S)", async () => {
    const first = await delivered();
    const ySeq = await said(first, first.y, "我问问 Bob");
    await db.query("update errands set state = 'done' where id = $1", [first.errand.id]);
    const second = await seedErrand(app, { a, b, state: "open", x: first.x, y: first.y, nextSide: "target" });
    expect(second.s).toBe(first.s);
    expect(await db.tx((t) => addAsksYou(t, second.errand.id, ySeq, LIFTED))).toBe(false);
    expect(await db.tx((t) => addAsksYou(t, first.errand.id, ySeq, LIFTED))).toBe(true);
    // Y's message in S posted by no run at all (an owner's, a stray one): nothing.
    const stray = await db.tx(async (t) => (await insertMessage(t, first.s!, first.y, "text", { text: "x" }, null, null)).seq);
    expect(await db.tx((t) => addAsksYou(t, first.errand.id, stray, LIFTED))).toBe(false);
  });
});

describe("fix round 1, finding 1: a closing line waits for its side's final or its refusal (D12, lifted)", () => {
  const shown = async (conversationId: string) =>
    (await rawMessages(conversationId)).filter((m) => m.body.report === true || m.body.event === "errand_line").map((m) => (m.body.report === true ? "report" : String(m.body.code)));

  test("End: A's line and B's line are held while each side's final is owed, and each follows its own final", async () => {
    const s = await delivered();
    const e = s.errand.id;
    // I3: End's closing is part of the ending once built (store.ts `endErrand`): both finals owed, A's `ended_self` and B's `ended_b`.
    await db.tx((t) => endErrand(t, e, "cancelled", { by: a.id, built: LIFTED }));
    await deliver(deps(LIFTED), e);
    expect(await shown(s.own)).toEqual([]);
    expect(await shown(s.bOwn)).toEqual([]);
    // The sweep holds them too.
    await deliverPending(deps(LIFTED));
    expect(await shown(s.own)).toEqual([]);
    // X's final queued and running (its obligation stays until its report or a told refusal, migration 084): still held.
    expect((await db.query("select side from errand_owed where errand_id = $1 and kind = 'final' order by side", [e])).rows).toEqual([{ side: "initiator" }, { side: "target" }]);
    await db.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, lane, caller_id, started_at, errand_id, errand_step, errand_report)
       values ('reply', $1, $2, $3, 'running', 0, 'human', 'own', $3, now(), $4, 'report', 'final')`,
      [s.s, s.x, a.id, e],
    );
    await deliver(deps(LIFTED), e);
    expect(await shown(s.own)).toEqual([]);
    // X's final written: A's report, then A's line. B's still waits for Y's.
    // (Written as the report's post writes it once reports go by obligation: `byObligation`.)
    await db.tx((t) => addReport(t, { errandId: e, side: "initiator", kind: "final", text: "谈到这里", byObligation: true }));
    await deliver(deps(LIFTED), e);
    expect(await shown(s.own)).toEqual(["report", "ended_self"]);
    expect(await shown(s.bOwn)).toEqual([]);
    await db.tx((t) => addReport(t, { errandId: e, side: "target", kind: "final", text: "Y 的总结", byObligation: true }));
    await deliver(deps(LIFTED), e);
    expect(await shown(s.bOwn)).toEqual(["report", "ended_b"]);
  });

  test("an operator's ending (停用账号, B34 review B10): 「这次托办已被管理员结束。」 waits for each side's final too, and follows it", async () => {
    const s = await delivered();
    const e = s.errand.id;
    // (Its closing is part of the ending once built, as End's: both finals owed, both owners' `ended_operator`.)
    await db.tx((t) => endErrand(t, e, "unavailable", { cause: "operator", side: "initiator", built: LIFTED }));
    expect((await db.query("select side from errand_owed where errand_id = $1 and kind = 'final' order by side", [e])).rows).toEqual([{ side: "initiator" }, { side: "target" }]);
    await deliver(deps(LIFTED), e);
    expect(await shown(s.own)).toEqual([]);
    expect(await shown(s.bOwn)).toEqual([]);
    await db.tx((t) => addReport(t, { errandId: e, side: "target", kind: "final", text: "Y 的总结", byObligation: true }));
    await deliver(deps(LIFTED), e);
    expect(await shown(s.bOwn)).toEqual(["report", "ended_operator"]);
    expect(await shown(s.own)).toEqual([]);
    // And it is an ending, counted as the others are.
    expect(isEndingLine("ended_operator")).toBe(true);
  });

  test("a refused final releases its side's line; a final that is neither owed nor running holds nothing", async () => {
    const s = await delivered();
    const e = s.errand.id;
    await db.tx(async (t) => {
      await endErrand(t, e, "cancelled", { by: a.id });
      await addTargetLine(t, e, "ended_b", LIFTED);
      await oweFinal(t, e, "initiator");
    });
    await deliver(deps(LIFTED), e);
    expect(await shown(s.own)).toEqual([]);
    // Nothing owed on B's side (a same-owner thread's one final, or one never owed): B's line is not held.
    expect(await shown(s.bOwn)).toEqual(["ended_b"]);
    await refuseFinal(db, e, ["initiator"]);
    await deliver(deps(LIFTED), e);
    expect(await shown(s.own)).toEqual(["ended_self"]);
  });

  test("as shipped: the line is delivered at once, a final owed or not (milestone 1)", async () => {
    const s = await delivered();
    const e = s.errand.id;
    await db.tx(async (t) => {
      await endErrand(t, e, "cancelled", { by: a.id });
      await oweFinal(t, e, "initiator");
    });
    await deliver(deps(), e);
    expect(await shown(s.own)).toEqual(["ended_self"]);
  });
});

describe("fix round 1, finding 4: consulting is shown only while the thread is open (lifted)", () => {
  test("End while Y consults B: B's card no longer asking, A's card and S's sync consult nobody", async () => {
    const s = await delivered();
    await db.query("update errands set consulting = 'target' where id = $1", [s.errand.id]);
    expect((await bCard(s, LIFTED)).asking).toBe(true);
    await db.tx((t) => endErrand(t, s.errand.id, "cancelled", { by: a.id }));
    expect((await bCard(s, LIFTED)).asking).toBe(false);
    expect((await aCard(s, LIFTED)).consulting).toBeNull();
    for (const who of [a, b]) expect((await syncConversation(db, who.id, s.s!, app.deps.config, LIFTED))!.errand!.consulting).toBeNull();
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

  test("fix round 1, finding 2: a claim whose run's delivery was lost (a crash) is pushed by the sweep, once, from the mark its commit wrote", async () => {
    const s = await delivered();
    const e = (await readErrand(db, s.errand.id))!;
    await db.tx(async (t) => {
      expect(await claimTurn(t, { errandId: e.id, side: "target", turn: 1, revision: e.revision, threadSeq: e.threadSeq, next: "initiator", idle: false })).toBe(true);
      await markCardPush(t, e.id, LIFTED);
    });
    pushedAgain = [];
    // No delivery pending: only the mark names the errand.
    await deliverPending(deps(LIFTED));
    const aSeq = (await noticeIn(s.own, "errand")).seq;
    const bSeq = (await noticeIn(s.bOwn, "errand_received")).seq;
    expect(pushedAgain).toEqual(expect.arrayContaining([{ conversationId: s.own, ownerId: a.id, seq: aSeq }, { conversationId: s.bOwn, ownerId: b.id, seq: bSeq }]));
    expect(await pushMark(e.id)).toBeNull();
    pushedAgain = [];
    await deliverPending(deps(LIFTED));
    expect(pushedAgain).toEqual([]);
  });

  test("fix round 2, #2: a newer claim committed (another connection) after an older push read its generation: its mark survives, and the sweep pushes it", async () => {
    const s = await delivered();
    const e = (await readErrand(db, s.errand.id))!;
    await db.tx(async (t) => {
      await claimTurn(t, { errandId: e.id, side: "target", turn: 1, revision: e.revision, threadSeq: e.threadSeq, next: "initiator", idle: false });
      await markCardPush(t, e.id, LIFTED);
    });
    const older = await pushMark(e.id);
    expect(older).not.toBeNull();
    // S4 K2: what the older push renders carries the older claim's version; the newer claim, scheduled through `markCardPush`, advances it.
    const olderCopy = (await ownerCardOf(db, e.id, { errandsOn: true, socialOn: true, built: LIFTED }))!;
    // The older push's delivery: just before it lets its mark go, a newer claim commits on another connection and marks again.
    let newer: string | null = null;
    const racing: Db = {
      ...db,
      tx: (fn) => db.tx(fn),
      query: (async (sql: string, p?: unknown[]) => {
        if (typeof sql === "string" && sql.startsWith("delete from errand_marks where key = $1") && newer === null) {
          await db.tx(async (t) => {
            const now = (await readErrand(t, e.id))!;
            expect(await claimTurn(t, { errandId: e.id, side: "initiator", turn: 1, revision: now.revision, threadSeq: now.threadSeq, next: "target", idle: false })).toBe(true);
            await markCardPush(t, e.id, LIFTED);
          });
          newer = await pushMark(e.id);
        }
        return db.query(sql, p);
      }) as Db["query"],
    };
    pushedAgain = [];
    await deliver({ ...deps(LIFTED), db: racing }, e.id);
    expect(pushedAgain.length).toBeGreaterThan(0);
    expect(newer).not.toBeNull();
    expect(newer).not.toBe(older);
    // The older push cleared nothing: the newer claim's mark stands, at its generation.
    expect(await pushMark(e.id)).toBe(newer);
    pushedAgain = [];
    await deliverPending(deps(LIFTED));
    expect(pushedAgain).toEqual(expect.arrayContaining([{ conversationId: s.own, ownerId: a.id, seq: (await noticeIn(s.own, "errand")).seq }]));
    expect(await pushMark(e.id)).toBeNull();
    const newerCopy = await aCard(s, LIFTED);
    expect(newerCopy).toMatchObject({ turns: { initiator: 1, target: 1 }, nextSide: "target" });
    // A delayed copy of the older push (equal to what it rendered) is strictly older than the newer claim's: it can never restore turns 0/1.
    expect(olderCopy.version).toBeLessThan(newerCopy.version as number);
  });

  test("fix round 2, #3: a delayed response read before a claim never overwrites the claim's card (bumpCard in the claim's transaction)", async () => {
    const s = await delivered();
    const e = (await readErrand(db, s.errand.id))!;
    // A response read before the claim (立即发送's answer, a page), delayed in flight.
    const delayed = (await ownerCardOf(db, e.id, { errandsOn: true, socialOn: true, built: LIFTED }))!;
    await db.tx(async (t) => {
      expect(await claimTurn(t, { errandId: e.id, side: "target", turn: 1, revision: e.revision, threadSeq: e.threadSeq, next: "initiator", idle: false })).toBe(true);
      await bumpCard(t, e.id, LIFTED);
    });
    pushedAgain = [];
    await deliver(deps(LIFTED), e.id);
    expect(pushedAgain.length).toBeGreaterThan(0);
    const pushed = await aCard(s, LIFTED);
    expect(pushed).toMatchObject({ turns: { initiator: 0, target: 1 }, nextSide: "initiator" });
    // The client's rule (web/src/data/model.js `staleErrandCopy`: an incoming copy is stale iff its version is below the one held): the
    // delayed copy, arriving after the push, is stale — it can never put back turns 0/0 and nextSide target.
    const stale = (held: { version: unknown }, incoming: { version: unknown }) => (incoming.version as number) < (held.version as number);
    expect(delayed.version).toBeLessThan(pushed.version as number);
    expect(stale(pushed as { version: number }, delayed)).toBe(true);
  });

  test("fix round 2, #3: every S2 writer raises the card version and marks the push in its own transaction; one that writes nothing raises nothing", async () => {
    const s = await delivered();
    const version = async () => Number((await db.query<{ v: string }>("select version::text as v from errands where id = $1", [s.errand.id])).rows[0]!.v);
    let before = await version();
    expect(await db.tx((t) => addTargetLine(t, s.errand.id, "done_b", LIFTED))).toBe(true);
    expect(await version()).toBeGreaterThan(before);
    expect(await pushMark(s.errand.id)).not.toBeNull();
    before = await version();
    const ySeq = await said(s, s.y, "我问问 Bob");
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, ySeq, LIFTED))).toBe(true);
    expect(await version()).toBeGreaterThan(before);
    before = await version();
    expect(await db.tx((t) => addTargetLine(t, s.errand.id, "done_b", LIFTED))).toBe(false);
    expect(await db.tx((t) => addAsksYou(t, s.errand.id, ySeq, LIFTED))).toBe(false);
    expect(await version()).toBe(before);
  });

  test("fix round 2, #2: with realtime absent nothing is pushed, so the mark stays", async () => {
    const s = await delivered();
    await db.tx((t) => markCardPush(t, s.errand.id, LIFTED));
    const { realtime: _r, ...noRealtime } = deps(LIFTED);
    await deliver(noRealtime, s.errand.id);
    await deliverPending(noRealtime);
    expect(await pushMark(s.errand.id)).not.toBeNull();
    await deliver(deps(LIFTED), s.errand.id);
    expect(await pushMark(s.errand.id)).toBeNull();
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
    expect(Object.keys((await ownerCardOf(db, s.errand.id, { errandsOn: true, socialOn: true, built: CLAMPED }))!).sort()).toEqual(A_KEYS);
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

  test("fix round 1, finding 5: B's lines, asks_you and the stale mark write nothing (before any statement)", async () => {
    const s = await delivered();
    const ySeq = await said(s, s.y, "我问问 Bob");
    const marks = async () => (await db.query<{ n: number }>("select count(*)::int as n from errand_marks")).rows[0]!.n;
    const before = await marks();
    const statements: string[] = [];
    await db.tx(async (t) => {
      const spy = new Proxy(t, { get: (o, k) => (k === "query" ? (sql: string, p?: unknown[]) => (statements.push(sql), o.query(sql, p)) : Reflect.get(o, k)) });
      expect(await addTargetLine(spy, s.errand.id, "ended_b", CLAMPED)).toBe(false);
      expect(await addAsksYou(spy, s.errand.id, ySeq, CLAMPED)).toBe(false);
      await markCardPush(spy, s.errand.id, CLAMPED);
      await bumpCard(spy, s.errand.id, CLAMPED);
    });
    expect(statements).toEqual([]);
    expect((await db.query("select count(*)::int as n from errand_deliveries where errand_id = $1 and kind = 'line'", [s.errand.id])).rows[0]).toEqual({ n: 0 });
    expect(await marks()).toBe(before);
  });

  test("fix round 2, #1: End through the real route: no obligation, no B line, A's line delivered at once (milestone 1)", async () => {
    const s = await delivered();
    expect((await api(app, a, "POST", `/api/errands/${s.errand.id}/end`, {})).status).toBe(200);
    await app.deps.errands.idle();
    expect((await db.query("select count(*)::int as n from errand_owed where errand_id = $1", [s.errand.id])).rows[0]).toEqual({ n: 0 });
    expect((await db.query("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line'", [s.errand.id])).rows).toEqual([{ owner_id: a.id, code: "ended_self" }]);
    expect((await rawMessages(s.own)).filter((m) => m.body.event === "errand_line").map((m) => m.body.code)).toEqual(["ended_self"]);
  });

  test("fix round 2, #1: closeOpenedErrand writes nothing before any statement", async () => {
    const s = await delivered();
    const statements: string[] = [];
    await db.tx(async (t) => {
      await endErrand(t, s.errand.id, "cancelled", { by: a.id });
      const spy = new Proxy(t, { get: (o, k) => (k === "query" ? (sql: string, p?: unknown[]) => (statements.push(sql), o.query(sql, p)) : Reflect.get(o, k)) });
      expect(await closeOpenedErrand(spy, s.errand.id, { line: "ended_b", built: CLAMPED })).toBe(false);
    });
    expect(statements).toEqual([]);
  });

  test("S's errand in sync: no consulting", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await db.query("update errands set consulting = 'target' where id = $1", [s.errand.id]);
    expect((await syncConversation(db, a.id, s.s!, app.deps.config, CLAMPED))!.errand).toEqual({ id: s.errand.id, state: "open", initiatorId: s.x, targetId: s.y, nextSide: "target", idle: false, listening: false });
    expect((await api(app, a, "GET", `/api/conversations/${s.s}`)).json.errand).not.toHaveProperty("consulting");
  });
});
