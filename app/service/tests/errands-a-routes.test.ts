import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { deliver } from "../src/errands/deliver.ts";
import { guardState } from "../src/errands/guard.ts";
import { acceptOpening, recordAccepted, type OpeningDeps } from "../src/errands/opening.ts";
import { addDelivery, disclosedSet } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { owedColumn, type SeededErrand, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";


/**
 * Errands, lane A, A11 (docs/design/2026-11-28-errands-plan.md, A11 and its added sentences; fix round 3, need 7): the four routes — 撤回
 * (A; drafting or holding), 结束 (A or B; open), a vault note's 说 / 这次别说, and all of them at once. Each asks for a session first, is a
 * 404 while either switch is off, and answers whoever is not the errand's (the other owner where it is not theirs, a stranger, an id that is
 * no errand's) with the same 404. At milestone 1 a 说 is recorded staged (`said` at revision + 1: `{applied: false}`); 这次别说 of a released
 * vault note while the opening is held takes it out of the disclosed set, keeps `opening_attempt`, owes the rewrite and restarts the window.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 100_000 };
const judge = scriptedJudge();
const ENV = { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, revealsAt: 0.5 }) };
/** The app's log lines, parsed: the routes count through the app's logger. */
const appLines: string[] = [];
const { app, db } = useApp({ env: ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE }, logStream: { write: (l) => void appLines.push(l) } });
const counted = (metric: string): Array<Record<string, unknown>> =>
  appLines
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((o) => o.metric === metric)
    .map((o) => Object.fromEntries(Object.entries(o).filter(([k]) => !["level", "time", "pid", "hostname", "msg", "reqId"].includes(k))));

const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const answering = (p: number) => (_state: string, questions: readonly { key: string }[]): ScriptedAnswers => Object.fromEntries(questions.map((q) => [q.key, p]));

let a: Actor;
let b: Actor;
let c: Actor;
beforeEach(async () => {
  lines.length = 0;
  appLines.length = 0;
  judge.calls.splice(0);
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
  (await db.query(`select state, end_reason, ended_by, opening_text, opening_attempt, ${owedColumn("initiator")}, hold_until, revision from errands where id = $1`, [id])).rows[0];
const deliverAll = (id: string) => deliver({ db, log, conversations: app.deps.conversations }, id);
const cardsOf = async (who: Actor, conversationId: string) =>
  (await api(app, who, "GET", `/api/conversations/${conversationId}/messages?limit=100`)).json.messages.filter((m: { system?: { event: string } }) => m.system?.event?.startsWith("errand"));

let minutes = 0;
async function vaultNote(owner: Actor, text: string): Promise<{ id: string; version: string }> {
  minutes++;
  return (
    await db.query<{ id: string; version: string }>(
      `insert into owner_notes (owner_id, text, vault, updated_at) values ($1, $2, true, now() - interval '1 day' + make_interval(mins => $3)) returning id, ${exactTs("updated_at")} as version`,
      [owner.id, text, minutes],
    )
  ).rows[0]!;
}
const list = (errandId: string, revision: number, n: { id: string; version: string }, how: string) =>
  db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, $2, 'owner', $3, $4, true, $5)", [errandId, revision, n.id, n.version, how]);

const OPENING = "阿默你好，我主人想约小林周末一起吃饭。";
/** A held opening (cross-owner, A a friend of B), due 10 s from now, its basis recorded and A's card delivered. */
async function holding(): Promise<SeededErrand> {
  const s = await seedErrand(app, { a, b, state: "holding" });
  await db.query("update errands set opening_text = $2, hold_until = now() + interval '10 seconds', notes_revision = 0 where id = $1", [s.errand.id, OPENING]);
  await db.tx((t) => recordAccepted(t, s.errand.id, new Date()));
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
  await deliverAll(s.errand.id);
  return s;
}

describe("撤回 (withdraw)", () => {
  test("by A while holding → 200; again → 404; by B, by a stranger, and an id that is no errand's (an Agent's) → the same 404", async () => {
    const s = await holding();
    const url = `/api/errands/${s.errand.id}/withdraw`;
    expect(await post(b, url, {})).toEqual(NOT_FOUND);
    expect(await post(c, url, {})).toEqual(NOT_FOUND);
    expect(await post(a, `/api/errands/${s.x}/withdraw`, {})).toEqual(NOT_FOUND);
    expect(await post(a, url, {})).toEqual({ status: 200, json: { ok: true } });
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "withdrawn", ended_by: a.id });
    expect(await post(a, url, {})).toEqual(NOT_FOUND);
  });

  test("by A while drafting → 200; after the post (open) → 404", async () => {
    const d = await seedErrand(app, { a, b, state: "drafting" });
    expect(await post(a, `/api/errands/${d.errand.id}/withdraw`, {})).toEqual({ status: 200, json: { ok: true } });
    const o = await seedErrand(app, { a, b, state: "open" });
    expect(await post(a, `/api/errands/${o.errand.id}/withdraw`, {})).toEqual(NOT_FOUND);
    expect((await row(o.errand.id)).state).toBe("open");
  });
});

