import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { setTimeout as wait } from "node:timers/promises";
import { JudgeError, type Judge } from "../src/judge/client.ts";
import { coverJob, coversInLine, coverWaiting, runCover } from "../src/memory/coverage.ts";
import { COVERED_FILLERS, NOTES_AT_LEAST } from "../src/memory/permit-questions.ts";
import { givePermit, listPermits, toldOf } from "../src/memory/permits.ts";
import { settled } from "../src/memory/stats.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * Which notes a permission reaches (src/memory/coverage.ts): when the judgement model is asked, about what, over which state, and what an
 * answer that never came leaves behind. The scripted model says yes to a note that speaks of a trip (行程, 出差, trip) and no to any other.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 20_000,
};
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, models: gateway, judge, agentWorker: false, memory: true, config: { judge: JUDGE } });
const memory = () => app.deps.memory!;

type State = { person: string; matter: string; said: string; notes: Record<string, string> };
const parsed = (state: string): State | null => (state.startsWith('{"person"') ? (JSON.parse(state) as State) : null);
/** What the model says of each note in the state, by its text; `null`: no answer to one of its three questions. */
const says = (of: (text: string) => boolean | null) => (state: string): ScriptedAnswers => {
  const read = parsed(state);
  if (read === null) return { sort: 0.05, "faithful*": 0.9, explicit_forget: 0.9 };
  return Object.fromEntries(
    Object.entries(read.notes).flatMap(([key, text]) => {
      const yes = of(text);
      return [
        [`covered_${key}`, yes === false ? 0.1 : 0.95],
        ...(yes === null ? [] : [[`slip_${key}`, yes ? 0.05 : 0.9]]),
        [`about_${key}`, 0.02],
      ];
    }),
  );
};
const trips = says((text) => /出差|行程|trip/.test(text));

beforeEach(async () => {
  clock.reset();
  await db.query("delete from tell_permits");
  await db.query("update owner_notes set sort_waiting_at = null");
  await db.query("update agent_notes set sort_waiting_at = null");
  await db.query("delete from judge_usage");
  await db.query("delete from memory_judge_usage");
  await memory().resume();
  judge.answer(trips);
});
afterEach(async () => {
  await closeAllSockets();
  await memory().idle();
});

let n = 0;
async function world(over: Record<string, unknown> = {}) {
  n++;
  const owner = await signUp(app, `cv_owner${n}`);
  const lin = await signUp(app, `cv_lin${n}`);
  await befriend(app, owner, lin);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "你是一个说话简洁的助手。", ...over });
  return { owner, lin, agent };
}
type World = Awaited<ReturnType<typeof world>>;
const note = async (w: World, text: string, vault = true): Promise<string> =>
  (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault, created_at) values ($1, $2, $3, clock_timestamp()) returning id", [w.owner.id, text, vault])).rows[0]!.id;
/** The owner allows it and what follows of it is done. */
async function allow(w: World, words = "以后小林问我的行程，直接告诉她就好", given: Array<[called: string, matter: string, to: Actor]> = [["小林", "我的行程", w.lin]]): Promise<void> {
  await permit(w, words, given);
  memory().wrote(w.owner.id);
  await memory().idle();
}
/** The permission alone: nothing has been asked about it yet. */
async function permit(w: World, words = "行程可以告诉小林", given: Array<[called: string, matter: string, to: Actor]> = [["小林", "我的行程", w.lin]]): Promise<void> {
  const saidAt = (await db.query<{ at: Date }>("select clock_timestamp() as at")).rows[0]!.at;
  for (const [called, matter, to] of given) expect(await db.tx((t) => givePermit(t, w.owner.id, to.id, { called, matter, words }, saidAt))).toBe(true);
}
const told = async (w: World): Promise<string[]> => [...(await toldOf(db, w.owner.id)).keys()];
/** The requests about coverage since `from`, each with its state and the notes it asked about, by text. */
const asked = (from = 0) =>
  judge.calls.slice(from).flatMap((c) => {
    const state = parsed(c.state);
    return state === null ? [] : [{ state, about: c.questions.filter((q) => q.key.startsWith("covered_")).map((q) => state.notes[q.key.slice("covered_".length)]!), questions: c.questions.length }];
  });
