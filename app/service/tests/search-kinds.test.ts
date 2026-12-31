import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Db, Tx } from "../src/db.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { insertMessage, type MessageBody, type StoredMessage } from "../src/messages/model.ts";
import { takeOutFiles } from "../src/messages/removed.ts";
import { searchConversation, type SearchDeps } from "../src/messages/search.ts";
import { createSearches } from "../src/messages/walk.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { wave } from "./helpers/audio.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { lockMessages, looks } from "./helpers/searches.ts";

/** Finding in one chat by what a message is and by who said it, alone and beside words (docs/design/2026-12-31-find-in-chat.md, How 1). */

const { blobs } = useProbeBlobs("af-kinds-");
const { app, db } = useApp({ blobs, env: { ...SITE_ENV, CHAT_CHOICES: "on", ATTACHMENTS_PER_MESSAGE: "10", RATE_LIMIT_SCALE: "1000" }, agentWorker: false });

const call = async (who: Actor, method: "POST" | "PATCH", url: string, body: unknown, status = 201) => {
  const r = await api(app, who, method, url, body);
  expect(r.status, `${url} ${JSON.stringify(r.json)}`).toBe(status);
  return r.json;
};
const say = async (who: Actor, conv: string, text: string): Promise<number> => (await call(who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: randomUUID() })).message.seq;
/** Sends `files` (a picture for a `.png`, a sound for a `.wav`, else text), and what is written beside them. */
async function send(who: Actor, conv: string, names: string[], text?: string): Promise<number> {
  const ids: string[] = [];
  for (const filename of names) {
    const data = filename.endsWith(".png") ? await plainPng(12, 8) : filename.endsWith(".wav") ? wave(1) : `${filename} ${randomUUID()}`;
    const r = await app.inject({
      method: "POST", url: `/api/conversations/${conv}/attachments`, headers: { cookie: who.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
    });
    expect(r.statusCode, r.body).toBe(201);
    ids.push(r.json().id);
  }
  const [route, given] = ids.length === 1 ? ["messages", { attachmentId: ids[0] }] : ["albums", { attachmentIds: ids }];
  return (await call(who, "POST", `/api/conversations/${conv}/${route}`, { ...given, ...(text === undefined ? {} : { text }), clientTxn: randomUUID() })).message.seq;
}
const forward = async (who: Actor, conv: string, from: string, seqs: number[], over: object = {}): Promise<number> =>
  (await call(who, "POST", `/api/conversations/${conv}/forwards`, { from, seqs, clientTxn: randomUUID(), ...over })).messages[0].seq;
/** A message as another part of the service stores it. */
const store = (conv: string, sender: string, body: MessageBody, kind: StoredMessage["kind"] = "text"): Promise<StoredMessage> =>
  db.tx(async (t) => {
    await lockConversation(t, conv);
    return insertMessage(t, conv, sender, kind, body, null);
  });
const ref = (name: string, inline: boolean) => ({ id: randomUUID(), name, size: 1, inline });

const ask = (who: Actor, conv: string, query: Record<string, string>) => api(app, who, "GET", `/api/conversations/${conv}/search?${new URLSearchParams({ limit: "50", ...query })}`);
/** What was found, newest first; the status where nothing may be. */
const found = async (who: Actor, conv: string, query: Record<string, string>): Promise<number[] | number> => {
  const r = await ask(who, conv, query);
  return r.status === 200 ? r.json.messages.map((m: { seq: number }) => m.seq) : r.status;
};

/** A group with one of every sort of message in it. bob was there from the first; carol came after `early`. */
async function everySort() {
  const [alice, bob, carol, dave] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol"), await signUp(app, "dave")];
  await befriend(app, alice, carol);
  const { conversationId: dm } = await befriend(app, bob, dave);
  const agent = (await mustCreateAgent(app, alice, { handle: "alice_bot", name: "小助手", model: { source: "site", id: "fast" }, persona: "简短地回答。" })) as { id: string };
  const g = await group(app, alice, "饭搭子", [bob, dave]);
  await call(alice, "POST", `/api/conversations/${g}/members`, { principalId: agent.id });
  const early = [await send(alice, g, ["先前.png"], "先前的 https://early.example/1"), await send(alice, g, ["先前.txt"])];
  await call(alice, "POST", `/api/conversations/${g}/members`, { principalId: carol.id });

  const s = {
    words: await say(alice, g, "周末去哪吃"),
    link: await say(alice, g, "去这家？ https://a.example/Menu?x=1，或者 example.org/two"),
    markdown: (await store(g, agent.id, { text: "也写作 example.org/first，见[菜单](https://menu.example/菜单)" })).seq,
    picture: await send(alice, g, ["门口.png"], "周末的门口"),
    file: await send(bob, g, ["菜单.txt"]),
    sound: await send(bob, g, ["录音.wav"]),
    album: await send(alice, g, ["一.png", "二.txt"], "都在 https://album.example/"),
    drawn: (await store(g, agent.id, { text: "画好了", attachment: ref("图片.webp", true) })).seq,
    written: (await store(g, agent.id, { text: "表格在这", attachment: ref("菜单.xlsx", false) })).seq,
    both: (await store(g, agent.id, { text: "", attachments: [ref("图片.webp", true), ref("说明.docx", false)] })).seq,
  };
  const outside = [await send(dave, dm, ["狗.png"], "我家的狗"), await say(dave, dm, "看 https://dog.example/1"), await send(dave, dm, ["狗.txt"])];
  const passed = { picture: await forward(bob, g, dm, [outside[0]!]), link: await forward(bob, g, dm, [outside[1]!]), file: await forward(bob, g, dm, [outside[2]!]) };
  const record = await forward(bob, g, dm, outside, { merged: true });
  // Taken back, removed, and one that is left without its picture or its words.
  for (const names of [["撤回.png"], ["撤回.txt"]]) {
    const seq = await send(alice, g, names, "撤回的 https://gone.example/");
    await call(alice, "POST", `/api/conversations/${g}/messages/${seq}/recall`, {}, 200);
  }
  await store(g, alice.id, { removed: true }).then((m) => db.query("update messages set removed_at = now() where id = $1", [m.id]));
  const takenOut = async (seq: number, name: string) => {
    const { id, body } = (await db.query<{ id: string; body: MessageBody }>("select id::text, body from messages where conversation_id = $1 and seq = $2", [g, seq])).rows[0]!;
    const gone = [body.attachment, ...(body.attachments ?? [])].find((f) => f?.name === name)!;
    expect(await db.tx((t) => takeOutFiles(t, id, [gone.id]))).toMatchObject({ seq });
    return seq;
  };
  const left = {
    words: await takenOut(await send(alice, g, ["坏.png"], "只剩这句"), "坏.png"),
    file: await takenOut(await send(alice, g, ["坏.png", "好.txt"]), "坏.png"),
  };
  await store(g, alice.id, { text: " \n", attachment: { id: randomUUID(), inline: true, removed: true } } as unknown as MessageBody);
  // A question with buttons, and the tap on it.
  const question = await store(g, agent.id, { text: "", card: { question: "哪家？", options: ["典雅", "素朴"], askedId: bob.id, sourceSeq: s.words } });
  await db.query(
    "insert into message_cards (message_id, conversation_id, agent_id, asked_id, source_seq, kind, closes_at) values ($1, $2, $3, $4, $5, 'choices', now() + interval '1 day')",
    [question.id, g, agent.id, bob.id, s.words],
  );
  const tap = (await call(bob, "POST", `/api/conversations/${g}/messages/${question.seq}/card`, { option: 1, clientTxn: randomUUID() })).message.seq as number;
  await call(alice, "PATCH", `/api/conversations/${g}`, { title: "https://title.example" }, 200);
  return { alice, bob, carol, dave, agent, g, dm, early, s, passed, record, left, asked: question.seq, tap };
}
/** The answers on words that lie open, and on the very same words locked. */
async function eitherWay(look: () => Promise<void>): Promise<void> {
  await look();
  await lockMessages(db);
  await look();
}
const newestFirst = (...seqs: number[]): number[] => [...seqs].sort((a, b) => b - a);

describe("what a message is", () => {
  it("a picture, a file, a link: a person's, an Agent's and what was passed on alone; no record, nothing taken back, removed or taken out, nothing from before joining", async () => {
    const { alice, bob, carol, g, early, s, passed, left } = await everySort();
    await eitherWay(async () => {
      const [pictures, files, links] = [[s.picture, s.album, s.drawn, s.both, passed.picture], [s.file, s.sound, s.album, s.written, s.both, passed.file, left.file], [s.link, s.markdown, s.album, passed.link]];
      expect(await found(carol, g, { kind: "picture" })).toEqual(newestFirst(...pictures));
      expect(await found(carol, g, { kind: "file" })).toEqual(newestFirst(...files));
      expect(await found(carol, g, { kind: "link" })).toEqual(newestFirst(...links));
      expect(await found(bob, g, { kind: "picture" })).toEqual(newestFirst(...pictures, early[0]!));
      expect(await found(alice, g, { kind: "file" })).toEqual(newestFirst(...files, early[1]!));
      expect(await found(alice, g, { kind: "link" })).toEqual(newestFirst(...links, early[0]!));
    });
  });

  it("with a link comes the first address of each hit, as it is written; with nothing else is there such a list", async () => {
    const { carol, g, s, passed } = await everySort();
    await eitherWay(async () => {
      expect((await ask(carol, g, { kind: "link" })).json.links).toEqual({
        [s.link]: "https://a.example/Menu?x=1", [s.markdown]: "example.org/first", [s.album]: "https://album.example/", [passed.link]: "https://dog.example/1",
      });
      expect((await ask(carol, g, { kind: "link", q: "这家" })).json.links).toEqual({ [s.link]: "https://a.example/Menu?x=1" });
      expect((await ask(carol, g, { kind: "link", q: "nothing" })).json).toMatchObject({ messages: [], links: {} });
      for (const query of [{ q: "https" }, { kind: "picture" }, { q: "https", kind: "file" }] as Array<Record<string, string>>) expect((await ask(carol, g, query)).json).not.toHaveProperty("links");
    });
  });
});

describe("who said it", () => {
  it("everything of theirs that says something: a forward is its forwarder's, a tap whoever tapped's; no notice, nothing taken back or removed", async () => {
    const { alice, bob, carol, dave, agent, g, s, passed, record, left, asked, tap } = await everySort();
    await eitherWay(async () => {
      expect(await found(carol, g, { from: alice.id })).toEqual(newestFirst(s.words, s.link, s.picture, s.album, left.words, left.file));
      expect(await found(carol, g, { from: bob.id.toUpperCase() })).toEqual(newestFirst(s.file, s.sound, ...Object.values(passed), record, tap));
      expect(await found(carol, g, { from: agent.id })).toEqual(newestFirst(s.markdown, s.drawn, s.written, s.both, asked));
      // (His words are in it twice, passed on: they are bob's here.)
      expect(await found(carol, g, { from: dave.id })).toEqual([]);
      expect(await found(carol, g, { from: carol.id })).toEqual([]);
      expect(await found(carol, g, { from: randomUUID() })).toEqual([]);
    });
  });

  it("a tap on a question from before the reader came says nothing to them, and is not found", async () => {
    const { alice, bob, g, tap } = await everySort();
    const erin = await signUp(app, "erin");
    await befriend(app, alice, erin);
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', $3)", [g, erin.id, tap - 1]);
    const mine = await say(bob, g, "后来的");
    await eitherWay(async () => {
      expect(await found(erin, g, { from: bob.id })).toEqual([mine]);
      expect(await found(alice, g, { from: bob.id })).toEqual(expect.arrayContaining([mine, tap]));
    });
  });
});

describe("together", () => {
  it("words, a member and one of the three narrow each other", async () => {
    const { alice, bob, agent, carol, g, s, passed, record } = await everySort();
    await eitherWay(async () => {
      for (const [query, seqs] of [
        [{ q: "菜单" }, [s.markdown, s.file, s.written]],
        [{ q: "菜单", kind: "file" }, [s.file, s.written]],
        [{ q: "菜单", kind: "file", from: agent.id }, [s.written]],
        [{ q: "菜单", from: bob.id }, [s.file]],
        [{ q: "周末" }, [s.words, s.picture]],
        [{ q: "周末", kind: "picture" }, [s.picture]],
        [{ q: "周末", kind: "link" }, []],
        [{ q: "狗", kind: "picture" }, [passed.picture]],
        [{ q: "狗" }, [passed.picture, passed.file, record]],
        [{ q: "dog", from: bob.id }, [passed.link, record]],
        [{ kind: "picture", from: agent.id }, [s.drawn, s.both]],
        [{ kind: "file", from: bob.id }, [s.file, s.sound, passed.file]],
        [{ kind: "link", from: alice.id }, [s.link, s.album]],
        [{ kind: "picture", from: carol.id }, []],
        [{ q: "撤回" }, []],
      ] as Array<[Record<string, string>, number[]]>) {
        expect([query, await found(carol, g, query)]).toEqual([query, newestFirst(...seqs)]);
      }
    });
  });

  it("an empty box is none; one of the three is needed, each as it has to be; and whoever is not there finds no chat", async () => {
    const { bob, dave, g, dm, s, passed } = await everySort();
    const outsider = await signUp(app, "outsider");
    for (const q of ["", "  ", "\u3000"]) expect(await found(bob, g, { q, kind: "link", from: bob.id })).toEqual([passed.link]);
    for (const query of [{}, { q: "" }, { q: " " }, { kind: "video" }, { kind: "" }, { q: "a", kind: "photo" }, { from: "bob" }, { from: "" }, { q: "a", from: "x" }, { q: "a\u0000", kind: "link" }, { q: "x".repeat(101), kind: "link" }] as Array<Record<string, string>>) {
      expect([query, await found(bob, g, query)]).toEqual([query, 400]);
    }
    expect((await api(app, bob, "GET", `/api/conversations/${g}/search?kind=link&kind=file`)).status).toBe(400);
    for (const query of [{ kind: "picture" }, { from: bob.id }, { kind: "link", from: bob.id }] as Array<Record<string, string>>) expect([await found(outsider, g, query), await found(outsider, dm, query)]).toEqual([404, 404]);
    expect((await api(app, null, "GET", `/api/conversations/${g}/search?kind=link`)).status).toBe(401);
    // Over all chats there are words alone.
    expect((await api(app, dave, "GET", "/api/search?kind=picture")).status).toBe(400);
    expect((await api(app, bob, "GET", `/api/search?q=${encodeURIComponent("周末")}&kind=picture&from=${bob.id}`)).json.messages.map((m: { seq: number }) => m.seq)).toEqual([s.picture, s.words]);
  });
});

describe("the way back", () => {
  /** `n` lines of alice's in a chat with bob, a picture every tenth. */
  async function long(n: number) {
    const [alice, bob] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, alice, bob);
    const pictures: number[] = [];
    for (let i = 0; i < n; i++) {
      const picture = i % 10 === 0;
      const { seq } = await store(dm, i % 2 === 0 ? alice.id : bob.id, picture ? { text: "", attachment: ref(`${i}.png`, true) } : { text: `line ${i} example.org/${i}` }, picture ? "file" : "text");
      if (picture) pictures.unshift(seq);
    }
    return { alice, bob, dm, pictures };
  }

  it("goes over more than a batch, says how far it looked, and going on finds each once", async () => {
    const { alice, bob, dm, pictures } = await long(60);
    const deps: SearchDeps = { ...app.deps, searches: createSearches({ lookMs: 0, batch: 7 }) };
    for (const [o, all] of [[{ kind: "picture" }, pictures], [{ kind: "picture", from: alice.id }, pictures], [{ kind: "picture", from: bob.id }, []]] as Array<[{ kind: "picture"; from?: string }, number[]]>) {
      const seqs: number[] = [];
      let before: number | undefined;
      let answers = 0;
      do {
        const page = (await searchConversation(deps, bob.id, dm, { ...o, limit: 2, before }, app.deps.config))!;
        expect(page.lookedTo === null).toBe(page.nextBefore === null);
        seqs.push(...page.messages.map((m) => m.seq));
        before = page.nextBefore ?? undefined;
        answers++;
      } while (before !== undefined);
      expect(seqs).toEqual(all);
      expect(answers).toBeGreaterThan(5);
    }
    // Looked at to the beginning in one go, a page at a time.
    const first = await ask(alice, dm, { kind: "picture", limit: "4" });
    expect(first.json.messages.map((m: { seq: number }) => m.seq)).toEqual(pictures.slice(0, 4));
    expect(await found(alice, dm, { kind: "picture", limit: "4", before: String(first.json.nextBefore) })).toEqual(pictures.slice(4));
  });

  it("opens words only where words are looked at: for a picture, a file and a member none is read on the way", async () => {
    const { alice, bob, dm } = await long(20);
    const read: Array<{ said: string | null; files: string | null }> = [];
    const watched = { ...db, tx: <T>(fn: (t: Tx) => Promise<T>) => db.tx((t) => fn({ query: async (sql: string, params?: unknown[]) => {
      const r = await t.query(sql, params);
      if (looks(sql)) read.push(...(r.rows as typeof read));
      return r;
    } } as unknown as Tx)) } as Db;
    const words = async (o: { q?: string; kind?: "picture" | "file" | "link"; from?: string }) => {
      read.length = 0;
      await searchConversation({ ...app.deps, db: watched }, bob.id, dm, { ...o, limit: 50 }, app.deps.config);
      expect(read.length).toBeGreaterThanOrEqual(20);
      return read.filter((r) => r.said !== null || r.files !== null).length;
    };
    expect([await words({ kind: "picture" }), await words({ kind: "file" }), await words({ from: alice.id }), await words({ kind: "picture", from: alice.id })]).toEqual([0, 0, 0, 0]);
    // Of the messages that may be found, and of no other.
    expect([await words({ kind: "link" }), await words({ kind: "link", from: bob.id }), await words({ q: "line", kind: "picture" }), await words({ q: "line", from: bob.id })]).toEqual([20, 10, 2, 10]);
  });

  it("a message taken back between the looking and the showing is not shown, though no word was asked for", async () => {
    const { bob, dm, pictures } = await long(20);
    const searches = createSearches();
    const deps: SearchDeps = { ...app.deps, searches: { ...searches, turn: async (who, work) => {
      const looked = await searches.turn(who, work);
      await db.query(`update messages set body = '{"removed":true}', kind = 'text', removed_at = now() where conversation_id = $1 and seq = $2`, [dm, pictures[0]]);
      return looked;
    } } };
    expect((await searchConversation(deps, bob.id, dm, { kind: "picture", limit: 50 }, app.deps.config))!.messages.map((m) => m.seq)).toEqual(pictures.slice(1));
  });
});
