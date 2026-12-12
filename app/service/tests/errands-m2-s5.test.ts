import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { lockAccount, siteDay, siteDayStart } from "../src/accounts/store.ts";
import { lockAgents } from "../src/agents/store.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import type { Db, Tx } from "../src/db.ts";
import { createAskTool } from "../src/errands/ask.ts";
import type { Built } from "../src/errands/basis.ts";
import { cardPushKey, deliver, errandWireOf, ownerCardOf, vaultOfferPrefix } from "../src/errands/deliver.ts";
import type { ExtensionDeps } from "../src/errands/extension.ts";
// (R7x, finding 2: the post compares the run's own basis; these hand-made runs record it as an admission would, just before the post.)
import { acceptAdmitted as acceptExtension } from "./helpers/extension-basis.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { askerAdmissible, stepCovered, stopByLimit, summaryPress } from "../src/errands/limits.ts";
import { endThread } from "../src/errands/opening.ts";
import { addDelivery, addExtension, addReport, lockErrand, passExtension, readErrand } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../src/messages/model.ts";
import type { Resolved } from "../src/models/resolve.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, refuseFinal, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { setOwnerLimit } from "./helpers/others.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands milestone 2, S5 (docs/design/2026-12-01-errands-m2-plan.md, the row S5; §5, D12): the limits — and, first, what this task carries
 * from the S4 re-review (K1: a vault card's offer revision kept apart from the release revision; K2: one version raise a commit at the fuse
 * and at every closing). Lifted through `built` (the pattern of errands-m2-s0b); the app itself is lifted too, so its routes read milestone 2.
 */
const LIFTED = { steps: true, extensions: true } as const satisfies Built;
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 100_000,
};
const judge = scriptedJudge();
const { app, db } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  judge,
  agentWorker: false,
  config: { ...SOCIAL_ON, judge: JUDGE },
  built: LIFTED,
});

const log = { info: () => {}, error: () => {}, debug: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;

let a: Actor;
let b: Actor;
beforeEach(async () => {
  judge.calls.splice(0);
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});

const post = async (who: Actor, path: string, body: unknown) => {
  const r = await api(app, who, "POST", path, body);
  return { status: r.status, json: r.json };
};
const NOT_FOUND = { status: 404, json: { error: "not_found" } };

/** Until a backend of this database waits on a row lock (another transaction of the test blocked behind the one holding it). */
async function waitForLockWait(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await db.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
    if (rows[0]!.n > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("no transaction came to wait on the lock");
}

/** A transaction that runs `fn` and then holds its locks until `end()` (which commits it); rejects at once if `fn` fails. */
async function holding(fn: (t: Tx) => Promise<void>): Promise<{ end: () => Promise<void> }> {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let ready!: () => void;
  const isReady = new Promise<void>((r) => (ready = r));
  const done = db.tx(async (t) => {
    await fn(t);
    ready();
    await held;
  });
  await Promise.race([isReady, done]);
  return {
    end: async () => {
      release();
      await done;
    },
  };
}

/** An open two-owner thread with A's card and B's card delivered. */
async function delivered(): Promise<SeededErrand> {
  const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  await db.tx(async (t) => {
    await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" });
    await addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" });
  });
  await deliver({ db, log }, s.errand.id);
  return s;
}

// ---------- K1 (S4 re-review #5): a vault card keeps the revision it OFFERED a note at apart from the revision a 说 releases it at.

let minutes = 0;
async function vaultNote(text: string): Promise<{ kind: "owner"; id: string; version: string }> {
  minutes++;
  const n = (
    await db.query<{ id: string; version: string }>(
      `insert into owner_notes (owner_id, text, vault, updated_at) values ($1, $2, true, now() - interval '1 day' + make_interval(mins => $3)) returning id, ${exactTs("updated_at")} as version`,
      [a.id, text, minutes],
    )
  ).rows[0]!;
  return { kind: "owner", ...n };
}
const shown = (n: { kind: "owner"; id: string; version: string }) => ({ kind: n.kind, id: n.id, version: n.version });
const rowsOf = async (errandId: string) =>
  (await db.query<{ note_id: string; how: string; revision: number }>("select note_id, how, revision from errand_notes where errand_id = $1 order by note_id", [errandId])).rows;
/** The vault cards delivered to A in A's own conversation, by revision → their notes as A's card reads them (lifted). */
async function vaultCards(s: SeededErrand): Promise<Map<number, Array<{ id: string; answer: unknown }>>> {
  const { rows } = await db.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.kind = 'system' order by m.seq`, [s.own]);
  const cards = rows.map(toStored).filter((m) => m.body.event === "errand_vault");
  const wire = await errandWireOf(db, cards, { errandsOn: true, socialOn: true, built: LIFTED });
  return new Map(cards.map((m) => [Number(m.body.revision ?? 0), ((wire.get(m.id)!.card as { notes: Array<{ id: string; answer: unknown }> }).notes ?? []).map((n) => ({ id: n.id, answer: n.answer }))]));
}

describe("K1: the vault card's offer revision", () => {
  test("说 on card 0 while the errand is at revision 1: staged at 2 (released only by the extension's post), and card 0 — the card pressed — shows it said; card 1 does not list it", async () => {
    const s = await delivered();
    await db.query("update errands set notes_revision = 0 where id = $1", [s.errand.id]);
    const n1 = await vaultNote("我下个月要搬家");
    const n2 = await vaultNote("我在准备换工作");
    for (const n of [n1, n2]) await db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', $2, $3, true, 'related')", [s.errand.id, n.id, n.version]);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 }));
    // The thread moved on to revision 1 (an extension posted); its own vault card of revision 1 delivered too.
    await db.query("update errands set revision = 1, notes_revision = 1 where id = $1", [s.errand.id]);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 1 }));
    await deliver({ db, log }, s.errand.id);
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${n1.id}`, { say: true, notes: [shown(n1)], revision: 0 })).toEqual({ status: 200, json: { applied: true } });
    expect((await rowsOf(s.errand.id)).find((r) => r.note_id === n1.id)).toEqual({ note_id: n1.id, how: "said", revision: 2 });
    const cards = await vaultCards(s);
    expect(cards.get(0)).toEqual(expect.arrayContaining([{ id: n1.id, answer: "said" }, { id: n2.id, answer: null }]));
    expect(cards.get(1)).toEqual([]);
    // Answered from card 0 already: a second 说 changes nothing. 不说 from that card takes it back, still on card 0.
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${n1.id}`, { say: true, notes: [shown(n1)], revision: 0 })).toEqual(NOT_FOUND);
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${n1.id}`, { say: false, notes: [shown(n1)], revision: 0 })).toEqual({ status: 200, json: { applied: false } });
    expect((await vaultCards(s)).get(0)).toEqual(expect.arrayContaining([{ id: n1.id, answer: "unsaid" }]));
  });

  test("fix round 1 #10: 说 on card 0 at revision 1, then 不说 sent without the card's revision: unsaid on card 0 (the card that offered it), its offer record gone", async () => {
    const s = await delivered();
    await db.query("update errands set notes_revision = 0 where id = $1", [s.errand.id]);
    const n1 = await vaultNote("我下个月要搬家");
    await db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', $2, $3, true, 'related')", [s.errand.id, n1.id, n1.version]);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 }));
    await db.query("update errands set revision = 1, notes_revision = 1 where id = $1", [s.errand.id]);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 1 }));
    await deliver({ db, log }, s.errand.id);
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${n1.id}`, { say: true, notes: [shown(n1)], revision: 0 })).toEqual({ status: 200, json: { applied: true } });
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${n1.id}`, { say: false })).toEqual({ status: 200, json: { applied: false } });
    expect((await rowsOf(s.errand.id)).find((r) => r.note_id === n1.id)).toEqual({ note_id: n1.id, how: "unsaid", revision: 0 });
    const cards = await vaultCards(s);
    expect(cards.get(0)).toEqual([{ id: n1.id, answer: "unsaid" }]);
    expect(cards.get(1)).toEqual([]);
    expect((await db.query("select 1 from errand_marks where starts_with(key, $1)", [vaultOfferPrefix(s.errand.id, "owner", n1.id)])).rowCount).toBe(0);
  });
});

