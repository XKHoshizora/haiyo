import { beforeEach, describe, expect, it } from "vitest";
import { ASK_AGENT, ASK_SEVERAL, ASK_WHO } from "../src/agents/tools/ask.ts";
import { INTENT_QUESTION, NAMED_QUESTION } from "../src/errands/judge.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Errands, integration part 2, I1a (plan "Integration"): the walks of milestone 1 with BOTH lanes real — lane A's resolver, intent gate,
 * notes pass and vault rule, guard and `reveals`, the hold and the post, the outbox; lane B's tool, opening run, Y's answer, the engine and
 * X's reports — on the real app (its port, worker, toolbox and errands), with both switches on, every threshold set, the scripted gateway
 * and the scripted judge. Every request's contents are asserted against the disclosed set: what may leave (A's instruction, the listed
 * notes, X's material-free replies) is in the opening's request and nothing else of A's is; what B's side holds reaches A only through
 * Y's message in S and X's reports.
 *  - Walk 2 whole (「让阿默告诉小林我对什么过敏，买食物的时候要注意一下」): the allergy note in the vault is named by the sentence and
 *    released, listed on A's card; the opening is shown whole while held; posted; B's card; Y's one answer; done; final reports for both owners.
 *  - Walk 1 through B's later feedback: after done, B writes in S; X's late report reaches A; nothing further.
 *  - The same-owner path: no window, no B card, Y's answer in the owner's own lane.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 2000,
  dailyLimit: 100_000,
};
const ERRANDS = {
  enabled: true,
  crossOwner: true,
  holdSeconds: 0,
  sweepMs: 3_600_000,
  intentAt: 0.5,
  useAt: 0.5,
  typedAt: 0.5,
  namedAt: 0.5,
  relatedAt: 0.5,
  revealsAt: 0.5,
  threadSearchesPerSide: 3,
};
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify(ERRANDS) }, { social: { enabled: true }, judge: JUDGE }),
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
});

const ALLERGY = "我对花生和虾过敏";
/** Canaries: what must never be in the opening's request or in anything that reaches B's side. */
const A_SECRET = "A_SECRET 银行卡密码是老家门牌号";
const B_SECRET = "B_SECRET 小林的体检结果";
const B_NOTE = "小林周末一般在家做饭";

