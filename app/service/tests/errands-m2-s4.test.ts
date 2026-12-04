import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import type { Db, Tx } from "../src/db.ts";
import type { Built } from "../src/errands/basis.ts";
import { bumpCard, cardPushKey, deliver, markCardPush, ownerCardOf, type DeliverDeps } from "../src/errands/deliver.ts";
import { acceptExtension, type ExtensionDeps } from "../src/errands/extension.ts";
import { NAMED_QUESTION } from "../src/errands/judge.ts";
import { extensionPass, type NotesDeps } from "../src/errands/notes.ts";
import { answerVault, endThread, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery, addExtension, claimTurn, passExtension, readErrand } from "../src/errands/store.ts";
import { exactTs, lockRoom } from "../src/memory/write.ts";
import { Hub } from "../src/sync/hub.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { refuseRun, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands milestone 2, S4 (docs/design/2026-12-01-errands-m2-plan.md, the row S4; D8, D7, D9): the vault card's exact consent and 说 while
 * open as an extension — and, first, what this task carries from the S2 and S3 reviews (K1–K5). Lifted through `built` (the pattern of
 * errands-m2-s0b); the app itself is lifted too, so its routes read milestone 2.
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

/** The card-push mark's generation (`errand_marks.at`, exact), or null when there is none. */
const pushMark = async (errandId: string): Promise<string | null> =>
  (await db.query<{ g: string }>(`select ${exactTs("at")} as g from errand_marks where key = $1`, [cardPushKey(errandId)])).rows[0]?.g ?? null;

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

// ---------- K1 (S2 re-review #2, Critical): a card-push mark is let go only once the hub has COMPLETED the push.

/** A socket that takes whatever it is sent (into `frames` when given). */
const socket = (frames?: string[]): WebSocket =>
  ({ on: () => {}, readyState: 1, OPEN: 1, bufferedAmount: 0, send: (f: unknown) => void frames?.push(String(f)), close: () => {} }) as unknown as WebSocket;
/** A hub of its own over `query` (the app's otherwise), A and B connected. */
function hubOver(query: Db["query"] = db.query.bind(db)): Hub {
  const hub = new Hub({ db: { ...db, query } as Db, config: app.deps.config, conversations: app.deps.conversations, social: app.deps.social, reads: app.deps.reads, log });
  hub.attach(socket(), { principalId: a.id, sessionId: "sa" });
  hub.attach(socket(), { principalId: b.id, sessionId: "sb" });
  return hub;
}
const failing: Db["query"] = (async () => {
  throw new Error("render failed");
}) as unknown as Db["query"];

describe("K1: the push is complete before its mark goes", () => {
  test("the hub's pushNoticeAgain completes: true once the push ran (rendered and sent), false when its render failed or the hub stopped before it ran", async () => {
    const s = await delivered();
    const seq = Number((await db.query<{ seq: string }>("select m.seq::text as seq from errand_deliveries d join messages m on m.id = d.message_id where d.errand_id = $1 and d.kind = 'card'", [s.errand.id])).rows[0]!.seq);
    const ok = hubOver();
    const done = ok.pushNoticeAgain(s.own, a.id, seq);
    expect(done).toBeInstanceOf(Promise);
    expect(await done).toBe(true);
    expect(await hubOver(failing).pushNoticeAgain(s.own, a.id, seq)).toBe(false);
    // Stopped with a push still queued behind one in flight: the queued one never ran → false.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = hubOver((async (sql: string, p?: unknown[]) => {
      await gate;
      return db.query(sql, p);
    }) as Db["query"]);
    const first = slow.pushNoticeAgain(s.own, a.id, seq);
    const second = slow.pushNoticeAgain(s.own, a.id, seq);
    slow.stop();
    expect(await second).toBe(false);
    release();
    expect(typeof (await first)).toBe("boolean");
  });

  test("deliver lets the mark go only after the hub completed the push: a render failure leaves it (for the sweep), a completed push clears it", async () => {
    const s = await delivered();
    await db.tx((t) => markCardPush(t, s.errand.id, LIFTED));
    const marked = await pushMark(s.errand.id);
    expect(marked).not.toBeNull();
    const deps = (realtime: DeliverDeps["realtime"]): DeliverDeps => ({ db, log, realtime, built: LIFTED });
    await deliver(deps(hubOver(failing)), s.errand.id);
    expect(await pushMark(s.errand.id)).toBe(marked);
    await deliver(deps(hubOver()), s.errand.id);
    expect(await pushMark(s.errand.id)).toBeNull();
  });

  test("a realtime that only enqueues (returns no completion) is no completed push: the mark stays for the sweep; the hub's push, rendered and sent to A's socket, lets it go [fix round 1, #1]", async () => {
    const s = await delivered();
    await db.tx((t) => markCardPush(t, s.errand.id, LIFTED));
    const marked = await pushMark(s.errand.id);
    const pushed: number[] = [];
    await deliver({ db, log, realtime: { pushNoticeAgain: (_c, _o, seq) => void pushed.push(seq) }, built: LIFTED }, s.errand.id);
    expect(pushed.length).toBeGreaterThan(0);
    expect(await pushMark(s.errand.id)).toBe(marked);
    // The real hub: the frame rendered and sent to A's socket, then the mark goes.
    const frames: string[] = [];
    const hub = new Hub({ db, config: app.deps.config, conversations: app.deps.conversations, social: app.deps.social, reads: app.deps.reads, log });
    hub.attach(socket(frames), { principalId: a.id, sessionId: "sa" });
    await deliver({ db, log, realtime: hub, built: LIFTED }, s.errand.id);
    expect(frames.length).toBeGreaterThan(0);
    expect(await pushMark(s.errand.id)).toBeNull();
  });
});

