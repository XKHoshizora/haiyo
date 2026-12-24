import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lockAccount, siteDay } from "../src/accounts/store.ts";
import type { Tx } from "../src/db.ts";
import { JudgeError } from "../src/judge/client.ts";
import { proposeUnlocks } from "../src/memory/apply.ts";
import { newDreamState, runDreamJob } from "../src/memory/dream.ts";
import { settled } from "../src/memory/stats.ts";
import { notesFor, setNewNotes } from "../src/memory/store.ts";
import { lockRoom } from "../src/memory/write.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { loseKey } from "./helpers/unopened.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * A note nobody could judge is not a note judged private (src/memory/waiting.ts; README "A note nobody could judge"). While the judgement
 * model gives no answer a new note goes into the vault, as always; once it answers again the note is judged, once, by the sweep, and one
 * that may be shared leaves the vault with nobody asked or told. Everything runs on the harness's test clock and a scripted judge.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 20_000,
};
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: SITE_ENV, models: gateway, judge, agentWorker: false, memory: true, config: { judge: JUDGE } });

const MIN = 60_000;
const memory = () => app.deps.memory!;
const away = () => new JudgeError("network");
/** Every question about a sorting is answered `p`; everything else a review asks, as it needs. */
const answers = (p: number) => (): ScriptedAnswers => ({ sort: p, "faithful*": 0.9, explicit_forget: 0.9 });

beforeEach(async () => {
  clock.reset();
  // (A file's database is shared by its tests: what an earlier one left waiting is not this one's.)
  await db.query("update owner_notes set sort_waiting_at = null");
  await db.query("update agent_notes set sort_waiting_at = null");
  await db.query("delete from judge_usage");
  await db.query("delete from memory_judge_usage");
  await memory().resume();
  judge.answer(away);
});
afterEach(async () => {
  await closeAllSockets();
  await memory().idle();
  expect(gateway.pending()).toBe(0);
});

/** The sweep's timer fires, and all it does is done. */
async function sweep(): Promise<void> {
  clock.advance(app.deps.config.memory.dreamSweepMs);
  await memory().idle();
}
/** One sweep by itself, on a clock and a stop of the test's own. */
const sweepWith = (over: { now?: () => number; closing?: AbortSignal }) =>
  runDreamJob(
    { db, config: app.deps.config, models: gateway, judge, log: app.log, inFlight: new Set<string>(), conversations: app.deps.conversations, now: over.now ?? (() => clock.now()) },
    { kind: "sweep", agentId: "sweep", conversationId: "sweep" },
    { closing: over.closing ?? new AbortController().signal, attempted: () => {}, dream: newDreamState(), enqueue: () => {} },
  );
/** The texts the judgement was asked to sort since `from` calls, in order. */
const sorted = (from = 0): string[] => judge.calls.slice(from).filter((c) => c.questions[0]!.key === "sort").map((c) => c.state.replace(/^笔记：/, ""));

let names = 0;
async function world(over: Record<string, unknown> = {}) {
  const owner = await signUp(app, `waits${++names}`);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "你是一个说话简洁的助手。", ...over });
  return { owner, agent, conv: agent.conversationId as string };
}
type World = Awaited<ReturnType<typeof world>>;
type Room = "owner" | "self";
const urlOf = (w: World, room: Room) => (room === "owner" ? "/api/memory/notes" : `/api/agents/${w.agent.id}/memory/notes`);
/** The owner writes a note and says nothing of the vault (`body` may). */
async function write(w: World, text: string, room: Room = "owner", body: Record<string, unknown> = {}): Promise<{ id: string } & Record<string, unknown>> {
  const made = await api(app, w.owner, "POST", urlOf(w, room), { text, ...body });
  expect(made.status).toBe(201);
  return made.json;
}
const patch = async (w: World, id: string, body: Record<string, unknown>, room: Room = "owner") => expect((await api(app, w.owner, "PATCH", `${urlOf(w, room)}/${id}`, body)).status).toBe(200);
const row = async (id: string, table = "owner_notes") =>
  (await db.query(`select text, vault, vault_by, unsure, seen_at, updated_at::text as updated, coalesce(sort_waiting_at = updated_at, false) as waiting from ${table} where id = $1`, [id])).rows[0];
