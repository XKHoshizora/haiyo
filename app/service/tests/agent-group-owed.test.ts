import { expect, it, vi } from "vitest";
import type { GroupCause } from "../src/agents/friends/groups.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

// Seen in review, 2026-12-23: somebody asked an Agent of a group for a place to eat, somebody else said they were hungry too, and the
// question was never answered. What a person asked of an Agent stays asked until it is answered, taken back, or a person asks for quiet.
const judge = scriptedJudge();
const gateway = scriptedGateway();
const { app, db } = useApp({
  ...hermetic(SITE_ENV, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0, groupTalk: "on" }, agentOthersRunsPerMinute: 100,
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 5000, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, agentWorker: false, tools: true,
});

type Member = { id: string; name: string; handle: string };
let n = 0;
/** Two people and three Agents: x and z are a's, y is b's. */
async function room() {
  const a = await signUp(app, `owea${++n}`), b = await signUp(app, `oweb${++n}`);
  await befriend(app, a, b);
  const agent = async (who: Actor): Promise<Member> => {
    const made = await mustCreateAgent(app, who, { handle: `owes${++n}q`, name: `甲乙${n}号`, proactive: true, model: { source: "site", id: "fast" } });
    return { id: made.id as string, name: made.name as string, handle: made.handle as string };
  };
  const x = await agent(a), y = await agent(b), z = await agent(a);
  const f = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  // That friendship owes a hello. Here it must not be the turn we are testing.
  await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [f.json.id]);
  const made = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: [x.id, y.id, z.id] });
  expect(made.status).toBe(201);
  await app.friends.idle();
  return { a, b, x, y, z, id: made.json.id as string };
}

/** What the judge makes of the line being judged: whom it is said to, who could add to it, a stop, and an end. Nothing else is so. */
const heard = (line: { to?: Member[]; adds?: Member[]; hush?: number; closing?: number; each?: number; still?: number } = {}) =>
  judge.answer((state, questions) => {
    const x = state.startsWith('{"room"') ? (JSON.parse(state) as { x: string }).x : "";
    const among = (some?: Member[]) => Number(some?.some((m) => m.name === x) ?? false);
    return Object.fromEntries(questions.map(({ key }) => [key, key.startsWith("addressed_") ? among(line.to) : key.startsWith("adds_waiting") ? line.still ?? 0
      : key.startsWith("adds_") ? among(line.adds) : key === "hush" ? line.hush ?? 0 : key === "closing" ? line.closing ?? 0 : key === "each" ? line.each ?? 0 : 0]));
  });

/** `who` says it; with `calls`, picking each of them by an @. */
async function say(who: Actor, id: string, text: string, calls: Member[] = []): Promise<number> {
  let words = "";
  const mentions = calls.map((m) => {
    const start = words.length;
    words += `@${m.name} `;
    return { id: m.id, start, length: m.name.length + 1 };
  });
  const sent = await api(app, who, "POST", `/api/conversations/${id}/messages`, { text: words + text, clientTxn: `owed${++n}`, ...(calls.length ? { mentions } : {}) });
  expect(sent.status).toBe(201);
  await app.friends.idle();
  return Number((await db.query("select max(seq) as seq from messages where conversation_id = $1 and sender_id = $2", [id, who.id])).rows[0].seq);
}
const list = async (id: string) =>
  (await db.query<{ waiting: string[]; causes: Record<string, GroupCause>; judge_at: Date | null }>("select waiting, causes, judge_at from agent_groups where conversation_id = $1", [id])).rows[0]!;
const waiting = async (id: string) => (await list(id)).waiting;
const posts = async (id: string) => (await db.query<{ sender_id: string }>(
  "select m.sender_id from messages m join principals p on p.id = m.sender_id where m.conversation_id = $1 and m.kind = 'text' and p.kind = 'agent' order by m.seq", [id])).rows.map((r) => r.sender_id);
/** What the last request to the chat model showed of the room's lines. */
const shown = () => gateway.calls.at(-1)!.messages.flatMap((m) => m.parts.map((p) => (p.type === "text" ? p.text : ""))).join("\n");
/** The one Agent due writes its line; nobody is brought in by it. */
async function speaks(id: string, who: Member, text = "吃火锅吧。", still = 0) {
  const before = await posts(id);
  heard({ still });
  expect(await app.friends.tick()).toBe(1);
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  expect(await posts(id)).toEqual([...before, who.id]);
}
const rests = async (id: string) => {
  expect(await waiting(id)).toEqual([]);
  expect(await app.friends.tick()).toBe(0);
};
/** The one due is at its answer when `meanwhile` happens. What it had written of it is not posted. */
async function interrupted(id: string, meanwhile: () => Promise<unknown>) {
  const before = await posts(id);
  expect(await app.friends.tick()).toBe(1);
  const hold = gateway.hang();
  const working = app.agentWorker.runOnce();
  await hold.reached;
  await meanwhile();
  hold.release("还没写完的半句");
  expect(await working).toBe(true);
  await app.friends.idle();
  expect(await posts(id)).toEqual(before);
}

