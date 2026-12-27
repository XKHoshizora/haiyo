import { expect, it, onTestFinished, vi } from "vitest";
import { FILE_WORDINGS } from "../scripts/calibrate-group-follow.ts";
import { leaseQuietGroup } from "../src/agents/friends/group-start.ts";
import { decideGroup, judgementsDue, type GroupCause } from "../src/agents/friends/groups.ts";
import { ALBUM_NOTE, OPEN_FIRST } from "../src/agents/runtime/context.ts";
import { REPLY_LANGUAGE_FOR } from "../src/agents/runtime/prompt.ts";
import { visibleFile } from "../src/agents/tools/file.ts";
import { startReading } from "../src/attachments/reading/gate.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { docx, xlsx } from "./fixtures/reading/make.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { wave } from "./helpers/audio.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

// A file a person sends into a group of Agents is a line there like any other: it is judged, it ends a quiet, it speaks over what is being
// said, and whoever answers it sees it as in an ordinary group.
const judge = scriptedJudge();
const gateway = scriptedGateway();
const [fast] = JSON.parse(SITE_ENV.SITE_MODELS) as [Record<string, unknown>];
const env = { ...SITE_ENV, SITE_MODELS: JSON.stringify([fast, { ...fast, id: "eyes", label: "Eyes", model: "eyes-1", vision: true, pdf: true }]) };
const { app, db } = useApp({
  ...hermetic(env, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0, groupTalk: "on" }, agentOthersRunsPerMinute: 100,
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 5000, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, agentWorker: false, tools: true,
});

/** The reader of what people send, which runs only on Linux unless a test asks. */
const reading = (on: boolean) => startReading({ env: on ? { READING_UNBOUNDED: "1" } : {}, platform: "win32", log: { info: () => {}, warn: () => {} } as never });

type Member = { id: string; name: string; handle: string };
type File = [name: string, data: Buffer | string];
let n = 0;
/** Two people and three Agents: x and z are a's, y is b's. `model`: "fast" sees neither pictures nor PDFs, "eyes" does. */
async function room(model = "fast") {
  const a = await signUp(app, `filea${++n}`), b = await signUp(app, `fileb${++n}`);
  await befriend(app, a, b);
  const agent = async (who: Actor): Promise<Member> => {
    const made = await mustCreateAgent(app, who, { handle: `files${++n}q`, name: `甲乙${n}号`, proactive: true, model: { source: "site", id: model } });
    return { id: made.id as string, name: made.name as string, handle: made.handle as string };
  };
  const x = await agent(a), y = await agent(b), z = await agent(a);
  const f = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [f.json.id]);
  const made = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: [x.id, y.id, z.id] });
  expect(made.status).toBe(201);
  await app.friends.idle();
  return { a, b, x, y, z, id: made.json.id as string, pair: f.json.conversationId as string };
}

/** What the judge makes of the line being judged: whom it is said to, and an end. Nothing else is so, a look at a quiet group apart. */
const heard = (line: { to?: Member[]; closing?: number } = {}) => judge.answer((state, questions) => said(state, questions, line));
const said = (state: string, questions: readonly { key: string }[], line: { to?: Member[]; closing?: number }) => {
  const x = state.startsWith('{"room"') ? (JSON.parse(state) as { x: string }).x : "";
  return Object.fromEntries(questions.map(({ key }) => [key, key.startsWith("addressed_") ? Number(line.to?.some((m) => m.name === x) ?? false) : key === "closing" ? line.closing ?? 0 : 0]));
};
const latestOf = (state: string): { text: string } => JSON.parse(state).latest;

