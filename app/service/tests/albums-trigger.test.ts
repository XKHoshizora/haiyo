import { describe, expect, it } from "vitest";
import { createAgentPort, type Toolbox } from "../src/agents/port-impl.ts";
import type { RunTicket } from "../src/agents/runtime/port.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import { RunRefs, takeCites } from "../src/agents/tools/refs.ts";
import { othersByPerson, othersUseToday } from "../src/metering/others.ts";
import { IMAGE_TOKENS } from "../src/metering/prices.ts";
import { citesOf } from "../src/messages/lookups.ts";
import type { ModelCall, ToolSpec } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, PNG, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { grant } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * Several attachments in one message, step 1 (design 2026-12-01 §6.1, §6.5, §7.1; §10 "Step 1"): through the real album route (switch
 * on), the real trigger, port and worker. One trigger per committed album per addressed Agent, each Agent's call decided on its own and a
 * refusal told per Agent on the sender's album; a reply with three tool rounds over an album of images is charged for its images on each
 * of its four calls; a citation of an album's file keeps that file's `attachmentId` beside its message, stored and on the wire.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, ATTACHMENTS_PER_MESSAGE: "10", AGENTS: JSON.stringify({ autoRetryDelaysMs: [] }) }, models: gateway, agentWorker: false });

/** The calls that may wait per pair (runs.ts `DEFERRED_PER_PAIR`). */
const DEFERRED_PER_PAIR = 8;
const FAST = { source: "site", id: "fast" } as const;
/** A site model that sees images (`fast` does not). */
const THINKER = { source: "site", id: "thinker" } as const;
let txn = 0;

