import { afterEach, describe, expect, it } from "vitest";
import { appendSystem } from "../src/conversations/system.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { insertMessage, type StoredMessage } from "../src/messages/model.ts";
import type { Tx } from "../src/db.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * Errands lane B, block 3 (the service lane's request): a message published again to its owner (`Hub.pushNoticeAgain`, delivered by
 * `pushCharged`) reaches an open page also when it is an errand's card or line — the system events `errand`, `errand_line`,
 * `errand_received`, `errand_vault` — or an Agent's report (`report: true`), so that a card re-published after a state change is seen
 * without a reload. Everything else is forwarded exactly as before: a message with `via`, a memory notice, a refused one; not an Agent's
 * plain message nor any other notice.
 */
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true }) }, { social: { enabled: true } }), agentWorker: false });

afterEach(() => {
  closeAllSockets();
});

const inOwn = (conv: string, write: (t: Tx) => Promise<StoredMessage>) =>
  db.tx(async (t) => {
    await lockConversation(t, conv);
    return write(t);
  });

const seqOf = (f: unknown): number | undefined => (f as { message?: { seq?: number } }).message?.seq;

describe("a message pushed again (pushCharged)", () => {
  it("an errand's card, line, received card, vault card and report reach the owner's open page; an Agent's plain message and another notice do not", async () => {
    const a = await signUp(app, "Ha");
    const b = await signUp(app, "Hb");
    const e = await seedErrand(app, { a, b, state: "open" });
    const errandId = e.errand.id;
    const socket = await connect(app, a);
    // B's card goes to B alone, in B's own conversation with Y, by Y (integration part 2: with lane A's real wire, a received card written
    // into A's conversation is nobody's and is pushed to no one — `errandWireOf`).
    const yOwn = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [e.y])).rows[0]!.c;
    const bSocket = await connect(app, b);
    const received = await inOwn(yOwn, (t) => appendSystem(t, yOwn, { event: "errand_received", actorId: e.y, errandId }));
    app.realtime.pushNoticeAgain(yOwn, b.id, received.seq);
    await bSocket.waitFor((f) => f.type === "message" && seqOf(f) === received.seq && f.message?.conversationId === yOwn);
    const written = {
      errand: await inOwn(e.own, (t) => appendSystem(t, e.own, { event: "errand", actorId: e.x, errandId })),
      errand_line: await inOwn(e.own, (t) => appendSystem(t, e.own, { event: "errand_line", actorId: e.x, errandId, code: "done", n: 0 })),
      errand_vault: await inOwn(e.own, (t) => appendSystem(t, e.own, { event: "errand_vault", actorId: e.x, errandId, revision: 0 })),
      report: await inOwn(e.own, (t) => insertMessage(t, e.own, e.x, "text", { text: "对方说周六可以。", report: true, errand: { id: errandId, conversationId: e.s! } }, `errand:${errandId}:report:initiator:1`)),
      plain: await inOwn(e.own, (t) => insertMessage(t, e.own, e.x, "text", { text: "普通的一句。" }, "plain-1")),
      other: await inOwn(e.own, (t) => appendSystem(t, e.own, { event: "social_opened", actorId: e.x, agentIds: [e.x], ownerIds: [a.id] })),
    };
    for (const m of Object.values(written)) app.realtime.pushNoticeAgain(e.own, a.id, m.seq);
    // The conversation's queue is ordered, and so is the socket: once the card pushed last is here, everything before it has come.
    app.realtime.pushNoticeAgain(e.own, a.id, written.errand.seq);
    const isCard = (f: { type: string }) => f.type === "message" && seqOf(f) === written.errand.seq;
    await socket.waitFor(isCard, { from: (await socket.waitFor(isCard)) + 1 });
    const pushed = new Set(socket.events.flatMap((f) => (f.type === "message" ? [seqOf(f)] : [])));
    const forwarded = Object.fromEntries(Object.entries(written).map(([k, m]) => [k, pushed.has(m.seq)]));
    expect(forwarded).toEqual({ errand: true, errand_line: true, errand_vault: true, report: true, plain: false, other: false });
  });
});