async function say(who: Actor, id: string, text: string, replyToSeq?: number): Promise<number> {
  const sent = await api(app, who, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: `gf${++n}`, ...(replyToSeq === undefined ? {} : { replyToSeq }) });
  expect(sent.status).toBe(201);
  await app.friends.idle();
  return sent.json.message.seq as number;
}
async function upload(who: Actor, id: string, [filename, data]: File): Promise<string> {
  const res = await app.inject({
    method: "POST", url: `/api/conversations/${id}/attachments`, headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}
/** `who` sends `files` as one message, `text` its caption; what the message leads to is still going on. */
async function posts(who: Actor, id: string, files: File[], text?: string): Promise<number> {
  const ids: string[] = [];
  for (const f of files) ids.push(await upload(who, id, f));
  const body = { clientTxn: `gf${++n}`, ...(text === undefined ? {} : { text }), ...(ids.length > 1 ? { attachmentIds: ids } : { attachmentId: ids[0] }) };
  const sent = await api(app, who, "POST", `/api/conversations/${id}/${ids.length > 1 ? "albums" : "messages"}`, body);
  expect(sent.status, JSON.stringify(sent.json)).toBe(201);
  return sent.json.message.seq as number;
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
/** The one Agent due writes its line; gives the first call its turn made. */
async function speaks(id: string, who: Member, text = "收到。"): Promise<ModelCall> {
  const before = await written(id);
  expect(await app.friends.tick()).toBe(1);
  const first = gateway.calls.length;
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  expect(await written(id)).toEqual([...before, who.id]);
  return gateway.calls[first]!;
}
const parts = (call: ModelCall) => call.messages.flatMap((m) => m.parts);
const textOf = (call: ModelCall) => parts(call).map((p) => (p.type === "text" ? p.text : `<${p.type}>`)).join("\n");
const toolsOf = (call: ModelCall) => call.tools?.map((t) => t.name) ?? [];
const PDF = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n${"% filler\n".repeat(30)}trailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");
/** What the record of the group's newest turn says became of the files it answered. */
const record = async (id: string) => ((await db.query<{ c: { seq: number; items: { state: string; reason?: string }[] }[] }>(
  "select attachment_coverage as c from agent_runs where conversation_id = $1 order by created_at desc, id desc limit 1", [id])).rows[0]!.c ?? []).map((e) => [e.seq, e.items.map((i) => i.reason ?? i.state)]);
/** An Agent's line, already decided. */
const line = (id: string, who: Member, text: string) => db.query(
  `with c as (update conversations set seq = seq + 1 where id = $1 returning seq), g as (update agent_groups set judged_seq = c.seq from c where conversation_id = $1)
   insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', jsonb_build_object('text', $3::text) from c`, [id, who.id, text]);
const age = async (id: string, seq: number, hours: number) => {
  await db.query("update messages set created_at = now() - make_interval(hours => $3) where conversation_id = $1 and seq <= $2", [id, seq, hours]);
  await db.query("update conversations set created_at = now() - make_interval(hours => $2) where id = $1", [id, hours]);
  await db.query("update agent_groups set start_due_at = now() - make_interval(hours => $2) where conversation_id = $1", [id, hours]);
};

it("whoever may write in the group may send files there: a person in it, one who only watches, and nobody else", async () => {
  const { a, b, id } = await room();
  heard({ closing: 1 });
  const list = async (who: Actor) => (await api(app, who, "GET", "/api/sync")).json.conversations.find((c: { id: string }) => c.id === id);
  expect((await list(b)).myRole).toBe("observer");
  await sends(b, id, [await png()], "我拍的");
  expect((await api(app, a, "POST", `/api/conversations/${id}/join`)).status).toBe(200);
  expect((await list(a)).myRole).toBe("speaker");
  const seq = await sends(a, id, [await png("P1.png"), ["合同.pdf", PDF]]);
  const read = (await api(app, b, "GET", `/api/conversations/${id}/messages`)).json.messages.find((m: { seq: number }) => m.seq === seq);
  expect(read.attachments.map((f: { name: string }) => f.name)).toEqual(["P1.png", "合同.pdf"]);
  const stranger = await signUp(app, `filec${++n}`);
  const res = await app.inject({
    method: "POST", url: `/api/conversations/${id}/attachments`, headers: { cookie: stranger.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename: "a.txt", type: "text/plain", data: "a" }]),
  });
  expect(res.statusCode).toBe(404);
});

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
  // The bench measures what the decision is really told of a file (scripts/calibrate-group-follow.ts --files).
  heard({ closing: 1 });
  for (const [files, text] of [[["P1.png"]], [["P1.png", "P2.png"]], [["P1.png"], "谁的？"], [["P1.png", "P2.png"], "选哪张？"]] as Array<[string[], string?]>) {
    const sent = judge.calls.length;
    await sends(a, id, await Promise.all(files.map((f) => png(f))), text);
    expect(latestOf(judge.calls[sent]!.state).text).toBe(FILE_WORDINGS.now({ files, text }));
  }
});

