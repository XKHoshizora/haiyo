import { ONLY_THIS } from "../src/agents/friends/said-before.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NOTHING, type RunEnd } from "../src/agents/runtime/port.ts";
import { queueRun, type Announced } from "../src/agents/runs.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { paidReply } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect, type TestSocket } from "./helpers/ws.ts";

/**
 * The run of a reply an Agent makes unasked (lane `proactive`, batch 2D) once it is queued: what the group's other
 * members are told when it fails, and what is read again as it is admitted (its owner's switch, its proactive budget).
 * The run is queued as the decision queues one (agents/proactive/decide.ts: covering a person's message, called for by
 * nobody) and announced as its `act` announces it; the worker runs it by hand.
 */

const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 4000,
  dailyLimit: 20_000,
};
const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false, config: { judge: JUDGE } });

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
});

const FAST = { source: "site", id: "fast" } as const;
/** A paid model: an owner with no balance cannot pay for a reply on it (`no_quota` as it is admitted). */
const THINKER = { source: "site", id: "thinker" } as const;

interface Agent {
  id: string;
  ownerId: string;
  conversationId: string;
}

interface World {
  owner: Actor;
  member: Actor;
  third: Actor;
  g: string;
}

async function world(): Promise<World> {
  const [owner, member, third] = [await signUp(app, "owner"), await signUp(app, "member"), await signUp(app, "third")];
  return { owner, member, third, g: await group(app, owner, "team", [member, third]) };
}

