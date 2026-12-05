import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { deliver } from "../src/errands/deliver.ts";
import {
  postOpening,
  recordAccepted,
  type PostDeps,
} from "../src/errands/opening.ts";
import { addDelivery } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand, pinMilestone1 } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

// I3's flip: milestone 1's suite, written against the constants as shipped then — pinned to the clamp for this file (helpers/errands.ts).
pinMilestone1();

/**
 * Errands: 立即发送 (send now; the owner's request of 2026-11-30), `POST /api/errands/:id/send` — A, while the errand is `holding` at the
 * card version A's card shows, has the hold's own post (opening.ts `postOpening`) run now: every lock, re-check and outcome of the timer's,
 * only the rest of the window skipped. Anyone else, any other state, a card version that is not the errand's → 撤回's late answer (404,
 * nothing changed). The answer: `{outcome: posted | redrafting | ended, card}` (A's card as A reads it now). The timer, the sweep and 撤回
 * racing a press: one outcome.
 */
const JUDGE = {
  model: "jev-1",
  channels: [
    {
      url: "https://judge-a.example.test/v1/systemone",
      apiKeyEnv: "UPSTREAM_TEST_KEY",
    },
  ],
  timeoutMs: 500,
  dailyLimit: 100_000,
};
const judge = scriptedJudge();
const ENV = {
  ...SITE_ENV,
  ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, revealsAt: 0.5 }),
};
const appLines: string[] = [];
const { app, db } = useApp({
  env: ENV,
  judge,
  agentWorker: false,
  config: { ...SOCIAL_ON, judge: JUDGE },
  logStream: { write: (l) => void appLines.push(l) },
});
const log = {
  info: () => {},
  debug: () => {},
  warn: () => {},
  error: () => {},
} as unknown as FastifyBaseLogger;
const answering =
  (p: number) =>
  (_state: string, questions: readonly { key: string }[]): ScriptedAnswers =>
    Object.fromEntries(questions.map((q) => [q.key, p]));

let a: Actor;
let b: Actor;
let c: Actor;
beforeEach(async () => {
  appLines.length = 0;
  judge.answer(answering(0.1));
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  c = await signUp(app, "carol");
});

const NOT_FOUND = { status: 404, json: { error: "not_found" } };
const post = async (who: Actor, path: string, body: unknown) => {
  const r = await api(app, who, "POST", path, body);
  return { status: r.status, json: r.json };
};
const row = async (id: string) =>
  (
    await db.query(
      "select state, end_reason, ended_by, opening_text, opening_attempt, hold_until, conversation_id from errands where id = $1",
      [id],
    )
  ).rows[0];
const count = async (sql: string, params: unknown[] = []) =>
  (
    await db.query<{ n: number }>(
      `select count(*)::int as n from ${sql}`,
      params,
    )
  ).rows[0]!.n;
const openings = (id: string) =>
  count("messages where client_txn = $1", [`errand:${id}:opening`]);
const postDeps = (): PostDeps => ({
  db,
  config: app.deps.config,
  log,
  conversations: app.deps.conversations,
  social: app.deps.social,
});

const OPENING = "阿默你好，我主人想约小林周末一起吃饭。";
/** A held opening (cross-owner, A a friend of B, Y letting A's Agents in), due `dueIn` from now (10 s), its basis recorded, A's card delivered. */
async function holding(
  o: { dueIn?: string; befriended?: boolean } = {},
): Promise<SeededErrand> {
  if (o.befriended !== true) await befriend(app, a, b);
  const s = await seedErrand(app, { a, b, state: "holding" });
  await db.query(
    "update agents set contact_policy = 'contacts' where principal_id = $1",
    [s.y],
  );
  await db.query(
    `update errands set opening_text = $2, hold_until = now() + interval '${o.dueIn ?? "10 seconds"}', notes_revision = 0 where id = $1`,
    [s.errand.id, OPENING],
  );
  await db.tx((t) => recordAccepted(t, s.errand.id, new Date()));
  await db.tx((t) =>
    addDelivery(t, {
      errandId: s.errand.id,
      ownerId: a.id,
      agentId: s.x,
      kind: "card",
    }),
  );
  await deliver(
    { db, log, conversations: app.deps.conversations },
    s.errand.id,
  );
  return s;
}
/** A's card as A reads it in A's own conversation. */
async function cardOf(
  s: SeededErrand,
): Promise<{
  state: string;
  version: number;
  holdUntil: string | null;
  conversationId: string | null;
  reason: string | null;
}> {
  const msgs = (
    await api(app, a, "GET", `/api/conversations/${s.own}/messages?limit=100`)
  ).json.messages as Array<{ system?: { event: string; card: never } }>;
  return msgs.find((m) => m.system?.event === "errand")!.system!.card;
}
let minutes = 0;
const sendUrl = (s: SeededErrand) => `/api/errands/${s.errand.id}/send`;