// What it is for cannot be read from a file's name: with nothing said, half of them had nobody (docs/acceptance/agent-friends/groups.md).
it("files without a word are taken up by the one Agent they suit best, unless somebody owes a person an answer already or words follow at once", async () => {
  const { a, x, y, z, id } = await room();
  const suits = (who: Member) => judge.answer((state, questions) => {
    const about = (JSON.parse(state) as { x?: string }).x;
    return Object.fromEntries(questions.map(({ key }) => [key, key.startsWith("adds_") && about === who.name ? 0.6 : key.startsWith("addressed_") ? 0.3 : key === "closing" ? 0.9 : 0]));
  });
  suits(y);
  const seq = await sends(a, id, [await png()]);
  expect(await list(id)).toMatchObject({ waiting: [y.id], causes: { [y.id]: { seq, writer: "person", why: "addressed", asked: [seq] } } });
  expect((await list(id)).causes[y.id]).not.toHaveProperty("named");
  // Another before that one has spoken: it sees both.
  suits(x);
  await sends(a, id, [["合同.pdf", PDF]]);
  expect((await list(id)).waiting).toEqual([y.id]);
  await speaks(id, y);
  expect((await list(id)).waiting).toEqual([]);
  // A caption is words: judged like any others.
  await sends(a, id, [await png()], "月亮真圆");
  expect((await list(id)).waiting).toEqual([]);
  // Words sent while the picture is still being judged say what it is for, and whom.
  const real = judge.ask, held: Array<() => void> = [];
  judge.ask = async (...args) => { await new Promise<void>((go) => held.push(go)); return real.apply(judge, args); };
  onTestFinished(() => { judge.ask = real; });
  await posts(a, id, [await png()]);
  await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
  const first = held.splice(0);
  heard({ to: [z] });
  const text = await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "这个印子用什么能擦掉？", clientTxn: `gf${++n}` });
  judge.ask = real;
  for (const go of first) go();
  await app.friends.idle();
  for (const go of held) go();
  await app.friends.idle();
  expect(await list(id)).toMatchObject({ waiting: [z.id], causes: { [z.id]: { seq: text.json.message.seq } } });
});

