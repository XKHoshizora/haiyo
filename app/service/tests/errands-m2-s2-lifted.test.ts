import { afterEach, beforeEach, expect, test } from "vitest";
import { bumpCard } from "../src/errands/deliver.ts";
import { addDelivery, claimTurn, readErrand } from "../src/errands/store.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect, type Push } from "./helpers/ws.ts";

/**
 * Errands milestone 2, S2 fix round 2, #7: a WHOLE app with the clamp lifted (`Deps.built`) — the errands service's delivery after commit,
 * the hub's renders of what it pushes, sync and the message pages all read milestone 2's wire, so an owner's payloads carry only
 * milestone-2 cards. Every card here reaches its owner through the service's own `afterCommit` (never a `deliver` called by the test).
 */
const LIFTED = { steps: true, extensions: true } as const;
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, config: SOCIAL_ON, agentWorker: false, built: LIFTED });

const A_M2 = ["consulting", "fuse", "nextSide", "provisional", "summary", "turns"];
const B_M2 = ["asking", "endReport", "summary"];

let a: Actor;
let b: Actor;
beforeEach(async () => {
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});
afterEach(closeAllSockets);

type Wire = { system?: { event?: string; card?: Record<string, unknown> } };
const cardsIn = (messages: Wire[], event: string) => messages.filter((m) => m.system?.event === event).map((m) => m.system!.card!);
const isCard = (event: string, pred: (card: Record<string, unknown>) => boolean = () => true) => (e: Push) =>
  e.type === "message" && e.message?.system?.event === event && pred(e.message.system.card as Record<string, unknown>);
/** Whether a card has every milestone-2 key of its kind. */
const m2 = (card: Record<string, unknown>, keys: string[]) => keys.every((k) => Object.hasOwn(card, k));

test("#7: lifted, the owners' pushes (first delivery and the push after a claim), sync and pages carry only milestone-2 cards", async () => {
  const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  const sa = await connect(app, a);
  const sb = await connect(app, b);
  await db.tx(async (t) => {
    await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" });
    await addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" });
  });
  // The service's own outbox after the commit.
  app.deps.errands.afterCommit(s.errand.id);
  await app.deps.errands.idle();
  await sa.next(isCard("errand"));
  await sb.next(isCard("errand_received"));

  // Y's turn claimed and made visible in its transaction, then the service's outbox after the commit: both cards pushed again, rendered by
  // the hub with the claim.
  const e = (await readErrand(db, s.errand.id))!;
  await db.tx(async (t) => {
    expect(await claimTurn(t, { errandId: e.id, side: "target", turn: 1, revision: e.revision, threadSeq: e.threadSeq, next: "initiator", idle: false })).toBe(true);
    await bumpCard(t, e.id, LIFTED);
  });
  const fromA = sa.events.length;
  const fromB = sb.events.length;
  app.deps.errands.afterCommit(e.id);
  await app.deps.errands.idle();
  const again = await sa.next(isCard("errand", (c) => (c.turns as { target?: number } | undefined)?.target === 1), { from: fromA });
  expect(again.message.system.card).toMatchObject({ nextSide: "initiator", consulting: null, summary: null });
  await sb.next(isCard("errand_received"), { from: fromB });

  // Every errand card either socket ever received: milestone 2's shape.
  const pushedA = sa.events.filter(isCard("errand")).map((p) => p.message.system.card as Record<string, unknown>);
  const pushedB = sb.events.filter(isCard("errand_received")).map((p) => p.message.system.card as Record<string, unknown>);
  expect(pushedA.length).toBeGreaterThanOrEqual(2);
  expect(pushedB.length).toBeGreaterThanOrEqual(2);
  for (const c of pushedA) expect(m2(c, A_M2)).toBe(true);
  for (const c of pushedB) expect(m2(c, B_M2)).toBe(true);

  // Sync and the page: the same.
  for (const [who, event, keys] of [[a, "errand", A_M2], [b, "errand_received", B_M2]] as const) {
    const view = (await api(app, who, "GET", "/api/sync")).json as { messages: Wire[]; conversations: Array<{ id: string; errand?: Record<string, unknown> }> };
    const cards = cardsIn(view.messages, event);
    expect(cards.length).toBe(1);
    for (const c of cards) expect(m2(c, keys)).toBe(true);
    expect(view.conversations.find((c) => c.id === s.s)!.errand).toHaveProperty("consulting", null);
    const own = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [who === a ? s.x : s.y])).rows[0]!.c;
    const page = (await api(app, who, "GET", `/api/conversations/${own}/messages?limit=100`)).json as { messages: Wire[] };
    for (const c of cardsIn(page.messages, event)) expect(m2(c, keys)).toBe(true);
    const entry = (await api(app, who, "GET", `/api/conversations/${s.s}`)).json as { errand?: Record<string, unknown> };
    expect(entry.errand).toHaveProperty("consulting", null);
  }
});