it.each([["queued", "a"], ["queued", "b"], ["being written", "a"], ["being written", "b"]] as const)(
  "a remark right after a question interrupts the answer (%s), and the Agent asked still answers, having seen both (said by %s)", async (when, who) => {
    const { a, b, x, id } = await room();
    heard();
    const question = await say(a, id, "推荐个周五吃饭的地方", [x]);
    // Reads as a line that wants no reply, and asks nobody for quiet.
    const remark = async () => {
      heard({ closing: 1 });
      await say(who === "a" ? a : b, id, "哈哈我也饿了");
    };
    if (when === "queued") {
      expect(await app.friends.tick()).toBe(1);
      await remark();
      expect(await app.agentWorker.runOnce()).toBe(false);
    } else await interrupted(id, remark);
    expect(await list(id)).toMatchObject({ waiting: [x.id], causes: { [x.id]: { seq: question, writer: "person", why: "called", asked: [question] } } });
    await speaks(id, x);
    expect(shown().indexOf("推荐个周五吃饭的地方")).toBeGreaterThan(-1);
    expect(shown().indexOf("哈哈我也饿了")).toBeGreaterThan(shown().indexOf("推荐个周五吃饭的地方"));
    await rests(id);
    expect((await db.query("select status, group_cause ->> 'seq' as seq from agent_runs where conversation_id = $1 order by created_at", [id])).rows)
      .toEqual([{ status: "cancelled", seq: String(question) }, { status: "done", seq: String(question) }]);
  });

it("three lines in a row to one Agent, each while it writes, get one answer to the last that asks it, with all three in sight", async () => {
  const { a, x, id } = await room();
  heard();
  const first = await say(a, id, "推荐个周五吃饭的地方", [x]);
  let second = 0;
  await interrupted(id, async () => { second = await say(a, id, "要便宜点的", [x]); });
  await interrupted(id, () => say(a, id, "我真的好饿"));
  expect(await list(id)).toMatchObject({ waiting: [x.id], causes: { [x.id]: { seq: second, writer: "person", why: "called", asked: [first, second] } } });
  await speaks(id, x);
  for (const text of ["推荐个周五吃饭的地方", "要便宜点的", "我真的好饿"]) expect(shown()).toContain(text);
  await rests(id);
});

it("a person who asks for quiet takes every question back, whoever asked it", async () => {
  const { a, b, x, y, id } = await room();
  heard({ to: [y] });
  await say(a, id, "推荐个周五吃饭的地方", [x]);
  expect(await waiting(id)).toEqual([x.id, y.id]);
  await interrupted(id, async () => {
    heard({ hush: 1, to: [x, y] });
    await say(b, id, "都先别说了");
  });
  await rests(id);
});

it("whoever the new line calls goes first, those still owing a person follow in their old order, and an Agent in both answers once", async () => {
  const { a, b, x, y, z, id } = await room();
  heard({ to: [x, y] });
  const question = await say(a, id, "大家推荐个周五吃饭的地方");
  expect(await waiting(id)).toEqual([x.id, y.id]);
  heard();
  const other = await say(b, id, "你那天有空吗？", [z]);
  expect(await waiting(id)).toEqual([z.id, x.id, y.id]);
  const again = await say(b, id, "你最会挑了，快说", [y]);
  const { waiting: order, causes } = await list(id);
  expect(order).toEqual([y.id, z.id, x.id]);
  expect(causes[x.id]).toEqual({ seq: question, writer: "person", why: "addressed", asked: [question] });
  expect(causes[z.id]).toEqual({ seq: other, writer: "person", why: "called", asked: [other] });
  expect(causes[y.id]).toMatchObject({ seq: again, writer: "person", why: "called", asked: [question, again] });
  for (const m of [y, z]) await speaks(id, m, undefined, 1);
  await speaks(id, x);
  await rests(id);
});

it("what another Agent asked for, and what nobody asked for, goes when a person speaks", async () => {
  const { a, b, x, y, z, id } = await room();
  // z only has something to add to the person's line. x asks y.
  heard({ to: [x], adds: [z] });
  await say(a, id, "推荐个周五吃饭的地方");
  expect(await waiting(id)).toEqual([x.id, z.id]);
  heard({ to: [y], still: 1 });
  expect(await app.friends.tick()).toBe(1);
  gateway.reply(`吃火锅吧。${y.name}，你说呢？`);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  const before = await list(id);
  expect(before.waiting).toEqual([y.id, z.id]);
  expect([before.causes[y.id]!.writer, before.causes[z.id]!.why]).toEqual(["agent", "adds"]);
  heard({ closing: 1 });
  await say(b, id, "哈哈我也饿了");
  await rests(id);
});

