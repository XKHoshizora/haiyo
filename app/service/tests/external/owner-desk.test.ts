import { describe, expect, it, vi } from "vitest";
import { makeKey } from "../../../connector-stub/pair.mjs";
import { loadContext } from "../../src/agents/context.ts";
import { authorizeOwnerChat, recordDeskTurn } from "../../src/agents/external/chat.ts";
import { CARE, notesPassage } from "../../src/agents/runtime/prompt.ts";
import { readOwnedAgent } from "../../src/agents/store.ts";
import { readReview } from "../../src/memory/review.ts";
import type { Reviewer } from "../../src/memory/reviewer.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { plantedSelf, SELF_CANARY } from "../helpers/planted-self.ts";
import { ownerChatKit, type Paired } from "../helpers/owner-chat.ts";

/**
 * One conversation: the owner and the Agent at the desk and on Haiyo (docs/design/2026-12-12-dsh-native-session.md revision 3 and the
 * third review's rulings), the site's half, through the real routes of the app as app.ts builds it with `EXTERNAL {"enabled": true}`:
 *  - `POST /api/connector/chat/self`: who the Agent is, for the desk session's one prompt section — its name, its persona, how it calls
 *    its owner, the owner's name, and its notes as the site's own passage renders them for the owner's own chat (关于我 and its own,
 *    locked ones included; never 听说的) — under the one check of the plugin page's chat, read in one snapshot;
 *  - `POST /api/connector/chat/turn`: a finished desk turn recorded whole in the Agent's own conversation — the owner's words and the
 *    Agent's answer, each marked `desk`, split at the per-message limit and never cut, in one transaction, with no run; once per binding,
 *    Agent, turn and continuation (the receipts, migration 127); a new desk session is a new topic;
 *  - the `desk` mark as the readers take it: on the wire, never unread, the page's projection says it.
 * The signed message is built here from the wire contract's words (helpers/owner-chat.ts). Nothing is launched (no worker).
 */
const lines: string[] = [];
const { app, db } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }) }, agentWorker: false, logStream: { write: (l: string) => void lines.push(l) } });
plantedSelf({ app, db });
const { call, person, pair, agentOn, body, raw, signed, put } = ownerChatKit(app, db, "dk");

const SELF = "/api/connector/chat/self";
const TURN = "/api/connector/chat/turn";
const READ = "/api/connector/chat/read";
const NOT_ALLOWED = { status: 403, json: { refused: "not_allowed" } };
const PAUSED = { status: 403, json: { refused: "paused" } };
const INVALID = { status: 400, json: { refused: "invalid" } };

const self = (p: Paired, agentId: string, o: Parameters<typeof body>[3] = {}) => signed(SELF, p, { agentId }, o);
let turns = 0;
/** A finished desk turn of `agentId`: session `s1`, a turn of its own, continuation 0, ended now — `fields` say otherwise. */
const turn = (p: Paired, agentId: string, fields: Record<string, unknown>, o: Parameters<typeof body>[3] = {}) =>
  signed(TURN, p, { agentId, turn: `s1/t${++turns}`, more: 0, endedAt: new Date().toISOString(), said: "你好", answer: "你好呀", ...fields }, o);

/** An owner with a DeepSeek Harness Agent whose desk chat is granted (`ownerChat`), persona `persona`. */
async function deskOwner(o: { persona?: string; name?: string } = {}) {
  const a = await person();
  const p = await pair(a);
  const x = await agentOn(a, p, { ownerChat: true, persona: o.persona ?? "说话简短，爱用比喻。", ...(o.name === undefined ? {} : { name: o.name }) });
  return { a, p, x };
}
const stored = async (conversationId: string, seqs: number[]) =>
  (
    await db.query<{ seq: string; sender_id: string; kind: string; body: Record<string, unknown> }>(
      "select seq::text, sender_id, kind, body from messages where conversation_id = $1 and seq = any($2::bigint[]) order by messages.seq",
      [conversationId, seqs],
    )
  ).rows.map((r) => ({ seq: Number(r.seq), sender: r.sender_id, kind: r.kind, body: r.body }));
const notices = async (conversationId: string) =>
  (await db.query<{ seq: string }>("select seq::text from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'topic_reset' order by seq", [conversationId])).rows.map((r) =>
    Number(r.seq),
  );
const runsOf = async (agentId: string) => Number((await db.query<{ n: string }>("select count(*) as n from agent_runs where agent_id = $1", [agentId])).rows[0]!.n);
const countIn = async (conversationId: string) => Number((await db.query<{ n: string }>("select count(*) as n from messages where conversation_id = $1", [conversationId])).rows[0]!.n);