// ---------- K2 (S4 re-review #7): one card-version raise a commit — at the extension's post that reaches the fuse, and at every closing.

const versionOf = async (errandId: string): Promise<number> => Number((await db.query<{ v: string }>("select version::text as v from errands where id = $1", [errandId])).rows[0]!.v);
/** Far above the clock's microseconds: a raise from it is exactly + 1. */
const FAR = 4_000_000_000_000_000;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, revealsAt: 0.5, turnsPerSide: 20, ...errands },
});
const extDeps = (c: Config = config()): ExtensionDeps => ({ db, judge, config: c, log, built: LIFTED });

/** An open thread (A's card delivered) with an extension passed at R + 1 and its run running in S. */
async function passedWithRun(): Promise<SeededErrand & { runId: string }> {
  const s = await delivered();
  await db.query("update errands set notes_revision = 1 where id = $1", [s.errand.id]);
  await db.tx(async (t) => {
    await addExtension(t, { errandId: s.errand.id, revision: 1, callSeqs: [], reportId: null });
    expect(await passExtension(t, s.errand.id, 1)).toBe(true);
    await t.query("delete from errand_owed where errand_id = $1 and kind = 'extension'", [s.errand.id]);
  });
  const runId = (await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at,
                             errand_id, errand_step, errand_revision)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', now(), $4, 'extension', 1) returning id`,
    [s.s, s.x, a.id, s.errand.id],
  )).rows[0]!.id;
  return { ...s, runId };
}

