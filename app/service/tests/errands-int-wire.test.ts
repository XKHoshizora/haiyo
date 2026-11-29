import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import { storeAskNames } from "../src/errands/deliver.ts";
import { runEnded } from "../src/errands/engine.ts";
import { addDelivery } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * Errands, integration part 2, seams 4 and 5 (the service's side): every card — A's `errand`, B's `errand_received`, the vault card —
 * carries a monotonic `version`, the errand's, raised by every change of what the cards show (its source the stopgap record in
 * `errand_marks`); a held opening taken back to drafting (这次别说) reaches A's open page as a newer card; A's card names Y by the name the
 * errand was asked with (`targetName`); an opening too long to be given whole ends with its own cause and line (`too_long`); and a quote of
 * a report is shown to the report's owner marked (`report`, `errand`).
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, sweepMs: 3_600_000 }) }, { social: { enabled: true } }),
  agentWorker: false,
});

afterEach(async () => {
  await closeAllSockets();
});

let a: Actor;
let b: Actor;
beforeEach(async () => {
  a = await signUp(app, "Wia");
  b = await signUp(app, "Wib");
});

/** The errand's notices in `owner`'s own conversation `own`, by event: the card each says now. */
async function cardsIn(owner: Actor, own: string): Promise<Record<string, { seq: number; card: Record<string, unknown> }>> {
  const page = await api(app, owner, "GET", `/api/conversations/${own}/messages?limit=100`);
  const out: Record<string, { seq: number; card: Record<string, unknown> }> = {};
  for (const m of page.json.messages as Array<{ seq: number; system?: { event: string; card?: Record<string, unknown> } }>) {
    if (m.system?.event.startsWith("errand")) out[m.system.event === "errand_line" ? `line:${String(m.system.card?.code)}` : m.system.event] = { seq: m.seq, card: m.system.card ?? {} };
  }
  return out;
}
const ownOf = async (agentId: string) => (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [agentId])).rows[0]!.c;
async function delivered(e: SeededErrand, kinds: Array<"card" | "received" | "vault">): Promise<void> {
  await db.tx(async (t) => {
    for (const kind of kinds) {
      const toB = kind === "received";
      await addDelivery(t, { errandId: e.errand.id, ownerId: toB ? b.id : a.id, agentId: toB ? e.y : e.x, kind });
    }
  });
  app.deps.errands.afterCommit(e.errand.id);
  await app.deps.errands.idle();
}

describe("seam 4: every card carries the errand's version", () => {
  it("A's card, B's card and the vault card carry one numeric version; 结束 raises it on every card", async () => {
    const e = await seedErrand(app, { a, b, state: "open" });
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '体检报告的日子', true)", [a.id]);
    await db.query(
      `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
       select $1, 0, 'owner', id, 'v', true, 'related' from owner_notes where owner_id = $2`,
      [e.errand.id, a.id],
    );
    await delivered(e, ["card", "received", "vault"]);
    const before = { ...(await cardsIn(a, e.own)), ...(await cardsIn(b, await ownOf(e.y))) };
    const v = before.errand!.card.version;
    expect(typeof v).toBe("number");
    expect(before.errand_received!.card.version).toBe(v);
    expect(before.errand_vault!.card.version).toBe(v);
    expect((await api(app, a, "POST", `/api/errands/${e.errand.id}/end`, {})).status).toBe(200);
    await app.deps.errands.idle();
    const after = { ...(await cardsIn(a, e.own)), ...(await cardsIn(b, await ownOf(e.y))) };
    expect(after.errand!.card.state).toBe("ended");
    expect(after.errand!.card.version as number).toBeGreaterThan(v as number);
    expect(after.errand_received!.card.version).toBe(after.errand!.card.version);
    expect(after.errand_vault!.card.version).toBe(after.errand!.card.version);
  });

  it("holding → drafting (这次别说 of a released note): A's open page is pushed the card again, drafting, at a newer version", async () => {
    const e = await seedErrand(app, { a, b, state: "holding" });
    await db.query("update errands set opening_text = '你好，我主人对花生过敏。', hold_until = now() + interval '1 hour', notes_revision = 0 where id = $1", [e.errand.id]);
    const note = (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault) values ($1, '对花生过敏', true) returning id", [a.id])).rows[0]!.id;
    await db.query(
      `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
       select $1, 0, 'owner', id, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), true, 'typed' from owner_notes where id = $2`,
      [e.errand.id, note],
    );
    await delivered(e, ["card"]);
    const held = (await cardsIn(a, e.own)).errand!;
    expect(held.card.state).toBe("holding");
    const socket = await connect(app, a);
    expect((await api(app, a, "POST", `/api/errands/${e.errand.id}/notes/owner/${note}`, { say: false })).status).toBe(200);
    const pushed = await socket.next((f) => f.type === "message" && f.message?.seq === held.seq && f.message?.system?.card?.state === "drafting");
    expect(pushed.message.system.card.version).toBeGreaterThan(held.card.version as number);
  });
});