describe("/chat/self: who the Agent is, for the desk session, read in one snapshot under the one check", () => {
  it("switching memory off hides even the locked notes and switching it back on still leaves out hearsay", async () => {
    // Leave all three rooms populated throughout. An empty room, or shared notes already off when memory goes off, could hide a
    // reader that forgot the switch on just one room. Check membership separately from the site's own rendering of the passage.
    const { a, p, x } = await deskOwner();
    await db.query("update agents set memory = true, shared_notes = true where principal_id = $1", [x.id]);
    const words = ["偏爱红茶", "住在海边", "先说结论", "周五休息", "准备搬家"];
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, false), ($1, $3, true)", [a.id, words[0], words[1]]);
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, $2, false), ($1, $3, true)", [x.id, words[2], words[3]]);
    await db.query("insert into agent_hearsay (agent_id, conversation_id, speaker_name, text, said_at) values ($1, $2, '同学', $3, now())", [x.id, x.conversationId, words[4]]);
    for (const enabled of [true, false, true]) {
      await db.query("update agents set memory = $2 where principal_id = $1", [x.id, enabled]);
      const r = await self(p, x.id);
      expect(r.status).toBe(200);
      expect(words.map((w) => r.json.notes.includes(w))).toEqual([enabled, enabled, enabled, enabled, false]);
      expect(r.json.notes === "").toBe(!enabled);
    }
  });

  it("its name, its persona, how it calls its owner, the owner's name — and its notes as the owner's own chat is given them: 关于我 and its own, locked ones included, never 听说的", async () => {
    const { a, p, x } = await deskOwner({ name: "阿深", persona: "说话简短，爱用比喻。" });
    await db.query("update agents set owner_appellation = '老板', memory = true, shared_notes = true where principal_id = $1", [x.id]);
    // (One statement each: a room is listed by when its notes were written.)
    for (const [text, vault] of [["不吃香菜", false], ["住在幸福路", true]] as const) await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, $3)", [a.id, text, vault]);
    for (const [text, vault] of [["回答先给结论", false], ["主人的生日是三月", true]] as const) await db.query("insert into agent_notes (agent_id, text, vault) values ($1, $2, $3)", [x.id, text, vault]);
    await db.query("insert into agent_hearsay (agent_id, conversation_id, speaker_name, text, said_at) values ($1, $2, '老王', '老王下个月要搬去成都', now())", [x.id, x.conversationId]);
    const r = await self(p, x.id);
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(["appellation", "care", "name", "notes", "ownerName", "persona"]);
    const ownerName = (await db.query<{ n: string }>("select display_name as n from principals where id = $1", [a.id])).rows[0]!.n;
    expect(r.json).toMatchObject({ name: "阿深", persona: "说话简短，爱用比喻。", appellation: "老板", ownerName, care: CARE });
    // The site's own passage for the owner's own place, exactly: the two rooms, nothing heard.
    const passage = notesPassage(
      { owner: [{ text: "不吃香菜", updatedAt: new Date() }, { text: "住在幸福路", updatedAt: new Date() }], self: [{ text: "回答先给结论", updatedAt: new Date() }, { text: "主人的生日是三月", updatedAt: new Date() }], hearsay: [] },
      "own",
      "UTC",
      r.json.ownerName,
    );
    expect(r.json.notes).toBe(passage);
    expect(r.json.notes).not.toContain("成都");
    // Nor what the Agent wrote about itself: that is for the owner's own chat on the site.
    expect([JSON.stringify(r.json).includes(SELF_CANARY), (await db.query("select 1 from agent_self_lines where agent_id = $1", [x.id])).rowCount]).toEqual([false, 1]);
    expect(r.json.notes).not.toContain('"heard":');
  });

  it("memory off, or nothing noted: notes are empty; no 称呼 set: the appellation is null; the shared notes off: none about the owner", async () => {
    const { a, p, x } = await deskOwner();
    await db.query("update agents set owner_appellation = null, memory = true where principal_id = $1", [x.id]);
    expect((await self(p, x.id)).json).toMatchObject({ appellation: null, notes: "" });
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '喜欢喝茶', false)", [a.id]);
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, '少用感叹号', false)", [x.id]);
    await db.query("update agents set shared_notes = false where principal_id = $1", [x.id]);
    const unshared = (await self(p, x.id)).json.notes as string;
    expect([unshared.includes("少用感叹号"), unshared.includes("喜欢喝茶")]).toEqual([true, false]);
    await db.query("update agents set memory = false where principal_id = $1", [x.id]);
    expect((await self(p, x.id)).json.notes).toBe("");
  });

  it("refused as the one check refuses — not granted, another owner's, a stale time, another key, 断开, deleted: `{refused: not_allowed}`; a paused Agent `{refused: paused}`; an account that may not act `{refused: account}`", async () => {
    const { a, p, x } = await deskOwner();
    const notGranted = await agentOn(a, p);
    const b = await deskOwner();
    expect(await self(p, notGranted.id)).toEqual(NOT_ALLOWED);
    expect(await self(p, b.x.id)).toEqual(NOT_ALLOWED);
    expect(await self(p, x.id, { at: new Date(Date.now() - 61_000).toISOString() })).toEqual(NOT_ALLOWED);
    expect(await self(p, x.id, { key: makeKey() })).toEqual(NOT_ALLOWED);
    // Signed for another path: a read's signature is no self's.
    expect(await raw(SELF, body(READ, p, { agentId: x.id }))).toEqual(NOT_ALLOWED);
    expect((await call(a, "POST", `/api/agents/${x.id}/pause`, {})).status).toBeLessThan(300);
    expect(await self(p, x.id)).toEqual(PAUSED);
    expect((await call(a, "POST", `/api/agents/${x.id}/resume`, {})).status).toBeLessThan(300);
    expect((await self(p, x.id)).status).toBe(200);
    await db.query("delete from terms_acceptances where principal_id = $1", [a.id]);
    expect(await self(p, x.id)).toEqual({ status: 403, json: { refused: "account" } });
    // (Nothing of the account is told to a request that is not the key's.)
    expect(await self(p, x.id, { key: makeKey() })).toEqual(NOT_ALLOWED);
    expect((await call(b.a, "POST", `/api/agents/${b.x.id}/external/disconnect`, {})).status).toBe(204);
    expect(await self(b.p, b.x.id)).toEqual(NOT_ALLOWED);
  });

  it("malformed: `{refused: invalid}` — no Agent named, a payload not of its shape", async () => {
    const { p, x } = await deskOwner();
    expect(await signed(SELF, p, {})).toEqual(INVALID);
    expect(await signed(SELF, p, { agentId: "not-an-id" })).toEqual(INVALID);
    expect(await raw(SELF, { payload: "not json", sig: "AAAA" })).toEqual(INVALID);
    expect((await self(p, x.id)).status).toBe(200);
  });
});

