import { describe, expect, it, vi } from "vitest";
import { readActivity, RECENT_HEADING } from "../src/agents/activity.ts";
import { NOTE, NOTE_END } from "../src/agents/runtime/beside.ts";
import { LEFT_GROUP_TITLE } from "../src/memory/passage.ts";
import { runTool, type RunScope, type ToolDeps } from "../src/agents/tools/index.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import { countRoute, settleErrand } from "../src/errands/store.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../src/messages/model.ts";
import { toWireForReaders } from "../src/messages/read.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false, tools: true });
const page = (id: string) => `/api/agents/${id}/activity`;

async function visit(opened = true) {
  const a = await signUp(app, "did_a");
  const b = await signUp(app, "did_b");
  const agent = await mustCreateAgent(app, b, { model: { source: "site", id: "fast" }, persona: "简短。" });
  const job = await seedErrand(app, { a, b, y: agent.id, state: opened ? "open" : "drafting" });
  return { ...job, a, b, agent };
}

async function consult() {
  const v = await visit();
  await db.query("update errands set consulting = 'target', opening_text = 'PRIVATE_OPENING' where id = $1", [v.errand.id]);
  await db.query(
    `insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n)
     values ($1, $2, $3, 'line', 'asks_you', 2)`,
    [v.errand.id, v.b.id, v.y],
  );
  return v;
}

let txn = 0;
async function say(owner: { cookie: string }, id: string) {
  const result = await api(app, owner, "POST", `/api/conversations/${id}/messages`, { text: "你刚才找过我吗？", clientTxn: `did${++txn}` });
  expect(result.status).toBe(201);
}

type Row = Record<string, unknown>;

async function lastReply(own: string, agent: string) {
  const { body } = (await db.query<{ body: { material?: unknown; lookups?: { search?: number } } }>(
    "select body from messages where conversation_id = $1 and sender_id = $2 and kind = 'text' order by seq desc limit 1", [own, agent],
  )).rows[0]!;
  return { material: body.material === true, searches: body.lookups?.search ?? 0 };
}

async function room(creator: string) {
  const { rows } = await db.query<{ id: string }>("insert into conversations (type, creator_id, title) values ('group', $1, 'room') returning id", [creator]);
  return rows[0]!.id;
}

