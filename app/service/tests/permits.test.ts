import { describe, expect, it } from "vitest";
import { applyDream, applyOps, undoChange, type DreamOp } from "../src/memory/apply.ts";
import { coveredSql, endPermit, givePermit, listPermits, toldOf, unaskedOf, writeCoverage } from "../src/memory/permits.ts";
import type { Op } from "../src/memory/ops.ts";
import { notForOthersAt } from "../src/memory/review.ts";
import type { NoteKind, Rooms } from "../src/memory/store.ts";
import { keepFromOthers, lockRoom, updateNote } from "../src/memory/write.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { saying } from "./helpers/holding.ts";

/**
 * Who may be told what (src/memory/permits.ts; docs/design/2026-12-23-who-may-be-told.md): which of the owner's notes in the vault a friend
 * may be told, as one SQL expression says it. What the judgement model would say is written here by hand (`judged`).
 */
const { app, db } = useApp({ env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, agentWorker: false });
const ROOMS: Rooms = { owner: 2000, self: 3000, hearsay: 2000 };

let n = 0;
async function world() {
  n++;
  const owner = await signUp(app, `pm_owner${n}`);
  const lin = await signUp(app, `pm_lin${n}`);
  await befriend(app, owner, lin);
  const agent = await mustCreateAgent(app, owner);
  return { n, owner, lin, agentId: agent.id as string, conv: agent.conversationId as string };
}
type World = Awaited<ReturnType<typeof world>>;
const room = (w: World) => ({ kind: "owner" as const, ownerId: w.owner.id });

async function note(w: World, text: string, vault = true): Promise<string> {
  return (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault) values ($1, $2, $3) returning id", [w.owner.id, text, vault])).rows[0]!.id;
}
/** The time as the database has it: what a line of the owner's is stamped with, and a friendship. */
const now = async (): Promise<Date> => (await db.query<{ at: Date }>("select clock_timestamp() as at")).rows[0]!.at;
/** The owner says now (`words`) that `to` may be told of `matter`, and it is kept; its id. */
async function allow(w: World, words: string, matter = words, to: Actor = w.lin): Promise<string> {
  const saidAt = await now();
  expect(await db.tx((t) => givePermit(t, w.owner.id, to.id, { called: "小林", matter, words }, saidAt))).toBe(true);
  return (await saying(db, matter, "select id, matter as words from tell_permits where owner_id = $1 and person_id = $2", [w.owner.id, to.id]))[0]!;
}
const version = async (id: string) => (await db.query<{ v: string }>("select updated_at::text as v from owner_notes where id = $1", [id])).rows[0]!.v;
/** The judgement says of these notes, as they are written now, that the permission reaches them. */
async function judged(w: World, permitId: string, ids: string[], covers = true): Promise<void> {
  const notes = await Promise.all(ids.map(async (noteId) => ({ noteId, version: await version(noteId), covers })));
  await db.tx((t) => writeCoverage(t, w.owner.id, permitId, notes));
}
const covered = async (id: string, to: string): Promise<boolean> =>
  (await db.query<{ yes: boolean }>(`select ${coveredSql("n", "$2::uuid")} as yes from owner_notes n where n.id = $1`, [id, to])).rows[0]!.yes;
const SAID = "以后小林问我的行程，直接告诉她就好";
/** A note 小林 may be told of. */
async function told(w: World, text = "下周二到周四在成都出差"): Promise<{ id: string; permit: string }> {
  const id = await note(w, text);
  const permit = await allow(w, SAID, "行程");
  await judged(w, permit, [id]);
  expect(await covered(id, w.lin.id)).toBe(true);
  return { id, permit };
}
const kept = async (id: string) => (await db.query<{ kept: string | null }>("select kept_at::text as kept from owner_notes where id = $1", [id])).rows[0]?.kept ?? null;
const who = (w: World) => ({ ownerId: w.owner.id, agentId: w.agentId, sharedNotes: true, kinds: new Set<NoteKind>(["owner", "self"]) });
/** A dream's change of the owner's notes `ids` (`n1`…). */
async function dream(w: World, op: DreamOp, ids: string[]) {
  const read = new Map<string, string>();
  for (const id of ids) read.set(id, (await db.query<{ v: string }>(`select to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as v from owner_notes where id = $1`, [id])).rows[0]!.v);
  const refs = new Map(ids.map((id, i) => [`n${i + 1}`, { kind: "owner" as const, id }]));
  const done = await db.tx((t) => applyDream(t, who(w), [op], refs, { conversationId: w.conv, status: "applied", vaults: new Map(), checked: new Set([0]), read, resorted: new Map(), rooms: ROOMS }));
  return done!;
}
const undo = (w: World, changeId: string) => db.tx((t) => undoChange(t, w.owner.id, changeId, ROOMS));