/** A proactive Agent of `owner` named `handle` (on the site's free model unless `over` says otherwise), added to `conv` by its owner. */
async function agentIn(owner: Actor, handle: string, conv: string, over: Record<string, unknown> = {}): Promise<Agent> {
  const made = await mustCreateAgent(app, owner, { handle, name: handle, model: FAST, persona: "简短地回答。", proactive: true, ...over });
  const added = await api(app, owner, "POST", `/api/conversations/${conv}/members`, { principalId: made.id });
  if (added.status !== 201) throw new Error(`agentIn: ${added.status} ${JSON.stringify(added.json)}`);
  return { id: made.id, ownerId: owner.id, conversationId: made.conversationId };
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `pr${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};

/**
 * The reply of `agent` nobody asked for, covering message `seq` of `conv` (its origin; it answers no call, as the decision queues it:
 * T2 fix 1, F10), queued under the group's row and announced.
 */
async function unasked(agent: Agent, conv: string, seq: number): Promise<Announced> {
  const run = await db.tx(async (t) => {
    await lockConversation(t, conv);
    // Queued by hand, not by a judgement: whose message it answers is not known here (null, the safe side; Task 10b).
    return queueRun(t, agent, conv, seq, "human", { id: null, lane: "proactive" }, null, []);
  });
  app.agentPort.announce(run);
  return run;
}

/** The Agent's runs in `conv`, oldest first. */
const runsOf = async (agentId: string, conv: string) =>
  (
    await db.query<{ status: string; error: string | null; lane: string }>(
      "select status, error, lane from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at, id",
      [agentId, conv],
    )
  ).rows;

/** What `who` reads of the group's Agents' replies (`GET …/runs`). */
const runsRead = async (who: Actor, conv: string) => (await api(app, who, "GET", `/api/conversations/${conv}/runs`)).json.runs as Array<Record<string, unknown>>;

/** The state the member's socket was told of `agentId` once its reply stopped being one under way. */
const stateAfterReplying = async (s: TestSocket, conv: string, agentId: string) =>
  (await s.next((e) => e.type === "run" && e.conversationId === conv && e.agentId === agentId && e.state !== "replying")).state;

const POINT = 1_000_000;

/** A reply of `agent` nobody asked for, finished today in its own conversation and charged `micro`. */
const paidUnasked = (agent: Agent, micro: number) => paidReply(db, { agentId: agent.id, ownerId: agent.ownerId, conversationId: agent.conversationId, lane: "proactive", micro });

/** The notices of `conv` (every system message), oldest first. */
const noticesOf = async (conv: string) =>
  (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and kind = 'system' order by seq", [conv])).rows.map((r) => r.body);

/** What run `id` was charged. */
const chargedFor = async (id: string) =>
  (await db.query<{ charged: string }>("select coalesce(sum(free_micro + balance_micro), 0)::text as charged from usage_records where run_id = $1", [id])).rows[0]!.charged;

describe("a reply nobody asked for that fails", () => {
  it.each([
    ["no_quota, as it is admitted", "no_quota"],
    ["a provider error", "provider_unavailable"],
  ] as const)("%s: its owner is told as of any failure of theirs; the other members are told nothing failed", async (_what, error) => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g, error === "no_quota" ? { model: THINKER } : {});
    const [ownerS, memberS] = [await connect(app, w.owner), await connect(app, w.member)];
    await unasked(anna, w.g, await say(w.third, w.g, "今晚做什么菜好？"));
    if (error === "provider_unavailable") gateway.fail("provider_unavailable");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await runsOf(anna.id, w.g)).toEqual([{ status: "failed", error, lane: "proactive" }]);

    const mine = await ownerS.next((e) => e.type === "run" && e.conversationId === w.g && e.run?.status === "failed");
    expect(mine).toMatchObject({ agentId: anna.id, run: { status: "failed", error, retryable: true } });
    expect(await runsRead(w.owner, w.g)).toEqual([{ agentId: anna.id, state: "unavailable", run: expect.objectContaining({ status: "failed", error }) }]);

    expect(await stateAfterReplying(memberS, w.g, anna.id)).toBeNull();
    expect(memberS.events.some((e) => e.type === "run" && e.state === "unavailable")).toBe(false);
    for (const who of [w.member, w.third]) expect(await runsRead(who, w.g)).toEqual([]);
  });

  it("ended by recovery (released as the stale-run sweep or a restart ends it): the same", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    const memberS = await connect(app, w.member);
    await unasked(anna, w.g, await say(w.third, w.g, "今晚做什么菜好？"));
    const ticket = await app.agentPort.claimNext();
    expect(await app.agentPort.releaseRun(ticket!.id)).toBe(true);
    expect(await runsOf(anna.id, w.g)).toEqual([{ status: "failed", error: "provider_unavailable", lane: "proactive" }]);
    expect(await runsRead(w.owner, w.g)).toEqual([{ agentId: anna.id, state: "unavailable", run: expect.objectContaining({ status: "failed" }) }]);
    expect(await stateAfterReplying(memberS, w.g, anna.id)).toBeNull();
    expect(await runsRead(w.member, w.g)).toEqual([]);
  });

  it("a failed reply someone asked for — a mention, also one that waited behind an unasked reply — is shown to the members as before", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    const memberS = await connect(app, w.member);
    // A member's mention while the unasked reply is queued waits behind it; the unasked reply ends quietly as it begins, and the
    // mention gets its own reply (lane `others`), which fails.
    await unasked(anna, w.g, await say(w.third, w.g, "今晚做什么菜好？"));
    await say(w.member, w.g, "@anna 对，就问你");
    gateway.fail("provider_unavailable");
    while (await app.agentWorker.runOnce());
    expect(await runsOf(anna.id, w.g)).toEqual([
      { status: "cancelled", error: null, lane: "proactive" },
      { status: "failed", error: "provider_unavailable", lane: "others" },
    ]);
    expect(await stateAfterReplying(memberS, w.g, anna.id)).toBe("unavailable");
    expect(await runsRead(w.third, w.g)).toEqual([{ agentId: anna.id, state: "unavailable" }]);
  });

});

describe("its seed is its origin, never a call (T2 fix 1, F10)", () => {
  /** The Agent's runs in `conv`, oldest first: lane, what each covers and the calls it answers. */
  const assignments = async (agentId: string, conv: string) =>
    (
      await db.query(
        "select id, status, lane, covers_seq::int as covers, call_seqs::int[] as calls, origin_seq::int as origin from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at, id",
        [agentId, conv],
      )
    ).rows;

  it("its owner's 重试 of a failed one is the owner's own reply answering no call, with the same origin: no line about calls, nothing refused for the seed, and not retried twice", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    await say(w.member, w.g, "以后每天七点叫我");
    const seed = await say(w.third, w.g, "今晚做什么菜好？");
    await unasked(anna, w.g, seed);
    gateway.fail("provider_unavailable");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // What it is for is set apart from what was said before (friends/said-before.ts `ONLY_THIS`), in its retry too.
    const seedShown = (messages: unknown) => expect(JSON.stringify(messages)).toMatch(new RegExp(`以后每天七点叫我"\\},\\{"type":"text","text":"〔\\w+ 系统〕${ONLY_THIS}\\\\n〔[^"]+〕今晚做什么菜好？"\\}\\]`));
    seedShown(gateway.calls.at(-1)!.messages);
    const [failed] = await assignments(anna.id, w.g);
    // Its origin stated on its row (`origin_seq`: T2 fix 2, R1), never inferred from its shape.
    expect(failed).toMatchObject({ status: "failed", lane: "proactive", covers: seed, calls: [], origin: seed });
    // The seed's writer has a block with the owner since: the seed is no call, so nothing of the retry is refused for it.
    expect((await api(app, w.owner, "PUT", `/api/blocks/${w.third.id}`)).status).toBe(200);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.g}/runs/retry`, { runId: failed!.id })).status).toBe(201);
    const [, retry] = await assignments(anna.id, w.g);
    expect(retry).toMatchObject({ status: "queued", lane: "own", covers: seed, calls: [], origin: seed });
    // Its reply acknowledges, someone writes, then it answers: nothing quotes the seed as a call.
    const ticket = (await app.agentPort.claimNext())!;
    expect(ticket.id).toBe(retry!.id);
    const prepared = await app.agentPort.begin(ticket);
    if (!("call" in prepared)) throw new Error("begin ended the run");
    expect(await app.agentPort.acknowledge(ticket, { text: "我想想", reasoning: "" })).toBe("posted");
    await say(w.member, w.g, "我也在想");
    expect(await app.agentPort.post(ticket, { text: "今晚吃面。", reasoning: "", stopped: false, truncated: false })).toBe("posted");
    await app.agentPort.finish(ticket, { status: "done" }, null, NOTHING);
    expect((await assignments(anna.id, w.g)).map((r) => r.status)).toEqual(["failed", "done"]);
    const posted = (await db.query<{ body: { replyToSeq?: number; ack?: boolean } }>("select body from messages where conversation_id = $1 and sender_id = $2 and kind = 'text' order by seq", [w.g, anna.id])).rows;
    expect(posted.find((m) => !m.body.ack)!.body.replyToSeq).toBeUndefined();
    seedShown(prepared.call.messages);
    // Its system text is an unasked reply's: no line about calls, no instruction to answer whoever wrote @ it.
    const { system } = prepared.call;
    expect(system).not.toContain("条消息叫了你");
    expect(system).not.toContain("叫你，你才回复");
    expect(system).toContain("这次没有人点你的名");

    // Retried once already: a second 重试 of the same failure is refused.
    expect(await api(app, w.owner, "POST", `/api/conversations/${w.g}/runs/retry`, { runId: failed!.id })).toEqual({ status: 409, json: { error: "nothing_to_retry" } });
  });
});