const upload = async (who: Actor, conv: string, name: string): Promise<string> => {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([
      name.endsWith(".png") ? { name: "file", filename: name, type: "image/png", data: PNG } : { name: "file", filename: name, type: "text/plain", data: `内容 ${name}` },
    ]),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
};
/** An album of `names` by `who` in `conv` through the album route: the answer's message and the files' ids, in the picker's order. */
const album = async (who: Actor, conv: string, names: string[], text?: string) => {
  const ids: string[] = [];
  for (const name of names) ids.push(await upload(who, conv, name));
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/albums`, { clientTxn: `at${++txn}`, attachmentIds: ids, ...(text === undefined ? {} : { text }) });
  expect(sent.status, JSON.stringify(sent.json)).toBe(201);
  return { message: sent.json.message as { seq: number; refused?: unknown }, ids };
};
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `at${++txn}` });
  expect(sent.status, JSON.stringify(sent.json)).toBe(201);
  return sent.json.message.seq as number;
};

const runsOf = async (agentId: string, conv: string) =>
  (
    await db.query<{ status: string; calls: number[] | null }>(
      "select status, call_seqs::int[] as calls from agent_runs where agent_id = $1 and conversation_id = $2 and purpose = 'reply' order by created_at, id",
      [agentId, conv],
    )
  ).rows;
const waiting = async (agentId: string, conv: string) =>
  (await db.query<{ seq: number }>("select message_seq::int as seq from deferred_calls where agent_id = $1 and conversation_id = $2 order by message_seq", [agentId, conv])).rows.map((r) => r.seq);
/** The Agent's queued run in `conv`, made running as the worker's claim makes it. */
const claim = async (agentId: string, conv: string): Promise<RunTicket> => {
  const { rows } = await db.query<{ id: string; owner_id: string }>(
    "update agent_runs set status = 'running', started_at = now() where agent_id = $1 and conversation_id = $2 and status = 'queued' returning id, owner_id",
    [agentId, conv],
  );
  return { id: rows[0]!.id, agentId, ownerId: rows[0]!.owner_id, conversationId: conv };
};
const cancelAll = (agentId: string) =>
  Promise.all([
    db.query("delete from deferred_calls where agent_id = $1", [agentId]),
    db.query("update agent_runs set status = 'cancelled', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [agentId]),
  ]);
/** How many files are linked to message `seq` of `conv`. */
const linked = async (conv: string, seq: number) =>
  Number((await db.query<{ n: string }>("select count(*) n from attachments a join messages m on m.id = a.message_id where m.conversation_id = $1 and m.seq = $2", [conv, seq])).rows[0]!.n);
const textsOf = (call: ModelCall): string[] => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
const imagesOf = (call: ModelCall): number => call.messages.flatMap((m) => m.parts.filter((p) => p.type === "image")).length;

let n = 0;
/** A group of an owner (with points), mia and ned, with the owner's Agent in it. */
async function world() {
  const tag = `${++n}${Math.floor(Math.random() * 1e6)}`;
  const [owner, mia, ned] = [await signUp(app, `ato${tag}`), await signUp(app, `atm${tag}`), await signUp(app, `atn${tag}`)];
  await grant(db, owner.id, 5_000n * 1_000_000n);
  const g = await group(app, owner, "楼里的群", [mia, ned]);
  const agent = (await mustCreateAgent(app, owner, { handle: `ath${tag}`, name: "小助手", model: THINKER, persona: "你是小助手。" })) as { id: string; conversationId: string };
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
  return { owner, mia, ned, g, agent, at: `@ath${tag}` };
}

describe("§6.1: one trigger per committed album per addressed Agent", () => {
  it("Agent idle: one run for the whole album, one model call carrying every file in the sender's order, one reply", async () => {
    const w = await world();
    const { message } = await album(w.mia, w.g, ["a.png", "b.txt", "c.txt"], `${w.at} 这些都是什么文件？`);
    expect(await runsOf(w.agent.id, w.g)).toEqual([{ status: "queued", calls: [message.seq] }]);
    const first = gateway.calls.length;
    gateway.reply("一张图和两个文本文件。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect(gateway.calls.length - first).toBe(1);
    const call = gateway.calls.at(-1)!;
    expect(imagesOf(call)).toBe(1);
    const texts = textsOf(call).join("\n");
    expect([texts.indexOf("a.png") < texts.indexOf("b.txt"), texts.indexOf("b.txt") < texts.indexOf("c.txt")]).toEqual([true, true]);
    expect(texts).toContain("内容 b.txt");
    const replies = await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [w.g, w.agent.id]);
    expect(replies.rowCount).toBe(1);
  });

  it("a reply of the same caller queued, unclaimed, nothing waiting: the album is folded into it", async () => {
    const w = await world();
    const text = await say(w.mia, w.g, `${w.at} 帮我看看下面的文件`);
    const { message } = await album(w.mia, w.g, ["a.txt", "b.txt"], `${w.at} 就是这些`);
    expect(await runsOf(w.agent.id, w.g)).toEqual([{ status: "queued", calls: [text, message.seq] }]);
    expect(await waiting(w.agent.id, w.g)).toEqual([]);
    await cancelAll(w.agent.id);
  });

  it("a reply under way: an album of ten takes one waiting slot, not ten", async () => {
    const w = await world();
    await say(w.owner, w.g, `${w.at} 先问一句`);
    await claim(w.agent.id, w.g);
    const { message } = await album(w.mia, w.g, Array.from({ length: 10 }, (_, i) => `f${i + 1}.txt`), `${w.at} 这十个文件`);
    expect(await waiting(w.agent.id, w.g)).toEqual([message.seq]);
    expect(message).not.toHaveProperty("refused");
    await cancelAll(w.agent.id);
  });

  it(`${DEFERRED_PER_PAIR} already waiting: 201, the album stored with every file, this Agent's call refused too_often on the sender's copy only`, async () => {
    const w = await world();
    await say(w.owner, w.g, `${w.at} 零`);
    await claim(w.agent.id, w.g);
    for (let i = 0; i < DEFERRED_PER_PAIR; i++) await say(w.owner, w.g, `${w.at} ${i}`);
    const { message, ids } = await album(w.mia, w.g, ["a.txt", "b.txt", "c.txt"], `${w.at} 多一个`);
    expect(message.refused).toEqual([{ agentId: w.agent.id, reason: "too_often" }]);
    expect(await linked(w.g, message.seq)).toBe(ids.length);
    expect((await waiting(w.agent.id, w.g)).length).toBe(DEFERRED_PER_PAIR);
    const read = async (who: Actor) => (await api(app, who, "GET", `/api/conversations/${w.g}/messages/${message.seq}`)).json.message;
    expect((await read(w.mia)).refused).toEqual([{ agentId: w.agent.id, reason: "too_often" }]);
    expect(await read(w.ned)).not.toHaveProperty("refused");
    await cancelAll(w.agent.id);
  });

  it("two Agents mentioned: each decided on its own — one runs, the other (eight waiting) is refused; one refusal line", async () => {
    const w = await world();
    const other = (await mustCreateAgent(app, w.owner, { handle: `${w.at.slice(1)}b`, name: "二号", model: FAST, persona: "你是二号。" })) as { id: string };
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.g}/members`, { principalId: other.id })).status).toBe(201);
    await say(w.owner, w.g, `${w.at} 零`);
    await claim(w.agent.id, w.g);
    for (let i = 0; i < DEFERRED_PER_PAIR; i++) await say(w.owner, w.g, `${w.at} ${i}`);
    const { message } = await album(w.mia, w.g, ["a.txt", "b.txt"], `${w.at} ${w.at}b 你们看看`);
    expect(message.refused).toEqual([{ agentId: w.agent.id, reason: "too_often" }]);
    expect(await runsOf(other.id, w.g)).toEqual([{ status: "queued", calls: [message.seq] }]);
    await cancelAll(w.agent.id);
    await cancelAll(other.id);
  });

  it("the owner over their own minute: the album is stored with every file and its reply is a failed run, rate_limited, as for a text — no model call, no refusal line", async () => {
    const owner = await signUp(app, `atmin${++n}`);
    const agent = (await mustCreateAgent(app, owner, { handle: `atmin${n}x`, name: "小助手", model: FAST, persona: "简短地回答。" })) as { id: string; conversationId: string };
    const own = agent.conversationId;
    // The owner's replies of the last minute, as many as the limit allows (`AGENT_RUNS_PER_MINUTE`).
    await db.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, created_at, started_at, finished_at)
       select 'reply', $1, $2, $3, 'done', 0, now() - interval '30 seconds', now() - interval '30 seconds', now() - interval '29 seconds'
         from generate_series(1, $4)`,
      [own, agent.id, owner.id, app.deps.config.agentRunsPerMinute],
    );
    const { message, ids } = await album(owner, own, ["a.txt", "b.txt", "c.txt"], "这三个文件是什么？");
    expect(message).not.toHaveProperty("refused");
    expect(await linked(own, message.seq)).toBe(ids.length);
    const limited = await db.query<{ status: string; error: string | null; covers: number }>(
      "select status, error, covers_seq::int as covers from agent_runs where agent_id = $1 and status <> 'done'",
      [agent.id],
    );
    expect(limited.rows).toEqual([{ status: "failed", error: "rate_limited", covers: message.seq }]);
    const first = gateway.calls.length;
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect(gateway.calls.length).toBe(first);
  });
});

describe("§6.5: a reply with three tool rounds over an album of images", () => {
  const CLOCK: ToolSpec = { name: "clock", description: "现在几点。", parameters: { type: "object", properties: { n: { type: "number" } } } };
  const toolbox: Toolbox = {
    offer: () => ({ tools: [CLOCK], perTool: { clock: 6 }, kinds: { clock: "time" } }),
    run: async () => ({ output: { now: "2026-12-03T00:00:00Z" } }),
  };
  function toolWorker(): AgentWorker {
    const { db: pool, blobs, conversations, reads, config } = app.deps;
    const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox });
    return createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
  }
  /** The owner's account balance and the free allowance they used today (`free_usage`), in micro-points. */
  const wallet = async (ownerId: string) => {
    const { rows } = await db.query<{ balance: string; free: string }>(
      `select (select balance_micro::text from accounts where principal_id = $1) as balance,
              (select coalesce(sum(used_micro), 0)::text from free_usage where owner_id = $1) as free`,
      [ownerId],
    );
    return { balance: BigInt(rows[0]!.balance), free: BigInt(rows[0]!.free) };
  };
  /** The one usage record of run `runId`: its input tokens, whether estimated, and what it took from the free allowance and the balance. */
  const recordOf = async (runId: string) => {
    const { rows } = await db.query<{ input: number; estimated: boolean; free: string; paid: string }>(
      "select input_tokens::int as input, estimated, free_micro::text as free, balance_micro::text as paid from usage_records where run_id = $1",
      [runId],
    );
    expect(rows).toHaveLength(1);
    return { input: rows[0]!.input, estimated: rows[0]!.estimated, free: BigInt(rows[0]!.free), paid: BigInt(rows[0]!.paid) };
  };
  /** The site model `thinker`'s price of an input token (SITE_ENV). */
  const THINKER_INPUT = BigInt((JSON.parse(SITE_ENV.SITE_MODELS) as Array<{ id: string; inputMicroPerToken: number }>).find((m) => m.id === "thinker")!.inputMicroPerToken);

  /**
   * The owner `name`'s album of `images` PNGs to their Agent, answered after three tool rounds: the reply's four calls, its one usage
   * record, and what the owner's wallet lost meanwhile (balance and today's free allowance).
   */
  async function answered(name: string, images: number) {
    const owner = await signUp(app, name);
    await grant(db, owner.id, 5_000n * 1_000_000n);
    const agent = (await mustCreateAgent(app, owner, { handle: `${name}x`, name: "小助手", model: THINKER, persona: "简短地回答。" })) as { id: string; conversationId: string };
    await album(owner, agent.conversationId, ["a.png", "b.png", "c.png"].slice(0, images), "这些图里是什么？");
    const before = await wallet(owner.id);
    const first = gateway.calls.length;
    gateway
      .callTools([{ name: "clock", input: { n: 1 }, id: "k1" }])
      .callTools([{ name: "clock", input: { n: 2 }, id: "k2" }])
      .callTools([{ name: "clock", input: { n: 3 }, id: "k3" }])
      .reply("都是一个像素。");
    expect(await toolWorker().runOnce()).toBe(true);
    const calls = gateway.calls.slice(first);
    const run = (await db.query<{ id: string }>("select id from agent_runs where agent_id = $1 and purpose = 'reply' order by created_at desc limit 1", [agent.id])).rows[0]!;
    const usage = await recordOf(run.id);
    const after = await wallet(owner.id);
    return { calls, usage, spent: { balance: before.balance - after.balance, free: after.free - before.free } };
  }

  it("four calls, each carrying every image, each charged for them: one image more costs four times IMAGE_TOKENS (and its label); the owner's debit and today's free use are that one record", async () => {
    const two = await answered("mtra", 2);
    const three = await answered("mtrb", 3);
    expect([two.calls.map(imagesOf), three.calls.map(imagesOf)]).toEqual([
      [2, 2, 2, 2],
      [3, 3, 3, 3],
    ]);
    // No call reported usage: settled on the estimates of the four calls, the images at their constant in each.
    expect([two.usage.estimated, three.usage.estimated]).toEqual([true, true]);
    const more = three.usage.input - two.usage.input;
    expect(more).toBeGreaterThanOrEqual(4 * IMAGE_TOKENS);
    // The third image's label (`[图片 〔f3〕：c.png]`) is a few tokens a call; charged once, the image would add one IMAGE_TOKENS.
    expect(more).toBeLessThanOrEqual(4 * (IMAGE_TOKENS + 20));
    // Settled once on the owner (design §6.5: one usage record a reply): the balance lost what the record took from it, today's free
    // use grew by the rest — together at least the images of the four calls at the model's price.
    for (const r of [two, three]) {
      expect(r.spent).toEqual({ balance: r.usage.paid, free: r.usage.free });
      expect(r.usage.paid + r.usage.free).toBeGreaterThanOrEqual(4n * BigInt(r.calls[0] ? imagesOf(r.calls[0]) : 0) * BigInt(IMAGE_TOKENS) * THINKER_INPUT);
    }
  });

  it("a member's album in a group (others' use): one usage record for its three calls, settled on the owner — the debit, today's others' total and the member's own line are that one record", async () => {
    const w = await world();
    const before = await wallet(w.owner.id);
    await album(w.mia, w.g, ["a.png", "b.png"], `${w.at} 这些图里是什么？`);
    const first = gateway.calls.length;
    gateway
      .callTools([{ name: "clock", input: { n: 1 }, id: "m1" }])
      .callTools([{ name: "clock", input: { n: 2 }, id: "m2" }])
      .reply("都是一个像素。");
    expect(await toolWorker().runOnce()).toBe(true);
    // A reply for others makes its tool rounds as the owner's own does: two rounds, then its answer — each call carrying both images.
    expect(gateway.calls.slice(first).map(imagesOf)).toEqual([2, 2, 2]);
    const run = (
      await db.query<{ id: string; lane: string; caller: string }>(
        "select id, lane, caller_id as caller from agent_runs where agent_id = $1 and conversation_id = $2 and purpose = 'reply' order by created_at desc limit 1",
        [w.agent.id, w.g],
      )
    ).rows[0]!;
    expect([run.lane, run.caller]).toEqual(["others", w.mia.id]);
    const usage = await recordOf(run.id);
    const charged = usage.free + usage.paid;
    // At least the two images on each of the three calls, at the model's price.
    expect(charged).toBeGreaterThanOrEqual(3n * 2n * BigInt(IMAGE_TOKENS) * THINKER_INPUT);
    const after = await wallet(w.owner.id);
    expect({ balance: before.balance - after.balance, free: after.free - before.free }).toEqual({ balance: usage.paid, free: usage.free });
    const now = new Date();
    expect(await othersUseToday(db, app.deps.config, w.owner.id, now)).toBe(charged);
    expect((await othersByPerson(db, app.deps.config, w.owner.id, now)).map((p) => [p.person.id, p.pointsMicro])).toEqual([[w.mia.id, charged]]);
  });
});

describe("§7.1: a citation of an album's file keeps its attachmentId", () => {
  it("the run's file number names the attachment: the cite carries it beside the message it was sent in", () => {
    const refs = new RunRefs();
    const at = { conversationId: "c", seq: 7 };
    expect(refs.file("att-1", at)).toBe("〔f1〕");
    expect(refs.file("att-2", at)).toBe("〔f2〕");
    refs.message("c", 3);
    expect(takeCites("第二个〔f2〕，还有〔m1〕。", refs).cites).toEqual([
      { at: 3, kind: "f", ref: { conversationId: "c", seq: 7, attachmentId: "att-2" } },
      { at: 6, kind: "m", ref: { conversationId: "c", seq: 3 } },
    ]);
  });

  it("a stored cite is read with its attachmentId when well formed: a file's, a uuid; none on a message's, none malformed, an old one without", () => {
    const conv = "0b000000-0000-4000-8000-000000000001";
    const id = "0c000000-0000-4000-8000-000000000002";
    expect(
      citesOf([
        { at: 0, kind: "f", ref: { conversationId: conv, seq: 2, attachmentId: id } },
        { at: 1, kind: "f", ref: { conversationId: conv, seq: 2, attachmentId: "not-an-id" } },
        { at: 2, kind: "m", ref: { conversationId: conv, seq: 3, attachmentId: id } },
        { at: 3, kind: "f", ref: { conversationId: conv, seq: 4 } },
      ]),
    ).toEqual([
      { at: 0, kind: "f", ref: { conversationId: conv, seq: 2, attachmentId: id } },
      { at: 1, kind: "f", ref: { conversationId: conv, seq: 2 } },
      { at: 2, kind: "m", ref: { conversationId: conv, seq: 3 } },
      { at: 3, kind: "f", ref: { conversationId: conv, seq: 4 } },
    ]);
  });

  it("an Agent that cites the album's second file: stored and sent with that file's attachmentId", async () => {
    const owner = await signUp(app, "citer");
    const agent = (await mustCreateAgent(app, owner, { handle: "citerx", name: "小助手", model: FAST, persona: "简短地回答。" })) as { id: string; conversationId: string };
    const own = agent.conversationId;
    const { message, ids } = await album(owner, own, ["first.txt", "second.txt"], "哪个是第二个？");
    const { db: pool, blobs, conversations, reads, config, searches } = app.deps;
    const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox: createToolbox({ db: pool, blobs, searches, config, log: app.log }) });
    const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
    const hold = gateway.hang();
    const running = worker.runOnce();
    const call = await hold.reached;
    const token = /(〔f\d+〕)：second\.txt\]/.exec(textsOf(call).join("\n"))?.[1];
    expect(token).toBeDefined();
    hold.release(`第二个在这里${token}。`);
    await running;
    const reply = (await db.query<{ seq: number; body: { text: string; cites?: unknown } }>("select seq::int, body from messages where conversation_id = $1 and sender_id = $2 and kind = 'text' order by seq desc limit 1", [own, agent.id])).rows[0]!;
    const cites = [{ at: "第二个在这里".length, kind: "f", ref: { conversationId: own, seq: message.seq, attachmentId: ids[1] } }];
    expect([reply.body.text, reply.body.cites]).toEqual(["第二个在这里。", cites]);
    expect((await api(app, owner, "GET", `/api/conversations/${own}/messages/${reply.seq}`)).json.message.cites).toEqual(cites);
  });
});