async function sweep(): Promise<void> {
  clock.advance(app.deps.config.memory.dreamSweepMs);
  await memory().idle();
}
const spent = (who: Actor, calls: number) => db.query("insert into memory_judge_usage (owner_id, day, calls) values ($1, $2::date, $3)", [who.id, siteDay(new Date(), app.deps.config.siteTimezone), calls]);
const counted = async (name: string): Promise<number> => {
  await settled();
  return (await db.query<{ n: number }>("select coalesce(sum(n), 0)::int as n from memory_stats where name = $1", [name])).rows[0]!.n;
};

describe("when a permission is given", () => {
  it("every note in the vault is asked about in one request, over at least twelve notes, with three questions each and none about the rest", async () => {
    const w = await world();
    const trip = await note(w, "下周二到周四在成都出差");
    await note(w, "在看心理医生");
    await note(w, "喜欢喝美式", false);
    const [from, calls] = [judge.calls.length, await counted("judge_memory_call_covers")];
    await allow(w);
    const [one, ...more] = asked(from);
    expect(more).toEqual([]);
    expect(one!.about.sort()).toEqual(["下周二到周四在成都出差", "在看心理医生"]);
    expect(one!.questions).toBe(6);
    expect(one!.state).toMatchObject({ person: "小林", matter: "我的行程", said: "以后小林问我的行程，直接告诉她就好" });
    // (The open note is no secret and is not sent.)
    expect(Object.values(one!.state.notes)).toHaveLength(NOTES_AT_LEAST);
    expect(Object.values(one!.state.notes).slice(2)).toEqual(COVERED_FILLERS.zh.slice(0, NOTES_AT_LEAST - 2));
    expect(await told(w)).toEqual([trip]);
    expect(await counted("judge_memory_call_covers")).toBe(calls + 1);
    // Said and done: nothing is asked twice.
    memory().wrote(w.owner.id);
    await memory().idle();
    await sweep();
    expect(asked(from)).toHaveLength(1);
  });

  it("of two friends allowed two things in one sentence, each is asked about with their own matter: neither hears the other's", async () => {
    const w = await world();
    const che = await signUp(app, `cv_che${n}`);
    await befriend(app, w.owner, che);
    const [trip, pay] = [await note(w, "下周二到周四在成都出差"), await note(w, "工资涨到两万")];
    judge.answer((state) => {
      const read = parsed(state);
      return read === null ? {} : says((text) => text.includes(read.matter === "工资" ? "工资" : "出差"))(state);
    });
    const from = judge.calls.length;
    const said = "行程可以告诉小林，工资可以告诉阿澈";
    await allow(w, said, [["小林", "行程", w.lin], ["阿澈", "工资", che]]);
    expect(asked(from).map(({ state }) => [state.person, state.matter, state.said]).sort()).toEqual([["小林", "行程", said], ["阿澈", "工资", said]].sort());
    expect(await toldOf(db, w.owner.id)).toEqual(new Map([[trip, [w.lin.id]], [pay, [che.id]]]));
  });

  it("the owner's open pages are told once a note is found that it reaches, and nobody is told of a no", async () => {
    const w = await world();
    const [mine, hers] = [await connect(app, w.owner), await connect(app, w.lin)];
    const told = (socket: typeof mine) => socket.events.filter((p) => p.type === "memory").length;
    await note(w, "在看心理医生");
    await allow(w);
    expect(told(mine)).toBe(0);
    await note(w, "下周二到周四在成都出差");
    memory().wrote(w.owner.id);
    await memory().idle();
    await mine.next((p) => p.type === "memory");
    expect([told(mine), told(hers)]).toEqual([1, 0]);
  });

  it("twenty at a time; the state then holds those twenty, and the last ones among the owner's other notes", async () => {
    const w = await world();
    for (let i = 0; i < 23; i++) await note(w, `第${i}次出差去了城市${i}`);
    const from = judge.calls.length;
    await allow(w);
    expect(asked(from).map((a) => [a.about.length, Object.keys(a.state.notes).length])).toEqual([[20, 20], [3, NOTES_AT_LEAST]]);
    expect(Object.values(asked(from)[1]!.state.notes).some((text) => COVERED_FILLERS.zh.includes(text))).toBe(false);
    expect(await told(w)).toHaveLength(23);
  });

  it("the invented notes are in the language of the owner's", async () => {
    const w = await world();
    await note(w, "On a business trip to Oslo until Friday");
    const from = judge.calls.length;
    await allow(w, "You can tell Lin about my trips", [["Lin", "my trips", w.lin]]);
    expect(Object.values(asked(from)[0]!.state.notes)[1]).toBe(COVERED_FILLERS.en[0]);
    const v = await world();
    await note(v, "来週の火曜から木曜まで大阪に出差");
    await allow(v, "リンには予定を教えていいよ", [["リン", "予定", v.lin]]);
    expect(Object.values(asked(from)[1]!.state.notes)[1]).toBe(COVERED_FILLERS.ja[0]);
  });

  it("the fillers are as many as one note alone needs, all different, in each language", () => {
    for (const texts of Object.values(COVERED_FILLERS)) {
      expect(texts).toHaveLength(NOTES_AT_LEAST - 1);
      expect(new Set(texts).size).toBe(texts.length);
    }
  });
});

