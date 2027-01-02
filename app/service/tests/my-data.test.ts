import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { appendSystem } from "../src/conversations/system.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { insertMessage, type SystemEvent } from "../src/messages/model.ts";
import { myData } from "../src/mydata/export.ts";
import { DRAFT_STATE, lineOf, NOTICES, notKeptLine, VAULT_ANSWER, type Place } from "../src/mydata/lines.ts";
import { dayName } from "../src/mydata/pages.ts";
import { LOCKED_COLUMNS } from "../src/words/plan.ts";
import { api, befriend, group, signIn, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { multipart, MULTIPART } from "./helpers/multipart.ts";
import { unzip } from "./helpers/ooxml.ts";
import { seedSocial, seedSocialAgents, SOCIAL_ON } from "./helpers/social.ts";
import { loseKey } from "./helpers/unopened.ts";
import { listen } from "./helpers/ws.ts";

/**
 * 下载我的数据 (docs/design/2026-12-24-my-data.md): the zip holds what the app shows this person at that moment, and nothing of anybody
 * else. The same rows are written for a person and for somebody who shares a group with them, each with a word of its own, so every kind of
 * row is seen to be found when it is theirs and to be missing when it is not.
 */
const dir = mkdtempSync(path.join(tmpdir(), "af-mydata-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { app, db } = useApp({
  blobs: fsBlobStore(dir),
  env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000", CHAT_CHOICES: "on", ERRANDS: JSON.stringify({ enabled: true }), MEMORY: JSON.stringify({ learn: { self: "on" } }) },
  config: SOCIAL_ON,
  agentWorker: false,
});

const ZIP = "/api/me/data.zip";
type Files = Map<string, string>;
async function download(who: Actor): Promise<Files> {
  const res = await app.inject({ method: "GET", url: ZIP, headers: { cookie: who.cookie } });
  expect([res.statusCode, res.headers["content-type"]]).toEqual([200, "application/zip"]);
  return new Map([...unzip(res.rawPayload)].map(([name, bytes]) => [name, Buffer.from(bytes).toString("utf8")]));
}
const page = (files: Files, title: string): string => {
  const found = [...files].find(([name, text]) => name.startsWith("聊天/") && text.includes(`<title>${title}</title>`));
  if (!found) throw new Error(`no page called ${title}`);
  return found[1];
};
const data = (files: Files) => JSON.parse(files.get("data.json")!);

let n = 0;
const person = (name: string) => signUp(app, `${name}${++n}`);
/** A group has three people at least. */
const groupOf = async (creator: Actor, title: string, members: Actor[]) => group(app, creator, title, members.length > 1 ? members : [...members, await person("filler")]);
const say = async (who: Actor, conversation: string, text: string, over: object = {}): Promise<number> => {
  const res = await api(app, who, "POST", `/api/conversations/${conversation}/messages`, { text, clientTxn: `md-${++n}`, ...over });
  if (res.status !== 201) throw new Error(`say: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json.message.seq;
};
const upload = async (who: Actor, conversation: string, filename: string): Promise<string> => {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conversation}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "text/plain", data: "bytes" }]),
  });
  expect(res.statusCode).toBe(201);
  return JSON.parse(res.body).id;
};
const notice = (conversation: string, event: SystemEvent) =>
  db.tx(async (t) => {
    await lockConversation(t, conversation);
    return appendSystem(t, conversation, event);
  });
const id = async (sql: string, params: unknown[]): Promise<string> => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
/** A message of `sender` as a reply's run writes it. */
const wrote = async (conversation: string, sender: string, body: object): Promise<string> =>
  id(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', $3::jsonb from c returning id`,
    [conversation, sender, JSON.stringify(body)],
  );

/**
 * One row of every kind for `who`, in `room` where both of them are and in chats of their own. Every text says `<word>-<kind>`. `other` is
 * somebody both know. Returns the kinds the app shows `who`, and those it shows nobody.
 */
async function plant(who: Actor, other: Actor, room: string, word: string) {
  const w = (kind: string): string => `${word}-${kind}`;
  const agent = await mustCreateAgent(app, who, { name: w("agent"), persona: w("persona"), intro: w("intro"), field: w("field"), ownerAppellation: w("callsowner") });
  const own: string = agent.conversationId;
  await api(app, who, "POST", `/api/conversations/${room}/members`, { principalId: agent.id });

  const alone = await groupOf(who, w("title"), [other]);
  await say(who, alone, w("said"));
  const file = await upload(who, alone, `${w("file")}.txt`);
  await say(who, alone, "", { attachmentId: file });
  await say(who, own, w("toagent"));
  await wrote(own, agent.id, { text: w("answer"), reasoning: w("thinking") });

  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true), ($1, $3, false)", [who.id, w("vaultnote"), w("note")]);
  await db.query("insert into agent_notes (agent_id, text, vault) values ($1, $2, false)", [agent.id, w("agentnote")]);
  await db.query("insert into agent_hearsay (agent_id, conversation_id, speaker_id, speaker_name, text, said_at) values ($1, $2, $3, 'x', $4, now())", [agent.id, room, other.id, w("heard")]);
  const manner = await id("insert into agent_manners (agent_id, direction, text, form, active_since) values ($1, 'shorter', $2, 1, now()) returning id", [agent.id, w("manner")]);
  const line = await wrote(own, who.id, { text: w("mannerline") });
  await db.query("insert into agent_manner_lines (manner_id, message_id, score) values ($1, $2, 1)", [manner, line]);
  await db.query("insert into agent_appellations (agent_id, principal_id, appellation) values ($1, $2, $3)", [agent.id, other.id, w("appellation")]);
  await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, $3)", [who.id, other.id, w("remark")]);
  await db.query("insert into friend_requests (from_id, to_id, expires_at, note) values ($1, $2, now() + interval '1 day', $3)", [who.id, other.id, w("asking")]);
  await db.query("insert into tell_permits (owner_id, person_id, called, matter, words, created_at) values ($1, $2, 'x', $3, $4, now())", [who.id, other.id, w("matter"), w("permitwords")]);
  await db.query(
    `insert into agent_timers (agent_id, owner_id, conversation_id, n, rule, what, said, state, next_at) values ($1, $2, $3, 1, '{"repeat":"daily","time":"08:00"}', $4, $5, 'on', now() + interval '1 day')`,
    [agent.id, who.id, own, w("reminder"), w("remindersaid")],
  );
  await db.query("insert into agent_looks (agent_id, revision, state, full_key, card_key, description, description_source) values ($1, 1, 'private', 'full', 'card', $2, 'owner') on conflict (agent_id) do update set description = $2, description_source = 'owner'", [agent.id, w("look")]);
  await db.query("with p as (insert into providers (owner_id, name, base_url, key_cipher, key_last4) values ($1, $2, $3, '\\x00', $4) returning id) insert into provider_endpoints (provider_id, protocol) select id, 'openai_chat' from p", [who.id, w("provider"), `https://${w("address")}.example.test`, "9q7z"]);
  // Whispers where both read, and in their own chat.
  await db.query("insert into whispers (conversation_id, owner_id, agent_id, after_seq, kind, body, status) values ($1, $2, $3, 0, 'tools_off', $4, 'open')", [room, who.id, agent.id, JSON.stringify({ text: w("whisper"), actions: [] })]);

  const itself = "insert into agent_self_lines (agent_id, text, persona_version, message_ids, removed_at) values ($1, $2, 1, $3, $4)";
  await db.query(itself, [agent.id, w("ofitself"), [line], null]);
  await db.query(itself, [agent.id, w("ofitselfbyme"), [], null]);
  await db.query(itself, [agent.id, w("ofitselfout"), [line], new Date()]);

  const errand = await seedErrand(app, { a: who, b: other, state: "open", x: agent.id });
  await db.query("update errands set opening_text = $2 where id = $1", [errand.errand.id, w("opening")]);
  await notice(own, { event: "errand", actorId: agent.id, errandId: errand.errand.id });
  const digest = await id("insert into lesson_digests (agent_id, owner_id, week, items_total, text, delivered_at) values ($1, $2, current_date - 8, 1, $3, now()) returning id", [agent.id, who.id, w("week")]);
  await db.query(`insert into lesson_digest_items (digest_id, agent_note_id, version) select $1, n.id, ${exactTs("n.updated_at")} from agent_notes n where n.agent_id = $2 limit 1`, [digest, agent.id]);
  await notice(own, { event: "learned_week", actorId: agent.id, digestId: digest });
  const draft = randomUUID();
  const offered = await wrote(own, agent.id, { text: "改好了", proposalId: draft });
  await db.query("insert into persona_proposals (id, agent_id, message_id, base_persona_version, persona, intro) values ($1, $2, $3, 1, $4, $5)", [draft, agent.id, offered, w("draft"), w("draftintro")]);
  const change = await id("insert into memory_changes (owner_id, agent_id, conversation_id, status, ops) values ($1, $2, $3, 'applied', $4::jsonb) returning id", [
    who.id,
    agent.id,
    own,
    JSON.stringify([{ op: "add", kind: "self", noteId: agent.id, after: w("changeops") }]),
  ]);
  await notice(own, { event: "memory_changed", actorId: agent.id, changeId: change, lines: [`记住了：${w("changeline")}`], vaultLines: [false], pending: false, unlock: false, full: false, status: "applied" });

  // What the app shows nobody.
  await db.query("insert into conversation_summaries (conversation_id, agent_id, from_seq, upto_seq, text) values ($1, $2, 1, 1, $3)", [own, agent.id, w("summary")]);
  await db.query("insert into agent_reports (reporter_id, target_kind, agent_id, reason, note) values ($1, 'agent', $2, 'other', $3)", [who.id, errand.y, w("report")]);
  await db.query("insert into look_reports (reporter_id, agent_id, revision, note) values ($1, $2, 1, $3)", [who.id, errand.y, w("lookreport")]);
  await db.query("insert into balance_ledger (owner_id, delta_micro, reason, note) values ($1, 5000000, 'adjust', $2)", [who.id, w("ledger")]);
  await db.query("insert into mail_outbox (recipient, kind, subject, body) values ($1, 'test', $2, $3)", [who.email, w("subject"), w("mail")]);
  await db.query("insert into external_waiting_notices (owner_id, agent_id, conversation_id, text, pushed) values ($1, $2, $3, $4, true)", [who.id, agent.id, own, w("waiting")]);
  await db.query(
    "insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, state, model, price_version, reserved_micro, subject, closed_at) values ($1, $2, $3, 1, $1, 'void', 'm', 'v', 0, $4, now())",
    [who.id, agent.id, own, w("picture")],
  );
  await db.query("insert into errand_marks (key, record) values ($1, $2)", [`md:${w("key")}`, w("mark")]);
  await db.query("insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'initiator', 1, 'interim', $2)", [errand.errand.id, w("undelivered")]);

  return {
    agent,
    own,
    alone,
    errand,
    shown: [
      ..."agent persona intro field callsowner title said file toagent answer thinking vaultnote note agentnote heard manner mannerline appellation remark asking matter permitwords".split(" "),
      ..."reminder look provider whisper opening week draft draftintro changeline ofitself ofitselfbyme".split(" "),
    ].map(w),
    never: "remindersaid address changeops summary report lookreport ledger subject mail waiting picture key mark undelivered ofitselfout".split(" ").map(w),
  };
}