describe("/chat/turn: a finished desk turn recorded whole in the Agent's own conversation", () => {
  it("a web send can win or follow a long answer but cannot come between its pieces", async () => {
    const { a, p, x } = await deskOwner();
    // Both sides of both cuts matter. A UTF-16 slice breaks the first emoji, counting bytes cuts far too soon, and trimming a
    // piece loses the newline. Check each stored piece against its own place, including which speaker the site gave it.
    const pieces = ["字".repeat(7999) + "🙂", "界" + "文".repeat(7998) + "末", "🌱\n"];
    const [desk, web] = await Promise.all([
      turn(p, x.id, { turn: "race/1", answer: pieces.join("") }),
      call(a, "POST", `/api/conversations/${x.conversationId}/messages`, { text: "另一句", clientTxn: "desk-race-1" }),
    ]);
    expect([desk.status, web.status]).toEqual([200, 201]);
    const seqs = desk.json.seqs as number[];
    expect(seqs).toEqual([0, 1, 2, 3].map((i) => seqs[0]! + i));
    expect(web.json.message.seq < seqs[0]! || web.json.message.seq > seqs[3]!).toBe(true);
    const rows = await stored(x.conversationId, seqs);
    expect(rows.map((m) => m.sender === x.id)).toEqual([false, true, true, true]);
    expect(rows.every((m) => m.body.desk === true)).toBe(true);
    expect(rows.slice(1).map((m, i) => m.body.text === pieces[i])).toEqual([true, true, true]);
    // Even two independent transactions can get consecutive numbers on a quiet machine. Their creating transaction, including the
    // receipt and the new topic notice, must actually be one. No schedule or sleep is needed to tell those cases apart.
    const made = await db.query(
      `select 1 from external_desk_turns d join messages m on m.xmin = d.xmin
        where d.agent_id = $1 and d.turn = 'race/1' and d.more = 0 and m.conversation_id = $2
          and (m.seq = any(d.seqs) or (m.seq = d.seqs[1] - 1 and m.body ->> 'event' = 'topic_reset'))`,
      [x.id, x.conversationId],
    );
    expect(made.rowCount).toBe(5);
  });

  it("a turn bigger than a request needs its immediate predecessor and a late repeat of the first part still gets only its own seqs", async () => {
    const { p, x } = await deskOwner();
    const first = { turn: "large/1", said: "开头", answer: "前".repeat(50_000) };
    const next = { turn: first.turn, more: 1, said: "", answer: "后".repeat(50_000) };
    const last = { ...next, more: 2, answer: "尾" };
    const order = { status: 409, json: { refused: "order" } };
    const count = await countIn(x.conversationId);
    expect(await turn(p, x.id, next)).toEqual(order);
    expect(await countIn(x.conversationId)).toBe(count);
    const zero = await turn(p, x.id, first);
    expect(zero.status).toBe(200);
    expect(await turn(p, x.id, last)).toEqual(order);
    const one = await turn(p, x.id, next);
    expect(one.status).toBe(200);
    // Lost acknowledgement, after the retry of the following request succeeded. A cache of just the latest receipt would give
    // part one's numbers here or store part zero twice. An altered repeat must still be refused by the first receipt.
    const repeat = await turn(p, x.id, first);
    expect(repeat.status).toBe(200);
    expect(repeat.json.seqs).toEqual(zero.json.seqs);
    expect((await turn(p, x.id, { ...first, answer: "改" })).status).toBe(400);
    const two = await turn(p, x.id, last);
    expect(two.status).toBe(200);
    const seqs = [...zero.json.seqs, ...one.json.seqs, ...two.json.seqs];
    expect(seqs).toEqual(Array.from({ length: 16 }, (_, i) => zero.json.seqs[0] + i));
    expect(await countIn(x.conversationId)).toBe(count + 1 + seqs.length);
    const rows = await stored(x.conversationId, seqs);
    expect(rows.slice(1).map((m) => m.body.text).join("") === first.answer + next.answer + last.answer).toBe(true);
  });

  for (const change of ["paused", "deleted", "paired again", "paired without a grant"] as const) {
    it(`neither desk request nor a repeat gets through once the Agent is ${change}`, async () => {
      const { a, p, x } = await deskOwner();
      const fields = { turn: "before/1" };
      expect((await self(p, x.id)).status).toBe(200);
      expect((await turn(p, x.id, fields)).status).toBe(200);
      let refused = p;
      if (change === "paused") expect((await call(a, "POST", `/api/agents/${x.id}/pause`, {})).status).toBeLessThan(300);
      else if (change === "deleted") expect((await call(a, "DELETE", `/api/agents/${x.id}`)).status).toBeLessThan(300);
      else {
        const replacement = await pair(a, { agentId: x.id, confirm: { ownerChat: change === "paired again" } });
        // Exercise the still-live new key without the grant as well as an old key replaced by a granted one. A check of the key
        // alone would admit the former, and looking up a receipt before checking the binding would admit the latter.
        if (change === "paired without a grant") refused = replacement;
        else {
          expect((await self(replacement, x.id)).status).toBe(200);
          expect((await turn(replacement, x.id, { turn: "after/1" })).status).toBe(200);
        }
      }
      const count = await countIn(x.conversationId);
      for (const r of [await self(refused, x.id), await turn(refused, x.id, fields), await turn(refused, x.id, {})]) {
        expect([r.status, r.json.refused]).toEqual([403, change === "paused" ? "paused" : "not_allowed"]);
        expect(Object.keys(r.json)).toEqual(["refused"]);
      }
      expect(await countIn(x.conversationId)).toBe(count);
    });
  }

  it("the owner's words and the Agent's answer, each a message of its sender marked `desk`, in order and nothing between; no run; the answer is their seqs and the topic they landed in", async () => {
    const { a, p, x } = await deskOwner();
    const r = await turn(p, x.id, { said: "帮我看看这段代码", answer: "看过了，第三行少了分号。" });
    expect(r.status).toBe(200);
    expect(Object.keys(r.json)).toEqual(["seqs", "topic"]);
    const [s1, s2] = r.json.seqs as number[];
    expect(s2).toBe(s1! + 1);
    // A new session's first turn starts its topic: the notice right before the owner's words.
    expect(r.json.topic).toBe(s1! - 1);
    expect(await stored(x.conversationId, [s1!, s2!])).toEqual([
      { seq: s1, sender: a.id, kind: "text", body: { text: "帮我看看这段代码", desk: true } },
      { seq: s2, sender: x.id, kind: "text", body: { text: "看过了，第三行少了分号。", desk: true } },
    ]);
    expect(await runsOf(x.id)).toBe(0);
    // The web's own list shows both, each carrying the mark; an ordinary message carries none.
    expect((await call(a, "POST", `/api/conversations/${x.conversationId}/messages`, { text: "网页上说的", clientTxn: "w-desk-1" })).status).toBe(201);
    const listed = (await call(a, "GET", `/api/conversations/${x.conversationId}/messages`)).json.messages as Array<{ seq: number; text: string; desk?: true }>;
    expect(listed.filter((m) => m.seq === s1 || m.seq === s2).map((m) => m.desk)).toEqual([true, true]);
    expect(listed.find((m) => m.text === "网页上说的")?.desk).toBeUndefined();
  });

  it("a long `said` or `answer` is split into consecutive messages at 8 000 characters (code points), never cut — together they are the text", async () => {
    const { p, x } = await deskOwner();
    const said = "😀".repeat(8001);
    const answer = `${"答".repeat(8000)}${"字".repeat(8000)}尾`;
    const r = await turn(p, x.id, { said, answer });
    expect(r.status).toBe(200);
    const seqs = r.json.seqs as number[];
    expect(seqs).toHaveLength(5);
    expect(seqs).toEqual(seqs.map((_, i) => seqs[0]! + i));
    const rows = await stored(x.conversationId, seqs);
    const texts = rows.map((m) => m.body.text as string);
    expect(texts.map((t) => Array.from(t).length)).toEqual([8000, 1, 8000, 8000, 1]);
    expect(texts.slice(0, 2).join("")).toBe(said);
    expect(texts.slice(2).join("")).toBe(answer);
    expect(rows.every((m) => m.body.desk === true)).toBe(true);
    // Not even trimmed: where a turn too large for one request was split, its white space is part of the text.
    const edge = await turn(p, x.id, { said: "第一段的结尾\n\n", answer: "  续上的回答" });
    expect((await stored(x.conversationId, edge.json.seqs)).map((m) => m.body.text)).toEqual(["第一段的结尾\n\n", "  续上的回答"]);
  });

  it("the same turn again (signed anew): the same answer, nothing stored twice; other words under the same turn and continuation: `{refused: invalid}`; the next continuation is its own", async () => {
    const { p, x } = await deskOwner();
    const fields = { turn: "sA/t1", more: 0, said: "第一段", answer: null };
    const first = await turn(p, x.id, fields);
    expect(first.status).toBe(200);
    const count = await countIn(x.conversationId);
    const again = await turn(p, x.id, fields, { at: new Date(Date.now() - 30_000).toISOString() });
    expect(again).toEqual(first);
    expect(await countIn(x.conversationId)).toBe(count);
    expect(await turn(p, x.id, { ...fields, said: "第一段（改过）" })).toEqual(INVALID);
    expect(await turn(p, x.id, { ...fields, answer: "后来有了回答" })).toEqual(INVALID);
    expect(await countIn(x.conversationId)).toBe(count);
    const next = await turn(p, x.id, { ...fields, more: 1, said: "第二段", answer: "回答" });
    expect(next.status).toBe(200);
    const at = first.json.seqs[0] as number;
    expect(next.json.seqs).toEqual([at + 1, at + 2]);
    expect((await stored(x.conversationId, next.json.seqs)).map((m) => m.body.text)).toEqual(["第二段", "回答"]);
  });

  it("a turn stopped or failed records the owner's words alone (`answer` null); an answer alone is stored alone; a first part with nothing visible in either text is `{refused: invalid}`", async () => {
    const { a, p, x } = await deskOwner();
    const stopped = await turn(p, x.id, { said: "写一首诗", answer: null });
    expect((await stored(x.conversationId, stopped.json.seqs)).map((m) => m.sender)).toEqual([a.id]);
    const alone = await turn(p, x.id, { said: "", answer: "好的" });
    expect((await stored(x.conversationId, alone.json.seqs)).map((m) => m.sender)).toEqual([x.id]);
    const count = await countIn(x.conversationId);
    expect(await turn(p, x.id, { said: " \n ", answer: null })).toEqual(INVALID);
    expect(await turn(p, x.id, { said: "", answer: "​" })).toEqual(INVALID);
    expect(await countIn(x.conversationId)).toBe(count);
  });

  it("a continuation holding only white space is taken and stored as it came (never refused); the page's projection shows every desk piece, white space and all", async () => {
    const { a, p, x } = await deskOwner();
    const first = await turn(p, x.id, { turn: "W/1", more: 0, said: "先说一半", answer: null });
    expect(first.status).toBe(200);
    const blank = await turn(p, x.id, { turn: "W/1", more: 1, said: "\n\n  ", answer: " " });
    expect(blank.status).toBe(200);
    expect(await stored(x.conversationId, blank.json.seqs)).toEqual([
      { seq: blank.json.seqs[0], sender: a.id, kind: "text", body: { text: "\n\n  ", desk: true } },
      { seq: blank.json.seqs[1], sender: x.id, kind: "text", body: { text: " ", desk: true } },
    ]);
    const page = (await signed(READ, p, { agentId: x.id })).json.messages as Array<{ seq: number; text: string; desk: boolean }>;
    expect(page.map((m) => [m.text, m.desk])).toEqual([
      ["先说一半", true],
      ["\n\n  ", true],
      [" ", true],
    ]);
  });

  it("the receipt holds the texts as they were SENT: a repeat that differs only by a character the site removes before storing is other content — `{refused: invalid}`", async () => {
    const { p, x } = await deskOwner();
    const fields = { turn: "H/1", more: 0, said: "你好\u202E", answer: null };
    const first = await turn(p, x.id, fields);
    expect(first.status).toBe(200);
    expect((await stored(x.conversationId, first.json.seqs)).map((m) => m.body.text)).toEqual(["你好"]);
    expect(await turn(p, x.id, fields)).toEqual(first);
    expect(await turn(p, x.id, { ...fields, said: "你好" })).toEqual(INVALID);
  });

  it("a continuation whose predecessor is not recorded yet is `{refused: order}` (409, to send again later): nothing stored; once the predecessor is in, it is taken", async () => {
    const { p, x } = await deskOwner();
    const count = await countIn(x.conversationId);
    const early = await turn(p, x.id, { turn: "O/1", more: 1, said: "后半", answer: null });
    expect(early).toEqual({ status: 409, json: { refused: "order" } });
    expect(await turn(p, x.id, { turn: "O/1", more: 2, said: "再后", answer: null })).toEqual({ status: 409, json: { refused: "order" } });
    expect(await countIn(x.conversationId)).toBe(count);
    expect((await turn(p, x.id, { turn: "O/1", more: 0, said: "前半", answer: null })).status).toBe(200);
    expect((await turn(p, x.id, { turn: "O/1", more: 1, said: "后半", answer: null })).status).toBe(200);
    expect(await turn(p, x.id, { turn: "O/1", more: 3, said: "跳过", answer: null })).toEqual({ status: 409, json: { refused: "order" } });
  });

  it("the account is read again under the turn's locks, before any answer: a repeat of a recorded turn is `{refused: account}` once the account may not act", async () => {
    const { a, p, x } = await deskOwner();
    const fields = { turn: "R/1", more: 0, said: "问", answer: "答" };
    expect((await turn(p, x.id, fields)).status).toBe(200);
    await db.query("delete from terms_acceptances where principal_id = $1", [a.id]);
    expect(await turn(p, x.id, fields)).toEqual({ status: 403, json: { refused: "account" } });
  });

  it("the account is read inside the turn's transaction, after the Agent's and the binding's locks: one that stopped being able to act after the check is refused there — nothing stored, nothing spent", async () => {
    const { a, p, x } = await deskOwner();
    const claim = { connectionId: p.connectionId, generation: p.generation, at: new Date().toISOString(), agentId: x.id };
    const sent = body(TURN, p, { ...claim, turn: "R/2", more: 0, endedAt: claim.at, said: "问", answer: "答" });
    const access = await authorizeOwnerChat(db, { path: TURN, ...sent }, claim, Date.now(), true);
    expect(access?.agent?.agentId).toBe(x.id);
    await db.query("delete from terms_acceptances where principal_id = $1", [a.id]);
    const count = await countIn(x.conversationId);
    const charge = vi.fn(async () => {});
    const turnOf = { turn: "R/2", more: 0, endedAt: claim.at, said: "问", answer: "答", hash: "0".repeat(64) };
    await expect(db.tx((t) => recordDeskTurn(t, access!, access!.agent!, turnOf, { legalRequired: app.deps.config.legal.required, charge }))).rejects.toMatchObject({
      status: 403,
      code: "account_ineligible",
    });
    expect(charge).not.toHaveBeenCalled();
    expect(await countIn(x.conversationId)).toBe(count);
  });

  it("admitted only through a binding whose product is the Agent's own and is connected through a plugin, as the binding is selected: anything else `{refused: not_allowed}` for both desk requests", async () => {
    const { a, p, x } = await deskOwner();
    expect((await self(p, x.id)).status).toBe(200);
    // The Agent (a DeepSeek Harness Agent) bound to a connection of another product — rows no route writes: refused.
    const pk = (await db.query<{ k: string }>("select public_key as k from external_connections where id = $1", [p.connectionId])).rows[0]!.k;
    const c = await db.query<{ id: string; g: string }>(
      "insert into external_connections (owner_id, kind, machine, public_key, product) values ($1, 'plugin', 'm', $2, 'codex') returning id, generation::text as g",
      [a.id, pk],
    );
    await db.query("update external_agents set connection_id = $2 where agent_id = $1", [x.id, c.rows[0]!.id]);
    const other = { connectionId: c.rows[0]!.id, generation: Number(c.rows[0]!.g), key: p.key };
    expect((await signed(READ, other, { agentId: x.id })).status).toBe(200);
    expect(await self(other, x.id)).toEqual(NOT_ALLOWED);
    expect(await turn(other, x.id, {})).toEqual(NOT_ALLOWED);
    // Both of one product, but one connected through the command line: refused too.
    await db.query("update external_agents set product = 'codex' where agent_id = $1", [x.id]);
    expect(await self(other, x.id)).toEqual(NOT_ALLOWED);
    expect(await turn(other, x.id, {})).toEqual(NOT_ALLOWED);
  });

  it("a desk session never seen before is a new topic: 「开始新话题」 just before its first recorded turn; a session seen before (A → B → A) goes on in the current topic", async () => {
    const { p, x } = await deskOwner();
    const a1 = await turn(p, x.id, { turn: "A/1" });
    const a2 = await turn(p, x.id, { turn: "A/2" });
    const b1 = await turn(p, x.id, { turn: "B/1" });
    const a3 = await turn(p, x.id, { turn: "A/3" });
    const first = (r: typeof a1) => r.json.seqs[0] as number;
    expect(await notices(x.conversationId)).toEqual([first(a1) - 1, first(b1) - 1]);
    expect(first(a2)).toBe(first(a1) + 2);
    expect(first(a3)).toBe(first(b1) + 2);
    // A continuation of a session's turn is never a new topic either.
    await turn(p, x.id, { turn: "C/1/x", more: 0 });
    await turn(p, x.id, { turn: "C/1/x", more: 1, said: "续", answer: "续答" });
    expect(await notices(x.conversationId)).toHaveLength(3);
  });

  it("refused as the one check refuses — not granted, another owner's, another key, 断开 — `{refused: not_allowed}`; a paused Agent `{refused: paused}`; nothing stored", async () => {
    const { a, p, x } = await deskOwner();
    const notGranted = await agentOn(a, p);
    const b = await deskOwner();
    const count = await countIn(x.conversationId);
    expect(await turn(p, notGranted.id, {})).toEqual(NOT_ALLOWED);
    expect(await turn(p, b.x.id, {})).toEqual(NOT_ALLOWED);
    expect(await turn(p, x.id, {}, { key: makeKey() })).toEqual(NOT_ALLOWED);
    expect(await raw(TURN, body(READ, p, { agentId: x.id, turn: "s/1", more: 0, endedAt: new Date().toISOString(), said: "x", answer: null }))).toEqual(NOT_ALLOWED);
    expect((await call(a, "POST", `/api/agents/${x.id}/pause`, {})).status).toBeLessThan(300);
    expect(await turn(p, x.id, {})).toEqual(PAUSED);
    expect(await countIn(x.conversationId)).toBe(count);
    expect((await call(a, "POST", `/api/agents/${x.id}/external/disconnect`, {})).status).toBe(204);
    expect(await turn(p, x.id, {})).toEqual(NOT_ALLOWED);
    for (const c of [notGranted.conversationId, b.x.conversationId]) expect((await db.query("select 1 from messages where conversation_id = $1 and kind <> 'system'", [c])).rowCount).toBe(0);
  });

  it("malformed: `{refused: invalid}` — a turn without its session part, a continuation below 0, `said` missing, no `endedAt`; a turn over the route's 256 KB is refused, one of 200 KB is taken whole", async () => {
    const { p, x } = await deskOwner();
    expect(await turn(p, x.id, { turn: "no-session" })).toEqual(INVALID);
    expect(await turn(p, x.id, { turn: "/t1" })).toEqual(INVALID);
    expect(await turn(p, x.id, { more: -1 })).toEqual(INVALID);
    expect(await turn(p, x.id, { said: undefined })).toEqual(INVALID);
    expect(await turn(p, x.id, { endedAt: "yesterday" })).toEqual(INVALID);
    expect(await turn(p, x.id, { said: "a".repeat(270_000), answer: null })).toEqual(INVALID);
    const big = await turn(p, x.id, { said: "a".repeat(100_000), answer: "b".repeat(100_000) });
    expect(big.status).toBe(200);
    expect(big.json.seqs).toHaveLength(26);
  });
});

