import { describe, expect, it } from "vitest";
import { personDisable } from "../../src/admin/commands/people.ts";
import type { CommandContext } from "../../src/admin/registry.ts";
import { exchangeDesk, expireDesk } from "../../src/agents/external/desk.ts";
import { resetTopic } from "../../src/agents/conversation.ts";
import { lockAgent } from "../../src/agents/store.ts";

import { SITE_ENV } from "../helpers/agents.ts";
import { group } from "../helpers/actors.ts";
import { useApp } from "../helpers/harness.ts";
import { SOCIAL_ON } from "../helpers/social.ts";
import { ownerChatKit } from "../helpers/owner-chat.ts";
import { loseKey } from "../helpers/unopened.ts";

/**
 * The only way IN is the signed-in owner's fresh send. Exercise the two HTTP surfaces together: the computer has a real pairing key but
 * no cookie, the people have cookies but no key. In particular a plugin page send stores the very same kind of owner message, with a
 * clientTxn too. Inferring a command from a stored message, or from a run asking about it, would fail these tests.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }) }, config: SOCIAL_ON, agentWorker: false });
const { call, person, pair, agentOn, signed } = ownerChatKit(app, db, "rd");
const path = "/api/connector/chat/desk";

async function setup() {
  const owner = await person();
  const pc = await pair(owner);
  const agent = await agentOn(owner, pc, { ownerChat: true });
  const base = `/api/conversations/${agent.conversationId}`;
  // The web marks its first delivery of a clientTxn `fresh`. Pass `fresh: undefined` for a retry or an older tab.
  const send = (clientTxn: string, fields = {}) => call(owner, "POST", base + "/messages", { clientTxn, text: "1", fresh: true, ...fields });
  const desk = (fields = {}, by = pc) => signed(path, by, { agentId: agent.id, mode: "full", ...fields });
  let counter = 0;
  /** The computer's switch: each change with its next counter (or the one given, to replay a late one). */
  const turn = (enabled: boolean, n = ++counter) => desk({ enabled, counter: n });
  const view = async () => {
    const { rows } = await db.query("select seq from external_desk_jobs where agent_id = $1", [agent.id]);
    return (await call(owner, "GET", base + "/desk" + (rows.length ? "?seqs=" + rows.map((r) => r.seq).join(",") : ""))).json;
  };
  const count = async () => (await db.query("select 1 from external_desk_jobs where agent_id = $1", [agent.id])).rowCount;
  const take = (epoch = 1) => desk({ take: true, epoch });
  const receipt = (fields: Record<string, unknown>, by = pc) => signed("/api/connector/chat/turn", by, { agentId: agent.id, more: 0, endedAt: new Date().toISOString(), answer: null, ...fields });
  return { owner, pc, agent, base, send, desk, turn, view, count, take, receipt };
}

