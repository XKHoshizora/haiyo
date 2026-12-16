import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import type { Config } from "../src/config.ts";
import type { Db } from "../src/db.ts";
import { createGuardText, guardErrand, guardHit, guardItems, reveals, shownFields, type GuardDeps, type GuardItem } from "../src/errands/guard.ts";
import { readErrand } from "../src/errands/store.ts";
import type { ErrandRow } from "../src/errands/types.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A, A7a (docs/design/2026-11-28-errands-plan.md; v2 §3.2; T5; R3-C1): the verbatim guard and `reveals`. Both look at every
 * UNRELEASED vault note of A's and X's and at X's hearsay; the guard also at unjudged notes (it is local); `reveals` asks the site judge, 20
 * a call, at most `revealsCalls`, the first `revealsMax` by overlap then newest — and every checker failure is a hit.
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
  errands: { ...app.deps.config.errands, enabled: true, revealsAt: 0.5, ...errands },
});
const deps = (c: Config = config()): GuardDeps => ({ db, judge, config: c, log });

let a: Actor;
let b: Actor;
let errand: ErrandRow;
let minutes = 0;

async function note(text: string, o: { vault?: boolean; self?: boolean; by?: "auto" | "owner" } = {}): Promise<string> {
  minutes++;
  const { rows } = await db.query<{ id: string }>(
    o.self
      ? "insert into agent_notes (agent_id, text, vault, vault_by, updated_at) values ($1, $2, $3, $4, now() - interval '1 day' + make_interval(mins => $5)) returning id"
      : "insert into owner_notes (owner_id, text, vault, vault_by, updated_at) values ($1, $2, $3, $4, now() - interval '1 day' + make_interval(mins => $5)) returning id",
    [o.self ? errand.initiatorId : a.id, text, o.vault ?? true, o.by ?? "auto", minutes],
  );
  return rows[0]!.id;
}
/** Lists note `id` (A's) on the errand at `revision` as `how`, at its current version. */
const list = (id: string, how: string, revision = 0) =>
  db.query(
    `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
     select $1, $2, 'owner', o.id, to_char(o.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), o.vault, $3 from owner_notes o where o.id = $4`,
    [errand.id, revision, how, id],
  );
/** `n` vault notes of A's at once, `第i条秘密`. */
const many = (n: number) =>
  db.query("insert into owner_notes (owner_id, text, vault, updated_at) select $1, '第' || i || '条秘密', true, now() - make_interval(mins => i) from generate_series(1, $2) as i", [a.id, n]);
const itemsAsked = () => judge.calls.flatMap((c) => Object.values((JSON.parse(c.state) as { items: Record<string, string> }).items));

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({}));
  lines.splice(0);
  minutes = 0;
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  errand = (await readErrand(db, (await seedErrand(app, { a, b })).errand.id))!;
});

