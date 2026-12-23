import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ASK_AGENT, ASK_BUTTONS, ASK_BUTTONS_SEVERAL, ASK_NOTES, ASK_NOTES_PERSON, ASK_TAP_GONE, ASK_TAP_WITHDRAWN, ASK_TAPPED } from "../src/agents/tools/ask.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { loadOpening } from "../src/errands/loaders.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { unfriend } from "../src/social/friends.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * An errand by a tap (docs/design/2026-12-24-errand-by-tap.md): an owner's words fit several; the service hangs those it found under the
 * Agent's question as buttons, and the tap sends the errand already asked for to the one it stands for. The whole app — the ask, the reply
 * and its card, the tap, the next reply — with the scripted gateway and judge. Synthetic data.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 2000,
  dailyLimit: 100_000,
};
const ERRANDS = { enabled: true, crossOwner: true, holdSeconds: 0, sweepMs: 3_600_000, intentAt: 0.5, useAt: 0.5, typedAt: 0.5, namedAt: 0.5, relatedAt: 0.5, revealsAt: 0.5 };
let gateway = scriptedGateway();
const models = {
  stream: (...args: Parameters<typeof gateway.stream>) => gateway.stream(...args),
  listModels: (...args: Parameters<typeof gateway.listModels>) => gateway.listModels(...args),
};
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, CHAT_CHOICES: "on", ERRANDS: JSON.stringify(ERRANDS) }, { social: { enabled: true }, judge: JUDGE }),
  models,
  judge,
  agentWorker: false,
  tools: true,
});
afterEach(async () => {
  const left = gateway.pending();
  gateway = scriptedGateway();
  await closeAllSockets();
  expect(left).toBe(0);
});

const HIKE = "帮我问问小明，周六下午去不去爬山";
const ASKED = "你说的是哪一个？";
interface Shown {
  seq: number;
  kind: string;
  senderId: string | null;
  text?: string;
  card?: { question: string; options: string[]; selected: number | null; closed: string | null; who?: Array<{ id: string; name: string; handle: string; type: string; owner?: string; remark?: string } | null> };
  tap?: { label: string };
}

let a: Actor;
let ming: Actor;
let other: Actor;
let x: { id: string; own: string };
let n = 0;

const post = (path: string, body: unknown, who = a) => api(app, who, "POST", `/api/conversations/${x.own}/${path}`, body);
const say = async (text: string): Promise<number> => {
  const r = await post("messages", { text, clientTxn: `say${++n}` });
  expect(r.status).toBe(201);
  return r.json.message.seq;
};
const tap = (seq: number, option: number, clientTxn = `tap${++n}`) => post(`messages/${seq}/card`, { option, clientTxn });
const run = async () => { expect(await app.agentWorker.runOnce()).toBe(true); };
const messages = async (): Promise<Shown[]> => (await api(app, a, "GET", `/api/conversations/${x.own}/messages?limit=50`)).json.messages;
const at = async (seq: number): Promise<Shown> => (await messages()).find((m) => m.seq === seq)!;
/** Everything a request says to the model. */
const said = (call: ModelCall): string => `${call.system}\n${JSON.stringify(call.messages)}\n${JSON.stringify(call.steps ?? [])}`;
const quoted = (text: string): string => JSON.stringify(text).slice(1, -1);
/** What the ask answered the model with, in the call after it. */
const answer = (call: ModelCall) => (call.steps ?? []).flatMap((s) => s.results).find((r) => r.name === ASK_AGENT)?.output as { state: string; note: string };
/** Every errand, oldest first, with the messages its newest instruction is made of. */
const errands = async () =>
  (await db.query<{ id: string; target: string; seqs: number[] }>(
    `select e.id, e.target_id as target, (select i.call_seqs::int[] from errand_instructions i where i.errand_id = e.id order by i.max_seq desc limit 1) as seqs
       from errands e order by e.created_at, e.id`,
  )).rows;
const settle = () => db.query("update principals set name_changed_at = now() - interval '30 days'");
const agentOf = async (owner: Actor, part: string, name: string): Promise<string> =>
  (await mustCreateAgent(app, owner, { handle: part, name, model: { source: "site", id: "fast" } })).id as string;

/** The owner asks, their Agent's `ask_agent` finds several, and the Agent asks which: the asked line, and the question with its card. */
async function offered(text = HIKE, question = ASKED): Promise<{ line: number; seq: number; asking: ModelCall }> {
  const line = await say(text);
  gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply(question);
  await run();
  const seq = (await messages()).filter((m) => m.senderId === x.id).at(-1)!.seq;
  return { line, seq, asking: gateway.calls.at(-1)! };
}
/** Which button stands for `id`. */
const buttonOf = async (seq: number, id: string): Promise<number> => (await at(seq)).card!.who!.findIndex((w) => w?.id === id);
/** The tap on the button of `id`, and the reply it gets: the call the model was given for it. */
async function tapped(seq: number, id: string, reply = "好，我这就去问。"): Promise<{ seq: number; call: ModelCall }> {
  const t = await tap(seq, await buttonOf(seq, id));
  expect(t.status).toBe(201);
  gateway.reply(reply);
  const before = gateway.calls.length;
  await run();
  expect(gateway.calls.length).toBe(before + 1);
  return { seq: t.json.message.seq, call: gateway.calls.at(-1)! };
}
/** The errand's opening is queued before the owner's next line is answered: what it writes is no matter of this file's. */
const openingWritten = () => db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status = 'queued'", [x.id]);