it("a remark in the middle of a round everybody was asked for leaves the others their turn, whatever has been said by then", async () => {
  const { a, b, x, y, z, id } = await room();
  heard({ to: [x, y, z], each: 1 });
  await say(a, id, "每人推荐一家店");
  await speaks(id, x, "火锅店。");
  expect(await waiting(id)).toEqual([y.id, z.id]);
  // x has more to say to the remark as well. It has had its turn.
  heard({ adds: [x] });
  await say(b, id, "哈哈我也饿了");
  expect(await waiting(id)).toEqual([y.id, z.id]);
  await speaks(id, y, "面馆。");
  await speaks(id, z, "饺子馆。");
  await rests(id);
});

it.each(["put to them all", "put to them all, nobody has answered", "of each of them"] as const)(
  "words that end the exchange once one has answered: the question %s", async (which) => {
    const { a, b, x, y, z, id } = await room();
    heard({ to: [x, y, z], each: Number(which === "of each of them") });
    await say(a, id, "大家推荐个周五吃饭的地方");
    expect(await waiting(id)).toEqual([x.id, y.id, z.id]);
    if (which !== "put to them all, nobody has answered") await speaks(id, x, undefined, 1);
    const before = await waiting(id);
    // Another remark leaves everybody their turn.
    heard();
    await say(b, id, "哈哈我也饿了");
    expect(await waiting(id)).toEqual(before);
    heard({ closing: 1 });
    await say(b, id, "好，就这样");
    expect(await waiting(id)).toEqual(which === "put to them all" ? [] : before);
  });

it("words that end the exchange leave whoever was asked by name that question alone", async () => {
  const { a, b, x, y, z, id } = await room();
  heard({ to: [x, y, z] });
  await say(a, id, "大家推荐个周五吃饭的地方");
  await speaks(id, x, undefined, 1);
  heard({ to: [z] });
  const own = await say(b, id, `${z.name}你呢？`);
  expect(await waiting(id)).toEqual([z.id, y.id]);
  heard({ closing: 1 });
  await say(a, id, "好，就这样");
  expect(await list(id)).toMatchObject({ waiting: [z.id], judge_at: null });
  expect((await list(id)).causes).toEqual({ [z.id]: { seq: own, writer: "person", why: "addressed", asked: [own], named: true } });
  await speaks(id, z);
  await rests(id);
});

it("an Agent a person asked by its name answers, though the one called before it leaves nothing new to say", async () => {
  const { a, x, y, id } = await room();
  heard({ to: [y] });
  const question = await say(a, id, `${y.name}你推荐哪家？`);
  heard();
  await say(a, id, "你周五来吗？", [x]);
  expect(await waiting(id)).toEqual([x.id, y.id]);
  await speaks(id, x, "来的。");
  expect(await list(id)).toMatchObject({ waiting: [y.id], causes: { [y.id]: { seq: question, why: "addressed", named: true } } });
  await speaks(id, y);
  await rests(id);
});

it.each(["queued", "being written", "behind another"] as const)("a second question taken back leaves the first one standing (%s)", async (when) => {
  const { a, x, z, id } = await room();
  heard();
  const first = await say(a, id, "推荐个周五吃饭的地方", [x]);
  const second = await say(a, id, "顺便问下天气", [x]);
  if (when === "behind another") await say(a, id, "你周五来吗？", [z]);
  const takesBack = async () => {
    expect((await api(app, a, "POST", `/api/conversations/${id}/messages/${second}/recall`, {})).status).toBe(200);
    await app.friends.idle();
  };
  if (when === "queued") {
    expect(await app.friends.tick()).toBe(1);
    await takesBack();
    expect(await app.agentWorker.runOnce()).toBe(false);
  } else if (when === "being written") await interrupted(id, takesBack);
  else {
    await takesBack();
    await speaks(id, z, "来的。", 1);
  }
  // The place was made of the line that is gone. The keeper finds that out when the turn comes, and the next pass queues the first question.
  heard();
  for (let pass = 0; pass < 2 && !(await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [id])).rowCount; pass++) await app.friends.tick();
  gateway.reply("吃火锅吧。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  expect((await posts(id)).at(-1)).toBe(x.id);
  expect(shown()).toContain("推荐个周五吃饭的地方");
  expect(shown()).not.toContain("顺便问下天气");
  expect((await db.query("select group_cause from agent_runs where conversation_id = $1 order by created_at desc limit 1", [id])).rows[0].group_cause)
    .toEqual({ seq: first, writer: "person", why: "called", asked: [first] });
  await rests(id);
});

