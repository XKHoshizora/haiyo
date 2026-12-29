import { beforeEach, describe, expect, it, vi } from "vitest";
import { reserveFriendCalls } from "../src/agents/friends/judge.ts";
import { NEW_MARK, NOBODY, PICK } from "../src/agents/proactive/candidates.ts";
import { decideProactive } from "../src/agents/proactive/decide.ts";
import { createGroup } from "../src/conversations/groups.ts";
import { insertMessage } from "../src/messages/model.ts";
import { createModelGateway } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { byName, scriptedJudge } from "./helpers/judge.ts";
import { protocolStub, scriptedGateway, STUB_MODEL } from "./helpers/models.ts";

// Make the group through the real entrance. Nobody writes to get the scheduler going. Hold the worker back so
// we can distinguish asking, queueing and actually getting a first line through the guard and into the group.
const settings = hermetic(SITE_ENV, {
  social: { enabled: true }, friends: { groups: true, turnDelayMs: 0 }, agentOthersRunsPerMinute: 100,
  judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 } as never,
});
let n = 0;
const next = () => `open${++n}x`;
const model = { source: "site", id: "fast" };

describe("when a group gains its Agents", () => {
  const judge = scriptedJudge();
  const gateway = scriptedGateway();
  const { app, db } = useApp({
    ...settings, models: gateway, judge, agentWorker: false, proactive: { delayMs: 1 }, tools: true,
    webEngine: { name: "test", async searchWeb() { return { results: [] }; } },
  });
  const person = () => signUp(app, next());
  const idle = () => app.deps.proactive!.idle();
  const decide = (id: string, seq: number) => decideProactive({ db, judge, log: app.log, config: app.deps.config }, id, seq);

  beforeEach(() => {
    judge.calls.length = gateway.calls.length = 0;
    judge.answer(byName({}));
  });

  async function agent(owner: Actor, proactive = true) {
    const name = next();
    const made = await mustCreateAgent(app, owner, { handle: name, name, model, proactive });
    return { id: made.id as string, name, conversationId: made.conversationId as string };
  }

  async function mixed(owner: Actor) {
    const other = await person();
    await befriend(app, owner, other);
    return other;
  }

  async function group(owner: Actor, agents: { id: string }[], other?: Actor) {
    const made = await api(app, owner, "POST", "/api/conversations", {
      title: "g", memberIds: other ? [other.id] : [], agentIds: agents.map((a) => a.id),
    });
    expect(made.status).toBe(201);
    await idle();
    return made.json.id as string;
  }

  const runs = async (id: string) => (await db.query(
    "select agent_id, lane, origin_seq::int as origin, caller_id, call_seqs from agent_runs where conversation_id = $1", [id],
  )).rows;
  const oneRun = (agent: { id: string }, origin: number) =>
    [{ agent_id: agent.id, lane: "proactive", origin, caller_id: null, call_seqs: [] }];
  const waiting = async (id: string) => (await db.query("select waiting from agent_groups where conversation_id = $1", [id])).rows[0].waiting;
  const pickAt = (at: number) => {
    const questions = judge.calls[at]!.questions;
    expect(questions.map((q) => q.type)).toEqual(["choice"]);
    const q = questions[0]!;
    if (q.type !== "choice") throw new Error("missing choice");
    return q;
  };

  // Compare the data the model was actually sent, without ever printing the transcript. One system fact
  // accounts for the whole turn. A second turn, an example line appended to it or a canned post won't do.
  async function posted(id: string, speaker: { id: string }, at: number) {
    const statement = judge.calls[at]!.state.split(NEW_MARK).at(-1)!;
    const answer = next();
    judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0 }));
    gateway.reply(answer);
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    const sent = gateway.calls.at(-1)!.messages;
    if ((await db.query("select 1 from agent_groups where conversation_id = $1", [id])).rowCount) {
      const turn = gateway.calls.at(-1)!;
      expect(sent.map((m) => m.role)).toEqual(["user"]);
      const part = sent[0]!.parts[0]!;
      expect(sent[0]!.parts.length === 1 && part.type === "text" && /^〔\w+ 系统〕群里还没有人说话。$/.test(part.text)).toBe(true);
      expect(turn.system.includes("还没有人说话") && turn.system.includes("其他成员") && turn.system.includes("旁观")).toBe(true);
      expect(turn.tools?.map((t) => t.name).sort()).toEqual(["current_time", "read_file", "search_web"]);
      expect(["current_time", "read_file", "search_web"].every((name) => turn.system.includes(name))).toBe(true);
    } else {
      expect(sent.map((m) => m.role)).toEqual(["user"]);
      expect(sent[0]!.parts.length).toBe(1);
      const part = sent[0]!.parts[0]!;
      expect(part.type === "text" && part.text.replace(/^〔\w+ 系统〕(.*)$/s, "（系统：$1）") === statement).toBe(true);
    }
    expect((await db.query<{ text: string }>(
      "select body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' and sender_id = $2",
      [id, speaker.id],
    )).rows.filter((m) => m.text === answer).length).toBe(1);
  }

  it("one creation gives the ordinary pick all the Agents, the chosen Agent just the facts and nobody a place afterwards", async () => {
    const owner = await person();
    const a = await agent(owner), b = await agent(owner), c = await agent(owner);
    judge.answer(byName({ [b.name]: 1 }));
    const id = await group(owner, [a, b, c]);
    expect(judge.calls.length).toBe(1);
    expect(pickAt(0).key).toBe(PICK);
    expect(Object.keys(pickAt(0).options)).toEqual(["a1", "a2", "a3", NOBODY]);
    const state = judge.calls[0]!.state;
    expect(state.split(NEW_MARK).length).toBe(2);
    expect([a, b, c].every((m) => state.includes(m.name))).toBe(true);
    expect(await runs(id)).toEqual(oneRun(b, 3));
    await decide(id, 3);
    expect(judge.calls.length).toBe(1);
    const cause = await db.query("select triggered_by, group_cause, origin_seq::int as seq from agent_runs where conversation_id = $1", [id]);
    expect(cause.rows[0]).toMatchObject({ triggered_by: "notice", group_cause: { seq: cause.rows[0].seq, writer: "notice", why: "opening" } });
    await posted(id, b, 0);
    expect(await waiting(id)).toEqual([]);
    expect(await app.friends.tick()).toBe(0);
    expect(await runs(id)).toEqual(oneRun(b, 3));
    expect(judge.calls.some((call) => call.questions.some((q) => q.key.startsWith("addressed_")))).toBe(true);
  });

  // The scripted gateway will happily answer an empty list. Let the SDK build this request and check
  // what actually crossed the wire. Only the system knows the members. Nobody has written a line yet.
  it("the gateway can open a room of Agents before anyone has spoken", async () => {
    const owner = await person();
    const a = await agent(owner), b = await agent(owner);
    judge.answer(byName({ [a.name]: 1 }));
    const id = await group(owner, [a, b]);
    judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0 }));
    const stub = await protocolStub();
    const real = createModelGateway({ calls: createSlots(1), allowInsecureLocal: true });
    const stream = vi.spyOn(gateway, "stream").mockImplementationOnce((call, opening) => real.stream({
      // (A site model's call, whose key goes only to that model's origin (gateway `keyBound`): sent to the stub, the key is the stub's.)
      ...call, protocol: "openai_chat", baseUrl: stub.baseUrl, keyOrigins: [new URL(stub.baseUrl).origin], model: STUB_MODEL, apiKey: "stub", reasoning: "none",
    }, opening));
    try {
      expect(await app.agentWorker.runOnce()).toBe(true);
      await app.friends.idle();
      expect(stub.requests.length).toBe(1);
      const messages = stub.requests[0]!.body.messages;
      expect(messages.length).toBe(2);
      expect(messages[0].role === "system" && [a, b].every((m) => messages[0].content.includes(m.name))).toBe(true);
      expect(messages[1].role === "user" && /^〔\w+ 系统〕群里还没有人说话。$/.test(messages[1].content)).toBe(true);
      expect((await db.query("select 1 from messages where conversation_id = $1 and kind = 'text' and sender_id = $2", [id, a.id])).rowCount).toBe(1);
    } finally {
      stream.mockRestore();
      await stub.close();
    }
  });

  // Bring the stored time forward instead of sleeping or replacing the worker's own clock. The wait
  // starts at the creation, even when the two questions took time, and no replay gets a fresh draw.
  const due = async (id: string) => (await db.query<{ at: Date; seconds: number }>(
    `select r.not_before as at, extract(epoch from r.not_before - c.created_at)::float8 as seconds
       from conversations c join agent_runs r on r.conversation_id = c.id where c.id = $1`, [id],
  )).rows[0];
  // Keep the delayed opening marked, but make it due even when the database clock is ahead of the worker's.
  const arrive = (id: string) => db.query("update agent_runs set not_before = 'epoch' where conversation_id = $1 and not_before is not null", [id]);

  it("with a person seated the maker's chosen Agent waits one to three minutes from creation and a replay never redraws the wait", async () => {
    const owner = await person(), other = await mixed(owner);
    const a = await agent(owner), b = await agent(owner);
    const { change, conversationId: id } = await db.tx((t) => createGroup(t, owner.id, "g", [other.id], [a.id, b.id], true));
    judge.answer((state, questions) => byName(judge.calls.length === 1 ? {} : { [b.name]: 1 })(state, questions));
    let at;
    for (const pass of [1, 2]) {
      app.deps.conversations.publish(change, app.log);
      await idle();
      expect(judge.calls.length, String(pass)).toBe(2);
      expect(await runs(id)).toEqual(oneRun(b, 3));
      const turn = (await due(id))!;
      expect(turn.seconds).toBeGreaterThanOrEqual(60);
      expect(turn.seconds).toBeLessThanOrEqual(180);
      if (pass === 1) at = turn.at;
      else expect(turn.at).toEqual(at);
      expect(await app.agentWorker.runOnce()).toBe(false);
    }
    expect(judge.calls[0]!.state.includes(other.handle)).toBe(true);
    await arrive(id);
    await posted(id, b, 0);
  });

  it.each(["person", "Agent"])("a %s spoke while the maker's Agent waited so the opening vanishes without a call or a notice", async (who) => {
    const owner = await person(), other = await mixed(owner);
    const a = await agent(owner), b = await agent(owner, false);
    const id = await group(owner, [a, b], other);
    expect(await runs(id)).toEqual(oneRun(a, 3));
    expect(judge.calls.length).toBe(1);
    await db.tx((t) => insertMessage(t, id, who === "person" ? other.id : b.id, "text", { text: next() }, null));
    // By the time the message commits a call or a judgement about it can already need this
    // Agent's place. Waiting for the worker to discover the speech at the due time is too late.
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'cancelled'", [id])).rowCount).toBe(1);
    await arrive(id);
    await app.agentWorker.runOnce();
    expect(gateway.calls.length).toBe(0);
    expect((await db.query("select 1 from messages where conversation_id = $1 and seq > 4", [id])).rowCount).toBe(0);
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status in ('queued', 'running')", [id])).rowCount).toBe(0);
  });

  it("a person's question without a mention can get an immediate answer from the Agent whose opening was waiting", async () => {
    const owner = await person(), other = await mixed(owner), a = await agent(owner);
    const id = await group(owner, [a], other);
    expect((await due(id))!.seconds).toBeGreaterThanOrEqual(60);
    // The opening never spoke. A pick just over the ordinary threshold must work even within
    // the fuse's first seconds, with no surcharge left behind by the cancelled opening.
    judge.answer(byName({ [a.name]: app.deps.config.proactive.base.normal + 0.01 }));
    const sent = await api(app, other, "POST", `/api/conversations/${id}/messages`, { text: next(), clientTxn: next() });
    expect(sent.status).toBe(201);
    await idle();
    expect(judge.calls.length).toBe(2);
    const reply = await db.query(
      `select 1 from agent_runs where conversation_id = $1 and agent_id = $2 and lane = 'proactive'
         and origin_seq = 3 and status = 'queued' and not_before is null`, [id, a.id],
    );
    expect(reply.rowCount).toBe(1);
    gateway.reply(next());
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(1);
    expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [id, a.id])).rowCount).toBe(1);
  });

  it("a notice during the wait is no person's or Agent's word", async () => {
    const owner = await person(), other = await mixed(owner), a = await agent(owner);
    const id = await group(owner, [a], other);
    expect(await runs(id)).toEqual(oneRun(a, 2));
    await db.tx((t) => insertMessage(t, id, other.id, "system", { event: "group_renamed" }, null));
    await arrive(id);
    await posted(id, a, 0);
  });

  it("a question for the waiting Agent takes its place immediately and keeps the caller's own lane", async () => {
    const owner = await person(), other = await mixed(owner), a = await agent(owner);
    const id = await group(owner, [a], other);
    expect(await runs(id)).toEqual(oneRun(a, 2));
    const sent = await api(app, owner, "POST", `/api/conversations/${id}/messages`, { text: `@${a.name} ${next()}`, clientTxn: next() });
    expect(sent.status).toBe(201);
    await idle();
    const queued = await db.query("select lane from agent_runs where conversation_id = $1 and status = 'queued' and not_before is null", [id]);
    expect(queued.rows.map((r) => r.lane)).toEqual(["own"]);
    expect(judge.calls.length).toBe(1);
  });

  it("an Agent in a group with people can open on creation and a later join gives another Agent the same opportunity", async () => {
    const owner = await person(), other = await mixed(owner);
    const a = await agent(owner), b = await agent(other);
    judge.answer(byName({ [a.name]: 1 }));
    const id = await group(owner, [a], other);
    expect(await runs(id)).toEqual(oneRun(a, 2));
    await posted(id, a, 0);
    judge.answer(byName({ [b.name]: 1 }));
    const at = judge.calls.length;
    expect((await api(app, other, "POST", `/api/conversations/${id}/members`, { principalId: b.id })).status).toBe(201);
    await idle();
    expect(judge.calls.length).toBe(at + 1);
    expect(pickAt(at).instructions === pickAt(0).instructions).toBe(true);
    expect(Object.keys(pickAt(at).options).length).toBe(3);
    expect(judge.calls[at]!.state.includes(b.name)).toBe(true);
    expect((await runs(id)).length).toBe(2);
    await posted(id, b, at);
  });

  it("a pull with two arrivals asks once, can pick an existing member and never invokes the maker fallback", async () => {
    const owner = await person();
    const a = await agent(owner), b = await agent(owner), c = await agent(owner), d = await agent(owner);
    judge.answer(byName({ [b.name]: 1 }));
    const id = await group(owner, [a, b]);
    // End the first turn normally, so this is a genuinely later occasion in that same group.
    expect((await runs(id)).length).toBe(1);
    const first = (await runs(id))[0]!.agent_id;
    await posted(id, { id: first }, 0);
    const pull = async (memberIds: string[]) => {
      expect((await api(app, owner, "POST", `/api/agent-groups/${id}/members`, { memberIds })).status).toBe(200);
      await idle();
    };
    judge.answer(byName({}));
    const at = judge.calls.length;
    await pull([c.id, d.id]);
    expect(judge.calls.length).toBe(at + 1);
    expect([a, b, c, d].every((m) => judge.calls[at]!.state.includes(m.name))).toBe(true);
    // Nobody left a surcharge for this pull. The notice itself must still stop the replay.
    const last = await db.query("select seq from conversations where id = $1", [id]);
    await decide(id, Number(last.rows[0]!.seq));
    expect(judge.calls.length).toBe(at + 1);
    expect((await runs(id)).length).toBe(1);
    judge.answer(byName({ [c.name]: 1 }));
    await pull([(await agent(owner)).id]);
    expect((await runs(id)).some((r) => r.agent_id === c.id)).toBe(true);
  });

  it("two workers racing the same notice and a later replay share one question and one waiting opening", async () => {
    const owner = await person(), other = await mixed(owner), a = await agent(owner);
    const { conversationId: id } = await db.tx((t) => createGroup(t, owner.id, "g", [other.id], [a.id], true));
    await Promise.all([decide(id, 2), decide(id, 2)]);
    await decide(id, 2);
    expect(judge.calls.length).toBe(1);
    expect(await runs(id)).toEqual(oneRun(a, 2));
  });

  it("only the maker's able Agents enter one further Choice and the top option wins even below the ordinary threshold", async () => {
    const owner = await person(), other = await mixed(owner);
    const a = await agent(owner), b = await agent(owner), off = await agent(owner, false), paused = await agent(owner), theirs = await agent(other);
    await db.query("update agents set paused = true where principal_id = $1", [paused.id]);
    expect((await api(app, owner, "POST", "/api/agent-friends", { agentId: a.id, with: theirs.id })).status).toBe(201);
    judge.answer((state, questions) => byName(judge.calls.length === 1 ? {} : { [a.name]: 0.49, [b.name]: 0.51 })(state, questions));
    const id = await group(owner, [off, a, paused, theirs, b]);
    expect(judge.calls.length).toBe(2);
    const ordinary = pickAt(0), opening = pickAt(1);
    expect(Object.keys(ordinary.options).length).toBe(4);
    expect(Object.hasOwn(opening.options, NOBODY)).toBe(false);
    expect(opening.instructions !== ordinary.instructions).toBe(true);
    const offered = Object.values(opening.options);
    expect(offered.length).toBe(2);
    expect(offered.every((d) => Object.values(ordinary.options).includes(d) && !d.includes(theirs.name))).toBe(true);
    expect(await runs(id)).toEqual(oneRun(b, 5));
    await decide(id, 5);
    expect(judge.calls.length).toBe(2);
  });

  it("the ordinary pick can give another owner's Agent the first word", async () => {
    const owner = await person(), other = await mixed(owner);
    const a = await agent(owner), b = await agent(other);
    expect((await api(app, owner, "POST", "/api/agent-friends", { agentId: a.id, with: b.id })).status).toBe(201);
    judge.answer(byName({ [b.name]: 1 }));
    const id = await group(owner, [a, b]);
    expect(judge.calls.length).toBe(1);
    expect(await runs(id)).toEqual(oneRun(b, 2));
  });

  it("one able Agent of the maker opens without a Choice", async () => {
    const owner = await person(), a = await agent(owner, false), b = await agent(owner);
    const id = await group(owner, [a, b]);
    expect(judge.calls.length).toBe(1);
    expect(await runs(id)).toEqual(oneRun(b, 2));
  });

  it("a zero-price Agent can open a group and finish at zero when the maker has no points", async () => {
    const owner = await person(), a = await agent(owner), b = await agent(owner, false);
    const config = app.deps.config;
    const original = config.siteModels;
    const allowance = config.freeDailyMicro;
    try {
      config.freeDailyMicro = 0n;
      config.siteModels = original.map((m) => m.id === model.id ? { ...m, tier: "none", inputMicroPerToken: 0, outputMicroPerToken: 0 } : m);
      const id = await group(owner, [a, b]);
      expect(await runs(id)).toEqual(oneRun(a, 2));
      await posted(id, a, 0);
      expect((await db.query("select cost_micro::text as cost from usage_records where agent_id = $1", [a.id])).rows).toEqual([{ cost: "0" }]);
    } finally {
      config.siteModels = original;
      config.freeDailyMicro = allowance;
    }
  });

  it("the maker cannot offer an Agent that needs paid points when only the daily allowance is left", async () => {
    const owner = await person(), a = await agent(owner);
    const paid = await mustCreateAgent(app, owner, { proactive: true, model: { source: "site", id: "thinker" } });
    await db.query("update accounts set balance_micro = 0 where principal_id = $1", [owner.id]);
    const id = await group(owner, [paid, a]);
    expect(judge.calls.length).toBe(1);
    expect(Object.keys(pickAt(0).options).length).toBe(2);
    expect(await runs(id)).toEqual(oneRun(a, 2));
  });

  it("an Agent that won the pick below its threshold cannot come back as a maker's opening", async () => {
    const owner = await person(), a = await agent(owner), b = await agent(owner);
    judge.answer(byName({ [a.name]: 0.45, [b.name]: 0.1 }));
    const id = await group(owner, [a, b]);
    expect(judge.calls.length).toBe(1);
    expect(await runs(id)).toEqual([]);
  });

  it("a new group with no points for others spends no judgement and has no opening", async () => {
    const owner = await person(), a = await agent(owner), b = await agent(owner);
    await db.query("update accounts set others_points_micro = 1000000 where principal_id = $1", [owner.id]);
    await db.query(
      `with paid as (
         insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, finished_at, source, model, charge_to, money_rule, lane)
         values ('reply', $1, $2, $3, 'done', 0, now(), 'site', 'fast', 'balance', 1, 'proactive') returning id)
       insert into usage_records (owner_id, agent_id, run_id, purpose, source, model, cost_micro, balance_micro, outcome)
       select $3, $2, id, 'reply', 'site', 'fast', 1000000, 1000000, 'done' from paid`, [a.conversationId, a.id, owner.id],
    );
    const id = await group(owner, [a, b]);
    expect(judge.calls.length).toBe(0);
    expect(await runs(id)).toEqual([]);
  });

  it.each(["owner", "share"])("when the %s allowance is gone neither question is asked and the first able Agent opens", async (limit) => {
    const owner = await person(), a = await agent(owner), b = await agent(owner);
    const { conversationId: id } = await db.tx((t) => createGroup(t, owner.id, next(), [], [a.id, b.id], true));
    // Spend the last unit on a guard. For the shared ceiling spend it on someone else's, so
    // the maker has their whole allowance left. Neither refusal should charge the site again.
    const config = { ...app.deps.config, friends: { ...app.deps.config.friends, judgePerOwnerDay: 1, judgeShare: 0.001, startShare: 0 } };
    if (limit === "owner") config.friends.judgeShare = 1;
    const deps = { db, judge, log: app.log, config };
    expect(await reserveFriendCalls(deps, limit === "owner" ? owner.id : (await person()).id, 1, "guard")).toBeNull();
    judge.answer(byName({ [b.name]: 1 }));
    await decideProactive(deps, id, 2);
    expect(judge.calls.length).toBe(0);
    expect((await db.query("select calls from judge_usage")).rows).toEqual([{ calls: 1 }]);
    expect(await runs(id)).toEqual(oneRun(a, 2));
  });

  it.each(["owner", "share", "neither"])("the pick and the maker's Choice each reserve once when the pick exhausts %s", async (limit) => {
    const owner = await person(), a = await agent(owner), b = await agent(owner);
    const { conversationId: id } = await db.tx((t) => createGroup(t, owner.id, next(), [], [a.id, b.id], true));
    const friends = { ...app.deps.config.friends, judgePerOwnerDay: limit === "owner" ? 1 : 2, judgeShare: limit === "share" ? 0.001 : 1, startShare: 0 };
    const config = { ...app.deps.config, friends };
    judge.answer((state, questions) => byName(judge.calls.length === 1 ? {} : { [b.name]: 1 })(state, questions));
    let asked = 0;
    await decideProactive({ db, judge, log: app.log, config, onAsk: () => { asked++; } }, id, 2);
    const calls = limit === "neither" ? 2 : 1;
    expect(judge.calls.length).toBe(calls);
    expect(asked).toBe(calls);
    expect((await db.query("select calls from judge_usage")).rows).toEqual([{ calls }]);
    expect((await db.query("select continue_calls, start_calls from friend_judge_usage where owner_id = $1", [owner.id])).rows)
      .toEqual([{ continue_calls: calls, start_calls: 0 }]);
    expect(await runs(id)).toEqual(oneRun(calls === 2 ? b : a, 2));
  });

  it("the last judgement of the day leaves no call for the maker's Choice", async () => {
    const owner = await person(), a = await agent(owner), b = await agent(owner);
    const { conversationId: id } = await db.tx((t) => createGroup(t, owner.id, "g", [], [a.id, b.id], true));
    // Leave the entire one-call day to friend chats: the usual fraction would refuse even the pick.
    const config = { ...app.deps.config, judge: { ...app.deps.config.judge!, dailyLimit: 1 }, friends: { ...app.deps.config.friends, judgeShare: 1 } };
    await decideProactive({ db, judge, log: app.log, config }, id, 2);
    expect(judge.calls.length).toBe(1);
    expect(await runs(id)).toEqual(oneRun(a, 2));
  });

  it.each(["minute", "active", "fuse", "halt", "paused", "external", "stopped", "disabled"])("a notice still respects the %s guard", async (guard) => {
    const owner = await person(), other = await mixed(owner), a = await agent(owner);
    const { conversationId: id } = await db.tx((t) => createGroup(t, owner.id, "g", [other.id], [a.id], true));
    if (guard === "minute" || guard === "fuse" || guard === "active") {
      await db.query(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, finished_at, lane)
         select 'reply', $1, $2, $3, $4, 0, case when $4 = 'done' then now() end, $5 from generate_series(1, $6::int)`,
        [id, a.id, owner.id, guard === "active" ? "queued" : "done", guard === "fuse" ? "proactive" : "others",
          guard === "minute" ? app.deps.config.agentOthersRunsPerMinute : 1],
      );
    }
    if (guard === "halt") await db.query("update conversations set agents_halted_seq = seq where id = $1", [id]);
    if (guard === "paused") await db.query("update agents set paused = true where principal_id = $1", [a.id]);
    if (guard === "stopped") await db.query("update memberships set group_stopped = true where conversation_id = $1 and principal_id = $2", [id, a.id]);
    if (guard === "external") await db.query("update agents set producer = 'external', model_source = null, site_model_id = null where principal_id = $1", [a.id]);
    if (guard === "disabled") await db.query("update agents set disabled_at = now() where principal_id = $1", [a.id]);
    const before = (await runs(id)).length;
    await decide(id, 2);
    expect((await runs(id)).length).toBe(before);
    expect(judge.calls.length).toBe(["minute", "active", "fuse"].includes(guard) ? 1 : 0);
  });

  it("a group cannot open after the winner's proactive switch goes off in the queue", async () => {
    const owner = await person(), a = await agent(owner), b = await agent(owner, false);
    const id = await group(owner, [a, b]);
    expect(await runs(id)).toEqual(oneRun(a, 2));
    await db.query("update agents set proactive = false where principal_id = $1", [a.id]);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(0);
    expect(await waiting(id)).toEqual([]);
  });

  it("nobody opens for the maker if the only able Agent belongs to someone else", async () => {
    const owner = await person(), other = await mixed(owner);
    const a = await agent(owner, false), b = await agent(other);
    expect((await api(app, owner, "POST", "/api/agent-friends", { agentId: a.id, with: b.id })).status).toBe(201);
    const id = await group(owner, [a, b]);
    expect(judge.calls.length).toBe(1);
    expect(await runs(id)).toEqual([]);
  });

  it("an unreachable model leaves the first able Agent in selection order to open", async () => {
    const owner = await person();
    const agents = [await agent(owner), await agent(owner)].sort((a, b) => b.id.localeCompare(a.id));
    judge.answer(() => new Error("offline"));
    const id = await group(owner, agents);
    expect(judge.calls.length).toBe(1);
    expect(await runs(id)).toEqual(oneRun(agents[0]!, 2));
  });

  it("a person speaking during the question makes the answer and the fallback stale", async () => {
    const owner = await person(), a = await agent(owner), b = await agent(owner);
    const { conversationId: id } = await db.tx((t) => createGroup(t, owner.id, "g", [], [a.id, b.id], true));
    const ask = judge.ask;
    vi.spyOn(judge, "ask").mockImplementationOnce(async (...args) => {
      await db.tx((t) => insertMessage(t, id, owner.id, "text", { text: next() }, null));
      return ask(...args);
    });
    await decide(id, 2);
    expect(judge.calls.length).toBe(1);
    expect(await runs(id)).toEqual([]);
  });
});

describe("without a configured decision model", () => {
  const { app, db } = useApp({
    ...hermetic(SITE_ENV, { social: { enabled: true }, friends: { groups: true } }),
    judge: null, agentWorker: false, proactive: { delayMs: 1 },
  });

  it("the first able Agent in selection order opens a new group with only watchers", async () => {
    const owner = await signUp(app, next());
    const agents = [];
    // A switch already on survives a missing judge. The settings route rightly refuses turning
    // it on *after* that loss, so reproduce the earlier state without changing the route.
    for (const proactive of [false, true, true]) {
      const made = await mustCreateAgent(app, owner, { model });
      if (proactive) await db.query("update agents set proactive = true where principal_id = $1", [made.id]);
      agents.push(made);
    }
    const made = await api(app, owner, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: agents.map((m) => m.id) });
    expect(made.status).toBe(201);
    await app.deps.proactive?.idle();
    const found = await db.query("select 1 from agent_runs where conversation_id = $1 and agent_id = $2 and lane = 'proactive'", [made.json.id, agents[1]!.id]);
    expect(found.rowCount).toBe(1);
  });
});

describe("the maker's opening when no judgement can be asked", () => {
  const judge = scriptedJudge();
  const { app, db } = useApp({
    ...settings, config: { ...settings.config, proactive: { ...settings.config.proactive!, perSenderHour: 1 } },
    judge, agentWorker: false, proactive: { delayMs: 1 },
  });

  it("when the sender's judgements are spent a creation still gets its opening without another call", async () => {
    const owner = await signUp(app, next()), other = await signUp(app, next());
    await befriend(app, owner, other);
    const a = await mustCreateAgent(app, owner, { handle: next(), proactive: true, model });
    const b = await mustCreateAgent(app, owner, { handle: next(), proactive: true, model });
    judge.answer(byName({}));
    for (const selected of [[a.id], [b.id, a.id]]) {
      const made = await api(app, owner, "POST", "/api/conversations", { title: next(), memberIds: [other.id], agentIds: selected });
      expect(made.status).toBe(201);
      await app.deps.proactive!.idle();
      expect(judge.calls.length).toBe(1);
      expect((await db.query(
        "select 1 from agent_runs where conversation_id = $1 and agent_id = $2 and not_before is not null", [made.json.id, selected[0]],
      )).rowCount).toBe(1);
    }
  });
});

describe("a person's group that has no need of Agent friendships", () => {
  const { app, db } = useApp({
    ...hermetic(SITE_ENV, { social: { enabled: false }, friends: { groups: false } }),
    judge: null, agentWorker: false, proactive: { delayMs: 1 },
  });

  it("the maker's own Agent may still open after the wait if the decision model is gone", async () => {
    const owner = await signUp(app, next()), other = await signUp(app, next());
    await befriend(app, owner, other);
    const a = await mustCreateAgent(app, owner, { model });
    await db.query("update agents set proactive = true where principal_id = $1", [a.id]);
    const made = await api(app, owner, "POST", "/api/conversations", { title: next(), memberIds: [other.id], agentIds: [a.id] });
    expect(made.status).toBe(201);
    await vi.waitFor(async () => {
      expect((await db.query(
        "select 1 from agent_runs where conversation_id = $1 and agent_id = $2 and not_before is not null", [made.json.id, a.id],
      )).rowCount).toBe(1);
    });
  });
});