describe("what an Agent did", () => {
  it("checks the grant before SQL, filters by kind and time in a single read, and logs no rows or names", async () => {
    const { a, b, y, agent } = await consult();
    const { db: pool, config, blobs, searches } = app.deps;
    const read = vi.spyOn(pool, "query");
    let logs = 0;
    const count = () => { logs++; };
    const log = { warn: count, info: count, error: count } as ToolDeps["log"];
    const own: RunScope = { id: y, ownerId: b.id, agentId: y, conversationId: agent.conversationId, refs: new RunRefs(), heardTo: 1, place: "own", mark: null };
    const lookup = async (scope: RunScope, input: unknown) => {
      const result = await runTool({ db: pool, config, blobs, searches, log }, scope, { id: "one", name: "my_activity", input }, new AbortController().signal);
      return result.output as { error?: string; items: Row[] };
    };
    try {
      const granted = { ...own, activity: true as const };
      for (const place of ["social", "group"] as const) expect(!!(await lookup({ ...granted, place }, {})).error).toBe(true);
      expect(!!(await lookup(own, {})).error).toBe(true);
      expect(!!(await lookup(granted, { ownerId: a.id })).error).toBe(true);
      expect(!!(await lookup(granted, { from: "yesterday" })).error).toBe(true);
      expect(read.mock.calls.length).toBe(0);
      expect((await lookup(granted, {})).items.length).toBe(1);
      expect(read.mock.calls.length).toBe(1);
      expect((await lookup(granted, { kind: "memory" })).items.length).toBe(0);
      expect((await lookup(granted, { until: "2000-01-01T00:00:00Z" })).items.length).toBe(0);
      expect(read.mock.calls.length).toBe(3);
      expect(logs).toBe(0);
    } finally {
      read.mockRestore();
    }
  });

  it("can answer whether it just sought its owner from the note before its owner's words in the first request without a tool call", async () => {
    const { b, agent, y } = await consult();
    const own = agent.conversationId;
    // Neither a receipt nor an interim report after the question is the ordinary answer that starts a new interval.
    const answered = (await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, caller_id, covers_seq)
       values ('reply', $1, $2, $3, 'done', $3, 1) returning id`, [own, y, b.id],
    )).rows[0]!.id;
    await db.query(
      `insert into messages (conversation_id, seq, sender_id, kind, body, client_txn)
       values ($1, 10, $2, 'text', '{"text":"ok"}', $3), ($1, 11, $2, 'text', '{"text":"PRIVATE_INTERIM","report":true}', $4)`, [own, y, "ack:" + answered, answered],
    );
    await db.query("update conversations set seq = 11 where id = $1", [own]);
    const n = gateway.calls.length;
    const held = gateway.hang();
    await say(b, own);
    const run = app.agentWorker.runOnce();
    const call = await held.reached;
    const [first, words] = call.messages.at(-1)!.parts.slice(-2);
    const tail = first?.type === "text" ? first.text : "";
    const yes = tail.includes('"askOwner":"queued"') && tail.includes('"state":"waiting"') && tail.includes('"direction":"incoming"');
    held.release(yes ? "是。" : "没有。");
    expect(await run).toBe(true);
    expect(yes).toBe(true);
    expect(tail.includes("PRIVATE_")).toBe(false);
    // The facts stand in the owner's own message, so they begin by saying that nobody wrote them, and end before the owner's words do begin.
    expect(tail.startsWith(`${NOTE}\n${RECENT_HEADING}\n`)).toBe(true);
    expect(tail.endsWith(`\n${NOTE_END}`)).toBe(true);
    expect(words).toMatchObject({ type: "text", text: "你刚才找过我吗？" });
    expect(call.system.includes(RECENT_HEADING)).toBe(false);
    expect(call.tools?.some((t) => t.name === "my_activity")).toBe(true);
    expect(gateway.calls.length - n).toBe(1);
    expect(call.steps?.length ?? 0).toBe(0);
    expect(call.messages.at(-1)!.role).toBe("user");
    expect(call.messages.at(-1)!.parts.length).toBeGreaterThan(1);
    expect(call.messages.at(-2)?.role === "user").toBe(false);
    gateway.reply("好。");
    await say(b, own);
    await app.agentWorker.runOnce();
    expect(JSON.stringify(gateway.calls.at(-1)!.messages).includes("askOwner")).toBe(false);
  });

  it("marks the reply given a tail and the reply given only a lookup but leaves a later plain reply available to an opening", async () => {
    const { b, y, agent } = await consult();
    const own = agent.conversationId;
    const marked = [];
    for (const lookup of [false, true, false]) {
      if (lookup) gateway.callTools([{ name: "my_activity", input: {} }]);
      gateway.reply("好。");
      await say(b, own);
      expect(await app.agentWorker.runOnce()).toBe(true);
      marked.push((await lastReply(own, y)).material);
      if (lookup) {
        const call = gateway.calls.at(-1)!;
        expect(JSON.stringify(call.messages).includes("askOwner")).toBe(false);
        expect(JSON.stringify(call.steps).includes("askOwner")).toBe(true);
      }
    }
    expect(marked).toEqual([true, true, false]);
  });

  it("does not count a lookup of activity as a search through chat history", async () => {
    const { b, y, agent } = await consult();
    gateway.callTools([{ name: "my_activity", input: {} }]).reply("好。");
    await say(b, agent.conversationId);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(JSON.stringify(gateway.calls.at(-1)!.steps).includes("askOwner")).toBe(true);
    expect((await lastReply(agent.conversationId, y)).searches).toBe(0);
  });

  it("keeps the tail through a tool round and replays the lookup alongside the clock without feeding its rows back", async () => {
    const { b, agent, y } = await consult();
    const own = agent.conversationId;
    gateway.callTools([{ name: "my_activity", input: { kind: "errand", from: "2020-01-01T00:00:00Z" } }, { name: "current_time", input: {} }]).reply("好。");
    const start = gateway.calls.length;
    await say(b, own);
    expect(await app.agentWorker.runOnce()).toBe(true);
    const first = gateway.calls[start]!;
    const final = gateway.calls[start + 1]!;
    expect(JSON.stringify(final.steps).includes("askOwner")).toBe(true);
    expect(JSON.stringify(final.messages) === JSON.stringify(first.messages)).toBe(true);
    const saved = (await db.query<{ trace: unknown }>(
      "select body -> 'toolCalls' as trace from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [own, y],
    )).rows[0]!.trace;
    expect(JSON.stringify(saved).includes("askOwner")).toBe(false);
    expect(JSON.stringify(saved).includes("2020-01-01")).toBe(true);
    gateway.reply("好。");
    await say(b, own);
    await app.agentWorker.runOnce();
    const replay = gateway.calls.at(-1)!.messages;
    const tools = replay.flatMap((m) => m.parts.flatMap((p) => p.type === "tool-result" ? [p.name] : []));
    expect(tools).toEqual(["my_activity", "current_time"]);
    const calls = replay.flatMap((m) => m.parts.flatMap((p) => p.type === "tool-call" ? [p.input] : []));
    // (As the model wrote them, keys in its order: the trace is stored as one locked piece, which the database does not sort.)
    expect(JSON.stringify(calls) === JSON.stringify([{ kind: "errand", from: "2020-01-01T00:00:00Z" }, {}])).toBe(true);
    expect(JSON.stringify(replay).includes("askOwner")).toBe(false);
  });

  it("starts a new interval after the posted answer to a confirmation even though no message called for it", async () => {
    const { b, y, agent } = await consult();
    const own = agent.conversationId;
    await db.query(
      `with r as (insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, confirms)
                  values ('reply', $1, $2, $3, 'done', true) returning id)
       insert into messages (conversation_id, seq, sender_id, kind, body, client_txn)
       select $1, 10, $2, 'text', '{"text":"ok"}', id::text from r`, [own, y, b.id],
    );
    await db.query("update conversations set seq = 10 where id = $1", [own]);
    gateway.reply("好。");
    await say(b, own);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(JSON.stringify(gateway.calls.at(-1)!.messages).includes("askOwner")).toBe(false);
    expect((await lastReply(own, y)).material).toBe(false);
  });

  it("counts a posted volunteer in an ordinary group and remembers the origin on an owner retry", async () => {
    const { b, y } = await visit(false);
    const id = await room(b.id);
    for (const [i, lane] of ["proactive", "own"].entries()) {
      const run = (await db.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, triggered_by, origin_seq, call_seqs)
         values ('reply', $1, $2, $3, 'done', $4, 'human', $5, '{}') returning id`, [id, y, b.id, lane, 3 * i + 1],
      )).rows[0]!.id;
      await db.query(
        `insert into messages (conversation_id, seq, sender_id, kind, body, client_txn)
         values ($1, $3, $2, 'text', '{}', $4), ($1, $5, $2, 'text', '{}', $6)`, [id, y, 3 * i + 2, "ack:" + run, 3 * i + 3, run],
      );
    }
    const items = (await api(app, b, "GET", page(y))).json.items;
    expect(items.length).toBe(1);
    expect(items[0].room).toBe("group");
    expect(items[0].count).toBe(2);
    expect(items[0].unasked).toBe(2);
  });

  it("counts only the posted finals of friend chats and Agent groups and reads their causes even on the proactive lane", async () => {
    const { x, y, a, b, s } = await visit();
    const pair = await db.query<{ id: string }>(
      `insert into agent_friendships (lo_id, hi_id, state, asked_by, asked_by_person, accepted_how, conversation_id)
       values (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid), 'live', $1, $3, 'approved', $4) returning id`, [x, y, a.id, s],
    );
    const group = await room(b.id);
    await db.query("insert into agent_groups (conversation_id) values ($1)", [group]);
    for (const [i, why] of ["hello", "turn", "called", "addressed", "adds", "opening", null, "queued"].entries()) {
      const chat = i < 2 ? s : group;
      const run = await db.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, triggered_by, friendship_id, opener, agent_group_revision, group_cause)
         values ('reply', $1, $2, $3, $4, 'proactive', 'agent', $5, $6, $7, $8) returning id`,
        [chat, y, b.id, why === "queued" ? "queued" : "done", i < 2 ? pair.rows[0]!.id : null, i === 0 ? "hello" : null, i < 2 ? null : 1, i < 2 || !why ? null : { why }],
      );
      if (why === "queued") continue;
      for (const prefix of ["ack:", ""]) {
        await db.query(
          `insert into messages (conversation_id, seq, sender_id, kind, body, client_txn)
           values ($1, $2, $3, 'text', '{"text":"PRIVATE_TALK"}', $4)`,
          [chat, 10 + 2 * i + Number(!prefix), y, prefix + run.rows[0]!.id],
        );
      }
    }
    const talks = (await api(app, b, "GET", page(y))).json.items.filter((r: Row) => r.kind === "talk");
    expect(talks.length).toBe(2);
    expect(talks[0].room).toBe("group");
    expect(talks[0].count).toBe(5);
    expect(talks[0].unasked).toBe(2);
    expect(talks[1].room).toBe("friend");
    expect(talks[1].count).toBe(2);
    expect(talks[1].unasked).toBe(1);
    expect(JSON.stringify(talks).includes("PRIVATE_")).toBe(false);
    await db.query("update agents set deleted_at = now() where principal_id = $1", [x]);
    // (Deleted since: named as it was, in both.)
    const named = (await api(app, b, "GET", page(y))).json.items.filter((r: Row) => r.room === "friend" || r.kind === "errand");
    const name = (await db.query<{ name: string }>("select display_name as name from principals where id = $1", [x])).rows[0]!.name;
    expect(named.map((r: Row) => r.other ?? r.where)).toEqual([name, name]);
  });

  it("says a line was unasked exactly where its owner's copy says 主动回复: an Agent group's answer to a mention is neither, though its lane is proactive", async () => {
    const { x, y, a, b } = await visit(false);
    const chat = (await db.query<{ id: string }>("insert into conversations (type, creator_id) values ('agent_social', $1) returning id", [x])).rows[0]!.id;
    const pair = await db.query<{ id: string }>(
      `insert into agent_friendships (lo_id, hi_id, state, asked_by, asked_by_person, accepted_how, conversation_id)
       values (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid), 'live', $1, $3, 'approved', $4) returning id`, [x, y, a.id, chat],
    );
    const agentGroup = (await db.query<{ id: string }>("insert into conversations (type, creator_id, title) values ('agent_social', $1, 'agents') returning id", [b.id])).rows[0]!.id;
    await db.query("insert into agent_groups (conversation_id) values ($1)", [agentGroup]);
    const ordinary = await room(b.id);
    for (const id of [chat, agentGroup, ordinary]) {
      await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'observer', 0)", [id, b.id]);
    }
    // Each line Y posted, how its run was made, and whether it was said unasked.
    const lines: Array<{ where: string; lane: string; opener?: string; why?: string; origin?: number; followUpOf?: number; unasked: boolean }> = [
      { where: chat, lane: "proactive", opener: "hello", unasked: true },
      { where: chat, lane: "proactive", unasked: false },
      { where: agentGroup, lane: "proactive", why: "called", unasked: false },
      { where: agentGroup, lane: "proactive", why: "addressed", unasked: false },
      { where: agentGroup, lane: "own", why: "addressed", unasked: false },
      { where: agentGroup, lane: "proactive", why: "adds", unasked: true },
      { where: agentGroup, lane: "proactive", why: "opening", unasked: true },
      { where: agentGroup, lane: "proactive", unasked: false },
      // The follow-up of an action the addition announced keeps that place's cause: it does what it said, nobody unasked.
      { where: agentGroup, lane: "proactive", why: "adds", followUpOf: 5, unasked: false },
      { where: ordinary, lane: "proactive", origin: 1, unasked: true },
      { where: ordinary, lane: "own", origin: 1, unasked: true },
      // An Agent group's opening recorded before migration 142 kept its notice as its origin, with no cause: still an opening. A turn
      // with neither (above, the one with no cause) is genuinely unknown and stays asked.
      { where: agentGroup, lane: "proactive", origin: 1, unasked: true },
    ];
    const ids: string[] = [];
    const runs: string[] = [];
    for (const [i, l] of lines.entries()) {
      const run = await db.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, triggered_by, friendship_id, opener, agent_group_revision, group_cause, origin_seq,
                                 source, model, reasoning, charge_to, finished_at)
         values ('reply', $1, $2, $3, 'done', $4, 'agent', $5, $6, $7, $8, $9, 'site', 'fast', 'none', 'free', now()) returning id`,
        [l.where, y, b.id, l.lane, l.where === chat ? pair.rows[0]!.id : null, l.opener ?? null, l.where === agentGroup ? 1 : null,
          l.why ? { seq: 1, writer: "person", why: l.why } : null, l.origin ?? null],
      );
      runs.push(run.rows[0]!.id);
      if (l.followUpOf !== undefined) await db.query("update agent_runs set follow_up_of = $2 where id = $1", [run.rows[0]!.id, runs[l.followUpOf]]);
      await db.query(
        `insert into usage_records (owner_id, agent_id, run_id, purpose, source, model, cost_micro, free_micro, balance_micro, outcome)
         values ($1, $2, $3, 'reply', 'site', 'fast', 1, 1, 0, 'done')`, [b.id, y, run.rows[0]!.id],
      );
      const posted = await db.query<{ id: string }>(
        "insert into messages (conversation_id, seq, sender_id, kind, body, client_txn) values ($1, $2, $3, 'text', '{\"text\":\"PRIVATE_TALK\"}', $4) returning id",
        [l.where, 10 + i, y, run.rows[0]!.id],
      );
      ids.push(posted.rows[0]!.id);
    }
    const stored = (await db.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.id = any($1::bigint[])`, [ids])).rows.map(toStored);
    const wire = (await toWireForReaders(db, [b.id], stored, app.deps.config)).get(b.id)!;
    const vias = lines.map((l, i) => wire.find((m) => m.conversationId === l.where && m.seq === 10 + i)?.via);
    // Every line carries its owner's `via` at all: a missing one would read as "not unasked" below.
    expect(vias.every((via) => via !== undefined && via !== null && "model" in via)).toBe(true);
    const marked = vias.map((via) => via !== undefined && via !== null && "proactive" in via && via.proactive === true);
    expect(marked).toEqual(lines.map((l) => l.unasked));
    const talks = (await api(app, b, "GET", page(y))).json.items.filter((r: Row) => r.kind === "talk");
    const said = (where: string) => lines.filter((l) => l.where === where && l.unasked).length;
    const counted = Object.fromEntries(talks.map((t: Row) => [t.where, t.unasked]));
    expect(counted).toEqual({ agents: said(agentGroup), room: said(ordinary), [talks.find((t: Row) => t.room === "friend")!.where as string]: said(chat) });
    expect(JSON.stringify(talks).includes("PRIVATE_")).toBe(false);
  });

  it.each(["group", "agent_social"])("matches each stay in %s to its own join, pull, leave and removal notices and their actors", async (type) => {
    const { a, b, y } = await visit(false);
    const id = await room(b.id);
    if (type === "agent_social") {
      await db.query("update conversations set type = 'agent_social' where id = $1", [id]);
      await db.query("insert into agent_groups (conversation_id) values ($1)", [id]);
    }
    await db.query(
      `insert into memberships (conversation_id, principal_id, role, joined_seq, left_seq)
       values ($1, $2, 'speaker', 0, 2), ($1, $2, 'speaker', 2, 4)`, [id, y],
    );
    for (const [i, event] of ["member_joined", "member_left", "agent_pulled", "member_removed"].entries()) {
      const actor = i < 2 ? b.id : a.id;
      await db.query(
        `insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'system', $4)`,
        [id, i + 1, actor, { event, actorId: actor, [i === 2 ? "agentId" : "principalId"]: y, text: "PRIVATE_NOTICE" }],
      );
    }
    const items = (await api(app, b, "GET", page(y))).json.items;
    expect(items.map((r: Row) => r.action)).toEqual(["removed", "pulled", "left", "joined"]);
    expect(items[0].by !== items[2].by && items[1].by === items[0].by).toBe(true);
    expect(JSON.stringify(items).includes("PRIVATE_")).toBe(false);
  });

  it("uses the owner's current stay for every room title and names the same departed Agent in every role", async () => {
    const { a, b, x, y } = await visit(false);
    const id = await room(a.id);
    await db.query(
      `insert into memberships (conversation_id, principal_id, role, joined_seq, left_seq)
       values ($1, $2, 'speaker', 0, 5), ($1, $3, 'speaker', 0, 5)`, [id, y, b.id],
    );
    await db.query(
      `insert into messages (conversation_id, seq, sender_id, kind, body)
       values ($1, 1, $2, 'system', jsonb_build_object('event', 'agent_pulled', 'agentId', $3::text))`, [id, x, y],
    );
    await db.query(
      `with r as (insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, caller_id, agent_group_revision)
                  values ('reply', $1, $2, $3, 'done', $4, 1) returning id)
       insert into messages (conversation_id, seq, sender_id, kind, body, client_txn)
       select $1, 2, $2, 'text', '{"attachment":{"inline":false,"id":"a","size":1,"name":"doc.txt"}}', id::text from r`, [id, y, b.id, x],
    );
    await db.query(
      `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, state, model, price_version, reserved_micro, subject, closed_at)
       values ($1, $2, $3, 1, $4, 'captured', 'm', '1', 0, '', now())`, [b.id, y, id, x],
    );
    await db.query(
      `insert into memory_changes (owner_id, agent_id, conversation_id, status, ops)
       values ($1, $2, $3, 'applied', '[{"op":"add","kind":"self"}]')`, [b.id, y, id],
    );
    await db.query("update agents set deleted_at = now() where principal_id = $1", [x]);
    await db.query("update conversations set title = 'PRIVATE_ROOM' where id = $1", [id]);
    const items = async (): Promise<Row[]> => (await api(app, b, "GET", page(y))).json.items;
    const hidden = await items();
    expect(hidden.map((r) => r.kind).sort()).toEqual(["group", "made", "made", "memory", "talk"]);
    expect(hidden.every((r) => r.where === LEFT_GROUP_TITLE)).toBe(true);
    const name = (await db.query<{ name: string }>("select display_name as name from principals where id = $1", [x])).rows[0]!.name;
    expect(hidden.filter((r) => (r.by ?? r.for) === name).length).toBe(3);
    // The Agent has not rejoined. The title nevertheless belongs on its owner's page once the owner is back.
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'observer', 6)", [id, b.id]);
    expect((await items()).every((r) => r.where === "PRIVATE_ROOM")).toBe(true);
  });

  it("uses the names on the two errand cards, also of a deleted Agent", async () => {
    const { a, b, x, y, errand } = await visit();
    await db.query(
      `update errands set owner_name = 'a', target_owner_name = 'b', initiator_name = 'x', target_name = 'y' where id = $1`,
      [errand.id],
    );
    const other = async (owner: typeof a, id: string) => (await api(app, owner, "GET", page(id))).json.items[0].other;
    expect(await other(a, x) === "y" && await other(b, y) === "x").toBe(true);
    await db.query("update agents set deleted_at = now() where principal_id = $1", [y]);
    expect(await other(a, x) === "y").toBe(true);
  });

  it("only shows captured pictures and files posted with a final by visible name, never the picture subject or file contents", async () => {
    const { b, y, agent } = await visit(false);
    const own = agent.conversationId;
    await db.query(
      `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, state, model, price_version, reserved_micro, subject, closed_at)
       values ($1, $2, $3, 1, $1, 'captured', 'm', '1', 0, 'PRIVATE_SUBJECT', now()),
              ($1, $2, $3, 2, $1, 'failed', 'm', '1', 0, 'PRIVATE_FAILED', now())`, [b.id, y, own],
    );
    const body = { text: "PRIVATE_BODY", attachments: [{ id: y, size: 1, inline: true, name: "PRIVATE_PICTURE" }, { id: b.id, size: 1, inline: false, name: "doc.txt" }] };
    await db.query(
      `with r as (insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status)
                  values ('reply', $1, $2, $3, 'done') returning id)
       insert into messages (conversation_id, seq, sender_id, kind, body, client_txn)
       select $1, 15, $2, 'text', $4, id::text from r`, [own, y, b.id, body],
    );
    const items = (await api(app, b, "GET", page(y))).json.items;
    expect(items.length).toBe(2);
    expect(items[0].file === "doc.txt").toBe(true);
    expect(items[1].action).toBe("picture");
    expect(items.every((r: Row) => r.room === "own")).toBe(true);
    expect(JSON.stringify(items).includes("PRIVATE_")).toBe(false);
    // Once its owner cleared that message, they are told that a file was made there and not which; the Agent knows what it knew.
    await db.query("update conversations set seq = 15 where id = $1", [own]);
    expect((await api(app, b, "PUT", `/api/conversations/${own}/cleared`, { seq: 15 })).status).toBe(200);
    const { file, ...rest } = items[0];
    expect((await api(app, b, "GET", page(y))).json.items).toEqual([rest, items[1]]);
    expect((await readActivity(db, { id: y, ownerId: b.id }, { limit: 8 })).items[0]).toEqual({ ...rest, file });
  });

  it("shows where and when a note changed without giving its words to the page, the last turn or the tool", async () => {
    const { b, y, agent } = await visit(false);
    const own = agent.conversationId;
    const self = (await db.query<{ id: string }>("insert into agent_notes (agent_id, text) values ($1, 'CURRENT') returning id", [y])).rows[0]!.id;
    const shared = (await db.query<{ id: string }>("insert into owner_notes (owner_id, text) values ($1, 'SHARED') returning id", [b.id])).rows[0]!.id;
    await db.query("insert into agent_notes (agent_id, text, origin) values ($1, 'PRIVATE_MANUAL', 'owner')", [y]);
    const ops = [{ op: "replace", kind: "self", noteId: self, before: "PRIVATE_BEFORE", after: "PRIVATE_AFTER" },
      { op: "add", kind: "owner", noteId: shared, after: "PRIVATE_SHARE" }, { op: "remove", kind: "self", noteId: y, before: "PRIVATE_GONE" }];
    for (const status of ["pending", "applied", "undone", "discarded"]) {
      await db.query("insert into memory_changes (owner_id, agent_id, conversation_id, status, ops) values ($1, $2, $3, $4, $5)",
        [b.id, y, own, status, JSON.stringify(ops)]);
    }
    const notes = async (): Promise<Row[]> => (await api(app, b, "GET", page(y))).json.items;
    const items = await notes();
    expect(items.length).toBe(3);
    expect(items.every((r) => r.kind === "memory" && r.room === "own")).toBe(true);
    expect(items.map((r) => r.operation).sort()).toEqual(["add", "remove", "replace"]);
    // Look only at the activity supplied on this turn. The regular notes passage has its own permissions and can
    // quite properly contain the current words. In particular, turning off memory must not be needed for this test.
    gateway.callTools([{ name: "my_activity", input: { kind: "memory" } }]).reply("好。");
    await say(b, own);
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = gateway.calls.at(-1)!;
    for (const part of [items, call.messages.at(-1)!.parts[0], call.steps]) {
      const text = JSON.stringify(part);
      expect(text.includes("replace")).toBe(true);
      expect(/PRIVATE_|CURRENT|SHARED/.test(text)).toBe(false);
    }
    expect(items.every((r) => r.at && !("note" in r))).toBe(true);
  });

  it("can find both directions and earlier stays by Agent without scanning all visits or memberships", async () => {
    const { rowCount } = await db.query(
      "select 1 from pg_indexes where schemaname = current_schema() and indexname in ('errands_activity_in', 'errands_activity_out', 'memberships_activity')",
    );
    expect(rowCount).toBe(3);
  });

  it("only the owner can read the page, with a bounded page size and a checked cursor", async () => {
    const { a, b, y } = await visit(false);
    expect((await api(app, a, "GET", page(y))).status).toBe(404);
    expect((await api(app, null, "GET", page(y))).status).toBe(401);
    expect((await api(app, b, "GET", page(y) + "?limit=51")).status).toBe(400);
    expect((await api(app, b, "GET", page(y) + "?before=bad")).status).toBe(400);
    const result = await api(app, b, "GET", page(y));
    expect(result.status).toBe(200);
    expect(result.json.items.length).toBe(0);
    expect(result.json.next).toBeNull();
  });

  it("counts a visit only after the opening posts and keeps each side's report and request to its own owner", async () => {
    const { a, b, x, y, s, errand, agent } = await consult();
    const incoming = async () => (await api(app, b, "GET", page(y))).json.items[0];
    const outgoing = async () => (await api(app, a, "GET", page(x))).json.items[0];
    const first = await incoming();
    expect(first.kind).toBe("errand");
    expect(first.direction).toBe("incoming");
    expect(first.threadId === s && first.errandId === errand.id).toBe(true);
    expect(first.state).toBe("waiting");
    expect(first.askOwner).toBe("queued");
    expect(first.reported).toBe(false);
    const other = await outgoing();
    expect(other.direction).toBe("outgoing");
    expect(other.other === agent.name).toBe(true);
    expect(other.askOwner).toBeUndefined();
    expect(other.state).toBe("open");

    await db.query(
      `with r as (insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'target', 1, 'interim', 'PRIVATE_REPORT') returning id)
       insert into errand_deliveries (errand_id, owner_id, agent_id, kind, report_id) select $1, $2, $3, 'report', id from r`,
      [errand.id, b.id, y],
    );
    expect((await incoming()).reported).toBe(false);
    await db.query(
      `with m as (insert into messages (conversation_id, seq, sender_id, kind, body)
        select $2, 100 + row_number() over (), $3, 'text', '{"text":"PRIVATE_QUESTION","report":true}' from errand_deliveries where errand_id = $1 returning id, seq)
       update errand_deliveries set message_id = m.id from m where errand_id = $1 and m.seq = case when kind = 'line' then 101 else 102 end`,
      [errand.id, agent.conversationId, y],
    );
    expect((await incoming()).reported).toBe(true);
    // It ends, and its last report is still on its way: the one told is of the way there.
    await db.query("update errands set state = 'done', ended_at = now(), consulting = null where id = $1", [errand.id]);
    expect(await incoming()).toMatchObject({ state: "over", reported: false });
    await db.query(
      `with r as (insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'target', 2, 'final', 'PRIVATE_LAST') returning id)
       insert into errand_deliveries (errand_id, owner_id, agent_id, kind, report_id, n) select $1, $2, $3, 'report', id, 2 from r`,
      [errand.id, b.id, y],
    );
    expect((await incoming()).reported).toBe(false);
    await db.query(
      `with m as (insert into messages (conversation_id, seq, sender_id, kind, body) values ($2, 103, $3, 'text', '{"text":"PRIVATE_LAST","report":true}') returning id)
       update errand_deliveries set message_id = m.id from m where errand_id = $1 and message_id is null`,
      [errand.id, agent.conversationId, y],
    );
    const last = await incoming();
    expect(last.reported).toBe(true);
    expect(last.askOwner).toBe("delivered");
    expect(last.state).toBe("over");
    expect((await outgoing()).reported).toBe(false);
    expect(JSON.stringify(last).includes("PRIVATE_")).toBe(false);
  });

  it("brings an old visit back at settlement before either final report has arrived", async () => {
    const { b, y, agent, errand } = await visit();
    const latest = async () => (await api(app, b, "GET", page(y))).json.items[0];
    const before = await latest();
    const ask = async () => {
      gateway.reply("好。");
      await say(b, agent.conversationId);
      expect(await app.agentWorker.runOnce()).toBe(true);
      return JSON.stringify(gateway.calls.at(-1)!.messages.at(-1)!.parts[0]);
    };
    expect((await ask()).includes("incoming")).toBe(true);
    expect(await db.tx((t) => settleErrand(t, errand.id, 24))).toBe(true);
    const after = await latest();
    expect(after.state).toBe("over");
    expect(after.reported).toBe(false);
    expect(after.at > before.at).toBe(true);
    expect((await ask()).includes("over")).toBe(true);
    expect((await ask()).includes("incoming")).toBe(false);
  });

  it("an errand that ended without a report is told once a line has said to that owner how it ended, on each side for itself", async () => {
    const { a, b, x, y, errand } = await visit();
    const toldTo = async (who: { cookie: string }, id: string) => (await api(app, who, "GET", page(id))).json.items[0].reported;
    // The line, written as the errand ended, has reached its owner's chat.
    let seq = 200;
    const arrives = (ownerId: string, code: string) =>
      db.query(
        `with own as (select conversation_id as id from agent_conversations where agent_id = (select agent_id from errand_deliveries where errand_id = $1 and owner_id = $2 and code = $3)),
              m as (insert into messages (conversation_id, seq, sender_id, kind, body) select own.id, $4, $2, 'system', '{"event":"errand_line"}' from own returning id)
         update errand_deliveries set message_id = m.id from m where errand_id = $1 and owner_id = $2 and code = $3`,
        [errand.id, ownerId, code, seq++],
      );
    const written = (ownerId: string, agentId: string, code: string) =>
      db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n) values ($1, $2, $3, 'line', $4, 0)", [errand.id, ownerId, agentId, code]);
    // A line of the way there says nothing of an end.
    await written(a.id, x, "peer_stopped");
    await arrives(a.id, "peer_stopped");
    expect(await toldTo(a, x)).toBe(false);
    await db.query("update errands set state = 'ended', end_reason = 'expired', ended_at = now() where id = $1", [errand.id]);
    await db.query("delete from errand_deliveries where errand_id = $1 and code = 'peer_stopped'", [errand.id]);
    await written(a.id, x, "expired");
    await written(b.id, y, "ended_b");
    expect([await toldTo(a, x), await toldTo(b, y)]).toEqual([false, false]);
    await arrives(a.id, "expired");
    expect([await toldTo(a, x), await toldTo(b, y)]).toEqual([true, false]);
    await arrives(b.id, "ended_b");
    expect(await toldTo(b, y)).toBe(true);
    // Told only that the talk is over, nothing being left for a summary: told all the same.
    await db.query("delete from errand_deliveries where errand_id = $1 and code = 'ended_b'", [errand.id]);
    await written(b.id, y, "no_summary_b");
    expect(await toldTo(b, y)).toBe(false);
    await arrives(b.id, "no_summary_b");
    expect(await toldTo(b, y)).toBe(true);
  });

  it("dates a question to the initiator's owner without inventing a delivery or moving the other side's visit", async () => {
    const { a, b, y, agent } = await visit(false);
    const { errand, x: initiator, y: target } = await seedErrand(app, { a: b, b: a, x: y, state: "open" });
    const outgoing = async () => (await api(app, b, "GET", page(initiator))).json.items[0];
    const incoming = async () => (await api(app, a, "GET", page(target))).json.items[0];
    const opened = (await outgoing()).at;
    gateway.reply("好。");
    await say(b, agent.conversationId);
    expect(await app.agentWorker.runOnce()).toBe(true);
    await db.tx((t) => countRoute(t, errand.id, { consulting: "initiator", consults: { initiator: "add" } }));
    const asked = await outgoing();
    expect(asked.state).toBe("waiting");
    expect(asked.at > opened).toBe(true);
    expect(!!asked.askedAt).toBe(true);
    expect(asked.askOwner).toBeUndefined();
    expect((await incoming()).at === opened).toBe(true);
    gateway.reply("好。");
    await say(b, agent.conversationId);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(JSON.stringify(gateway.calls.at(-1)!.messages.at(-1)!.parts[0]).includes("waiting")).toBe(true);
    await db.tx((t) => countRoute(t, errand.id, { consulting: null, consults: { initiator: "reset" } }));
    expect((await outgoing()).at === asked.at).toBe(true);
  });

  it("when both sides consult, each side's entry says waiting, as each side's card does (did review #8)", async () => {
    const { a, b, x, y, errand } = await consult();
    await db.query("update errands set target_consults = 1 where id = $1", [errand.id]);
    // X consults A after Y consulted B: the later writer takes `consulting`; B's question stays open (B's card still asks).
    await db.tx((t) => countRoute(t, errand.id, { consulting: "initiator", consults: { initiator: "add" } }));
    expect((await api(app, b, "GET", page(y))).json.items[0].state).toBe("waiting");
    expect((await api(app, a, "GET", page(x))).json.items[0].state).toBe("waiting");
  });

  it("pages through equal times without skipping or repeating an errand", async () => {
    const { a, b, x } = await visit();
    await seedErrand(app, { a, b, x, state: "open" });
    await db.query("update errands set opened_at = now() where initiator_id = $1", [x]);
    const first = await api(app, a, "GET", page(x) + "?limit=1");
    expect(first.json.items.length).toBe(1);
    const last = await api(app, a, "GET", page(x) + "?limit=1&before=" + encodeURIComponent(first.json.next));
    expect(last.json.items.length).toBe(1);
    expect(first.json.items[0].errandId !== last.json.items[0].errandId).toBe(true);
    expect(last.json.next).toBeNull();
  });
});
