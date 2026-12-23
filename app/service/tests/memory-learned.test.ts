import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { FAST, flagHelpers, JUDGE, PERSONA } from "./helpers/memory-flags.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * 最近学到的 (src/memory/learned.ts; docs/design/2026-12-08-knows-you-better.md, T0.1): what an Agent really learned lately, read from
 * the record of changes and the notes — a review's adds and corrections whose note is still there and what the owner typed; never a
 * dream's tidying; gone with its note; its owner's alone; nothing with memory off.
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, models: gateway, judge, agentWorker: false, memory: true, config: { judge: JUDGE } });
const { memory, say } = flagHelpers({ app, db, clock, gateway });

beforeEach(async () => {
  clock.reset();
  judge.calls.splice(0);
  // A duplicate question says no; a sorting question says "keep it in the vault".
  judge.answer((_s, qs): ScriptedAnswers => (qs[0]!.key === "d0" ? { d0: 0.1 } : { sort: 0.05 }));
  await memory().resume();
});
afterEach(async () => {
  await closeAllSockets();
  await memory().idle();
  expect(gateway.pending()).toBe(0);
});

async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: PERSONA });
  return { owner, agent, conv: agent.conversationId as string };
}
type Owned = Awaited<ReturnType<typeof owned>>;
const ops = (...o: unknown[]) => JSON.stringify({ ops: o });
/** The owner asks to remember (a review at once); the Agent answers, then the review answers `answer`. */
async function sayAndReview(w: Owned, text: string, answer: string): Promise<void> {
  await say(w.owner, w.conv, text);
  gateway.reply("好的。").reply(answer);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await memory().idle();
}
type Item = { kind: string; noteId: string; text: string; updatedAt: string; how: string; changeId: string | null; at: string; vault: boolean };
const learned = async (w: Owned) => (await api(app, w.owner, "GET", `/api/agents/${w.agent.id}/learned`)).json as { items: Item[]; week: number; keepDays: number };