describe("what is in the zip", () => {
  it("one row of every kind, written for me and for another in my group: mine are there as far as the app shows them, not one of theirs is", async () => {
    const [me, stranger, friend] = [await person("mina"), await person("stranger"), await person("friend")];
    const room = await groupOf(me, "一起的群", [stranger, friend]);
    const mine = await plant(me, friend, room, "wode");
    const hers = await plant(stranger, friend, room, "tade");
    // Hers about me: her name for me, what her Agent heard me say, whom she lets me be told of.
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, 'tade-ofme')", [stranger.id, me.id]);
    await db.query("insert into agent_hearsay (agent_id, conversation_id, speaker_id, speaker_name, text, said_at) values ($1, $2, $3, 'x', 'tade-heardofme', now())", [hers.agent.id, room, me.id]);
    await db.query("insert into tell_permits (owner_id, person_id, called, matter, words, created_at) values ($1, $2, 'x', 'tade-mayknow', 'tade-saidso', now())", [stranger.id, me.id]);
    await say(stranger, room, "两个人都看得到的一句");

    const files = await download(me);
    const html = [...files].filter(([name]) => name.endsWith(".html")).map(([, text]) => text).join("\n");
    const json = files.get("data.json")!;
    const all = [...files.values()].join("\n");
    expect({ page: mine.shown.filter((x) => !html.includes(x)), data: mine.shown.filter((x) => !json.includes(x)) }).toEqual({ page: [], data: [] });
    expect(mine.never.filter((x) => all.includes(x))).toEqual([]);

    // Her Agent is in the group with us: its name is everybody's there. Nothing else of hers is.
    const seen = [...all.matchAll(/tade-[a-z]+/g)].map((m) => m[0]);
    expect([...new Set(seen)]).toEqual(["tade-agent"]);
    expect(all).toContain("两个人都看得到的一句");
    // And no address, no secret, no id of anybody.
    for (const x of [stranger.email, friend.email, stranger.password, me.password, "9q7z", stranger.id, friend.id, me.id, hers.agent.id, mine.agent.id, room]) expect([x, all.includes(x)]).toEqual([x, false]);
    expect(all).toContain(me.email);
    // She finds hers in her own.
    const ofHers = [...(await download(stranger)).values()].join("\n");
    expect(hers.shown.filter((x) => !ofHers.includes(x))).toEqual([]);
    expect([...new Set([...ofHers.matchAll(/wode-[a-z]+/g)].map((m) => m[0]))]).toEqual(["wode-agent"]);

    // The names of the files are ours, and every page is reached from the first.
    const names = [...files.keys()];
    for (const name of names) expect(name).toMatch(/^(打开我\.html|关于我的记忆\.html|Agent\/\d\d\.html|聊天\/\d{3}\.html|data\.json)$/);
    for (const name of names.filter((x) => /\//.test(x))) expect(files.get("打开我.html")).toContain(`href="${encodeURI(name)}"`);
    expect(names[0]).toBe("打开我.html");
  }, 120_000);

  it("a column that is locked from now on has to be planted here too, or named as shown to nobody", () => {
    const planted = `agents.persona agents.owner_appellation messages.body attachments.name conversations.title owner_notes.text agent_notes.text agent_manners.text lesson_digests.text memory_changes.ops
      conversation_summaries.text persona_proposals.persona persona_proposals.intro agent_appellations.appellation contact_remarks.remark tell_permits.called tell_permits.matter tell_permits.words agent_timers.what
      agent_timers.said agent_looks.description whispers.body image_generations.subject agent_hearsay.text agent_reports.note look_reports.note errands.opening_text errand_reports.text errand_marks.record
      external_waiting_notices.text mail_outbox.body mail_outbox.subject agent_self_lines.text friend_requests.note`.split(/\s+/);
    // Read by nobody through the app, or only as part of a row above.
    const parts = `agent_runs.errand_basis agent_runs.timed errand_extensions.held_text errand_extensions.held_cited attachments.made attachments.preview admin_operations.receipt mail_outbox.html conversation_summaries.items
      persona_proposals.field persona_proposals.appellation persona_proposals.about persona_proposals.kept_appellation persona_proposals.not_kept external_desk_jobs.command`.split(/\s+/);
    expect([...planted, ...parts].sort()).toEqual([...LOCKED_COLUMNS].sort());
  });

  it("a group I left is not there, as in the app; after I came back it begins with my coming back", async () => {
    const [me, host, third] = [await person("mina"), await person("host"), await person("third")];
    const room = await groupOf(host, "读书会", [me, third]);
    await say(host, room, "离开以前说的");
    expect((await api(app, me, "POST", `/api/conversations/${room}/leave`, { keepAgents: false })).status).toBeLessThan(300);
    await say(host, room, "不在的时候说的");
    let files = await download(me);
    expect([...files.values()].join("\n")).not.toMatch(/读书会|离开以前说的|不在的时候说的/);

    expect((await api(app, host, "POST", `/api/conversations/${room}/members`, { principalId: me.id })).status).toBe(201);
    await say(host, room, "回来以后说的");
    files = await download(me);
    const text = page(files, "读书会");
    expect(text).toContain("回来以后说的");
    expect([...files.values()].join("\n")).not.toMatch(/离开以前说的|不在的时候说的/);
  });

  it("a message that was taken back or removed is its line, wherever its words were quoted too", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    const room = await groupOf(me, "说过的话", [friend]);
    const back = await say(friend, room, "收回的原话");
    await say(me, room, "回复收回的", { replyToSeq: back });
    const gone = await say(friend, room, "被移除的原话");
    await say(me, room, "回复移除的", { replyToSeq: gone });
    expect((await api(app, friend, "POST", `/api/conversations/${room}/messages/${back}/recall`, {})).status).toBe(200);
    await db.query("update messages set body = '{\"removed\": true}' where conversation_id = $1 and seq = $2", [room, gone]);

    const files = await download(me);
    expect([...files.values()].join("\n")).not.toMatch(/收回的原话|被移除的原话/);
    const text = page(files, "说过的话");
    for (const words of [`${friend.handle}撤回了一条消息`, "引用的消息已撤回", "已被管理员移除", "回复收回的", "回复移除的"]) expect(text).toContain(words);
    expect(data(files).chats.find((c: { title: string }) => c.title === "说过的话").lines.filter((l: { kind: string }) => l.kind === "removed")).toHaveLength(2);
  });

  it("a file an operator took out of a message that stays is said where it stood, beside the words and the other files", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    const room = await groupOf(me, "发过的文件", [friend]);
    const seq = await say(friend, room, "三个文件");
    const file = (name: string) => ({ id: randomUUID(), name, size: 12, inline: false });
    const body = { text: "三个文件", caption: "三个文件", attachments: [file("第一个.txt"), { id: randomUUID(), inline: true, removed: true }, file("第三个.txt")] };
    await db.query("update messages set kind = 'file', body = $3::jsonb where conversation_id = $1 and seq = $2", [room, seq, JSON.stringify(body)]);

    const files = await download(me);
    const line = data(files).chats.find((c: { title: string }) => c.title === "发过的文件").lines.find((l: { n?: number }) => l.n === seq);
    expect(line).toMatchObject({ kind: "message", files: [{ name: "第一个.txt", size: 12 }, { removed: true }, { name: "第三个.txt", size: 12 }] });
    expect(page(files, "发过的文件")).toMatch(/三个文件[\s\S]*第一个\.txt[\s\S]*已被管理员移除[\s\S]*第三个\.txt/);
  });

  it("names and words shaped like paths and like HTML stay words", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    const room = await groupOf(me, "../../<script>alert(1)</script>", [friend]);
    await mustCreateAgent(app, me, { name: "..\\con<img src=x>", persona: "</dd><script>x</script>" });
    await say(friend, room, `</div><script>fetch("https://example.test")</script> <a href="javascript:x">点我</a> & "引号" 日本語 مرحبا 👩‍👩‍👧`);
    await say(friend, room, "", { attachmentId: await upload(friend, room, `..%2F<svg onload=x>.txt`) });
    const files = await download(me);
    for (const name of files.keys()) expect(name).toMatch(/^(打开我\.html|关于我的记忆\.html|Agent\/\d\d\.html|聊天\/\d{3}\.html|data\.json)$/);
    for (const [name, text] of files) {
      if (!name.endsWith(".html")) continue;
      expect(text).toContain(`http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'`);
      // Every tag in it is one of ours, and the only addresses are our own pages.
      expect([...new Set([...text.matchAll(/<([a-z0-9]+)/gi)].map((m) => m[1]!.toLowerCase()))].filter((t) => ["script", "img", "svg", "iframe", "object", "form", "link"].includes(t))).toEqual([]);
      for (const [, href] of text.matchAll(/(?:href|src)="([^"]*)"/g)) expect(decodeURI(href!)).toMatch(/^(\.\.\/)?(打开我\.html|关于我的记忆\.html|Agent\/\d\d\.html|聊天\/\d{3}\.html)$/);
    }
    const said = [...files.values()].join("\n");
    expect(said).toContain("&lt;script&gt;fetch(&quot;https://example.test&quot;)&lt;/script&gt;");
    expect(said).toContain("日本語 مرحبا 👩‍👩‍👧");
    expect(data(files).chats.find((c: { title: string }) => c.title.startsWith("../")).lines.some((l: { text: string }) => l.text.includes(`<a href="javascript:x">点我</a> & "引号"`))).toBe(true);
  });

  it("words that did not open read as the app says them, without the sign the service puts behind them", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    const room = await groupOf(me, "钥匙丢了", [friend]);
    const seq = await say(friend, room, "打不开的话");
    const found = await loseKey(db, "messages.body", "conversation_id = $1 and seq = $2", [room, seq], "{text}");
    try {
      const all = [...(await download(me)).values()].join("\n");
      expect(all).toContain("（这段内容打不开了）");
      expect(all).not.toMatch(/[\uFDD0-\uFDEF]/);
    } finally {
      await found();
    }
  });

  it("nobody signed in, nothing; a new person's is whole and says there is nothing yet", async () => {
    expect((await app.inject({ method: "GET", url: ZIP })).statusCode).toBe(401);
    expect((await api(app, null, "GET", "/api/me/data")).status).toBe(401);
    const me = await person("mina");
    expect((await api(app, me, "GET", "/api/me/data")).json).toEqual({ ok: true });
    const res = await app.inject({ method: "GET", url: ZIP, headers: { cookie: me.cookie } });
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-disposition"]).toContain(encodeURIComponent(`我的数据-${dayName(new Date(), "UTC").slice(0, 7)}`));
    const files = await download(me);
    expect([...files.keys()]).toEqual(["打开我.html", "关于我的记忆.html", "data.json"]);
    expect(files.get("关于我的记忆.html")).toContain("还没有记下什么。");
    expect(data(files)).toMatchObject({ me: { handle: me.handle, email: me.email }, chats: [], agents: [] });
  });
});