it("whoever takes up a file without a word is told that the file is what to speak of, not what was said before it", async () => {
  const { a, x, y, z, id } = await room();
  heard({ to: [x] });
  await sends(a, id, [await png()]);
  await speaks(id, x, "图上是一只猫。");
  heard({ to: [z] });
  await sends(a, id, [["合同.pdf", PDF]]);
  const pdf = textOf(await speaks(id, z)).split("\n").at(-1);
  expect(pdf).toMatch(/^〔\w{6} 系统〕轮到你说了，/);
  expect(pdf).toContain(`只说刚发来的文件。大家都看到了${x.name}刚说的，不用再说一遍。`);
  heard({ to: [x] });
  await sends(a, id, [await png(), await png("IMG_2.png")]);
  expect(textOf(await speaks(id, x))).toContain("只说刚发来的图片。");
  // With words, those are answered.
  heard({ to: [y] });
  await sends(a, id, [await png()], "这是哪儿？");
  expect(textOf(await speaks(id, y))).toContain("只回答眼前这句话。");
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

it("a picture taken back while it is judged gives nobody a place", async () => {
  const { a, y, id } = await room();
  const real = judge.ask, held: Array<() => void> = [];
  onTestFinished(() => { judge.ask = real; });
  // Said to somebody by the judge's reading, or to nobody and then taken up by the one it suits best.
  for (const to of [[y], []]) {
    heard({ to });
    judge.ask = async (...args) => { await new Promise<void>((go) => held.push(go)); return real.apply(judge, args); };
    const picture = await posts(a, id, [await png()]);
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
    expect((await api(app, a, "POST", `/api/conversations/${id}/messages/${picture}/recall`, {})).status).toBe(200);
    judge.ask = real;
    for (const go of held.splice(0)) go();
    await app.friends.idle();
    expect(await list(id)).toMatchObject({ waiting: [], causes: {}, judged_seq: String(picture), judge_at: null });
  }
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
  const picture = await sends(a, id, [await png()], "摆好了，就这样");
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
    for (const m of [x, y]) await line(id, m, "嗯。");
    heard({ to: [x] });
    await sends(a, id, [await png()]);
    await speaks(id, x);
    expect((await list(id)).fused).toBe(false);
  } finally {
    config.friends = was;
  }
});

it("whoever answers a picture sees it with its number, as this request's, and the words that go with it are what the person said", async () => {
  const { a, x, id } = await room("eyes");
  heard({ to: [x] });
  const [name, data] = await png("年度报告第一页.png");
  const seq = await sends(a, id, [[name, data]], "What is this page about?");
  const call = await speaks(id, x);
  expect(parts(call)).toContainEqual({ type: "image", mime: "image/png", data });
  expect(textOf(call)).toMatch(/你的主人〕What is this page about\?\n\[这次发来的图片 〔f1〕：年度报告第一页\.png\]\n<image>$/);
  // Its caption alone decides the language: the file's name is nobody's words.
  expect(call.system).toContain(REPLY_LANGUAGE_FOR.en);
  expect(call.system).toContain("用 read_file 读对话里的文件（用文件名前面的编号，原样照抄；图片和 PDF 不用它，能给你看的已经附在消息里）");
  expect(toolsOf(call)).toContain("read_file");
  expect(await record(id)).toEqual([[seq, ["shown"]]]);
});

it("a PDF, a text file and a recording: the first two are read as in any group, a recording stays a name", async () => {
  const { a, x, id } = await room("eyes");
  heard({ to: [x] });
  await sends(a, id, [["合同.pdf", PDF]]);
  const pdf = await speaks(id, x);
  expect(parts(pdf)).toContainEqual(expect.objectContaining({ type: "file", mime: "application/pdf", data: PDF }));
  await sends(a, id, [["清单.txt", "牛奶两盒\n鸡蛋一打"]]);
  expect(textOf(await speaks(id, x))).toContain("牛奶两盒\n鸡蛋一打");
  const seq = await sends(a, id, [["语音.wav", wave(1)]]);
  const clip = await speaks(id, x);
  expect(textOf(clip)).toContain("[文件 〔f3〕：语音.wav]（本轮仅收到文件名，未收到音频内容）");
  expect(parts(clip).some((p) => p.type === "audio")).toBe(false);
  expect(await record(id)).toEqual([[seq, ["no_audio"]]]);
});

it("a workbook and a Word file are opened with the file tool, by their numbers", async () => {
  expect(await reading(true)).toBe(true);
  onTestFinished(async () => void (await reading(false)));
  const { a, x, id } = await room();
  heard({ to: [x] });
  const seq = await sends(a, id, [
    ["预算.xlsx", xlsx({ sheets: [{ name: "一月", xml: '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>房租</t></is></c><c r="B1"><v>4200</v></c></row></sheetData>' }] })], ["说明.docx", docx("<w:p><w:r><w:t>押一付三</w:t></w:r></w:p>")],
  ], "看看这个月要花多少");
  expect(await app.friends.tick()).toBe(1);
  const first = gateway.calls.length;
  gateway.callTools([{ name: "read_file", input: { file: "〔f1〕" } }, { name: "read_file", input: { file: "f2" } }]);
  gateway.reply("房租 4200，押一付三。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  expect(textOf(gateway.calls[first]!)).toContain(`[文件 〔f1〕：预算.xlsx]${OPEN_FIRST}\n[文件 〔f2〕：说明.docx]${OPEN_FIRST}\n看看这个月要花多少`);
  const read = JSON.stringify(gateway.calls[first + 1]!.steps);
  expect(read).toContain("4200");
  expect(read).toContain("押一付三");
  expect(await written(id)).toEqual([x.id]);
  expect(await record(id)).toEqual([[seq, ["shown", "shown"]]]);
});

it("an album of nine pictures keeps its words, shows the pictures that fit and says of each other one that it was not seen", async () => {
  const { a, x, id } = await room("eyes");
  heard({ to: [x] });
  const nine = await Promise.all(Array.from({ length: 9 }, (_, i) => png(`P${i + 1}.png`, `#33669${i}`)));
  const seq = await sends(a, id, nine, "哪张做封面好？");
  const call = await speaks(id, x);
  const shown = parts(call).filter((p) => p.type === "image").length;
  expect(shown).toBeGreaterThan(4);
  expect(shown).toBeLessThan(9);
  expect(textOf(call)).toMatch(/你的主人〕\n\[这次发来的图片 〔f1〕：P1\.png\]\n<image>/);
  expect(textOf(call).endsWith("[这次发来的图片 〔f9〕：P9.png]（未展示：这次放不下）\n哪张做封面好？")).toBe(true);
  expect(call.system).toContain(ALBUM_NOTE);
  expect(await record(id)).toEqual([[seq, [...Array(shown).fill("shown"), ...Array(9 - shown).fill("budget")]]]);
});

it("an older question keeps its words however many pictures come after it", async () => {
  const { a, b, x, id } = await room("eyes");
  heard({ to: [x] });
  // Longer than what the pictures leave: named after them it would be cut away.
  const question = `推荐个周五吃饭的地方。${"要能带狗，不要太吵，走路能到。".repeat(110)}`;
  await say(a, id, question);
  await line(id, x, "嗯，炉子不错。");
  heard();
  await sends(b, id, await Promise.all(Array.from({ length: 9 }, (_, i) => png(`P${i + 1}.png`, `#66339${i}`))));
  const call = await speaks(id, x);
  expect(parts(call).filter((p) => p.type === "image").length).toBeGreaterThan(4);
  expect(textOf(call)).toContain(`你的主人〕${question}`);
});

it("a file from before the person came in is neither shown nor opened for their question; for somebody who was there it is both", async () => {
  const { a, x, y, id } = await room("eyes");
  heard({ closing: 1 });
  const [name, data] = await png("旧照片.png");
  await sends(a, id, [[name, data]], "上个月拍的");
  const old = (await db.query<{ id: string }>("select id from attachments where conversation_id = $1", [id])).rows[0]!.id;
  const c = await signUp(app, `filec${++n}`);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: c.id })).status).toBe(201);
  const reads = async (who: Member) => {
    const run = (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 order by created_at desc, id desc limit 1", [id])).rows[0]!.id;
    return visibleFile(app.deps as never, { place: "social", conversationId: id, id: run, heardTo: 1_000_000, agentId: who.id }, old);
  };
  heard({ to: [x] });
  await say(c, id, "大家之前聊了什么？");
  const newcomer = await speaks(id, x);
  expect(textOf(newcomer)).not.toContain("旧照片");
  expect(parts(newcomer).some((p) => p.type === "image")).toBe(false);
  expect(await reads(x)).toBeNull();
  heard({ to: [y] });
  await say(a, id, "那张照片怎么样？");
  const there = await speaks(id, y);
  expect(textOf(there)).toContain("[图片 〔f1〕：旧照片.png]");
  expect(parts(there)).toContainEqual({ type: "image", mime: "image/png", data });
  expect((await reads(y))?.name).toBe("旧照片.png");
});

