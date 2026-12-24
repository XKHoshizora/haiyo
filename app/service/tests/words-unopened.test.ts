import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
import { eraseDue, ERASED_NAME } from "../src/accounts/erase.ts";
import { DELETION_GRACE_DAYS } from "../src/accounts/withdraw.ts";
import { storeProposal } from "../src/agents/persona.ts";
import { lockAgent } from "../src/agents/store.ts";
import { runSummary } from "../src/agents/summary/job.ts";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { appendSystem } from "../src/conversations/system.ts";
import { applyDream, applyHearsay, applyOps, closeWaiting, proposeUnlocks, vaultKey, type DreamOp } from "../src/memory/apply.ts";
import type { Op } from "../src/memory/ops.ts";
import { hearsayCost, type NoteKind, type Rooms } from "../src/memory/store.ts";
import { listRoomExact } from "../src/memory/write.ts";
import { lockNewWords, UNOPENED } from "../src/words/lock.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { loseKey } from "./helpers/unopened.ts";

/**
 * Words that did not open are shown as a sentence that says so (src/words/lock.ts). Whoever reads words, lets a model or some code make
 * others of them and writes those down leaves such a row alone, for a key put back opens it again; and what else was to be done goes on.
 * Each test takes the key away, lets the service do its work, gives the key back and finds the words as they were.
 */
const dir = mkdtempSync(path.join(tmpdir(), "af-unopened-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const blobs = fsBlobStore(dir);
const gateway = scriptedGateway();
const { app, db } = useApp({ blobs, env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, models: gateway, agentWorker: false });
afterEach(() => expect(gateway.pending()).toBe(0));

const ROOMS: Rooms = { owner: 2000, self: 3000, hearsay: 2000 };
/** What such a row shows where a form or a cleaning took the sign away that stands behind the sentence. */
const SENTENCE = UNOPENED.slice(0, -1);

let n = 0;
async function world(over: Record<string, unknown> = {}) {
  const owner = await signUp(app, `unop${++n}`);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "说话简洁。", ...over });
  return { owner, id: agent.id as string, conv: agent.conversationId as string };
}
type World = Awaited<ReturnType<typeof world>>;
const who = (w: World) => ({ ownerId: w.owner.id, agentId: w.id, sharedNotes: true, kinds: new Set<NoteKind>(["owner", "self"]) });
const note = async (w: World, text: string, vault = false): Promise<string> =>
  (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault) values ($1, $2, $3) returning id", [w.owner.id, text, vault])).rows[0]!.id;
const notes = async (w: World) => (await listRoomExact(db, { kind: "owner", ownerId: w.owner.id })).map((e) => e.note);
const persona = async (id: string) => (await db.query<{ persona: string; v: number }>("select persona, persona_version as v from agents where principal_id = $1", [id])).rows[0]!;
let txn = 0;
const say = async (from: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, from, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `unop${++txn}` });
  expect(sent.status).toBe(201);
  return sent.json.message.seq as number;
};

it("an Agent whose persona did not open: its other settings are saved, and a form that sends back what it showed changes nothing of the persona", async () => {
  const w = await world({ persona: "说话像老朋友。", intro: "旧简介" });
  const back = await loseKey(db, "agents.persona", "principal_id = $1", [w.id]);
  const shown = (await api(app, w.owner, "GET", `/api/agents/${w.id}`)).json;
  expect(shown.persona).toBe(UNOPENED);
  const version = (await persona(w.id)).v;
  for (const body of [{ intro: "新简介" }, { persona: shown.persona, field: "做饭" }, { persona: SENTENCE, replyMode: "mention" }]) {
    expect(await api(app, w.owner, "PATCH", `/api/agents/${w.id}`, body)).toMatchObject({ status: 200 });
  }
  await back();
  expect(await persona(w.id)).toEqual({ persona: "说话像老朋友。", v: version });
  expect((await api(app, w.owner, "GET", `/api/agents/${w.id}`)).json).toMatchObject({ intro: "新简介", field: "做饭", replyMode: "mention" });
  // What its owner writes anew is theirs to write, whatever stood there.
  await loseKey(db, "agents.persona", "principal_id = $1", [w.id]);
  expect((await api(app, w.owner, "PATCH", `/api/agents/${w.id}`, { persona: "说话正式。" })).status).toBe(200);
  expect((await persona(w.id)).persona).toBe("说话正式。");
});

