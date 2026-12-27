import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { leaseQuietGroup } from "../src/agents/friends/group-start.ts";
import { decideGroup, judgementsDue, type GroupCause } from "../src/agents/friends/groups.ts";
import { maybeTrigger } from "../src/agents/runs.ts";
import { claimAttachments, linkAttachments } from "../src/attachments/store.ts";
import { lockForWrite } from "../src/conversations/store.ts";
import { insertMessage, type MessageBody } from "../src/messages/model.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

// A file a person sends into a group of Agents is a line there like any other: it is judged, it ends a quiet, it speaks over what is being
// said, and whoever answers it sees it as in an ordinary group.
const judge = scriptedJudge();
const gateway = scriptedGateway();
const store = useProbeBlobs("af-group-files-");
const { app, db } = useApp({
  ...hermetic(SITE_ENV, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0, groupTalk: "on" }, agentOthersRunsPerMinute: 100,
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 5000, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, blobs: store.blobs, agentWorker: false, tools: true,
});

type Member = { id: string; name: string; handle: string };
type File = [name: string, data: Buffer | string];
let n = 0;
/** Two people and three Agents: x and z are a's, y is b's. */
async function room() {
  const a = await signUp(app, `filea${++n}`), b = await signUp(app, `fileb${++n}`);
  await befriend(app, a, b);
  const agent = async (who: Actor): Promise<Member> => {
    const made = await mustCreateAgent(app, who, { handle: `files${++n}q`, name: `甲乙${n}号`, proactive: true, model: { source: "site", id: "fast" } });
    return { id: made.id as string, name: made.name as string, handle: made.handle as string };
  };
  const x = await agent(a), y = await agent(b), z = await agent(a);
  const f = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [f.json.id]);
  const made = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: [x.id, y.id, z.id] });
  expect(made.status).toBe(201);
  await app.friends.idle();
  return { a, b, x, y, z, id: made.json.id as string };
}

/** What the judge makes of the line being judged: whom it is said to, and an end. Nothing else is so, a look at a quiet group apart. */
const heard = (line: { to?: Member[]; closing?: number } = {}) => judge.answer((state, questions) => said(state, questions, line));
const said = (state: string, questions: readonly { key: string }[], line: { to?: Member[]; closing?: number }) => {
  const x = state.startsWith('{"room"') ? (JSON.parse(state) as { x: string }).x : "";
  return Object.fromEntries(questions.map(({ key }) => [key, key.startsWith("addressed_") ? Number(line.to?.some((m) => m.name === x) ?? false) : key === "closing" ? line.closing ?? 0 : 0]));
};
const latestOf = (state: string): { text: string } => JSON.parse(state).latest;

async function say(who: Actor, id: string, text: string): Promise<number> {
  const sent = await api(app, who, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: `gf${++n}` });
  expect(sent.status).toBe(201);
  await app.friends.idle();
  return sent.json.message.seq as number;
}
async function upload(who: Actor, id: string, [name, data]: File): Promise<string> {
  const bytes = Buffer.from(data as string), key = randomUUID();
  await store.blobs.put(key, bytes);
  const mime = name.endsWith(".png") ? "image/png" : name.endsWith(".pdf") ? "application/pdf" : "application/octet-stream";
  return (await db.query<{ id: string }>(
    "insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline) values ($1, $2, $3, $4, $5, $6, $7) returning id",
    [id, who.id, key, name, bytes.length, mime, mime === "image/png"])).rows[0]!.id;
}
/** `who` sends `files` as one message, `text` its caption; what the message leads to is still going on. */
async function posts(who: Actor, id: string, files: File[], text?: string): Promise<number> {
  const ids: string[] = [];
  for (const f of files) ids.push(await upload(who, id, f));
  const { seq, triggered } = await db.tx(async (t) => {
    const lock = await lockForWrite(t, id, who.id);
    const claimed = await claimAttachments(t, ids, id, who.id);
    const body = { ...(text === undefined ? {} : { text }), ...(claimed.length > 1 ? { attachments: claimed } : { attachment: claimed[0]! }) } as MessageBody;
    const message = await insertMessage(t, id, who.id, "file", body, `gf${++n}`, null);
    await linkAttachments(t, ids, message.id);
    return { seq: Number(message.seq), triggered: await maybeTrigger(t, lock, message, app.deps.config) };
  });
  app.agentPort.interruptRuns(triggered.stopped);
  app.friends.said(triggered.friendChat!);
  return seq;
}
async function sends(who: Actor, id: string, files: File[], text?: string): Promise<number> {
  const seq = await posts(who, id, files, text);
  await app.friends.idle();
  return seq;
}
const png = async (name = "IMG_1.png", colour = "#336699"): Promise<File> => [name, await plainPng(20, 10, colour)];

