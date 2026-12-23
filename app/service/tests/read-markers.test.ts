import { afterEach, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { ReadMarkers } from "../src/messages/read-markers.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { NO_ANSWER_FLOOR, useApp } from "./helpers/harness.ts";
import { statements } from "./helpers/statements.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/** Read markers that arrive in the same moment are written together (src/messages/read-markers.ts). */
const { app, db } = useApp();
afterEach(closeAllSockets);

let txn = 0;
const say = (who: Actor, conv: string) => api(app, who, "POST", `/api/conversations/${conv}/messages`, { text: "hello", clientTxn: `mark-${++txn}` });
const read = (who: Actor, conv: string, seq: number, on = app) => api(on, who, "POST", `/api/conversations/${conv}/read`, { seq });
const stored = async (who: Actor, conv: string) =>
  Number((await db.query("select read_seq from memberships where conversation_id = $1 and principal_id = $2 and left_seq is null", [conv, who.id])).rows[0].read_seq);
const writes = (texts: string[]) => texts.filter((t) => t.includes("update memberships ms set read_seq"));

/** Two friends and a group of three, each chat with five messages to read. */
async function world() {
  const [ann, bob, cid] = [await signUp(app, "ann"), await signUp(app, "bob"), await signUp(app, "cid")];
  const { conversationId: dm } = await befriend(app, ann, bob);
  const team = await group(app, ann, "team", [bob, cid]);
  for (let i = 0; i < 5; i++) {
    await say(ann, dm);
    await say(ann, team);
  }
  return { ann, bob, cid, dm, team };
}

it("several markers of one person in one chat are one write of the newest, and everybody's of the moment one statement", async () => {
  const { bob, cid, dm, team } = await world();
  const answers: Array<{ status: number; json: any }> = [];
  const texts = await statements(async () => {
    answers.push(...(await Promise.all([read(bob, dm, 2), read(bob, dm, 5), read(bob, dm, 3), read(bob, team, 4), read(cid, team, 2)])));
  });
  expect(writes(texts)).toHaveLength(1);
  expect(answers.map((a) => [a.status, a.json.readSeq])).toEqual([[200, 5], [200, 5], [200, 5], [200, 4], [200, 2]]);
  expect([await stored(bob, dm), await stored(bob, team), await stored(cid, team)]).toEqual([5, 4, 2]);
});

it("the reader's other screen and the friend hear of it once, with the newest", async () => {
  const { ann, bob, dm } = await world();
  const phone = await connect(app, bob);
  const friend = await connect(app, ann);
  await Promise.all([read(bob, dm, 2), read(bob, dm, 5), read(bob, dm, 3)]);
  const event = { type: "read", conversationId: dm, principalId: bob.id, seq: 5 };
  for (const socket of [phone, friend]) await socket.waitFor((e) => e.type === "read");
  await app.realtime.idle();
  for (const socket of [phone, friend]) expect(socket.events.filter((e) => e.type === "read")).toEqual([event]);
});

it("a chat the reader is not in is refused, and the markers beside it are stored", async () => {
  const { bob, cid, dm, team } = await world();
  const [refused, kept] = await Promise.all([read(cid, dm, 3), read(bob, team, 3)]);
  expect([refused.status, kept.status, await stored(bob, team)]).toEqual([404, 200, 3]);
});

it("a seat somebody holds locked keeps nobody else's marker waiting, and its own is stored once it is free", async () => {
  const { bob, cid, team } = await world();
  let held: ReturnType<typeof read>;
  await db.tx(async (t) => {
    await t.query("select 1 from memberships where conversation_id = $1 and principal_id = $2 and left_seq is null for update", [team, bob.id]);
    held = read(bob, team, 5);
    expect((await read(cid, team, 4)).json).toEqual({ readSeq: 4 });
  });
  expect((await held!).json).toEqual({ readSeq: 5 });
  expect(await stored(bob, team)).toBe(5);
});

it("what waits when the service stops is written first, and so is what comes after", async () => {
  const { bob, cid, team } = await world();
  const quiet = new ReadMarkers(db);
  await quiet.close();
  expect(await quiet.mark({ readerId: cid.id, conversationId: team, seq: 1 })).toMatchObject({ readSeq: 1 });

  const options = { answerFloor: NO_ANSWER_FLOOR, agentWorker: false, mail: { sender: false }, heartbeat: false, pushTimer: false, noteJudgeTimer: false, errandsSweepTimer: false } as const;
  const stopping = await buildApp({ config: app.deps.config, db }, options);
  await stopping.ready();
  let closed: Promise<void> | undefined;
  const mark = ReadMarkers.prototype.mark;
  // The service is told to stop at the very moment a marker has been taken in and not yet written.
  ReadMarkers.prototype.mark = function (...args) {
    const answer = mark.apply(this, args);
    closed ??= stopping.close();
    return answer;
  };
  try {
    expect((await read(bob, team, 5, stopping)).json).toEqual({ readSeq: 5 });
  } finally {
    ReadMarkers.prototype.mark = mark;
    await closed;
  }
  expect(await stored(bob, team)).toBe(5);
});
