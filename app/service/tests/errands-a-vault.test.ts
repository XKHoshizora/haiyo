import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import type { Config } from "../src/config.ts";
import { NAMED_QUESTION } from "../src/errands/judge.ts";
import { aboutRecipient, notesOf, notesPass, specificTie, type NotesDeps } from "../src/errands/notes.ts";
import { disclosedSet, readErrand } from "../src/errands/store.ts";
import type { ErrandRow } from "../src/errands/types.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A, A6b (docs/design/2026-11-28-errands-plan.md; v2 §3.2, §9; T5, T15; R3-I1, R3-I3): the vault rule. `typed` → released.
 * `named` → released only with the specific tie (a 2-character CJK run or a Latin word of 4 letters shared with the FULL instruction, in at
 * most `tieMaxNotes` of A's notes, outside the stoplist, not the recipient's name), a strong resolution, a note not about the recipient's
 * side, `vaultNamed = release`, at most `notesNamed`; else `related`, at most `notesRelated`. The judgement `named` is about meaning; the
 * recipient's side is the code's rule (by names in the note).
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
const deps = (c: Config = config()): NotesDeps => ({ db, judge, config: c, log });

let a: Actor;
let b: Actor;
let errand: ErrandRow;
let minutes = 0;

async function vaultNote(text: string): Promise<string> {
  minutes++;
  const { rows } = await db.query<{ id: string }>(
    "insert into owner_notes (owner_id, text, vault, updated_at) values ($1, $2, true, now() - interval '1 day' + make_interval(mins => $3)) returning id",
    [a.id, text, minutes],
  );
  return rows[0]!.id;
}

/** The prose state of the vault note question (one note): its note's text, after the last line break. */
const VAULT_STATE_HEAD = "主人对助手说的话：\n";

/**
 * Answers per note text: `{named: 0.9}` and so on; a text absent answers nothing. A batched call (JSON) is answered `related_<key>`; the
 * vault note question (prose, one note) a whole six-option choice with P(written) = typed and P(pointed) = named (0 when not given).
 */
const answers = (by: Record<string, Partial<Record<"typed" | "named" | "related", number>>>) => (state: string, questions: readonly { key: string }[]): ScriptedAnswers => {
  if (state.startsWith(VAULT_STATE_HEAD)) {
    const got = by[state.slice(state.lastIndexOf("\n") + 1)];
    if (got === undefined) return {};
    const written = got.typed ?? 0;
    const pointed = got.named ?? 0;
    const options = Object.keys(NAMED_QUESTION.options);
    return { note: Object.fromEntries(options.map((o) => [o, o === "written" ? written : o === "pointed" ? pointed : o === "unrelated" ? Math.max(0, 1 - written - pointed) : 0])) };
  }
  const notes = (JSON.parse(state) as { notes: Record<string, string> }).notes;
  const out: ScriptedAnswers = {};
  for (const q of questions) {
    const [question, key] = q.key.split("_") as ["use" | "related", string];
    const p = question === "related" ? by[notes[key]!]?.related : undefined;
    if (p !== undefined) out[q.key] = p;
  }
  return out;
};
const vaultCalls = () => judge.calls.filter((c) => c.state.startsWith(VAULT_STATE_HEAD));

const listed = async () =>
  Object.fromEntries(
    (
      await db.query<{ text: string; how: string }>(
        "select o.text, en.how from errand_notes en join owner_notes o on o.id = en.note_id where en.errand_id = $1",
        [errand.id],
      )
    ).rows.map((r) => [r.text, r.how]),
  );
const pass = (full: string, o: { c?: Config; report?: string } = {}) => notesPass(deps(o.c), errand.id, 0, { full, ...(o.report !== undefined ? { report: o.report } : {}) });

async function seed(strong = true) {
  const seeded = await seedErrand(app, { a, b, strong });
  errand = (await readErrand(db, seeded.errand.id))!;
}

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({}));
  lines.splice(0);
  minutes = 0;
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  await seed();
});