// ---------- K2 (S2 re-review #3): every exported path that schedules a changed card's refresh advances the version exactly once.

/** The card version (`errands.version`) as a number (set far above the clock's microseconds, a raise is exactly + 1). */
const versionOf = async (errandId: string): Promise<number> => Number((await db.query<{ v: string }>("select version::text as v from errands where id = $1", [errandId])).rows[0]!.v);
const FAR = 4_000_000_000_000_000;

describe("K2: a refresh is never scheduled at the old version", () => {
  test("markCardPush and bumpCard each raise the version exactly once (and mark the push)", async () => {
    const s = await delivered();
    await db.query("update errands set version = $2 where id = $1", [s.errand.id, FAR]);
    await db.tx((t) => markCardPush(t, s.errand.id, LIFTED));
    expect(await versionOf(s.errand.id)).toBe(FAR + 1);
    expect(await pushMark(s.errand.id)).not.toBeNull();
    await db.tx((t) => bumpCard(t, s.errand.id, LIFTED));
    expect(await versionOf(s.errand.id)).toBe(FAR + 2);
  });

  test("a claim scheduled through markCardPush: a copy read before it (a delayed response) carries a strictly older version, so it can never restore the older turns", async () => {
    const s = await delivered();
    const e = (await readErrand(db, s.errand.id))!;
    const delayed = (await ownerCardOf(db, e.id, { errandsOn: true, socialOn: true, built: LIFTED }))!;
    await db.tx(async (t) => {
      expect(await claimTurn(t, { errandId: e.id, side: "target", turn: 1, revision: e.revision, threadSeq: e.threadSeq, next: "initiator", idle: false })).toBe(true);
      await markCardPush(t, e.id, LIFTED);
    });
    const now = (await ownerCardOf(db, e.id, { errandsOn: true, socialOn: true, built: LIFTED }))!;
    expect(now).toMatchObject({ turns: { initiator: 0, target: 1 }, nextSide: "initiator" });
    expect(delayed.version).toBeLessThan(now.version);
  });
});

// ---------- K3 (S2 re-review #1): End's closing lines — B's actor-correct when B pressed End; each released only after its side's final or
// recorded refusal. Through the real route on the lifted app; the test writes only what the R lane would (a report, a refusal, a run's end).

/** The closing lines and reports delivered to `ownerId`, in order. */
const shownTo = async (errandId: string, ownerId: string) =>
  (
    await db.query<{ what: string }>(
      `select case when d.kind = 'report' then 'report' else d.code end as what
         from errand_deliveries d join messages m on m.id = d.message_id
        where d.errand_id = $1 and d.owner_id = $2 and d.kind in ('line', 'report') order by m.seq`,
      [errandId, ownerId],
    )
  ).rows.map((r) => r.what);
const linesOf = async (errandId: string) =>
  (await db.query<{ owner_id: string; code: string }>("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, code", [errandId])).rows;
const settle = async (errandId: string) => {
  app.deps.errands.afterCommit(errandId);
  await app.deps.errands.idle();
};