const list = async (id: string) =>
  (await db.query<{ waiting: string[]; causes: Record<string, GroupCause>; judge_at: Date | null; judged_seq: string; fused: boolean }>("select * from agent_groups where conversation_id = $1", [id])).rows[0]!;
const written = async (id: string) => (await db.query<{ sender_id: string }>(
  "select m.sender_id from messages m join principals p on p.id = m.sender_id where m.conversation_id = $1 and m.kind = 'text' and p.kind = 'agent' order by m.seq", [id])).rows.map((r) => r.sender_id);
/** The one Agent due writes its line. */
async function speaks(id: string, who: Member, text = "收到。") {
  const before = await written(id);
  expect(await app.friends.tick()).toBe(1);
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  expect(await written(id)).toEqual([...before, who.id]);
}
const age = async (id: string, seq: number, hours: number) => {
  await db.query("update messages set created_at = now() - make_interval(hours => $3) where conversation_id = $1 and seq <= $2", [id, seq, hours]);
  await db.query("update conversations set created_at = now() - make_interval(hours => $2) where id = $1", [id, hours]);
  await db.query("update agent_groups set start_due_at = now() - make_interval(hours => $2) where conversation_id = $1", [id, hours]);
};

it("a picture without a word is judged as any line is, and whoever it is for answers it", async () => {
  const { a, x, id } = await room();
  heard({ to: [x] });
  const from = judge.calls.length;
  const seq = await sends(a, id, [await png()]);
  expect(judge.calls.length).toBeGreaterThan(from);
  expect(new Set(judge.calls.slice(from).map((c) => latestOf(c.state).text))).toEqual(new Set(["[文件] IMG_1.png"]));
  expect(await list(id)).toMatchObject({ waiting: [x.id], causes: { [x.id]: { seq, writer: "person", why: "addressed", asked: [seq] } }, judge_at: null, judged_seq: String(seq) });
  await speaks(id, x);
  expect((await list(id)).waiting).toEqual([]);
});

it("a picture sent while a line before it is being decided is a newer line: each is decided once, in the order they were said", async () => {
  const { a, b, x, y, id } = await room();
  const held: Array<() => void> = [];
  const real = judge.ask;
  // Every question about the first line waits for its release; those about the picture, for theirs.
  judge.ask = async (state, questions, ...rest) => {
    await new Promise<void>((go) => (latestOf(state).text.startsWith("[文件]") ? held : first).push(go));
    return real(state, questions, ...rest);
  };
  const first: Array<() => void> = [];
  try {
    judge.answer((state, questions) => said(state, questions, { to: [latestOf(state).text.startsWith("[文件]") ? y : x] }));
    const sent = await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "推荐个周五吃饭的地方", clientTxn: `gf${++n}` });
    const question = sent.json.message.seq as number;
    await expect.poll(() => first.length).toBeGreaterThan(0);
    const picture = await posts(b, id, [await png()]);
    await expect.poll(() => held.length).toBeGreaterThan(0);
    // The line before it is no longer the newest: nobody begins to decide it now, though a time to decide has come.
    const { rows: [lease] } = await db.query<{ at: string }>("select judge_at::text as at from agent_groups where conversation_id = $1", [id]);
    await db.query("update agent_groups set judge_at = now() where conversation_id = $1", [id]);
    expect(await decideGroup({ ...app.deps, judge: null, log: app.log } as never, { conversationId: id, seq: question })).toBeNull();
    expect((await db.query("select judged_seq < $2 as open, judge_at <= now() as due from agent_groups where conversation_id = $1", [id, question])).rows).toEqual([{ open: true, due: true }]);
    await db.query("update agent_groups set judge_at = $2 where conversation_id = $1", [id, lease!.at]);
    // Its decision was under way and is applied at once, while the picture's is still to come: nobody speaks before that one.
    while (first.length) first.shift()!();
    await expect.poll(async () => (await list(id)).waiting).toEqual([x.id]);
    expect((await db.query("select turn_at from agent_groups where conversation_id = $1", [id])).rows).toEqual([{ turn_at: null }]);
    while (held.length || first.length) {
      for (const go of [...held.splice(0), ...first.splice(0)]) go();
      await new Promise((r) => setTimeout(r, 20));
    }
    await app.friends.idle();
    expect(await list(id)).toMatchObject({ waiting: [y.id, x.id], causes: { [x.id]: { asked: [question] }, [y.id]: { asked: [picture] } }, judged_seq: String(picture), judge_at: null });
  } finally {
    judge.ask = real;
  }
});

