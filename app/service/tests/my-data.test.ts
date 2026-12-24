import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { appendSystem } from "../src/conversations/system.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { exactTs } from "../src/memory/write.ts";
import type { SystemEvent } from "../src/messages/model.ts";
import { dayName } from "../src/mydata/pages.ts";
import { LOCKED_COLUMNS } from "../src/words/plan.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { multipart, MULTIPART } from "./helpers/multipart.ts";
import { unzip } from "./helpers/ooxml.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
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
  env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000", ERRANDS: JSON.stringify({ enabled: true }) },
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
  await db.query("insert into tell_permits (owner_id, person_id, called, matter, words, created_at) values ($1, $2, 'x', $3, $4, now())", [who.id, other.id, w("matter"), w("permitwords")]);
  await db.query(
    `insert into agent_timers (agent_id, owner_id, conversation_id, n, rule, what, said, state, next_at) values ($1, $2, $3, 1, '{"repeat":"daily","time":"08:00"}', $4, $5, 'on', now() + interval '1 day')`,
    [agent.id, who.id, own, w("reminder"), w("remindersaid")],
  );
  await db.query("insert into agent_looks (agent_id, revision, state, full_key, card_key, description, description_source) values ($1, 1, 'private', 'full', 'card', $2, 'owner') on conflict (agent_id) do update set description = $2, description_source = 'owner'", [agent.id, w("look")]);
  await db.query("with p as (insert into providers (owner_id, name, base_url, key_cipher, key_last4) values ($1, $2, $3, '\\x00', $4) returning id) insert into provider_endpoints (provider_id, protocol) select id, 'openai_chat' from p", [who.id, w("provider"), `https://${w("address")}.example.test`, "9q7z"]);
  // Whispers where both read, and in their own chat.
  await db.query("insert into whispers (conversation_id, owner_id, agent_id, after_seq, kind, body, status) values ($1, $2, $3, 0, 'tools_off', $4, 'open')", [room, who.id, agent.id, JSON.stringify({ text: w("whisper"), actions: [] })]);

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
      ..."agent persona intro field callsowner title said file toagent answer thinking vaultnote note agentnote heard manner mannerline appellation remark matter permitwords".split(" "),
      ..."reminder look provider whisper opening week draft draftintro changeline".split(" "),
    ].map(w),
    never: "remindersaid address changeops summary report lookreport ledger subject mail waiting picture key mark undelivered".split(" ").map(w),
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
      external_waiting_notices.text mail_outbox.body mail_outbox.subject`.split(/\s+/);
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
    d.leave();
  }, 180_000);
});