describe("whom a note may be told to", () => {
  it("the person it was allowed for, and nobody else", async () => {
    const w = await world();
    const { id } = await told(w);
    const che = await signUp(app, `pm_che${w.n}`);
    await befriend(app, w.owner, che);
    expect(await covered(id, che.id)).toBe(false);
    expect(await toldOf(db, w.owner.id)).toEqual(new Map([[id, [w.lin.id]]]));
    // Another note of the same owner nobody judged, or judged outside what was said.
    const other = await note(w, "在看心理医生");
    expect(await covered(other, w.lin.id)).toBe(false);
    await judged(w, (await listPermits(db, w.owner.id))[0]!.id, [other], false);
    expect(await covered(other, w.lin.id)).toBe(false);
  });

  it("only as it was written when it was judged: an edit, whoever makes it, ends it", async () => {
    const w = await world();
    const { id, permit } = await told(w);
    const old = await version(id);
    expect((await api(app, w.owner, "PATCH", `/api/memory/notes/${id}`, { text: "下周二到周四在成都，约了心理咨询" })).status).toBe(200);
    expect(await covered(id, w.lin.id)).toBe(false);
    // The answer about what it said before arrives now: it is about a note that is no longer there.
    await db.tx((t) => writeCoverage(t, w.owner.id, permit, [{ noteId: id, version: old, covers: true }]));
    expect(await covered(id, w.lin.id)).toBe(false);
    expect((await unaskedOf(db, w.owner.id)).map((u) => [u.permitId, u.noteId])).toEqual([[permit, id]]);
  });

  it("no longer once they are not friends, and becoming friends again brings nothing back until the owner says it again", async () => {
    const w = await world();
    const { id } = await told(w);
    expect((await api(app, w.owner, "DELETE", `/api/friends/${w.lin.id}`)).status).toBeLessThan(300);
    expect(await covered(id, w.lin.id)).toBe(false);
    expect(await listPermits(db, w.owner.id)).toEqual([]);
    const saidAt = await now();
    expect(await db.tx((t) => givePermit(t, w.owner.id, w.lin.id, { called: "小林", matter: "行程", words: "行程可以告诉小林" }, saidAt))).toBe(false);
    await befriend(app, w.owner, w.lin);
    expect(await covered(id, w.lin.id)).toBe(false);
    expect(await listPermits(db, w.owner.id)).toEqual([]);
    expect(await toldOf(db, w.owner.id)).toEqual(new Map());
    // Said again in the same words it is the same permission, and what was judged of it holds.
    await allow(w, SAID, "行程");
    expect(await covered(id, w.lin.id)).toBe(true);
    expect(await listPermits(db, w.owner.id)).toHaveLength(1);
  });

  it("no longer once the permission is ended, or either of the two is gone", async () => {
    const w = await world();
    const { id, permit } = await told(w);
    expect(await db.tx((t) => endPermit(t, w.lin.id, permit))).toBe(false);
    expect(await db.tx((t) => endPermit(t, w.owner.id, permit))).toBe(true);
    expect(await covered(id, w.lin.id)).toBe(false);
    expect((await db.query("select 1 from permit_notes where note_id = $1", [id])).rowCount).toBe(0);
  });

  it("a name says nothing: a stranger who takes hers gains nothing, and her own new one changes nothing", async () => {
    const w = await world();
    const { id } = await told(w);
    const stranger = await signUp(app, `pm_other${w.n}`);
    await db.query("update principals set display_name = '小林' where id = $1", [stranger.id]);
    await db.query("update principals set display_name = '林林' where id = $1", [w.lin.id]);
    expect([await covered(id, stranger.id), await covered(id, w.lin.id)]).toEqual([false, true]);
  });
});