describe("a command can only be the plain text of one fresh owner send", () => {
  it("only the sender's first delivery may become a job: a send lost before storage and retried after enable stays ordinary, stored decisions survive", async () => {
    const { agent, send, turn, count } = await setup();
    // Lose the first request before it can be stored. Its retry never says fresh, so it goes the ordinary way.
    expect(await count()).toBe(0);
    await turn(true);
    const retried = await send("lost", { fresh: undefined });
    expect(retried.status).toBe(201);
    expect(retried.json.message.desk).not.toBe(true);
    expect((await send("lost")).status).toBe(200);
    expect(await count()).toBe(0);
    expect((await db.query("select 1 from agent_runs where agent_id = $1", [agent.id])).rowCount).toBe(1);
    // An older tab never says fresh either.
    expect((await send("old-tab", { fresh: undefined, retry: true })).json.message.desk).not.toBe(true);
    expect(await count()).toBe(0);
    expect((await send("stored")).json.message.desk).toBe(true);
    await turn(false);
    expect((await send("stored", { fresh: undefined })).json.message.desk).toBe(true);
    expect(await count()).toBe(1);
  });

  it("off by default, and neither the ordinary plugin chat nor a quote, forward, file or picked mention becomes a job", async () => {
    const { owner, agent, pc, base, send, turn, view, count, take } = await setup();
    expect((await view()).enabled).toBe(false);
    const first = await send("before");
    expect(first.status).toBe(201);
    expect((await turn(true)).status).toBe(200);
    expect(await view()).toMatchObject({ enabled: true, mode: "full" });
    expect((await send("before")).status).toBe(200);
    expect((await send("quote", { replyToSeq: first.json.message.seq })).status).toBe(201);
    expect((await send("forward", { forwardOf: first.json.message.seq })).status).toBe(201);
    const file = await db.query("insert into attachments (conversation_id,uploader_id,blob_key,name,size,mime,inline) values ($1,$2,'desk-test','a.txt',1,'text/plain',false) returning id", [agent.conversationId, owner.id]);
    expect((await send("file", { attachmentId: file.rows[0].id })).status).toBe(201);
    expect((await send("pick", { text: "@" + agent.name, mentions: [{ id: agent.id, start: 0, length: agent.name.length + 1 }] })).status).toBe(201);
    expect((await signed("/api/connector/chat/send", pc, { agentId: agent.id, clientTxn: "page", text: "1" })).status).toBe(200);
    // Nor what the owner forwards there, from this chat or another, nor the note with it.
    for (const [i, over] of [{}, { merged: true }, { note: "1" }].entries()) {
      const sent = await call(owner, "POST", base + "/forwards", { from: agent.conversationId, seqs: [first.json.message.seq], clientTxn: "forwarded" + i, ...over });
      expect([sent.status, sent.json.messages?.some((m: { desk?: true }) => m.desk)]).toEqual([201, false]);
    }
    expect((await take()).json.deliver).toBeNull();
    expect(await count()).toBe(0);
  });

  it("a group message, a visitor's 留言 and its released run never enter the desk queue", async () => {
    const { owner, agent, turn, count, take } = await setup();
    const visitor = await person();
    const id = await group(app, owner, "1", [visitor, await person()]);
    expect((await call(owner, "POST", `/api/conversations/${id}/members`, { principalId: agent.id })).status).toBe(201);
    await turn(true);
    const base = `/api/conversations/${id}`;
    expect((await call(owner, "POST", base + "/messages", { text: "1", clientTxn: "group", fresh: true })).status).toBe(201);
    const mention = { id: agent.id, start: 0, length: agent.name.length + 1 };
    expect((await call(visitor, "POST", base + "/messages", { text: "@" + agent.name + " 1", mentions: [mention], clientTxn: "visitor", fresh: true })).status).toBe(201);
    const waiting = `/api/agents/${agent.id}/waiting`;
    const list = await call(owner, "GET", waiting);
    const item = list.json.groups[0].calls[0];
    expect(await count()).toBe(0);
    const released = await call(owner, "POST", waiting + "/release", { calls: [item.id] });
    expect(released.json.calls[0].outcome).toBe("queued");
    expect((await take()).json.deliver).toBeNull();
    expect(await count()).toBe(0);
  });

  it("the one resend of an ended line is named after it and its chat: a second tap on any screen is the same send, and the line says it was made", async () => {
    const { owner, agent, base, send, turn, view, count } = await setup();
    await turn(true);
    const first = await send("one");
    await call(owner, "POST", base + "/topic", {});
    expect((await view()).jobs[0]).toMatchObject({ state: "topic", resent: false });
    // A key naming the line alone (another chat's line of the same number) is not this line's resend.
    const resend = `resend-${agent.conversationId}-${first.json.message.seq}`;
    await send(`resend-${first.json.message.seq}`, { fresh: undefined });
    expect((await view()).jobs[0]).toMatchObject({ state: "topic", resent: false });
    const again = () => send(resend, { text: first.json.message.text });
    const made = await again();
    expect(made.status).toBe(201);
    expect(made.json.message.desk).toBe(true);
    const repeat = await again();
    expect(repeat.status).toBe(200);
    expect(repeat.json.message.seq).toBe(made.json.message.seq);
    expect(await count()).toBe(2);
    expect((await view()).jobs.map((j: any) => [j.requestId, j.state, j.resent])).toEqual([["one", "topic", true], [resend, "waiting", false]]);
  });
});

