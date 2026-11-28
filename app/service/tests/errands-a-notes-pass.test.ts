import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import type { Config } from "../src/config.ts";
import type { Judge } from "../src/judge/client.ts";
import { guardItems } from "../src/errands/guard.ts";
import { notesPass, startNotesPass, type NotesDeps } from "../src/errands/notes.ts";
import { leaseNotesPass, readErrand, takeOwed } from "../src/errands/store.ts";
import type { ErrandRow, QueuedTurn } from "../src/errands/types.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A, A6a (docs/design/2026-11-28-errands-plan.md; v2 §3.2; X3, X4, X19; T4, T38): the notes pass. Batches of `notesPerCall`
 * notes, at most `notesCalls` calls; `use` the `notesUse` most probable at `useAt` or more; a key with no answer unused; the lease; one last
 * transaction under A's own conversation's row that records the revision and queues the owed opening.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 100_000,
};
const judge = scriptedJudge();
const { app, db } = useApp({ env: SITE_ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });

const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  errands: { ...app.deps.config.errands, enabled: true, useAt: 0.5, typedAt: 0.5, namedAt: 0.5, relatedAt: 0.5, ...errands },
});
let told: Array<QueuedTurn | null | undefined> = [];
const deps = (c: Config = config(), j: Judge = judge): NotesDeps => ({ db, judge: j, config: c, log, afterCommit: (_id, o) => void told.push(o?.queued) });

let a: Actor;
let b: Actor;
let errand: ErrandRow;
let x: string;
let own: string;
let minutes = 0;

/** A note of A's (or of X's: `self`), each a minute newer than the last. */
async function note(text: string, o: { vault?: boolean; self?: boolean; by?: "auto" | "owner" } = {}): Promise<string> {
  minutes++;
  const { rows } = await db.query<{ id: string }>(
    o.self
      ? `insert into agent_notes (agent_id, text, vault, vault_by, updated_at) values ($1, $2, $3, $4, now() - interval '1 day' + make_interval(mins => $5)) returning id`
      : `insert into owner_notes (owner_id, text, vault, vault_by, updated_at) values ($1, $2, $3, $4, now() - interval '1 day' + make_interval(mins => $5)) returning id`,
    [o.self ? x : a.id, text, o.vault ?? false, o.by ?? "auto", minutes],
  );
  return rows[0]!.id;
}

/** A script answering each note by its text: `p(text, question)`. */
const byText = (p: (text: string, question: string) => number | undefined) => (state: string, questions: readonly { key: string }[]): ScriptedAnswers => {
  const notes = (JSON.parse(state) as { notes: Record<string, string> }).notes;
  const out: ScriptedAnswers = {};
  for (const q of questions) {
    const [question, key] = q.key.split("_") as [string, string];
    const v = p(notes[key]!, question);
    if (v !== undefined) out[q.key] = v;
  }
  return out;
};
const stateNotes = (i: number): string[] => Object.values((JSON.parse(judge.calls[i]!.state) as { notes: Record<string, string> }).notes);
const rows = async () =>
  (await db.query<{ note_id: string; how: string; revision: number; vault: boolean }>("select note_id, how, revision, vault from errand_notes where errand_id = $1 order by note_id", [errand.id])).rows;
const runs = async () => (await db.query<{ n: number }>("select count(*)::int as n from agent_runs where errand_id = $1", [errand.id])).rows[0]!.n;
const FULL = "让阿默帮我们订周六的餐厅";

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({}));
  lines.splice(0);
  told = [];
  minutes = 0;
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  const seeded = await seedErrand(app, { a, b });
  x = seeded.x;
  own = seeded.own;
  // The ask left the opening owed; the asking reply has ended.
  await db.query("update errands set initiator_owed = 'opening' where id = $1", [seeded.errand.id]);
  errand = (await readErrand(db, seeded.errand.id))!;
});

