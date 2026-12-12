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
  const send = (clientTxn: string, fields = {}) => call(owner, "POST", base + "/messages", { clientTxn, text: "1", ...fields });
  const desk = (fields = {}) => signed(path, pc, { agentId: agent.id, mode: "full", ...fields });
  const view = async () => {
    const { rows } = await db.query("select seq from external_desk_jobs where agent_id = $1", [agent.id]);
    return (await call(owner, "GET", base + "/desk" + (rows.length ? "?seqs=" + rows.map((r) => r.seq).join(",") : ""))).json;
  };
  const count = async () => (await db.query("select 1 from external_desk_jobs where agent_id = $1", [agent.id])).rowCount;
  const take = (epoch = 1) => desk({ take: true, epoch });
  return { owner, pc, agent, base, send, desk, view, count, take };
}

describe("a command can only be the plain text of one new owner send", () => {
  it("a plain send lost before storage stays ordinary on retry after enable and stored decisions survive either switch change", async () => {
    const { agent, send, desk, count } = await setup();
    // Lose the first request before it can be stored. The site cannot distinguish that from a fresh send without the sender's bit.
    const first = { clientTxn: "lost", text: "1" };
    expect(await count()).toBe(0);
    await desk({ enabled: true, epoch: 0 });
    const retried = await send(first.clientTxn, { retry: true });
    expect(retried.status).toBe(201);
    expect(retried.json.message.desk).not.toBe(true);
    expect((await send(first.clientTxn)).status).toBe(200);
    expect(await count()).toBe(0);
    expect((await db.query("select 1 from agent_runs where agent_id = $1", [agent.id])).rowCount).toBe(1);
    await send("stored");
    await desk({ enabled: false, epoch: 1 });
    expect((await send("stored", { retry: true })).json.message.desk).toBe(true);
    expect(await count()).toBe(1);
  });

  it("off by default, a retry stays ordinary across enable, and neither the ordinary plugin chat nor a quote, forward or picked mention becomes a job", async () => {
    const { owner, agent, pc, send, desk, view, count, take } = await setup();
    expect((await view()).enabled).toBe(false);
    const first = await send("before");
    expect(first.status).toBe(201);
    expect((await desk({ enabled: true, epoch: 0 })).status).toBe(200);
    expect(await view()).toMatchObject({ enabled: true, mode: "full" });
    expect((await send("before")).status).toBe(200);
    expect((await send("quote", { replyToSeq: first.json.message.seq })).status).toBe(201);
    expect((await send("forward", { forwardOf: first.json.message.seq })).status).toBe(201);
    const file = await db.query("insert into attachments (conversation_id,uploader_id,blob_key,name,size,mime,inline) values ($1,$2,'desk-test','a.txt',1,'text/plain',false) returning id", [agent.conversationId, owner.id]);
    expect((await send("file", { attachmentId: file.rows[0].id })).status).toBe(201);
    expect((await send("pick", { text: "@" + agent.name, mentions: [{ id: agent.id, start: 0, length: agent.name.length + 1 }] })).status).toBe(201);
    expect((await signed("/api/connector/chat/send", pc, { agentId: agent.id, clientTxn: "page", text: "1" })).status).toBe(200);
    expect((await take()).json.deliver).toBeNull();
    expect(await count()).toBe(0);
  });

  it("a group message, a visitor's 留言 and its released run never enter the desk queue", async () => {
    const { owner, agent, desk, count, take } = await setup();
    const visitor = await person();
    const id = await group(app, owner, "1", [visitor, await person()]);
    expect((await call(owner, "POST", `/api/conversations/${id}/members`, { principalId: agent.id })).status).toBe(201);
    await desk({ enabled: true, epoch: 0 });
    const base = `/api/conversations/${id}`;
    expect((await call(owner, "POST", base + "/messages", { text: "1", clientTxn: "group" })).status).toBe(201);
    const mention = { id: agent.id, start: 0, length: agent.name.length + 1 };
    expect((await call(visitor, "POST", base + "/messages", { text: "@" + agent.name + " 1", mentions: [mention], clientTxn: "visitor" })).status).toBe(201);
    const waiting = `/api/agents/${agent.id}/waiting`;
    const list = await call(owner, "GET", waiting);
    const item = list.json.groups[0].calls[0];
    expect(await count()).toBe(0);
    const released = await call(owner, "POST", waiting + "/release", { calls: [item.id] });
    expect(released.json.calls[0].outcome).toBe("queued");
    expect((await take()).json.deliver).toBeNull();
    expect(await count()).toBe(0);
  });
});