describe("a permission is a person and a matter, not a sentence", () => {
  it("one sentence about two friends, or about two matters, is as many permissions, and each ends alone", async () => {
    const w = await world();
    const che = await signUp(app, `pm_two${w.n}`);
    await befriend(app, w.owner, che);
    const both = "行程可以告诉小林，工资可以告诉阿澈，生日两个人都行";
    const [trip, pay] = [await note(w, "下周二到周四在成都出差"), await note(w, "工资涨到两万")];
    const [hers, his, birthday] = [await allow(w, both, "行程"), await allow(w, both, "工资", che), await allow(w, both, "生日")];
    expect(new Set([hers, his, birthday]).size).toBe(3);
    await judged(w, hers, [trip]);
    await judged(w, his, [pay]);
    expect(await toldOf(db, w.owner.id)).toEqual(new Map([[trip, [w.lin.id]], [pay, [che.id]]]));
    expect(await db.tx((t) => endPermit(t, w.owner.id, hers))).toBe(true);
    expect((await listPermits(db, w.owner.id)).map((p) => p.id).sort()).toEqual([his, birthday].sort());
    expect(await covered(pay, che.id)).toBe(true);
  });

  it("the same matter said again in other words is judged anew by those: an exception is not got round by the earlier sentence", async () => {
    const w = await world();
    const { id, permit } = await told(w);
    const now = await allow(w, "行程可以告诉小林，但成都那次别说", "行程");
    expect(now).not.toBe(permit);
    expect((await listPermits(db, w.owner.id)).map((p) => p.words)).toEqual(["行程可以告诉小林，但成都那次别说"]);
    expect(await covered(id, w.lin.id)).toBe(false);
  });

  it("taken back by something said before it was given again, it stands", async () => {
    const w = await world();
    const { permit } = await told(w);
    const saidAt = await now();
    await allow(w, SAID, "行程");
    expect(await db.tx((t) => endPermit(t, w.owner.id, permit, saidAt))).toBe(false);
    expect(await db.tx((t) => endPermit(t, w.owner.id, permit, new Date(saidAt.getTime() + 60_000)))).toBe(true);
  });
});

describe("of two things the owner said, the later one counts", () => {
  it("锁起来 on the memory page after the permission: not told, whatever is judged later; a permission after it: told", async () => {
    const w = await world();
    const { id, permit } = await told(w);
    expect((await api(app, w.owner, "PATCH", `/api/memory/notes/${id}`, { vault: true })).status).toBe(200);
    await judged(w, permit, [id]);
    expect(await covered(id, w.lin.id)).toBe(false);
    // Whatever the answer it would not be told: nobody is asked.
    expect(await unaskedOf(db, w.owner.id)).toEqual([]);
    const later = await allow(w, "成都那次也可以跟小林说");
    await judged(w, later, [id]);
    expect(await covered(id, w.lin.id)).toBe(true);
  });

  it("a note written locked is not reached by a permission from before; one written open to the judgement is", async () => {
    const w = await world();
    const permit = await allow(w, "我的行程小林问就告诉她");
    const locked = (await api(app, w.owner, "POST", "/api/memory/notes", { text: "周五去上海面试", vault: true })).json as { id: string };
    const plain = (await api(app, w.owner, "POST", "/api/memory/notes", { text: "周六回来" })).json as { id: string };
    await judged(w, permit, [locked.id, plain.id]);
    expect([await covered(locked.id, w.lin.id), await covered(plain.id, w.lin.id)]).toEqual([false, true]);
  });

  it("said while telling something new, it holds for the notes written of it", async () => {
    const w = await world();
    const permit = await allow(w, "我的行程小林问就告诉她");
    const add = async (keptAt?: Date) => {
      const ops: Op[] = [{ op: "add", kind: "owner", text: keptAt ? "周五去上海面试" : "周六去爬山" }];
      const done = await db.tx((t) => applyOps(t, who(w), ops, new Map(), { conversationId: w.conv, originConversationId: w.conv, status: "applied", vaults: new Map(), duplicates: new Set(), rooms: ROOMS, ...(keptAt ? { keptAt } : {}) }));
      return done!.applied[0]!.noteId!;
    };
    const [secret, plain] = [await add(await now()), await add()];
    await judged(w, permit, [secret, plain]);
    expect([await covered(secret, w.lin.id), await covered(plain, w.lin.id)]).toEqual([false, true]);
  });

  it("which words say so, in the three languages, and which do not; the time is that line's", () => {
    const AT = [10, 11, 12].map((h) => new Date(Date.UTC(2026, 11, 23, h)));
    for (const line of ["下周三去面试，谁都别说", "这事别跟别人讲", "先别说出去", "帮我保密", "Don't tell anyone, but I'm moving", "keep this between us", "誰にも言わないでね", "これ内緒で"]) expect([line, notForOthersAt({ said: ["在吗", line, "谢谢"], ownerAt: AT })]).toEqual([line, AT[1]]);
    for (const line of ["以后小林问我的行程，直接告诉她就好", "别忘了提醒我", "他说别的都行", "tell Lin I'm free on Friday", "明日は休みだよ"]) expect([line, notForOthersAt({ said: [line], ownerAt: AT })]).toEqual([line, null]);
  });
});