describe("立即发送 (send now)", () => {
  test("by A while holding at the card's version → 200 posted with A's card (open, no window, S): S has the opening, Y's answer queued, B's card; again → 404", async () => {
    const s = await holding();
    const shown = await cardOf(s);
    expect(shown).toMatchObject({ state: "holding" });
    expect(shown.holdUntil).not.toBeNull();
    const r = await post(a, sendUrl(s), { version: shown.version });
    expect(r.status).toBe(200);
    const now = await row(s.errand.id);
    expect(now.state).toBe("open");
    const sId = now.conversation_id as string;
    expect(r.json).toMatchObject({
      outcome: "posted",
      card: {
        state: "open",
        reason: null,
        holdUntil: null,
        conversationId: sId,
        opening: OPENING,
      },
    });
    expect(r.json.card.version).toBeGreaterThan(shown.version);
    expect(
      (
        await db.query<{ text: string; sender_id: string }>(
          "select body ->> 'text' as text, sender_id from messages where client_txn = $1",
          [`errand:${s.errand.id}:opening`],
        )
      ).rows,
    ).toEqual([{ text: OPENING, sender_id: s.x }]);
    expect(
      (
        await db.query(
          "select errand_step, agent_id, status from agent_runs where errand_id = $1",
          [s.errand.id],
        )
      ).rows,
    ).toEqual([{ errand_step: "answer", agent_id: s.y, status: "queued" }]);
    expect(
      (
        await db.query(
          "select owner_id from errand_deliveries where errand_id = $1 and kind = 'received'",
          [s.errand.id],
        )
      ).rows,
    ).toEqual([{ owner_id: b.id }]);
    // What A reads afterwards is what the answer said.
    expect(await cardOf(s)).toMatchObject({
      state: "open",
      holdUntil: null,
      conversationId: sId,
    });
    expect(await post(a, sendUrl(s), { version: r.json.card.version })).toEqual(
      NOT_FOUND,
    );
    expect(await openings(s.errand.id)).toBe(1);
    // Nothing of the opening is logged.
    expect(appLines.join("\n")).not.toContain(OPENING);
  });

  test("B, a stranger, an id that is no errand's, and A with a card version that is not the errand's → the same 404; nothing changed", async () => {
    const s = await holding();
    const { version } = await cardOf(s);
    expect(await post(b, sendUrl(s), { version })).toEqual(NOT_FOUND);
    expect(await post(c, sendUrl(s), { version })).toEqual(NOT_FOUND);
    expect(await post(a, `/api/errands/${s.x}/send`, { version })).toEqual(
      NOT_FOUND,
    );
    expect(
      await post(a, `/api/errands/${randomUUID()}/send`, { version }),
    ).toEqual(NOT_FOUND);
    expect(await post(a, sendUrl(s), { version: version + 1 })).toEqual(
      NOT_FOUND,
    );
    expect(await post(a, sendUrl(s), { version: version + 1_000_000 })).toEqual(
      NOT_FOUND,
    );
    expect(await row(s.errand.id)).toMatchObject({
      state: "holding",
      conversation_id: null,
    });
    expect(await count("social_pairs")).toBe(0);
    // A body without the version: the schema's 400.
    expect((await post(a, sendUrl(s), {})).status).toBe(400);
  });

  test("drafting, open, done, ended (withdrawn) → 404, nothing changed (撤回's late answer)", async () => {
    for (const state of ["drafting", "open", "done", "ended"] as const) {
      const s = await seedErrand(app, { a, b, state });
      expect([state, await post(a, sendUrl(s), { version: 0 })]).toEqual([
        state,
        NOT_FOUND,
      ]);
      expect((await row(s.errand.id)).state).toBe(state);
    }
    // After 撤回 of a held one: 404.
    const h = await holding();
    const { version } = await cardOf(h);
    expect(await post(a, `/api/errands/${h.errand.id}/withdraw`, {})).toEqual({
      status: 200,
      json: { ok: true },
    });
    expect(await post(a, sendUrl(h), { version })).toEqual(NOT_FOUND);
    expect(await openings(h.errand.id)).toBe(0);
  });

  test("a note moved into the vault during the hold, then 立即发送 → nothing posted, redrafting (the timer's outcome): drafting, attempt 2, the rewrite queued", async () => {
    // (The timer's path: errands-a-fix4.test.ts A1 (b), the same move.)
    minutes++;
    const n = (
      await db.query<{ id: string }>(
        `insert into owner_notes (owner_id, text, vault, vault_by, updated_at) values ($1, $2, false, 'owner', now() - interval '1 day' + make_interval(mins => $3)) returning id, ${exactTs("updated_at")} as version`,
        [a.id, "我主人想约小林周末一起吃饭", minutes],
      )
    ).rows[0]!;
    const s = await holding();
    const { version } = await cardOf(s);
    await db.query(
      "update owner_notes set vault = true, updated_at = clock_timestamp() where id = $1",
      [n.id],
    );
    const r = await post(a, sendUrl(s), { version });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      outcome: "redrafting",
      card: {
        state: "drafting",
        opening: null,
        holdUntil: null,
        conversationId: null,
      },
    });
    expect(await row(s.errand.id)).toMatchObject({
      state: "drafting",
      opening_text: null,
      hold_until: null,
      opening_attempt: 2,
    });
    expect(await openings(s.errand.id)).toBe(0);
    expect(await count("social_pairs")).toBe(0);
    expect(
      (
        await db.query(
          "select status, conversation_id from agent_runs where errand_id = $1 and errand_step = 'opening'",
          [s.errand.id],
        )
      ).rows,
    ).toEqual([{ status: "queued", conversation_id: s.own }]);
  });

  test("an ending the post decides (Y's owner asks to approve now) → 200 ended with the card's reason; nothing posted", async () => {
    const s = await holding();
    await db.query(
      "update agents set contact_policy = 'ask' where principal_id = $1",
      [s.y],
    );
    const { version } = await cardOf(s);
    const r = await post(a, sendUrl(s), { version });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      outcome: "ended",
      card: { state: "ended", reason: "needs_approval", holdUntil: null },
    });
    expect(await openings(s.errand.id)).toBe(0);
  });

  test("立即发送 and the timer's post at the same moment → one message, one answer run; the other finds nothing (and the timer later does nothing)", async () => {
    for (let i = 0; i < 4; i++) {
      const s = await holding({ dueIn: "-1 seconds", befriended: i > 0 });
      const { version } = await cardOf(s);
      // The deadline is seeded on PostgreSQL's clock, the timer reads the service's: pinned to the deadline itself, the timer is due
      // (never `early` by a clock skew between the two), and the race is the one between the press and the timer.
      const due = (await db.query<{ at: Date }>("select hold_until as at from errands where id = $1", [s.errand.id])).rows[0]!.at.getTime();
      const [pressed, timer] = await Promise.all([
        post(a, sendUrl(s), { version }),
        postOpening({ ...postDeps(), now: () => due }, s.errand.id),
      ]);
      const won = [
        pressed.status === 200 && pressed.json.outcome === "posted",
        timer === "posted",
      ];
      expect(won.filter(Boolean)).toHaveLength(1);
      if (won[0]) expect(timer).toBe("not_holding");
      else expect(pressed).toEqual(NOT_FOUND);
      expect(await openings(s.errand.id)).toBe(1);
      expect(
        await count("agent_runs where errand_id = $1", [s.errand.id]),
      ).toBe(1);
      expect(await postOpening(postDeps(), s.errand.id)).toBe("not_holding");
      expect(await openings(s.errand.id)).toBe(1);
    }
  });

  test("立即发送 and 撤回 at the same moment → exactly one of the two: posted (撤回 404) or withdrawn (立即发送 404, nothing posted)", async () => {
    for (let i = 0; i < 4; i++) {
      const s = await holding({ befriended: i > 0 });
      const { version } = await cardOf(s);
      const [sent, withdrawn] = await Promise.all([
        post(a, sendUrl(s), { version }),
        post(a, `/api/errands/${s.errand.id}/withdraw`, {}),
      ]);
      expect([sent.status, withdrawn.status].sort()).toEqual([200, 404]);
      const now = await row(s.errand.id);
      if (sent.status === 200) {
        expect(sent.json.outcome).toBe("posted");
        expect(now.state).toBe("open");
        expect(await openings(s.errand.id)).toBe(1);
      } else {
        expect(now).toMatchObject({
          state: "ended",
          end_reason: "withdrawn",
          conversation_id: null,
        });
        expect(await openings(s.errand.id)).toBe(0);
      }
    }
  });
});