it("a persona its Agent proposed without having read the one it has is not put in its place", async () => {
  const w = await world({ persona: "说话像老朋友。" });
  await say(w.owner, w.conv, "帮我改改设定");
  const [id, message] = [randomUUID(), (await db.query<{ id: string }>("select max(id)::text as id from messages where conversation_id = $1", [w.conv])).rows[0]!.id];
  await db.tx(async (t) => storeProposal(t, await lockAgent(t, w.id), id, message, { persona: "说话很正式。", intro: null, field: null }));
  const confirm = () => api(app, w.owner, "POST", `/api/agents/${w.id}/proposals/${id}/confirm`, {});
  const back = await loseKey(db, "agents.persona", "principal_id = $1", [w.id]);
  expect(await confirm()).toEqual({ status: 409, json: { error: "words_unopened" } });
  await back();
  expect((await persona(w.id)).persona).toBe("说话像老朋友。");
  // Nor one whose own words did not open.
  const again = await loseKey(db, "persona_proposals.persona", "id = $1", [id]);
  expect(await confirm()).toEqual({ status: 409, json: { error: "words_unopened" } });
  await again();
  expect((await confirm()).status).toBe(200);
  expect((await persona(w.id)).persona).toBe("说话很正式。");
});

it("a review changes no note it could not read, and the rest of what it found is still written", async () => {
  const w = await world();
  const [lost, vaulted, read] = [await note(w, "对花生过敏"), await note(w, "生日是三月三", true), await note(w, "喜欢绿茶")];
  const back = await loseKey(db, "owner_notes.text", "id = any($1::uuid[])", [[lost, vaulted]]);
  const refs = new Map([["n1", lost], ["n2", vaulted], ["n3", read]].map(([ref, id]) => [ref!, { kind: "owner" as const, id: id! }]));
  const apply = (ops: Op[]) =>
    db.tx((t) => applyOps(t, who(w), ops, refs, { conversationId: w.conv, originConversationId: w.conv, status: "applied", vaults: new Map([[vaultKey("owner", "喜欢红茶"), { vault: false, unsure: false }]]), duplicates: new Set(), rooms: ROOMS }));
  const done = await apply([{ op: "replace", ref: "n1", text: "有一条记不清的" }, { op: "remove", ref: "n2" }, { op: "replace", ref: "n3", text: "喜欢红茶" }]);
  expect(done!.applied.map((a) => [a.op, a.noteId])).toEqual([["replace", read]]);
  expect(await apply([{ op: "lock", ref: "n1" }, { op: "unlock", ref: "n2" }])).toBeNull();
  expect(await db.tx((t) => proposeUnlocks(t, who(w), w.conv, [{ kind: "owner", id: vaulted }]))).toBeNull();
  // A sentence for lost words that a model wrote down as if it were a memory is none.
  expect(await apply([{ op: "add", kind: "owner", text: `主人说过：${SENTENCE}` }])).toBeNull();

  // Nor does a dream join, rewrite, split or sort one.
  const at = new Map((await listRoomExact(db, { kind: "owner", ownerId: w.owner.id })).map((e) => [e.note.id, e.updatedAt]));
  const dream = (op: DreamOp) =>
    db.tx((t) => applyDream(t, who(w), [op], refs, { conversationId: w.conv, status: "applied", vaults: new Map(), checked: new Set([0]), read: at, resorted: new Map([[lost, { vault: true, unsure: false }]]), rooms: ROOMS }));
  for (const op of [{ op: "merge", into: "n3", from: ["n1"], text: "喜欢红茶和别的" }, { op: "rewrite", ref: "n1", text: "一条" }, { op: "split", ref: "n1", texts: ["一", "二"] }, { op: "lock", ref: "n1" }] as DreamOp[]) {
    expect(await dream(op), op.op).toBeNull();
  }
  await back();
  expect((await notes(w)).map((x) => [x.text, x.vault]).sort()).toEqual([["喜欢红茶", false], ["对花生过敏", false], ["生日是三月三", true]].sort());
});