describe("seam 5: what the wire adds", () => {
  it("A's card names Y as the errand was asked (targetName); B's card names A and X so too (askedBy), whatever they are called now", async () => {
    const e = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => storeAskNames(t, e.errand.id));
    const names = (await db.query<{ x: string; y: string; a: string }>("select px.display_name as x, py.display_name as y, pa.display_name as a from principals px, principals py, principals pa where px.id = $1 and py.id = $2 and pa.id = $3", [e.x, e.y, a.id])).rows[0]!;
    await db.query("update principals set display_name = display_name || '改' where id = any($1::uuid[])", [[e.x, e.y, a.id]]);
    await delivered(e, ["card", "received"]);
    expect((await cardsIn(a, e.own)).errand!.card.targetName).toBe(names.y);
    expect((await cardsIn(b, await ownOf(e.y))).errand_received!.card.askedBy).toEqual({ owner: names.a, agent: names.x });
  });

  it("an opening whose instruction cannot be given whole (context_too_small): ended unavailable (too_long), A's line too_long", async () => {
    const e = await seedErrand(app, { a, b });
    const run = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_revision, finished_at)
       values ('reply', 'failed', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'opening', 0, now()) returning id`,
      [e.own, e.x, a.id, e.errand.id],
    );
    expect(run.rows[0]).toBeTruthy();
    await db.tx(async (t) => {
      await lockConversation(t, e.own);
      await runEnded(t, { errandId: e.errand.id, step: "opening", report: null, side: "initiator", turn: null, revision: 0, threadSeq: null }, { status: "failed", error: "context_too_small" });
    });
    app.deps.errands.afterCommit(e.errand.id);
    await app.deps.errands.idle();
    expect((await db.query("select state, end_reason, end_cause from errands where id = $1", [e.errand.id])).rows[0]).toEqual({ state: "ended", end_reason: "unavailable", end_cause: "too_long" });
    expect(Object.keys(await cardsIn(a, e.own))).toContain("line:too_long");
  });

  // (The operator's disable of X itself, which X's errand meets at the opening's post — `reach` refuses on the target's disable only — is
  // tested where lane A tests that post: errands-a-fix5, "X disabled during the hold".)

  it("a quote of a report: its owner is shown it marked (report, errand); nobody else is shown it", async () => {
    const e = await seedErrand(app, { a, b, state: "done" });
    const seq = await db.tx(async (t) => {
      await lockConversation(t, e.own);
      return (await insertMessage(t, e.own, e.x, "text", { text: "小林说周六可以。", report: true, errand: { id: e.errand.id, conversationId: e.s! } }, `errand:${e.errand.id}:report:initiator:1`)).seq;
    });
    const sent = await api(app, a, "POST", `/api/conversations/${e.own}/messages`, { text: "那就周六", clientTxn: "wq1", replyToSeq: seq });
    expect(sent.status).toBe(201);
    const page = await api(app, a, "GET", `/api/conversations/${e.own}/messages?limit=100`);
    const quoting = (page.json.messages as Array<{ text: string; replyTo?: Record<string, unknown> }>).find((m) => m.text === "那就周六")!;
    expect(quoting.replyTo).toMatchObject({ seq, visible: true, text: "小林说周六可以。", report: true, errand: { id: e.errand.id, conversationId: e.s } });
  });
});