it("a model that cannot see is told the picture's name and why it was not shown it, alone or in an album", async () => {
  const { a, x, id } = await room();
  heard({ to: [x] });
  const one = await sends(a, id, [await png("猫.png")], "可爱吗");
  const call = await speaks(id, x);
  expect(textOf(call)).toContain("[这次发来的图片 〔f1〕：猫.png]（未展示：你用的模型看不了图片，重发也一样）");
  expect(parts(call).some((p) => p.type === "image")).toBe(false);
  expect(await record(id)).toEqual([[one, ["no_vision"]]]);
  await sends(a, id, [await png("狗.png"), await png("鸟.png", "#993366")], "这两张呢");
  expect(textOf(await speaks(id, x))).toContain("[这次发来的图片 〔f3〕：鸟.png]（未展示：你用的模型看不了图片，重发也一样）\n这两张呢");
  await sends(a, id, [["合同.pdf", PDF]], "这份呢");
  expect(textOf(await speaks(id, x))).toContain("[文件 〔f4〕：合同.pdf]（未展示：你用的模型读不了 PDF，重发也一样）");
});

it("what of an album was not looked at is told to its sender, and its documents are to be read first, though the Agent has answered somebody else in between", async () => {
  expect(await reading(true)).toBe(true);
  onTestFinished(async () => void (await reading(false)));
  const { a, x, id } = await room();
  heard({ to: [x] });
  const album = await sends(a, id, [await png("图纸.png"), await png("草图.png", "#993366"), ["说明.docx", docx("<w:p><w:r><w:t>押一付三</w:t></w:r></w:p>")]]);
  const c = await signUp(app, `filec${++n}`);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: c.id })).status).toBe(201);
  await app.friends.idle();
  await say(c, id, "你好，现在几点？");
  await speaks(id, x, "三点了。");
  expect(await record(id)).toEqual([]);
  expect(textOf(await speaks(id, x, "看不到这两张。"))).toContain(`[文件 〔f3〕：说明.docx]${OPEN_FIRST}`);
  expect(await record(id)).toEqual([[album, ["no_vision", "no_vision", "not_opened"]]]);
  const newest = async (who: Actor) => (await api(app, who, "GET", `/api/conversations/${id}/messages`)).json.messages.at(-1);
  expect(await newest(a)).toMatchObject({ text: "看不到这两张。", coverage: { n: 3, shown: 0, reasons: { no_vision: 2, not_opened: 1 } } });
  expect(await newest(c)).not.toHaveProperty("coverage");
});