describe("its message is recalled", () => {
  const recall = async (who: Actor, conv: string, seq: number) => expect((await api(app, who, "POST", `/api/conversations/${conv}/messages/${seq}/recall`, {})).status).toBe(200);
  const repliesOf = async (agentId: string, conv: string) => (await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [conv, agentId])).rowCount;

  it("before it begins: it is stopped, without a call; another message's recall leaves it", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    const earlier = await say(w.third, w.g, "在吗");
    const seed = await say(w.third, w.g, "谁知道哪家牙医好？");
    await unasked(anna, w.g, seed);
    const calls = gateway.calls.length;
    await recall(w.third, w.g, earlier);
    expect(await runsOf(anna.id, w.g)).toEqual([{ status: "queued", error: null, lane: "proactive" }]);
    await recall(w.third, w.g, seed);
    expect(await runsOf(anna.id, w.g)).toEqual([{ status: "stopped", error: null, lane: "proactive" }]);
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect(gateway.calls.length).toBe(calls);
  });

  it("while it is being written: it is never posted", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    const seed = await say(w.third, w.g, "谁知道哪家牙医好？");
    await unasked(anna, w.g, seed);
    const hold = gateway.hangAfter("中山路那家");
    const working = app.agentWorker.runOnce();
    await hold.reached;
    try {
      await recall(w.third, w.g, seed);
    } finally {
      hold.release("不错。");
      await working;
    }
    expect(await runsOf(anna.id, w.g)).toEqual([{ status: "stopped", error: null, lane: "proactive" }]);
    expect(await repliesOf(anna.id, w.g)).toBe(0);
  });

  it("after it failed: its owner's red line goes, and 重试 has nothing to answer", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    const seed = await say(w.third, w.g, "谁知道哪家牙医好？");
    const run = await unasked(anna, w.g, seed);
    gateway.fail("provider_unavailable");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await runsRead(w.owner, w.g)).toHaveLength(1);
    await recall(w.third, w.g, seed);
    expect(await runsRead(w.owner, w.g)).toEqual([]);
    expect(await api(app, w.owner, "POST", `/api/conversations/${w.g}/runs/retry`, { runId: run.run.id, agentId: anna.id })).toMatchObject({ status: 409, json: { error: "nothing_to_retry" } });
    expect(await runsOf(anna.id, w.g)).toHaveLength(1);
  });

  it("after its owner's own 重试 of it failed too: neither attempt is made again", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    const seed = await say(w.third, w.g, "谁知道哪家牙医好？");
    const retry = (runId: string) => api(app, w.owner, "POST", `/api/conversations/${w.g}/runs/retry`, { runId, agentId: anna.id });
    const first = await unasked(anna, w.g, seed);
    gateway.fail("provider_unavailable");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const second = await retry(first.run.id);
    expect(second.status).toBe(201);
    gateway.fail("provider_unavailable");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await recall(w.third, w.g, seed);
    expect(await runsRead(w.owner, w.g)).toEqual([]);
    for (const id of [first.run.id, second.json.run.id]) expect(await retry(id)).toMatchObject({ status: 409, json: { error: "nothing_to_retry" } });
    expect(await runsOf(anna.id, w.g)).toHaveLength(2);
  });

  it("after its model refused it and its owner gave the Agent another: 重试 would be offered again, but not for a message that is gone", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    const seed = await say(w.third, w.g, "谁知道哪家牙医好？");
    const run = await unasked(anna, w.g, seed);
    const retry = () => api(app, w.owner, "POST", `/api/conversations/${w.g}/runs/retry`, { runId: run.run.id, agentId: anna.id });
    gateway.fail("model_refused");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await retry()).toMatchObject({ status: 409, json: { error: "model_refused" } });
    expect((await api(app, w.owner, "PATCH", `/api/agents/${anna.id}`, { model: THINKER })).status).toBe(200);
    expect(await runsRead(w.owner, w.g)).toMatchObject([{ agentId: anna.id, run: { id: run.run.id, retryable: true } }]);
    await recall(w.third, w.g, seed);
    expect(await runsRead(w.owner, w.g)).toEqual([]);
    expect(await retry()).toMatchObject({ status: 409, json: { error: "nothing_to_retry" } });
    expect(await runsOf(anna.id, w.g)).toHaveLength(1);
  });

  it("once it is posted it stays, as any reply does", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    const seed = await say(w.third, w.g, "谁知道哪家牙医好？");
    await unasked(anna, w.g, seed);
    gateway.reply("中山路那家不错。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await recall(w.third, w.g, seed);
    expect(await runsOf(anna.id, w.g)).toEqual([{ status: "done", error: null, lane: "proactive" }]);
    expect(await repliesOf(anna.id, w.g)).toBe(1);
  });
});

