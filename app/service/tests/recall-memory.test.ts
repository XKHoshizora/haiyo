import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createWhisper, readableHits } from "../src/whispers/store.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { FAST, flagHelpers, JUDGE } from "./helpers/memory-flags.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: SITE_ENV, models: gateway, judge, agentWorker: false, memory: true, config: { judge: JUDGE } });
const { memory, say, world, flag, wake } = flagHelpers({ app, db, clock, gateway });
const recall = async (who: Actor, id: string, seq: number) => {
  expect((await api(app, who, "POST", `/api/conversations/${id}/messages/${seq}/recall`, {})).status).toBe(200);
};

beforeEach(() => {
  clock.reset();
  judge.answer(() => ({ sort: 0.05 }));
});
afterEach(async () => {
  await closeAllSockets();
  await memory().idle();
  expect(gateway.pending()).toBe(0);
});

it.each([false, true])("recalling an earlier line during a review discards the change with memoryAsk %s", async (memoryAsk) => {
  const owner = await signUp(app, "yreowner");
  const agent = await mustCreateAgent(app, owner, { model: FAST, memoryAsk });
  const text = randomUUID().slice(0, 8);
  const seq = await say(owner, agent.conversationId, text);
  await say(owner, agent.conversationId, "remember " + randomUUID());
  const hold = gateway.reply(randomUUID()).hang();
  expect(await app.agentWorker.runOnce()).toBe(true);
  await hold.reached;
  try {
    await recall(owner, agent.conversationId, seq);
  } finally {
    hold.release(JSON.stringify({ ops: [{ op: "add", kind: "owner", text }] }));
    await memory().idle();
  }
  expect((await db.query("select 1 from memory_changes where agent_id = $1", [agent.id])).rowCount).toBe(0);
  expect((await db.query("select 1 from owner_notes where owner_id = $1", [owner.id])).rowCount).toBe(0);
});

it.each(["during", "after"])("recall %s hearsay extraction leaves nothing of the recalled line: during, nothing is written and the other flag waits; after, the other speaker's entry stays", async (when) => {
  const { mia, third, g, agent } = await world("yre");
  const text = randomUUID().slice(0, 8);
  const first = await say(mia, g, text);
  const kept = randomUUID().slice(0, 8);
  const next = await say(third, g, kept);
  await flag(agent.id, g, first, "hearsay");
  await flag(agent.id, g, next, "hearsay");
  const hold = gateway.hang();
  const work = wake();
  await hold.reached;
  try {
    if (when === "during") await recall(mia, g, first);
  } finally {
    hold.release(JSON.stringify({ entries: [{ from: "m1", text }, { from: "m2", text: kept }] }));
    await work;
  }
  const speakers = async () => (await db.query("select speaker_id from agent_hearsay where agent_id = $1", [agent.id])).rows.map(r => r.speaker_id);
  if (when === "after") {
    expect((await speakers()).length).toBe(2);
    await recall(mia, g, first);
  }
  expect(await speakers()).toEqual(when === "during" ? [] : [third.id]);
  if (when === "during") expect((await db.query("select seq::int from memory_flags where agent_id = $1 and kind = 'hearsay'", [agent.id])).rows).toEqual([{ seq: next }]);
  expect((await db.query("select 1 from memory_changes where agent_id = $1 and strpos(ops::text, $2) > 0", [agent.id, text])).rowCount).toBe(0);
  expect((await db.query("select 1 from messages where conversation_id = $1 and strpos(body::text, $2) > 0", [agent.conversationId, text])).rowCount).toBe(0);
});

it("recall refreshes a whisper elsewhere and keeps just the remaining excerpt", async () => {
  const { owner, g, agent } = await world("yrew");
  const conversationId = agent.conversationId;
  const seq = await say(owner, conversationId, randomUUID());
  const other = await say(owner, conversationId, randomUUID());
  const hits = [seq, other].map(s => ({ conversationId, seq: s, at: 0 }));
  const whisper = (await db.tx(t => createWhisper(t, {
    ownerId: owner.id, conversationId: g, agentId: agent.id, kind: "found_elsewhere",
    body: { text: randomUUID(), actions: ["tell", "dismiss"], detail: { hits } },
  })))!;
  const count = async () => (await readableHits(db, [whisper.id])).length;
  expect(await count()).toBe(2);
  const socket = await connect(app, owner);
  await recall(owner, conversationId, seq);
  expect(await count()).toBe(1);
  const event = await socket.next(e => e.type === "whisper" && e.whisper.id === whisper.id);
  expect(event.whisper.detail.hits.length).toBe(1);
  const from = socket.events.length;
  await recall(owner, conversationId, other);
  const last = await socket.next(e => e.type === "whisper" && e.whisper.id === whisper.id, { from });
  expect(last.whisper.status).toBe("expired");
  expect(last.whisper.detail === undefined).toBe(true);
  expect((await db.query("select 1 from whispers where id = $1", [whisper.id])).rowCount).toBe(1);
});