describe("the notes pass", () => {
  test("9 relevant notes outside the vault (X's own among them) → the 8 most probable listed `use`, each at its version, and the opening queued", async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 7; i++) ids.push(await note(`喜欢的菜 ${i}`));
    ids.push(await note("周六有空", { self: true }));
    const low = await note("喜欢的菜 0");
    judge.answer(byText((t) => (t === "喜欢的菜 0" ? 0.6 : t === "周六有空" ? 0.99 : 0.9)));
    expect(await notesPass(deps(), errand.id, 0, { full: FULL })).toBe("done");
    const got = await rows();
    expect(got).toHaveLength(8);
    expect(got.map((r) => r.note_id).sort()).toEqual([...ids].sort());
    expect(got.every((r) => r.how === "use" && r.revision === 0 && !r.vault)).toBe(true);
    expect(got.some((r) => r.note_id === low)).toBe(false);
    const versions = await db.query<{ ok: boolean }>(
      `select bool_and(en.note_version = to_char(coalesce(o.updated_at, g.updated_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) as ok
         from errand_notes en left join owner_notes o on o.id = en.note_id left join agent_notes g on g.id = en.note_id where en.errand_id = $1`,
      [errand.id],
    );
    expect(versions.rows[0]!.ok).toBe(true);
    // One call, one question per note, the state as X4 has it.
    expect(judge.calls).toHaveLength(1);
    expect(JSON.parse(judge.calls[0]!.state)).toEqual({ instruction: FULL, notes: expect.any(Object) });
    expect(judge.calls[0]!.questions).toHaveLength(9);
    const e = (await readErrand(db, errand.id))!;
    expect(e.notesRevision).toBe(0);
    expect(e.initiatorOwed).toBeNull();
    expect(await runs()).toBe(1);
    expect(told).toHaveLength(1);
    expect(told[0]!.errand).toEqual({ step: "opening", own: true, errandId: errand.id });
    expect(lines.find((l) => l.metric === "errand_notes")).toMatchObject({ use: 8, named: 0, related: 0 });
  });

  test("105 notes → 6 calls of at most 20; 121 notes → 6 calls, and the 121st (the oldest, sharing nothing) unasked", async () => {
    for (let i = 0; i < 105; i++) await note(`第 ${i} 条`);
    await notesPass(deps(), errand.id, 0, { full: FULL });
    expect(judge.calls.map((_c, i) => stateNotes(i).length)).toEqual([20, 20, 20, 20, 20, 5]);

    judge.calls.splice(0);
    await db.query("update errands set notes_revision = -1, notes_started_at = null where id = $1", [errand.id]);
    await db.query("insert into owner_notes (owner_id, text, vault, updated_at) values ($1, '最早的一条', false, now() - interval '30 days')", [a.id]);
    for (let i = 105; i < 120; i++) await note(`第 ${i} 条`);
    await notesPass(deps(), errand.id, 0, { full: FULL });
    expect(judge.calls).toHaveLength(6);
    const seen = judge.calls.flatMap((_c, i) => stateNotes(i));
    expect(seen).toHaveLength(120);
    expect(seen).not.toContain("最早的一条");
  });

  test("the call arithmetic: 30 vault notes and 5 others → 2 batched calls (use / related) and one vault note call each for the first 20 vault notes", async () => {
    for (let i = 0; i < 30; i++) await note(`保险箱第 ${i} 条`, { vault: true });
    for (let i = 0; i < 5; i++) await note(`普通第 ${i} 条`);
    await notesPass(deps(), errand.id, 0, { full: FULL });
    const batched = judge.calls.filter((c) => c.state.startsWith("{"));
    const vault = judge.calls.filter((c) => c.state.startsWith("主人对助手说的话："));
    expect(batched.map((c) => c.questions.length)).toEqual([20, 15]);
    expect(vault).toHaveLength(20);
    expect(vault.every((c) => c.questions.length === 1 && c.questions[0]!.type === "choice")).toBe(true);
    // The vault notes asked their own question are the first 20 vault notes in rank order (nothing overlaps FULL: the newest).
    const asked = new Set(vault.map((c) => c.state.slice(c.state.lastIndexOf("\n") + 1)));
    for (let i = 10; i < 30; i++) expect(asked.has(`保险箱第 ${i} 条`)).toBe(true);
    expect(judge.calls).toHaveLength(2 + 20);
  });

  test("a batch missing 5 keys → those 5 unused, the other 15 listed", async () => {
    const texts: string[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      texts.push(`条目 ${i}`);
      ids.push(await note(`条目 ${i}`));
    }
    const missing = new Set(texts.slice(0, 5));
    judge.answer(byText((t) => (missing.has(t) ? undefined : 0.9)));
    await notesPass(deps(config({ notesUse: 50 })), errand.id, 0, { full: FULL });
    // Exactly the 15 answered: none of the 5 whose keys were missing.
    expect((await rows()).map((r) => r.note_id).sort()).toEqual(ids.slice(5).sort());
  });

  test("the judge down → no note, the revision still recorded, the opening still owed while the asking reply runs, then queued", async () => {
    await note("喜欢的菜");
    judge.answer(() => new Error("down"));
    // The asking reply has not ended yet: X's one slot in its own conversation is taken.
    await db.query(
      "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, started_at) values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', now())",
      [own, x, a.id],
    );
    expect(await notesPass(deps(), errand.id, 0, { full: FULL })).toBe("done");
    expect(await rows()).toEqual([]);
    let e = (await readErrand(db, errand.id))!;
    expect(e.notesRevision).toBe(0);
    expect(e.initiatorOwed).toBe("opening");
    expect(await runs()).toBe(0);
    expect(told).toEqual([]);
    // The asking reply's end (recordIn's call of the one consumer).
    await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and errand_id is null", [x]);
    const queued = await db.tx((t) => takeOwed(t, { agentId: x, conversationId: own }));
    expect(queued?.errand.step).toBe("opening");
    e = (await readErrand(db, errand.id))!;
    expect(e.initiatorOwed).toBeNull();
  });

  test("send (the default): a note placed in the vault by hand and an owner's notes under 全部进保险箱 are asked like any other", async () => {
    await note("手放进保险箱的", { vault: true, by: "owner" });
    await db.query("insert into accounts (principal_id) values ($1) on conflict do nothing", [a.id]);
    await db.query("update accounts set new_notes = 'vault' where principal_id = $1", [a.id]);
    await note("全部进保险箱时记下的", { vault: true });
    await note("普通的一条");
    await notesPass(deps(), errand.id, 0, { full: FULL });
    expect(stateNotes(0).sort()).toEqual(["全部进保险箱时记下的", "手放进保险箱的", "普通的一条"].sort());
    expect(lines.some((l) => l.metric === "errand_unjudged_excluded")).toBe(false);
  });

  test("exclude: unjudged vault notes are in no state, counted errand_unjudged_excluded", async () => {
    await note("手放进保险箱的", { vault: true, by: "owner" });
    await note("自动进保险箱的", { vault: true });
    await note("普通的一条");
    await notesPass(deps(config({ unjudgedVault: "exclude" })), errand.id, 0, { full: FULL });
    expect(stateNotes(0).sort()).toEqual(["自动进保险箱的", "普通的一条"].sort());
    expect(lines.filter((l) => l.metric === "errand_unjudged_excluded")).toEqual([expect.objectContaining({ n: 1 })]);

    // Under 全部进保险箱 every vault note is unjudged.
    judge.calls.splice(0);
    await db.query("delete from errand_notes");
    await db.query("update errands set notes_revision = -1, notes_started_at = null where id = $1", [errand.id]);
    await db.query("insert into accounts (principal_id) values ($1) on conflict do nothing", [a.id]);
    await db.query("update accounts set new_notes = 'vault' where principal_id = $1", [a.id]);
    await notesPass(deps(config({ unjudgedVault: "exclude" })), errand.id, 0, { full: FULL });
    expect(stateNotes(0)).toEqual(["普通的一条"]);
  });

  test("two passes at once (two processes): one takes the lease, the other does nothing; the judge is asked once, the opening queued once", async () => {
    await note("喜欢的菜");
    judge.answer(byText(() => 0.9));
    const [p, q] = await Promise.all([notesPass(deps(), errand.id, 0, { full: FULL }), notesPass(deps(), errand.id, 0, { full: FULL })]);
    expect([p, q].sort()).toEqual(["done", "leased"]);
    expect(judge.calls).toHaveLength(1);
    expect(await runs()).toBe(1);
  });

  test("a crash before the last statement: within the lease nothing runs; after notesLeaseSeconds the pass runs again and the opening is queued once", async () => {
    await note("喜欢的菜");
    judge.answer(byText(() => 0.9));
    // The crashed pass took the lease and never finished.
    expect(await db.tx((t) => leaseNotesPass(t, errand.id, 0, 120))).toBe(true);
    expect(await notesPass(deps(), errand.id, 0, { full: FULL })).toBe("leased");
    expect(judge.calls).toHaveLength(0);
    await db.query("update errands set notes_started_at = now() - interval '121 seconds' where id = $1", [errand.id]);
    expect(await notesPass(deps(), errand.id, 0, { full: FULL })).toBe("done");
    expect(await runs()).toBe(1);
    // Once that revision's pass finished, no lease is given again.
    expect(await notesPass(deps(), errand.id, 0, { full: FULL })).toBe("leased");
    expect(await runs()).toBe(1);
  });

  test("the old pass finishing last after a takeover writes nothing", async () => {
    const first = await note("第一次会选的");
    const second = await note("第二次会选的");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const slow: Judge = {
      async ask(state, questions) {
        entered();
        await gate;
        return judge.answer(byText((t) => (t === "第一次会选的" ? 0.9 : 0.1))).ask(state, questions);
      },
    };
    const old = notesPass(deps(config(), slow), errand.id, 0, { full: FULL });
    await inside;
    // Its lease ran out; another process takes over and finishes.
    await db.query("update errands set notes_started_at = now() - interval '121 seconds' where id = $1", [errand.id]);
    judge.answer(byText((t) => (t === "第二次会选的" ? 0.9 : 0.1)));
    expect(await notesPass(deps(), errand.id, 0, { full: FULL })).toBe("done");
    release();
    expect(await old).toBe("lost");
    expect((await rows()).map((r) => r.note_id)).toEqual([second]);
    expect((await rows()).some((r) => r.note_id === first)).toBe(false);
    expect(await runs()).toBe(1);
  });

  describe("the candidates follow X's own settings and their state at each call (rulings e, f)", () => {
    const allStates = () => judge.calls.map((c) => c.state).join("\n");
    /** The scripted judge, with `before(n)` awaited (on another connection) before its n-th call (from 1) is answered. */
    const hooked = (before: (n: number) => Promise<unknown>, p: (text: string) => number): Judge => {
      let n = 0;
      return {
        async ask(state, questions) {
          await before(++n);
          return judge.answer(byText(p)).ask(state, questions);
        },
      };
    };

    test("X's memory off → no note is a candidate: no call, nothing listed; the guard still holds every vault note", async () => {
      await note("喜欢的菜");
      await note("我的银行卡密码是老家门牌号", { vault: true });
      await note("自己的一条", { self: true });
      await db.query("update agents set memory = false where principal_id = $1", [x]);
      judge.answer(byText(() => 0.9));
      expect(await notesPass(deps(), errand.id, 0, { full: FULL })).toBe("done");
      expect(judge.calls).toHaveLength(0);
      expect(await rows()).toEqual([]);
      expect((await guardItems(db, errand.id)).map((i) => i.text)).toEqual(["我的银行卡密码是老家门牌号"]);
    });

    test("X's shared notes off → only X's own notes are candidates; A's notes reach no state", async () => {
      await note("主人的一条");
      await note("主人保险箱里的", { vault: true });
      const mine = await note("自己的一条", { self: true });
      await db.query("update agents set shared_notes = false where principal_id = $1", [x]);
      judge.answer(byText(() => 0.9));
      await notesPass(deps(), errand.id, 0, { full: FULL });
      expect(allStates()).not.toContain("主人");
      expect((await rows()).map((r) => r.note_id)).toEqual([mine]);
    });

    test("memory switched off while the pass judges → nothing is listed", async () => {
      await note("喜欢的菜");
      const j = hooked(() => db.query("update agents set memory = false where principal_id = $1", [x]), () => 0.9);
      await notesPass(deps(config(), j), errand.id, 0, { full: FULL });
      expect(judge.calls).toHaveLength(1);
      expect(await rows()).toEqual([]);
    });

    test("exclude: a later batch's note placed in the vault by hand while the first call is pending is never sent", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 25; i++) ids.push(await note(`第 ${i} 条`));
      // Nothing overlaps FULL: the newest are asked first, so the oldest five are the second batch.
      const later = ids[0]!;
      const j = hooked((n) => (n === 1 ? db.query("update owner_notes set vault = true, vault_by = 'owner' where id = $1", [later]) : Promise.resolve()), () => 0.1);
      await notesPass(deps(config({ unjudgedVault: "exclude" }), j), errand.id, 0, { full: FULL });
      expect(judge.calls).toHaveLength(2);
      expect(allStates()).not.toContain("第 0 条");
      expect(stateNotes(1)).toHaveLength(4);
    });

    /**
     * Fix round 2 leftover c: the count's lock (`errand-judge:<day>`) held on another connection, so that the pass's next call waits in its
     * reservation; `meanwhile` runs while it waits; then the lock is let go.
     */
    async function whileReserving(start: () => Promise<unknown>, meanwhile: () => Promise<unknown>): Promise<void> {
      const day = siteDay(new Date(), app.deps.config.siteTimezone);
      let release!: () => void;
      const held = new Promise<void>((done) => (release = done));
      let locked!: () => void;
      const holding = new Promise<void>((done) => (locked = done));
      const blocker = db.tx(async (t) => {
        await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`errand-judge:${day}`]);
        locked();
        await held;
      });
      await holding;
      const running = start();
      const waiting = async () => (await db.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0]!.n;
      for (let i = 0; i < 200 && (await waiting()) < 1; i++) await new Promise((done) => setTimeout(done, 25));
      expect(await waiting()).toBe(1);
      await meanwhile();
      release();
      await blocker;
      await running;
    }

    test("fix round 2 leftover c, exclude: a vault note placed in the vault by hand while its call waits for its count reservation is never sent (eligibility read after the reservation, just before the send)", async () => {
      await note("喜欢的菜");
      const v = await note("保险箱里的一条", { vault: true });
      judge.answer(byText(() => 0.1));
      await whileReserving(
        () => notesPass(deps(config({ unjudgedVault: "exclude" })), errand.id, 0, { full: FULL }),
        () => db.query("update owner_notes set vault_by = 'owner' where id = $1", [v]),
      );
      expect(allStates()).toContain("喜欢的菜");
      expect(allStates()).not.toContain("保险箱里的一条");
    });

    test("fix round 2 leftover c, exclude: … the same for a vault note call (each vault note's call reads it again after its own reservation)", async () => {
      const v1 = await note("保险箱里的第一条", { vault: true });
      await note("保险箱里的第二条", { vault: true });
      // While the batched call is being answered (its count taken), the count's lock is taken on another connection: the vault note calls
      // that follow wait in their reservations; meanwhile v1 is placed in the vault by hand; then the lock is let go.
      const day = siteDay(new Date(), app.deps.config.siteTimezone);
      let release!: () => void;
      const held = new Promise<void>((done) => (release = done));
      let blocker: Promise<unknown> = Promise.resolve();
      let first = true;
      const j: Judge = {
        async ask(state, questions) {
          if (first) {
            first = false;
            let locked!: () => void;
            const holding = new Promise<void>((done) => (locked = done));
            blocker = db.tx(async (t) => {
              await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`errand-judge:${day}`]);
              locked();
              await held;
            });
            await holding;
          }
          return judge.answer(() => ({})).ask(state, questions);
        },
      };
      const running = notesPass(deps(config({ unjudgedVault: "exclude" }), j), errand.id, 0, { full: FULL });
      const waiting = async () => (await db.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0]!.n;
      for (let i = 0; i < 200 && (await waiting()) < 1; i++) await new Promise((done) => setTimeout(done, 25));
      expect(await waiting()).toBeGreaterThanOrEqual(1);
      await db.query("update owner_notes set vault_by = 'owner' where id = $1", [v1]);
      release();
      await blocker;
      await running;
      // The batched call carried both (before the change); of the vault note calls, only the second note's was sent.
      const vaultStates = judge.calls.slice(1).map((c) => c.state);
      expect(vaultStates.join("\n")).not.toContain("保险箱里的第一条");
      expect(vaultStates.join("\n")).toContain("保险箱里的第二条");
    });

    test("the instruction is read from A's text messages only: a file's caption among its call seqs is not in it", async () => {
      await note("喜欢的菜");
      const add = async (kind: string, text: string) => {
        const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [own])).rows[0]!.seq);
        await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, $4, jsonb_build_object('text', $5::text))", [own, seq, a.id, kind, text]);
        return seq;
      };
      const s1 = await add("text", "让阿默去问问周六的安排");
      const s2 = await add("file", "附件说明：花生过敏");
      const run = await db.query<{ id: string }>(
        "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
        [own, x, a.id],
      );
      await db.query(
        "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, array[$3::bigint, $2::bigint], $4, 'started', $5, 0)",
        [own, s2, s1, run.rows[0]!.id, errand.id],
      );
      await startNotesPass(deps(), errand.id);
      expect(JSON.parse(judge.calls[0]!.state).instruction).toBe("让阿默去问问周六的安排");
    });
  });

  test("ruling d: an expired worker finishing while the one that took over is still judging writes nothing and clears nothing", async () => {
    const first = await note("第一次会选的");
    const second = await note("第二次会选的");
    /** A judge held at its call until `open()`; `inside` resolves when the call arrived. */
    const held = (pick: string) => {
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      let arrived!: () => void;
      const inside = new Promise<void>((r) => (arrived = r));
      const j: Judge = {
        async ask(state, questions) {
          arrived();
          await gate;
          return judge.answer(byText((t) => (t === pick ? 0.9 : 0.1))).ask(state, questions);
        },
      };
      return { j, open, inside };
    };
    const oldJudge = held("第一次会选的");
    const old = notesPass(deps(config(), oldJudge.j), errand.id, 0, { full: FULL });
    await oldJudge.inside;
    await db.query("update errands set notes_started_at = now() - interval '121 seconds' where id = $1", [errand.id]);
    const newJudge = held("第二次会选的");
    const next = notesPass(deps(config(), newJudge.j), errand.id, 0, { full: FULL });
    await newJudge.inside;
    // The old worker finishes LAST of the two to start, while the new one still judges.
    oldJudge.open();
    expect(await old).toBe("lost");
    expect(await rows()).toEqual([]);
    const mid = (await readErrand(db, errand.id))!;
    expect(mid.notesRevision).toBe(-1);
    expect(mid.notesStartedAt).not.toBeNull();
    expect(mid.initiatorOwed).toBe("opening");
    expect(await runs()).toBe(0);
    newJudge.open();
    expect(await next).toBe("done");
    expect((await rows()).map((r) => r.note_id)).toEqual([second]);
    expect((await rows()).some((r) => r.note_id === first)).toBe(false);
    expect(await runs()).toBe(1);
  });

  test("started from the instruction: the full text of A's messages at its call seqs, quotes included", async () => {
    await note("喜欢的菜");
    const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [own])).rows[0]!.seq);
    await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', jsonb_build_object('text', $4::text))", [
      own,
      seq,
      a.id,
      "跟阿默说：“我对花生过敏”",
    ]);
    const run = await db.query<{ id: string }>(
      "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
      [own, x, a.id],
    );
    await db.query(
      "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, array[$2::bigint], $3, 'started', $4, 0)",
      [own, seq, run.rows[0]!.id, errand.id],
    );
    expect(await startNotesPass(deps(), errand.id)).toBe("done");
    expect(JSON.parse(judge.calls[0]!.state).instruction).toBe("跟阿默说：“我对花生过敏”");
  });
});