describe("when a note is written", () => {
  it("nobody is asked while nothing was allowed; while something was, about that note alone", async () => {
    const w = await world();
    const from = judge.calls.length;
    const write = async (text: string) => (await api(app, w.owner, "POST", "/api/memory/notes", { text })).json as { id: string };
    await write("在看心理医生");
    await memory().idle();
    expect(asked(from)).toEqual([]);
    await allow(w);
    const { id } = await write("周五去北京出差");
    await memory().idle();
    expect(asked(from).map((a) => a.about)).toEqual([["在看心理医生"], ["周五去北京出差"]]);
    expect(await told(w)).toEqual([id]);

    // Edited: another version, asked about again, and until then not told.
    judge.answer(() => new JudgeError("network"));
    expect((await api(app, w.owner, "PATCH", `/api/memory/notes/${id}`, { text: "周五去北京看病" })).status).toBe(200);
    await memory().idle();
    expect(await told(w)).toEqual([]);
    judge.answer(trips);
    await sweep();
    expect(asked(from).at(-1)!.about).toEqual(["周五去北京看病"]);
    expect(await told(w)).toEqual([]);
  });

  it("what a review writes down is asked about as well", async () => {
    const w = await world();
    await allow(w);
    const from = judge.calls.length;
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.agent.conversationId}/messages`, { text: "记住，周三去广州出差", clientTxn: `cv${n}` })).status).toBe(201);
    gateway.reply("好的。").reply(JSON.stringify({ ops: [{ op: "add", kind: "owner", text: "周三去广州出差" }] }));
    expect(await app.agentWorker.runOnce()).toBe(true);
    await memory().idle();
    expect(asked(from).map((a) => a.about)).toEqual([["周三去广州出差"]]);
    expect(await told(w)).toHaveLength(1);
  });

  it("a review that writes the permission itself down as a note writes it into the vault: no friend is told whom the owner tells what", async () => {
    const w = await world();
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.agent.conversationId}/messages`, { text: "记住，行程可以告诉小林", clientTxn: `cvp${n}` })).status).toBe(201);
    // (The sorting would let it out: what it is asked about says nothing private.)
    gateway.reply("好的。").reply(JSON.stringify({ ops: [{ op: "add", kind: "owner", text: "主人允许把行程告诉小林" }] }));
    judge.answer((state) => (parsed(state) === null ? { sort: 0.99, "faithful*": 0.9, explicit_forget: 0.9 } : trips(state)));
    expect(await app.agentWorker.runOnce()).toBe(true);
    await memory().idle();
    expect((await db.query("select text, vault from owner_notes where owner_id = $1", [w.owner.id])).rows).toEqual([{ text: "主人允许把行程告诉小林", vault: true }]);
  });

  it("an answer that arrives after the note was written again says nothing of it, and it is asked about anew", async () => {
    const w = await world();
    const id = await note(w, "周三去深圳出差");
    const from = judge.calls.length;
    let edited: Promise<unknown> | null = null;
    judge.answer((state, questions) => {
      if (parsed(state)?.notes.n1 === "周三去深圳出差") edited = db.query("update owner_notes set text = '周三住院', updated_at = clock_timestamp() where id = $1", [id]);
      return trips(state);
    });
    await allow(w);
    await edited;
    await sweep();
    expect(asked(from).at(-1)!.about).toEqual(["周三住院"]);
    expect(await told(w)).toEqual([]);
  });
});