it("a card that asks about two notes and did not open goes on waiting whole when one of them is settled", async () => {
  const w = await world();
  const refs = new Map([["n1", await note(w, "喜欢喝茶")], ["n2", await note(w, "住在北京")]].map(([ref, id]) => [ref!, { kind: "owner" as const, id: id! }]));
  const apply = async (status: "applied" | "pending", ops: Op[]): Promise<string> =>
    (await db.tx((t) => applyOps(t, who(w), ops, refs, { conversationId: w.conv, originConversationId: w.conv, status, vaults: new Map([[vaultKey("owner", "住在上海"), { vault: false, unsure: false }]]), duplicates: new Set(), rooms: ROOMS })))!.changeId!;
  const card = await apply("pending", [{ op: "remove", ref: "n1" }, { op: "replace", ref: "n2", text: "住在上海" }]);
  const asks = async () => (await db.query<{ status: string; n: number }>("select status, jsonb_array_length(ops) as n from memory_changes where id = $1", [card])).rows[0];
  const back = await loseKey(db, "memory_changes.ops", "id = $1", [card]);
  const settled = await apply("applied", [{ op: "remove", ref: "n1" }]);
  const close = () => db.tx((t) => closeWaiting(t, w.owner.id, [settled]));
  expect(await close()).toEqual([]);
  await back();
  expect(await asks()).toEqual({ status: "pending", n: 2 });
  expect(await close()).toEqual([{ changeId: card, conversationId: w.conv }]);
  expect(await asks()).toEqual({ status: "pending", n: 1 });
});

it("what an Agent heard and cannot read is neither dropped nor trimmed for what comes in, and never becomes a note", async () => {
  const w = await world();
  const speaker = await signUp(app, `unopsp${n}`);
  const g = await group(app, w.owner, "读书会", [speaker, await signUp(app, `unopby${n}`)]);
  const heard = (text: string) => ({ conversationId: g, speakerId: speaker.id, speakerName: "小林", text, saidAt: new Date() });
  const apply = (texts: string[], drop: string[], room = 2000) => db.tx((t) => applyHearsay(t, { ownerId: w.owner.id, agentId: w.id }, { conversationId: g, entries: texts.map(heard), drop: new Set(drop), room }));
  const first = (await apply(["在学做菜"], []))!.added[0]!.hearsayId;
  const back = await loseKey(db, "agent_hearsay.text", "id = $1", [first]);
  expect((await apply(["在学做川菜"], [first]))!.added).toHaveLength(1);
  // (A room that holds one of them: the older one it can read goes.)
  expect((await apply(["周末去爬山"], [], hearsayCost(heard("周末去爬山"))))!.added).toHaveLength(1);
  expect((await api(app, w.owner, "POST", `/api/agents/${w.id}/memory/hearsay/${first}/confirm`, {})).status).toBeGreaterThanOrEqual(400);
  expect(await notes(w)).toEqual([]);
  await back();
  expect((await db.query<{ text: string }>("select text from agent_hearsay where agent_id = $1 order by created_at", [w.id])).rows.map((r) => r.text)).toEqual(["在学做菜", "周末去爬山"]);
});

it("a rolling summary that did not open is not built upon, nor written over", async () => {
  const w = await world();
  for (let i = 0; i < 3; i++) await say(w.owner, w.conv, `第${i}件事，说得长一点，好让它值得记下来`);
  const from = Number((await db.query<{ seq: string }>("select min(seq)::text as seq from messages where conversation_id = $1 and kind = 'text' and sender_id = $2", [w.conv, w.owner.id])).rows[0]!.seq);
  const kept = { 人物与称呼: [], 说过的事: [{ said_by: w.owner.id, text: "在准备搬家" }], 定下的事: [], 还没解决的: [] };
  await db.query("insert into conversation_summaries (conversation_id, agent_id, from_seq, upto_seq, items) values ($1, $2, $3, $3, $4::jsonb)", [w.conv, w.id, from, JSON.stringify(kept)]);
  const upTo = await say(w.owner, w.conv, "再说一件");
  const config = { ...app.deps.config, memory: { ...app.deps.config.memory, summaryMinFoldWeight: 1 } };
  const run = () => runSummary({ db, config, models: gateway, log: app.log, inFlight: new Set() }, { kind: "summary", agentId: w.id, conversationId: w.conv, upTo }, { closing: new AbortController().signal });
  const back = await loseKey(db, "conversation_summaries.items", "agent_id = $1", [w.id]);
  const calls = gateway.calls.length;
  await run();
  expect(gateway.calls.length).toBe(calls);
  await back();
  const items = async () => (await db.query<{ items: unknown }>("select items from conversation_summaries where agent_id = $1", [w.id])).rows[0]!.items;
  expect(await items()).toEqual(kept);
  // With the key there it goes on from what it had.
  gateway.reply(JSON.stringify({ ...kept, 说过的事: [{ said_by: "p1", text: "在准备搬家，又说了一件" }] }));
  await run();
  expect(gateway.calls.length).toBe(calls + 1);
  expect(JSON.stringify(gateway.calls.at(-1)!.messages)).toContain("在准备搬家");
});