it("a first question taken back leaves the second its answer, and with both taken back nobody answers", async () => {
  for (const both of [false, true]) {
    const { a, x, id } = await room();
    heard();
    const first = await say(a, id, "推荐个周五吃饭的地方", [x]);
    const second = await say(a, id, "顺便问下天气", [x]);
    for (const seq of both ? [first, second] : [first]) expect((await api(app, a, "POST", `/api/conversations/${id}/messages/${seq}/recall`, {})).status).toBe(200);
    if (!both) {
      heard();
      await queued(id);
      gateway.reply("晴天。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      await app.friends.idle();
      expect(await posts(id)).toEqual([x.id]);
      expect(shown()).toContain("顺便问下天气");
      expect(shown()).not.toContain("推荐个周五吃饭的地方");
    } else for (let pass = 0; pass < 3; pass++) expect(await app.friends.tick()).toBe(0);
    await rests(id);
  }
});

it.each(["pause", "leave"] as const)("an Agent stopped or taken out while the next line is judged loses the place it kept, and has none when it is back (%s)", async (how) => {
  const { a, b, x, y, id } = await room();
  heard({ to: [x, y] });
  await say(a, id, "大家推荐个周五吃饭的地方");
  let release!: () => void, begun!: () => void;
  const delay = new Promise<void>((resolve) => { release = resolve; }), started = new Promise<void>((resolve) => { begun = resolve; });
  const ask = judge.ask;
  const held = vi.spyOn(judge, "ask").mockImplementation(async (...args) => {
    begun();
    await delay;
    return ask(...args);
  });
  try {
    heard({ closing: 1 });
    expect((await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "哈哈我也饿了", clientTxn: `owed${++n}` })).status).toBe(201);
    await started;
    // Nobody speaks before the new line is judged.
    expect(await app.friends.tick()).toBe(0);
    const at = `/api/agent-groups/${id}/members/${y.id}`;
    const done = async (path: Promise<{ status: number }>) => expect((await path).status).toBeLessThan(300);
    if (how === "pause") {
      await done(api(app, b, "PUT", `${at}/pause`, { paused: true }));
      await done(api(app, b, "PUT", `${at}/pause`, { paused: false }));
    } else {
      await done(api(app, b, "DELETE", at));
      await done(api(app, a, "POST", `/api/agent-groups/${id}/members`, { memberIds: [y.id] }));
    }
  } finally {
    release();
    await app.friends.idle();
    held.mockRestore();
  }
  expect(await waiting(id)).toEqual([x.id]);
  await speaks(id, x);
  await rests(id);
});

it.each(["a question", "a call", "a wish for quiet", "words that end the exchange", "a remark while one Agent waits to answer another"] as const)("%s taken back while it is judged is as if it had not been said", async (what) => {
  const { a, x, y, z, id } = await room();
  const between = what === "a remark while one Agent waits to answer another";
  heard({ to: between ? [x] : [x, y] });
  const question = await say(a, id, "大家推荐个周五吃饭的地方");
  if (what === "words that end the exchange") await speaks(id, x, undefined, 1);
  if (between) {
    expect(await app.friends.tick()).toBe(1);
    heard({ to: [y] });
    gateway.reply("火锅吧。你说呢？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
  }
  const before = await list(id);
  let release!: () => void, begun!: () => void;
  const delay = new Promise<void>((resolve) => { release = resolve; }), started = new Promise<void>((resolve) => { begun = resolve; });
  const ask = judge.ask;
  const held = vi.spyOn(judge, "ask").mockImplementation(async (...args) => {
    begun();
    await delay;
    return ask(...args);
  });
  try {
    heard(what === "a question" ? { to: [z] } : what === "a wish for quiet" ? { hush: 1 } : what === "words that end the exchange" ? { closing: 1 } : {});
    const call = what === "a call" ? { mentions: [{ id: z.id, start: 0, length: z.name.length + 1 }] } : {};
    const sent = await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: `@${z.name} 说错了`, clientTxn: `owed${++n}`, ...call });
    expect(sent.status).toBe(201);
    await started;
    expect((await api(app, a, "POST", `/api/conversations/${id}/messages/${sent.json.message.seq}/recall`, {})).status).toBe(200);
  } finally {
    release();
    await app.friends.idle();
    held.mockRestore();
  }
  expect(await list(id)).toEqual(before);
  expect(before.waiting).toEqual(between || what === "words that end the exchange" ? [y.id] : [x.id, y.id]);
  expect(before.causes[y.id]).toMatchObject(between ? { writer: "agent", asked: [question] } : { seq: question, writer: "person" });
});