describe("read again as it is admitted", () => {

  /** The worker takes the next queued run; no model is called. */
  const endsAtAdmission = async () => {
    const calls = gateway.calls.length;
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls);
  };

  it("the owner's number for others' use: of two queued in two groups below it, once others' use has reached it both end at admission — no call, no charge, nobody told", async () => {
    const w = await world();
    const g2 = await group(app, w.member, "second", [w.owner, w.third]);
    const anna = await agentIn(w.owner, "anna", w.g);
    expect((await api(app, w.owner, "PUT", "/api/me/others-limits", { points: "2" })).status).toBe(200);
    expect((await api(app, w.owner, "POST", `/api/conversations/${g2}/members`, { principalId: anna.id })).status).toBe(201);
    await paidUnasked(anna, 2 * POINT - 1);
    const first = await unasked(anna, w.g, await say(w.third, w.g, "问一"));
    const second = await unasked(anna, g2, await say(w.third, g2, "问二"));
    // Used while they wait (nothing is reserved against the number: only what is used counts).
    await paidUnasked(anna, 1);

    const [ownerS, memberS] = [await connect(app, w.owner), await connect(app, w.member)];
    const pushed = vi.spyOn(app.realtime, "pushAgentChanged");
    const notices = await noticesOf(g2);
    await endsAtAdmission();
    expect(await runsOf(anna.id, w.g)).toEqual([{ status: "cancelled", error: null, lane: "proactive" }]);
    expect(await chargedFor(first.run.id)).toBe("0");
    await endsAtAdmission();
    expect(await runsOf(anna.id, g2)).toEqual([{ status: "cancelled", error: null, lane: "proactive" }]);
    expect(await chargedFor(second.run.id)).toBe("0");
    // As any cancelled run of its owner's: its owner is pushed the run, the others the Agent's state, null; no notice.
    expect((await ownerS.next((e) => e.type === "run" && e.conversationId === g2 && e.run?.status === "cancelled")).run).toEqual({
      id: second.run.id,
      status: "cancelled",
      retryable: false,
    });
    expect(await stateAfterReplying(memberS, g2, anna.id)).toBeNull();
    expect(await noticesOf(g2)).toEqual(notices);
    expect(pushed).not.toHaveBeenCalled();
  });

  it("its owner turned proactive replies off meanwhile: it ends there", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    await unasked(anna, w.g, await say(w.third, w.g, "今晚做什么菜好？"));
    expect((await api(app, w.owner, "PATCH", `/api/agents/${anna.id}`, { proactive: false })).status).toBe(200);
    await endsAtAdmission();
    expect(await runsOf(anna.id, w.g)).toEqual([{ status: "cancelled", error: null, lane: "proactive" }]);
  });

  it("its owner lowered their number for others' use to today's use meanwhile: it ends there", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    await paidUnasked(anna, 3 * POINT);
    await unasked(anna, w.g, await say(w.third, w.g, "今晚做什么菜好？"));
    expect((await api(app, w.owner, "PUT", "/api/me/others-limits", { points: "3" })).status).toBe(200);
    await endsAtAdmission();
    expect(await runsOf(anna.id, w.g)).toEqual([{ status: "cancelled", error: null, lane: "proactive" }]);
  });

  it("a mention its owner made after the claim, the switch turned off meanwhile, is answered, as the owner's own", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    const judged = await say(w.third, w.g, "今晚做什么菜好？");
    await unasked(anna, w.g, judged);
    const ticket = await app.agentPort.claimNext();
    expect(ticket?.conversationId).toBe(w.g);
    const asked = await say(w.owner, w.g, "@anna 我也想知道");
    expect((await api(app, w.owner, "PATCH", `/api/agents/${anna.id}`, { proactive: false })).status).toBe(200);
    const calls = gateway.calls.length;
    const end = await app.agentPort.begin(ticket!);
    expect(end).toEqual({ status: "cancelled" });
    await app.agentPort.finish(ticket!, end as RunEnd, null, NOTHING);
    expect(gateway.calls.length).toBe(calls);
    gateway.reply("番茄炒蛋。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls + 1);
    const runs = await db.query("select status, lane, covers_seq::int as covers from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at, id", [
      anna.id,
      w.g,
    ]);
    expect(runs.rows).toEqual([
      { status: "cancelled", lane: "proactive", covers: judged },
      { status: "done", lane: "own", covers: asked },
    ]);
  });
});