describe("K2: one version raise a commit", () => {
  test("the extension's post taking X from 19 to 20: posted and settled by the fuse in one commit — the version + 1", async () => {
    const s = await passedWithRun();
    await db.query("update errands set initiator_fuse = 19, version = $2 where id = $1", [s.errand.id, FAR]);
    expect(await acceptExtension(extDeps(), s.runId, "我主人说 5 月 2 号到 6 号都有空")).toBe("posted");
    expect((await db.query("select state, fuse from errands where id = $1", [s.errand.id])).rows[0]).toEqual({ state: "done", fuse: "turns" });
    expect(await versionOf(s.errand.id)).toBe(FAR + 1);
  });

  test("S6 K6 (S5 re-review #11): the post taking X from 19 to 20 moves the version ONCE in its commit — never raised twice and set back", async () => {
    const s = await passedWithRun();
    await db.query("update errands set initiator_fuse = 19, version = $2 where id = $1", [s.errand.id, FAR]);
    // Every move of `errands.version`, recorded by a trigger of this test alone (dropped below).
    await db.query("create table s6_version_moves (errand_id uuid, old_v bigint, new_v bigint)");
    await db.query(
      `create function s6_version_moved() returns trigger language plpgsql as $f$
         begin insert into s6_version_moves values (new.id, old.version, new.version); return new; end $f$`,
    );
    await db.query("create trigger s6_version_moved after update of version on errands for each row when (old.version is distinct from new.version) execute function s6_version_moved()");
    try {
      expect(await acceptExtension(extDeps(), s.runId, "我主人说 5 月 2 号到 6 号都有空")).toBe("posted");
      const moves = (await db.query<{ old_v: string; new_v: string }>("select old_v::text, new_v::text from s6_version_moves where errand_id = $1", [s.errand.id])).rows;
      expect(moves).toEqual([{ old_v: String(FAR), new_v: String(FAR + 1) }]);
    } finally {
      await db.query("drop trigger if exists s6_version_moved on errands");
      await db.query("drop function if exists s6_version_moved()");
      await db.query("drop table if exists s6_version_moves");
    }
    expect((await db.query("select state, fuse from errands where id = $1", [s.errand.id])).rows[0]).toEqual({ state: "done", fuse: "turns" });
    expect(await versionOf(s.errand.id)).toBe(FAR + 1);
  });

  test("an extension refused at the fuse (X at 20 already): settled with its closing — the version + 1", async () => {
    const s = await passedWithRun();
    await db.query("update errands set initiator_fuse = 20, version = $2 where id = $1", [s.errand.id, FAR]);
    expect(await acceptExtension(extDeps(), s.runId, "我主人说 5 月 2 号到 6 号都有空")).toBe("refused");
    expect((await db.query("select state, fuse from errands where id = $1", [s.errand.id])).rows[0]).toEqual({ state: "done", fuse: "turns" });
    expect(await versionOf(s.errand.id)).toBe(FAR + 1);
  });

  test("End with its closing (both finals owed, B's line): the version + 1", async () => {
    const s = await delivered();
    await db.query("update errands set version = $2 where id = $1", [s.errand.id, FAR]);
    expect(await endThread({ db, config: app.deps.config, log, built: LIFTED }, s.errand.id, a.id)).toBe("ended");
    expect((await db.query("select count(*)::int as n from errand_owed where errand_id = $1 and kind = 'final'", [s.errand.id])).rows[0]).toEqual({ n: 2 });
    expect(await versionOf(s.errand.id)).toBe(FAR + 1);
  });
});

// =====================================================================================================================================
// S5 (§5): the limits.

const POINT = 1_000_000n;
const linesOf = async (errandId: string) =>
  (await db.query<{ owner_id: string; code: string }>("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line' order by owner_id, code", [errandId])).rows;
const owedOf = async (errandId: string) =>
  (await db.query<{ side: string; kind: string; refused: boolean; tries: number }>(
    "select side, kind, refused_at is not null as refused, tries from errand_owed where errand_id = $1 order by side, kind",
    [errandId],
  )).rows;

