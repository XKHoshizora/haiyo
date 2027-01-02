import { describe, expect, it } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import { insertMessage, type MessageBody } from "../src/messages/model.ts";
import { decodeSearchCursor, searchAll, searchConversation, searchRows, type SearchDeps, type SearchRowsOptions } from "../src/messages/search.ts";
import { createSearches } from "../src/messages/walk.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { lockMessages } from "./helpers/searches.ts";
import { SOCIAL_ON, seedSocial } from "./helpers/social.ts";

/**
 * What a search may find, limit by limit, on words that lie open and again on the same words locked (src/words/): the same both times.
 * (What a question with buttons and a tap on one say: tests/choices.test.ts, locked too.)
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });

let txn = 0;
const say = async (who: Actor, conv: string, text: string, extra: object = {}): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `sl${++txn}`, ...extra });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq;
};
/** A message as another part of the service stores it. */
const store = (conv: string, sender: string, body: MessageBody, kind: "text" | "file" = "text"): Promise<number> =>
  db.tx(async (t) => {
    await lockConversation(t, conv);
    return (await insertMessage(t, conv, sender, kind, body, null)).seq;
  });
const here = async (who: Actor, conv: string, q: string) => {
  const r = await api(app, who, "GET", `/api/conversations/${conv}/search?q=${encodeURIComponent(q)}`);
  return r.status === 200 ? r.json.messages.map((m: { seq: number }) => m.seq) : r.status;
};
const everywhere = async (who: Actor, q: string) =>
  (await api(app, who, "GET", `/api/search?q=${encodeURIComponent(q)}`)).json.messages.map((m: { conversationId: string; seq: number }) => [m.conversationId, m.seq]);

/** The answers while the words lie open; and that they are the very same once every word is locked, when none can be read where it lies. */
async function eitherWay(word: string, ask: () => Promise<unknown>): Promise<unknown> {
  const open = await ask();
  await lockMessages(db);
  expect((await db.query("select 1 from messages where strpos(lower(body::text), lower($1)) > 0", [word])).rowCount).toBe(0);
  expect(await ask()).toEqual(open);
  return open;
}