describe("a mention noted between its claim and its beginning", () => {
  it("ends the reply nobody asked for there, quietly — no call, no charge — and the mention is answered once, by the follow-up, in its caller's lane", async () => {
    const w = await world();
    const anna = await agentIn(w.owner, "anna", w.g);
    const judged = await say(w.third, w.g, "今晚做什么菜好？");
    await unasked(anna, w.g, judged);
    const ticket = await app.agentPort.claimNext();
    const asked = await say(w.member, w.g, "@anna 对，就问你");
    const calls = gateway.calls.length;
    const end = await app.agentPort.begin(ticket!);
    expect(end).toEqual({ status: "cancelled" });
    await app.agentPort.finish(ticket!, end as RunEnd, null, NOTHING);
    expect(gateway.calls.length).toBe(calls);
    expect(await chargedFor(ticket!.id)).toBe("0");
    gateway.reply("番茄炒蛋。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls + 1);
    const runs = await db.query("select status, lane, caller_id as caller, covers_seq::int as covers from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at, id", [
      anna.id,
      w.g,
    ]);
    expect(runs.rows).toEqual([
      { status: "cancelled", lane: "proactive", caller: null, covers: judged },
      { status: "done", lane: "others", caller: w.member.id, covers: asked },
    ]);
    const replies = await db.query("select count(*)::int as n from messages where conversation_id = $1 and sender_id = $2", [w.g, anna.id]);
    expect(replies.rows[0].n).toBe(1);
  });
});
