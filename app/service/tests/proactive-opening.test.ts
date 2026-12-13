import { beforeEach, describe, expect, it, vi } from "vitest";
import { NEW_MARK, NOBODY, PICK } from "../src/agents/proactive/candidates.ts";
import { decideProactive } from "../src/agents/proactive/decide.ts";
import { createGroup } from "../src/conversations/groups.ts";
import { insertMessage } from "../src/messages/model.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { byName, scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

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
  const { app, db } = useApp({ ...settings, models: gateway, judge, agentWorker: false, proactive: { delayMs: 1 } });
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
    return { id: made.id as string, name };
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
    judge.answer(() => ({ "ask_*": 0 }));
    gateway.reply(answer);
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    const sent = gateway.calls.at(-1)!.messages;
    expect(sent.map((m) => m.role)).toEqual(["user"]);
    expect(sent[0]!.parts.length).toBe(1);
    const part = sent[0]!.parts[0]!;
    expect(part.type === "text" && part.text === statement).toBe(true);
    expect((await db.query(
      "select 1 from messages where conversation_id = $1 and kind = 'text' and sender_id = $2 and body ->> 'text' = $3",
      [id, speaker.id, answer],
    )).rowCount).toBe(1);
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
    await posted(id, b, 0);
    expect(await waiting(id)).toEqual([]);
    expect(await app.friends.tick()).toBe(0);
    expect(await runs(id)).toEqual(oneRun(b, 3));
    expect(judge.calls.some((call) => call.questions.some((q) => q.key.startsWith("ask_")))).toBe(true);
  });

  // Bring the stored time forward instead of sleeping or replacing the worker's own clock. The wait
  // starts at the creation, even when the two questions took time, and no replay gets a fresh draw.
  const due = async (id: string) => (await db.query<{ at: Date; seconds: number }>(
    `select r.not_before as at, extract(epoch from r.not_before - c.created_at)::float8 as seconds
       from conversations c join agent_runs r on r.conversation_id = c.id where c.id = $1`, [id],
  )).rows[0];
  const arrive = (id: string) => db.query("update agent_runs set not_before = now() - interval '1 second' where conversation_id = $1 and not_before is not null", [id]);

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
    await arrive(id);
    await app.agentWorker.runOnce();
    expect(gateway.calls.length).toBe(0);
    expect((await db.query("select 1 from messages where conversation_id = $1 and seq > 4", [id])).rowCount).toBe(0);
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status in ('queued', 'running')", [id])).rowCount).toBe(0);
  });

  it("a notice during the wait is no person's or Agent's word", async () => {
    const owner = await person(), other = await mixed(owner), a = await agent(owner);
    const id = await group(owner, [a], other);
    expect(await runs(id)).toEqual(oneRun(a, 2));
    await db.tx((t) => insertMessage(t, id, other.id, "system", { event: "group_renamed" }, null));
    await arrive(id);
    await posted(id, a, 0);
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