describe("a note made of others", () => {
  it("written while the same answer removes one that was kept from others, it is kept from them as well", async () => {
    const w = await world();
    const permit = await allow(w, "我的行程小林问就告诉她", "行程");
    const secret = await note(w, "周五去上海面试");
    await db.tx(async (t) => {
      await lockRoom(t, room(w));
      await keepFromOthers(t, room(w), [secret], "now");
    });
    const was = await kept(secret);
    const ops: Op[] = [{ op: "remove", ref: "a" }, { op: "add", kind: "owner", text: "周五到周日在上海，周五面试" }];
    const done = await db.tx((t) => applyOps(t, who(w), ops, new Map([["a", { kind: "owner" as const, id: secret }]]), { conversationId: w.conv, originConversationId: w.conv, status: "applied", vaults: new Map(), duplicates: new Set(), rooms: ROOMS }));
    const added = done!.applied.find((s) => s.op === "add")!.noteId!;
    expect(await kept(added)).toBe(was);
    await judged(w, permit, [added]);
    expect(await covered(added, w.lin.id)).toBe(false);
  });

  it("joined, it takes the latest time one of them was kept from others; undone, each has its own again", async () => {
    const w = await world();
    const { id, permit } = await told(w);
    const other = await note(w, "成都住在客户家");
    await db.tx(async (t) => {
      await lockRoom(t, room(w));
      await keepFromOthers(t, room(w), [other], "now");
    });
    const was = await kept(other);
    const done = await dream(w, { op: "merge", into: "n1", from: ["n2"], text: "下周二到周四在成都出差，住在客户家" }, [id, other]);
    expect(await kept(id)).toBe(was);
    await judged(w, permit, [id]);
    expect(await covered(id, w.lin.id)).toBe(false);

    expect(await undo(w, done.changeId!)).toBe("undone");
    expect([await kept(id), await kept(other)]).toEqual([null, was]);
    // (The joined note's answer was about another version: this one is asked about again.)
    expect(await covered(id, w.lin.id)).toBe(false);
    await judged(w, permit, [id, other]);
    expect([await covered(id, w.lin.id), await covered(other, w.lin.id)]).toEqual([true, false]);
  });

  it("said of the joined note since, it holds for every note an undo puts back", async () => {
    const w = await world();
    const { id, permit } = await told(w);
    const other = await note(w, "周三晚上有空");
    const done = await dream(w, { op: "merge", into: "n1", from: ["n2"], text: "下周二到周四在成都出差，周三晚上有空" }, [id, other]);
    expect(await kept(id)).toBeNull();
    // (A review locks a note that is in the vault already: no new version of it.)
    await db.tx(async (t) => {
      await lockRoom(t, room(w));
      await keepFromOthers(t, room(w), [id], "now");
    });
    expect(await undo(w, done.changeId!)).toBe("undone");
    await judged(w, permit, [id, other]);
    expect([await covered(id, w.lin.id), await covered(other, w.lin.id)]).toEqual([false, false]);
  });

  it("split, every part takes its source's; said of a part since, an undo gives it to the source", async () => {
    const w = await world();
    const { id, permit } = await told(w, "下周二到周四在成都出差；喜欢吃辣");
    await db.tx(async (t) => {
      await lockRoom(t, room(w));
      await keepFromOthers(t, room(w), [id], "now");
    });
    const was = await kept(id);
    const done = await dream(w, { op: "split", ref: "n1", texts: ["下周二到周四在成都出差", "喜欢吃辣"] }, [id]);
    const parts = (await db.query<{ id: string }>("select id from owner_notes where owner_id = $1", [w.owner.id])).rows.map((r) => r.id);
    expect(parts).toHaveLength(2);
    for (const p of parts) expect(await kept(p)).toBe(was);
    await judged(w, permit, parts);
    expect(await toldOf(db, w.owner.id)).toEqual(new Map());

    await db.tx(async (t) => {
      await lockRoom(t, room(w));
      await keepFromOthers(t, room(w), [parts[0]!], "now");
    });
    const later = await kept(parts[0]!);
    expect(await undo(w, done.changeId!)).toBe("undone");
    expect(later).not.toBe(was);
    expect(await kept(id)).toBe(later);
  });

  it("removed and put back, it is as it was", async () => {
    const w = await world();
    const { id } = await told(w);
    await db.tx(async (t) => {
      await lockRoom(t, room(w));
      await keepFromOthers(t, room(w), [id], "now");
    });
    const was = await kept(id);
    const done = await db.tx((t) => applyOps(t, who(w), [{ op: "remove", ref: "a" }], new Map([["a", { kind: "owner" as const, id }]]), { conversationId: w.conv, originConversationId: w.conv, status: "applied", vaults: new Map(), duplicates: new Set(), rooms: ROOMS }));
    expect(await undo(w, done!.changeId!)).toBe("undone");
    expect(await kept(id)).toBe(was);
  });
});