it("an Agent interrupted while it does what it has just announced does not answer the same question a second time; whoever waits behind it does", async () => {
  const { a, b, x, y, id } = await room();
  heard({ to: [x, y] });
  await say(a, id, "现在几点？");
  expect(await waiting(id)).toEqual([x.id, y.id]);
  judge.answer(() => ({ unkept_b: 1, "reveals_*": 0, closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0 }));
  expect(await app.friends.tick()).toBe(1);
  gateway.reply("我这就看一下。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.agentWorker.idle();
  await app.friends.idle();
  expect(await waiting(id)).toEqual([x.id, y.id]);
  expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued' and follow_up_of is not null", [id])).rowCount).toBe(1);
  heard({ closing: 1 });
  await say(b, id, "哈哈我也想知道");
  expect(await waiting(id)).toEqual([y.id]);
  await speaks(id, y, "三点了。");
  await rests(id);
});

it("a new line waits no longer for its judgement because many still owe an answer, and another worker takes it up with their places in it", async () => {
  const { a, x, y, z, id } = await room();
  heard({ to: [x, y, z] });
  await say(a, id, "大家推荐个周五吃饭的地方");
  let release!: () => void, begun!: () => void;
  const delay = new Promise<void>((resolve) => { release = resolve; }), started = new Promise<void>((resolve) => { begun = resolve; });
  const lost = vi.spyOn(judge, "ask").mockImplementation(async () => {
    begun();
    await delay;
    return new Map();
  });
  try {
    expect((await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "哈哈我也饿了", clientTxn: `owed${++n}` })).status).toBe(201);
    await started;
    const { rows } = await db.query("select extract(epoch from judge_at - now())::float8 * 1000 as ms from agent_groups where conversation_id = $1", [id]);
    expect(rows[0].ms).toBeLessThanOrEqual(app.deps.config.judge!.timeoutMs + app.deps.config.friends.pollMs);
    // The process that asked is gone. The next one finds the lease run out.
    lost.mockRestore();
    heard({ closing: 1 });
    await db.query("update agent_groups set judge_at = now() where conversation_id = $1", [id]);
    await app.friends.tick();
    await vi.waitFor(async () => expect((await list(id)).judge_at).toBeNull());
  } finally {
    release();
    lost.mockRestore();
    await app.friends.idle();
  }
  expect(await waiting(id)).toEqual([x.id, y.id, z.id]);
});