/** A run of Y's (target side) of errand `e`, admitted now — an answer (or Y's final) — that settled `micro` on B's site model, or none (`provider`: B's own key). */
async function yRun(
  e: { id: string; targetId: string; targetOwnerId: string; ownerId: string },
  s: string,
  o: { step?: "answer" | "report"; micro?: bigint; provider?: boolean; ownPress?: boolean } = {},
) {
  const step = o.step ?? "answer";
  // `ownPress`: B's own run of Y's final (B's 「让 {Y} 总结一下」: lane own, caller B, on B's own points).
  const run = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, admitted_at, finished_at, source, model,
                             errand_id, errand_step, errand_report)
     values ('reply', 'done', $1, $2, $3, $4, $9, 'agent', now(), now(), $5, case when $5::text is not null then 'b-own-model' end, $6, $7, $8) returning id`,
    [s, e.targetId, e.targetOwnerId, o.ownPress ? e.targetOwnerId : e.ownerId, o.provider ? "provider" : null, e.id, step, step === "report" ? "final" : null, o.ownPress ? "own" : "others"],
  );
  if (o.micro !== undefined) {
    await db.query(
      `insert into usage_records (owner_id, agent_id, run_id, purpose, source, model, cost_micro, free_micro, outcome, created_at)
       values ($1, $2, $3, 'reply', 'site', 'fast', $4, $4, 'done', now())`,
      [e.targetOwnerId, e.targetId, run.rows[0]!.id, o.micro.toString()],
    );
  }
}

describe("S5: B's answer threshold and report admission (§5)", () => {
  const admitted = (e: Parameters<typeof askerAdmissible>[2], kind: "answer" | "report", built?: Built) =>
    db.tx((t) => askerAdmissible(t, app.deps.config, e, new Date(), { kind, ...(built ? { built } : {}) }));

  test("lifted: on B's own key 20 answers and a final count 21 × 6 = 126 nominal points — still under 127.5, so the share never stops such a thread before the fuse; the 22nd chain (132) bars an answer, never a report (150)", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    for (let i = 0; i < 20; i++) await yRun(s.errand, s.s!, { provider: true });
    await yRun(s.errand, s.s!, { step: "report", provider: true });
    expect(await admitted(s.errand, "answer", LIFTED)).toBe("ok");
    expect(await admitted(s.errand, "report", LIFTED)).toBe("ok");
    await yRun(s.errand, s.s!, { provider: true });
    expect(await admitted(s.errand, "answer", LIFTED)).toBe("asker_share");
    expect(await admitted(s.errand, "report", LIFTED)).toBe("ok");
  });

  test("lifted: an answer is admitted below 0.85 × ⌊N × 0.5⌋ = 127.5 points and refused at it; Y's final below 150 and refused at it", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await yRun(s.errand, s.s!, { micro: 127n * POINT + 499_999n });
    expect(await admitted(s.errand, "answer", LIFTED)).toBe("ok");
    await yRun(s.errand, s.s!, { micro: 1n });
    expect(await admitted(s.errand, "answer", LIFTED)).toBe("asker_share");
    await yRun(s.errand, s.s!, { step: "report", micro: 22n * POINT + 499_999n });
    expect(await admitted(s.errand, "report", LIFTED)).toBe("ok");
    await yRun(s.errand, s.s!, { step: "report", micro: 1n });
    expect(await admitted(s.errand, "report", LIFTED)).toBe("asker_share");
  });

  test("fix round 1 #4, lifted: B's own press of Y's final (lane own, caller B, B's points) is no use of A's share — at 126, B's 6-point own run leaves A's answer admitted", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await yRun(s.errand, s.s!, { micro: 126n * POINT });
    await yRun(s.errand, s.s!, { step: "report", micro: 6n * POINT, ownPress: true });
    await yRun(s.errand, s.s!, { step: "report", provider: true, ownPress: true });
    expect(await admitted(s.errand, "answer", LIFTED)).toBe("ok");
    expect(await admitted(s.errand, "report", LIFTED)).toBe("ok");
  });

  // (I3's flip removed `askerTurnsPerDay`: milestone 1's count of answers is gone, clamped or lifted — was "the 9th answer is asker_turns".)
  test("no count of answers: the 9th answer of the day is admitted — as shipped, clamped and lifted alike", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    for (let i = 0; i < 8; i++) await yRun(s.errand, s.s!, { provider: true });
    expect(await admitted(s.errand, "answer")).toBe("ok");
    expect(await admitted(s.errand, "answer", CLAMPED)).toBe("ok");
    expect(await admitted(s.errand, "answer", LIFTED)).toBe("ok");
  });
});

// ---------- A's step only while A's pots cover the step and one final page.

const PRICE = { inputMicroPerToken: 1, outputMicroPerToken: 2 };
const model = (o: { source?: "site" | "provider"; tier?: "free" | "paid"; contextTokens?: number } = {}) =>
  ({ source: o.source ?? "site", tier: o.tier ?? "free", price: o.source === "provider" ? undefined : PRICE, contextTokens: o.contextTokens ?? 100_000, call: { maxOutputTokens: 1000 } }) as unknown as Pick<
    Resolved,
    "source" | "tier" | "price" | "call" | "contextTokens"
  >;
/**
 * One final page's hold on `model()` (config: `reportOutputTokens` 600, `stepThreadWeight` 6000), 2026-12-05 (`pageInputTokens`): its
 * input is the step's held input (`HELD`, 5 000: the persona, D5's set and a frame are in it), a whole page of the thread (3 × 6 000 bytes),
 * a running summary (8 × 600) and a report's frame (2 000) = 29 800 tokens at 1 — well inside what the model carries beside the page's
 * output (99 400) —, its output min(1000, 600) = 600 at 2 → 31 000. (Was 100 600: the model's whole context, some 300 points on a paid model.)
 */
const HELD = 5_000;
const PAGE = 31_000n;
const STEP = 10_000n;
const setBalance = async (ownerId: string, micro: bigint) => {
  await db.tx((t) => lockAccount(t, ownerId));
  await db.query("update accounts set balance_micro = $2 where principal_id = $1", [ownerId, micro.toString()]);
};
const covered = (o: { free: bigint; resolved?: ReturnType<typeof model>; built?: Built; runId?: string | null; q?: Db }) =>
  (o.q ?? db).tx((t) =>
    stepCovered(t, { ...app.deps.config, freeDailyMicro: o.free }, { ownerId: a.id, runId: o.runId ?? null, resolved: o.resolved ?? model(), stepHoldMicro: STEP, stepHeldTokens: HELD, now: new Date(), ...(o.built ? { built: o.built } : {}) }),
  );

describe("S5: A's step only while A's pots cover it and one final page (§5)", () => {
  test("a free-tier model: the allowance and the balance together — exactly the step and a page → ok; a micro-point less → points_self", async () => {
    await setBalance(a.id, 0n);
    expect(await covered({ free: STEP + PAGE, built: LIFTED })).toBe("ok");
    expect(await covered({ free: STEP + PAGE - 1n, built: LIFTED })).toBe("points_self");
    await setBalance(a.id, 1n);
    expect(await covered({ free: STEP + PAGE - 1n, built: LIFTED })).toBe("ok");
  });

  test("a model whose context is smaller than a page's estimate: the page is what one call carries beside its output", async () => {
    // 10 000 − 600 = 9 400 tokens at 1, and 600 at 2 → 10 600.
    await setBalance(a.id, 0n);
    const small = model({ contextTokens: 10_000 });
    expect(await covered({ free: STEP + 10_600n, resolved: small, built: LIFTED })).toBe("ok");
    expect(await covered({ free: STEP + 10_600n - 1n, resolved: small, built: LIFTED })).toBe("points_self");
  });

  test("a paid-tier model: the balance alone (the free allowance pays nothing of it)", async () => {
    await setBalance(a.id, STEP + PAGE - 1n);
    expect(await covered({ free: 1_000n * POINT, resolved: model({ tier: "paid" }), built: LIFTED })).toBe("points_self");
    await setBalance(a.id, STEP + PAGE);
    expect(await covered({ free: 0n, resolved: model({ tier: "paid" }), built: LIFTED })).toBe("ok");
  });

  test("what A's other running runs hold is not A's to spend; the step's own run aside", async () => {
    await setBalance(a.id, 0n);
    const x = (await mustCreateAgent(app, a)).id as string;
    const own = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [x])).rows[0]!.c;
    const held = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at, money_rule, charge_to, hold_micro, source, model)
         values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', now(), 1, 'free', 1, 'site', 'fast') returning id`,
        [own, x, a.id],
      )
    ).rows[0]!.id;
    expect(await covered({ free: STEP + PAGE, built: LIFTED })).toBe("points_self");
    expect(await covered({ free: STEP + PAGE, built: LIFTED, runId: held })).toBe("ok");
  });

  test("A's own provider key: nothing is checked → ok; clamped (milestone 1's constants): ok, and not one statement", async () => {
    expect(await covered({ free: 0n, resolved: model({ source: "provider" }), built: LIFTED })).toBe("ok");
    const statements: string[] = [];
    const recording = {
      ...db,
      tx: <T,>(fn: (t: Tx) => Promise<T>) => db.tx((t) => fn(new Proxy(t, { get: (o, k) => (k === "query" ? (sql: string, p?: unknown[]) => (statements.push(sql), o.query(sql, p)) : Reflect.get(o, k)) }))),
    } as Db;
    expect(await covered({ free: 0n, q: recording, built: CLAMPED })).toBe("ok");
    expect(statements).toEqual([]);
  });
});