describe("结束 (end)", () => {
  test("by A on an open thread → 200, ended cancelled by A, A's line ended_self; again → 404; a stranger → 404", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const url = `/api/errands/${s.errand.id}/end`;
    expect(await post(c, url, {})).toEqual(NOT_FOUND);
    expect(await post(a, url, {})).toEqual({ status: 200, json: { ok: true } });
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "cancelled", ended_by: a.id });
    expect((await db.query("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line' order by code desc", [s.errand.id])).rows).toEqual([{ owner_id: a.id, code: "ended_self" }, { owner_id: b.id, code: "ended_b" }]);
    expect(await post(a, url, {})).toEqual(NOT_FOUND);
    expect(await post(b, url, {})).toEqual(NOT_FOUND);
  });

  test("by B → A's line is the other side's (ended_other); B's card says B ended it (endedBy you: 「已结束。」); Y's queued answer cancelled", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
    await deliverAll(s.errand.id);
    const yOwn = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [s.y])).rows[0]!.c;
    const run = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_turn, errand_revision)
       values ('reply', 'queued', $1, $2, $3, $4, 'others', 'agent', 1, '{1}', $5, 'answer', 1, 0) returning id`,
      [s.s, s.y, b.id, a.id, s.errand.id],
    );
    expect(await post(b, `/api/errands/${s.errand.id}/end`, {})).toEqual({ status: 200, json: { ok: true } });
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "cancelled", ended_by: b.id });
    expect((await db.query("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line' order by code", [s.errand.id])).rows).toEqual([{ owner_id: a.id, code: "ended_other" }, { owner_id: b.id, code: "ended_self" }]);
    expect((await db.query("select status from agent_runs where id = $1", [run.rows[0]!.id])).rows[0]!.status).toBe("cancelled");
    const [received] = await cardsOf(b, yOwn);
    expect(received.system.card).toMatchObject({ state: "ended", endedBy: "you" });
  });

  test("before the post (drafting, holding) → 404 for A and for B", async () => {
    for (const state of ["drafting", "holding"] as const) {
      const s = await seedErrand(app, { a, b, state });
      expect(await post(a, `/api/errands/${s.errand.id}/end`, {})).toEqual(NOT_FOUND);
      expect(await post(b, `/api/errands/${s.errand.id}/end`, {})).toEqual(NOT_FOUND);
      expect((await row(s.errand.id)).state).toBe(state);
    }
  });
});

describe("说 and 这次别说", () => {
  test("这次别说 of a released vault note at 5 s of the hold → 200 {applied: true}: out of the disclosed set, held by the guard, opening_attempt stays, the rewrite queued; the rewrite held shows the new opening and a new window; again → 404", async () => {
    const s = await holding();
    const n = await vaultNote(a, "我对花生过敏");
    await list(s.errand.id, 0, n, "typed");
    await db.tx((t) => recordAccepted(t, s.errand.id, new Date()));
    expect((await disclosedSet(db, s.errand.id)).notes.map((x) => x.id)).toEqual([n.id]);
    const was = (await row(s.errand.id)).hold_until as Date;
    const url = `/api/errands/${s.errand.id}/notes/owner/${n.id}`;
    expect(await post(b, url, { say: false })).toEqual(NOT_FOUND);
    expect(await post(a, url, { say: false })).toEqual({ status: 200, json: { applied: true } });
    expect(await row(s.errand.id)).toMatchObject({ state: "drafting", opening_text: null, hold_until: null, opening_attempt: 1, initiator_owed: null });
    expect((await db.query("select how, revision from errand_notes where errand_id = $1", [s.errand.id])).rows).toEqual([{ how: "unsaid", revision: 0 }]);
    // In no later request: not in the disclosed set; guarded (an item of the guard: a text holding it is a hit).
    expect((await disclosedSet(db, s.errand.id)).notes).toEqual([]);
    expect((await guardState(db, s.errand.id)).items.map((i) => i.id)).toContain(n.id);
    // The rewrite: queued in A's own conversation, an opening run of attempt 1.
    const runs = (await db.query<{ id: string; status: string; conversation_id: string }>("select id, status, conversation_id from agent_runs where errand_id = $1 and errand_step = 'opening'", [s.errand.id])).rows;
    expect(runs.map((r) => [r.status, r.conversation_id])).toEqual([["queued", s.own]]);
    expect(await post(a, url, { say: false })).toEqual(NOT_FOUND);
    // The rewrite runs and is accepted: held again, a new window from its acceptance; the card shows the new opening.
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [runs[0]!.id]);
    const deps: OpeningDeps = { db, judge, config: app.deps.config, log };
    const NEW = "阿默你好，我主人想约小林周末吃饭，口味清淡一些。";
    expect(await acceptOpening(deps, runs[0]!.id, NEW)).toBe("held");
    const now = await row(s.errand.id);
    expect(now).toMatchObject({ state: "holding", opening_text: NEW, opening_attempt: 1 });
    expect((now.hold_until as Date).getTime()).toBeGreaterThan(was.getTime() - 10_000);
    const card = (await cardsOf(a, s.own)).find((m: { system: { event: string } }) => m.system.event === "errand");
    expect(card.system.card).toMatchObject({ state: "holding", opening: NEW, notes: [] });
    expect(counted("errand_vault_card")).toEqual([{ metric: "errand_vault_card", answer: "unsaid", n: 1 }]);
  });

  test("这次别说 of a released vault note while drafting or after the post → 404, nothing changed", async () => {
    for (const state of ["drafting", "open"] as const) {
      const s = await seedErrand(app, { a, b, state });
      const n = await vaultNote(a, "我对虾过敏");
      await list(s.errand.id, 0, n, "named");
      expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${n.id}`, { say: false })).toEqual(NOT_FOUND);
      expect((await db.query("select how from errand_notes where errand_id = $1", [s.errand.id])).rows).toEqual([{ how: "named" }]);
    }
  });

  test("说 of a related vault note → 200 {applied: false}: said, staged at revision + 1 (not in the disclosed set); the vault card answers said; again → 404", async () => {
    const s = await holding();
    const n = await vaultNote(a, "我下个月要搬家");
    await list(s.errand.id, 0, n, "related");
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 }));
    await deliverAll(s.errand.id);
    const url = `/api/errands/${s.errand.id}/notes/owner/${n.id}`;
    expect(await post(a, url, { say: true, revision: 0, notes: [{ kind: "owner", id: n.id, version: n.version }] })).toEqual({ status: 200, json: { applied: false } });
    expect((await db.query("select how, revision from errand_notes where errand_id = $1", [s.errand.id])).rows).toEqual([{ how: "said", revision: 1 }]);
    expect((await row(s.errand.id)).state).toBe("holding");
    expect((await disclosedSet(db, s.errand.id)).notes).toEqual([]);
    const vault = (await cardsOf(a, s.own)).find((m: { system: { event: string } }) => m.system.event === "errand_vault");
    expect(vault.system.card.notes).toMatchObject([{ id: n.id, answer: "said" }]);
    expect(await post(a, url, { say: true, revision: 0, notes: [{ kind: "owner", id: n.id, version: n.version }] })).toEqual(NOT_FOUND);
    // 不说 then: unsaid at the revision; 说 again: staged again.
    expect(await post(a, url, { say: false })).toEqual({ status: 200, json: { applied: false } });
    expect((await db.query("select how, revision from errand_notes where errand_id = $1", [s.errand.id])).rows).toEqual([{ how: "unsaid", revision: 0 }]);
    expect(await post(a, url, { say: true, revision: 0, notes: [{ kind: "owner", id: n.id, version: n.version }] })).toEqual({ status: 200, json: { applied: false } });
    expect(counted("errand_vault_card").map((o) => o.answer)).toEqual(["said", "unsaid", "said"]);
  });

  test("all of them: 不说 → every related note unsaid; again → 404; 说 → every one staged said; a note that is no vault note of the errand → 404", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const n1 = await vaultNote(a, "我下个月要搬家");
    const n2 = await vaultNote(a, "我在准备换工作");
    await list(s.errand.id, 0, n1, "related");
    await list(s.errand.id, 0, n2, "related");
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 }));
    await deliverAll(s.errand.id);
    const url = `/api/errands/${s.errand.id}/notes`;
    expect(await post(b, url, { say: false })).toEqual(NOT_FOUND);
    expect(await post(a, url, { say: false })).toEqual({ status: 200, json: { applied: false } });
    expect((await db.query("select how from errand_notes where errand_id = $1 order by note_id", [s.errand.id])).rows).toEqual([{ how: "unsaid" }, { how: "unsaid" }]);
    expect(await post(a, url, { say: false })).toEqual(NOT_FOUND);
    expect(await post(a, url, { say: true, revision: 0, notes: [n1, n2].map((n) => ({ kind: "owner", id: n.id, version: n.version })) })).toEqual({ status: 200, json: { applied: true } });
    expect((await db.query("select how, revision from errand_notes where errand_id = $1 order by note_id", [s.errand.id])).rows).toEqual([
      { how: "said", revision: 1 },
      { how: "said", revision: 1 },
    ]);
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${randomUUID()}`, { say: true })).toEqual(NOT_FOUND);
    expect(await post(a, `/api/errands/${s.errand.id}/notes/self/${n1.id}`, { say: true })).toEqual(NOT_FOUND);
  });

  test("a press after the errand ended → 404, counted lapsed", async () => {
    const s = await seedErrand(app, { a, b, state: "ended" });
    const n = await vaultNote(a, "我下个月要搬家");
    await list(s.errand.id, 0, n, "related");
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${n.id}`, { say: true })).toEqual(NOT_FOUND);
    expect(await post(a, `/api/errands/${s.errand.id}/notes`, { say: false })).toEqual(NOT_FOUND);
    expect(counted("errand_vault_card")).toEqual([
      { metric: "errand_vault_card", answer: "lapsed", n: 1 },
      { metric: "errand_vault_card", answer: "lapsed", n: 1 },
    ]);
    expect(JSON.stringify(counted("errand_vault_card"))).not.toContain(s.errand.id);
  });
});

