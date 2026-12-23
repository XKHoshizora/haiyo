// The load tool's own arithmetic (node --test scripts/dev/load/load.test.mjs): the world it makes, what it notes, how it sums up.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { ASKED, Counts } from "./counts.mjs";
import { Evening, Ledger } from "./evening.mjs";
import { asksOf, cameBackLine, percentiles, summary } from "./stats.mjs";
import { GROUP_MAX, GROUP_MIN, sizeOf, worldOf } from "./world.mjs";

const print = (world) => createHash("sha256").update(JSON.stringify(world)).digest("hex");

test("the same seed makes the same world, another seed another one", () => {
  const a = worldOf({ people: 60, seed: 3 });
  assert.equal(print(a), print(worldOf({ people: 60, seed: 3 })));
  assert.notEqual(print(a), print(worldOf({ people: 60, seed: 4 })));
});

test("everybody has an Agent, groups hold 5 to 30 different people, and an Agent is only in a group its owner is in", () => {
  const world = worldOf({ people: 200, seed: 1 });
  const owners = new Map(world.agents.map((a) => [a.id, a.ownerId]));
  for (const p of world.people) assert.ok(world.agents.some((a) => a.ownerId === p.id));
  for (const g of world.groups) {
    assert.ok(g.memberIds.length >= GROUP_MIN && g.memberIds.length <= GROUP_MAX);
    assert.equal(new Set(g.memberIds).size, g.memberIds.length);
    for (const id of g.agentIds) assert.ok(g.memberIds.includes(owners.get(id)));
  }
  // The rows of `direct_pairs` and `friendships` hold the smaller id first, and one pair once.
  for (const d of world.directs) assert.ok(d.a < d.b);
  assert.equal(new Set(world.directs.map((d) => `${d.a} ${d.b}`)).size, world.directs.length);
  assert.equal(sizeOf(world).people, 200);
});

test("a percentile is one of the values, and of nothing it is 0", () => {
  const values = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.deepEqual(percentiles(values), { p50: 50, p95: 95, p99: 99 });
  assert.deepEqual(summary([7]), { count: 1, p50: 7, p95: 7, p99: 7, max: 7 });
  assert.deepEqual(summary([]), { count: 0, p50: 0, p95: 0, p99: 0, max: 0 });
});

test("a push that is faster than the sender's own answer counts as well, from the moment the sender pressed send", () => {
  const ledger = new Ledger(["ann", "bob", "cid"]);
  ledger.seen("bob", "room", 7, "ann", 130); // (before the answer to the send told which seq it is)
  ledger.sent("room", 7, 100);
  ledger.seen("cid", "room", 7, "ann", 150);
  ledger.seen("cid", "room", 8, "helper", 160); // an Agent's message nobody here sent
  assert.deepEqual(ledger.take().times["a message, sent to seen"], { count: 2, p50: 30, p95: 50, p99: 50, max: 50 });
});

test("a call is answered by the first word in one's own chat, and by the called Agent's message in a group", () => {
  const ledger = new Ledger(["ann"]);
  ledger.called("ann", "own", null, 0);
  ledger.firstWord("ann", "own", "r1", 600);
  ledger.firstWord("ann", "own", "r1", 700); // the same reply goes on
  ledger.called("ann", "own", null, 800); // one more message while it does
  ledger.firstWord("ann", "own", "r1", 900);
  ledger.firstWord("ann", "own", "r2", 2000);
  ledger.called("ann", "group", "helper", 0);
  ledger.firstWord("ann", "group", "r3", 500); // another reply's words in that group: not told apart, so not counted
  ledger.answered("ann", "group", "other", 800);
  ledger.answered("ann", "group", "helper", 4000);
  const { times } = ledger.take();
  assert.deepEqual(times["the first word of a reply"], { count: 2, p50: 600, p95: 1200, p99: 1200, max: 1200 });
  assert.deepEqual(times["a called Agent's whole reply in a group"], { count: 1, p50: 4000, p95: 4000, p99: 4000, max: 4000 });
  assert.deepEqual(ledger.take().times, {});
});

test("the message the reply before ends with is no answer to a call made meanwhile: that one waits for its own reply's first word", () => {
  const ledger = new Ledger(["ann"]);
  ledger.called("ann", "own", null, 0);
  ledger.underWay("ann", "own", "r1");
  ledger.firstWord("ann", "own", "r1", 500);
  ledger.called("ann", "own", null, 1000); // while r1 is being written
  ledger.answered("ann", "own", "helper", 1200); // r1's message
  ledger.underWay("ann", "own", "r2");
  ledger.firstWord("ann", "own", "r2", 1900);
  ledger.called("ann", "own", null, 3000);
  ledger.underWay("ann", "own", "r3");
  ledger.answered("ann", "own", "helper", 3500); // r3 said it all at once: no word of it to be timed, and nothing left to wait for
  ledger.firstWord("ann", "own", "r4", 9000);
  assert.deepEqual(ledger.take().times["the first word of a reply"], { count: 2, p50: 500, p95: 900, p99: 900, max: 900 });
});