describe("one delivery, by request id, in order, or an honest reason under the message", () => {
  it("handout holding the Agent and disable holding the owner can both commit", async () => {
    const { owner, agent, pc, desk, send } = await setup();
    await desk({ enabled: true, epoch: 0 });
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
    const { desk, send, view } = await setup();
    await desk({ enabled: true, epoch: 0 });
    const late = () => desk({ take: true, epoch: 1, mode: "ask" });
    await desk({ enabled: false, epoch: 1 });
    await desk({ enabled: true, epoch: 2 });
    await send("new");
    const result = await late();
    expect(result.status).toBe(200);
    expect(result.json.deliver).toBeNull();
    expect((await desk({ take: true })).status).toBe(400);
    expect((await view()).jobs[0].state).toBe("waiting");
    expect((await view()).mode).toBe("full");
    expect((await desk({ take: true, epoch: 3 })).json.deliver.requestId).toBe("new");
  });

  it("an enabled Agent paused before the send handles it just as an ordinary paused chat does", async () => {
    const { owner, agent, desk, send, count } = await setup();
    await desk({ enabled: true, epoch: 0 });
    expect((await call(owner, "POST", `/api/agents/${agent.id}/pause`, {})).status).toBeLessThan(300);
    const first = await send("paused");
    await desk({ enabled: false, epoch: 1 });
    const ordinary = await send("off");
    expect(first.status).toBe(ordinary.status);
    expect(first.json.message?.desk).toBe(ordinary.json.message?.desk);
    expect(await count()).toBe(0);
  });

  it("an hour of healthy contact extends the actual lease and silence alone ends it", async () => {
    const { agent, desk, send, take, view } = await setup();
    await desk({ enabled: true, epoch: 0 });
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
    const { owner, pc, agent, send, desk, view, take, count } = await setup();
    // Compare the owner's account, daily consumption and ledger with what signup left. Not even a zero-cost usage record.
    const money = async () => (await db.query(
      `select (select balance_micro from accounts where principal_id = $1) as balance,
              (select sum(used_micro) from free_usage where owner_id = $1) as used,
              (select count(*) from balance_ledger where owner_id = $1) as entries,
              (select count(*) from usage_records where owner_id = $1) as calls`, [owner.id])).rows[0];
    const before = await money();
    await desk({ enabled: true, epoch: 0 });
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
    const fields = { agentId: agent.id, turn: "s/1", more: 0, endedAt: new Date().toISOString(), said: "1", answer: "2", requestId: "a", last: true };
    const receipt = () => signed("/api/connector/chat/turn", pc, fields);
    const done = await receipt();
    expect(done.status).toBe(200);
    expect(done.json.seqs[0]).toBe(first.json.message.seq);
    expect(done.json.seqs).toHaveLength(2);
    expect((await receipt()).json.seqs).toEqual(done.json.seqs);
    expect((await signed("/api/connector/chat/turn", pc, { ...fields, turn: "s/2" })).status).toBe(400);
    expect((await view()).jobs.map((j: any) => j.requestId)).toEqual(["b"]);
    expect((await db.query("select 1 from messages where conversation_id = $1 and body ->> 'desk' = 'true'", [agent.conversationId])).rowCount).toBe(3);
    expect((await db.query("select 1 from agent_runs where agent_id = $1", [agent.id])).rowCount).toBe(0);
    expect(await money()).toEqual(before);
  });

  it("a mixed turn reports why stop left it running and links only the desk occurrence even after completion", async () => {
    const { owner, pc, agent, base, desk, send, take, view } = await setup();
    await desk({ enabled: true, epoch: 0 });
    const first = await send("one");
    await take();
    await desk({ requestId: "one", report: "claimed" });
    await call(owner, "POST", base + "/desk/stop", { requestId: "one" });
    expect((await desk({ requestId: "one", report: "mixed" })).status).toBe(200);
    expect((await view()).jobs[0].state).toBe("mixed");
    const fields = { agentId: agent.id, requestId: "one", turn: "s/1", last: true, more: 0, endedAt: new Date().toISOString(), answer: "3" };
    const record = (said: string) => signed("/api/connector/chat/turn", pc, { ...fields, said });
    expect((await record("1\n\n2")).status).toBe(400);
    const done = await record("1");
    expect(done.json.seqs).toHaveLength(2);
    expect(done.json.seqs[0]).toBe(first.json.message.seq);
    expect((await view()).jobs[0].state).toBe("mixed");
  });

  it("a topic reset waits for the binding before touching the same waiting lines as sign-out", async () => {
    const { agent, owner, desk, send, view } = await setup();
    await desk({ enabled: true, epoch: 0 });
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
    const { agent, desk, send } = await setup();
    await desk({ enabled: true, epoch: 0 });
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

  it("a receipt cannot attach a handout to another session even with the same request and words", async () => {
    const { agent, pc, desk, send, take } = await setup();
    await desk({ open: "original" });
    await desk({ enabled: true, epoch: 0 });
    await send("one");
    await take();
    const record = (turn: string) => signed("/api/connector/chat/turn", pc, { agentId: agent.id, requestId: "one", turn, more: 0,
      last: true, endedAt: new Date().toISOString(), said: "1", answer: "2" });
    expect((await record("other/1")).status).toBe(400);
    expect((await record("original/1")).status).toBe(200);
  });

  it("a status read returns only the requested messages on screen", async () => {
    const { owner, base, desk, send } = await setup();
    await desk({ enabled: true, epoch: 0 });
    await send("hidden");
    const latest = await send("visible");
    const read = (suffix: string) => call(owner, "GET", base + "/desk" + suffix);
    expect((await read("")).json.jobs).toHaveLength(0);
    const visible = await read("?seqs=" + latest.json.message.seq);
    expect(visible.json.jobs.map((j: any) => j.requestId)).toEqual(["visible"]);
  });

  it("only the owner can withdraw a waiting line and stop names just the running one", async () => {
    const { owner, base, send, desk, view, take } = await setup();
    await desk({ enabled: true, epoch: 0 });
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
    const { owner, agent, base, send, desk, view, take } = await setup();
    const enabled = await desk({ enabled: true, epoch: 0 });
    await send("topic");
    await call(owner, "POST", base + "/topic", {});
    await send("time");
    await db.query("update external_desk_jobs set created_at = now() - interval '13 hours' where request_id = 'time' and agent_id = $1", [agent.id]);
    expect((await take()).json.deliver).toBeNull();
    await send("off");
    const off = await desk({ enabled: false, epoch: enabled.json.epoch });
    expect((await desk({ enabled: true, epoch: 0 })).json.enabled).toBe(false);
    await desk({ enabled: true, epoch: off.json.epoch });
    expect((await take(3)).json.deliver).toBeNull();
    await send("old");
    await pair(owner, { agentId: agent.id, confirm: { ownerChat: true } });
    expect((await view()).jobs.map((j: any) => j.state)).toEqual(["topic", "expired", "off", "off"]);
    expect((await take()).status).toBe(403);
  });

  it("a changed generation, a lost grant and an ineligible account cannot take a waiting line", async () => {
    const { owner, pc, agent, desk, send, take } = await setup();
    await desk({ enabled: true, epoch: 0 });
    await send("a");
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

  it("opening the native session chooses it for a phone send before any turn is recorded", async () => {
    const { desk, send, take, view } = await setup();
    const opened = await desk({ open: "s" });
    expect(opened.status).toBe(200);
    expect((await desk({ open: "s" })).json.topic).toBe(opened.json.topic);
    await desk({ enabled: true, epoch: 0 });
    await send("first");
    expect((await take()).json.deliver.session).toBe("s");
    expect((await view()).jobs[0].state).toBe("handed");
  });

  it("the first receipt after reset from an already recorded session cannot open that topic", async () => {
    const { agent, pc, owner, base, desk, send, take } = await setup();
    const record = (n: number) => signed("/api/connector/chat/turn", pc, { agentId: agent.id, turn: "s/" + n, more: 0,
      endedAt: new Date().toISOString(), said: "1", answer: null });
    await desk({ open: "s" });
    expect((await record(1)).status).toBe(200);
    const reset = await call(owner, "POST", base + "/topic", {});
    expect((await record(2)).json.seqs[0]).toBe(reset.json.message.seq + 1);
    await desk({ enabled: true, epoch: 0 });
    await send("new");
    const got = await take();
    expect(got.json.topic).toBe(reset.json.message.seq);
    expect(got.json.deliver.session).toBeNull();
    expect((await desk({ requestId: "new", open: "fresh" })).json.renewed).toBe(true);
    await desk({ requestId: "new", report: "failed" });
    await send("next");
    expect((await take()).json.deliver.session).toBe("fresh");
  });

  it("a turn begun at the desk fixes the target, a stop or a stale poll can never renew the next request", async () => {
    const { pc, agent, desk, send, take } = await setup();
    await signed("/api/connector/chat/turn", pc, { agentId: agent.id, turn: "s/1", more: 0, endedAt: new Date().toISOString(), said: "1", answer: null });
    await desk({ enabled: true, epoch: 0 });
    await send("a");
    await send("b");
    expect((await take()).json.deliver.session).toBe("s");
    expect((await desk({ requestId: "a", report: "claimed" })).json.renewed).toBe(true);
    await desk({ requestId: "a", report: "failed" });
    expect((await take()).json.deliver.requestId).toBe("b");
    expect((await desk({ requestId: "a" })).json.renewed).toBe(false);
    expect((await desk({ requestId: "b" })).json.renewed).toBe(true);
  });

  it("the issuing login must still exist both at handout and at renewal", async () => {
    const { owner, send, desk, take } = await setup();
    await desk({ enabled: true, epoch: 0 });
    await send("a");
    await send("b");
    expect((await take()).json.deliver.requestId).toBe("a");
    await db.query('delete from "session" where "userId" = (select auth_user_id from principals where id = $1)', [owner.id]);
    expect((await desk({ requestId: "a" })).json.renewed).toBe(false);
    expect((await take()).json.deliver).toBeNull();
  });
});