describe("what a person may find", () => {
  it("a text, a caption and every file's name, in any case, each sign as itself; nothing else of a body", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const file = (n: number, name: string) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, name, size: 1, inline: false });
    const text = await say(a, dm, "Lunch at 12:30, 100% sure\nＡＢＣ snake_case");
    const album = await store(dm, a.id, { text: "看看这些", attachments: [file(1, "one.txt"), file(2, "Lunch-菜单.pdf")] }, "file");
    const one = await store(dm, a.id, { text: "", attachment: file(3, "lunch.png") }, "file");
    await store(dm, a.id, { text: "别的", reasoning: "lunch", queries: ["lunch"], toolCalls: [{ name: "search_messages", round: 1, outcome: "ok", input: { query: "lunch" } }] } as MessageBody);
    await eitherWay("lunch", async () => {
      for (const q of ["lunch", "LUNCH"]) expect([q, await here(b, dm, q), await everywhere(b, q)]).toEqual([q, [one, album, text], [one, album, text].map((seq) => [dm, seq])]);
      for (const q of ["菜单", "12:30, 100%", "% SURE", "ａｂｃ", "e_c", "看看这"]) expect([q, await here(b, dm, q)]).toEqual([q, [["菜单", "看看这"].includes(q) ? album : text]]);
      // (Not across the end of a line, nor from one file's name into the next.)
      for (const q of ["100%sure", "lunch%", "snakeXcase", "sure ＡＢＣ", "txtLunch", "1.txtLunch", "abc"]) expect([q, await here(b, dm, q)]).toEqual([q, []]);
    });
  });

  it("stays: nothing from before joining, nothing said while away, nothing of a chat left or never entered", async () => {
    const [a, b, c, d] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol"), await signUp(app, "dave")];
    for (const who of [b, c, d]) await befriend(app, a, who);
    const members = (conv: string, who: Actor, add: boolean) =>
      add ? api(app, a, "POST", `/api/conversations/${conv}/members`, { principalId: who.id }) : api(app, a, "DELETE", `/api/conversations/${conv}/members/${who.id}`);
    const g = await group(app, a, "one", [b, d]);
    const early = await say(a, g, "needle early");
    expect((await members(g, c, true)).status).toBe(201);
    const both = await say(a, g, "needle both");
    expect((await members(g, c, false)).status).toBeLessThan(300);
    const away = await say(a, g, "needle away");
    const left = await group(app, a, "two", [b, c]);
    const before = await say(c, left, "needle left");
    await eitherWay("needle", async () => {
      expect([await here(b, g, "needle"), await here(c, g, "needle"), await everywhere(c, "needle")]).toEqual([[away, both, early], 404, [[left, before]]]);
      expect(await here(d, left, "needle")).toBe(404);
      expect(await everywhere(d, "needle")).toEqual([away, both, early].map((seq) => [g, seq]));
    });
    expect((await members(g, c, true)).status).toBe(201);
    expect((await members(left, c, false)).status).toBeLessThan(300);
    const back = await say(a, g, "needle back");
    await eitherWay("needle", async () => {
      expect([await here(c, g, "needle"), await everywhere(c, "needle"), await here(c, left, "needle")]).toEqual([[back], [[g, back]], 404]);
    });
  });

  it("a message its writer took back is gone, a system notice is never found, and a quote is found neither by its words nor shown to who may not see it", async () => {
    const [a, b, c] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol")];
    await befriend(app, a, c);
    const g = await group(app, a, "needle club", [b, await signUp(app, "dave")]);
    const said = await say(a, g, "needle said");
    const back = await say(a, g, "needle taken back");
    expect((await api(app, a, "POST", `/api/conversations/${g}/messages/${back}/recall`, {})).status).toBe(200);
    expect((await api(app, a, "POST", `/api/conversations/${g}/members`, { principalId: c.id })).status).toBe(201);
    await say(b, g, "quoting it", { replyToSeq: said });
    const quotes = await say(b, g, "a needle of my own", { replyToSeq: said });
    const last = await api(app, b, "GET", `/api/conversations/${g}/messages`);
    expect(last.json.messages.filter((m: { kind: string; text: string }) => m.kind === "system" && m.text.includes("needle")).length).toBeGreaterThan(0);
    await eitherWay("needle", async () => {
      expect([await here(b, g, "needle"), await here(c, g, "needle"), await everywhere(c, "needle")]).toEqual([[quotes, said], [quotes], [[g, quotes]]]);
      const quoted = async (who: Actor) => (await api(app, who, "GET", `/api/conversations/${g}/search?q=own`)).json.messages[0].replyTo;
      expect([await quoted(b), await quoted(c)]).toMatchObject([{ seq: said, visible: true, text: "needle said" }, { seq: said, visible: false }]);
      expect(await quoted(c)).not.toHaveProperty("text");
    });
  });

  it("stopped before the beginning, it says how far it has looked, and going on from there comes to the same as looking once", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const g = await group(app, a, "club", [b, await signUp(app, "carol")]);
    for (let i = 0; i < 40; i++) await say(a, i % 3 === 0 ? g : dm, i % 7 === 0 ? `needle ${i}` : `other ${i}`);
    const at = new Map((await db.query<{ k: string; at: Date }>("select conversation_id || '#' || seq as k, created_at as at from messages")).rows.map((r) => [r.k, r.at.toISOString()]));
    const once = await searchAll(app.deps, b.id, { q: "needle", limit: 50 }, app.deps.config);
    expect([once.messages.length, once.nextBefore, once.lookedTo]).toEqual([6, null, null]);
    const deps: SearchDeps = { ...app.deps, searches: createSearches({ lookMs: 0, batch: 5 }) };
    await eitherWay("needle", async () => {
      const found: Array<string | undefined> = [];
      let before: ReturnType<typeof decodeSearchCursor> = null;
      let answers = 0;
      do {
        const page = await searchAll(deps, b.id, { q: "needle", limit: 2, ...(before ? { before } : {}) }, app.deps.config);
        found.push(...page.messages.map((m) => m.text));
        before = page.nextBefore === null ? null : decodeSearchCursor(page.nextBefore);
        expect(page.lookedTo).toBe(before && at.get(`${before.conversationId}#${before.seq}`));
        answers++;
      } while (before);
      expect(found).toEqual(once.messages.map((m) => m.text));
      expect(answers).toBeGreaterThan(5);
      // One chat, by its numbers.
      const seqs: number[] = [];
      let below: number | undefined;
      do {
        const page = (await searchConversation(deps, b.id, dm, { q: "needle", limit: 2, before: below }, app.deps.config))!;
        seqs.push(...page.messages.map((m) => m.seq));
        expect(page.lookedTo).toBe(page.nextBefore && at.get(`${dm}#${page.nextBefore}`));
        below = page.nextBefore ?? undefined;
      } while (below !== undefined);
      expect(seqs).toEqual(await here(b, dm, "needle"));
      expect(seqs).toHaveLength(4);
    });
  });

  it("the first answer of a search comes soon, however far back the word is; only the first", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const seq = await say(a, dm, "needle");
    for (let i = 0; i < 20; i++) await say(a, dm, `other ${i}`);
    const deps: SearchDeps = { ...app.deps, searches: createSearches({ firstLookMs: 0, batch: 5 }) };
    const o = { q: "needle", limit: 5 };
    const first = (await searchConversation(deps, b.id, dm, o, app.deps.config))!;
    expect([first.messages, first.nextBefore]).toEqual([[], seq + 16]);
    const rest = (await searchConversation(deps, b.id, dm, { ...o, before: first.nextBefore! }, app.deps.config))!;
    expect([rest.messages.map((m) => m.seq), rest.nextBefore]).toEqual([[seq], null]);
    const firstOfAll = await searchAll(deps, b.id, o, app.deps.config);
    expect([firstOfAll.messages, firstOfAll.nextBefore === null]).toEqual([[], false]);
    const restOfAll = await searchAll(deps, b.id, { ...o, before: decodeSearchCursor(firstOfAll.nextBefore!)! }, app.deps.config);
    expect([restOfAll.messages.map((m) => m.seq), restOfAll.nextBefore]).toEqual([[seq], null]);
  });

  it("words changed between the looking and the showing are not shown", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const seq = await say(a, dm, "needle");
    const stays = await say(a, dm, "needle too");
    // (The first batch is read; before what it found is, the message is taken back.)
    const searches = createSearches();
    const deps: SearchDeps = {
      ...app.deps,
      searches: { ...searches, turn: async (who, work) => {
        const looked = await searches.turn(who, work);
        await db.query(`update messages set body = '{"removed":true}', removed_at = now() where conversation_id = $1 and seq = $2`, [dm, seq]);
        return looked;
      } },
    };
    expect((await searchConversation(deps, b.id, dm, { q: "needle", limit: 5 }, app.deps.config))!.messages.map((m) => m.seq)).toEqual([stays]);
  });
});