test("coming back is told of the very people who were cut off: how many were back, the last of them when, and how many were not", () => {
  const ledger = new Ledger([]);
  ledger.cutOff(["ann", "bob", "cid"], 1000);
  ledger.back("dan", 1500); // somebody else comes meanwhile
  ledger.back("bob", 3000);
  ledger.back("ann", 5000);
  ledger.back("bob", 90_000); // away and back once more, later
  assert.deepEqual(ledger.cameBack(), { cutOff: 3, back: 2, lastBackMs: 4000, notBack: 1 });
  assert.equal(ledger.awaits("cid"), true);
  assert.equal(ledger.awaits("ann"), false);
  assert.equal(cameBackLine(ledger.cameBack()), "Of the 3 people connected when it broke 2 were back, the last of them after 4000 ms; 1 were not by the end.");
  ledger.cutOff(["ann"], 0);
  assert.equal(cameBackLine(ledger.cameBack()), "Of the 1 people connected when it broke 0 were back; 1 were not by the end.");
});

test("somebody who goes and comes again goes on with their own numbers: no message is sent under the key of an earlier one", async () => {
  const world = worldOf({ people: 1, seed: 1 });
  const evening = new Evening({ world, origin: "http://127.0.0.1", secret: "x", seed: 1, online: 1, ledger: new Ledger([]) });
  const keys = [];
  for (const person of evening.waiting) {
    person.openApp = async () => {};
    person.request = async (_label, _method, _path, body) => {
      keys.push(body.clientTxn);
      return { message: { conversationId: "chat", seq: keys.length } };
    };
  }
  evening.stay = async (person) => {
    person.model = { conversations: { chat: { type: "direct" } }, messages: {} };
    person.open = "chat";
    await person.send();
    person.model = { conversations: {} };
    evening.over = keys.length === 2;
  };
  await evening.arrive(0);
  while (!evening.over) await new Promise((done) => setTimeout(done, 50));
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
  assert.match(keys[1], /^load-2-/);
});

test("a statement counts for the request it is asked for, its body read and its deliveries made, and not for what goes on after the answer", async () => {
  const counts = new Counts();
  const deliveries = [];
  let after;
  const server = http.createServer((req, res) =>
    counts.request(req, res, () => {
      counts.statement("select 1 from session");
      req.resume();
      req.once("end", () => {
        counts.statement(req.url === "/read" ? "with moved as (update memberships set read_seq = 1) select 1" : "select 1 from messages for update of m skip locked");
        deliveries.push(counts.now());
        res.once("close", () => (after = new Promise((done) => setImmediate(() => done(counts.statement("select 'a reply begins'"))))));
        res.end();
      });
    }),
  );
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const ask = (path, asked) =>
    new Promise((done, failed) => {
      const req = http.request({ host: "127.0.0.1", port: server.address().port, path, method: "POST", agent, headers: asked ? { [ASKED]: asked } : {} }, (res) => res.resume().once("end", done));
      req.once("error", failed);
      req.end("{}");
    });
  await ask("/send", "a message");
  await ask("/read", "mark read");
  await ask("/send", "a message");
  await ask("/send"); // somebody the tool did not send
  await after;
  assert.deepEqual(deliveries, ["a message", "mark read", "a message", undefined]);
  await counts.delivery(deliveries[0], async () => {
    await null;
    counts.statement("select 1 from memberships");
  });
  await counts.delivery(undefined, async () => counts.statement("select 1 from memberships"));
  agent.destroy();
  server.close();
  const asks = counts.take();
  assert.deepEqual(asks, { "a message": { times: 2, statements: 2.5, writes: 0 }, "mark read": { times: 1, statements: 2, writes: 1 } });
  assert.equal(asksOf(asks)[2], "| a message | 2 | 2.5 | 0.00 |");
  assert.deepEqual(counts.take(), {});
});

test("somebody who wants to do something while the page waits for its turn to come back ends the wait", async () => {
  const evening = new Evening({ world: worldOf({ people: 1, seed: 1 }), origin: "http://127.0.0.1", secret: "x", seed: 1, online: 1, ledger: new Ledger([]) });
  const [person] = evening.waiting;
  person.random = () => 0; // (no pause between two things they do)
  person.status = "connecting";
  person.engine = { wake: () => (evening.over = true) };
  await evening.stay(person);
  assert.equal(evening.over, true);
});