describe("each thing as the app shows it today", () => {
  /** Rows of a chat, written at once: `body` is SQL of `i`, 1 to `count`. */
  const many = (conversation: string, sender: string, count: number, kind: "text" | "system", body: string) =>
    db.query(
      `with c as (update conversations set seq = seq + $3::int where id = $1 returning seq - $3::int as base)
       insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.base + i, $2, $4, ${body} from c, generate_series(1, $3::int) i`,
      [conversation, sender, count, kind],
    );
  type Shown = { n?: number; at: string; kind: string; text: string; more?: Array<{ label: string; text: string }> };
  const chat = (files: Files, title: string): { members: Array<{ name: string }>; last: string | null; lines: Shown[]; gone?: true } => data(files).chats.find((c: { title: string }) => c.title === title);

  it("a suggestion for the notes that was put away is not there, one that ran out says so and no more, one that waits is whole", async () => {
    const me = await person("mina");
    const agent = await mustCreateAgent(app, me, { name: "小记" });
    const suggest = async (status: string | null, about: string) => {
      // (null: its record is gone, as it is a month after it was over.)
      const change =
        status === null
          ? randomUUID()
          : await id("insert into memory_changes (owner_id, agent_id, conversation_id, status, ops) values ($1, $2, $3, $4, $5::jsonb) returning id", [me.id, agent.id, agent.conversationId, status, JSON.stringify([{ op: "add", kind: "self", noteId: agent.id, after: about }])]);
      await notice(agent.conversationId, { event: "memory_changed", actorId: agent.id, changeId: change, lines: [`要记住：${about}`], vaultLines: [false], pending: true, unlock: false, full: false, status: "pending" });
    };
    await suggest("discarded", "不用记的事");
    await suggest(null, "很久以前的事");
    await suggest("pending", "等我点头的事");
    await suggest("undone", "撤回了的事");
    const files = await download(me);
    const all = [...files.values()].join("\n");
    expect(all).not.toMatch(/不用记的事|很久以前的事/);
    expect(all).toContain("要记住：等我点头的事");
    expect(all.match(/记忆的改动（已撤销）/g)).toHaveLength(2);
    expect(chat(files, "小记").lines.map((l) => l.text)).toEqual(["已过期", "记忆已更新", "记忆已更新"]);
  });

  it("a mention says the name of today, in the message and where it is quoted, and of somebody erased what the app calls them", async () => {
    const [me, friend, left] = [await person("mina"), await person("friend"), await person("left")];
    const room = await groupOf(me, "点名", [friend, left]);
    await say(left, room, "我在");
    const both = await say(me, room, `问 @${friend.handle} 和 @${left.handle} 一声`);
    await say(friend, room, "好", { replyToSeq: both });
    await db.query("update principals set display_name = '改过的名字' where id = $1", [friend.id]);
    await db.query("update principals set display_name = '已注销用户', erased_at = now() where id = $1", [left.id]);
    let files = await download(me);
    const now = "问 @改过的名字 和 @已注销用户 一声";
    expect(page(files, "点名").split(now)).toHaveLength(3);
    expect(files.get("data.json")!.split(now)).toHaveLength(3);
    expect(page(files, "点名")).not.toContain(`@${left.handle}`);
    // My own name for them is mine to read.
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '老同学')", [me.id, friend.id]);
    files = await download(me);
    expect(page(files, "点名")).toContain("问 @老同学 和 @已注销用户 一声");
  });

  it("a friend request nobody answered in time says so, as the app's list does", async () => {
    const [me, late, now] = [await person("asked"), await person("late"), await person("now")];
    for (const who of [late, now]) expect((await api(app, who, "POST", "/api/friend-requests", { handle: me.handle })).status).toBe(201);
    await db.query("update friend_requests set created_at = now() - interval '4 days', expires_at = now() - interval '1 day' where from_id = $1", [late.id]);
    const files = await download(me);
    expect(data(files).requests.received.map((r: { handle: string; lapsed?: boolean }) => [r.handle, r.lapsed ?? false])).toEqual([[now.handle, false], [late.handle, true]]);
    expect([...files.values()].join("\n").split("已过期").length - 1).toBe(1);
  });

  it("the sentence sent with a friend request is in the data of both, and in nobody else's", async () => {
    const [me, asker, other] = [await person("noted"), await person("asker"), await person("other")];
    const ask = (from: Actor, to: Actor, note?: string) => api(app, from, "POST", "/api/friend-requests", { handle: to.handle, ...(note ? { note } : {}) });
    expect((await ask(asker, me, "我是<b>小陈</b>，上次见过")).status).toBe(201);
    expect((await ask(me, other)).status).toBe(201);
    const [mine, theirs, neither] = [await download(me), await download(asker), await download(other)];
    expect(data(mine).requests.received).toMatchObject([{ handle: asker.handle, note: "我是<b>小陈</b>，上次见过" }]);
    expect("note" in data(mine).requests.sent[0]).toBe(false);
    expect(data(theirs).requests.sent).toMatchObject([{ handle: me.handle, note: "我是<b>小陈</b>，上次见过" }]);
    for (const files of [mine, theirs]) expect([...files.values()].join("\n")).toContain("我是&lt;b&gt;小陈&lt;/b&gt;，上次见过");
    expect([...neither.values()].join("\n")).not.toContain("上次见过");
  });

  it("who left and erased their account is called so from the first line on, also in what was written long before they said or did anything", async () => {
    const [me, friend, left] = [await person("mina"), await person("friend"), await person("left")];
    // (I came later: the line that names everybody of the beginning is not mine to read.)
    const room = await groupOf(friend, "很久以前", [left]);
    await befriend(app, friend, me);
    expect((await api(app, friend, "POST", `/api/conversations/${room}/members`, { principalId: me.id })).status).toBeLessThan(300);
    await say(me, room, `你好 @${left.handle}`);
    await many(room, friend.id, 600, "text", "jsonb_build_object('text', '第' || i || '句')");
    expect((await api(app, left, "POST", `/api/conversations/${room}/leave`, { keepAgents: false })).status).toBeLessThan(300);
    await many(room, friend.id, 200, "text", "jsonb_build_object('text', '后来第' || i || '句')");
    await db.query("update principals set display_name = '已注销用户', erased_at = now() where id = $1", [left.id]);
    const { lines } = chat(await download(me), "很久以前");
    expect(lines.map((l) => l.text)).toContain("你好 @已注销用户");
    expect(lines.filter((l) => l.text.includes(`@${left.handle}`))).toEqual([]);
  });

  it("and so in what a whisper found, though they are in no chat of mine any more", async () => {
    const [me, friend, left] = [await person("mina"), await person("friend"), await person("left")];
    const before = await groupOf(me, "从前", [friend, left]);
    const seq = await say(me, before, `行李交给 @${left.handle} 了`);
    expect((await api(app, left, "POST", `/api/conversations/${before}/leave`, { keepAgents: false })).status).toBeLessThan(300);
    const now = await groupOf(me, "如今", [friend]);
    const agent = await mustCreateAgent(app, me, { name: "找得到" });
    await api(app, me, "POST", `/api/conversations/${now}/members`, { principalId: agent.id });
    await db.query("insert into whispers (conversation_id, owner_id, agent_id, after_seq, kind, body, status) values ($1, $2, $3, 1, 'found_elsewhere', $4::jsonb, 'open')", [
      now,
      me.id,
      agent.id,
      JSON.stringify({ text: "在别处查到了", actions: ["tell", "dismiss"], detail: { hits: [{ conversationId: before, seq, at: 0 }] } }),
    ]);
    await db.query("update principals set display_name = '已注销用户', erased_at = now() where id = $1", [left.id]);
    const files = await download(me);
    expect(chat(files, "如今").lines.find((l) => l.kind === "whisper")!.more![0]!.text).toMatch(/\n行李交给 @已注销用户 了$/);
    expect(page(files, "如今")).not.toContain(left.handle);
  });

  it("when something was last said counts what the app shows of a chat, not a notice it hides", async () => {
    const me = await person("mina");
    const agent = await mustCreateAgent(app, me, { name: "安静的" });
    const putAway = async () => {
      const change = await id("insert into memory_changes (owner_id, agent_id, conversation_id, status, ops) values ($1, $2, $3, 'discarded', $4::jsonb) returning id", [me.id, agent.id, agent.conversationId, JSON.stringify([{ op: "add", kind: "self", noteId: agent.id, after: "x" }])]);
      await notice(agent.conversationId, { event: "memory_changed", actorId: agent.id, changeId: change, lines: ["要记住：x"], vaultLines: [false], pending: true, unlock: false, full: false, status: "pending" });
    };
    await putAway();
    expect(chat(await download(me), "安静的")).toMatchObject({ last: null, lines: [] });
    await wrote(agent.conversationId, agent.id, { text: "在的" });
    await putAway();
    const { last, lines } = chat(await download(me), "安静的");
    expect(lines.map((l) => [l.text, l.at])).toEqual([["在的", last]]);
  });

  it("and however many of those follow it", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    const [quiet, silent] = [await groupOf(me, "说过话的", [friend]), await groupOf(me, "只有提示的", [friend])];
    const seq = await say(friend, quiet, "最后一句");
    await db.query("delete from messages where conversation_id = $1", [silent]);
    for (const room of [quiet, silent]) await many(room, friend.id, 240, "system", `'{"event":"persona_fact","agentId":"00000000-0000-4000-8000-000000000000"}'::jsonb`);
    const files = await download(me);
    const { last, lines } = chat(files, "说过话的");
    expect([lines.at(-1)!.n, lines.at(-1)!.at]).toEqual([seq, last]);
    expect(chat(files, "只有提示的")).toMatchObject({ last: null, lines: [] });
  });

  it("what is passed on names nobody by my name for them, and who watches a chat of two Agents is there as in the app", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    const { s, x, y } = await seedErrand(app, { a: me, b: friend, state: "open" });
    await db.query("update principals set display_name = case id when $1 then '我家的' else '她家的' end where id in ($1, $2)", [x, y]);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '老同学')", [me.id, friend.id]);
    const text = `转告 @${friend.handle} 一声`;
    const mentions = [{ id: friend.id, start: 3, length: friend.handle.length + 1 }];
    await db.tx(async (t) => {
      await lockConversation(t, s!);
      await insertMessage(t, s!, y, "text", { text }, randomUUID(), { mentions, asksAgent: false });
    });
    const thread = data(await download(me)).chats.find((c: { kind: string }) => c.kind === "agents") as ReturnType<typeof chat>;
    expect(thread.lines.map((l) => l.text)).toContain(text);
    expect(thread.members.map((m) => m.name).sort()).toEqual(["我家的", "她家的", me.handle, "老同学"].sort());

    const says = (over: object, at: Partial<Place>) =>
      lineOf({ conversationId: "c", seq: 1, senderId: y, kind: "text", text, mentions, createdAt: new Date().toISOString(), ...over }, me.id, () => ({ name: "老同学" }), { own: false, agentGroup: false, social: true, groups: true, ...at })?.text;
    const called = "转告 @老同学 一声";
    // An errand's report; an errand's thread, but for my own words; in a person's thread the errand's messages alone.
    expect([says({ report: true }, { own: true }), says({}, { errand: "agent" }), says({ errandReplyOf: "e" }, { errand: "person" })]).toEqual([text, text, text]);
    expect([says({}, {}), says({ senderId: me.id }, { errand: "agent" }), says({}, { errand: "person" })]).toEqual([called, called, called]);
  });

  it("with Agent social switched off nothing is there that the app then hides", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    const mine = await mustCreateAgent(app, me, { name: "我的小助" });
    const hers = await mustCreateAgent(app, friend, { name: "她的小助" });
    await befriend(app, me, friend);
    await seedSocial(app, { owner: me, agentId: mine.id, visitor: friend });
    await seedSocial(app, { owner: friend, agentId: hers.id, visitor: me });
    const talk = await seedSocialAgents(app, { x: mine.id, y: hers.id });
    await db.query(
      `insert into agent_friendships (lo_id, hi_id, state, asked_by, asked_by_person, accepted_at, accepted_how, conversation_id)
       values (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid), 'live', $1, $3, now(), 'setting', $4)`,
      [mine.id, hers.id, me.id, talk.conversationId],
    );
    await notice(mine.conversationId, { event: "persona_fact", actorId: mine.id, agentId: mine.id, sentence: "住在海边", personaVersion: 1, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const shown = async () => {
      const files = await download(me);
      const d = data(files);
      const [a] = d.agents;
      return { chats: d.chats.map((c: { title: string }) => c.title).sort(), friends: a.friends.length, contacts: a.contacts.length, mayBeAdded: "mayBeAdded" in a.settings, card: [...files.values()].join("\n").includes("住在海边") };
    };
    // (The disclosure of such a chat stands over it in the app, never as a line of it.)
    expect([...(await download(me)).values()].join("\n")).not.toContain("能看到你们的对话，也可能插话");
    const withFriend = [friend.handle, "她的小助", "我的小助"];
    const on = await shown();
    expect(on).toMatchObject({ friends: 1, mayBeAdded: true, card: true });
    expect(on.contacts).toBeGreaterThan(0);
    expect(on.chats).toHaveLength(5);
    const config = app.deps.config as { social: { enabled: boolean } };
    const before = config.social;
    config.social = { enabled: false };
    try {
      // The chat I speak in myself stays in my list.
      expect(await shown()).toEqual({ chats: withFriend.sort(), friends: 0, contacts: 0, mayBeAdded: false, card: false });
    } finally {
      config.social = before;
    }
  });

  it("every whisper of a long chat is there once, after the message it followed", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    const room = await groupOf(me, "悄悄话很多", [friend]);
    const agent = await mustCreateAgent(app, me, { name: "小声" });
    await api(app, me, "POST", `/api/conversations/${room}/members`, { principalId: agent.id });
    await many(room, friend.id, 700, "text", "jsonb_build_object('text', '第' || i || '句')");
    await db.query(
      `insert into whispers (conversation_id, owner_id, agent_id, after_seq, kind, body, status, created_at, resolved_at)
       select $1, $2, $3, 1 + (i * 7) % 702, 'tools_off', jsonb_build_object('text', '悄悄话' || i || '#' || 1 + (i * 7) % 702, 'actions', '[]'::jsonb), 'expired', now() - interval '1 day' + i * interval '1 second', now()
         from generate_series(1, 1200) i`,
      [room, me.id, agent.id],
    );
    // More behind one message than are read at once, a microsecond apart: at the end of a page of messages, and at the end of the chat.
    await db.query(
      `insert into whispers (conversation_id, owner_id, agent_id, after_seq, kind, body, status, created_at, resolved_at)
       select $1, $2, $3, s, 'tools_off', jsonb_build_object('text', '一起来的' || i || '#' || s, 'actions', '[]'::jsonb), 'expired', now() - interval '1 day' + i * interval '1 microsecond', now()
         from generate_series(1, 350) i, unnest('{500,702}'::int[]) s`,
      [room, me.id, agent.id],
    );
    const { lines } = chat(await download(me), "悄悄话很多");
    const whispers = lines.filter((l) => l.kind === "whisper");
    expect([whispers.length, new Set(whispers.map((l) => l.text)).size]).toEqual([1900, 1900]);
    let at = 0;
    const astray = lines.filter((l) => (l.kind === "whisper" ? Number(l.text.split("#")[1]) !== at : ((at = l.n!), false)));
    expect(astray).toEqual([]);
  });

  it("a page of which the app shows nothing does not end the chat", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    const room = await groupOf(me, "中间很空", [friend]);
    // (Somebody else's cards: a client is sent none of them.)
    await many(room, friend.id, 1100, "system", `'{"event":"persona_fact","agentId":"00000000-0000-4000-8000-000000000000"}'::jsonb`);
    await say(friend, room, "空白以后说的");
    const files = await download(me);
    expect(page(files, "中间很空")).toContain("空白以后说的");
    expect(chat(files, "中间很空").lines.map((l) => l.text)).toContain("空白以后说的");
  });

  it("a note in the vault says whom it may be told, by the name I know them by", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    await befriend(app, me, friend);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '老同学')", [me.id, friend.id]);
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '只有我知道的', true)", [me.id]);
    const says = "标着“可以告诉”的，那个人来问时也会说。";
    expect((await download(me)).get("关于我的记忆.html")).not.toContain(says);
    await db.query(
      `with n as (insert into owner_notes (owner_id, text, vault) values ($1, '下周的行程', true) returning id, updated_at),
            p as (insert into tell_permits (owner_id, person_id, called, matter, words, created_at) values ($1, $2, 'x', '行程', '行程可以告诉她', clock_timestamp()) returning id)
       insert into permit_notes (permit_id, note_id, note_version, covers) select p.id, n.id, n.updated_at, true from p, n`,
      [me.id, friend.id],
    );
    const files = await download(me);
    const notes = data(files).notesAboutYou as Array<{ text: string; toldTo?: string[] }>;
    expect(Object.fromEntries(notes.map((x) => [x.text, x.toldTo]))).toEqual({ 下周的行程: ["老同学"], 只有我知道的: undefined });
    expect(files.get("关于我的记忆.html")!.split("可以告诉 老同学")).toHaveLength(2);
    expect(files.get("关于我的记忆.html")).toContain(says);
  });

  it("beside a note from the vault stands what I answered, and whom it was told", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    const { errand, x, y, own, s } = await seedErrand(app, { a: me, b: friend, state: "open" });
    await db.query("update principals set display_name = '小安' where id = $1", [y]);
    await db.query("update errands set revision = 1 where id = $1", [errand.id]);
    for (const [text, how] of [["还没问到的", "related"], ["下周三要去北京出差", "said"], ["住在三楼", "said"], ["怕狗", "unsaid"]] as const) {
      await db.query(
        `with n as (insert into owner_notes (owner_id, text, vault) values ($1, $2, true) returning id, updated_at)
         insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) select $3, $4, 'owner', n.id, ${exactTs("n.updated_at")}, true, $5 from n`,
        [me.id, text, errand.id, how === "said" ? 1 : 0, how],
      );
    }
    const run = await id(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_turn, errand_revision)
       values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'step', 1, 1) returning id`,
      [s, x, me.id, errand.id],
    );
    await db.query("update messages set client_txn = $2 where id = $1", [await wrote(s!, x, { text: "我主人下周三要去北京出差，周末再约。" }), run]);
    await notice(own, { event: "errand", actorId: x, errandId: errand.id });
    await notice(own, { event: "errand_vault", actorId: x, errandId: errand.id, revision: 0 });
    const card = data(await download(me)).chats.flatMap((c: { lines: Shown[] }) => c.lines).flatMap((l: Shown) => l.more ?? []).find((m: { label: string }) => m.label === "保险箱里的");
    expect(card.text.split("\n").sort()).toEqual(["住在三楼 · 这次已经发出，下次会用上。", "下周三要去北京出差 · 已告诉小安", "怕狗 · 这次不说", "还没问到的"].sort());
  });

  it("a persona that was taken says so, with the name that stayed and the notes that were not written", async () => {
    const me = await person("mina");
    const agent = await mustCreateAgent(app, me, { name: "换了人设的" });
    const propose = async (persona: string, status: string, kept: string | null, notKept: object[] | null) => {
      const draft = randomUUID();
      const said = await wrote(agent.conversationId, agent.id, { text: "想好了", proposalId: draft });
      await db.query(
        "insert into persona_proposals (id, agent_id, message_id, base_persona_version, persona, appellation, about, status, kept_appellation, not_kept) values ($1, $2, $3, 1, $4, '老板', $5::jsonb, $6, $7, $8::jsonb)",
        [draft, agent.id, said, persona, JSON.stringify(["喜欢爬山", "对花生过敏"]), status, kept, notKept && JSON.stringify(notKept)],
      );
    };
    await propose("温和", "superseded", null, null);
    await propose("爽快", "confirmed", "阿明", [{ text: "对花生过敏", why: "full" }]);
    const { lines } = chat(await download(me), "换了人设的");
    expect(lines.filter((l) => l.text === "想好了").map((l) => l.more)).toEqual([
      [
        { label: "人设草稿（已被新的提议取代）", text: "温和" },
        { label: "怎么称呼你", text: "老板" },
        { label: "关于你", text: "喜欢爬山\n对花生过敏" },
      ],
      [
        { label: "人设草稿（已采用）", text: "爽快" },
        { label: "怎么称呼你", text: "阿明\n保留了你在资料里设的称呼，没有改成「老板」。" },
        { label: "关于你", text: "喜欢爬山\n对花生过敏\n没有记下：「对花生过敏」（记忆已经记满了）" },
      ],
    ]);
  });

  it("what was not done, what was answered and what came of a draft are the web's words", async () => {
    const at = (file: string) => new URL(`../../web/src/${file}`, import.meta.url);
    const phrases = await import(at("data/memoryPhrases.js").href);
    for (const why of ["rule", "secret", "long", "full", "unsure", "failed", "untouched"] as const) {
      for (const text of ["一条", null]) expect(notKeptLine({ why, text }, "「关于我」")).toBe(phrases.notKeptLine({ why, text }, "「关于我」"));
    }
    const copy = await import(at("data/errandCopy.js").href);
    expect(VAULT_ANSWER).toEqual({ told: copy.vaultTold({ y: "" }), said: copy.VAULT_AFTER_SENT, unsaid: copy.VAULT_NOT_SAID });
    const card = readFileSync(at("pages/AgentChatBits.jsx"), "utf8");
    const states = card.slice(card.indexOf("const PROPOSAL_STATUS = {"), card.indexOf("};", card.indexOf("const PROPOSAL_STATUS = {")));
    expect(DRAFT_STATE).toEqual(Object.fromEntries([...states.matchAll(/(\w+): \["([^"]+)"/g)].map((m) => [m[1], m[2]])));
  });

  it("what one of us did about the other is told to me, as the page tells it", async () => {
    const [me, friend] = [await person("mina"), await person("friend")];
    const { conversationId } = await befriend(app, me, friend);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '老同学')", [me.id, friend.id]);
    for (const [who, method, path] of [[friend, "DELETE", `/api/friends/${me.id}`], [me, "PUT", `/api/blocks/${friend.id}`], [me, "DELETE", `/api/blocks/${friend.id}`]] as const) {
      expect((await api(app, who, method, path)).status).toBe(200);
    }
    await befriend(app, me, friend);
    const { lines } = chat(await download(me), "老同学");
    const told = lines.filter((l) => l.kind === "notice").map((l) => l.text);
    const { noticeText } = await import(new URL("../../web/src/data/viewmodel.js", import.meta.url).href);
    // (The page calls its reader "me".)
    const alias = (x: string) => (x === me.id ? "me" : x);
    const systems = (await api(app, me, "GET", `/api/conversations/${conversationId}/messages`)).json.messages.flatMap((m: { system?: { event: string; actorId: string; principalId: string } }) => (m.system ? [m.system] : []));
    expect(systems.map((s: { event: string }) => s.event)).toEqual(["friendship_ended", "blocked", "unblocked", "friendship_restored"]);
    const shown = systems.map((s: { actorId: string; principalId: string }) => noticeText({ ...s, actorId: alias(s.actorId), principalId: alias(s.principalId) }, "", (x: string) => (x === "me" ? "你" : "老同学")));
    // (My block and its lifting are no line of the chat: whom I blocked has a part of its own.)
    expect(shown.slice(1, 3)).toEqual([null, null]);
    expect(told).toEqual(shown.filter((x: string | null) => x !== null));
    expect(told[0]).toBe("老同学解除了与你的好友关系");
  });

  it("a notice is there only where the app shows it, and the list of them is the web's", () => {
    const web = readFileSync(new URL("../../web/src/data/viewmodel.js", import.meta.url), "utf8");
    const said = web.slice(web.indexOf("export function noticeText("), web.indexOf("\n}\n", web.indexOf("export function noticeText(")));
    const events = [...said.matchAll(/^ {4}case "([a-z_]+)":/gm)].map((m) => m[1]!);
    expect(events.length).toBeGreaterThan(20);
    // What the web shows and the file does not know, and the other way round.
    expect({ missing: events.filter((e) => !(e in NOTICES)), tooMany: Object.keys(NOTICES).filter((e) => !events.includes(e)) }).toEqual({ missing: [], tooMany: [] });

    const line = (event: string, at: Partial<Place> = {}, more: object = {}) =>
      lineOf({ conversationId: "c", seq: 1, senderId: null, kind: "system", text: "一句话", createdAt: new Date().toISOString(), system: { event, ...more } }, "me", () => undefined, { own: false, agentGroup: false, social: true, groups: true, ...at });
    for (const event of ["social_opened", "agents_befriended", "friend_line_withheld", "friend_chat_fused", "friend_paused", "friend_idle", "group_line_withheld", "errand", "blocked", "unblocked", "withheld", "one_of_tomorrow"]) expect([event, line(event)]).toEqual([event, null]);
    for (const [event, at, more] of [["group_renamed"], ["friend_paused", { agentGroup: true }], ["group_line_withheld", { own: true }], ["errand", { own: true }, { card: {} }], ["social_opened", {}, { external: { agentId: "x" } }]] as Array<[string, Partial<Place>?, object?]>)
      expect(line(event, at, more)).toMatchObject({ kind: "notice", text: "一句话" });
    expect(line("group_line_withheld", { own: true, groups: false })).toBeNull();
  });

  it("whoever only watches a group is not counted, and every vote is there", async () => {
    const people = [await person("host"), await person("ann"), await person("bea"), await person("cat"), await person("dan"), await person("eve")];
    const [host, watcher] = [people[0]!, await person("watcher")];
    const room = await groupOf(host, "投票的群", [...people.slice(1), watcher]);
    const agent = await mustCreateAgent(app, watcher, { name: "留下的" });
    await api(app, watcher, "POST", `/api/conversations/${room}/members`, { principalId: agent.id });
    expect((await api(app, watcher, "POST", `/api/conversations/${room}/leave`, { keepAgents: true })).status).toBeLessThan(300);
    await db.tx(async (t) => {
      await lockConversation(t, room);
      const poll = await insertMessage(t, room, agent.id, "text", { text: "大家来选吧", card: { mode: "vote", askedId: host.id, sourceSeq: 1, question: "哪天去", options: ["周六", "周日"] } }, randomUUID());
      await t.query("insert into message_cards (message_id, conversation_id, agent_id, asked_id, source_seq, kind, closes_at) values ($1, $2, $3, $4, 1, 'vote', now() + interval '1 day')", [poll.id, room, agent.id, host.id]);
      await t.query("insert into card_answers (message_id, person_id, options) select $1, x, '{0}' from unnest($2::uuid[]) x", [poll.id, people.map((p) => p.id)]);
    });
    const files = await download(host);
    expect(page(files, "投票的群")).toContain("7 个成员：");
    expect(chat(files, "投票的群").members.map((m) => m.name).sort()).toEqual([...people.map((p) => p.handle), "留下的"].sort());
    const votes = /周六（6 人：([^）]*)）/.exec(files.get("data.json")!)?.[1] ?? "";
    expect(votes.split("、").sort()).toEqual(people.map((p) => p.handle).sort());
  });
});

describe("the session is asked again", () => {
  /** The files of `me` straight from their maker, and a way to end the session between two of them. */
  async function made(me: Actor) {
    const sessionId = await id(`select s.id from "session" s join principals p on p.auth_user_id = s."userId" where p.id = $1`, [me.id]);
    return {
      files: myData(app.deps, { id: me.id, handle: me.handle, displayName: me.handle, avatarVersion: 0, email: me.email, sessionId }),
      end: () => db.query(`delete from "session" where id = $1`, [sessionId]),
    };
  }
  const whole = async (text: AsyncIterable<string>): Promise<string> => {
    let out = "";
    for await (const x of text) out += x;
    return out;
  };

  it("after everything was read, between the files that are no chats, and before the end", async () => {
    const me = await person("mina");
    await mustCreateAgent(app, me, { name: "小助" });
    const early = await made(me);
    const first = (await early.files.next()).value!;
    await early.end();
    await expect(whole(first.text)).rejects.toThrow();

    await signIn(app, me.email, me.password);
    const between = await made(me);
    await whole((await between.files.next()).value!.text);
    const second = (await between.files.next()).value!;
    await between.end();
    await expect(whole(second.text)).rejects.toThrow();

    // Somebody without a chat: nothing else asks for them.
    const alone = await person("alone");
    const last = await made(alone);
    for (;;) {
      const file = (await last.files.next()).value!;
      if (file.name !== "data.json") {
        await whole(file.text);
        continue;
      }
      const text = file.text[Symbol.asyncIterator]();
      expect((await text.next()).value).toContain('"chats":[');
      await last.end();
      await expect(text.next()).rejects.toThrow();
      break;
    }
  });
});

describe("while it is on its way", () => {
  /** A download over a real connection, of which only the first piece is taken. */
  async function begin(who: Actor) {
    const { port } = await listen(app);
    const agent = new http.Agent({ keepAlive: false });
    const req = http.get({ host: "127.0.0.1", port, path: ZIP, agent, headers: { cookie: who.cookie } });
    req.on("error", () => {});
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      req.once("response", resolve);
      req.once("error", reject);
    });
    res.on("error", () => {});
    return {
      status: res.statusCode,
      res,
      leave: () => {
        req.destroy();
        agent.destroy();
      },
    };
  }
  /** Chats too long for what the sockets between the two hold. */
  async function talker(name: string): Promise<{ me: Actor; room: string }> {
    const [me, friend] = [await person(name), await person("friend")];
    const room = await groupOf(me, "说个不停", [friend]);
    // (Words that do not shrink: what is packed must fill the connection.)
    await db.query(
      `with c as (update conversations set seq = seq + 6000 where id = $1 returning seq - 6000 as base)
       insert into messages (conversation_id, seq, sender_id, kind, body)
       select $1, c.base + i, $2, 'text', jsonb_build_object('text', (select string_agg(md5(random()::text || i || j), '') from generate_series(1, 40) j)) from c, generate_series(1, 6000) i`,
      [room, friend.id],
    );
    return { me, room };
  }
  const until = async (what: string, is: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 400; i++) {
      if (await is()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`never: ${what}`);
  };
  const busyConnections = async () => app.deps.db.pool.totalCount - app.deps.db.pool.idleCount;

  it("one at a time for a person and two for everybody, each refusal in its own word; a person who leaves half way frees the place and nothing goes on", async () => {
    const first = await talker("mina");
    const second = await talker("otto");
    const third = await person("third");
    const a = await begin(first.me);
    expect(a.status).toBe(200);
    await until("the first is under way", () => app.myData.inProgress(first.me.id) === 1);
    for (const url of ["/api/me/data", ZIP]) expect((await api(app, first.me, "GET", url)).json).toMatchObject({ error: "download_running" });
    expect((await api(app, first.me, "GET", "/api/me/data")).status).toBe(409);
    expect((await api(app, third, "GET", "/api/me/data")).status).toBe(200);
    const b = await begin(second.me);
    for (const url of ["/api/me/data", ZIP]) {
      const res = await api(app, third, "GET", url);
      expect([res.status, res.json.error]).toEqual([503, "busy"]);
    }
    // Nobody takes any more of either: no connection waits with them.
    await until("no connection is held", async () => (await busyConnections()) === 0);
    expect(app.myData.inProgress()).toBe(2);

    a.leave();
    await until("the first place is free", () => app.myData.inProgress(first.me.id) === 0);
    expect(app.myData.inProgress()).toBe(1);
    b.leave();
    await until("nothing is under way", () => app.myData.inProgress() === 0);
    await until("nothing is read any more", async () => (await busyConnections()) === 0);
    // The next one is whole.
    expect(page(await download(first.me), "说个不停").match(/class="m"/g)!.length).toBe(6000);
  }, 180_000);

  it("a session that ends meanwhile ends the download, and what came is no zip that opens", async () => {
    const { me } = await talker("mina");
    const d = await begin(me);
    const got: Buffer[] = [];
    await until("it is under way", () => app.myData.inProgress(me.id) === 1);
    await db.query(`delete from "session" where "userId" = (select auth_user_id from principals where id = $1)`, [me.id]);
    let whole = false;
    d.res.on("data", (c: Buffer) => got.push(c));
    d.res.on("end", () => (whole = d.res.complete));
    await until("it broke off", () => app.myData.inProgress(me.id) === 0 && d.res.closed);
    expect(whole).toBe(false);
    expect(() => unzip(Buffer.concat(got))).toThrow();
    d.leave();
  }, 180_000);

  it("a group I am taken out of meanwhile ends with a line that says so", async () => {
    const { me, room } = await talker("mina");
    // (A second one, whose turn has not come by then.)
    const quiet = await groupOf(me, "安静", [await person("quinn")]);
    await db.query("update messages set created_at = created_at - interval '1 day' where conversation_id = $1", [quiet]);
    const d = await begin(me);
    await until("it is under way", () => app.myData.inProgress(me.id) === 1);
    await db.query("update memberships m set left_seq = c.seq from conversations c where c.id = m.conversation_id and c.id = any($1::uuid[]) and m.principal_id = $2", [[room, quiet], me.id]);
    const got: Buffer[] = [];
    d.res.on("data", (c: Buffer) => got.push(c));
    await until("it ended", () => d.res.closed);
    const files: Files = new Map([...unzip(Buffer.concat(got))].map(([name, bytes]) => [name, Buffer.from(bytes).toString("utf8")]));
    expect(page(files, "说个不停")).toContain("你已经不在这个聊天里了，后面的没有写进来。");
    expect(data(files).chats[0].lines.length).toBeLessThan(6000);
    expect(page(files, "安静")).toContain("你已经不在这个聊天里了");
    expect(page(files, "安静")).not.toContain("还没有说过什么");
    // The data says it too, of these two and of no other.
    expect(data(files).chats.map((c: { title: string; gone?: true }) => [c.title, c.gone])).toEqual(expect.arrayContaining([["说个不停", true], ["安静", true]]));
    expect(data(files).chats.filter((c: { gone?: true }) => c.gone)).toHaveLength(2);
    d.leave();
  }, 180_000);
});