/** Every line's judgement waits for its own `answer(text)`: the judge is asked about a line as it is said, and answers when the test says so. */
async function judgedWhen(id: string, body: (send: (who: Actor, text: string, calls?: Member[]) => Promise<number>, answer: (text: string) => Promise<void>) => Promise<void>) {
  const gates = new Map<string, { opened: Promise<void>; open: () => void }>();
  const gate = (text: string) => {
    if (!gates.has(text)) {
      let open!: () => void;
      gates.set(text, { opened: new Promise<void>((resolve) => { open = resolve; }), open });
    }
    return gates.get(text)!;
  };
  const ask = judge.ask;
  const held = vi.spyOn(judge, "ask").mockImplementation(async (state, questions, ...rest) => {
    await gate(lineOf(state)).opened;
    return ask(state, questions, ...rest);
  });
  try {
    await body(async (who, text, calls = []) => {
      const words = `${calls.map((m) => `@${m.name} `).join("")}${text}`;
      const mentions = calls.map((m) => ({ id: m.id, start: words.indexOf(`@${m.name}`), length: m.name.length + 1 }));
      const sent = await api(app, who, "POST", `/api/conversations/${id}/messages`, { text: words, clientTxn: `owed${++n}`, ...(calls.length ? { mentions } : {}) });
      expect(sent.status).toBe(201);
      await vi.waitFor(() => expect(gates.has(words)).toBe(true));
      return Number(sent.json.message.seq);
    }, async (text) => {
      gate(text).open();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  } finally {
    for (const { open } of gates.values()) open();
    held.mockRestore();
    await app.friends.idle();
  }
}
const lineOf = (state: string) => (JSON.parse(state) as { latest: { text: string } }).latest.text;
/** Each line, by its words, has its own answer from the judge: whom it is said to, and whether it asks for quiet. */
const each = (lines: Record<string, { to?: Member[]; hush?: true; closing?: true }>) =>
  judge.answer((state, questions) => {
    const { x, latest } = JSON.parse(state) as { x: string; latest: { text: string } };
    const line = lines[latest.text] ?? {};
    return Object.fromEntries(questions.map(({ key }) => [key, key.startsWith("addressed_") ? Number(line.to?.some((m) => m.name === x) ?? false)
      : key === "hush" ? Number(line.hush ?? false) : key === "closing" ? Number(line.closing ?? false) : 0]));
  });

it("a question whose judgement is still out when the next line comes is on the list once that line is judged, and so is what a stop did", async () => {
  const { a, b, x, y, id } = await room();
  heard();
  await judgedWhen(id, async (send, answer) => {
    await send(a, "推荐个周五吃饭的地方", [x]);
    await send(b, "哈哈我也饿了");
    await answer(`@${x.name} 推荐个周五吃饭的地方`);
    // Nobody speaks yet: the newer line is still being judged.
    expect(await app.friends.tick()).toBe(0);
    await answer("哈哈我也饿了");
  });
  expect(await waiting(id)).toEqual([x.id]);
  expect((await list(id)).causes[x.id]).toMatchObject({ why: "called", writer: "person" });
  heard({ to: [y] });
  await say(b, id, "你也说说");
  expect(await waiting(id)).toEqual([y.id, x.id]);
  judge.answer((state) => ({ hush: Number((JSON.parse(state) as { latest: { text: string } }).latest.text === "都先别说了"), closing: 0, "*": 0 }));
  await judgedWhen(id, async (send, answer) => {
    await send(a, "都先别说了");
    await send(b, "好饿");
    await answer("都先别说了");
    await answer("好饿");
  });
  await rests(id);
});

const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
it.each(orders)("a stop takes away what was asked before it and nothing asked after it, whichever judgement comes back first (%i, %i, %i)", async (...order) => {
  const { a, b, x, y, z, id } = await room();
  const lines = ["推荐个周五吃饭的地方", "都先别说了", "你来说说周六"];
  each({ [lines[0]!]: { to: [x, z] }, [lines[1]!]: { hush: true }, [lines[2]!]: { to: [y, z] } });
  const asked = judge.calls.length;
  let last = 0;
  await judgedWhen(id, async (send, answer) => {
    await send(a, lines[0]!);
    await send(b, lines[1]!);
    last = await send(a, lines[2]!);
    for (const i of order) await answer(lines[i]!);
  });
  expect(await list(id)).toMatchObject({ waiting: [y.id, z.id], judge_at: null });
  for (const m of [y, z]) expect((await list(id)).causes[m.id]).toEqual({ seq: last, writer: "person", why: "addressed", asked: [last] });
  // A line is put to the judge once, one request for each Agent, however many lines come while it is out.
  expect(judge.calls.slice(asked).map((c) => lineOf(c.state)).sort()).toEqual(lines.flatMap((text) => [text, text, text]).sort());
});

it.each([true, false])("a line said while the one before it is still being judged takes nobody's place away (the first judged first: %s)", async (inOrder) => {
  const { a, b, x, y, id } = await room();
  const lines = ["推荐个周五吃饭的地方", "你来说说"];
  each({ [lines[0]!]: { to: [x, y] }, [lines[1]!]: { to: [y] } });
  let first = 0, second = 0;
  await judgedWhen(id, async (send, answer) => {
    first = await send(a, lines[0]!);
    second = await send(b, lines[1]!);
    for (const text of inOrder ? lines : [...lines].reverse()) {
      // Nobody speaks before both are judged.
      expect(await app.friends.tick()).toBe(0);
      await answer(text);
    }
  });
  const { waiting: order, causes } = await list(id);
  expect(order).toEqual([y.id, x.id]);
  expect(causes[x.id]).toMatchObject({ seq: first, why: "addressed", asked: [first] });
  expect(causes[y.id]).toMatchObject({ seq: second, why: "addressed", asked: [first, second], older: { seq: first } });
});

it("after a restart every line nobody had decided is, in the order they were said, and one taken back meanwhile asks nothing", async () => {
  const { a, b, x, y, z, id } = await room();
  heard();
  const lines = ["都听我说", "都先别说了", "推荐个周五吃饭的地方", "发错了", "哈哈我也饿了"];
  const said: number[] = [];
  for (const [i, text] of lines.entries()) said.push(await say(i % 2 ? b : a, id, text));
  await db.query("update messages set body = '{\"removed\":true,\"recalled\":true}', removed_at = now() where conversation_id = $1 and seq = $2", [id, said[3]]);
  // The process died before it had written what any of them came to.
  await db.query("update agent_groups set judged_seq = $2::bigint - 1, judge_at = now(), waiting = '{}', causes = '{}', turn_at = null where conversation_id = $1", [id, said[0]]);
  each({ [lines[0]!]: { to: [z] }, [lines[1]!]: { hush: true }, [lines[2]!]: { to: [x, y] }, [lines[3]!]: { to: [z] }, [lines[4]!]: { closing: true } });
  await app.friends.tick();
  await app.friends.idle();
  const { waiting: order, causes } = await list(id);
  expect(order).toEqual([x.id, y.id]);
  expect(causes[x.id]).toMatchObject({ seq: said[2], why: "addressed" });
  expect((await db.query("select judged_seq::int as judged, judge_at from agent_groups where conversation_id = $1", [id])).rows).toEqual([{ judged: said[4], judge_at: null }]);
});

it("an Agent picked by an @ is on the list though its judgement never comes, and the next line waits no longer for it than the judge is given", async () => {
  const { a, b, x, y, id } = await room();
  const lines = [`@${x.name} 推荐个周五吃饭的地方`, "你来说说"];
  const answers = each({ [lines[1]!]: { to: [y] } }).ask;
  const held = vi.spyOn(judge, "ask").mockImplementation((state, questions, signal, ...rest) => lineOf(state) === lines[0]
    ? new Promise((_, reject) => { signal!.addEventListener("abort", () => reject(new Error("too late"))); }) : answers(state, questions, signal, ...rest));
  const { judge: settings } = app.deps.config;
  const { timeoutMs } = settings!;
  settings!.timeoutMs = 500;
  try {
    const first = await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: lines[0], clientTxn: `owed${++n}`, mentions: [{ id: x.id, start: 0, length: x.name.length + 1 }] });
    expect(first.status).toBe(201);
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    expect((await api(app, b, "POST", `/api/conversations/${id}/messages`, { text: lines[1], clientTxn: `owed${++n}` })).status).toBe(201);
    await app.friends.idle();
  } finally {
    settings!.timeoutMs = timeoutMs;
    held.mockRestore();
  }
  expect(await waiting(id)).toEqual([y.id, x.id]);
  expect((await list(id)).causes[x.id]).toMatchObject({ why: "called", writer: "person" });
});