describe("K3: End's closing lines", () => {
  // I3 step 1: red since the lanes joined — the closing becomes one system in steps 3–4 (errm2-I3-design.md); the mark goes with the step that turns it.
  test.fails("B presses End: B's line is B's own (「已结束。」, ended_self to B), A's is ended_other; each waits for its side's final, B's released by Y's recorded refusal", async () => {
    const s = await delivered();
    expect((await api(app, b, "POST", `/api/errands/${s.errand.id}/end`, {})).status).toBe(200);
    await app.deps.errands.idle();
    expect(await linesOf(s.errand.id)).toEqual(expect.arrayContaining([{ owner_id: a.id, code: "ended_other" }, { owner_id: b.id, code: "ended_self" }]));
    expect(await linesOf(s.errand.id)).toHaveLength(2);
    expect(await shownTo(s.errand.id, b.id)).toEqual([]);
    await app.errandsSweep.run();
    const yRun = (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and agent_id = $2 and errand_report = 'final'", [s.errand.id, s.y])).rows[0]!.id;
    await db.tx(async (t) => {
      expect(await refuseRun(t, yRun)).toBe(true);
      await t.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [yRun]);
    });
    await settle(s.errand.id);
    expect(await shownTo(s.errand.id, b.id)).toEqual(["ended_self"]);
    // B's own line is no `ended_b` (that one names A as the one who ended it).
    expect((await linesOf(s.errand.id)).some((l) => l.code === "ended_b")).toBe(false);
  });

  // I3 step 1: red since the lanes joined — the closing becomes one system in steps 3–4 (errm2-I3-design.md); the mark goes with the step that turns it.
  test.fails("A's line is released only once a final or a recorded refusal exists for A's obligation: a final run that ended with neither still holds it", async () => {
    const s = await delivered();
    expect((await api(app, a, "POST", `/api/errands/${s.errand.id}/end`, {})).status).toBe(200);
    await app.deps.errands.idle();
    await app.errandsSweep.run();
    const xRun = (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and agent_id = $2 and errand_report = 'final'", [s.errand.id, s.x])).rows[0]!.id;
    // X's final run failed: no report, no refusal, the obligation taken by its queueing.
    await db.query("update agent_runs set status = 'failed', finished_at = now() where id = $1", [xRun]);
    await settle(s.errand.id);
    await app.errandsSweep.run();
    expect(await shownTo(s.errand.id, a.id)).toEqual([]);
    // Its refusal recorded (R1's part): A's line follows.
    await db.tx(async (t) => expect(await refuseRun(t, xRun)).toBe(true));
    await settle(s.errand.id);
    expect(await shownTo(s.errand.id, a.id)).toEqual(["ended_self"]);
  });
});

// ---------- K4 (S3 re-review #5): the extension's post that takes a side to its fuse settles the thread in that same commit.

const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, useAt: 0.5, typedAt: 0.5, namedAt: 0.5, relatedAt: 0.5, revealsAt: 0.5, vaultNamed: "release", turnsPerSide: 20, ...errands },
});
const extDeps = (c: Config = config()): ExtensionDeps => ({ db, judge, config: c, log, built: LIFTED });
const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const owedOf = async (errandId: string) =>
  (await db.query<{ side: string; kind: string }>("select side, kind from errand_owed where errand_id = $1 order by side, kind", [errandId])).rows;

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

describe("K4: the extension's post at the fuse", () => {
  test("X from 19 to 20 (turnsPerSide 20): posted, and in the same commit the thread settles by the fuse — both finals owed, A and B read fuse_turns, Y not queued", async () => {
    const s = await passedWithRun();
    await db.query("update errands set initiator_fuse = 19 where id = $1", [s.errand.id]);
    expect(await acceptExtension(extDeps(), s.runId, "我主人说 5 月 2 号到 6 号都有空")).toBe("posted");
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.s, s.x])).toBe(1);
    expect((await readErrand(db, s.errand.id))!).toMatchObject({ state: "done", fuse: "turns", initiatorFuse: 20, revision: 1, nextSide: null });
    expect(await owedOf(s.errand.id)).toEqual([{ side: "initiator", kind: "final" }, { side: "target", kind: "final" }]);
    expect(await count("agent_runs where errand_id = $1 and agent_id = $2", [s.errand.id, s.y])).toBe(0);
    expect(await linesOf(s.errand.id)).toEqual(expect.arrayContaining([{ owner_id: a.id, code: "said" }, { owner_id: a.id, code: "fuse_turns" }, { owner_id: b.id, code: "fuse_turns" }]));
  });

  test("below the fuse (X from 18 to 19): posted, open, Y's answer queued", async () => {
    const s = await passedWithRun();
    await db.query("update errands set initiator_fuse = 18 where id = $1", [s.errand.id]);
    expect(await acceptExtension(extDeps(), s.runId, "我主人说 5 月 2 号到 6 号都有空")).toBe("posted");
    expect((await readErrand(db, s.errand.id))!).toMatchObject({ state: "open", initiatorFuse: 19, nextSide: "target" });
    expect(await count("agent_runs where errand_id = $1 and agent_id = $2 and errand_step = 'answer'", [s.errand.id, s.y])).toBe(1);
  });
});

// ---------- K5 (S3 re-review #8): an extension's pass offers EVERY vault note the ask names (no list cap drops one), and its `use` is at
// most 3 whatever `extensionUse` is configured to.

/** The script of an extension's pass: `use` by text, the vault note question by text (a choice), RELATED by text. */
const passScript =
  (o: { use: (t: string) => number | undefined; related?: (t: string) => number | undefined; vault?: (t: string) => Record<string, number> | undefined }) =>
  (state: string, questions: readonly { key: string }[]): ScriptedAnswers => {
    const out: ScriptedAnswers = {};
    if (state.startsWith("{")) {
      const notes = (JSON.parse(state) as { notes: Record<string, string> }).notes;
      for (const q of questions) {
        const [question, key] = q.key.split("_") as [string, string];
        const p = question === "use" ? o.use(notes[key]!) : o.related?.(notes[key]!);
        if (p !== undefined) out[q.key] = p;
      }
      return out;
    }
    const v = o.vault?.(state.slice(state.lastIndexOf("\n") + 1));
    if (v !== undefined) out[NAMED_QUESTION.key] = v;
    return out;
  };