it("a picture taken back before it is judged asks nobody anything, and whoever still owes a line goes on", async () => {
  const { a, b, x, id } = await room();
  heard({ to: [x] });
  const question = await say(a, id, "推荐个周五吃饭的地方");
  // The site cannot judge just now: both wait for the next pass.
  judge.answer(() => "hang");
  const picture = await posts(b, id, [await png()]);
  await expect.poll(async () => Number((await db.query("select judge_at > now() as leased from agent_groups where conversation_id = $1", [id])).rows[0].leased)).toBe(1);
  await db.query("update agent_groups set judge_at = now() where conversation_id = $1", [id]);
  expect((await judgementsDue(db, 1000)).filter((d) => d.conversationId === id)).toEqual([{ conversationId: id, seq: picture }]);
  expect((await api(app, b, "POST", `/api/conversations/${id}/messages/${picture}/recall`, {})).status).toBe(200);
  heard({ to: [x] });
  const from = judge.calls.length;
  await app.friends.tick();
  await app.friends.idle();
  expect(judge.calls.length).toBe(from);
  expect(await list(id)).toMatchObject({ waiting: [x.id], causes: { [x.id]: { seq: question } }, judged_seq: String(picture) });
});

it("a picture ends a quiet: the group has been quiet since it, it is the line whoever begins speaks after, and the days are counted afresh", async () => {
  const { a, x, y, z, id } = await room();
  heard({ closing: 1 });
  const early = await say(a, id, "新炉子到了。");
  // One opener that nobody took up, then a picture: the next look needs a day, not two.
  await age(id, early, 25);
  expect(await app.friends.tick()).toBe(1);
  gateway.reply("你们喜欢吃面包吗？");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  const opener = (await written(id)).at(-1)!;
  const picture = await sends(a, id, [await png()]);
  await age(id, picture - 1, 60);
  await db.query("update messages set created_at = now() - interval '7 hours' where conversation_id = $1 and seq = $2", [id, picture]);
  const lease = await leaseQuietGroup({ db, judge, config: app.deps.config, log: app.log } as never);
  expect(lease).toMatchObject({ conversationId: id, line: { seq: picture, sender: a.id, human: true } });
  expect(Math.round(lease!.quietHours)).toBe(7);
  await db.query("update agent_groups set start_lease_until = null, start_lease_token = null where conversation_id = $1", [id]);
  await age(id, picture, 25);
  expect(await app.friends.tick()).toBe(1);
  expect([x.id, y.id, z.id].filter((m) => m !== opener)).toContain((await list(id)).waiting[0]);
});

it("a picture breaks the row of Agents' lines that the fuse counts", async () => {
  const { a, x, y, id } = await room();
  const config = app.deps.config as { friends: typeof app.deps.config.friends };
  const was = config.friends;
  config.friends = { ...was, fuse: 3 };
  try {
    for (const m of [x, y]) {
      await db.query(
        `with c as (update conversations set seq = seq + 1 where id = $1 returning seq), g as (update agent_groups set judged_seq = c.seq from c where conversation_id = $1)
         insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', '{"text": "嗯。"}' from c`, [id, m.id]);
    }
    heard({ to: [x] });
    await sends(a, id, [await png()]);
    await speaks(id, x);
    expect((await list(id)).fused).toBe(false);
  } finally {
    config.friends = was;
  }
});