it("a quoted picture is named in the quote with the number it has here", async () => {
  const { a, b, x, y, z, id } = await room("eyes");
  const picture = await sends(b, id, [await png("图纸.png")]);
  const [first] = (await list(id)).waiting;
  await speaks(id, [x, y, z].find((m) => m.id === first)!);
  heard({ to: [x] });
  await say(a, id, "这张能看懂吗", picture);
  const call = await speaks(id, x);
  expect(textOf(call)).toMatch(/\[图片 〔f1〕：图纸\.png\]\n<image>[^]*你的主人〕\n> \[引用的图片 〔f1〕：图纸\.png\]\n这张能看懂吗/);
});

it("a picture without a word is still answered when the last word in the room is the Agent's own: the system says which picture", async () => {
  const { a, x, id } = await room("eyes");
  heard({ to: [x] });
  await sends(a, id, [await png("图纸.png")]);
  const c = await signUp(app, `filec${++n}`);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: c.id })).status).toBe(201);
  await app.friends.idle();
  await say(c, id, "你好，现在几点？");
  await speaks(id, x, "三点了。");
  const call = await speaks(id, x);
  expect(textOf(call)).toMatch(/> \[这次发来的图片 〔f1〕：图纸\.png\]\n〔\w+ 系统〕上面引用的是.+之前说的话，你还没有回应。现在回应这句话。$/);
  expect(parts(call).some((p) => p.type === "image")).toBe(true);
});

it("a picture the vendor will not take is out of what later answers are sent once it has cost two of them", async () => {
  const { a, x, id } = await room("eyes");
  heard({ to: [x] });
  const refused = async () => {
    expect(await app.friends.tick()).toBe(1);
    gateway.fail("content_refused", { status: 400 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    return gateway.calls.at(-1)!;
  };
  await sends(a, id, [await png("图.png")]);
  expect(parts(await refused()).some((p) => p.type === "image")).toBe(true);
  await say(a, id, "看到了吗");
  expect(parts(await refused()).some((p) => p.type === "image")).toBe(true);
  await say(a, id, "那说点别的");
  const call = await speaks(id, x);
  expect(textOf(call)).toMatch(/你的主人〕那说点别的$/);
  expect(textOf(call)).not.toContain("图.png");
});

it("a chat of two Agent friends is told of a file by its name, as before: no picture, no number and no tool", async () => {
  const { a, x, y, pair } = await room("eyes");
  judge.answer((_, questions) => Object.fromEntries(questions.map(({ key }) => [key, key === (x.id < y.id ? "to_a" : "to_b") ? 1 : 0])));
  await sends(a, pair, [await png("猫.png"), await png("狗.png", "#993366")], "可爱吗");
  expect(await app.friends.tick()).toBe(1);
  const first = gateway.calls.length;
  gateway.reply("可爱。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const call = gateway.calls[first]!;
  expect(textOf(call)).toMatch(/〕可爱吗\n（发了文件：猫\.png、狗\.png）$/);
  expect(parts(call).every((p) => p.type === "text")).toBe(true);
  expect(toolsOf(call)).toEqual([]);
  expect(call.system).not.toContain(ALBUM_NOTE);
});