describe("the switches", () => {
  test("SOCIAL off (ERRANDS on) → every route 404 for the errand's own owner, nothing changed", async () => {
    const built = await buildApp(
      { config: { ...app.deps.config, social: { ...app.deps.config.social, enabled: false } }, db: app.deps.db },
      { agentWorker: false, staleRunSweep: false, tools: false, greeting: false, mail: { sender: false }, heartbeat: false, pushTimer: false, noteJudgeTimer: false, errandsSweepTimer: false },
    );
    await built.ready();
    try {
      const h = await holding();
      const o = await seedErrand(app, { a, b, state: "open" });
      const n = await vaultNote(a, "我对花生过敏");
      await list(h.errand.id, 0, n, "related");
      for (const [path, body] of [
        [`/api/errands/${h.errand.id}/withdraw`, {}],
        [`/api/errands/${o.errand.id}/end`, {}],
        [`/api/errands/${h.errand.id}/notes`, { say: true }],
        [`/api/errands/${h.errand.id}/notes/owner/${n.id}`, { say: true }],
      ] as const) {
        const r = await api(built, a, "POST", path, body);
        expect([path, r.status, r.json]).toEqual([path, 404, { error: "not_found" }]);
      }
      expect((await row(h.errand.id)).state).toBe("holding");
      expect((await row(o.errand.id)).state).toBe("open");
    } finally {
      await built.close();
    }
  });
});

describe("20 a minute per principal", () => {
  const { app: limited } = useApp({ env: ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE, rateLimitScale: 1 } });
  test("the 21st press within a minute → 429, across the four routes; another principal is not held back", async () => {
    const x = await signUp(limited, "xena");
    const y = await signUp(limited, "yuri");
    const id = randomUUID();
    const paths = [`/api/errands/${id}/withdraw`, `/api/errands/${id}/end`, `/api/errands/${id}/notes`, `/api/errands/${id}/notes/owner/${randomUUID()}`];
    for (let i = 0; i < 20; i++) {
      const r = await api(limited, x, "POST", paths[i % 4]!, i % 4 < 2 ? {} : { say: true });
      expect(r.status).toBe(404);
    }
    expect((await api(limited, x, "POST", paths[0]!, {})).status).toBe(429);
    expect((await api(limited, y, "POST", paths[0]!, {})).status).toBe(404);
  });
});
