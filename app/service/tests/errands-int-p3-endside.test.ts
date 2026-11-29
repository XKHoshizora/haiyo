import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { deliver } from "../src/errands/deliver.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery } from "../src/errands/store.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * Errands, integration part 3, item 2 (final review round 5 item 1, Part 2.4 second half): an ending with no side read `declined` to the
 * asking owner. When the post finds, at a first contact or after drafting, that the TARGET side closed the way — B set Y's policy to none
 * before any grant existed, B stopped or blocked A — the stored ending carries the target side, and A's line, card and replay read exactly
 * what `unavailable` reads. Only an ending A's own side caused (A's block, A's stop) reads `declined`.
 */
const judge = scriptedJudge();
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, judge, agentWorker: false, config: SOCIAL_ON });
const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true },
});
const T0 = Date.parse("2026-11-29T03:00:00.000Z");
const deps = (): PostDeps => ({ db, config: config(), log, now: () => T0 + 10_000, conversations: app.deps.conversations, social: app.deps.social, afterCommit: () => {} });

let a: Actor;
let b: Actor;
beforeEach(async () => {
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});
afterEach(async () => {
  await closeAllSockets();
});

/** A held cross-owner opening due at T0 + 10 s, A's card delivered; Y lets A's Agents in (`contacts`) unless changed; no grant yet. */
async function holding(): Promise<SeededErrand> {
  const s = await seedErrand(app, { a, b, state: "holding" });
  await db.query("update errands set opening_text = '阿默你好，我主人想约小林周末一起吃饭。', hold_until = $2, notes_revision = 0 where id = $1", [s.errand.id, new Date(T0 + 10_000)]);
  await db.tx((t) => recordAccepted(t, s.errand.id, new Date(T0)));
  await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [s.y]);
  await db.query("delete from agent_contacts where agent_id = $1 and subject_id = $2", [s.y, s.x]);
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
  await deliver({ db, log }, s.errand.id);
  return s;
}

const stored = async (s: SeededErrand) => (await db.query("select state, end_reason, end_side from errands where id = $1", [s.errand.id])).rows[0];
/** What A reads: the line's code and the card's reason, as delivered into A's own conversation. */
async function aReads(s: SeededErrand): Promise<{ line: string[]; reason: string | null }> {
  await deliver({ db, log }, s.errand.id);
  const page = (await api(app, a, "GET", `/api/conversations/${s.own}/messages?limit=100`)).json.messages as Array<{ system?: { event: string; card?: { code?: string; reason?: string | null } } }>;
  return {
    line: page.filter((m) => m.system?.event === "errand_line").map((m) => m.system!.card!.code!),
    reason: page.find((m) => m.system?.event === "errand")?.system?.card?.reason ?? null,
  };
}

describe("item 2: the post finds the way closed — whose setting closed it decides the side", () => {
  const otherSide: Array<[string, (s: SeededErrand) => Promise<unknown>]> = [
    ["B sets Y's policy to none before any grant existed (the review's case)", (s) => db.query("update agents set contact_policy = 'none' where principal_id = $1", [s.y])],
    ["B stopped A (a stop bar of B's)", () => db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [b.id, a.id])],
    ["B blocked A", () => db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [b.id, a.id])],
    ["B blocked X", (s) => db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [b.id, s.x])],
    ["B declined X's earlier request (the cooldown)", (s) =>
      db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, end_reason, until) values ($1, $2, $3, 'ended', 'declined', now() + interval '3 days')", [s.y, s.x, a.id])],
  ];
  for (const [what, close] of otherSide) {
    test(`${what} → declined with end side target: A's line, card and replay read unavailable`, async () => {
      await befriend(app, a, b);
      const s = await holding();
      await close(s);
      expect(await postOpening(deps(), s.errand.id)).toBe("declined");
      expect(await stored(s)).toEqual({ state: "ended", end_reason: "declined", end_side: "target" });
      expect(await aReads(s)).toEqual({ line: ["unavailable_other"], reason: "unavailable" });
      // (The replay reads the same stored pair: agents/context.ts `askedOf`, a `declined` with an end side → `unavailable`; pinned by
      // errands-int-seam1 on the stored row.)
    });
  }

  const ownSide: Array<[string, () => Promise<unknown>]> = [
    ["A blocked B", () => db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [a.id, b.id])],
    ["A stopped B", () => db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [a.id, b.id])],
  ];
  for (const [what, close] of ownSide) {
    test(`${what} → declined with no side: A's own act reads declined`, async () => {
      await befriend(app, a, b);
      const s = await holding();
      await close();
      expect(await postOpening(deps(), s.errand.id)).toBe("declined");
      expect(await stored(s)).toEqual({ state: "ended", end_reason: "declined", end_side: null });
      expect(await aReads(s)).toEqual({ line: ["declined"], reason: "declined" });
    });
  }
});