beforeEach(async () => {
  n = 0;
  judge.calls.splice(0);
  judge.answer((_state, questions) =>
    questions.some((q) => q.key === "intent")
      ? { intent: Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? 0.9 : o === "mention" ? 0.1 : 0])), says_what: 0.95 }
      : Object.fromEntries(questions.map((q) => [q.key, 0.1])),
  );
  a = await signUp(app, "tapa");
  ming = await signUp(app, "ming1");
  other = await signUp(app, "ming2");
  await befriend(app, a, ming);
  await befriend(app, a, other);
  await db.query("update principals set display_name = '小明' where id = any($1::uuid[])", [[ming.id, other.id]]);
  const created = await mustCreateAgent(app, a, { handle: "xiaoji", name: "小记", model: { source: "site", id: "fast" }, persona: "我是小记。" });
  x = { id: created.id as string, own: created.conversationId as string };
  await settle();
});

describe("two friends of one name", () => {
  it("are told apart on the buttons, and the tap sends what was asked to the one tapped, in one reply without another question", async () => {
    const { line, seq, asking } = await offered();
    expect(answer(asking)).toMatchObject({ state: "ambiguous" });
    expect(answer(asking).note.startsWith(ASK_BUTTONS)).toBe(true);
    const { card } = await at(seq);
    expect(card).toMatchObject({ question: ASKED, selected: null, closed: null });
    expect(card!.who!.map((w) => [w!.name, w!.type]).sort()).toEqual([["小明", "好友"], ["小明", "好友"]]);
    expect(card!.who!.map((w) => w!.handle).sort()).toEqual([`@${ming.handle}`, `@${other.handle}`].sort());
    // The words on a button become the owner's own bubble, where no picture stands beside them.
    expect(new Set(card!.options).size).toBe(2);
    // What is kept with the card is the service's; nothing of it is on the page beside whom each button stands for.
    expect(Object.keys(card!)).not.toContain("ask");

    const t = await tapped(seq, other.id);
    expect(await errands()).toMatchObject([{ target: other.id, seqs: [line, t.seq] }]);
    // Asked by the service before the model was called: told as a note beside the tap, with nothing left for the model to do.
    expect(said(t.call)).toContain(quoted(ASK_TAPPED));
    expect(said(t.call)).toContain(quoted(quoted(ASK_NOTES_PERSON.started)));
    expect((t.call.tools ?? []).some((s) => s.name === ASK_AGENT)).toBe(false);
    // The matter is what they typed: the tap adds no word to it.
    const [e] = await errands();
    const opening = await loadOpening(db, { errandId: e!.id, revision: 0, attempt: 1, ownConversationId: x.own, ownerId: a.id, agentId: x.id, maxWeight: 4000 });
    expect(opening.instruction).toBe(HIKE);
  });

  it("a name changed after they were shown changes nothing: the button is the one it stood for", async () => {
    const { seq } = await offered();
    const button = await buttonOf(seq, ming.id);
    await db.query("update principals set display_name = case when id = $1 then '小刚' else '小明' end where id = any($2::uuid[])", [ming.id, [ming.id, other.id]]);
    expect((await tap(seq, button)).status).toBe(201);
    gateway.reply("好。");
    await run();
    expect(await errands()).toMatchObject([{ target: ming.id }]);
  });

  it("the remark the owner gave stands on the button", async () => {
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '爬山的小明')", [a.id, ming.id]);
    const { seq } = await offered();
    const { card } = await at(seq);
    const i = await buttonOf(seq, ming.id);
    expect(card!.who![i]).toMatchObject({ name: "小明", remark: "爬山的小明" });
    expect(card!.options[i]!.startsWith("爬山的小明")).toBe(true);
  });
});

describe("two Agents of one name", () => {
  it("are told apart by whose they are, and the errand goes to the one tapped", async () => {
    await agentOf(ming, "amo", "阿默");
    const his = await agentOf(other, "amo", "阿默");
    await db.query("update principals set display_name = case when id = $1 then '小林' else '小周' end where id = any($2::uuid[])", [ming.id, [ming.id, other.id]]);
    await settle();
    const { line, seq } = await offered("帮我问问阿默，周六下午去不去爬山");
    const { card } = await at(seq);
    expect([...card!.options].sort()).toEqual(["阿默（小周的 Agent）", "阿默（小林的 Agent）"].sort());
    const t = await tapped(seq, his);
    expect(await errands()).toMatchObject([{ target: his, seqs: [line, t.seq] }]);
    expect(said(t.call)).toContain(quoted(quoted(ASK_NOTES.started)));
  });
});