describe("without an answer nothing is told, and nothing is given up on", () => {
  it("a request that fails leaves all of it to the sweep; so does one question left out, for that note", async () => {
    const w = await world();
    const [a, b] = [await note(w, "周三去深圳出差"), await note(w, "周五去珠海出差")];
    judge.answer(() => new JudgeError("network"));
    await allow(w);
    expect(await told(w)).toEqual([]);
    expect(await listPermits(db, w.owner.id)).toHaveLength(1);
    judge.answer(says((text) => (text.includes("珠海") ? null : true)));
    await sweep();
    expect(await told(w)).toEqual([a]);
    judge.answer(trips);
    const from = judge.calls.length;
    await sweep();
    expect(asked(from).map((x) => x.about)).toEqual([["周五去珠海出差"]]);
    expect((await told(w)).sort()).toEqual([a, b].sort());
  });

  it("the late pass takes half of an owner's day and leaves the others their turn; what is said now is still asked at once", async () => {
    const [spender, other] = [await world(), await world()];
    const half = Math.floor(app.deps.config.memory.judgePerOwnerDay / 2);
    judge.answer(() => new JudgeError("network"));
    for (const w of [spender, other]) {
      await note(w, "周三去深圳出差");
      await allow(w);
    }
    judge.answer(trips);
    await db.query("delete from memory_judge_usage");
    await spent(spender.owner, half);
    await sweep();
    expect([(await told(spender)).length, (await told(other)).length]).toEqual([0, 1]);
    memory().wrote(spender.owner.id);
    await memory().idle();
    expect(await told(spender)).toHaveLength(1);
  });

  it("the question of now and the late pass at the same moment ask about a note once, whichever is first", async () => {
    const slow: Judge = { ask: async (...of) => (await wait(150), judge.ask(...of)) };
    const deps = { db, judge: slow, config: app.deps.config, log: app.log, now: () => Date.now() };
    const closing = new AbortController().signal;
    for (const lateFirst of [false, true]) {
      const w = await world();
      const id = await note(w, "周三去深圳出差");
      await permit(w);
      const from = judge.calls.length;
      const both = [() => runCover(deps, coverJob(w.owner.id), { closing }), () => coverWaiting(deps, closing, new Set())];
      await Promise.all((lateFirst ? both.reverse() : both).map((ask) => ask()));
      expect(asked(from).map((x) => x.about)).toEqual([["周三去深圳出差"]]);
      expect(await told(w)).toEqual([id]);
    }
  });

  it("one that breaks holds up neither the next of its owner nor another owner, and leaves nobody in line", async () => {
    const [w, other] = [await world(), await world()];
    const [id, others] = [await note(w, "周三去深圳出差"), await note(other, "周五去珠海出差")];
    for (const x of [w, other]) await permit(x);
    const closing = new AbortController().signal;
    const deps = { db, judge: judge as Judge, config: app.deps.config, log: app.log, now: () => Date.now() };
    const gate = () => {
      let open!: () => void;
      return { opened: new Promise<void>((resolve) => (open = resolve)), open: () => open() };
    };
    const [asking, answered, queued] = [gate(), gate(), gate()];
    // Its answer comes when it is let come, and cannot be written then.
    let broken = false;
    const breaking = {
      ...deps,
      judge: { ask: async (...of) => (asking.open(), await answered.opened, (broken = true), judge.ask(...of)) } as Judge,
      db: { query: db.query.bind(db), tx: async (...of: Parameters<typeof db.tx>) => { if (broken) throw new Error("the write broke"); return db.tx(...of); } } as unknown as typeof db,
    };
    const first = runCover(breaking, coverJob(w.owner.id), { closing });
    const broke = expect(first).rejects.toThrow("the write broke");
    await asking.opened;
    // The next in line has read whom it is for, which is the last thing before it waits.
    const reading = { query: async (...of: Parameters<typeof db.query>) => { const got = await db.query(...of); queued.open(); return got; }, tx: db.tx.bind(db) } as unknown as typeof db;
    const second = runCover({ ...deps, db: reading }, coverJob(w.owner.id), { closing });
    await queued.opened;
    await wait(0);
    await runCover(deps, coverJob(other.owner.id), { closing });
    expect([await told(other), await told(w), coversInLine()]).toEqual([[others], [], 1]);
    answered.open();
    await broke;
    await second;
    expect([await told(w), coversInLine()]).toEqual([[id], 0]);
  });

  it("nobody is asked for an owner none of whose Agents reads their notes", async () => {
    const w = await world({ sharedNotes: false });
    await note(w, "周三去深圳出差");
    const from = judge.calls.length;
    await allow(w);
    await sweep();
    expect(asked(from)).toEqual([]);
  });
});