describe("the switches", () => {
  for (const [name, patch] of [
    [
      "SOCIAL off",
      (cfg: typeof app.deps.config) => ({
        ...cfg,
        social: { ...cfg.social, enabled: false },
      }),
    ],
    [
      "ERRANDS off",
      (cfg: typeof app.deps.config) => ({
        ...cfg,
        errands: { ...cfg.errands, enabled: false },
      }),
    ],
  ] as const) {
    test(`${name} → 404 for the errand's own owner at its card's version, nothing changed`, async () => {
      const built = await buildApp(
        { config: patch(app.deps.config), db: app.deps.db },
        {
          agentWorker: false,
          staleRunSweep: false,
          tools: false,
          greeting: false,
          mail: { sender: false },
          heartbeat: false,
          pushTimer: false,
          noteJudgeTimer: false,
          errandsSweepTimer: false,
        },
      );
      await built.ready();
      try {
        const s = await holding();
        const { version } = await cardOf(s);
        const r = await api(built, a, "POST", sendUrl(s), { version });
        expect([r.status, r.json]).toEqual([404, { error: "not_found" }]);
        expect(await row(s.errand.id)).toMatchObject({
          state: "holding",
          conversation_id: null,
        });
        expect(await openings(s.errand.id)).toBe(0);
      } finally {
        await built.close();
      }
    });
  }
});