describe("one tap, one errand", () => {
  it("a second tap, one on another device and the same reply made again send nothing twice", async () => {
    const { seq } = await offered();
    const both = await Promise.all([tap(seq, 0), tap(seq, 1)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    gateway.fail("provider_rejected");
    await run();
    expect((await errands()).length).toBe(1);
    expect((await tap(seq, 0)).status).toBe(409);
    const failed = (await db.query<{ id: string }>("select id from agent_runs where agent_id = $1 and status = 'failed'", [x.id])).rows;
    expect(failed.length).toBe(1);
    await openingWritten();
    expect((await post("runs/retry", { runId: failed[0]!.id })).status).toBe(201);
    gateway.reply("好，我这就去问。");
    await run();
    expect((await errands()).length).toBe(1);
    // The reply made again is told the same: it went out.
    expect(said(gateway.calls.at(-1)!)).toContain(quoted(quoted(ASK_NOTES_PERSON.started)));
    expect((await db.query("select 1 from errand_instructions where errand_id is not null")).rowCount).toBe(1);
  });

  it("the name typed first and then tapped, answered in one reply, goes out once, also when the model asks again", async () => {
    const { seq } = await offered();
    await say(`@${other.handle} 那个`);
    expect((await tap(seq, await buttonOf(seq, other.id))).status).toBe(201);
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好，我这就去问。");
    await run();
    expect(await errands()).toMatchObject([{ target: other.id }]);
    expect((await db.query("select 1 from errand_instructions where errand_id is not null")).rowCount).toBe(1);
  });

  it("only the one asked taps, and nobody else is shown the conversation", async () => {
    const { seq } = await offered();
    expect((await post(`messages/${seq}/card`, { option: 0, clientTxn: "theirs" }, ming)).status).toBe(404);
    expect(await errands()).toEqual([]);
  });
});

describe("what was so when the buttons were shown is so no more", () => {
  it("the line taken back: nobody is asked, and the owner is told why", async () => {
    const { line, seq } = await offered();
    expect((await post(`messages/${line}/recall`, {})).status).toBeLessThan(300);
    const { call } = await tapped(seq, ming.id, "你把那句话撤回了，我就没有去问。");
    expect(await errands()).toEqual([]);
    expect(said(call)).toContain(quoted(quoted(ASK_TAP_WITHDRAWN)));
  });

  it("the friendship over: nobody is asked, nobody is named, and the other name typed next still sends what was asked", async () => {
    const { line, seq } = await offered();
    const button = await buttonOf(seq, ming.id);
    await db.tx((t) => unfriend(t, a.id, ming.id));
    expect((await at(seq)).card!.who![button]).toBeNull();
    expect((await tap(seq, button)).status).toBe(201);
    gateway.reply("那一位现在找不到了，还没有问。");
    await run();
    expect(await errands()).toEqual([]);
    expect(said(gateway.calls.at(-1)!)).toContain(quoted(quoted(ASK_TAP_GONE)));
    const typed = await say(`@${other.handle}`);
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好，我这就去问。");
    await run();
    expect(await errands()).toMatchObject([{ target: other.id, seqs: [line, typed] }]);
  });
});

describe("where there are no buttons", () => {
  it("one name found, or a choice that holds the asking Agent itself, is asked in words", async () => {
    await db.query("update principals set display_name = '小记' where id = $1", [ming.id]);
    const { seq, asking } = await offered("帮我问问小记，周六下午去不去爬山");
    expect((await at(seq)).card).toBeUndefined();
    expect(answer(asking)?.note ?? "").not.toContain(ASK_BUTTONS);
  });

  it("names the model offers by itself stay a plain choice", async () => {
    await say("你说小明这个名字好不好");
    gateway.callTools([{ name: "offer_choices", input: { question: "哪个小明？", options: ["高个小明", "矮个小明"] } }]).reply("你指哪个？");
    await run();
    const seq = (await messages()).at(-1)!.seq;
    expect((await at(seq)).card!.who).toBeUndefined();
    expect((await tap(seq, 0)).status).toBe(201);
    gateway.reply("哦，是他。");
    await run();
    expect(said(gateway.calls.at(-1)!)).not.toContain(quoted(ASK_TAPPED));
    expect(await errands()).toEqual([]);
  });
});

describe("several asked for at once", () => {
  it("one tap asks the first of them, and the note says that it is one at a time", async () => {
    await db.query("update principals set display_name = '小刚' where id = $1", [other.id]);
    const { seq, asking } = await offered("帮我问问小明和小刚，周六下午去不去爬山", "一次只能问一位，先问谁？");
    expect(answer(asking).note.startsWith(ASK_BUTTONS_SEVERAL)).toBe(true);
    await tapped(seq, other.id);
    expect(await errands()).toMatchObject([{ target: other.id }]);
  });
});

it("a later reply is shown what came of the tap as of any ask", async () => {
  const { seq } = await offered();
  await tapped(seq, other.id);
  await openingWritten();
  await say("问得怎么样了");
  gateway.reply("还在等回答。");
  await run();
  const calls = gateway.calls.at(-1)!.messages.flatMap((m) => m.parts as Array<{ type: string; name?: string }>).filter((p) => p.name === ASK_AGENT);
  expect(calls.length).toBeGreaterThan(0);
});