describe("what an Agent may find", () => {
  /** An Agent with its own conversation, a group of its owner's and another's, and a visitor's room: a needle of everybody's in each. */
  async function places() {
    const [owner, mia, visitor] = [await signUp(app, "olive"), await signUp(app, "mia"), await signUp(app, "vic")];
    const agent = (await mustCreateAgent(app, owner, { handle: "olive_bot", name: "小助手", model: { source: "site", id: "fast" }, persona: "简短地回答。" })) as { id: string; conversationId: string };
    const g = await group(app, owner, "饭搭子", [mia, await signUp(app, "ned")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const { conversationId: room } = await seedSocial(app, { owner, agentId: agent.id, visitor });
    return { owner, mia, visitor, agent, own: agent.conversationId, g, room };
  }
  const base = (conversationIds: string[]): SearchRowsOptions => ({ conversationIds, term: "needle", from: null, before: null, after: null, timeZone: "UTC", window: null, limit: 50 });

  it("only the places asked for, and in the group of its reply only after the asker's line and up to what it had heard", async () => {
    const w = await places();
    const own = await say(w.owner, w.own, "needle at home");
    const inGroup = [await say(w.owner, w.g, "needle one"), await say(w.mia, w.g, "needle two"), await say(w.mia, w.g, "needle three")];
    await store(w.room, w.visitor.id, { text: "needle of a visitor" });
    const seqs = async (o: SearchRowsOptions) => (await searchRows(app.deps, w.agent.id, o)).rows.map((r) => [r.conversation_id, Number(r.seq)]);
    await eitherWay("needle", async () => {
      expect(await seqs(base([w.own, w.g]))).toEqual([...inGroup.map((s) => [w.g, s]).reverse(), [w.own, own]]);
      expect(await seqs(base([w.g]))).toEqual(inGroup.map((s) => [w.g, s]).reverse());
      const window = { conversationId: w.g, after: inGroup[0]!, upTo: inGroup[1]! };
      expect(await seqs({ ...base([w.g]), window })).toEqual([[w.g, inGroup[1]]]);
      // (The window is that group's alone.)
      expect(await seqs({ ...base([w.g, w.own]), window })).toEqual([[w.g, inGroup[1]], [w.own, own]]);
      expect(await seqs(base([]))).toEqual([]);
    });
  });

  it("never a greeting; without reports, the threads of errands to people, the desk's lines, files' captions or others' words where it may not", async () => {
    const w = await places();
    const said = (body: Record<string, unknown>, by = w.owner.id, kind: "text" | "file" = "text") => store(w.own, by, { text: "needle", ...body } as MessageBody, kind);
    const plain = await said({});
    const agents = await said({}, w.agent.id);
    await said({ fixed: true }, w.agent.id);
    const report = await said({ report: true }, w.agent.id);
    const desk = await said({ desk: true });
    const captioned = await said({ attachment: { id: "00000000-0000-4000-8000-000000000001", name: "a.txt", size: 1, inline: false } }, w.owner.id, "file");
    const quoting = await said({ text: "他说「needle」" });
    const thread = await said({}, w.agent.id);
    await db.query("update messages set errand_reply_of = $3 where conversation_id = $1 and seq = $2", [w.own, thread, (await seedErrand(app, { a: await signUp(app, "other") })).errand.id]);
    const all = [thread, quoting, captioned, desk, report, agents, plain];
    const agentsOwn = [thread, report, agents];
    const seqs = async (o: Partial<SearchRowsOptions>) => (await searchRows(app.deps, w.agent.id, { ...base([w.own]), ...o })).rows.map((r) => Number(r.seq));
    await eitherWay("needle", async () => {
      expect(await seqs({})).toEqual(all);
      expect(await seqs({ withoutReports: true })).toEqual(all.filter((s) => s !== report));
      expect(await seqs({ withoutThreads: true })).toEqual(all.filter((s) => s !== thread));
      expect(await seqs({ withoutDesk: true })).toEqual(all.filter((s) => s !== desk));
      expect(await seqs({ textOnly: true })).toEqual(all.filter((s) => s !== captioned));
      expect(await seqs({ sentBy: w.owner.id })).toEqual(all.filter((s) => !agentsOwn.includes(s)));
      expect(await seqs({ from: "olive" })).toEqual(all.filter((s) => !agentsOwn.includes(s)));
      expect(await seqs({ from: "olive.olive_bot", fromAccount: true })).toEqual(agentsOwn);
      expect(await seqs({ from: "mia" })).toEqual([]);
      // As an errand's opening asks: the owner's own words alone, and of a hit only what is not quoted.
      expect(await seqs({ withoutReports: true, withoutDesk: true, textOnly: true, sentBy: w.owner.id, accepts: (text) => !text.includes("「") })).toEqual([plain]);
    });
  });

  it("by days, in the zone asked for", async () => {
    const w = await places();
    const on = async (at: string) => {
      const seq = await store(w.own, w.owner.id, { text: "needle" });
      await db.query("update messages set created_at = $3 where conversation_id = $1 and seq = $2", [w.own, seq, at]);
      return seq;
    };
    // The 10th in Shanghai ends at 16:00 UTC.
    const [ninth, tenth, eleventh] = [await on("2026-11-09T15:59:59.999Z"), await on("2026-11-10T15:59:59.999999Z"), await on("2026-11-10T16:00:00Z")];
    const seqs = async (o: Partial<SearchRowsOptions>) => (await searchRows(app.deps, w.agent.id, { ...base([w.own]), timeZone: "Asia/Shanghai", ...o })).rows.map((r) => Number(r.seq));
    await eitherWay("needle", async () => {
      expect(await seqs({ before: "2026-11-11" })).toEqual([tenth, ninth]);
      expect(await seqs({ before: "2026-11-10" })).toEqual([ninth]);
      expect(await seqs({ after: "2026-11-09" })).toEqual([eleventh, tenth]);
      expect(await seqs({ after: "2026-11-09", before: "2026-11-11" })).toEqual([tenth]);
      expect(await seqs({ before: "2026-11-11", timeZone: "UTC" })).toEqual([eleventh, tenth, ninth]);
      // The 11th begins in India at 18:30 UTC on the 10th; Node calls that zone by its old name, which not every Postgres knows.
      expect(await seqs({ before: "2026-11-11", timeZone: new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata" }).resolvedOptions().timeZone })).toEqual([eleventh, tenth, ninth]);
    });
  });

  it("looking elsewhere for its owner: only what the owner can read now too", async () => {
    const w = await places();
    const early = await say(w.mia, w.g, "needle early");
    // The owner joined later than the Agent did, as far as the messages go.
    await db.query("update memberships set joined_seq = $3 where conversation_id = $1 and principal_id = $2", [w.g, w.owner.id, early]);
    const late = await say(w.mia, w.g, "needle late");
    const seqs = async (o: Partial<SearchRowsOptions>) => (await searchRows(app.deps, w.agent.id, { ...base([w.g]), ...o })).rows.map((r) => Number(r.seq));
    await eitherWay("needle", async () => {
      expect(await seqs({})).toEqual([late, early]);
      expect(await seqs({ alsoVisibleTo: w.owner.id })).toEqual([late]);
      expect(await seqs({ alsoVisibleTo: w.visitor.id })).toEqual([]);
    });
    // (What its owner cleared there the Agent can read, and its owner no more.)
    expect((await api(app, w.owner, "PUT", `/api/conversations/${w.g}/cleared`, { seq: late })).status).toBe(200);
    expect([await seqs({}), await seqs({ alsoVisibleTo: w.owner.id })]).toEqual([[late, early], []]);
  });

  it("a search out of time says when the last message it looked at was sent, and nothing of the kind when it came to the beginning or found enough", async () => {
    const w = await places();
    const first = await store(w.own, w.owner.id, { text: "needle" });
    for (let i = 0; i < 12; i++) await store(w.own, w.owner.id, { text: `other ${i}` });
    const newest = await store(w.own, w.owner.id, { text: "needle" });
    const short: SearchDeps = { ...app.deps, searches: createSearches({ lookMs: 0, batch: 4 }) };
    await eitherWay("needle", async () => {
      const cut = await searchRows(short, w.agent.id, base([w.own]));
      const { rows } = await db.query<{ created_at: Date }>("select created_at from messages where conversation_id = $1 order by seq desc offset 3 limit 1", [w.own]);
      expect([cut.rows.map((r) => Number(r.seq)), cut.lookedTo]).toEqual([[newest], rows[0]!.created_at]);
      expect(await searchRows(short, w.agent.id, { ...base([w.own]), limit: 1 })).toMatchObject({ rows: { length: 1 }, lookedTo: null });
      const whole = await searchRows(app.deps, w.agent.id, base([w.own]));
      expect([whole.rows.map((r) => Number(r.seq)), whole.lookedTo]).toEqual([[newest, first], null]);
    });
  });

  it("is looked for the whole time at once: a model asks once and does not go on", async () => {
    const w = await places();
    const first = await store(w.own, w.owner.id, { text: "needle" });
    for (let i = 0; i < 12; i++) await store(w.own, w.owner.id, { text: `other ${i}` });
    const { rows, lookedTo } = await searchRows({ ...app.deps, searches: createSearches({ firstLookMs: 0, batch: 4 }) }, w.agent.id, base([w.own]));
    expect([rows.map((r) => Number(r.seq)), lookedTo]).toEqual([[first], null]);
  });

  it("of messages that hold parts of the words, what each holds and its place are as they are when it is read again: a file taken out meanwhile counts no more", async () => {
    const w = await places();
    const older = await store(w.own, w.owner.id, { text: "旅行", attachment: { id: "00000000-0000-4000-8000-000000000001", name: "京都.txt", size: 1, inline: false } });
    const newer = await store(w.own, w.owner.id, { text: "旅行のご案内" });
    const o = { ...base([w.own]), term: "京都 旅行", parts: true };
    const found = async (deps: SearchDeps) => (await searchRows(deps, w.agent.id, o)).rows.map((r) => [Number(r.seq), r.around]);
    expect(await found(app.deps)).toEqual([[older, ["京都", "旅行"]], [newer, ["旅行"]]]);
    const searches = createSearches();
    const deps: SearchDeps = {
      ...app.deps,
      searches: { ...searches, turn: async (who, work) => {
        const looked = await searches.turn(who, work);
        await db.query("update messages set body = body - 'attachment' where conversation_id = $1 and seq = $2", [w.own, older]);
        return looked;
      } },
    };
    expect(await found(deps)).toEqual([[newer, ["旅行"]], [older, ["旅行"]]]);
  });

  it("a search that had found enough says there is more, also when one of them was gone before it was read again", async () => {
    const w = await places();
    const seqs: number[] = [];
    for (const text of ["needle one", "needle two", "needle gone", "needle newest"]) seqs.push(await store(w.own, w.owner.id, { text }));
    const at = async (seq: number) => (await db.query<{ created_at: Date }>("select created_at from messages where conversation_id = $1 and seq = $2", [w.own, seq])).rows[0]!.created_at;
    let asked = 0;
    const accepts = (text: string) => text !== "needle gone" || asked++ === 0;
    const got = await searchRows(app.deps, w.agent.id, { ...base([w.own]), limit: 2, accepts });
    expect([asked, got.rows.map((r) => Number(r.seq)), got.lookedTo]).toEqual([2, [seqs[3]], await at(seqs[2]!)]);
  });
});