// ---------- A limit that stops a thread says so, to each owner (§4's table): the ending and both closings.

describe("S5: a limit that stops the thread (stopByLimit)", () => {
  const cases = [
    { cause: "points", a: "points_self", b: "peer_stopped", endCause: "money", side: null },
    { cause: "share", a: "share_self", b: "stopped_b", endCause: "asker_share", side: "target" },
    { cause: "others_limit", a: "unavailable_other", b: "stopped_b", endCause: "others_limit", side: "target" },
    { cause: "privacy", a: "privacy_spent", b: "peer_stopped", endCause: "judge", side: null },
  ] as const;
  for (const c of cases) {
    test(`${c.cause}: ended unavailable (${c.endCause}); A reads ${c.a}, B ${c.b}; both finals owed; the version + 1`, async () => {
      const s = await delivered();
      await db.query("update errands set version = $2 where id = $1", [s.errand.id, FAR]);
      const ended = await db.tx((t) => stopByLimit(t, s.errand.id, c.cause, LIFTED));
      expect(ended).not.toBeNull();
      expect((await db.query("select state, end_reason, end_cause, end_side from errands where id = $1", [s.errand.id])).rows[0]).toEqual({
        state: "ended",
        end_reason: "unavailable",
        end_cause: c.endCause,
        end_side: c.side,
      });
      const want = [
        { owner_id: a.id, code: c.a },
        { owner_id: b.id, code: c.b },
      ].sort((p, q) => (p.owner_id < q.owner_id ? -1 : 1));
      expect(await linesOf(s.errand.id)).toEqual(want);
      expect(await owedOf(s.errand.id)).toEqual([
        { side: "initiator", kind: "final", refused: false, tries: 0 },
        { side: "target", kind: "final", refused: false, tries: 0 },
      ]);
      expect(await versionOf(s.errand.id)).toBe(FAR + 1);
    });
  }

  test("each closing line waits for its side's final (or its refusal); A's, once delivered, counts the ending errand_ended once", async () => {
    const s = await delivered();
    await db.tx((t) => stopByLimit(t, s.errand.id, "points", LIFTED));
    const metrics: Array<Record<string, unknown>> = [];
    const counting = { ...log, info: (o: Record<string, unknown>) => void metrics.push(o) } as unknown as FastifyBaseLogger;
    await deliver({ db, log: counting, built: LIFTED }, s.errand.id);
    const shown = async () =>
      (await db.query<{ code: string }>("select d.code from errand_deliveries d where d.errand_id = $1 and d.kind = 'line' and d.message_id is not null order by d.code", [s.errand.id])).rows.map(
        (r) => r.code,
      );
    expect(await shown()).toEqual([]);
    await refuseFinal(db, s.errand.id);
    await deliver({ db, log: counting, built: LIFTED }, s.errand.id);
    expect(await shown()).toEqual(["peer_stopped", "points_self"]);
    expect(metrics.filter((m) => m.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "unavailable" }]);
  });

  test("clamped (milestone 1's constants): milestone 1's ending — A's line as milestone 1 writes it, nothing for B, nothing owed", async () => {
    const s = await delivered();
    await db.tx((t) => stopByLimit(t, s.errand.id, "share", CLAMPED));
    expect(await linesOf(s.errand.id)).toEqual([{ owner_id: a.id, code: "unavailable_other" }]);
    expect(await owedOf(s.errand.id)).toEqual([]);
  });

  test("fix round 1 #2: clamped, a pending points_self line (written lifted) is no ending of milestone 1's — delivered clamped it counts no errand_ended", async () => {
    const s = await delivered();
    await db.tx((t) => stopByLimit(t, s.errand.id, "points", LIFTED));
    const metrics: Array<Record<string, unknown>> = [];
    const counting = { ...log, info: (o: Record<string, unknown>) => void metrics.push(o) } as unknown as FastifyBaseLogger;
    await deliver({ db, log: counting, built: CLAMPED }, s.errand.id);
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1 and code = 'points_self' and message_id is not null", [s.errand.id])).rowCount).toBe(1);
    expect(metrics.filter((m) => m.metric === "errand_ended")).toEqual([]);
  });

  test("fix round 1 #6 (not a defect): a post that holds S, the Agents and the errand (basis.ts's order) commits before the stop reads the end — its message is inside end_seq", async () => {
    const s = await delivered();
    let seq = 0;
    const poster = await holding(async (t) => {
      await lockConversation(t, s.s!);
      await lockAgents(t, [s.x, s.y]);
      await lockErrand(t, s.errand.id);
      seq = Number((await t.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [s.s])).rows[0]!.seq);
      await t.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb)", [s.s, seq, s.y, JSON.stringify({ text: "好的" })]);
    });
    let stop: Promise<unknown> = Promise.resolve(null);
    try {
      stop = db.tx((t) => stopByLimit(t, s.errand.id, "points", LIFTED));
      await waitForLockWait();
    } finally {
      await poster.end();
    }
    expect(await stop).not.toBeNull();
    expect((await readErrand(db, s.errand.id))!.endSeq).toBe(seq);
  });

  test("S6 K3 (S5 re-review #6): a poster holding ONLY S (its message written, the errand not yet taken): the stop waits on S's row (D12: conversation → Agents → errand), and the message is inside end_seq", async () => {
    const s = await delivered();
    let seq = 0;
    const poster = await holding(async (t) => {
      await lockConversation(t, s.s!);
      seq = Number((await t.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [s.s])).rows[0]!.seq);
      await t.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb)", [s.s, seq, b.id, JSON.stringify({ text: "我再想想" })]);
    });
    let stop: Promise<unknown> = Promise.resolve(null);
    let early: unknown;
    try {
      stop = db.tx((t) => stopByLimit(t, s.errand.id, "points", LIFTED));
      early = await Promise.race([stop.then(() => "finished"), new Promise((r) => setTimeout(() => r("waiting"), 500))]);
    } finally {
      await poster.end();
    }
    expect(early).toBe("waiting");
    expect(await stop).not.toBeNull();
    expect((await readErrand(db, s.errand.id))!.endSeq).toBe(seq);
  });

  // Fix round 1 #7 (S6 K4): X's final written after a limit's ending — store.ts `addReport` (frozen) still writes its generic `done` line;
  // the outbox, which owns what A reads, drops it: A already has the ending's own line. A reads one ending, counted once.
  test("fix round 1 #7 (S6 K4): after points_self, X's final written — A reads one ending line (points_self, then the report), errand_ended counted once", async () => {
    const s = await delivered();
    await db.tx((t) => stopByLimit(t, s.errand.id, "points", LIFTED));
    await db.tx((t) => addReport(t, { errandId: s.errand.id, side: "initiator", kind: "final", text: "（总结）" }));
    const metrics: Array<Record<string, unknown>> = [];
    const counting = { ...log, info: (o: Record<string, unknown>) => void metrics.push(o) } as unknown as FastifyBaseLogger;
    await deliver({ db, log: counting, built: LIFTED }, s.errand.id);
    expect((await linesOf(s.errand.id)).filter((l) => l.owner_id === a.id)).toEqual([{ owner_id: a.id, code: "points_self" }]);
    const toA = (await db.query<{ what: string }>(
      `select case when d.kind = 'report' then 'report' else d.code end as what from errand_deliveries d join messages m on m.id = d.message_id
        where d.errand_id = $1 and d.owner_id = $2 and d.kind in ('line', 'report') order by m.seq`,
      [s.errand.id, a.id],
    )).rows.map((r) => r.what);
    expect(toA).toEqual(["report", "points_self"]);
    expect(metrics.filter((m) => m.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "unavailable" }]);
  });

  test("S6 K4: a thread settled by the fuse, then X's final: A reads fuse_turns, never a second ending (done); an ordinary settling's final still says done", async () => {
    const fused = await delivered();
    await db.tx(async (t) => {
      await lockConversation(t, fused.s!);
      await t.query("update errands set state = 'done', fuse = 'turns', end_seq = 0 where id = $1", [fused.errand.id]);
      await addDelivery(t, { errandId: fused.errand.id, ownerId: a.id, agentId: fused.x, kind: "line", code: "fuse_turns" });
      await addReport(t, { errandId: fused.errand.id, side: "initiator", kind: "final", text: "（总结）" });
    });
    await deliver({ db, log, built: LIFTED }, fused.errand.id);
    expect((await linesOf(fused.errand.id)).filter((l) => l.owner_id === a.id)).toEqual([{ owner_id: a.id, code: "fuse_turns" }]);
    const plain = await delivered();
    await db.query("update errands set state = 'done', end_seq = 0 where id = $1", [plain.errand.id]);
    await db.tx((t) => addReport(t, { errandId: plain.errand.id, side: "initiator", kind: "final", text: "（总结）" }));
    await deliver({ db, log, built: LIFTED }, plain.errand.id);
    expect((await linesOf(plain.errand.id)).filter((l) => l.owner_id === a.id)).toEqual([{ owner_id: a.id, code: "done" }]);
  });

  test("an errand no longer live: null, nothing written", async () => {
    const s = await delivered();
    await db.query("update errands set state = 'done' where id = $1", [s.errand.id]);
    expect(await db.tx((t) => stopByLimit(t, s.errand.id, "points", LIFTED))).toBeNull();
    expect(await linesOf(s.errand.id)).toEqual([]);
  });
});