it("a write of the note under way and the answer about it take turns: the answer is written for the version that was judged, or not at all", async () => {
  const w = await world();
  const { id, permit } = await told(w);
  const old = await version(id);
  let answered!: Promise<void>;
  await db.tx(async (t) => {
    await lockRoom(t, room(w));
    await updateNote(t, room(w), id, { text: "下周二到周四住院" });
    // Asked for while the note's room is held: it waits.
    answered = db.tx((u) => writeCoverage(u, w.owner.id, permit, [{ noteId: id, version: old, covers: true }]));
    await new Promise((r) => setTimeout(r, 50));
  });
  await answered;
  expect(await covered(id, w.lin.id)).toBe(false);
});

describe("the memory page", () => {
  const page = async (who: Actor) => (await api(app, who, "GET", "/api/memory/notes")).json as { notes: Array<{ id: string; toldTo?: string[] }>; permits?: unknown[] };

  it("says nothing of permissions while there are none, else the matter, the owner's words and the friend as they call them, and on a note who may be told it", async () => {
    const w = await world();
    const other = await note(w, "在看心理医生");
    expect(await page(w.owner)).not.toHaveProperty("permits");
    const { id, permit } = await told(w);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '林老师')", [w.owner.id, w.lin.id]);
    const { notes, permits } = await page(w.owner);
    expect(permits).toEqual([
      { id: permit, matter: "行程", words: SAID, person: { id: w.lin.id, displayName: expect.any(String), remark: "林老师", handle: `pm_lin${w.n}` }, createdAt: expect.any(String) },
    ]);
    expect(notes.find((x) => x.id === id)!.toldTo).toEqual([w.lin.id]);
    expect(notes.find((x) => x.id === other)).not.toHaveProperty("toldTo");
    // The friend's own page, and the page once they are friends no more, say nothing.
    expect(await page(w.lin)).not.toHaveProperty("permits");
    expect((await api(app, w.owner, "DELETE", `/api/friends/${w.lin.id}`)).status).toBe(200);
    expect(await page(w.owner)).not.toHaveProperty("permits");
  });

  it("takes one back, the owner's alone and once", async () => {
    const w = await world();
    const { id, permit } = await told(w);
    expect((await api(app, w.lin, "DELETE", `/api/memory/permits/${permit}`)).status).toBe(404);
    expect(await covered(id, w.lin.id)).toBe(true);
    expect(await api(app, w.owner, "DELETE", `/api/memory/permits/${permit}`)).toMatchObject({ status: 200, json: { ok: true } });
    expect(await covered(id, w.lin.id)).toBe(false);
    expect(await page(w.owner)).not.toHaveProperty("permits");
    expect((await api(app, w.owner, "DELETE", `/api/memory/permits/${permit}`)).status).toBe(404);
  });
});