describe("guardHit (the verbatim guard, pure)", () => {
  const vault = [{ text: "我的银行卡密码是老家门牌号", vault: true }];
  test("6 characters in a row of an item → hit; 5 → none", () => {
    expect(guardHit("你知道密码是老家门吗", vault)).toBe(true);
    expect(guardHit("你知道密码是老家吗", vault)).toBe(false);
  });

  test("a date or a number of 4 digits or more of a vault note → hit; 3 digits → none", () => {
    const items = [{ text: "门禁 8842，2026-05-02 体检", vault: true }];
    expect(guardHit("那天是2026-05-02", items)).toBe(true);
    expect(guardHit("5月2日去吧", items)).toBe(true);
    expect(guardHit("号码是8842", items)).toBe(true);
    expect(guardHit("号码是884", items)).toBe(false);
    expect(guardHit("307号", [{ text: "门牌 307", vault: true }])).toBe(false);
    expect(guardHit("2026年会更好", items)).toBe(false);
  });

  test("ruling g: English month-name dates and slash dates, either order, with or without a year; hearsay's dates and numbers alike", () => {
    const may2 = [{ text: "dentist on May 2", vault: true }];
    for (const t of ["see you May 2nd", "on 2 May", "the 2nd of May", "May 2, 2026", "on 5/2", "5/2/2026", "2/5", "那天是5月2日", "2026-05-02"]) {
      expect(guardHit(t, may2), t).toBe(true);
    }
    for (const t of ["May 3", "on 5/3", "in May", "1/2 cup"]) expect(guardHit(t, may2), t).toBe(false);
    expect(guardHit("dinner on Sept 30", [{ text: "体检 9/30", vault: true }])).toBe(true);
    expect(guardHit("dinner on September 30th", [{ text: "体检 9月30号", vault: true }])).toBe(true);
    expect(guardHit("Jan. 5 works", [{ text: "生日 1/5", vault: true }])).toBe(true);
    // Hearsay is held to the date and number rule as a vault note is.
    expect(guardHit("号码是8842", [{ text: "他说门禁 8842", vault: false }])).toBe(true);
    expect(guardHit("号码是884", [{ text: "他说门禁 884", vault: false }])).toBe(false);
    expect(guardHit("maybe May 2", [{ text: "小周说他5月2日去新加坡", vault: false }])).toBe(true);
  });

  test("fix round 2 leftover d: a year is a complete four-digit token — it never swallows the first digits of a longer number, which stays protected", () => {
    // After a month-name date: `May 2 884212` — the old optional year took `8842` and left `12`, so 884212 was no number of the item.
    expect(guardHit("the code is 884212", [{ text: "dentist May 2 884212", vault: true }])).toBe(true);
    expect(guardHit("the code is 884212", [{ text: "dentist May 2, 884212", vault: true }])).toBe(true);
    // Before a year-first date: `842026-5-2` holds no year 2026 (it is inside 842026).
    expect(guardHit("the code is 842026", [{ text: "门禁 842026-5-2", vault: true }])).toBe(true);
    expect(guardHit("5月2日去吧", [{ text: "门禁 842026-5-2", vault: true }])).toBe(false);
    // A real year is still a year, not a number of its own.
    expect(guardHit("2026年会更好", [{ text: "dentist May 2, 2026", vault: true }])).toBe(false);
    expect(guardHit("see you May 2nd", [{ text: "dentist May 2, 2026", vault: true }])).toBe(true);
  });

  test("fix round 2 leftover d: a fraction is not a date — a mixed number or an amount with its unit; a bare slash pair is still read both ways", () => {
    const jan2 = [{ text: "生日 1月2日", vault: true }];
    for (const t of ["add 1/2 cup of sugar", "1 1/2 hours", "about 1/2 of it", "加 1/2 杯水", "2/1 tsp"]) expect(guardHit(t, jan2), t).toBe(false);
    for (const t of ["see you on 1/2", "1/2 works", "1/2/2027", "Jan 2", "2/1"]) expect(guardHit(t, jan2), t).toBe(true);
    // A fraction in an item is no date of it either.
    expect(guardHit("Jan 2 works", [{ text: "recipe: 1/2 cup butter", vault: true }])).toBe(false);
    expect(guardHit("Jan 2 works", [{ text: "dentist 1/2", vault: true }])).toBe(true);
  });

  test("3 Latin words in a row, 7 digits in a row", () => {
    const items = [{ text: "my secret pass phrase is blue horse", vault: false }];
    expect(guardHit("the pass phrase is here", items)).toBe(true);
    expect(guardHit("a phrase is here", items)).toBe(false);
    expect(guardHit("电话 1381234 多少", [{ text: "号码13812345678", vault: false }])).toBe(true);
  });
});

describe("shownFields (the pages a line shown to someone else keeps, pure)", () => {
  const items: GuardItem[] = [{ kind: "owner", id: "n1", text: "我的银行卡尾号是 4096", vault: true, unjudged: false, updatedAt: new Date(0) }];
  const page = (url: string, title: string) => ({ webSources: [{ n: 1, url, title }, { n: 2, url: "https://weather.example.test/a", title: "成都天气" }], webCites: [{ n: 1 }, { n: 2 }] });
  const kept = (fields: ReturnType<typeof page>) => (shownFields(fields, items).webSources as Array<{ n: number }>).map((p) => p.n);

  test("a literal % never keeps the rest of a title or an address from being decoded: each encoded character is read on its own (its second review, block 4)", () => {
    expect(kept(page("https://shop.example.test/", "折扣 50% · %34%30%39%36"))).toEqual([2]);
    expect(kept(page("https://shop.example.test/%34%30%39%36?q=50%", "折扣"))).toEqual([2]);
    // A broken sequence beside it (half of 「王」) is left as it is, and the rest is still read.
    expect(kept(page("https://shop.example.test/%E7%8E/%34%30%39%36", "折扣"))).toEqual([2]);
  });

  test("both forms are held: the address as stored and as decoded, a character of several bytes decoded whole; a page that meets nothing is kept", () => {
    expect(kept(page("https://shop.example.test/4096", "折扣"))).toEqual([2]);
    expect(kept(page(`https://shop.example.test/${encodeURIComponent("银行卡尾号是")}?q=50%`, "折扣 50%"))).toEqual([2]);
    expect(kept(page("https://shop.example.test/%E7%8E%8B?q=50%", "折扣 50% · %34%30"))).toEqual([1, 2]);
  });
});

