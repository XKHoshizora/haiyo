import pg from "pg";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ensureSocial } from "../src/conversations/store.ts";
import { BUILT, type Built } from "../src/errands/basis.ts";
import { personSend } from "../src/errands/person-thread.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

// The person thread's one entry (`personSend`), watched: as shipped (`BUILT.toPerson` false) the send route never calls it.
vi.mock("../src/errands/person-thread.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/errands/person-thread.ts")>();
  return { ...real, personSend: vi.fn(real.personSend) };
});

/**
 * An errand to a person, P3 fix round 1, G and E (etp-P3-review-codex.md 7 and 10) — NOT built: `toPerson` false. The hot route stays as it
 * was: a send and a message read make no statement and no call of the person thread's; `/decline` and P's 结束 on a person card that
 * survived answer 404 — no press counted, nothing changed. Synthetic data.
 * (P7b: errands to a person are built and shipped, `BUILT.toPerson` true. What this file pins is still the code's for an app whose `built`
 * says `toPerson: false` — the whole app's world here, `errandsBuilt`.)
 */
const NOT_BUILT: Built = { ...BUILT, toPerson: false };
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false, config: SOCIAL_ON, errandsBuilt: NOT_BUILT });

let a: Actor;
let zhou: Actor;
let x: { id: string; own: string };
let s: string;
let txn = 0;
const say = (who: Actor, conversation: string, text: string, extra: Record<string, unknown> = {}) =>
  api(app, who, "POST", `/api/conversations/${conversation}/messages`, { text, clientTxn: `p3q-${++txn}`, ...extra });

/** Every statement sent while `fn` runs and until the app is quiet again (b-quiet's way). */
async function statements(fn: () => Promise<unknown>): Promise<string[]> {
  const texts: string[] = [];
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const q = args[0] as string | { text?: string } | undefined;
    const text = typeof q === "string" ? q : q?.text;
    if (typeof text === "string") texts.push(text);
    return (original as (...y: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  try {
    await fn();
    await app.realtime.idle();
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    pg.Client.prototype.query = original;
  }
  return texts;
}

/** A person card that survived (written as P2's post leaves one): open in S, X's opening tagged. */
async function survivingCard(): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, target_kind, opened_at, next_side)
     values ($1, $2, $3, $3, $4, $5, true, 'open', 'person', now(), 'target') returning id`,
    [a.id, x.id, zhou.id, x.own, s],
  );
  return rows[0]!.id;
}

beforeEach(async () => {
  vi.mocked(personSend).mockClear();
  a = await signUp(app, "alice");
  zhou = await signUp(app, "zhou");
  const created = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" } });
  x = { id: created.id as string, own: created.conversationId as string };
  await befriend(app, a, zhou);
  s = await db.tx(async (t) => (await ensureSocial(t, zhou.id, x.id)).conversationId);
  await db.query(`insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $2, 'live', 'approved')`, [x.id, zhou.id]);
});

test("as shipped: BUILT.toPerson is true (P7b); this file's app is given toPerson false", () => expect([BUILT.toPerson, app.deps.built?.toPerson]).toEqual([true, false]));

describe("G — the hot route as it was", () => {
  test("sends in S (P's, A's with a card open), a group, a direct chat, A's own conversation, and history reads: no call of personSend, no statement reading errands or the tag", async () => {
    await survivingCard();
    const lin = await signUp(app, "lin");
    await befriend(app, a, lin);
    const conv = await group(app, a, "爬山群", [zhou, lin]);
    const direct = (await db.query<{ c: string }>("select conversation_id as c from direct_pairs where $1::uuid in (a_id, b_id) and $2::uuid in (a_id, b_id)", [a.id, zhou.id])).rows[0]!.c;
    const texts = await statements(async () => {
      for (const [who, where] of [[zhou, s], [a, s], [a, conv], [a, direct], [a, x.own]] as const) expect((await say(who, where, "你好")).status).toBe(201);
      for (const [who, where] of [[zhou, s], [a, s], [a, x.own]] as const) expect((await api(app, who, "GET", `/api/conversations/${where}/messages`)).status).toBe(200);
      expect((await api(app, zhou, "POST", "/api/sync/catchup", { positions: { [s]: 0 } })).status).toBe(200);
    });
    expect(vi.mocked(personSend)).not.toHaveBeenCalled();
    expect(texts.filter((t) => /errand_reply_of|from errands e\s+where e\.conversation_id/.test(t))).toEqual([]);
    // Nothing was tagged: A's message in S went by today's rule.
    expect((await db.query<{ n: number }>("select count(*)::int as n from messages where errand_reply_of is not null")).rows[0]!.n).toBe(0);
  });

  test("a send WITH errandReplyOf: errand_closed at once — no call of personSend, nothing stored", async () => {
    const id = await survivingCard();
    const before = (await db.query<{ n: number }>("select count(*)::int as n from messages where conversation_id = $1", [s])).rows[0]!.n;
    const res = await say(zhou, s, "好的", { errandReplyOf: id });
    expect([res.status, res.json]).toEqual([409, { error: "errand_closed" }]);
    expect(vi.mocked(personSend)).not.toHaveBeenCalled();
    expect((await db.query<{ n: number }>("select count(*)::int as n from messages where conversation_id = $1", [s])).rows[0]!.n).toBe(before);
  });
});

describe("E — no person route until errands to a person are built", () => {
  test("/decline: 404 for anyone, before any press is counted (25 in a row, then another errands route is not 429); the card stays open", async () => {
    const id = await survivingCard();
    for (let i = 0; i < 25; i++) expect((await api(app, zhou, "POST", `/api/errands/${id}/decline`, {})).status).toBe(404);
    // The presses' budget (20 a minute, the errands routes together) untouched: 撤回's own answer, not 429.
    expect((await api(app, zhou, "POST", `/api/errands/${id}/withdraw`, {})).status).toBe(404);
    expect((await db.query("select state from errands where id = $1", [id])).rows[0]).toEqual({ state: "open" });
  });

  test("P's 结束 (/end) on a surviving person card: 404, nothing changed", async () => {
    const id = await survivingCard();
    expect((await api(app, zhou, "POST", `/api/errands/${id}/end`, {})).status).toBe(404);
    expect((await db.query("select state, end_reason from errands where id = $1", [id])).rows[0]).toEqual({ state: "open", end_reason: null });
    expect((await db.query<{ n: number }>("select count(*)::int as n from errand_deliveries where errand_id = $1", [id])).rows[0]!.n).toBe(0);
  });
});