describe("the switch is the computer's, counted", () => {
  it("a late enable arriving after the off that followed it changes nothing; a repeat of an applied change answers the same", async () => {
    const { desk, turn, send, count } = await setup();
    const late = () => turn(true, 1);
    expect((await turn(false, 2)).json).toMatchObject({ enabled: false, counter: 2 });
    const delayed = await late();
    expect(delayed.status).toBe(200);
    expect(delayed.json).toMatchObject({ enabled: false, counter: 2, epoch: 0 });
    await send("while off");
    expect(await count()).toBe(0);
    const on = await turn(true, 3);
    expect(on.json).toMatchObject({ enabled: true, counter: 3, epoch: 1 });
    expect((await turn(true, 3)).json).toMatchObject({ enabled: true, counter: 3, epoch: 1 });
    expect((await desk({ enabled: true })).status).toBe(400);
    expect((await desk({ counter: 4 })).status).toBe(400);
  });

  it("a repeat of an enable already taken is answered even while the Agent is paused; a new enable then is refused", async () => {
    const { owner, agent, turn } = await setup();
    await turn(true, 1);
    expect((await call(owner, "POST", `/api/agents/${agent.id}/pause`, {})).status).toBeLessThan(300);
    expect((await turn(true, 1)).json).toMatchObject({ enabled: true, counter: 1 });
    await turn(false, 2);
    expect((await turn(true, 3)).status).toBe(403);
  });

  it("an Agent the site's operator turned off is its owner's here still: the switch turns on, a line is handed over and its turn is taken", async () => {
    const { pc, agent, turn, send, take, desk, receipt } = await setup();
    await db.query("update agents set disabled_at = now() where principal_id = $1", [agent.id]);
    expect((await signed("/api/connector/chat/self", pc, { agentId: agent.id })).status).toBe(200);
    expect((await turn(true)).json).toMatchObject({ enabled: true });
    const line = await send("one");
    expect(line.json.message.desk).toBe(true);
    expect((await take()).json.deliver).toEqual({ requestId: "one", text: "1" });
    await desk({ requestId: "one", report: "claimed" });
    const done = await receipt({ requestId: "one", turn: "s/1", last: true, end: "completed", said: "1", answer: "2" });
    expect(done.status).toBe(200);
    expect(done.json.seqs[0]).toBe(line.json.message.seq);
  });

  it("a new pairing starts the switch off and counts again from the start", async () => {
    const { owner, agent, turn, desk } = await setup();
    await turn(true, 7);
    const pc2 = await pair(owner, { agentId: agent.id, confirm: { ownerChat: true } });
    const fresh = await desk({}, pc2);
    expect(fresh.json).toMatchObject({ enabled: false, counter: 0 });
    expect((await desk({ enabled: true, counter: 1 }, pc2)).json).toMatchObject({ enabled: true, counter: 1 });
  });
});