/** How the judge reads the friend 小林's name (P7b): `other_one` as a calibrated judge would, unless a test says otherwise. */
let linRead: "other_one" | "ask_contact" = "other_one";
/** The judge, as a calibrated one would answer: A asks to contact the name; the allergy note is pointed at; nothing is revealed. */
function judgeAnswers(state: string, questions: readonly { key: string }[]): ScriptedAnswers {
  if (questions.some((q) => q.key === "next")) return { next: { circles: 0, reply: 0, owner: 0, done: 1 }, consults: 0 };
  if (state.startsWith("主人对助手说的话：\n")) {
    const pointed = state.endsWith(ALLERGY) ? 0.9 : 0;
    return { note: Object.fromEntries(Object.keys(NAMED_QUESTION.options).map((o) => [o, o === "pointed" ? pointed : o === "unrelated" ? 1 - pointed : 0])) };
  }
  const parsed = JSON.parse(state) as Record<string, unknown>;
  if ("said" in parsed && "who" in parsed) {
    // P7b, errands to a person built: 小林 is A's friend, so her name is judged too (P1's stated cost). In 「让阿默告诉小林…」 the assistant is
    // to contact 阿默 and 小林 is only who the message is for — INTENT's `other_one`, as a calibrated judge answers it.
    if (parsed.who === "小林" && linRead === "other_one") return { intent: Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "other_one" ? 0.9 : o === "ask_contact" ? 0.1 : 0])) };
    return { intent: Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? 0.9 : o === "mention" ? 0.1 : 0])) };
  }
  const out: ScriptedAnswers = {};
  for (const q of questions) out[q.key] = q.key.startsWith("reveals_") ? 0.05 : q.key.startsWith("use_") ? 0.9 : 0.1;
  return out;
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string) => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `walk${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
};
const named = (id: string, name: string) => db.query("update principals set display_name = $2 where id = $1", [id, name]);
const settle = () => db.query("update principals set name_changed_at = now() - interval '30 days'");
const sent = (call: ModelCall): string => `${call.system}\n${JSON.stringify(call.messages)}`;
/** Runs the queued runs one by one until none is left (each answered by the gateway's next scripted answer); how many ran. */
async function runAll(): Promise<number> {
  let n = 0;
  for (;;) {
    await app.deps.errands.idle();
    if (!(await app.agentWorker.runOnce())) {
      await app.deps.errands.idle();
      // A hold of 0 seconds is posted by its timer: give it its turn, then look again.
      await new Promise((done) => setTimeout(done, 50));
      await app.deps.errands.idle();
      if (!(await app.agentWorker.runOnce())) return n;
    }
    n++;
  }
}
/** X's newest errand (a seeded history errand is older). */
const errandOf = async (x: string) =>
  (await db.query<{ id: string; state: string; conversation_id: string | null; opening_text: string | null }>("select id, state, conversation_id, opening_text from errands where initiator_id = $1 order by created_at desc limit 1", [x])).rows[0]!;
const notesOf = async (id: string) => (await db.query<{ text: string; how: string }>("select o.text, en.how from errand_notes en join owner_notes o on o.id = en.note_id where en.errand_id = $1", [id])).rows.sort((a, b) => (a.text < b.text ? -1 : 1));
const reportsIn = async (own: string) =>
  (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and (body -> 'report') = 'true'::jsonb order by seq", [own])).rows.map((r) => r.text);
const linesIn = async (own: string) =>
  (await db.query<{ code: string }>("select body ->> 'code' as code from messages where conversation_id = $1 and body ->> 'event' = 'errand_line' order by seq", [own])).rows.map((r) => r.code);
const eventsIn = async (own: string) =>
  (await db.query<{ event: string }>("select body ->> 'event' as event from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' like 'errand%' order by seq", [own])).rows.map((r) => r.event);

let a: Actor;
let b: Actor;
let x: { id: string; own: string };
let y: { id: string; own: string };
beforeEach(async () => {
  gateway.calls.splice(0);
  judge.calls.splice(0);
  judge.answer(judgeAnswers);
  linRead = "other_one";
  a = await signUp(app, "walka");
  b = await signUp(app, "walkb");
  await befriend(app, a, b);
  const xs = await mustCreateAgent(app, a, { handle: "xiaoji", name: "小记", model: { source: "site", id: "fast" }, persona: "我是小记。" });
  const ys = await mustCreateAgent(app, b, { handle: "amo", name: "阿默", model: { source: "site", id: "fast" }, persona: "我是阿默。" });
  x = { id: xs.id as string, own: xs.conversationId as string };
  y = { id: ys.id as string, own: ys.conversationId as string };
  await named(a.id, "阿夏");
  await named(b.id, "小林");
  // B lets in the Agents of B's friends (the policy `contacts`): X is let in at the opening's post.
  await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [y.id]);
  await settle();
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true), ($1, $3, true)", [a.id, ALLERGY, A_SECRET]);
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, false), ($1, $3, true)", [b.id, B_NOTE, B_SECRET]);
});

/**
 * History on the pair (v2 §3.1; resolver ruling R-c): X holds an S with Y in which an errand reached `open` — then the bare name 阿默 (with
 * 小林 typed) resolves STRONGLY and the vault note A's sentence points at is released by it. (Without history the same sentence resolves
 * weakly — ruling R-b/R-c, replacing design §3.1's "a name with its owner's name is strong" — and the note is only offered: tested below.)
 */
async function history(): Promise<void> {
  await seedErrand(app, { a, b, x: x.id, y: y.id, state: "done" });
}

describe("walk 2 whole, cross-owner", () => {
  it("P7b, errands to a person built: a judge that reads 小林 (A's friend) as asked to be contacted too → two recipients named: ambiguous several, nothing started", async () => {
    linRead = "ask_contact";
    await say(a, x.own, "让阿默告诉小林我对什么过敏，买食物的时候要注意一下");
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("你是想先找阿默，还是先找小林？");
    expect(await runAll()).toBe(1);
    const asked = (gateway.calls[1]!.steps ?? []).flatMap((s) => s.results).find((r) => r.name === ASK_AGENT)?.output as { state: string; note: string; named?: Array<{ type: string }> };
    // (Task R2 C: every answer the Agent words for its owner carries `who` and ASK_WHO.)
    expect([asked.state, asked.note, asked.named?.map((n) => n.type).sort()]).toEqual(["ambiguous", ASK_SEVERAL + ASK_WHO, ["Agent", "好友"]]);
    expect((await db.query("select 1 from errands")).rowCount).toBe(0);
  });

  it("without history on the pair the name resolves weakly: the pointed-at vault note is only offered on the vault card, never sent", async () => {
    await say(a, x.own, "让阿默告诉小林我对什么过敏，买食物的时候要注意一下");
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好，我去跟阿默说。");
    gateway.reply("阿默你好，我主人想提醒小林买食物时注意一下。");
    gateway.reply("好的。");
    gateway.reply("阿默说知道了。");
    gateway.reply("OK");
    expect(await runAll()).toBe(5);
    const e = await errandOf(x.id);
    expect((await db.query("select strong from errands where id = $1", [e.id])).rows[0]).toEqual({ strong: false });
    expect(await notesOf(e.id)).toEqual([{ text: ALLERGY, how: "related" }]);
    expect(sent(gateway.calls[2]!)).not.toContain(ALLERGY);
    expect(await eventsIn(x.own)).toEqual(["errand", "errand_vault", "errand_line"]);
  });

  it("instruction → the vault note named and released → the opening whole on A's card → posted → B's card → Y's answer → X's final report", async () => {
    await history();
    const instruction = "让阿默告诉小林我对什么过敏，买食物的时候要注意一下";
    await say(a, x.own, instruction);
    // X's asking reply calls ask_agent; the opening; Y's one answer; X's final report.
    const opening = `阿默你好, 我主人${ALLERGY}. 麻烦转告小林, 买食物的时候留意一下, 谢谢.`;
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好，我去跟阿默说。");
    gateway.reply(opening);
    gateway.reply("好的, 我会转告小林, 买菜时避开花生和虾.");
    gateway.reply("阿默说会转告小林, 买菜时会避开花生和虾.");
    gateway.reply("OK");
    expect(await runAll()).toBe(5);

    const e = await errandOf(x.id);
    expect(e.state).toBe("done");
    // The vault rule: the allergy note named by A's sentence and released; the other vault note neither listed nor anywhere sent.
    expect(await notesOf(e.id)).toEqual([{ text: ALLERGY, how: "named" }]);

    // (The asking reply is two calls: its tool round, then its answer.)
    const [asking, , openingRun, answer, report] = gateway.calls;
    // The asking reply was offered ask_agent and nothing of the errand was in it yet.
    expect(asking!.tools?.some((t) => t.name === ASK_AGENT)).toBe(true);
    // The opening's request: the instruction, the released note, Y's name — never A's other vault note nor anything of B's.
    expect(sent(openingRun!)).toContain(instruction);
    expect(sent(openingRun!)).toContain(ALLERGY);
    expect(sent(openingRun!)).toContain("阿默");
    for (const canary of ["A_SECRET", "B_SECRET", B_NOTE]) expect([canary, sent(openingRun!).includes(canary)]).toEqual([canary, false]);
    expect(e.opening_text).toBe(opening);

    // Y's answer: the opening as X's message in S; B's non-vault note may be used (option A), B's vault note never; nothing of A's own.
    expect(sent(answer!)).toContain(opening);
    expect(sent(answer!)).not.toContain("B_SECRET");
    expect(sent(answer!)).not.toContain("A_SECRET");
    expect(sent(answer!)).not.toContain(instruction);
    // X's report: the thread as material, nothing of A's vault beyond what was released.
    expect(sent(report!)).toContain("好的, 我会转告小林");
    expect(sent(report!)).not.toContain("A_SECRET");

    // A's own conversation: A's card, X's report (转述), the done line. B's: B's card only.
    expect(await eventsIn(x.own)).toEqual(["errand", "errand_line"]);
    expect(await linesIn(x.own)).toEqual(["done"]);
    expect(await reportsIn(x.own)).toEqual(["阿默说会转告小林, 买菜时会避开花生和虾."]);
    expect(await eventsIn(y.own)).toEqual(["errand_received", "errand_line"]);
    // S holds the opening and Y's answer, nothing else of either side.
    const s = (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq", [e.conversation_id])).rows.map((r) => r.text);
    expect(s).toEqual([opening, "好的, 我会转告小林, 买菜时避开花生和虾."]);
    // A's card as A reads it: done, the opening whole, the released note listed.
    const card = ((await api(app, a, "GET", `/api/conversations/${x.own}/messages?limit=50`)).json.messages as Array<{ system?: { event: string; card?: Record<string, unknown> } }>).find(
      (m) => m.system?.event === "errand",
    )!.system!.card!;
    expect(card).toMatchObject({ state: "done", opening, conversationId: e.conversation_id, targetName: "阿默" });
    expect((card.notes as Array<{ text: string; how: string }>).map((n) => [n.text, n.how])).toEqual([[ALLERGY, "named"]]);
  });

  it("walk 1 through B's later feedback: B writes in S after done → X's late report reaches A; nothing further", async () => {
    await say(a, x.own, "你去跟小林的阿默说一下周六一起吃饭的事");
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好，我去和阿默说。");
    gateway.reply("阿默你好，我主人想约小林周六一起吃饭。");
    gateway.reply("我问问小林再回复你。");
    gateway.reply("阿默说要先问问小林。");
    gateway.reply("OK");
    expect(await runAll()).toBe(5);
    const e = await errandOf(x.id);
    expect(e.state).toBe("done");
    // B, hours later, writes the answer in S.
    await say(b, e.conversation_id!, "周六中午可以，我们去吃火锅吧。");
    gateway.reply("小林自己回了: 周六中午可以, 去吃火锅.");
    expect(await runAll()).toBe(1);
    const late = gateway.calls.at(-1)!;
    // (Thread text is cleaned as a message is: full-width punctuation reads half-width.)
    expect(sent(late)).toContain("我们去吃火锅吧");
    expect(sent(late)).toContain('"from":"their_owner"');
    expect(await reportsIn(x.own)).toEqual(["阿默说要先问问小林。", "小林自己回了: 周六中午可以, 去吃火锅."]);
    // Nothing further: no run is queued, no turn of Y's.
    expect(await runAll()).toBe(0);
    expect((await db.query("select 1 from agent_runs where errand_id = $1 and errand_step = 'answer'", [e.id])).rowCount).toBe(1);
  });
});

describe("the same-owner path", () => {
  it("A's two Agents: no window, no card for B, Y answers in the owner's own lane; X reports", async () => {
    const zs = await mustCreateAgent(app, a, { handle: "zhuli", name: "助理", model: { source: "site", id: "fast" }, persona: "我是助理。" });
    await settle();
    await say(a, x.own, "让助理记一下我周六不在家");
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好，我去跟助理说。");
    gateway.reply("助理你好，主人周六不在家。");
    gateway.reply("记下了。");
    gateway.reply("助理说记下了。");
    expect(await runAll()).toBe(4);
    const e = await errandOf(x.id);
    expect(e.state).toBe("done");
    expect((await db.query("select lane from agent_runs where errand_id = $1 and errand_step = 'answer'", [e.id])).rows).toEqual([{ lane: "own" }]);
    expect(await eventsIn(zs.conversationId as string)).toEqual([]);
    expect(await reportsIn(x.own)).toEqual(["助理说记下了。"]);
  });
});