describe("最近学到的", () => {
  it("a review's add is learned, with the change its undo takes back; undone, it is gone and the week's count goes down", async () => {
    const w = await owned("lrn_add");
    expect(await learned(w)).toEqual({ items: [], week: 0, keepDays: 30 });
    await sayAndReview(w, "记住我不吃香菜", ops({ op: "add", kind: "owner", text: "不吃香菜" }, { op: "add", kind: "self", text: "回答要短" }));
    const got = await learned(w);
    expect(got.week).toBe(2);
    expect(got.items.map((i) => [i.kind, i.text, i.how]).sort()).toEqual([["owner", "不吃香菜", "add"], ["self", "回答要短", "add"]]);
    const changeId = got.items[0]!.changeId!;
    expect(got.items.every((i) => i.changeId === changeId)).toBe(true);
    expect((await api(app, w.owner, "POST", `/api/agents/${w.agent.id}/memory/changes/${changeId}/undo`)).status).toBe(200);
    expect(await learned(w)).toEqual({ items: [], week: 0, keepDays: 30 });
  });

  it("a note that is forgotten is gone from the list, and the count is one less", async () => {
    const w = await owned("lrn_del");
    await sayAndReview(w, "记住我住在杭州", ops({ op: "add", kind: "owner", text: "住在杭州" }, { op: "add", kind: "owner", text: "养了一只猫" }));
    const before = await learned(w);
    expect(before.week).toBe(2);
    const cat = before.items.find((i) => i.text === "养了一只猫")!;
    // Forgotten from this list too, a note is held to the version that is shown.
    const forget = async (updatedAt: string) => (await api(app, w.owner, "DELETE", `/api/memory/notes/${cat.noteId}`, { updatedAt })).status;
    expect(await forget(new Date(Date.parse(cat.updatedAt) - 1).toISOString())).toBe(409);
    expect(await forget(cat.updatedAt)).toBe(200);
    const after = await learned(w);
    expect(after.items.map((i) => i.text)).toEqual(["住在杭州"]);
    expect(after.week).toBe(1);
  });

  it("what a dream did is never learned, nor a review's merge or lock, nor an undone or pending change, nor confirmed hearsay; a correction and what the owner typed are", async () => {
    const w = await owned("lrn_dream");
    const note = async (text: string, origin = "review", created = "now()") =>
      (await db.query<{ id: string }>(`insert into owner_notes (owner_id, text, origin, created_at) values ($1, $2, $3, ${created}) returning id`, [w.owner.id, text, origin])).rows[0]!.id;
    const change = async (phase: string, status: string, stored: unknown[], at = "now()") =>
      (await db.query<{ id: string }>(
        `insert into memory_changes (owner_id, agent_id, conversation_id, status, ops, phase, created_at) values ($1, $2, $3, $4, $5::jsonb, $6, ${at}) returning id`,
        [w.owner.id, w.agent.id, w.conv, status, JSON.stringify(stored), phase],
      )).rows[0]!.id;
    const [dreamt, split, merged, locked, undone, pending, heard, old] = [await note("梦里改写的"), await note("梦里拆出的"), await note("小憩合并的"), await note("小憩上锁的"), await note("撤销了的"), await note("还在等的"), await note("听说后确认的", "hearsay"), await note("两个月前记的", "review", "now() - interval '60 days'")];
    await change("dream", "applied", [{ op: "replace", kind: "owner", noteId: dreamt }, { op: "split", kind: "owner", noteId: split }, { op: "merge", kind: "owner", noteId: merged }]);
    await change("rest", "applied", [{ op: "merge", kind: "owner", noteId: merged }, { op: "lock", kind: "owner", noteId: locked }]);
    await change("rest", "undone", [{ op: "add", kind: "owner", noteId: undone }]);
    await change("rest", "pending", [{ op: "add", kind: "owner", noteId: null }, { op: "replace", kind: "owner", noteId: pending }]);
    // A change older than the days the record is kept (the sweep has not run yet): not shown.
    await change("rest", "applied", [{ op: "add", kind: "owner", noteId: old }], "now() - interval '31 days'");
    void heard;
    expect(await learned(w)).toEqual({ items: [], week: 0, keepDays: 30 });

    // A correction of an older note this week is learned, but is no new note of the week; what the owner typed is.
    const corrected = await change("rest", "applied", [{ op: "replace", kind: "owner", noteId: old }]);
    const typed = (await api(app, w.owner, "POST", `/api/agents/${w.agent.id}/memory/notes`, { text: "叫我老周", vault: true })).json as { id: string };
    const got = await learned(w);
    expect(got.items.map((i) => [i.kind, i.noteId, i.how, i.changeId]).sort()).toEqual([["owner", old, "replace", corrected], ["self", typed.id, "manual", null]].sort());
    expect(got.week).toBe(1);
  });

  it("a learned note whose words the owner rewrote by hand is what they typed, from then on and with nothing to undo, also when a dream tidies it after; one they only moved, or a dream only tidied, is still learned; a review's correction after that is learned again", async () => {
    const w = await owned("lrn_hand");
    await sayAndReview(w, "记住我周五交稿", ops({ op: "add", kind: "owner", text: "周五要交稿" }, { op: "add", kind: "owner", text: "养了一只猫" }, { op: "add", kind: "owner", text: "住在杭州" }));
    await db.query("update memory_changes set created_at = created_at - interval '1 day' where owner_id = $1", [w.owner.id]);
    const before = await learned(w);
    const id = (text: string) => before.items.find((i) => i.text === text)!.noteId;
    const [due, cat, home] = [id("周五要交稿"), id("养了一只猫"), id("住在杭州")];
    const change = before.items[0]!.changeId;
    const patch = async (noteId: string, body: object) => (await api(app, w.owner, "PATCH", `/api/memory/notes/${noteId}`, body)).json as { updatedAt: string };
    /** A change on record that rewrites the note, by a dream or a review, as they write one. */
    const rewrite = async (phase: string, noteId: string, was: string, now: string) => {
      await db.query("update owner_notes set text = $2, updated_at = clock_timestamp() where id = $1", [noteId, now]);
      return (await db.query<{ id: string }>(
        "insert into memory_changes (owner_id, agent_id, conversation_id, status, ops, phase) values ($1, $2, $3, 'applied', $4::jsonb, $5) returning id",
        [w.owner.id, w.agent.id, w.conv, JSON.stringify([{ op: "replace", kind: "owner", noteId, before: was, after: now }]), phase],
      )).rows[0]!.id;
    };
    const item = async (noteId: string) => (await learned(w)).items.find((i) => i.noteId === noteId)!;

    const edited = await patch(due, { text: "周六要交稿" });
    expect(await item(due)).toMatchObject({ text: "周六要交稿", how: "manual", changeId: null, at: edited.updatedAt });
    await patch(cat, { vault: false });
    expect(await item(cat)).toMatchObject({ how: "add", changeId: change });
    await rewrite("dream", home, "住在杭州", "住在杭州西湖边");
    expect(await item(home)).toMatchObject({ text: "住在杭州西湖边", how: "add", changeId: change });
    await rewrite("dream", due, "周六要交稿", "每周六要交稿");
    expect(await item(due)).toMatchObject({ text: "每周六要交稿", how: "manual", changeId: null });
    const corrected = await rewrite("rest", due, "每周六要交稿", "每周日要交稿");
    expect(await item(due)).toMatchObject({ text: "每周日要交稿", how: "replace", changeId: corrected });
    // How many are new this week goes by when each note was first written, whoever wrote what since.
    expect((await learned(w)).week).toBe(3);
  });

  it("is its owner's alone (anyone else: 404), and says nothing with memory off or without the shared notes", async () => {
    const w = await owned("lrn_own");
    const other = await signUp(app, "lrn_other");
    await sayAndReview(w, "记住我对花生过敏", ops({ op: "add", kind: "owner", text: "对花生过敏" }));
    expect((await learned(w)).week).toBe(1);
    expect((await api(app, other, "GET", `/api/agents/${w.agent.id}/learned`)).status).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/agents/${w.agent.id}/learned` })).statusCode).toBe(401);
    // Not using the shared notes: the owner's room is not this Agent's to show.
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { sharedNotes: false })).status).toBe(200);
    expect((await learned(w)).items).toEqual([]);
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { sharedNotes: true, memory: false })).status).toBe(200);
    expect(await learned(w)).toEqual({ items: [], week: 0, keepDays: 30 });
    // The note itself stays, as switching memory off leaves it.
    expect((await db.query("select 1 from owner_notes where owner_id = $1", [w.owner.id])).rowCount).toBe(1);
  });
});