/** Heard in `g`, as a change's record and a notice's line have it: who said what, by whom's name. */
interface HeardHere { speakerId: string; name: string; text: string; saidAt: string }
const line = (h: { name: string; text: string }) => `听说：「${h.name}」在「读书会」里说：${h.text}`;
/** The record of one memory change with these heard things, and the notice of it to the Agent's owner. What each holds is read by `ops` and `lines`. */
async function heardIn(w: World, g: string, heard: HeardHere[]) {
  const ops = heard.map((h) => ({ op: "hearsay_add", hearsayId: randomUUID(), conversationId: g, speakerId: h.speakerId, speakerName: h.name, text: h.text, saidAt: h.saidAt, createdAt: null }));
  const changeId = (
    await db.query<{ id: string }>("insert into memory_changes (owner_id, agent_id, conversation_id, status, ops) values ($1, $2, $3, 'applied', $4::jsonb) returning id::text", [w.owner.id, w.id, w.conv, JSON.stringify(ops)])
  ).rows[0]!.id;
  const { seq } = await db.tx((t) =>
    appendSystem(t, w.conv, {
      event: "memory_changed", actorId: w.id, changeId, lines: heard.map(line), vaultLines: heard.map(() => false), heard: heard.map(({ speakerId, saidAt }) => ({ conversationId: g, speakerId, saidAt })), pending: false, unlock: false, full: false, status: "applied",
    } as never),
  );
  /** What stands at `i` in both did not open, until what comes back is called. */
  const lose = async (i: number) => {
    const back = [
      await loseKey(db, "memory_changes.ops", "id = $1", [changeId], `{${i}}`),
      await loseKey(db, "messages.body", "conversation_id = $1 and seq = $2", [w.conv, seq], `{lines,${i}}`),
    ];
    return async () => {
      for (const b of back) await b();
    };
  };
  return {
    lose,
    ops: async () => (await db.query<{ ops: Array<{ speakerName: string; text: string }> }>("select ops from memory_changes where id = $1", [changeId])).rows[0]!.ops.map((o) => [o.speakerName, o.text]),
    lines: async () => (await db.query<{ lines: string[] }>("select body -> 'lines' as lines from messages where conversation_id = $1 and seq = $2", [w.conv, seq])).rows[0]!.lines,
  };
}

it("an erased account leaves its name in no record or notice, whatever of them did not open: that one entry goes, and those beside it stay as they are", async () => {
  const w = await world();
  const [gone, stays] = [await signUp(app, `unopgone${n}`), await signUp(app, `unopstays${n}`)];
  await befriend(app, w.owner, gone);
  const g = await group(app, w.owner, "读书会", [gone, stays]);
  const [name, other] = [`unopgone${n}`, `unopstays${n}`];
  const saidAt = new Date().toISOString();
  const heard = await heardIn(w, g, [
    { speakerId: gone.id, name, text: "说了一句", saidAt },
    { speakerId: gone.id, name, text: "又说了一句", saidAt },
    { speakerId: stays.id, name: other, text: "也说了一句", saidAt },
  ]);
  // The group's first notice says who was in it, and its title; a message they left for the Agent is a notice to its owner.
  const first = async () => (await db.query<{ seq: string; body: { text: string; title: string } }>("select seq::text, body from messages where conversation_id = $1 and kind = 'system' order by seq limit 1", [g])).rows[0]!;
  const before = await first();
  expect(before.body.text).toContain(name);
  const left = `${name} 在「读书会」里找 你的 助手`;
  await db.query("insert into external_waiting_notices (owner_id, agent_id, sender_id, conversation_id, text, pushed) values ($1, $2, $3, $4, $5, true)", [w.owner.id, w.id, gone.id, g, left]);

  const back = [await heard.lose(0), await heard.lose(2), await loseKey(db, "messages.body", "conversation_id = $1 and seq = $2", [g, before.seq]), await loseKey(db, "external_waiting_notices.text", "sender_id = $1", [gone.id])];
  await db.query("update principals set deletion_requested_at = now() - make_interval(days => $2 + 1) where id = $1", [gone.id, DELETION_GRACE_DAYS]);
  await eraseDue({ db, blobs, conversations: app.deps.conversations, log: app.log, config: app.deps.config });
  expect((await db.query("select erased_at from principals where id = $1", [gone.id])).rows[0].erased_at).not.toBeNull();
  for (const b of back) await b();

  expect(await heard.ops()).toEqual([[ERASED_NAME, SENTENCE], [ERASED_NAME, "又说了一句"], [other, "也说了一句"]]);
  expect(await heard.lines()).toEqual([SENTENCE, line({ name: ERASED_NAME, text: "又说了一句" }), line({ name: other, text: "也说了一句" })]);
  const after = await first();
  expect([after.body.title, after.body.text.includes(name), after.body.text.includes(ERASED_NAME), after.body.text.includes(other)]).toEqual([before.body.title, false, true, true]);
  const agent = (await db.query<{ name: string }>("select display_name as name from principals where id = $1", [w.id])).rows[0]!.name;
  expect((await db.query<{ text: string }>("select text from external_waiting_notices where sender_id = $1", [gone.id])).rows).toEqual([{ text: `${ERASED_NAME} 给 你的 ${agent} 留了言` }]);
});