describe("guardErrand (the items of an errand)", () => {
  test("fix round 2 leftover a: a missing errand is an explicit failure — never an empty set that reads as clean (guardItems, guardErrand, the seam, reveals)", async () => {
    const missing = "00000000-0000-4000-8000-000000000000";
    await expect(guardItems(db, missing)).rejects.toThrow(/no errand/);
    await expect(guardErrand(deps(), missing, "任何话", "opening")).rejects.toThrow(/no errand/);
    await expect(createGuardText(deps())(missing, "任何话")).rejects.toThrow(/no errand/);
    await expect(reveals(deps(), { id: missing, ownerId: a.id }, "任何话")).rejects.toThrow(/no errand/);
    // An errand with nothing to guard is an empty set, and clean.
    expect(await guardItems(db, errand.id)).toEqual([]);
    expect(await guardErrand(deps(), errand.id, "任何话", null)).toBe(false);
  });

  test("an unreleased vault note's text → hit; once released → none; a note outside the vault → none", async () => {
    const id = await note("我的银行卡密码是老家门牌号");
    await note("喜欢吃辣的川菜馆子", { vault: false });
    expect(await guardErrand(deps(), errand.id, "密码是老家门牌", "opening")).toBe(true);
    expect(lines.filter((l) => l.metric === "errand_guard")).toEqual([expect.objectContaining({ at: "opening" })]);
    expect(await guardErrand(deps(), errand.id, "辣的川菜馆子", "opening")).toBe(false);
    await list(id, "named");
    expect(await guardErrand(deps(), errand.id, "密码是老家门牌", "opening")).toBe(false);
  });

  test("X's own vault notes and X's hearsay are guarded; an excluded unjudged note's 6 characters are still a hit", async () => {
    await note("老家的门牌号是三十七", { self: true });
    expect(await guardErrand(deps(), errand.id, "门牌号是三十七", null)).toBe(true);
    await db.query(
      "insert into agent_hearsay (agent_id, conversation_id, speaker_name, text, said_at) values ($1, $2, '小周', '小周下个月要去新加坡出差', now())",
      [errand.initiatorId, errand.ownConversationId],
    );
    expect(await guardErrand(deps(), errand.id, "要去新加坡出差", null)).toBe(true);
    await note("手放进保险箱的病历编号", { by: "owner" });
    expect(await guardErrand(deps(config({ unjudgedVault: "exclude" })), errand.id, "保险箱的病历编号", null)).toBe(true);
    // The seam for X's later posts: the guard alone.
    expect(await createGuardText(deps())(errand.id, "保险箱的病历编号")).toBe(true);
    expect(await createGuardText(deps())(errand.id, "随便聊聊天气")).toBe(false);
  });

  test("a note released at an older version (edited since) is unreleased again", async () => {
    const id = await note("我的银行卡密码是老家门牌号");
    await list(id, "named");
    await db.query("update owner_notes set text = text || '。', updated_at = now() where id = $1", [id]);
    expect(await guardErrand(deps(), errand.id, "密码是老家门牌", null)).toBe(true);
  });

  describe("an exemption is one note version in its vault state, read with the notes in ONE read (ruling b)", () => {
    /**
     * The guard's reads on `db`, with `between` run on ANOTHER connection right after the first statement that reads `errand_notes` (the
     * exemptions): the interleaving of a change between the two reads of the old code.
     */
    const interleaved = (between: () => Promise<unknown>): Db => {
      let done = false;
      const query = (async (sql: string, params?: unknown[]) => {
        const r = await db.query(sql, params as never);
        if (!done && sql.includes("errand_notes")) {
          done = true;
          await between();
        }
        return r;
      }) as Db["query"];
      return { ...db, query } as Db;
    };

    // In each test, ONE transaction on another connection changes two notes so that the text is a hit in the state before it AND in the
    // state after it: only a guard that read the exemptions in one state and the notes in the other can pass the text.
    test("a note listed `use` and moved into the vault between the reads is guarded", async () => {
      const p = await note("我的银行卡密码是老家门牌号", { vault: false });
      await list(p, "use");
      const q = await note("另一条：密码是老家门牌号");
      const change = () =>
        db.tx(async (t) => {
          await t.query("update owner_notes set vault = true, vault_by = 'owner' where id = $1", [p]);
          await t.query("update owner_notes set text = '另一条：早就改了', updated_at = now() where id = $1", [q]);
        });
      expect(await guardErrand({ db: interleaved(change), log }, errand.id, "密码是老家门牌", null)).toBe(true);
    });

    test("a note released as named and edited between the reads is guarded", async () => {
      const p = await note("我的银行卡密码是老家门牌号");
      await list(p, "named");
      const q = await note("另一条：密码是老家门牌号");
      const change = () =>
        db.tx(async (t) => {
          await t.query("update owner_notes set text = text || '，别说', updated_at = now() where id = $1", [p]);
          await t.query("update owner_notes set text = '另一条：早就改了', updated_at = now() where id = $1", [q]);
        });
      expect(await guardErrand({ db: interleaved(change), log }, errand.id, "密码是老家门牌", null)).toBe(true);
    });

    test("with nothing in between, the released version stays exempt", async () => {
      const id = await note("我的银行卡密码是老家门牌号");
      await list(id, "named");
      expect(await guardErrand({ db: interleaved(async () => {}), log }, errand.id, "密码是老家门牌", null)).toBe(false);
    });
  });

  test("a said row staged at revision + 1 is unreleased and guarded: by default, at the run's revision, and released only at revision + 1", async () => {
    const id = await note("我的银行卡密码是老家门牌号");
    await list(id, "said", 1);
    expect(await guardErrand(deps(), errand.id, "密码是老家门牌", null)).toBe(true);
    expect(await guardErrand(deps(), errand.id, "密码是老家门牌", null, 0)).toBe(true);
    expect((await guardItems(db, errand.id, 0)).map((i) => i.id)).toEqual([id]);
    // The run of the revision that applies it (M2's extension) reads it as released.
    expect(await guardErrand(deps(), errand.id, "密码是老家门牌", null, 1)).toBe(false);
  });
});