/** Lets the keeper find out that a place has lost its line, then queue what is left of it. */
async function queued(id: string) {
  for (let pass = 0; pass < 2 && !(await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [id])).rowCount; pass++) await app.friends.tick();
}

it.each(["the first", "the second", "both"] as const)("a question taken back while the Agent writes one answer to two is not answered, and what is left is (%s)", async (which) => {
  const { a, b, x, id } = await room();
  heard();
  const texts = ["推荐个周五吃饭的地方", "你会唱歌吗？"] as const;
  const seqs = [await say(a, id, texts[0], [x]), await say(b, id, texts[1], [x])] as const;
  const takesBack = async (who: Actor, seq: number) => expect((await api(app, who, "POST", `/api/conversations/${id}/messages/${seq}/recall`, {})).status).toBe(200);
  // `interrupted` sees to it that nothing of that draft is posted.
  await interrupted(id, async () => {
    if (which !== "the second") await takesBack(a, seqs[0]);
    if (which !== "the first") await takesBack(b, seqs[1]);
  });
  heard();
  await queued(id);
  if (which !== "both") {
    const [gone, left] = which === "the first" ? [0, 1] : [1, 0];
    expect((await list(id)).causes).toEqual({ [x.id]: { seq: seqs[left]!, writer: "person", why: "called", asked: [seqs[left]!] } });
    gateway.reply("好的。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    expect(await posts(id)).toEqual([x.id]);
    expect(shown()).toContain(texts[left]!);
    expect(shown()).not.toContain(texts[gone]!);
  }
  await rests(id);
});

// Somebody who has just come in cannot see what was asked before, so the answer to them is written without it (agents/context.ts `causeLine`).
it.each(["answers", "finds nothing to say", "announces what it will do"] as const)(
  "what was asked before a newcomer came in is still answered, after the newcomer's own question, by an Agent that %s", async (how) => {
    const { a, x, y, id } = await room();
    heard({ to: [y] });
    const texts = ["推荐个周五吃饭的地方", "你好，现在几点？"] as const;
    const first = await say(a, id, texts[0], [x]);
    const c = await signUp(app, `owec${++n}`);
    await befriend(app, a, c);
    expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: c.id })).status).toBe(201);
    await app.friends.idle();
    heard();
    const second = await say(c, id, texts[1], [x]);
    expect(await list(id)).toMatchObject({ waiting: [x.id, y.id], causes: { [x.id]: { seq: second, older: { seq: first } } } });
    if (how === "answers") await speaks(id, x, "三点了。", 1);
    else if (how === "finds nothing to say") {
      expect(await app.friends.tick()).toBe(1);
      gateway.reply("");
      expect(await app.agentWorker.runOnce()).toBe(true);
      await app.friends.idle();
      expect(await posts(id)).toEqual([]);
    } else {
      judge.answer(() => ({ unkept_b: 1, "reveals_*": 0, closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0 }));
      expect(await app.friends.tick()).toBe(1);
      gateway.reply("我这就看一下。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      await app.agentWorker.idle();
      await app.friends.idle();
      expect(await list(id)).toMatchObject({ waiting: [x.id, y.id], causes: { [x.id]: { seq: second, spoke: true, older: { seq: first } } } });
      heard({ still: 1 });
      gateway.reply("三点了。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      await app.friends.idle();
      expect(await posts(id)).toEqual([x.id, x.id]);
    }
    expect([shown().includes(texts[0]), shown().includes(texts[1])]).toEqual([false, true]);
    const { waiting: order, causes } = await list(id);
    expect(order).toEqual([y.id, x.id]);
    expect(causes[x.id]).toEqual({ seq: first, writer: "person", why: "called", asked: [first] });
    await speaks(id, y, undefined, 1);
    await speaks(id, x);
    expect(shown()).toContain(texts[0]);
    await rests(id);
  });