const changes = async (who: Actor) => (await db.query("select id, status, ops from memory_changes where owner_id = $1 order by created_at", [who.id])).rows;
const messages = async (w: World) => (await db.query<{ n: number }>("select count(*)::int as n from messages where conversation_id = $1", [w.conv])).rows[0]!.n;
const counted = async (name: string): Promise<number> => {
  await settled();
  return (await db.query<{ n: number }>("select coalesce(sum(n), 0)::int as n from memory_stats where name = $1", [name])).rows[0]!.n;
};
/** `who` has already made `calls` memory judgements today. */
const spent = (who: Actor, calls: number) => db.query("insert into memory_judge_usage (owner_id, day, calls) values ($1, $2::date, $3)", [who.id, siteDay(new Date(), app.deps.config.siteTimezone), calls]);

let txn = 0;
/** The owner says something that asks for a review at once; the Agent answers, then the review does (`ops`). */
async function review(w: World, text: string, ...ops: unknown[]): Promise<void> {
  expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages`, { text, clientTxn: `wait${++txn}` })).status).toBe(201);
  gateway.reply("好的。").reply(JSON.stringify({ ops }));
  expect(await app.agentWorker.runOnce()).toBe(true);
  await memory().idle();
}

describe("while the judgement is away", () => {
  it("a new note goes into the vault as before, and the owner's page says nothing more of it", async () => {
    const w = await world();
    const note = await write(w, "喜欢喝美式");
    judge.answer(answers(0.1));
    const secret = await write(w, "在看心理医生");
    expect(Object.keys(note).sort()).toEqual(Object.keys(secret).sort());
    expect(note).toMatchObject({ vault: true, unsure: false });
    expect([(await row(note.id)).waiting, (await row(secret.id)).waiting]).toEqual([true, false]);
    // Where every reader looks, it is a note in the vault: a group is not shown it.
    const them = { id: w.agent.id as string, ownerId: w.owner.id, memory: true, sharedNotes: true };
    const where = { conversationId: await group(app, w.owner, "读书会", [(await world()).owner, (await world()).owner]), group: true };
    expect((await notesFor(db, them, where)).owner).toEqual([]);
  });

  it("a sweep asks about one and no more, whatever waits; none is given up on", async () => {
    const [a, b] = [await world(), await world()];
    const notes = [await write(a, "喜欢喝美式"), await write(b, "喜欢爬山"), await write(b, "早上八点起床")];
    const before = judge.calls.length;
    await sweep();
    expect(sorted(before)).toEqual(["喜欢喝美式"]);
    // The next one tries another: it is not always the same owner who pays for finding out.
    await sweep();
    expect(sorted(before)).toEqual(["喜欢喝美式", "喜欢爬山"]);
    for (const n of notes) expect(await row(n.id)).toMatchObject({ vault: true, waiting: true });
  });
});

describe("once it answers again", () => {
  it("one that may be shared leaves the vault by itself: no change, no notice, and it is the same version of the note; it is not asked about again", async () => {
    const w = await world();
    const note = await write(w, "喜欢喝美式");
    const [was, said] = [await row(note.id), await messages(w)];
    judge.answer(answers(0.9));
    const opened = await counted("sort_late_opened");
    await sweep();
    expect(await row(note.id)).toEqual({ ...was, vault: false, waiting: false });
    expect(await changes(w.owner)).toEqual([]);
    expect(await messages(w)).toBe(said);
    expect(await counted("sort_late_opened")).toBe(opened + 1);
    const before = judge.calls.length;
    await sweep();
    expect(judge.calls).toHaveLength(before);
  });

  it("one judged private stays, and one judged unsure stays and says so; neither is asked about again", async () => {
    const w = await world();
    const [secret, doubtful] = [await write(w, "在看心理医生"), await write(w, "周末常去图书馆")];
    judge.answer((state) => ({ sort: state.includes("医生") ? 0.05 : 0.5 }));
    const kept = await counted("sort_late_kept");
    await sweep();
    expect(await row(secret.id)).toMatchObject({ vault: true, vault_by: "auto", unsure: false, waiting: false });
    expect(await row(doubtful.id)).toMatchObject({ vault: true, vault_by: "auto", unsure: true, waiting: false });
    expect(await counted("sort_late_kept")).toBe(kept + 2);
    judge.answer(answers(0.99));
    const before = judge.calls.length;
    await sweep();
    expect(judge.calls).toHaveLength(before);
  });

  it("one whose words did not open is not asked about, and waits on until they do", async () => {
    const w = await world();
    const note = await write(w, "在看心理医生");
    const back = await loseKey(db, "owner_notes.text", "id = $1", [note.id]);
    // (Of the sentence that stands for the words the judgement would say that anybody may read it.)
    judge.answer((state) => ({ sort: state.includes("医生") ? 0.05 : 0.95 }));
    const before = judge.calls.length;
    await sweep();
    expect(judge.calls).toHaveLength(before);
    expect(await row(note.id)).toMatchObject({ vault: true, waiting: true });
    await back();
    await sweep();
    expect(sorted(before)).toEqual(["在看心理医生"]);
    expect(await row(note.id)).toMatchObject({ vault: true, waiting: false });
  });

  it("the oldest comes first, whoever's it is, an Agent's own notes among them, each asked its own question", async () => {
    const [a, b] = [await world(), await world()];
    await write(a, "喜欢喝美式");
    const own = await write(b, "回答要简短", "self");
    await write(a, "早上八点起床");
    judge.answer(answers(0.9));
    const before = judge.calls.length;
    await sweep();
    expect(sorted(before)).toEqual(["喜欢喝美式", "回答要简短", "早上八点起床"]);
    const asked = judge.calls.slice(before).map((c) => c.questions[0]!.instructions);
    expect([asked[0] === asked[2], asked[0] === asked[1]]).toEqual([true, false]);
    expect(await row(own.id, "agent_notes")).toMatchObject({ vault: false, waiting: false });
  });

  it("one request that fails does not hold the others up: it goes behind them", async () => {
    const w = await world();
    const [stuck, tea, walk] = [await write(w, "坏掉的一条"), await write(w, "喜欢喝茶"), await write(w, "喜欢散步")];
    judge.answer((state) => (state.includes("坏掉") ? new JudgeError("status") : { sort: 0.9 }));
    await sweep();
    expect(await row(tea.id)).toMatchObject({ vault: true, waiting: true });
    const before = judge.calls.length;
    await sweep();
    expect(sorted(before)).toEqual(["喜欢喝茶", "喜欢散步", "坏掉的一条"]);
    for (const n of [tea, walk]) expect(await row(n.id)).toMatchObject({ vault: false, waiting: false });
    expect(await row(stuck.id)).toMatchObject({ vault: true, waiting: true });
    judge.answer(answers(0.9));
    await sweep();
    expect(await row(stuck.id)).toMatchObject({ vault: false, waiting: false });
  });

  it("half of an owner's judgements of the day are left for what is new: past it theirs wait for the next day, and the others' do not", async () => {
    const [a, b] = [await world(), await world()];
    const [first, second] = [await write(a, "喜欢喝美式"), await write(b, "喜欢爬山")];
    await db.query("delete from memory_judge_usage");
    await spent(a.owner, app.deps.config.memory.judgePerOwnerDay / 2);
    judge.answer(answers(0.9));
    await sweep();
    expect(await row(first.id)).toMatchObject({ vault: true, waiting: true });
    expect(await row(second.id)).toMatchObject({ vault: false, waiting: false });
    await db.query("update memory_judge_usage set day = day - 1");
    await sweep();
    expect(await row(first.id)).toMatchObject({ vault: false, waiting: false });
  });

  it("half of memory's share of the site's day is left too: past it nobody is asked about", async () => {
    const [w, other] = [await world(), await world()];
    const note = await write(w, "喜欢喝美式");
    await spent(other.owner, (app.deps.config.memory.judgeShare * JUDGE.dailyLimit) / 2);
    judge.answer(answers(0.9));
    const before = judge.calls.length;
    await sweep();
    expect(judge.calls).toHaveLength(before);
    expect(await row(note.id)).toMatchObject({ vault: true, waiting: true });
  });

  it("the service stopping ends it: nothing more is asked", async () => {
    const w = await world();
    const [one, two] = [await write(w, "喜欢喝美式"), await write(w, "喜欢爬山")];
    const stop = new AbortController();
    judge.answer(() => {
      stop.abort();
      return { sort: 0.9 };
    });
    const before = judge.calls.length;
    await sweepWith({ closing: stop.signal });
    expect(judge.calls).toHaveLength(before + 1);
    // (What was answered is kept: it is paid for.)
    expect([(await row(one.id)).vault, (await row(two.id)).vault]).toEqual([false, true]);
  });

  it("a pass that has taken as long as there is between two sweeps ends, and the next one goes on where it stopped", async () => {
    const w = await world();
    const notes = [await write(w, "喜欢喝美式"), await write(w, "喜欢爬山"), await write(w, "喜欢散步")];
    let taken = 0;
    judge.answer(() => {
      taken += app.deps.config.memory.dreamSweepMs / 2;
      return { sort: 0.9 };
    });
    const before = judge.calls.length;
    await sweepWith({ now: () => clock.now() + taken });
    expect(sorted(before)).toEqual(["喜欢喝美式", "喜欢爬山"]);
    await sweep();
    expect(sorted(before)).toEqual(["喜欢喝美式", "喜欢爬山", "喜欢散步"]);
    for (const n of notes) expect(await row(n.id)).toMatchObject({ vault: false, waiting: false });
  });
});

describe("what never leaves the vault by itself", () => {
  it("a note the owner put there, or locked by hand, or has edited since; nothing is asked about any of them", async () => {
    const w = await world();
    const placed = await write(w, "自己放进去的", "owner", { vault: true });
    const locked = await write(w, "后来自己锁的");
    await patch(w, locked.id, { vault: true });
    const edited = await write(w, "后来自己改的");
    await patch(w, edited.id, { text: "后来自己改过的" });
    judge.answer(answers(0.99));
    const before = judge.calls.length;
    await sweep();
    expect(judge.calls).toHaveLength(before);
    for (const n of [placed, locked, edited]) expect(await row(n.id)).toMatchObject({ vault: true, waiting: false });
  });

  it("a note from before the mark, and one the version of the service before this one has written to since", async () => {
    const w = await world();
    const { rows } = await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault, vault_by) values ($1, '从前的一条', true, 'auto') returning id", [w.owner.id]);
    const written = await write(w, "喜欢喝美式");
    // What that version's every write of a note is: it knows nothing of the mark and leaves it where it was.
    await db.query("update owner_notes set text = '旧版本改过的', updated_at = clock_timestamp() where id = $1", [written.id]);
    judge.answer(answers(0.99));
    const before = judge.calls.length;
    await sweep();
    expect(judge.calls).toHaveLength(before);
    for (const id of [rows[0]!.id, written.id]) expect((await row(id)).vault).toBe(true);
  });

  it("a note written while everything new goes into the vault; one that waited when the owner chose that waits on until they choose otherwise", async () => {
    const w = await world();
    const waits = await write(w, "喜欢喝美式");
    expect((await api(app, w.owner, "PATCH", "/api/me", { newNotes: "vault" })).status).toBe(200);
    const chosen = await write(w, "喜欢爬山");
    judge.answer(answers(0.99));
    await sweep();
    expect([(await row(waits.id)).vault, (await row(chosen.id)).vault]).toEqual([true, true]);
    expect((await api(app, w.owner, "PATCH", "/api/me", { newNotes: "auto" })).status).toBe(200);
    await sweep();
    expect([(await row(waits.id)).vault, (await row(chosen.id)).vault]).toEqual([false, true]);
  });

  it("a note the owner was asked to take out, while the card waits; when they say no it stays for good", async () => {
    const w = await world();
    const note = await write(w, "不吃香菜");
    await review(w, "记住，不吃香菜那条可以公开了", { op: "unlock", ref: "n1" });
    const [card] = await changes(w.owner);
    expect(card).toMatchObject({ status: "pending" });
    judge.answer(answers(0.99));
    await sweep();
    expect(await row(note.id)).toMatchObject({ vault: true, waiting: true });
    expect((await api(app, w.owner, "POST", `/api/agents/${w.agent.id}/memory/changes/${card.id}/discard`)).status).toBe(200);
    await sweep();
    expect(await row(note.id)).toMatchObject({ vault: true, waiting: false });
  });
});

describe("what the owner is asked or decides while the pass is under way", () => {
  it.each<[string, (t: Tx, w: World, id: string) => Promise<unknown>]>([
    ["a card asks them to take the note out", (t, w, id) => proposeUnlocks(t, { ownerId: w.owner.id, agentId: w.agent.id as string }, w.conv, [{ kind: "owner", id }])],
    [
      // As PATCH /api/me takes the locks.
      "they choose the vault for all their new notes",
      async (t, w) => {
        await lockAccount(t, w.owner.id);
        await lockRoom(t, { kind: "owner", ownerId: w.owner.id });
        await setNewNotes(t, w.owner.id, "vault");
      },
    ],
  ])("%s just as its judgement comes: it is theirs to say, and the note stays", async (_what, decide) => {
    const w = await world();
    const note = await write(w, "不吃香菜");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let made!: () => void;
    const written = new Promise<void>((r) => (made = r));
    const deciding = db.tx(async (t) => {
      await decide(t, w, note.id);
      made();
      await held;
    });
    await written;
    judge.answer(answers(0.99));
    const before = judge.calls.length;
    // The pass does not see it yet; it asks, and waits for the room to write what came.
    const passing = sweep();
    await expect.poll(() => judge.calls.length, { timeout: 10_000 }).toBe(before + 1);
    release();
    await deciding;
    await passing;
    expect(await row(note.id)).toMatchObject({ vault: true, waiting: true });
  });
});

describe("who is asked about", () => {
  it("an owner with no Agent that remembers has nothing judged until one does", async () => {
    const w = await world();
    const note = await write(w, "喜欢喝美式");
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { memory: false })).status).toBe(200);
    judge.answer(answers(0.9));
    const before = judge.calls.length;
    await sweep();
    expect(judge.calls).toHaveLength(before);
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { memory: true })).status).toBe(200);
    await sweep();
    expect(await row(note.id)).toMatchObject({ vault: false, waiting: false });
  });

  it("the owner's edit of an open note that nobody could judge puts it in the vault to wait, and a later judgement lets it out", async () => {
    const w = await world();
    judge.answer(answers(0.9));
    const note = await write(w, "喜欢喝美式");
    judge.answer(away);
    await patch(w, note.id, { text: "喜欢喝拿铁" });
    expect(await row(note.id)).toMatchObject({ vault: true, waiting: true });
    judge.answer(answers(0.9));
    await sweep();
    expect(await row(note.id)).toMatchObject({ text: "喜欢喝拿铁", vault: false, waiting: false });
  });
});

describe("a review's note", () => {
  it("waits as the owner's does; once it has left the vault the change that made it is still undone", async () => {
    const w = await world();
    await review(w, "记住我喜欢喝美式", { op: "add", kind: "owner", text: "喜欢喝美式" });
    const { rows } = await db.query<{ id: string }>("select id from owner_notes where owner_id = $1", [w.owner.id]);
    expect(await row(rows[0]!.id)).toMatchObject({ vault: true, waiting: true });
    judge.answer(answers(0.9));
    await sweep();
    expect(await row(rows[0]!.id)).toMatchObject({ vault: false, waiting: false });
    const [change] = await changes(w.owner);
    const undone = await api(app, w.owner, "POST", `/api/agents/${w.agent.id}/memory/changes/${change.id}/undo`);
    expect(undone.json).toEqual({ status: "undone" });
    expect((await db.query("select 1 from owner_notes where owner_id = $1", [w.owner.id])).rowCount).toBe(0);
  });
});