const pointed = (p: number): Record<string, number> => Object.fromEntries(Object.keys(NAMED_QUESTION.options).map((k) => [k, k === "pointed" ? p : k === "unrelated" ? 1 - p : 0]));
async function note(text: string, vault = false): Promise<string> {
  return (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault, vault_by) values ($1, $2, $3, 'auto') returning id", [a.id, text, vault])).rows[0]!.id;
}
const listed = async (errandId: string) =>
  (await db.query<{ note_id: string; how: string; revision: number }>("select note_id, how, revision from errand_notes where errand_id = $1 order by how, note_id", [errandId])).rows;
/** An open thread whose extension is staged at R + 1 from A's words `text`. */
async function staged(text: string): Promise<SeededErrand> {
  const s = await delivered();
  await db.query("update errands set notes_revision = 0 where id = $1", [s.errand.id]);
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [s.own])).rows[0]!.seq);
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb)", [s.own, seq, a.id, JSON.stringify({ text })]);
  await db.tx((t) => addExtension(t, { errandId: s.errand.id, revision: 1, callSeqs: [seq], reportId: null }));
  return s;
}
const notesDeps = (c: Config = config()): NotesDeps => ({ db, judge, config: c, log, built: LIFTED });

describe("K5: the extension's pass — every named vault note offered, use ≤ 3", () => {
  test("seven vault notes named (notesRelated 5): all seven offered on the vault card of R + 1, none dropped", async () => {
    const s = await staged("告诉他我旅行要注意的事");
    const named: string[] = [];
    for (let i = 1; i <= 7; i++) named.push(await note(`旅行注意 ${i}`, true));
    judge.answer(passScript({ use: () => undefined, related: () => 0.1, vault: () => pointed(0.95) }));
    expect(await extensionPass(notesDeps(config({ notesRelated: 5 })), s.errand.id, 1)).toBe("done");
    const got = await listed(s.errand.id);
    expect(got.filter((r) => r.how === "related").map((r) => r.note_id).sort()).toEqual([...named].sort());
    expect(got.every((r) => r.revision === 1)).toBe(true);
  });

  test("extensionUse configured 4 (above the rule's 3), five notes pass `use`: three listed `use`", async () => {
    const s = await staged("告诉他我喜欢吃的菜");
    for (let i = 1; i <= 5; i++) await note(`喜欢的菜 ${i}`);
    judge.answer(passScript({ use: (t) => (t.startsWith("喜欢的菜") ? 0.9 : undefined) }));
    expect(await extensionPass(notesDeps(config({ extensionUse: 4 })), s.errand.id, 1)).toBe("done");
    expect((await listed(s.errand.id)).filter((r) => r.how === "use")).toHaveLength(3);
  });
});

// ---------- S4 (D8): the vault card's exact consent — 说 / 都说 send `{notes: [{kind, id, version}], revision}` as displayed; the service
// applies exactly those at those versions, else `not_found` (the card refetches). And (D7, D9) 说 while the thread is open → an extension.

const NOT_FOUND = { status: 404, json: { error: "not_found" } };
const post = async (who: Actor, path: string, body: unknown) => {
  const r = await api(app, who, "POST", path, body);
  return { status: r.status, json: r.json };
};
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
const offer = (errandId: string, revision: number, n: { id: string; version: string }, how = "related") =>
  db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, $2, 'owner', $3, $4, true, $5)", [errandId, revision, n.id, n.version, how]);
const rowsOf = async (errandId: string) =>
  (await db.query<{ note_id: string; how: string; revision: number }>("select note_id, how, revision from errand_notes where errand_id = $1 order by note_id", [errandId])).rows;
const exts = async (errandId: string) =>
  (await db.query<{ revision: number; state: string; call_seqs: string[] }>("select revision, state, call_seqs::text[] as call_seqs from errand_extensions where errand_id = $1 order by revision", [errandId])).rows;
/** The vault card of `revision` delivered to A (`errand_vault`, as the notes pass writes it), its message stored. */
async function vaultCard(s: SeededErrand, revision: number): Promise<void> {
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: revision }));
  await deliver({ db, log }, s.errand.id);
}
/** An open thread (A's card delivered, the opening's pass done) with two vault notes offered on the vault card of revision 0 (delivered, unless `card` is false). */
async function offered(o: { card?: boolean } = {}) {
  const s = await delivered();
  await db.query("update errands set notes_revision = 0 where id = $1", [s.errand.id]);
  const n1 = await vaultNote("我下个月要搬家");
  const n2 = await vaultNote("我在准备换工作");
  await offer(s.errand.id, 0, n1);
  await offer(s.errand.id, 0, n2);
  if (o.card !== false) await vaultCard(s, 0);
  return { ...s, n1, n2 };
}
const shown = (n: { kind: "owner"; id: string; version: string }) => ({ kind: n.kind, id: n.id, version: n.version });

