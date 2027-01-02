import { expect, it } from "vitest";
import { REQUEST_NOTE_MAX } from "../src/schemas.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { loseKey } from "./helpers/unopened.ts";

/** 好友申请附一句话 (docs/design/2027-01-02-friend-request-note-and-qr-card.md, 一): one line its sender may write, which the two of them read and nobody else. */
const lines: string[] = [];
const { app, db } = useApp({ logStream: { write: (l) => void lines.push(l) } });

const send = (from: Actor, to: Actor, note?: unknown) => api(app, from, "POST", "/api/friend-requests", { handle: to.handle, ...(note === undefined ? {} : { note }) });
const social = async (who: Actor) => (await api(app, who, "GET", "/api/social")).json as { incoming: Entry[]; outgoing: Entry[] };
type Entry = { id: string; note?: string; expiresAt: string };
const withdraw = (who: Actor, id: string) => api(app, who, "POST", `/api/friend-requests/${id}/withdraw`);
const pair = async () => [await signUp(app, "asker"), await signUp(app, "asked")] as const;

const WORDS = "我是上次活动认识的小陈，想跟你要那张照片";

it("both read it in their lists, a third person nowhere, and nothing of it is logged", async () => {
  const [a, b] = await pair();
  const c = await signUp(app, "third");
  lines.length = 0;
  const sent = await send(a, b, `  ${WORDS} \n`);
  expect(sent).toEqual({ status: 201, json: { id: sent.json.id } });
  expect((await social(b)).incoming).toMatchObject([{ id: sent.json.id, note: WORDS }]);
  expect((await social(a)).outgoing).toMatchObject([{ id: sent.json.id, note: WORDS }]);

  expect(JSON.stringify(await social(c))).not.toContain(WORDS);
  expect((await api(app, c, "GET", `/api/friend-requests/${sent.json.id}`)).status).toBe(404);
  // c knows b and asks a: neither list holds anything of the other two.
  expect((await send(c, a, "你好")).status).toBe(201);
  expect(JSON.stringify(await social(c))).not.toContain(WORDS);
  // Refused, too: the answer and the log say what was wrong, not what was written.
  const refused = await send(b, c, `${WORDS}\n第二行`);
  expect(refused.status).toBe(400);
  expect(JSON.stringify(refused.json)).not.toContain(WORDS);
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.join("\n")).not.toContain(WORDS);
});

it("it may be left out, and white space alone is as none: the list says nothing of it then", async () => {
  const [a, b] = await pair();
  for (const none of [undefined, "", "   ", " \t\n　", "\u200b\u2060"]) {
    const sent = await send(a, b, none);
    expect([none, sent.status]).toEqual([none, 201]);
    expect((await social(b)).incoming.map((r) => "note" in r)).toEqual([false]);
    expect((await db.query("select to_jsonb(r) ->> 'note' as note from friend_requests r where id = $1", [sent.json.id])).rows).toEqual([{ note: null }]);
    expect((await withdraw(a, sent.json.id)).status).toBe(200);
  }
});

it("50 characters as people count them, not 51; an emoji is one", async () => {
  expect(REQUEST_NOTE_MAX).toBe(50);
  const [a, b] = await pair();
  for (const one of ["字", "😀"]) {
    expect(await send(a, b, one.repeat(51))).toMatchObject({ status: 400, json: { error: "invalid_request" } });
    expect((await social(a)).outgoing).toEqual([]);
    const sent = await send(a, b, ` ${one.repeat(50)} `);
    expect(sent.status).toBe(201);
    expect((await social(b)).incoming[0]!.note).toBe(one.repeat(50));
    await withdraw(a, sent.json.id);
  }
});

it("one line: line breaks and control characters inside it are refused; marks that could turn or hide what is read are taken out", async () => {
  const [a, b] = await pair();
  for (const wrong of ["一\n二", "一\r二", "一\u2028二", "一\u2029二", "一\u0000二", "一\u0007二", "一\t二", "一\u0085二", "\ud800", 5, null, ["你好"]]) {
    expect([wrong, (await send(a, b, wrong)).status]).toEqual([wrong, 400]);
  }
  expect((await social(a)).outgoing).toEqual([]);
  expect((await send(a, b, "看\u202e这里\u200b <b>https://example.com</b>")).status).toBe(201);
  expect((await social(b)).incoming[0]!.note).toBe("看这里 <b>https://example.com</b>");
});

it("what lies in the table is locked", async () => {
  const [a, b] = await pair();
  await send(a, b, WORDS);
  const { rows } = await db.query<{ hex: string; open: boolean }>("select encode(convert_to(note, 'UTF8'), 'hex') as hex, public.words_open(note) as open from friend_requests");
  expect(rows).toHaveLength(1);
  expect(rows[0]!.open).toBe(false);
  expect(rows[0]!.hex).not.toContain(Buffer.from(WORDS.slice(0, 4)).toString("hex"));
  // Where its key was lost it is left out, so that asking again never offers the sentence for lost words as what they wrote.
  const back = await loseKey(db, "friend_requests.note", "from_id = $1", [a.id]);
  expect((await social(a)).outgoing.map((r) => "note" in r)).toEqual([false]);
  await back();
  expect((await social(a)).outgoing[0]!.note).toBe(WORDS);
});

it("one nobody answered in time still shows it to both, and the one asked in its place has its own", async () => {
  const [a, b] = await pair();
  const first = await send(a, b, WORDS);
  await db.query("update friend_requests set created_at = now() - interval '4 days', expires_at = now() - interval '1 day' where id = $1", [first.json.id]);
  expect((await social(a)).outgoing).toMatchObject([{ id: first.json.id, note: WORDS }]);
  expect((await social(b)).incoming).toMatchObject([{ id: first.json.id, note: WORDS }]);
  const again = await send(a, b, "还是我");
  expect(again.status).toBe(201);
  expect((await social(b)).incoming.map((r) => [r.id, r.note])).toEqual([[again.json.id, "还是我"]]);
});

it("accepting, declining and taking back go as before; the chat of two new friends has nothing of it", async () => {
  const [a, b] = await pair();
  const one = await send(a, b, WORDS);
  // (It cannot be changed: a second request is refused as ever, and the first keeps its words.)
  expect(await send(a, b, "换一句")).toEqual({ status: 409, json: { error: "request_pending" } });
  expect((await social(b)).incoming[0]!.note).toBe(WORDS);
  expect((await withdraw(a, one.json.id)).status).toBe(200);
  const two = await send(a, b, WORDS);
  expect((await api(app, b, "POST", `/api/friend-requests/${two.json.id}/reject`)).status).toBe(200);
  expect((await social(b)).incoming).toEqual([]);
  const three = await send(a, b, WORDS);
  const yes = await api(app, b, "POST", `/api/friend-requests/${three.json.id}/accept`);
  expect(yes.status).toBe(200);
  for (const who of [a, b]) {
    expect(JSON.stringify(await social(who))).not.toContain(WORDS);
    expect((await api(app, who, "GET", `/api/conversations/${yes.json.conversationId}/messages`)).json.messages).toEqual([]);
  }
});