describe("one delivery, by request id, in order, or an honest reason under the message", () => {
  it("handout holding the Agent and disable holding the owner can both commit", async () => {
    const { owner, agent, pc, desk, send, turn } = await setup();
    await turn(true);
    await send("one");
    const binding = { agentId: agent.id, conversationId: agent.conversationId, name: agent.name, paused: false, product: "deepseek_harness" as const };
    const access = { agent: binding, agents: [binding], ownerId: owner.id, connectionId: pc.connectionId, generation: pc.generation };
    // Re-enter each writer with its first lock already held. Neither can finish before the other has reached that point. A SHARE
    // on the person after taking the Agent closes the cycle whichever transaction PostgreSQL chooses to abort.
    let hold!: () => void, lock!: () => void;
    const held = new Promise<void>((resolve) => { hold = resolve; });
    const locked = new Promise<void>((resolve) => { lock = resolve; });
    const taking = db.tx(async (t) => {
      await lockAgent(t, agent.id, agent.conversationId);
      hold();
      await locked;
      return exchangeDesk(t, access, { agentId: agent.id, mode: "full", take: true, epoch: 1 }, true);
    });
    const disabling = db.tx(async (t) => {
      await held;
      await t.query("select id from principals where id = $1 for no key update", [owner.id]);
      lock();
      return personDisable.run(t, { mailPolicy: { deliver: false, perAddressHour: 1 } } as CommandContext, { personId: owner.id });
    });
    const results = await Promise.allSettled([taking, disabling]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect((await taking).deliver?.requestId).toBe("one");
    expect((await desk({ requestId: "one" })).json.renewed).not.toBe(true);
  });

  it("a take delayed across off and on leaves the next epoch's first send waiting", async () => {
    const { desk, send, view, turn } = await setup();
    await turn(true);
    const late = () => desk({ take: true, epoch: 1, mode: "ask" });
    await turn(false);
    await turn(true);
    await send("new");
    const result = await late();
    expect(result.status).toBe(200);
    expect(result.json.deliver).toBeNull();
    expect((await desk({ take: true })).status).toBe(400);
    expect((await view()).jobs[0].state).toBe("waiting");
    expect((await view()).mode).toBe("full");
    expect((await desk({ take: true, epoch: 3 })).json.deliver).toEqual({ requestId: "new", text: "1" });
  });

  it("an enabled Agent paused before the send handles it just as an ordinary paused chat does", async () => {
    const { owner, agent, turn, send, count } = await setup();
    await turn(true);
    expect((await call(owner, "POST", `/api/agents/${agent.id}/pause`, {})).status).toBeLessThan(300);
    const first = await send("paused");
    await turn(false);
    const ordinary = await send("off");
    expect(first.status).toBe(ordinary.status);
    expect(first.json.message?.desk).toBe(ordinary.json.message?.desk);
    expect(await count()).toBe(0);
  });

  it("an hour of healthy contact extends the actual lease and silence alone ends it", async () => {
    const { agent, desk, turn, send, take, view } = await setup();
    await turn(true);
    await send("long");
    const first = await take();
    const expiry = async () => (await db.query("select lease_until from external_desk_jobs where agent_id = $1", [agent.id])).rows[0].lease_until.getTime();
    expect(first.json.leaseUntil).toBe(await expiry());
    for (const minutes of [4, 5, 60]) {
      await db.query("update external_desk_jobs set handed_at = now() - $2 * interval '1 minute', lease_until = now() + interval '10 seconds' where agent_id = $1", [agent.id, minutes]);
      const next = await desk({ requestId: "long", report: "claimed" });
      expect(next.json.renewed).toBe(true);
      expect(next.json.leaseUntil).toBe(await expiry());
      expect(next.json.leaseUntil - next.json.serverNow).toBeGreaterThan(40_000);
    }
    await db.query("update external_desk_jobs set lease_until = now() - interval '1 second' where agent_id = $1", [agent.id]);
    expect((await desk({ requestId: "long" })).json.renewed).toBe(false);
    expect((await view()).jobs[0].state).toBe("uncertain");
  });

  it("two polls race for the head, only one gets text, a lost handout is uncertain, and a late receipt reuses the one owner row", async () => {
    const { owner, agent, send, turn, view, take, count, receipt } = await setup();
    // Compare the owner's account, daily consumption and ledger with what signup left. Not even a zero-cost usage record.
    const money = async () => (await db.query(
      `select (select balance_micro from accounts where principal_id = $1) as balance,
              (select sum(used_micro) from free_usage where owner_id = $1) as used,
              (select count(*) from balance_ledger where owner_id = $1) as entries,
              (select count(*) from usage_records where owner_id = $1) as calls`, [owner.id])).rows[0];
    const before = await money();
    await turn(true);
    const first = await send("a");
    expect(first.json.message.desk).toBe(true);
    expect(first.json.message.deskJob).toBe(true);
    expect((await send("a")).status).toBe(200);
    await send("b");
    expect(await count()).toBe(2);
    const results = await Promise.all([take(), take()]);
    expect(results.map((r) => r.json.deliver?.requestId).filter(Boolean)).toEqual(["a"]);
    expect((await take()).json.deliver).toBeNull();
    await db.query("update external_desk_jobs set lease_until = now() - interval '1 minute' where agent_id = $1 and request_id = 'a'", [agent.id]);
    expect((await view()).jobs[0].state).toBe("uncertain");
    expect((await take()).json.deliver.requestId).toBe("b");
    const fields = { turn: "s/1", said: "1", answer: "2", requestId: "a", last: true };
    const done = await receipt(fields);
    expect(done.status).toBe(200);
    expect(done.json.seqs[0]).toBe(first.json.message.seq);
    expect(done.json.seqs).toHaveLength(2);
    expect((await receipt(fields)).json.seqs).toEqual(done.json.seqs);
    expect((await receipt({ ...fields, turn: "s/2" })).status).toBe(400);
    expect((await view()).jobs.map((j: any) => j.requestId)).toEqual(["b"]);
    expect((await db.query("select 1 from messages where conversation_id = $1 and body ->> 'desk' = 'true'", [agent.conversationId])).rowCount).toBe(3);
    expect((await db.query("select 1 from agent_runs where agent_id = $1", [agent.id])).rowCount).toBe(0);
    expect(await money()).toEqual(before);
  });

  it("a line that did not open is not handed over and not counted as handed: its owner sees that it failed, and the next one goes", async () => {
    const { agent, send, turn, view, take } = await setup();
    await turn(true);
    await send("lost");
    await send("next", { text: "2" });
    await loseKey(db, "external_desk_jobs.command", "agent_id = $1 and request_id = 'lost'", [agent.id]);
    expect((await take()).json).toMatchObject({ deliver: null, leaseUntil: null });
    expect((await view()).jobs.map((j: any) => [j.requestId, j.state])).toEqual([["lost", "failed"], ["next", "waiting"]]);
    expect((await db.query("select command, handed_at from external_desk_jobs where request_id = 'lost' and agent_id = $1", [agent.id])).rows).toEqual([{ command: null, handed_at: null }]);
    expect((await take()).json.deliver).toEqual({ requestId: "next", text: "2" });
  });

  it("a turn holding native input too shows the phone line once, at its own seq, then only what was typed natively, then the answer", async () => {
    const { agent, turn, send, take, view, receipt, desk } = await setup();
    await turn(true);
    const first = await send("one");
    await take();
    await desk({ requestId: "one", report: "claimed" });
    // Typed natively before and after the phone line ("1") in the same turn: the recorder joined the three with "\n\n".
    const done = await receipt({ requestId: "one", turn: "s/1", last: true, end: "completed", said: "2\n\n1\n\n4", answer: "3" });
    expect(done.status).toBe(200);
    expect(done.json.seqs).toHaveLength(3);
    expect(done.json.seqs[0]).toBe(first.json.message.seq);
    const rows = await db.query("select seq, sender_id, body ->> 'text' as text from messages where conversation_id = $1 and seq = any($2::bigint[]) order by seq", [agent.conversationId, done.json.seqs]);
    expect(rows.rows.map((r) => r.text)).toEqual(["1", "2\n\n4", "3"]);
    const theirs = await db.query("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2", [agent.conversationId, rows.rows[0].sender_id]);
    expect(theirs.rows.filter((r) => r.text?.includes("1"))).toHaveLength(1);
    // The same receipt again answers the same seqs, nothing stored twice.
    expect((await receipt({ requestId: "one", turn: "s/1", last: true, end: "completed", said: "2\n\n1\n\n4", answer: "3" })).json.seqs).toEqual(done.json.seqs);
    expect((await view()).jobs).toEqual([]);
    expect((await db.query("select state from external_desk_jobs where agent_id = $1", [agent.id])).rows[0].state).toBe("done");
  });

  it("a receipt links only a job handed to this very binding", async () => {
    const { owner, agent, turn, send, take, receipt } = await setup();
    await turn(true);
    await send("one");
    await take();
    // Re-paired: the old handout is uncertain and no receipt of the new computer can claim it, whatever it says.
    const pc2 = await pair(owner, { agentId: agent.id, confirm: { ownerChat: true } });
    expect((await receipt({ requestId: "one", turn: "s/1", last: true, said: "1" }, pc2)).status).toBe(400);
    expect((await receipt({ requestId: "never", turn: "s/1", last: true, said: "1" }, pc2)).status).toBe(400);
  });

  it("the site never chooses a native session: a handout carries the text alone and an opening is no request", async () => {
    const { desk, turn, send, take } = await setup();
    expect((await desk({ open: "s" })).status).toBe(400);
    await turn(true);
    await send("first");
    expect((await take()).json.deliver).toEqual({ requestId: "first", text: "1" });
  });

  it("step 1's topics: a new session's first native turn starts one, a known session's turn after a reset lands in it, a handed line's turn keeps its own", async () => {
    const { owner, agent, base, turn, send, take, receipt, desk } = await setup();
    const opened = await receipt({ turn: "s/1", said: "1" });
    expect(opened.status).toBe(200);
    const notice = opened.json.seqs[0] - 1;
    expect(opened.json.topic).toBe(notice);
    const reset = await call(owner, "POST", base + "/topic", {});
    const later = await receipt({ turn: "s/2", said: "2" });
    expect(later.json.seqs[0]).toBe(reset.json.message.seq + 1);
    expect(later.json.topic).toBe(reset.json.message.seq);
    // A repeat answers the topic the turn landed in, even after another reset.
    await call(owner, "POST", base + "/topic", {});
    expect((await receipt({ turn: "s/2", said: "2" })).json.topic).toBe(reset.json.message.seq);
    await turn(true);
    const line = await send("phone");
    const handed = await take();
    expect(handed.json.topic).toBeGreaterThan(reset.json.message.seq);
    await desk({ requestId: "phone", report: "claimed" });
    // The computer made a new session for it: its first turn joins the line's topic, it does not start another.
    const ran = await receipt({ requestId: "phone", turn: "new/1", last: true, said: "1", answer: "ok" });
    expect(ran.json.seqs[0]).toBe(line.json.message.seq);
    expect(ran.json.topic).toBe(handed.json.topic);
    const notices = await db.query("select count(*)::int as n from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'topic_reset' and seq > $2", [agent.conversationId, handed.json.topic]);
    expect(notices.rows[0].n).toBe(0);
  });

  it("a window whose first turn came from the phone keeps the line's topic for that turn, and still gets its divider with its first turn typed there, once", async () => {
    const { turn, send, take, receipt, desk } = await setup();
    await turn(true);
    const line = await send("phone");
    const handed = await take();
    await desk({ requestId: "phone", report: "claimed" });
    // Opened by the button; its first turn held the phone line: no new topic there, and nothing waiting behind it is touched.
    const ran = await receipt({ requestId: "phone", turn: "b/1", last: true, end: "completed", said: "1", answer: "ok" });
    expect(ran.json.seqs[0]).toBe(line.json.message.seq);
    expect(ran.json.topic).toBe(handed.json.topic);
    // The owner's first turn typed in that window: its topic starts there, as step 1 starts one.
    const typed = await receipt({ turn: "b/2", said: "在电脑上" });
    expect(typed.status).toBe(200);
    expect(typed.json.topic).toBe(typed.json.seqs[0] - 1);
    expect(typed.json.topic).toBeGreaterThan(ran.json.seqs.at(-1));
    // Once: the next turn typed there lands in it.
    const next = await receipt({ turn: "b/3", said: "再一句" });
    expect(next.json.seqs[0]).toBe(typed.json.seqs.at(-1) + 1);
    expect(next.json.topic).toBe(typed.json.topic);
  });

  it("a report ends the job it names: failed and uncertain leave the next line free, and a stale request id never renews the next one", async () => {
    const { desk, turn, send, take, view } = await setup();
    await turn(true);
    await send("a");
    await send("b");
    await send("c");
    expect((await take()).json.deliver.requestId).toBe("a");
    expect((await desk({ requestId: "a", report: "claimed" })).json.renewed).toBe(true);
    await desk({ requestId: "a", report: "failed" });
    expect((await take()).json.deliver.requestId).toBe("b");
    expect((await desk({ requestId: "a" })).json.renewed).toBe(false);
    expect((await desk({ requestId: "b" })).json.renewed).toBe(true);
    await desk({ requestId: "b", report: "uncertain" });
    expect((await take()).json.deliver.requestId).toBe("c");
    expect((await view()).jobs.map((j: any) => j.state)).toEqual(["failed", "uncertain", "handed"]);
  });

  it("a topic reset waits for the binding before touching the same waiting lines as sign-out", async () => {
    const { agent, owner, turn, send, view } = await setup();
    await turn(true);
    await send("one");
    await send("two");
    // The session-ended listener takes this binding before its set of jobs. A reset that jumped straight to the
    // jobs could take the same two rows in the other order. Only a lock timeout on this binding proves the order.
    await db.tx(async (t) => {
      await t.query("select agent_id from external_agents where agent_id = $1 for update", [agent.id]);
      await expect(db.tx(async (other) => {
        await other.query("set local lock_timeout = '200ms'");
        await resetTopic(other, owner.id, agent.conversationId);
      })).rejects.toMatchObject({ code: "55P03" });
    });
    await db.tx((t) => resetTopic(t, owner.id, agent.conversationId));
    expect((await view()).jobs.map((j: any) => j.state)).toEqual(["topic", "topic"]);
  });

  it("a sweep skips a locked job instead of waiting on a handout while holding other jobs", async () => {
    const { agent, turn, send } = await setup();
    await turn(true);
    await send("held");
    await send("free");
    await db.query("update external_desk_jobs set created_at = now() - interval '13 hours' where agent_id = $1", [agent.id]);
    await db.tx(async (t) => {
      await t.query("select 1 from external_desk_jobs where agent_id = $1 and request_id = 'held' for update", [agent.id]);
      await db.tx(async (other) => {
        await other.query("set local lock_timeout = '500ms'");
        await expireDesk(other);
      });
      const jobs = await t.query("select state from external_desk_jobs where agent_id = $1 order by seq", [agent.id]);
      expect(jobs.rows.map((j) => j.state)).toEqual(["waiting", "expired"]);
    });
  });

  it("a status read returns only the requested messages on screen", async () => {
    const { owner, base, turn, send } = await setup();
    await turn(true);
    await send("hidden");
    const latest = await send("visible");
    const read = (suffix: string) => call(owner, "GET", base + "/desk" + suffix);
    expect((await read("")).json.jobs).toHaveLength(0);
    const visible = await read("?seqs=" + latest.json.message.seq);
    expect(visible.json.jobs.map((j: any) => j.requestId)).toEqual(["visible"]);
  });

  it("only the owner can withdraw a waiting line and stop names just the running one", async () => {
    const { owner, base, send, desk, turn, view, take } = await setup();
    await turn(true);
    await send("a");
    await send("b");
    expect((await call(await person(), "POST", base + "/desk/withdraw", { requestId: "a" })).status).toBe(404);
    expect((await call(owner, "POST", base + "/desk/withdraw", { requestId: "a" })).status).toBe(200);
    expect((await take()).json.deliver.requestId).toBe("b");
    await desk({ requestId: "b", report: "claimed" });
    await call(owner, "POST", base + "/desk/stop", { requestId: "a" });
    expect((await desk({ requestId: "b" })).json.renewed).toBe(true);
    await call(owner, "POST", base + "/desk/stop", { requestId: "b" });
    expect((await desk({ requestId: "b" })).json.renewed).toBe(false);
    await desk({ requestId: "b", report: "stopped" });
    expect((await view()).jobs.map((j: any) => j.state)).toEqual(["withdrawn", "stopped"]);
  });

  it("a new topic, twelve hours asleep, switch off and re-pair each leave a waiting line unsent", async () => {
    const { owner, agent, base, send, turn, view, take } = await setup();
    await turn(true);
    await send("topic");
    await call(owner, "POST", base + "/topic", {});
    await send("time");
    await db.query("update external_desk_jobs set created_at = now() - interval '13 hours' where request_id = 'time' and agent_id = $1", [agent.id]);
    expect((await take()).json.deliver).toBeNull();
    await send("off");
    await turn(false);
    expect((await turn(true, 1)).json.enabled).toBe(false);
    await turn(true);
    expect((await take(3)).json.deliver).toBeNull();
    await send("old");
    await pair(owner, { agentId: agent.id, confirm: { ownerChat: true } });
    expect((await view()).jobs.map((j: any) => j.state)).toEqual(["topic", "expired", "off", "off"]);
    expect((await take()).status).toBe(403);
  });

  it("another computer, the owner's own or somebody else's, a changed generation, a lost grant and an ineligible account cannot take a waiting line", async () => {
    const { owner, pc, agent, turn, send, take, desk } = await setup();
    await turn(true);
    await send("a");
    for (const by of [await pair(owner), await pair(await person())]) expect((await desk({ take: true, epoch: 1 }, by)).status).toBe(403);
    await db.query("update external_connections set generation = generation + 1 where id = $1", [pc.connectionId]);
    expect((await take()).status).toBe(403);
    await db.query("update external_connections set generation = generation - 1 where id = $1", [pc.connectionId]);
    await db.query("update external_agents set owner_chat = false where agent_id = $1", [agent.id]);
    expect((await take()).status).toBe(403);
    await db.query("update external_agents set owner_chat = true where agent_id = $1", [agent.id]);
    await db.query("delete from terms_acceptances where principal_id = $1", [owner.id]);
    expect((await take()).json.deliver).toBeNull();
    expect((await db.query("select 1 from external_desk_jobs where handed_at is not null and agent_id = $1", [agent.id])).rowCount).toBe(0);
  });

  it("the issuing login must still exist both at handout and at renewal", async () => {
    const { owner, send, desk, turn, take } = await setup();
    await turn(true);
    await send("a");
    await send("b");
    expect((await take()).json.deliver.requestId).toBe("a");
    await db.query('delete from "session" where "userId" = (select auth_user_id from principals where id = $1)', [owner.id]);
    expect((await desk({ requestId: "a" })).json.renewed).toBe(false);
    expect((await take()).json.deliver).toBeNull();
  });
});