// ---------- 让 {Agent} 总结一下: POST /api/errands/:id/summary {version} (D12).

/** An open two-owner thread ended by A (both finals owed), with `refused` sides' finals recorded refused. */
async function endedWithRefused(refused: ReadonlyArray<"initiator" | "target">): Promise<SeededErrand> {
  const s = await delivered();
  expect(await endThread({ db, config: app.deps.config, log, built: LIFTED }, s.errand.id, a.id)).toBe("ended");
  // End queues both finals at once when their Agents are free. These cases are about finals that could NOT be made: the state End leaves
  // when neither Agent was free to take its ticket — the obligations owed, no run — which is what a refusal is then recorded on.
  await db.query("delete from agent_runs where errand_id = $1 and errand_step = 'report' and errand_report = 'final' and status = 'queued'", [s.errand.id]);
  await refuseFinal(db, s.errand.id, refused);
  return s;
}
const runsOf = async (errandId: string) =>
  (await db.query<{ agent_id: string; owner_id: string; caller_id: string; lane: string; status: string; errand_report: string; covers: string }>(
    "select agent_id, owner_id, caller_id, lane, status, errand_report, covers_seq::text as covers from agent_runs where errand_id = $1 and errand_step = 'report' order by created_at",
    [errandId],
  )).rows;