it("a message taken back is taken out of what an Agent heard of it, also where that did not open and beside something else that did not", async () => {
  const w = await world();
  const [speaker, other] = [await signUp(app, `unoprec${n}`), await signUp(app, `unopoth${n}`)];
  const g = await group(app, w.owner, "读书会", [speaker, other]);
  const seq = await say(speaker, g, "说错的一句");
  const saidAt = (await db.query<{ at: Date }>("select created_at as at from messages where conversation_id = $1 and seq = $2", [g, seq])).rows[0]!.at.toISOString();
  const recalled = { speakerId: speaker.id, name: "小林", text: "说错的一句", saidAt };
  const kept = { speakerId: other.id, name: "小周", text: "另一句", saidAt };
  const read = await heardIn(w, g, [kept, recalled]);
  const lost = await heardIn(w, g, [recalled, kept]);
  const back = [await read.lose(0), await lost.lose(0)];
  expect((await api(app, speaker, "POST", `/api/conversations/${g}/messages/${seq}/recall`, {})).status).toBe(200);
  for (const b of back) await b();
  expect([await read.ops(), await lost.ops()]).toEqual([
    [["小周", "另一句"], ["小林", "（已撤回）"]],
    [[SENTENCE, "（已撤回）"], ["小周", "另一句"]],
  ]);
  expect([await read.lines(), await lost.lines()]).toEqual([[line(kept), "听说的一句话已被撤回"], ["听说的一句话已被撤回", line(kept)]]);
});

it("the sentence for lost words that a form sends back alone is not written over them", async () => {
  const [a, b] = [await signUp(app, `unopa${n}`), await signUp(app, `unopb${n}`)];
  await befriend(app, a, b);
  const remark = (text: string) => api(app, a, "PUT", `/api/principals/${b.id}/remark`, { remark: text });
  expect((await remark("老同学")).status).toBe(200);
  const back = await loseKey(db, "contact_remarks.remark", "owner_id = $1", [a.id]);
  // (Also where new words are written open, `TEXT_SEAL=read`: what lies there is locked all the same.)
  for (const locks of [true, false]) {
    lockNewWords(locks);
    try {
      for (const sent of [SENTENCE, ` ${SENTENCE}\n`]) expect(await remark(sent), `${locks}`).toEqual({ status: 409, json: { error: "words_unopened" } });
      // (With its mark it is what was read, unchanged: nothing is written, as when any name is saved again.)
      expect((await remark(UNOPENED)).status).toBe(200);
    } finally {
      lockNewWords(true);
    }
  }
  await back();
  expect((await db.query("select remark from contact_remarks where owner_id = $1", [a.id])).rows).toEqual([{ remark: "老同学" }]);
  // In a chat it is a sentence like any other: somebody tells somebody else what they see.
  const conv = (await db.query<{ id: string }>("select conversation_id::text as id from direct_pairs where $1 in (a_id, b_id)", [a.id])).rows[0]!.id;
  await say(a, conv, SENTENCE);
});