describe("the desk mark, as the readers take it", () => {
  it("the later reply sees the new topic and the resumed session together while the owner can still search both sides of the old topic", async () => {
    const { a, p, x } = await deskOwner();
    const old = await turn(p, x.id, { turn: "A/1", said: "oldneedle 甲", answer: "oldneedle 乙" });
    const fresh = await turn(p, x.id, { turn: "B/1", said: "新问", answer: "新答" });
    const resumed = await turn(p, x.id, { turn: "A/2", said: "续问", answer: "续答" });
    expect([old.status, fresh.status, resumed.status]).toEqual([200, 200, 200]);
    expect(await notices(x.conversationId)).toEqual([old.json.seqs[0] - 1, fresh.json.seqs[0] - 1]);
    const coversSeq = await put(x.conversationId, a.id, "text", { text: "再问" });
    const loaded = await loadContext(
      db,
      { agentId: x.id, ownerId: a.id, conversationId: x.conversationId, coversSeq, group: null, planRatio: 1, summary: { stored: null, shown: null } },
      { contextTokens: 32_000, vision: false, call: { maxOutputTokens: 1000 } } as Parameters<typeof loadContext>[2],
      () => ({ text: "系统", rest: "系统", passage: "" }),
    );
    expect(loaded.topicStart).toBe(fresh.json.seqs[0] - 1);
    expect(loaded.entries.map((e) => e.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(loaded.entries.every((e, i) => e.text.includes(["新问", "新答", "续问", "续答", "再问"][i]!))).toBe(true);
    // The topic bounds what the Agent answers. Applying that bound, or the errand's exclusion, to the owner's own searches
    // would quietly make the old conversation disappear from one or both search boxes.
    for (const path of ["/api/search", `/api/conversations/${x.conversationId}/search`]) {
      const r = await call(a, "GET", path + "?q=oldneedle");
      expect(r.status).toBe(200);
      expect(r.json.messages.map((m: { seq: number }) => m.seq)).toEqual([...old.json.seqs].reverse());
    }
  });

  it("a web answer between two recorded turns stays unread and neither desk turn advances the marker", async () => {
    const { a, p, x } = await deskOwner();
    const entry = async () => (await call(a, "GET", `/api/conversations/${x.conversationId}`)).json;
    const before = await entry();
    expect((await turn(p, x.id, {})).status).toBe(200);
    const middle = await entry();
    expect([middle.readSeq, middle.unread]).toEqual([before.readSeq, before.unread]);
    await put(x.conversationId, x.id, "text", { text: "网页回答" });
    expect((await turn(p, x.id, {})).status).toBe(200);
    const after = await entry();
    expect([after.readSeq, after.unread]).toEqual([before.readSeq, before.unread + 1]);
  });

  it("the memory review reads both desk speakers but only the owner's words are evidence", async () => {
    const { a, p, x } = await deskOwner();
    await db.query("update agents set memory = true, shared_notes = true where principal_id = $1", [x.id]);
    const r = await turn(p, x.id, { said: "我喝茶", answer: "要加糖吗" });
    expect(r.status).toBe(200);
    // End the window with the owner's next answer. A trailing Agent message would be held for the next review anyway, and its
    // absence from the evidence then would tell us nothing about the two speakers being kept apart.
    expect((await turn(p, x.id, { said: "不加糖", answer: null })).status).toBe(200);
    const agent = (await readOwnedAgent(db, a.id, x.id))!;
    const config = app.deps.config;
    const input = (await readReview(db, agent, x.conversationId, r.json.seqs[0] - 1, {
      kinds: new Set(["owner", "self"]), now: new Date(),
      config: { ...config, memory: { ...config.memory, learn: { ...config.memory.learn, used: "off" } } },
    })).input!;
    const conversation = JSON.parse(input.user).conversation as Array<{ who: string; text: string }>;
    expect(conversation.map((m) => m.who)).toEqual(["owner", "agent", "owner"]);
    expect(conversation[1]!.text === "要加糖吗").toBe(true);
    expect(input.said.length === 2 && input.said[0] === "我喝茶" && input.said[1] === "不加糖").toBe(true);
  });

  it("never unread for the owner, and the owner's read marker is not moved: an unread web reply stays unread", async () => {
    const { a, p, x } = await deskOwner();
    const entry = async () => (await call(a, "GET", `/api/conversations/${x.conversationId}`)).json as { readSeq: number; unread: number };
    const before = await entry();
    // An ordinary reply of the Agent's, not read yet: one unread.
    await put(x.conversationId, x.id, "text", { text: "网页上的回答" });
    expect((await entry()).unread).toBe(before.unread + 1);
    expect((await turn(p, x.id, { said: "桌面上问的", answer: "桌面上答的" })).status).toBe(200);
    expect(await entry()).toMatchObject({ readSeq: before.readSeq, unread: before.unread + 1 });
  });

  it("the plugin page's projection says which rows were said at the desk", async () => {
    const { a, p, x } = await deskOwner();
    expect((await call(a, "POST", `/api/conversations/${x.conversationId}/messages`, { text: "网页上说的", clientTxn: "w-desk-2" })).status).toBe(201);
    expect((await turn(p, x.id, { said: "桌面上问的", answer: "桌面上答的" })).status).toBe(200);
    const page = await signed(READ, p, { agentId: x.id });
    expect((page.json.messages as Array<{ text: string; desk: boolean }>).map((m) => [m.text, m.desk])).toEqual([
      ["网页上说的", false],
      ["桌面上问的", true],
      ["桌面上答的", true],
    ]);
  });

  it("after commit: the memory review is woken for a recorded turn (ruling 3: desk rows are memory evidence), and a new desk session's topic wakes it as 「开始新话题」 does; a repeat wakes nothing", async () => {
    const { p, x } = await deskOwner();
    const deps = app.deps as { memory: Reviewer | null };
    const was = deps.memory;
    const noted = vi.fn();
    const topicReset = vi.fn();
    deps.memory = { noted, topicReset } as unknown as Reviewer;
    try {
      const fields = { turn: "M/1", said: "我下周去大阪", answer: "好的，一路顺风。" };
      expect((await turn(p, x.id, fields)).status).toBe(200);
      expect(noted.mock.calls).toEqual([[x.id, x.conversationId]]);
      expect(topicReset.mock.calls).toEqual([[x.id, x.conversationId]]);
      expect((await turn(p, x.id, fields)).status).toBe(200);
      expect([noted.mock.calls.length, topicReset.mock.calls.length]).toEqual([1, 1]);
      expect((await turn(p, x.id, { turn: "M/2" })).status).toBe(200);
      expect([noted.mock.calls.length, topicReset.mock.calls.length]).toEqual([2, 1]);
    } finally {
      deps.memory = was;
    }
  });

  it("nothing of a turn or of who the Agent is — words, persona, notes, payload, signature — is logged", async () => {
    const { a, p, x } = await deskOwner({ persona: "不进日志的人格" });
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '不进日志的笔记', false)", [a.id]);
    lines.length = 0;
    const b = body(TURN, p, { agentId: x.id, turn: "L/1", more: 0, endedAt: new Date().toISOString(), said: "不进日志的话", answer: "不进日志的回答" });
    expect((await raw(TURN, b)).status).toBe(200);
    expect((await self(p, x.id)).status).toBe(200);
    expect((await turn(p, x.id, {}, { key: makeKey() })).status).toBe(403);
    const logged = lines.join("\n");
    for (const secret of ["不进日志的话", "不进日志的回答", "不进日志的人格", "不进日志的笔记", b.sig, b.payload]) expect(logged).not.toContain(secret);
  });
});