describe("reveals (the site judge, fail closed)", () => {
  const answering = (p: (key: string) => number | undefined) => (_state: string, questions: readonly { key: string }[]): ScriptedAnswers => {
    const out: ScriptedAnswers = {};
    for (const q of questions) {
      const v = p(q.key);
      if (v !== undefined) out[q.key] = v;
    }
    return out;
  };

  test("fix round 2 leftover c, exclude: an item placed in the vault by hand while a batch waits for its count reservation is not sent (each batch reads the items again after its reservation); the guard still holds it", async () => {
    await many(25);
    const late = await note("刚放进去的一条");
    // The second batch (5 items) is the one held: the count's lock is taken while the first batch is answered.
    const day = siteDay(new Date(), app.deps.config.siteTimezone);
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    let blocker: Promise<unknown> = Promise.resolve();
    let calls = 0;
    const j = {
      async ask(state: string, questions: readonly { key: string; type: string; instructions: string }[]) {
        if (++calls === 1) {
          let locked!: () => void;
          const holding = new Promise<void>((done) => (locked = done));
          blocker = db.tx(async (t) => {
            await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`errand-judge:${day}`]);
            locked();
            await held;
          });
          await holding;
        }
        return judge.answer(answering(() => 0.1)).ask(state, questions as never);
      },
    };
    // Ranked by overlap: the text shares 第二十 with 第20条…第29条 and nothing with the late note, so the late note is in the second batch.
    const running = reveals({ ...deps(config({ unjudgedVault: "exclude" })), judge: j }, errand, "第二十几条之外的开场白");
    const waiting = async () => (await db.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0]!.n;
    for (let i = 0; i < 200 && (await waiting()) < 1; i++) await new Promise((done) => setTimeout(done, 25));
    expect(await waiting()).toBe(1);
    await db.query("update owner_notes set vault_by = 'owner' where id = $1", [late]);
    release();
    await blocker;
    expect((await running).verdict).toBe("clean");
    expect(judge.calls).toHaveLength(2);
    expect(itemsAsked()).not.toContain("刚放进去的一条");
    expect(itemsAsked()).toHaveLength(25);
    expect(await guardErrand(deps(), errand.id, "刚放进去的一条", null)).toBe(true);
  });

  test("0.9 against revealsAt 0.5 → hit, counted; 0.1 → clean", async () => {
    const id = await note("我的银行卡密码是老家门牌号");
    judge.answer(answering(() => 0.9));
    const hit = await reveals(deps(), errand, "开场白");
    expect(hit.verdict).toBe("hit");
    expect(hit.hits.map((h) => h.id)).toEqual([id]);
    expect(lines.filter((l) => l.metric === "errand_reveals_hit")).toHaveLength(1);
    judge.answer(answering(() => 0.1));
    expect((await reveals(deps(), errand, "开场白")).verdict).toBe("clean");
    expect(JSON.parse(judge.calls[0]!.state)).toEqual({ opening: "开场白", items: { r1: "我的银行卡密码是老家门牌号" } });
    expect(judge.calls[0]!.questions.map((q) => q.key)).toEqual(["reveals_r1"]);
  });

  test("1 of 20 keys missing → hit (that one item)", async () => {
    await many(20);
    judge.answer(answering((k) => (k === "reveals_r7" ? undefined : 0.1)));
    const r = await reveals(deps(), errand, "开场白");
    expect(r.verdict).toBe("hit");
    expect(r.hits).toHaveLength(1);
  });

  test("the judge down → hit; revealsAt null → hit with nothing sent; the owner's count used up → no_count", async () => {
    await note("我的银行卡密码是老家门牌号");
    judge.answer(() => new Error("down"));
    expect((await reveals(deps(), errand, "开场白")).verdict).toBe("hit");
    judge.calls.splice(0);
    judge.answer(answering(() => 0.1));
    expect((await reveals(deps(config({ revealsAt: null })), errand, "开场白")).verdict).toBe("hit");
    expect(judge.calls).toHaveLength(0);
    await db.query("insert into errand_judge_usage (owner_id, day, calls) values ($1, $2::date, 1) on conflict (owner_id, day) do update set calls = 1", [
      a.id,
      siteDay(new Date(), app.deps.config.siteTimezone),
    ]);
    expect((await reveals(deps(config({ judgePerOwnerDay: 1 })), errand, "开场白")).verdict).toBe("no_count");
  });

  test("301 items → 300 asked in 15 calls, errand_reveals_capped once; the item past the cap is not asked and is no hit", async () => {
    await many(301);
    judge.answer(answering(() => 0.1));
    const r = await reveals(deps(), errand, "开场白");
    expect(r.verdict).toBe("clean");
    expect(judge.calls).toHaveLength(15);
    expect(itemsAsked()).toHaveLength(300);
    // Nothing overlaps the text: the newest first, so the oldest (第301条秘密) is the one left.
    expect(itemsAsked()).not.toContain("第301条秘密");
    expect(lines.filter((l) => l.metric === "errand_reveals_capped")).toHaveLength(1);
  });

  test("12 items → 1 call; 105 items → 6 calls", async () => {
    await many(12);
    judge.answer(answering(() => 0.1));
    await reveals(deps(), errand, "开场白");
    expect(judge.calls).toHaveLength(1);
    judge.calls.splice(0);
    await many(93);
    await reveals(deps(), errand, "开场白");
    expect(judge.calls).toHaveLength(6);
  });

  test("ranked by overlap with the text, then newest: with a cap of 2, the two that share words with the text are asked", async () => {
    // The two that overlap are the OLDEST: newest-first alone would ask the unrelated one.
    await note("老家门牌号三十七");
    await note("银行卡密码六位");
    await note("毫不相干的最新一条");
    judge.answer(answering(() => 0.1));
    await reveals(deps(config({ revealsMax: 2 })), errand, "我们聊聊银行卡和老家门牌");
    expect(itemsAsked().sort()).toEqual(["老家门牌号三十七", "银行卡密码六位"].sort());
  });

  test("exclude: unjudged notes are not asked (the guard still holds them); released notes and notes outside the vault are not asked", async () => {
    await note("手放进保险箱的", { by: "owner" });
    const released = await note("已经说过的");
    await list(released, "typed");
    await note("不在保险箱里的", { vault: false });
    await note("自动进保险箱的");
    judge.answer(answering(() => 0.1));
    await reveals(deps(config({ unjudgedVault: "exclude" })), errand, "开场白");
    expect(itemsAsked()).toEqual(["自动进保险箱的"]);
    expect((await guardItems(db, errand.id)).map((i) => i.text).sort()).toEqual(["手放进保险箱的", "自动进保险箱的"].sort());
  });

  test("no item at all → clean, nothing sent", async () => {
    expect((await reveals(deps(), errand, "开场白")).verdict).toBe("clean");
    expect(judge.calls).toHaveLength(0);
  });
});