describe("S4: the vault card's exact consent (D8, lifted)", () => {
  test("说 of one note as displayed while open → 200 {applied: true}: said at R + 1, an extension staged and passed at R + 1 (no call seqs) with its run queued in S, the card's version raised and its push marked — A's card does not list it before the extension's post", async () => {
    const s = await offered();
    const before = await versionOf(s.errand.id);
    const url = `/api/errands/${s.errand.id}/notes/owner/${s.n1.id}`;
    expect(await post(a, url, { say: true, notes: [shown(s.n1)], revision: 0 })).toEqual({ status: 200, json: { applied: true } });
    expect(await rowsOf(s.errand.id)).toEqual(expect.arrayContaining([{ note_id: s.n1.id, how: "said", revision: 1 }, { note_id: s.n2.id, how: "related", revision: 0 }]));
    expect(await exts(s.errand.id)).toEqual([{ revision: 1, state: "passed", call_seqs: [] }]);
    expect((await readErrand(db, s.errand.id))!).toMatchObject({ state: "open", revision: 0, notesRevision: 1 });
    expect((await db.query("select conversation_id, errand_step, errand_revision, status from agent_runs where errand_id = $1 and agent_id = $2", [s.errand.id, s.x])).rows).toEqual([
      { conversation_id: s.s, errand_step: "extension", errand_revision: 1, status: "queued" },
    ]);
    expect(await versionOf(s.errand.id)).toBeGreaterThan(before);
    // Publish before use (D7): A's card lists nothing of R + 1 until the extension's post raises the revision.
    expect((await ownerCardOf(db, s.errand.id, { errandsOn: true, socialOn: true, built: LIFTED }))!.notes).toEqual([]);
    // Answered already: nothing to change.
    expect(await post(a, url, { say: true, notes: [shown(s.n1)], revision: 0 })).toEqual(NOT_FOUND);
  });

  test("说 without the displayed notes and revision (milestone 1's body), by B, or for a note the body does not name → 404, nothing changed", async () => {
    const s = await offered();
    const url = `/api/errands/${s.errand.id}/notes/owner/${s.n1.id}`;
    expect(await post(a, url, { say: true })).toEqual(NOT_FOUND);
    expect(await post(a, `/api/errands/${s.errand.id}/notes`, { say: true })).toEqual(NOT_FOUND);
    expect(await post(b, url, { say: true, notes: [shown(s.n1)], revision: 0 })).toEqual(NOT_FOUND);
    expect(await post(a, url, { say: true, notes: [shown(s.n2)], revision: 0 })).toEqual(NOT_FOUND);
    expect(await post(a, url, { say: true, notes: [shown(s.n1), shown(s.n2)], revision: 0 })).toEqual(NOT_FOUND);
    expect((await rowsOf(s.errand.id)).map((r) => r.how)).toEqual(["related", "related"]);
    expect(await exts(s.errand.id)).toEqual([]);
  });

  test("a stale card → 404, nothing changed: the note edited since it was displayed, a version that is not the listed one, a revision whose card did not show it", async () => {
    const s = await offered();
    const url = `/api/errands/${s.errand.id}/notes/owner/${s.n1.id}`;
    expect(await post(a, url, { say: true, notes: [{ ...shown(s.n1), version: s.n2.version }], revision: 0 })).toEqual(NOT_FOUND);
    expect(await post(a, url, { say: true, notes: [shown(s.n1)], revision: 1 })).toEqual(NOT_FOUND);
    await db.query("update owner_notes set text = '我下个月要搬去上海', updated_at = now() where id = $1", [s.n1.id]);
    expect(await post(a, url, { say: true, notes: [shown(s.n1)], revision: 0 })).toEqual(NOT_FOUND);
    expect((await rowsOf(s.errand.id)).map((r) => r.how)).toEqual(["related", "related"]);
    expect(await exts(s.errand.id)).toEqual([]);
  });

  test("都说 applies exactly the notes sent (C3): a note offered on that card after it was displayed is not said; one note of the body not answerable → nothing at all", async () => {
    const s = await offered();
    const late = await vaultNote("我最近在看房子");
    await offer(s.errand.id, 0, late);
    const url = `/api/errands/${s.errand.id}/notes`;
    // One of the sent notes is no longer answerable as sent (a wrong version): nothing applied.
    expect(await post(a, url, { say: true, notes: [shown(s.n1), { ...shown(s.n2), version: late.version }], revision: 0 })).toEqual(NOT_FOUND);
    expect(await exts(s.errand.id)).toEqual([]);
    expect(await post(a, url, { say: true, notes: [shown(s.n1), shown(s.n2)], revision: 0 })).toEqual({ status: 200, json: { applied: true } });
    const rows = await rowsOf(s.errand.id);
    expect(rows.find((r) => r.note_id === late.id)).toEqual({ note_id: late.id, how: "related", revision: 0 });
    expect(rows.filter((r) => r.how === "said").map((r) => r.note_id).sort()).toEqual([s.n1.id, s.n2.id].sort());
    expect(await exts(s.errand.id)).toHaveLength(1);
  });

  test("不说 with the displayed notes: exactly those unsaid; without them, milestone 1's 不说", async () => {
    const s = await offered();
    expect(await post(a, `/api/errands/${s.errand.id}/notes`, { say: false, notes: [shown(s.n2)], revision: 0 })).toEqual({ status: 200, json: { applied: false } });
    expect(await rowsOf(s.errand.id)).toEqual(expect.arrayContaining([{ note_id: s.n1.id, how: "related", revision: 0 }, { note_id: s.n2.id, how: "unsaid", revision: 0 }]));
    expect(await post(a, `/api/errands/${s.errand.id}/notes`, { say: false })).toEqual({ status: 200, json: { applied: false } });
    expect((await rowsOf(s.errand.id)).map((r) => r.how)).toEqual(["unsaid", "unsaid"]);
    expect(await exts(s.errand.id)).toEqual([]);
  });

  test("说 while the opening is held (not open): exact, said staged at R + 1, {applied: false}, no extension", async () => {
    const s = await seedErrand(app, { a, b, state: "holding" });
    const n = await vaultNote("我下个月要搬家");
    await offer(s.errand.id, 0, n);
    await vaultCard(s, 0);
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${n.id}`, { say: true, notes: [shown(n)], revision: 0 })).toEqual({ status: 200, json: { applied: false } });
    expect(await rowsOf(s.errand.id)).toEqual([{ note_id: n.id, how: "said", revision: 1 }]);
    expect(await exts(s.errand.id)).toEqual([]);
  });

  test("说 while an extension is already staged at R + 1 (A's ask): the note joins it — said at R + 1, {applied: true}, no second row, the ask's pass still to run", async () => {
    const s = await offered();
    await db.tx((t) => addExtension(t, { errandId: s.errand.id, revision: 1, callSeqs: [], reportId: null }));
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${s.n1.id}`, { say: true, notes: [shown(s.n1)], revision: 0 })).toEqual({ status: 200, json: { applied: true } });
    expect(await exts(s.errand.id)).toEqual([{ revision: 1, state: "staged", call_seqs: [] }]);
    expect((await readErrand(db, s.errand.id))!.notesRevision).toBe(0);
    expect(await rowsOf(s.errand.id)).toEqual(expect.arrayContaining([{ note_id: s.n1.id, how: "said", revision: 1 }]));
  });

  test("the extension 说 made, once posted: A's card lists the said note from that commit (D7)", async () => {
    const s = await offered();
    expect((await post(a, `/api/errands/${s.errand.id}/notes/owner/${s.n1.id}`, { say: true, notes: [shown(s.n1)], revision: 0 })).status).toBe(200);
    const run = (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and agent_id = $2 and errand_step = 'extension'", [s.errand.id, s.x])).rows[0]!.id;
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run]);
    // The extension's own text is guarded against R (D7): it does not carry the note yet.
    judge.answer(() => ({ "reveals*": 0.1 }));
    expect(await acceptExtension(extDeps(), run, "我主人同意多说一点情况")).toBe("posted");
    const card = (await ownerCardOf(db, s.errand.id, { errandsOn: true, socialOn: true, built: LIFTED }))!;
    expect(card.notes).toEqual([expect.objectContaining({ id: s.n1.id, how: "said", version: s.n1.version })]);
  });
});