const press = (who: Actor, errandId: string, version: number) => post(who, `/api/errands/${errandId}/summary`, { version });

describe("S5: POST /api/errands/:id/summary (lifted)", () => {
  test("with cross-owner errands off the target cannot start a summary, while the initiator can still get the final", async () => {
    const s = await endedWithRefused(["initiator", "target"]);
    const version = await versionOf(s.errand.id);
    const off = config({ crossOwner: false });
    const ask = (by: string) => db.tx((t) => summaryPress(t, off, { errandId: s.errand.id, by, version, now: () => new Date(), built: LIFTED }));
    expect(await ask(b.id)).toBeNull();
    expect(await runsOf(s.errand.id)).toEqual([]);
    expect(await versionOf(s.errand.id)).toBe(version);
    expect(await ask(a.id)).not.toBeNull();
    expect(await runsOf(s.errand.id)).toEqual([expect.objectContaining({ agent_id: s.x, caller_id: a.id, lane: "own", status: "queued" })]);
  });

  test("A, X's final refused, at the card's version → 200: X's final queued as A's own run to the frozen end; the refusal stands (the button goes with the report); the card's version raised, its push marked, its summary running", async () => {
    const s = await endedWithRefused(["initiator"]);
    const version = await versionOf(s.errand.id);
    expect(await press(a, s.errand.id, version)).toEqual({ status: 200, json: { ok: true } });
    const endSeq = String((await readErrand(db, s.errand.id))!.endSeq);
    expect(await runsOf(s.errand.id)).toEqual([{ agent_id: s.x, owner_id: a.id, caller_id: a.id, lane: "own", status: "queued", errand_report: "final", covers: endSeq }]);
    expect(await owedOf(s.errand.id)).toEqual([
      { side: "initiator", kind: "final", refused: true, tries: 1 },
      { side: "target", kind: "final", refused: false, tries: 0 },
    ]);
    expect(await versionOf(s.errand.id)).toBeGreaterThan(version);
    expect((await db.query("select 1 from errand_marks where key = $1", [cardPushKey(s.errand.id)])).rowCount).toBe(1);
    expect((await ownerCardOf(db, s.errand.id, { errandsOn: true, socialOn: true, built: LIFTED }))!).toMatchObject({ summary: "running" });
    // Pressed again while it is queued: nothing more.
    expect(await press(a, s.errand.id, await versionOf(s.errand.id))).toEqual(NOT_FOUND);
    expect(await runsOf(s.errand.id)).toHaveLength(1);
  });

  test("B, Y's final refused → 200: Y's final queued as B's own run (owner and caller B, lane own), on B's own points", async () => {
    const s = await endedWithRefused(["target"]);
    expect(await press(b, s.errand.id, await versionOf(s.errand.id))).toEqual({ status: 200, json: { ok: true } });
    expect(await runsOf(s.errand.id)).toEqual([expect.objectContaining({ agent_id: s.y, owner_id: b.id, caller_id: b.id, lane: "own", status: "queued", errand_report: "final" })]);
  });

  test("anything else → 404, nothing queued: another side's refused final, a stale version, a stranger, no refused final, an open thread", async () => {
    const s = await endedWithRefused(["initiator"]);
    const v = await versionOf(s.errand.id);
    expect(await press(b, s.errand.id, v)).toEqual(NOT_FOUND);
    expect(await press(a, s.errand.id, v - 1)).toEqual(NOT_FOUND);
    const c = await signUp(app, "carol");
    expect(await press(c, s.errand.id, v)).toEqual(NOT_FOUND);
    const none = await endedWithRefused([]);
    expect(await press(a, none.errand.id, await versionOf(none.errand.id))).toEqual(NOT_FOUND);
    const open = await delivered();
    expect(await press(a, open.errand.id, await versionOf(open.errand.id))).toEqual(NOT_FOUND);
    expect(await runsOf(s.errand.id)).toEqual([]);
    expect(await runsOf(none.errand.id)).toEqual([]);
  });

  test("A's points cannot pay it now (a paid-tier model, no balance): the app's usual 402 no_quota inline, nothing queued, the refusal and the version as they were", async () => {
    const s = await endedWithRefused(["initiator"]);
    await db.query("update agents set model_source = 'site', site_model_id = 'thinker', provider_id = null, provider_model = null where principal_id = $1", [s.x]);
    await setBalance(a.id, 0n);
    const v = await versionOf(s.errand.id);
    expect(await press(a, s.errand.id, v)).toEqual({ status: 402, json: { error: "no_quota", reason: "balance" } });
    expect(await runsOf(s.errand.id)).toEqual([]);
    expect(await owedOf(s.errand.id)).toEqual([
      { side: "initiator", kind: "final", refused: true, tries: 1 },
      { side: "target", kind: "final", refused: false, tries: 0 },
    ]);
    expect(await versionOf(s.errand.id)).toBe(v);
  });

  test("S6 K5 (S5 re-review #8): an eligible press while X is busy in S with an UNRELATED run → the retryable 503 busy (never 404), nothing changed; pressed again once X is free → 200, queued", async () => {
    const s = await endedWithRefused(["initiator"]);
    const other = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs)
         values ('reply', 'running', $1, $2, $3, $4, 'own', 'agent', 0, '{}') returning id`,
        [s.s, s.x, a.id, b.id],
      )
    ).rows[0]!.id;
    const v = await versionOf(s.errand.id);
    expect(await press(a, s.errand.id, v)).toEqual({ status: 503, json: { error: "busy" } });
    expect(await runsOf(s.errand.id)).toEqual([]);
    expect(await owedOf(s.errand.id)).toEqual([
      { side: "initiator", kind: "final", refused: true, tries: 1 },
      { side: "target", kind: "final", refused: false, tries: 0 },
    ]);
    expect(await versionOf(s.errand.id)).toBe(v);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [other]);
    expect(await press(a, s.errand.id, v)).toEqual({ status: 200, json: { ok: true } });
    expect(await runsOf(s.errand.id)).toEqual([expect.objectContaining({ agent_id: s.x, status: "queued", errand_report: "final" })]);
  });

  test("fix round 1 #8: an open thread with a refused final row (no frozen endpoint) → 404, nothing queued", async () => {
    const s = await delivered();
    await refuseFinal(db, s.errand.id, ["initiator"], { create: true });
    expect(await press(a, s.errand.id, await versionOf(s.errand.id))).toEqual(NOT_FOUND);
    expect(await runsOf(s.errand.id)).toEqual([]);
  });

  test("fix round 1 #9: a press waiting on the presser's account across midnight reads the new day's allowance (the clock read under the account lock)", async () => {
    const s = await endedWithRefused(["initiator"]);
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = $1", [s.x]);
    await setBalance(a.id, 0n);
    const config = app.deps.config;
    const yesterday = new Date(siteDayStart(new Date(), config.siteTimezone, 0).getTime() - 60_000);
    // Yesterday's allowance spent whole (today's untouched); the model X's free-tier `fast`.
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2::date, $3)", [a.id, siteDay(yesterday, config.siteTimezone), config.freeDailyMicro.toString()]);
    let midnight = false;
    const version = await versionOf(s.errand.id);
    const holder = await holding(async (t) => {
      await lockAccount(t, a.id);
    });
    let pressed: Promise<unknown> = Promise.resolve(null);
    try {
      pressed = db.tx((t) => summaryPress(t, config, { errandId: s.errand.id, by: a.id, version, now: () => (midnight ? new Date() : yesterday), built: LIFTED }));
      await waitForLockWait();
      midnight = true;
    } finally {
      await holder.end();
    }
    expect(await pressed).not.toBeNull();
    expect(await runsOf(s.errand.id)).toEqual([expect.objectContaining({ agent_id: s.x, status: "queued" })]);
  });
});

// ---------- The ask reads B's answer threshold (lifted): no thread is started, or extended, that Y could not answer.

describe("S5: the ask and B's answer threshold (lifted)", () => {
  const intentIs = (p: number): Record<string, number> =>
    Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));
  const askConfig = (): Config => config({ intentAt: 0.5, useAt: 0.5, typedAt: 0.5, namedAt: 0.5, relatedAt: 0.5 });
  async function agentOf(owner: Actor, part: string, name: string) {
    const created = await mustCreateAgent(app, owner, { handle: part, name, model: { source: "site", id: "fast" } });
    return { id: created.id as string, own: created.conversationId as string, handle: `${owner.handle}.${part}` };
  }
  async function asked(x: { id: string; own: string }, text: string, built?: Built) {
    const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [x.own])).rows[0]!.seq);
    await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb)", [x.own, seq, a.id, JSON.stringify({ text })]);
    await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running')", [x.id, x.own]);
    const runId = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
         values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], now()) returning id`,
        [x.own, x.id, a.id, seq, [seq]],
      )
    ).rows[0]!.id;
    return createAskTool({ db, judge, config: askConfig(), log, ...(built ? { built } : {}) })({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own });
  }
  /** A's use of B's others' points today at the answer threshold: B's N 2 points → share 1, threshold 0.85; an earlier thread's answer used 0.85. */
  async function shareReached(x: { id: string }, y: { id: string }) {
    await setOwnerLimit(db, b.id, 2n * POINT);
    const earlier = await seedErrand(app, { a, b, state: "done", x: x.id, y: y.id });
    await yRun(earlier.errand, earlier.s!, { micro: 850_000n });
  }
  const errandsOf = async (x: string) => (await db.query<{ n: number }>("select count(*)::int as n from errands where initiator_id = $1", [x])).rows[0]!.n;

  test("a new thread toward B's Agent while A's share of B's is at the answer threshold → limit, nothing written; clamped → started (milestone 1)", async () => {
    judge.answer(() => ({ intent: intentIs(0.9) }));
    const x = await agentOf(a, "xa", "小记");
    const y = await agentOf(b, "amo", "阿默");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    await shareReached(x, y);
    const before = await errandsOf(x.id);
    expect((await asked(x, `问问 @${y.handle} 周末有没有空`, LIFTED)).state).toBe("limit");
    expect(await errandsOf(x.id)).toBe(before);
    expect((await asked(x, `问问 @${y.handle} 周六有没有空`, CLAMPED)).state).toBe("started");
  });

  // Fix round 1 #5: an extension is X's (A's points), not Y's: A's instruction is never discarded with the daily thread count's answer while
  // an admitted answer of Y's may still run — the share is enforced where Y's next answer is admitted (which then stops the thread, saying so).
  test("an extension of X's own open thread while the share is at the threshold → extended, its extension staged (the share read at Y's next answer)", async () => {
    judge.answer(() => ({ intent: intentIs(0.9) }));
    const x = await agentOf(a, "xa", "小记");
    const y = await agentOf(b, "amo", "阿默");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const open = await seedErrand(app, { a, b, state: "open", x: x.id, y: y.id, nextSide: "target" });
    await db.query("update errands set notes_revision = 0 where id = $1", [open.errand.id]);
    await shareReached(x, y);
    expect((await asked(x, `跟 @${y.handle} 说我 5 月 2 号到 6 号有空`, LIFTED)).state).toBe("extended");
    expect((await db.query<{ n: number }>("select count(*)::int as n from errand_extensions where errand_id = $1", [open.errand.id])).rows[0]!.n).toBe(1);
  });
});