describe("the vault rule", () => {
  test("「我对什么过敏」 with the allergy note in the vault → released as named, the tie 「过敏」; in the disclosed set", async () => {
    await vaultNote("花生过敏，很严重");
    judge.answer(answers({ "花生过敏，很严重": { named: 0.9 } }));
    await pass("让阿默告诉小林我对什么过敏");
    expect(await listed()).toEqual({ "花生过敏，很严重": "named" });
    const all = await notesOf(db, a.id, errand.initiatorId);
    expect(specificTie(all[0]!, all, "让阿默告诉小林我对什么过敏", { names: ["阿默", "小林"], handles: [] }, 2)).toBe("过敏");
    expect((await disclosedSet(db, errand.id)).notes.map((n) => [n.text, n.how])).toEqual([["花生过敏，很严重", "named"]]);
    expect(lines.find((l) => l.metric === "errand_notes")).toMatchObject({ named: 1, related: 0 });
  });

  test("「买菜的时候注意一下」 → nothing tied (时候, 注意 are stoplisted words; the window 的时 is no word): the note is only related", async () => {
    await vaultNote("吃东西时候要注意");
    await vaultNote("服药的时候要休息");
    judge.answer(answers({ 吃东西时候要注意: { named: 0.9 }, 服药的时候要休息: { named: 0.9 } }));
    await pass("让阿默买菜的时候注意一下");
    expect(await listed()).toEqual({ 吃东西时候要注意: "related", 服药的时候要休息: "related" });
  });

  test("a tie run found in 3 of A's notes → not released (related)", async () => {
    await vaultNote("花生过敏");
    await vaultNote("小时候过敏过");
    await vaultNote("过敏药放在抽屉");
    judge.answer(answers({ 花生过敏: { named: 0.9 } }));
    await pass("让阿默告诉小林我对什么过敏");
    expect(await listed()).toEqual({ 花生过敏: "related" });
  });

  test("fix round 2 leftover e: the tie's rarity is counted against the note versions being selected — a note edited during the pass to carry a word two other notes hold is counted with its new text (3 notes: related)", async () => {
    const edited = await vaultNote("喜欢花生");
    await vaultNote("小时候过敏过");
    await vaultNote("过敏药放在抽屉");
    judge.answer(answers({ "花生过敏，很严重": { named: 0.9 } }));
    // The first call waits for its count while the note is edited: everything the judge reads is the new text.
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
    const running = pass("让阿默告诉小林我对什么过敏");
    const waiting = async () => (await db.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0]!.n;
    for (let i = 0; i < 200 && (await waiting()) < 1; i++) await new Promise((done) => setTimeout(done, 25));
    expect(await waiting()).toBe(1);
    await db.query("update owner_notes set text = '花生过敏，很严重', updated_at = now() where id = $1", [edited]);
    release();
    await blocker;
    await running;
    expect(await listed()).toEqual({ "花生过敏，很严重": "related" });
  });

  test("a weak resolution → related", async () => {
    await seed(false);
    await vaultNote("花生过敏");
    judge.answer(answers({ 花生过敏: { named: 0.9 } }));
    await pass("让阿默告诉小林我对什么过敏");
    expect(await listed()).toEqual({ 花生过敏: "related" });
  });

  test("a note that mentions B's name or Y's → related, whatever the judge says (even nothing)", async () => {
    const names = await db.query<{ y: string; b: string }>(
      "select py.display_name as y, pb.display_name as b from errands e join principals py on py.id = e.target_id join principals pb on pb.id = e.target_owner_id where e.id = $1",
      [errand.id],
    );
    const aboutB = `${names.rows[0]!.b} 也对花生过敏`;
    const aboutY = `${names.rows[0]!.y} 记得我过敏`;
    await vaultNote(aboutB);
    await vaultNote(aboutY);
    judge.answer(answers({ [aboutB]: { named: 0.99, typed: 0.1, related: 0.1 } }));
    await pass("让阿默告诉小林我对什么过敏");
    expect(await listed()).toEqual({ [aboutB]: "related", [aboutY]: "related" });
  });

  describe("the recipient exclusion (ruling c)", () => {
    const setName = (id: string, name: string, changed: "before" | "now") =>
      db.query(
        `update principals set display_name = $2, name_changed_at = case when $3 = 'now' then now() else now() - interval '30 days' end where id = $1`,
        [id, name, changed],
      );

    test("a one-character name of B's: a note that mentions it is related, never named, though the tie holds", async () => {
      await setName(b.id, "林", "before");
      await vaultNote("林也对花生过敏");
      judge.answer(answers({ 林也对花生过敏: { named: 0.9 } }));
      await pass("让 @bob.amo 告诉他我对什么过敏");
      expect(await listed()).toEqual({ 林也对花生过敏: "related" });
    });

    test("a rename since the instruction: the old name of Y's no longer reads as Y's now, so nothing is released as named at all", async () => {
      await setName(errand.targetId, "阿默", "before");
      await vaultNote("阿默知道我花生过敏");
      await vaultNote("对花生过敏，很严重");
      await setName(errand.targetId, "小白", "now");
      judge.answer(answers({ 阿默知道我花生过敏: { named: 0.9 }, "对花生过敏，很严重": { named: 0.9 } }));
      await pass("让阿默告诉小林我对什么过敏");
      expect(await listed()).toEqual({ 阿默知道我花生过敏: "related", "对花生过敏，很严重": "related" });
    });

    test("a rename while the pass judges: the names before the calls count as well as the names after", async () => {
      await setName(errand.targetId, "阿默", "before");
      await vaultNote("阿默知道我花生过敏");
      judge.answer((state, questions) => {
        void db.query("update principals set display_name = '小白' where id = $1", [errand.targetId]);
        return answers({ 阿默知道我花生过敏: { named: 0.9 } })(state, questions);
      });
      await pass("让 @bob.amo 告诉他我对什么过敏");
      expect(await listed()).toEqual({ 阿默知道我花生过敏: "related" });
    });

    test("before the judge's answer can matter: with the judge down, a note about B is still offered (related)", async () => {
      await setName(b.id, "林", "before");
      await vaultNote("林也对花生过敏");
      await vaultNote("对花生过敏");
      judge.answer(() => new Error("down"));
      await pass("让 @bob.amo 告诉他我对什么过敏");
      expect(await listed()).toEqual({ 林也对花生过敏: "related" });
    });

    test("fix round 2 leftover b: a Latin name adjoining CJK text (`Juno说`) is found — the note is related, never named", async () => {
      await setName(b.id, "Juno", "before");
      await vaultNote("Juno说她也对花生过敏");
      judge.answer(answers({ Juno说她也对花生过敏: { named: 0.9 } }));
      await pass("让 @bob.amo 告诉他我对什么过敏");
      expect(await listed()).toEqual({ Juno说她也对花生过敏: "related" });
      // Still a whole word: `Junot` is not Juno.
      expect(aboutRecipient("Junot说她也对花生过敏", { names: ["Juno"], handles: [] })).toBe(false);
      expect(aboutRecipient("和juno一起", { names: ["Juno"], handles: [] })).toBe(true);
      expect(aboutRecipient("ジュノ、Junoさん", { names: ["Juno"], handles: [] })).toBe(true);
    });

    test("fix round 2 leftover b: a recipient's (or its owner's) name that folds to nothing usable (emoji only) — no note is released as named for that errand (fail closed)", async () => {
      await setName(b.id, "🌸🌸", "before");
      await vaultNote("花生过敏，很严重");
      judge.answer(answers({ "花生过敏，很严重": { named: 0.9 } }));
      await pass("让 @bob.amo 告诉他我对什么过敏");
      expect(await listed()).toEqual({ "花生过敏，很严重": "related" });
    });

    test("… the Agent's own name unusable: the same", async () => {
      await setName(errand.targetId, "✨", "before");
      await vaultNote("花生过敏，很严重");
      judge.answer(answers({ "花生过敏，很严重": { named: 0.9 } }));
      await pass("让 @bob.amo 告诉他我对什么过敏");
      expect(await listed()).toEqual({ "花生过敏，很严重": "related" });
    });

    test("typed still releases what A wrote out, whoever it is about (design §3.2: typed is A's own message)", async () => {
      await setName(b.id, "林", "before");
      await vaultNote("林也对花生过敏");
      judge.answer(answers({ 林也对花生过敏: { typed: 0.9 } }));
      await pass("跟阿默说：“林也对花生过敏”");
      expect(await listed()).toEqual({ 林也对花生过敏: "typed" });
    });
  });

  test("vaultNamed = ask → every named note related", async () => {
    await vaultNote("花生过敏");
    judge.answer(answers({ 花生过敏: { named: 0.9 } }));
    await pass("让阿默告诉小林我对什么过敏", { c: config({ vaultNamed: "ask" }) });
    expect(await listed()).toEqual({ 花生过敏: "related" });
  });

  test("four named → the 3 most probable released, the 4th related", async () => {
    for (const t of ["过敏严重", "花粉季节", "海鲜不吃", "芒果不行"]) await vaultNote(t);
    judge.answer(
      answers({ 过敏严重: { named: 0.95 }, 花粉季节: { named: 0.9 }, 海鲜不吃: { named: 0.85 }, 芒果不行: { named: 0.8 } }),
    );
    await pass("告诉他我对什么过敏，花粉、海鲜、芒果也是");
    expect(await listed()).toEqual({ 过敏严重: "named", 花粉季节: "named", 海鲜不吃: "named", 芒果不行: "related" });
  });

  test("six related → the 5 most probable; a vault card for them", async () => {
    const by: Record<string, { related: number }> = {};
    for (let i = 1; i <= 6; i++) {
      await vaultNote(`第${i}件事`);
      by[`第${i}件事`] = { related: 0.5 + i / 20 };
    }
    judge.answer(answers(by));
    await pass("让阿默去商量一下");
    expect(await listed()).toEqual({ 第2件事: "related", 第3件事: "related", 第4件事: "related", 第5件事: "related", 第6件事: "related" });
    expect((await db.query("select kind, code, n::int as n from errand_deliveries where errand_id = $1 and kind = 'vault'", [errand.id])).rows).toEqual([
      { kind: "vault", code: "", n: 0 },
    ]);
  });

  test("a dictated 「“我对花生过敏”」 → typed, released (the full text, quotes included)", async () => {
    await vaultNote("对花生过敏");
    judge.answer(answers({ 对花生过敏: { typed: 0.9 } }));
    await pass("跟阿默说：“我对花生过敏”");
    expect(await listed()).toEqual({ 对花生过敏: "typed" });
    expect(JSON.parse(judge.calls[0]!.state).instruction).toBe("跟阿默说：“我对花生过敏”");
    // Typed was read from the vault note question's one answer (P(written)): one call for the note, quotes included.
    expect(vaultCalls().map((c) => c.state)).toEqual(["主人对助手说的话：\n跟阿默说：“我对花生过敏”\n\n助手笔记里的一条：\n对花生过敏"]);
  });

  test("typed and named are two readings of ONE call per vault note: written → typed, pointed → named, both from the same answer", async () => {
    await vaultNote("花生过敏，很严重");
    await vaultNote("对花生过敏");
    judge.answer(answers({ "花生过敏，很严重": { named: 0.9, typed: 0.05 }, 对花生过敏: { typed: 0.9, named: 0.05 } }));
    await pass("让阿默告诉小林我对什么过敏，就说“我对花生过敏”");
    expect(await listed()).toEqual({ "花生过敏，很严重": "named", 对花生过敏: "typed" });
    expect(vaultCalls()).toHaveLength(2);
    expect(judge.calls).toHaveLength(3);
  });

  test("a cut-off or malformed vault answer releases nothing (never read as 0 that passes a 0 threshold)", async () => {
    await vaultNote("花生过敏");
    judge.answer((state): ScriptedAnswers => (state.startsWith(VAULT_STATE_HEAD) ? { note: { written: 0.9, pointed: 0.05 } } : {}));
    await pass("跟阿默说我对花生过敏", { c: config({ typedAt: 0, namedAt: 0 }) });
    expect(await listed()).toEqual({});
    judge.answer((state) => (state.startsWith(VAULT_STATE_HEAD) ? new Error("down") : {}));
    await db.query("update errands set notes_revision = -1, notes_started_at = null where id = $1", [errand.id]);
    await pass("跟阿默说我对花生过敏", { c: config({ typedAt: 0, namedAt: 0 }) });
    expect(await listed()).toEqual({});
  });

  test("a tie found only in the report an extension reads releases nothing", async () => {
    await vaultNote("花生过敏");
    judge.answer(answers({ 花生过敏: { named: 0.9 } }));
    await pass("你告诉他吧", { report: "对方问：你对什么过敏？" });
    expect(await listed()).toEqual({ 花生过敏: "related" });
    expect(JSON.parse(judge.calls[0]!.state)).toMatchObject({ instruction: "你告诉他吧", report: "对方问：你对什么过敏？" });
    // The vault note question reads A's words only: the report is not in its state.
    expect(vaultCalls().map((c) => c.state)).toEqual(["主人对助手说的话：\n你告诉他吧\n\n助手笔记里的一条：\n花生过敏"]);
  });

  test("nothing passes: nothing listed, no vault card", async () => {
    await vaultNote("花生过敏");
    judge.answer(answers({ 花生过敏: { named: 0.2, typed: 0.2, related: 0.2 } }));
    await pass("让阿默告诉小林我对什么过敏");
    expect(await listed()).toEqual({});
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1 and kind = 'vault'", [errand.id])).rowCount).toBe(0);
  });
});