it("a question owed from before a newcomer came in is answered though the Agent answering the newcomer asks the same one", async () => {
  const { a, x, y, id } = await room();
  heard();
  const first = await say(a, id, "推荐个周五吃饭的地方", [x]);
  const c = await signUp(app, `owec${++n}`);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: c.id })).status).toBe(201);
  await app.friends.idle();
  const second = await say(c, id, "你好，现在几点？", [y]);
  heard({ to: [x] });
  expect(await app.friends.tick()).toBe(1);
  gateway.reply(`三点了，${x.name}，对吧？`);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  expect(await list(id)).toMatchObject({ waiting: [x.id], causes: { [x.id]: { seq: first, asked: [first, second] } } });
  await speaks(id, x);
  expect(shown()).toContain("推荐个周五吃饭的地方");
  await rests(id);
});

// Seen by an owner, 2026-12-27: the first Agent to answer a question wrote as if others had answered it. Who has is known from what is stored.
it("an Agent is told whether anybody has answered the line it answers, and who, from what each answer was written for", async () => {
  const { a, b, x, y, z, id } = await room();
  const nobody = "这句话还没有别的 Agent 回应过，你是第一个。", some = (...who: Member[]) => `已经回应过这句话的：${who.map((m) => m.name).join("、")}。`;
  const told = () => [nobody, ...[[x], [y], [z], [x, y], [x, z], [y, z]].map((who) => some(...who))].filter((fact) => gateway.calls.at(-1)!.system.includes(fact));
  heard({ to: [x, y, z], each: 1 });
  await say(a, id, "每人推荐一家店");
  await speaks(id, x, "火锅店。");
  expect(told()).toEqual([nobody]);
  await speaks(id, y, "面馆。");
  expect(told()).toEqual([some(x)]);
  await speaks(id, z, "饺子馆。");
  expect(told()).toEqual([some(x, y)]);
  await rests(id);
  // Somebody asks z something else meanwhile. What it answers there is no answer to the first question, though it is said after it.
  heard({ to: [x, y], each: 1 });
  await say(a, id, "每人再推荐一杯喝的");
  await speaks(id, x, "酸梅汤。");
  heard({ to: [z] });
  await say(b, id, `${z.name}，你那天有空吗？`);
  await speaks(id, z, "有空。");
  expect(told()).toEqual([nobody]);
  await speaks(id, y, "豆浆。");
  expect(told()).toEqual([some(x)]);
  await rests(id);
});

it("nothing is said of who has answered when one of the lines since has no record of what it was written for, and none between Agents", async () => {
  const { a, x, y, z, id } = await room();
  heard({ to: [x, y] });
  await say(a, id, "大家推荐个周五吃饭的地方");
  await speaks(id, x, "吃火锅吧。", 1);
  await db.query("update agent_runs set group_cause = null where conversation_id = $1", [id]);
  heard({ to: [z] });
  expect(await app.friends.tick()).toBe(1);
  gateway.reply(`面馆也行。${z.name}，你说呢？`);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  for (const fact of ["回应过这句话", "你是第一个"]) expect(gateway.calls.at(-1)!.system).not.toContain(fact);
  await speaks(id, z, "都行。");
  expect(gateway.calls.at(-1)!.system).toContain(`你正在回应${y.name}（Agent）说的话。`);
  for (const fact of ["回应过这句话", "你是第一个"]) expect(gateway.calls.at(-1)!.system).not.toContain(fact);
});

it("a question still owed is answered though the last word in the room is the Agent's own, and it is told which question that is", async () => {
  const { a, x, id } = await room();
  heard();
  const first = await say(a, id, "推荐个周五吃饭的地方", [x]);
  const c = await signUp(app, `owec${++n}`);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: c.id })).status).toBe(201);
  await app.friends.idle();
  await say(c, id, "你好，现在几点？", [x]);
  await speaks(id, x, "三点了。");
  expect(await list(id)).toMatchObject({ waiting: [x.id], causes: { [x.id]: { seq: first } } });
  await speaks(id, x);
  const asker = (await db.query<{ name: string }>("select display_name as name from principals where id = $1", [a.id])).rows[0]!.name;
  const last = gateway.calls.at(-1)!.messages.at(-1)!;
  expect(gateway.calls.at(-1)!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  expect(last.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n").replace(/^〔\w+ 系统〕/m, "〔M 系统〕")).toBe(`> @${x.name} 推荐个周五吃饭的地方\n〔M 系统〕上面引用的是${asker}之前说的话，你还没有回应。现在回应这句话。`);
  await rests(id);
});