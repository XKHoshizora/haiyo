import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { readPlaced } from "../src/agents/summary/store.ts";
import { GENERATE_IMAGE, SEARCH_MESSAGES } from "../src/agents/tools/index.ts";
import { sweepPendingBlobs } from "../src/attachments/pending.ts";
import { recallMessage } from "../src/messages/recall.ts";
import { namedMessage } from "../src/push/alert.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, PNG, SITE_ENV } from "./helpers/agents.ts";
import { wave } from "./helpers/audio.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { seedSocial, SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect, issueTicket, tryConnect } from "./helpers/ws.ts";

const gateway = scriptedGateway();
const { blobs, files: storedFiles, probe } = useProbeBlobs("af-recall-");
const { app, db } = useApp({
  env: { ...SITE_ENV, ATTACHMENTS_PER_MESSAGE: "10", ERRANDS: JSON.stringify({ enabled: true }) },
  config: SOCIAL_ON, blobs, models: gateway, agentWorker: false,
});
afterEach(async () => { await closeAllSockets(); });

const recall = (who: Actor, id: string, seq: number) => api(app, who, "POST", `/api/conversations/${id}/messages/${seq}/recall`, {});
async function send(who: Actor, id: string, text: string, extra: Record<string, unknown> = {}): Promise<number> {
  const res = await api(app, who, "POST", `/api/conversations/${id}/${extra.attachmentIds ? "albums" : "messages"}`, {
    clientTxn: randomUUID(), text, ...extra,
  });
  expect(res.status).toBe(201);
  return res.json.message.seq;
}
async function upload(who: Actor, id: string, filename: string, data: Buffer | string) {
  const res = await app.inject({
    method: "POST", url: `/api/conversations/${id}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

it("the transaction clock admits 119999 milliseconds and refuses exactly 120000", async () => {
  const a = await signUp(app, "recalltime");
  const b = await signUp(app, "recallpeer");
  const { conversationId: id } = await befriend(app, a, b);
  const seq = await send(a, id, "boundary");
  const at = (age: number) => db.tx(async (t) => {
    await t.query("update messages set created_at = now() - $3 * interval '1 millisecond' where conversation_id = $1 and seq = $2", [id, seq, age]);
    return recallMessage(t, a.id, id, seq);
  });
  await expect(at(120000)).rejects.toMatchObject({ code: "recall_expired" });
  expect(await at(119999)).toEqual({ keys: [], notices: [], timers: false });
});

it("only the sender can recall a direct message, and a repeat still succeeds after two minutes", async () => {
  const a = await signUp(app, "recalla");
  const b = await signUp(app, "recallb");
  const { conversationId: id } = await befriend(app, a, b);
  const seq = await send(a, id, "recallneedle");
  expect((await recall(b, id, seq)).status).toBe(404);
  const age = (n: number) => db.query("update messages set created_at = now() - $3 * interval '1 millisecond' where conversation_id = $1 and seq = $2", [id, seq, n]);
  await age(120000);
  expect(await recall(a, id, seq)).toMatchObject({ status: 409, json: { error: "recall_expired" } });
  expect((await api(app, b, "GET", "/api/search?q=recallneedle")).json.messages).toHaveLength(1);
  await age(1000);
  expect((await recall(a, id, seq)).status).toBe(200);
  await age(121000);
  expect((await recall(a, id, seq)).status).toBe(200);
  expect((await recall(b, id, seq)).status).toBe(404);
  expect((await api(app, b, "GET", "/api/search?q=recallneedle")).json.messages).toHaveLength(0);
  const sync = await api(app, b, "GET", "/api/sync");
  expect(sync.json.conversations.find((c: { id: string }) => c.id === id).unread).toBe(0);
  expect(sync.json.unreadTotal).toBe(0);
  expect(await namedMessage(db, app.deps.config, b.id, id, seq, "full")).toBeNull();
}, 120000);

it("a visitor can recall their own file in a chat with someone else's Agent", async () => {
  const owner = await signUp(app, "recallowner");
  const visitor = await signUp(app, "recallvisitor");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const { conversationId: id } = await seedSocial(app, { owner, agentId: agent.id, visitor });
  const attachmentId = await upload(visitor, id, "note.txt", "file");
  const seq = await send(visitor, id, "caption", { attachmentId });
  expect((await recall(owner, id, seq)).status).toBe(404);
  const run = await latestRunId(db, id);
  expect((await runState(run)).status).toBe("queued");
  expect((await recall(visitor, id, seq)).status).toBe(200);
  expect((await runState(run)).status).toBe("stopped");
});

it("a person can recall their own line in an errand thread", async () => {
  const a = await signUp(app, "recallerrand");
  const { s } = await seedErrand(app, { a, state: "open" });
  const seq = await send(a, s!, "interjection");
  expect((await recall(a, s!, seq)).status).toBe(200);
});

it("every member gets the same empty row and a recalled quote on push, sync, catch-up and history", async () => {
  const a = await signUp(app, "recallc");
  const b = await signUp(app, "recalld");
  const c = await signUp(app, "recalle");
  const id = await group(app, a, "recall", [b, c]);
  const sock = await tryConnect(app, { ticket: await issueTicket(app, c) });
  if (!("socket" in sock)) throw new Error("socket refused");
  const seq = await send(a, id, "recallgroupneedle");
  const reply = await send(b, id, "reply", { replyToSeq: seq });
  await sock.socket.next((e) => e.type === "message" && e.message?.seq === reply);
  expect((await recall(a, id, 1)).status).toBe(404);
  expect((await recall(a, id, seq)).status).toBe(200);
  expect(await sock.socket.next((e) => e.type === "removed")).toMatchObject({ conversationId: id, seq, recalled: true });
  for (const who of [a, b, c]) {
    const pages = [await api(app, who, "GET", "/api/sync"), await api(app, who, "GET", `/api/conversations/${id}/messages`),
      await api(app, who, "POST", "/api/sync/catchup", { positions: { [id]: seq - 1 } })];
    for (const page of pages) {
      const messages = page.json.messages.filter((m: { conversationId: string }) => m.conversationId === id);
      expect(messages.find((m: { seq: number }) => m.seq === seq)).toMatchObject({ removed: true, recalled: true, text: "", senderId: a.id });
      expect(messages.find((m: { seq: number }) => m.seq === reply).replyTo).toEqual({ seq, visible: false, recalled: true });
      expect(JSON.stringify(messages).includes("recallgroupneedle")).toBe(false);
    }
    expect((await api(app, who, "GET", `/api/conversations/${id}/search?q=recallgroupneedle`)).json.messages).toHaveLength(0);
    // A client that was away reads the removal in its next sync, however old the message is by then.
    expect((await api(app, who, "GET", "/api/sync")).json.removed).toContainEqual({ conversationId: id, seq, recalled: true });
  }
}, 120000);

it("recalling pictures, files, recordings and albums removes the rows and bytes together", async () => {
  const a = await signUp(app, "recallf");
  const b = await signUp(app, "recallg");
  const { conversationId: id } = await befriend(app, a, b);
  for (const files of [[["pic.png", PNG]], [["note.txt", "file"]], [["clip.wav", wave(1, 16000)]], [["a.txt", "a"], ["b.png", PNG]]] as [string, string | Buffer][][]) {
    const ids = await Promise.all(files.map(([name, data]) => upload(a, id, name, data)));
    const seq = await send(a, id, "caption", ids.length === 1 ? { attachmentId: ids[0] } : { attachmentIds: ids });
    const keys = (await db.query("select blob_key from attachments where id = any($1::uuid[])", [ids])).rows.map(r => r.blob_key);
    expect((await recall(a, id, seq)).status).toBe(200);
    const row = (await api(app, b, "GET", `/api/conversations/${id}/messages/${seq}`)).json.message;
    expect(row).toMatchObject({ recalled: true, kind: "text", text: "" });
    expect(row.attachment ?? row.attachments).toBeUndefined();
    expect((await db.query("select 1 from attachments where id = any($1::uuid[])", [ids])).rowCount).toBe(0);
    expect(storedFiles().length).toBe(0);
    expect((await db.query("select 1 from pending_blobs where key = any($1::text[])", [keys])).rowCount).toBe(0);
  }
}, 120000);

it("recall leaves only a failed deletion for the sweep", async () => {
  const a = await signUp(app, "yre1");
  const b = await signUp(app, "yre2");
  const { conversationId: id } = await befriend(app, a, b);
  const attachmentId = await upload(a, id, "1.txt", randomUUID());
  const seq = await send(a, id, "", { attachmentId });
  probe.failNextDeletes = 1;
  expect((await recall(a, id, seq)).status).toBe(200);
  expect(probe.failNextDeletes).toBe(0);
  expect(storedFiles().length).toBe(1);
  expect(await sweepPendingBlobs({ db, blobs }, 0)).toBe(1);
  expect(storedFiles().length).toBe(0);
});

async function ownCall() {
  const owner = await signUp(app, "recallown");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, memory: false });
  const id: string = agent.conversationId;
  const seq = await send(owner, id, "question");
  return { owner, id, seq, run: await latestRunId(db, id) };
}

const runState = async (run: string) => (await db.query(
  "select status, stop_asked, covers_seq::int as covers, call_seqs::int[] as calls, hold_micro::int as held from agent_runs where id = $1", [run],
)).rows[0];
const later = async (id: string, seq: number) => (await db.query(
  "select seq from messages where conversation_id = $1 and seq > $2", [id, seq],
)).rowCount;

it.each(["before", "after"])("a reply posted %s recall keeps its words and counts but no private tool inputs", async (when) => {
  const { owner, id, run } = await ownCall();
  // Hyphenated identifiers can contain a standalone file reference and lose their inputs before recall.
  const request = randomUUID().replaceAll("-", "");
  const seq = await send(owner, id, request);
  const ticket = (await app.agentPort.claimNext())!;
  expect(await app.agentPort.begin(ticket)).toHaveProperty("call");
  const text = randomUUID();
  type Body = { text?: string; lookups?: { search?: number }; toolCalls?: Array<{ input: { query?: string; prompt?: string } }> };
  const stored = async () => {
    const { body } = (await db.query<{ body: Body }>("select body from messages where conversation_id = $1 and client_txn = $2", [id, run])).rows[0]!;
    const [search, picture] = body.toolCalls ?? [];
    return {
      visible: body.text === text, counted: body.lookups?.search === 1, terms: "queries" in body, trace: "toolCalls" in body,
      copied: search?.input.query === request && picture?.input.prompt === request,
    };
  };
  if (when === "after") expect((await recall(owner, id, seq)).status).toBe(200);
  expect(await app.agentPort.post(ticket, {
    text, reasoning: "", stopped: false, truncated: false, lookups: { search: 1 }, queries: [request],
    toolCalls: [
      { name: SEARCH_MESSAGES, round: 1, outcome: "ok", input: { query: request } },
      { name: GENERATE_IMAGE, round: 2, outcome: "ok", input: { prompt: request } },
    ],
  })).toBe("posted");
  if (when === "before") {
    const unrelated = await send(owner, id, randomUUID());
    expect((await recall(owner, id, unrelated)).status).toBe(200);
    expect(await stored()).toMatchObject({ terms: true, trace: true, copied: true });
    expect((await recall(owner, id, seq)).status).toBe(200);
  }
  expect(await stored()).toEqual({ visible: true, counted: true, terms: false, trace: false, copied: false });
});

it("recalling the only queued call ends the thinking row without a model call or a notice", async () => {
  const { owner, id, seq, run } = await ownCall();
  const socket = await connect(app, owner);
  const before = gateway.calls.length;
  expect((await recall(owner, id, seq)).status).toBe(200);
  expect((await runState(run)).status).toBe("stopped");
  await socket.next(e => e.type === "run" && e.run.id === run && e.run.status === "stopped");
  expect(await app.agentWorker.runOnce()).toBe(false);
  expect(gateway.calls.length).toBe(before);
  expect(await later(id, seq)).toBe(0);
});

it("a recall stops every Agent called by the message and lets the next caller through", async () => {
  const owner = await signUp(app, "recallmany");
  const member = await signUp(app, "recallcaller");
  const id = await group(app, owner, "team", [member, await signUp(app, "recallpeer")]);
  const add = async (handle: string) => {
    const agent = await mustCreateAgent(app, owner, { handle, model: { source: "site", id: "fast" } });
    expect((await api(app, owner, "POST", `/api/conversations/${id}/members`, { principalId: agent.id })).status).toBe(201);
    return agent.id as string;
  };
  const a = await add("firstbot");
  const b = await add("secondbot");
  const seq = await send(member, id, "@firstbot @secondbot");
  const first = await latestRunId(db, id, a);
  const second = await latestRunId(db, id, b);
  const waiting = await send(owner, id, "@firstbot next");
  // An older run has only its history bound to identify the call.
  await db.query("update agent_runs set call_seqs = null where id = $1", [second]);
  expect((await recall(member, id, seq)).status).toBe(200);
  expect((await runState(first)).status).toBe("stopped");
  expect((await runState(second)).status).toBe("stopped");
  expect(await runState(await latestRunId(db, id, a))).toMatchObject({ status: "queued", calls: [waiting] });
});

it("a history bound with no calls does not make the run an answer to the recalled message", async () => {
  const { owner, id, seq, run } = await ownCall();
  await db.query("update agent_runs set call_seqs = '{}' where id = $1", [run]);
  expect((await recall(owner, id, seq)).status).toBe(200);
  expect(await runState(run)).toMatchObject({ status: "queued", stop_asked: false });
});

it("recalling while the gateway is streaming stops and settles once without posting the draft", async () => {
  const { owner, id, seq, run } = await ownCall();
  const socket = await connect(app, owner);
  const hold = gateway.hangAfter("partial answer");
  const working = app.agentWorker.runOnce();
  await hold.reached;
  try {
    expect((await recall(owner, id, seq)).status).toBe(200);
    expect((await runState(run)).stop_asked).toBe(true);
    await socket.next(e => e.type === "run" && e.run.id === run && e.run.status === "stopped");
  } finally {
    hold.release("rest");
    await working;
  }
  expect(await runState(run)).toMatchObject({ status: "stopped", held: 0 });
  expect((await db.query("select outcome from usage_records where run_id = $1", [run])).rows).toEqual([{ outcome: "stopped" }]);
  expect(await later(id, seq)).toBe(0);
});

/** `who`'s Agent could not answer: its red line and 重试 are shown. */
async function failedCall() {
  const { owner, id, seq, run } = await ownCall();
  gateway.fail("thinking_exhausted");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect((await runState(run)).status).toBe("failed");
  return { owner, id, seq, run };
}
const shownRun = async (who: Actor, id: string) => (await api(app, who, "GET", `/api/conversations/${id}/run`)).json.run;
const retry = (who: Actor, id: string, runId: string, agentId?: string) => api(app, who, "POST", `/api/conversations/${id}/runs/retry`, { runId, ...(agentId ? { agentId } : {}) });

it("recalling a question whose answer failed takes the failure and its 重试 away, on the open page too", async () => {
  const { owner, id, seq, run } = await failedCall();
  expect(await shownRun(owner, id)).toMatchObject({ id: run, status: "failed" });
  const socket = await connect(app, owner);
  expect((await recall(owner, id, seq)).status).toBe(200);
  await socket.next(e => e.type === "run" && e.run.id === run && e.run.status === "stopped" && e.run.retryable === false);
  expect(await shownRun(owner, id)).toBeNull();
  // An old page that still shows it: nothing is left to answer.
  const before = gateway.calls.length;
  expect(await retry(owner, id, run)).toMatchObject({ status: 409, json: { error: "nothing_to_retry" } });
  expect(await app.agentWorker.runOnce()).toBe(false);
  expect(gateway.calls.length).toBe(before);
  // What happened stays on record as what it was.
  expect((await runState(run)).status).toBe("failed");
});

it("a failed answer to two questions stays while one of them stands, and its 重试 answers that one alone", async () => {
  const { owner, id, seq, run } = await ownCall();
  const last = await send(owner, id, "dropthis");
  expect((await runState(run)).calls).toEqual([seq, last]);
  gateway.fail("thinking_exhausted");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect((await recall(owner, id, last)).status).toBe(200);
  expect(await shownRun(owner, id)).toMatchObject({ id: run, status: "failed" });
  const again = await retry(owner, id, run);
  expect(again.status).toBe(201);
  expect(await runState(again.json.run.id)).toMatchObject({ status: "queued", calls: [seq], covers: seq });
  // Both gone, of a failure again: it goes.
  gateway.fail("thinking_exhausted");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect((await recall(owner, id, seq)).status).toBe(200);
  expect(await shownRun(owner, id)).toBeNull();
});

it("in a group the others are told no more that the Agent could not answer; an older failure under a newer reply is left as it is", async () => {
  const owner = await signUp(app, "recallred");
  const member = await signUp(app, "recallredm");
  const id = await group(app, owner, "team", [member, await signUp(app, "recallredp")]);
  const agent = await mustCreateAgent(app, owner, { handle: "helper", model: { source: "site", id: "fast" }, memory: false });
  expect((await api(app, owner, "POST", `/api/conversations/${id}/members`, { principalId: agent.id })).status).toBe(201);
  const states = async (who: Actor) => (await api(app, who, "GET", `/api/conversations/${id}/runs`)).json.runs.map((r: { state: string }) => r.state);
  const failing = async (text: string) => {
    const seq = await send(member, id, text);
    gateway.fail("thinking_exhausted");
    expect(await app.agentWorker.runOnce()).toBe(true);
    return { seq, run: await latestRunId(db, id) };
  };
  const first = await failing("@helper one");
  expect([await states(owner), await states(member)]).toEqual([["unavailable"], ["unavailable"]]);
  const socket = await connect(app, member);
  expect((await recall(member, id, first.seq)).status).toBe(200);
  expect((await socket.next(e => e.type === "run" && e.conversationId === id)).state).toBeNull();
  expect([await states(owner), await states(member)]).toEqual([[], []]);
  expect(await retry(owner, id, first.run, agent.id)).toMatchObject({ status: 409, json: { error: "nothing_to_retry" } });

  // The pushes come after the answers they follow: each is waited for, so that what comes later is the recall's own.
  const older = await failing("@helper two");
  const failed = await socket.waitFor(e => e.type === "run" && e.state === "unavailable");
  await send(owner, id, "@helper three");
  const newer = await socket.waitFor(e => e.type === "run" && e.state === "replying", { from: failed });
  expect((await recall(member, id, older.seq)).status).toBe(200);
  await socket.next(e => e.type === "removed" && e.seq === older.seq);
  expect(socket.events.slice(newer).filter(e => e.type === "run" && e.state !== "replying")).toEqual([]);
  expect(await states(member)).toEqual(["replying"]);
  expect((await db.query("select status, dismissed_at from agent_runs where id = $1", [older.run])).rows).toEqual([{ status: "failed", dismissed_at: null }]);
});

it("a group reply keeps the other person's call when the last call is recalled", async () => {
  const owner = await signUp(app, "recallgroup");
  const member = await signUp(app, "recallmember");
  const id = await group(app, owner, "team", [member, await signUp(app, "recallthird")]);
  const agent = await mustCreateAgent(app, owner, { handle: "helper", model: { source: "site", id: "fast" }, memory: false });
  expect((await api(app, owner, "POST", `/api/conversations/${id}/members`, { principalId: agent.id })).status).toBe(201);
  const first = await send(owner, id, "@helper keepthis");
  const last = await send(member, id, "dropthis");
  const run = await latestRunId(db, id);
  // New sends fold only for the same caller. Exercise a stored assignment shared by two people.
  await db.query("update agent_runs set call_seqs = $2, covers_seq = $3, asker_ids = $4 where id = $1", [run, [first, last], last, [owner.id, member.id]]);
  expect((await recall(member, id, last)).status).toBe(200);
  expect(await runState(run)).toMatchObject({ status: "queued", calls: [first], covers: first });
  gateway.reply("answer");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const shown = JSON.stringify(gateway.calls.at(-1)?.messages);
  expect(shown.includes("keepthis")).toBe(true);
  expect(shown.includes("dropthis")).toBe(false);
  expect((await runState(run)).status).toBe("done");
});

it("a running reply keeps its first call when the second folded call is recalled", async () => {
  const { owner, id, seq, run } = await ownCall();
  const last = await send(owner, id, "followup");
  expect((await runState(run)).calls).toEqual([seq, last]);
  const hold = gateway.hang();
  const working = app.agentWorker.runOnce();
  await hold.reached;
  try {
    expect((await recall(owner, id, last)).status).toBe(200);
    expect(await runState(run)).toMatchObject({ status: "running", stop_asked: false, calls: [seq], covers: seq });
  } finally {
    hold.release("answer");
    await working;
  }
  expect((await runState(run)).status).toBe("done");
  expect(await later(id, last)).toBe(1);
});

it("a recalled call waiting behind a running reply is never taken as its next assignment", async () => {
  const { owner, id, run } = await ownCall();
  const hold = gateway.hang();
  const working = app.agentWorker.runOnce();
  await hold.reached;
  try {
    const last = await send(owner, id, "waiting");
    expect((await db.query("select 1 from deferred_calls where conversation_id = $1", [id])).rowCount).toBe(1);
    expect((await recall(owner, id, last)).status).toBe(200);
  } finally {
    hold.release("answer");
    await working;
  }
  expect((await runState(run)).status).toBe("done");
  expect(await latestRunId(db, id)).toBe(run);
});

it("recall leaves a posted reply alone even before the worker settles it", async () => {
  const { owner, id, seq, run } = await ownCall();
  const ticket = (await app.agentPort.claimNext())!;
  expect(await app.agentPort.begin(ticket)).toHaveProperty("call");
  expect(await app.agentPort.post(ticket, { text: "answer", reasoning: "", stopped: false, truncated: false })).toBe("posted");
  expect((await recall(owner, id, seq)).status).toBe(200);
  expect(await runState(run)).toMatchObject({ status: "running", stop_asked: false });
  expect(await later(id, seq)).toBe(1);
});

it("a posted acknowledgement counts as words already sent", async () => {
  const { owner, id, seq, run } = await ownCall();
  const ticket = (await app.agentPort.claimNext())!;
  expect(await app.agentPort.begin(ticket)).toHaveProperty("call");
  expect(await app.agentPort.acknowledge(ticket, { text: "acknowledgement", reasoning: "" })).toBe("posted");
  expect((await recall(owner, id, seq)).status).toBe(200);
  expect(await runState(run)).toMatchObject({ status: "running", stop_asked: false });
  expect(await later(id, seq)).toBe(1);
});

it("failure to announce a stop does not turn a committed recall into an error", async () => {
  const { owner, id, seq, run } = await ownCall();
  const announce = vi.spyOn(app.agentPort, "announce").mockImplementationOnce(() => { throw new Error("unavailable"); });
  try {
    expect((await recall(owner, id, seq)).status).toBe(200);
    expect(announce).toHaveBeenCalledTimes(1);
    expect((await runState(run)).status).toBe("stopped");
  } finally {
    announce.mockRestore();
  }
});

it("a database error while stopping a reply cannot undo the recall", async () => {
  const { owner, id, seq, run } = await ownCall();
  await db.query("alter table agent_runs add constraint reject_stop check (status <> 'stopped') not valid");
  try {
    expect((await recall(owner, id, seq)).status).toBe(200);
    expect((await db.query("select 1 from messages where conversation_id = $1 and seq = $2 and removed_at is not null", [id, seq])).rowCount).toBe(1);
    expect((await runState(run)).status).toBe("queued");
  } finally {
    await db.query("alter table agent_runs drop constraint reject_stop");
  }
});

it("an Agent's later context, quotes and summary input omit recalled words and files", async () => {
  const owner = await signUp(app, "recallh");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, memory: false });
  const id = agent.conversationId;
  const attachmentId = await upload(owner, id, "canary.txt", "filecanary");
  const seq = await send(owner, id, "recallcanary", { attachmentId });
  gateway.reply("ok");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect(JSON.stringify(gateway.calls.at(-1)?.messages).includes("recallcanary")).toBe(true);
  const reply = (await db.query("select max(seq) as seq from messages where conversation_id = $1 and sender_id = $2", [id, agent.id])).rows[0].seq;
  expect((await recall(owner, id, Number(reply))).status).toBe(404);
  const queued = await send(owner, id, "queuedcanary", { replyToSeq: seq });
  expect((await recall(owner, id, seq)).status).toBe(200);
  expect((await recall(owner, id, queued)).status).toBe(200);
  expect((await runState(await latestRunId(db, id))).status).toBe("stopped");
  const last = await send(owner, id, "continue", { replyToSeq: seq });
  gateway.reply("ok");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const shown = JSON.stringify(gateway.calls.at(-1)?.messages);
  expect(shown.includes("continue")).toBe(true);
  expect(/canary/.test(shown)).toBe(false);
  const reader = { agentId: agent.id, ownerId: owner.id, conversationId: id, group: false };
  const placed = await readPlaced(db, reader, 0, last, 50);
  expect(placed.some(m => m.seq === seq || m.seq === queued)).toBe(false);
}, 120000);

it("a sync lists a recent removal only to those who could see the message, and not an old one", async () => {
  const a = await signUp(app, "replaya");
  const b = await signUp(app, "replayb");
  const c = await signUp(app, "replayd");
  const late = await signUp(app, "replayc");
  const id = await group(app, a, "replay", [b, c]);
  const seq = await send(a, id, "gone");
  await befriend(app, a, late);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: late.id })).status).toBe(201);
  expect((await recall(a, id, seq)).status).toBe(200);
  expect((await api(app, b, "GET", "/api/sync")).json.removed).toEqual([{ conversationId: id, seq, recalled: true }]);
  expect((await api(app, late, "GET", "/api/sync")).json.removed).toBeUndefined();
  await db.query("update messages set removed_at = now() - interval '8 days' where conversation_id = $1 and seq = $2", [id, seq]);
  expect((await api(app, b, "GET", "/api/sync")).json.removed).toBeUndefined();
});