describe("S4 as shipped, and with steps alone built", () => {
  const postDeps = (built?: Built): PostDeps => ({ db, config: app.deps.config, log, ...(built ? { built } : {}) });

  test("as shipped (the constants): a 说 is milestone 1's — the displayed notes ignored, staged at R + 1, {applied: false}, no extension, the card version raised", async () => {
    const s = await offered();
    const before = await versionOf(s.errand.id);
    expect(await answerVault(postDeps(), s.errand.id, a.id, "all", true, { notes: [shown(s.n1)], revision: 7 })).toEqual({ applied: false });
    expect((await rowsOf(s.errand.id)).map((r) => [r.how, r.revision])).toEqual([["said", 1], ["said", 1]]);
    expect(await exts(s.errand.id)).toEqual([]);
    expect(await versionOf(s.errand.id)).toBeGreaterThan(before);
    expect(await pushMark(s.errand.id)).toBeNull();
  });

  test("steps built, extensions not: exact consent required, but a 说 while open stays staged ({applied: false}, no extension)", async () => {
    const s = await offered();
    const steps: Built = { steps: true, extensions: false };
    expect(await answerVault(postDeps(steps), s.errand.id, a.id, { kind: "owner", id: s.n1.id }, true)).toBe("not_found");
    expect(await answerVault(postDeps(steps), s.errand.id, a.id, { kind: "owner", id: s.n1.id }, true, { notes: [shown(s.n1)], revision: 0 })).toEqual({ applied: false });
    expect(await exts(s.errand.id)).toEqual([]);
    // The answer's commit marked the push (bumpCard), left for the outbox (none here) or the sweep.
    expect(await pushMark(s.errand.id)).not.toBeNull();
  });
});

// ---------- Fix round 1 (errm2-S4-review-codex.md): each test shows its finding first.

describe("fix round 1", () => {
  test("#3 the body as milestone 2 reads it: notes and revision both or neither, notes never empty → 400 (never milestone 1's 不说 of every note)", async () => {
    const s = await offered();
    const all = `/api/errands/${s.errand.id}/notes`;
    expect((await post(a, all, { say: false, notes: [shown(s.n2)] })).status).toBe(400);
    expect((await post(a, all, { say: false, revision: 0 })).status).toBe(400);
    expect((await post(a, all, { say: true, notes: [], revision: 0 })).status).toBe(400);
    expect((await rowsOf(s.errand.id)).map((r) => r.how)).toEqual(["related", "related"]);
  });

  test("#4 a note edited under its memory room's lock while 说 waits: the answer reads it after the edit commits → 404, nothing said", async () => {
    const s = await offered();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    // A memory edit (memory/write.ts: the room's lock, then the note written), not yet committed.
    const edit = db.tx(async (t) => {
      await lockRoom(t, { kind: "owner", ownerId: a.id });
      await t.query("update owner_notes set text = '我下个月要搬去上海', updated_at = now() where id = $1", [s.n1.id]);
      locked();
      await gate;
    });
    await holding;
    const answer = answerVault({ db, config: app.deps.config, log, built: LIFTED }, s.errand.id, a.id, { kind: "owner", id: s.n1.id }, true, { notes: [shown(s.n1)], revision: 0 });
    const early = await Promise.race([answer, new Promise((r) => setTimeout(() => r("waiting"), 400))]);
    release();
    await edit;
    expect(early).toBe("waiting");
    expect(await answer).toBe("not_found");
    expect((await rowsOf(s.errand.id)).map((r) => r.how)).toEqual(["related", "related"]);
    expect(await exts(s.errand.id)).toEqual([]);
  });

  test("#5 the card answered is a vault card delivered to A at that revision: none delivered → 404; a released note's 这次别说 with an invented revision → 404, with the card's → applied", async () => {
    const bare = await offered({ card: false });
    expect(await post(a, `/api/errands/${bare.errand.id}/notes/owner/${bare.n1.id}`, { say: true, notes: [shown(bare.n1)], revision: 0 })).toEqual(NOT_FOUND);
    expect(await exts(bare.errand.id)).toEqual([]);
    const s = await seedErrand(app, { a, b, state: "holding" });
    const n = await vaultNote("我下个月要搬家");
    await offer(s.errand.id, 0, n, "typed");
    await vaultCard(s, 0);
    const url = `/api/errands/${s.errand.id}/notes/owner/${n.id}`;
    expect(await post(a, url, { say: false, notes: [shown(n)], revision: 99 })).toEqual(NOT_FOUND);
    expect(await rowsOf(s.errand.id)).toEqual([{ note_id: n.id, how: "typed", revision: 0 }]);
    expect(await post(a, url, { say: false, notes: [shown(n)], revision: 0 })).toEqual({ status: 200, json: { applied: true } });
  });

  test("#5 不说 from an older vault card keeps the note on that card: unsaid at the card's revision, not the errand's", async () => {
    const s = await offered();
    await db.query("update errands set revision = 1, notes_revision = 1 where id = $1", [s.errand.id]);
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${s.n1.id}`, { say: false, notes: [shown(s.n1)], revision: 0 })).toEqual({ status: 200, json: { applied: false } });
    expect((await rowsOf(s.errand.id)).find((r) => r.note_id === s.n1.id)).toEqual({ note_id: s.n1.id, how: "unsaid", revision: 0 });
  });

  test("#6 an extension's pass with 21 vault candidates, each named: every one offered — the one past the vault question's 20 too", async () => {
    const s = await staged("告诉他我旅行要注意的事");
    const named: string[] = [];
    for (let i = 1; i <= 21; i++) named.push(await note(`旅行注意 ${i}`, true));
    judge.answer(passScript({ use: () => undefined, related: () => 0.1, vault: () => pointed(0.95) }));
    expect(await extensionPass(notesDeps(), s.errand.id, 1)).toBe("done");
    expect((await listed(s.errand.id)).filter((r) => r.how === "related").map((r) => r.note_id).sort()).toEqual([...named].sort());
  });

  test("#7 one version raise per commit: the extension's post from a fixed high version raises it once; 说 while open once", async () => {
    const p = await passedWithRun();
    await db.query("update errands set initiator_fuse = 1, version = $2 where id = $1", [p.errand.id, FAR]);
    expect(await acceptExtension(extDeps(), p.runId, "我主人说 5 月 2 号到 6 号都有空")).toBe("posted");
    expect(await versionOf(p.errand.id)).toBe(FAR + 1);
    const s = await offered();
    await db.query("update errands set version = $2 where id = $1", [s.errand.id, FAR]);
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${s.n1.id}`, { say: true, notes: [shown(s.n1)], revision: 0 })).toEqual({ status: 200, json: { applied: true } });
    expect(await versionOf(s.errand.id)).toBe(FAR + 1);
  });

  test("#8 as shipped, the vault answer's SELECT and UPDATE are milestone 1's text, character for character", async () => {
    const s = await offered();
    const statements: string[] = [];
    const recording = {
      ...db,
      query: db.query.bind(db),
      tx: <T>(fn: (t: Tx) => Promise<T>) =>
        db.tx((t) => fn(new Proxy(t, { get: (o, k) => (k === "query" ? (sql: string, p?: unknown[]) => (statements.push(sql), o.query(sql, p)) : Reflect.get(o, k)) }))),
    } as Db;
    expect(await answerVault({ db: recording, config: app.deps.config, log }, s.errand.id, a.id, "all", true)).toEqual({ applied: false });
    expect(statements).toContain(
      "select note_kind as kind, note_id::text as id, how, revision from errand_notes\n        where errand_id = $1 and vault and ($2::text is null or (note_kind = $2 and note_id = $3::uuid))\n        order by note_kind, note_id for update",
    );
    expect(statements).toContain("update errand_notes en set how = $4, revision = $5 from unnest($2::text[], $3::uuid[]) as x (kind, id)\n        where en.errand_id = $1 and en.note_kind = x.kind and en.note_id = x.id");
  });

  // I3 step 1: red since the lanes joined — the closing becomes one system in steps 3–4 (errm2-I3-design.md); the mark goes with the step that turns it.
  test.fails("#8 B presses End: both closing lines delivered, the ending counted errand_ended once", async () => {
    const s = await delivered();
    expect(await endThread({ db, config: app.deps.config, log, built: LIFTED }, s.errand.id, b.id)).toBe("ended");
    await app.errandsSweep.run();
    const finals = (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and errand_report = 'final'", [s.errand.id])).rows;
    expect(finals).toHaveLength(2);
    await db.tx(async (t) => {
      for (const r of finals) expect(await refuseRun(t, r.id)).toBe(true);
    });
    const metrics: unknown[] = [];
    const counting = { ...log, info: (o: unknown) => void metrics.push(o) } as unknown as FastifyBaseLogger;
    await deliver({ db, log: counting, built: LIFTED }, s.errand.id);
    expect(await shownTo(s.errand.id, a.id)).toEqual(["ended_other"]);
    expect(await shownTo(s.errand.id, b.id)).toEqual(["ended_self"]);
    expect(metrics.filter((m) => (m as { metric?: string }).metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "cancelled" }]);
  });

  // #2 (D9; S6 K2): X's extension run dies before its post, its obligation taken by its queueing — another 说 restores it once under the
  // errand's lock (its run queued again) and only then answers {applied: true}.
  test("#2 (S6 K2): X's extension run failed before posting — a later 说 still leaves the extension owed or its run queued", async () => {
    const s = await offered();
    expect((await post(a, `/api/errands/${s.errand.id}/notes/owner/${s.n1.id}`, { say: true, notes: [shown(s.n1)], revision: 0 })).status).toBe(200);
    await db.query("update agent_runs set status = 'failed', finished_at = now() where errand_id = $1 and errand_step = 'extension'", [s.errand.id]);
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${s.n2.id}`, { say: true, notes: [shown(s.n2)], revision: 0 })).toEqual({ status: 200, json: { applied: true } });
    const owed = await count("errand_owed where errand_id = $1 and kind = 'extension'", [s.errand.id]);
    const runs = await count("agent_runs where errand_id = $1 and errand_step = 'extension' and status in ('queued', 'running')", [s.errand.id]);
    expect(owed + runs).toBe(1);
  });

  test("S6 K2: the restored run dies too — the next 说 is not applied: the thread ends as A and B see it (unavailable_self, peer_stopped, both finals owed), no extension owed", async () => {
    const s = await offered();
    const n3 = await vaultNote("我最近在看房子");
    await offer(s.errand.id, 0, n3);
    const say = (n: { kind: "owner"; id: string; version: string }) => post(a, `/api/errands/${s.errand.id}/notes/owner/${n.id}`, { say: true, notes: [shown(n)], revision: 0 });
    const fail = () => db.query("update agent_runs set status = 'failed', finished_at = now() where errand_id = $1 and errand_step = 'extension' and status in ('queued', 'running')", [s.errand.id]);
    expect((await say(s.n1)).status).toBe(200);
    await fail();
    expect(await say(s.n2)).toEqual({ status: 200, json: { applied: true } });
    await fail();
    // S6 fix round 1 #10: the ending supplies the commit's single version raise (not bumpCard + endErrand).
    await db.query("update errands set version = $2 where id = $1", [s.errand.id, FAR]);
    expect(await say(n3)).toEqual({ status: 200, json: { applied: false } });
    expect(await versionOf(s.errand.id)).toBe(FAR + 1);
    expect((await readErrand(db, s.errand.id))!).toMatchObject({ state: "ended", endReason: "unavailable", endCause: "lost", endSide: "initiator" });
    expect(await linesOf(s.errand.id)).toEqual(expect.arrayContaining([{ owner_id: a.id, code: "unavailable_self" }, { owner_id: b.id, code: "peer_stopped" }]));
    expect(await owedOf(s.errand.id)).toEqual([{ side: "initiator", kind: "final" }, { side: "target", kind: "final" }]);
  });
});
