import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeInvite } from "../src/auth/invites.ts";
import { namedMessage, requestAlert } from "../src/push/alert.ts";
import { api, befriend, group, signUp, TERMS, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect, type TestSocket } from "./helpers/ws.ts";

/**
 * 备注名 (docs/design/2026-12-09-remark-names.md; migration 123, principals/remarks.ts): a person's private name for someone else — another
 * person, or another person's Agent — set on `PUT /api/principals/:id/remark`, and named to that person alone, as `remark` beside the
 * principal's own `displayName`, wherever a read names the other to them: sync, a conversation's messages and members, the contacts, the
 * search and the card, and the words of a push. Nobody else's answer ever carries it; the owner's own sockets alone hear of a change.
 */
const { app, db } = useApp({ config: SOCIAL_ON, agentWorker: false });

afterEach(async () => {
  await closeAllSockets();
});

const setRemark = (who: Actor, id: string, remark: unknown) => api(app, who, "PUT", `/api/principals/${id}/remark`, { remark });
type Named = { id: string; displayName: string; remark?: string };
const find = (list: Named[], id: string): Named | undefined => list.find((p) => p.id === id);
const syncOf = async (who: Actor, id: string) => find((await api(app, who, "GET", "/api/sync")).json.principals, id);
const stored = async () => (await db.query<{ remark: string }>("select remark from contact_remarks order by remark")).rows.map((r) => r.remark);
const remarkEvents = (s: TestSocket) => s.events.filter((e) => e.type === "remark");
let txn = 0;
const say = async (who: Actor, conv: string, text: string, extra: Record<string, unknown> = {}): Promise<number> => {
  const r = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `rmk${++txn}`, ...extra });
  expect(r.status).toBe(201);
  return r.json.message.seq as number;
};

it("no reading asks the database whether the table is there: the app asked as it started", async () => {
  const a = await signUp(app, "rmk_ask_a");
  const b = await signUp(app, "rmk_ask_b");
  const g = await group(app, a, "问一次", [b, await signUp(app, "rmk_ask_c")]);
  await setRemark(a, b.id, "小问");
  const seq = await say(b, g, "你好");
  const spy = vi.spyOn(pg.Client.prototype, "query");
  try {
    expect((await syncOf(a, b.id))?.remark).toBe("小问");
    for (const url of ["/api/social", `/api/conversations/${g}/messages`, `/api/conversations/${g}/members`, `/api/principals/lookup?handle=${b.handle}`]) {
      expect((await api(app, a, "GET", url)).status).toBe(200);
    }
    expect(await namedMessage(db, app.deps.config, a.id, g, seq, "full")).toMatchObject({ body: "小问：你好" });
    const asked = spy.mock.calls.filter(([q, values]) => /to_regclass/.test(String(q)) && /contact_remarks/.test(`${String(q)} ${String(values)}`));
    expect(asked).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});

describe("setting, changing and removing a 备注名", () => {
  it("is kept as typed but cleaned as a name is (spaces round it cut, characters that show nothing taken out); the same name again changes nothing; empty, white space or null removes it", async () => {
    const a = await signUp(app, "rmk_set_a");
    const b = await signUp(app, "rmk_set_b");
    await befriend(app, a, b);
    expect(await setRemark(a, b.id, "  小B  ")).toEqual({ status: 200, json: { id: b.id, remark: "小B" } });
    expect(await syncOf(a, b.id)).toMatchObject({ displayName: "rmk_set_b", remark: "小B" });
    expect((await setRemark(a, b.id, "大B")).json).toEqual({ id: b.id, remark: "大B" });
    expect(await syncOf(a, b.id)).toMatchObject({ displayName: "rmk_set_b", remark: "大B" });
    const before = (await db.query<{ at: Date }>("select updated_at as at from contact_remarks")).rows[0]!.at;
    expect((await setRemark(a, b.id, "大B")).json).toEqual({ id: b.id, remark: "大B" });
    expect((await db.query<{ at: Date }>("select updated_at as at from contact_remarks")).rows[0]!.at).toEqual(before);
    // A zero-width space and a right-to-left override are taken out, as from a display name; a joiner (an emoji's) stays.
    expect((await setRemark(a, b.id, "B\u200B\u202Eb")).json.remark).toBe("Bb");
    expect((await setRemark(a, b.id, "\u{1F469}\u200D\u{1F4BB}")).json.remark).toBe("\u{1F469}\u200D\u{1F4BB}");
    expect((await setRemark(a, b.id, "x".repeat(30))).json.remark).toBe("x".repeat(30));
    for (const empty of ["", "   ", null, "\u200B"]) {
      await setRemark(a, b.id, "又来");
      expect(await setRemark(a, b.id, empty)).toEqual({ status: 200, json: { id: b.id, remark: null } });
      expect(await syncOf(a, b.id)).toEqual(expect.not.objectContaining({ remark: expect.anything() }));
      expect(await stored()).toEqual([]);
    }
    // Removing asks nothing of whom it names: an id that is nobody's, or one never given a remark, is answered the same.
    expect(await setRemark(a, "00000000-0000-4000-8000-00000000beef", "")).toEqual({ status: 200, json: { id: "00000000-0000-4000-8000-00000000beef", remark: null } });
  });

  it("refused: oneself, one's own Agent, an Agent one does not see, an id that is no principal, over 30 characters, a control character or a line break, nothing visible — and nothing is kept", async () => {
    const a = await signUp(app, "rmk_no_a");
    const stranger = await signUp(app, "rmk_no_s");
    const mine = (await mustCreateAgent(app, a)) as { id: string };
    const theirs = (await mustCreateAgent(app, stranger)) as { id: string };
    // Not discoverable, shares nothing with a: not seen by a.
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [theirs.id]);
    expect(await setRemark(a, a.id, "我")).toEqual({ status: 400, json: { error: "invalid_request" } });
    expect(await setRemark(a, mine.id, "我的")).toEqual({ status: 400, json: { error: "invalid_request" } });
    expect(await setRemark(a, theirs.id, "看不见")).toEqual({ status: 404, json: { error: "not_found" } });
    expect(await setRemark(a, "00000000-0000-4000-8000-00000000dead", "无人")).toEqual({ status: 404, json: { error: "not_found" } });
    expect((await api(app, a, "PUT", "/api/principals/not-an-id/remark", { remark: "x" })).status).toBe(400);
    for (const bad of ["y".repeat(31), "a\u0007b", "a\nb", "a\u2028b", "\u2800", 7, undefined]) {
      expect([bad, (await setRemark(a, stranger.id, bad)).status]).toEqual([bad, 400]);
    }
    expect(await stored()).toEqual([]);
    // Any person can be given one (as anyone's picture can be loaded by id): no friendship is needed.
    expect((await setRemark(a, stranger.id, "陌生人")).json).toEqual({ id: stranger.id, remark: "陌生人" });
    // An Agent one does see — discoverable to one — can too.
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [theirs.id]);
    expect((await setRemark(a, theirs.id, "它")).json).toEqual({ id: theirs.id, remark: "它" });
    expect(await stored()).toEqual(["它", "陌生人"]);
  });
});

describe("named to its owner alone", () => {
  it("two members of the same group read different things: the owner's sync, messages, members, contacts, search, card and lookup carry it; nobody else's, the one named included", async () => {
    const a = await signUp(app, "rmk_view_a");
    const b = await signUp(app, "rmk_view_b");
    const c = await signUp(app, "rmk_view_c");
    const g = await group(app, a, "看名字", [b, c]);
    const bot = (await mustCreateAgent(app, c, { handle: "rmkbot" })) as { id: string };
    expect((await api(app, c, "POST", `/api/conversations/${g}/members`, { principalId: bot.id })).status).toBe(201);
    await setRemark(a, b.id, "阿B");
    await setRemark(a, bot.id, "C的机器人");
    await say(b, g, "大家好");

    // Sync.
    expect(await syncOf(a, b.id)).toMatchObject({ displayName: "rmk_view_b", remark: "阿B" });
    expect(await syncOf(a, bot.id)).toMatchObject({ remark: "C的机器人" });
    expect(await syncOf(a, c.id)).toEqual(expect.not.objectContaining({ remark: expect.anything() }));
    for (const other of [b, c]) {
      const principals = (await api(app, other, "GET", "/api/sync")).json.principals as Named[];
      expect(principals.filter((p) => "remark" in p)).toEqual([]);
      expect(find(principals, b.id)?.displayName).toBe("rmk_view_b");
    }
    // A conversation's messages.
    expect((await api(app, a, "GET", `/api/conversations/${g}/messages`)).json.principals[b.id]).toMatchObject({ displayName: "rmk_view_b", remark: "阿B" });
    expect((await api(app, c, "GET", `/api/conversations/${g}/messages`)).json.principals[b.id]).toEqual(expect.not.objectContaining({ remark: expect.anything() }));
    // Its members.
    expect(find((await api(app, a, "GET", `/api/conversations/${g}/members`)).json.members, b.id)?.remark).toBe("阿B");
    expect(find((await api(app, a, "GET", `/api/conversations/${g}/members`)).json.members, bot.id)?.remark).toBe("C的机器人");
    expect((await api(app, c, "GET", `/api/conversations/${g}/members`)).json.members.filter((m: Named) => "remark" in m)).toEqual([]);
    // The contacts (the group made them friends).
    expect(find((await api(app, a, "GET", "/api/social")).json.friends, b.id)).toMatchObject({ displayName: "rmk_view_b", remark: "阿B" });
    expect(find((await api(app, c, "GET", "/api/social")).json.friends, a.id)).toEqual(expect.not.objectContaining({ remark: expect.anything() }));
    // The search, by either name: the owner finds b by 阿B and by b's own name; c finds nobody by a's 备注名.
    const search = async (who: Actor, q: string) => (await api(app, who, "GET", `/api/principals/search?q=${encodeURIComponent(q)}`)).json.circle as Named[];
    expect(await search(a, "阿B")).toEqual([expect.objectContaining({ id: b.id, displayName: "rmk_view_b", remark: "阿B" })]);
    expect(find(await search(a, "rmk_view_b"), b.id)?.remark).toBe("阿B");
    expect(await search(c, "阿B")).toEqual([]);
    expect(find(await search(a, "机器人"), bot.id)).toMatchObject({ remark: "C的机器人" });
    // The card of c's Agent, and the lookups.
    expect((await api(app, a, "GET", `/api/principals/agent-card/${bot.id}`)).json).toMatchObject({ id: bot.id, remark: "C的机器人" });
    expect((await api(app, b, "GET", `/api/principals/agent-card/${bot.id}`)).json).toEqual(expect.not.objectContaining({ remark: expect.anything() }));
    expect((await api(app, a, "GET", `/api/principals/lookup?handle=${b.handle}`)).json).toMatchObject({ id: b.id, remark: "阿B" });
    expect((await api(app, c, "GET", `/api/principals/lookup?handle=${b.handle}`)).json).toEqual(expect.not.objectContaining({ remark: expect.anything() }));
    expect((await api(app, a, "GET", `/api/principals/search?q=${c.handle}&exact=1`)).json.exact.agents).toEqual([expect.objectContaining({ id: bot.id, remark: "C的机器人" })]);
  });

  it("a push's words: the sender and a mention by the reader's own 备注名; to anyone else by their own names", async () => {
    const a = await signUp(app, "rmk_push_a");
    const b = await signUp(app, "rmk_push_b");
    const c = await signUp(app, "rmk_push_c");
    const g = await group(app, a, "推送", [b, c]);
    await setRemark(a, b.id, "阿B");
    await setRemark(a, c.id, "阿C");
    const read = app.deps.config;
    const plain = await say(b, g, "在吗");
    expect(await namedMessage(db, read, a.id, g, plain, "full")).toMatchObject({ title: "推送", body: "阿B：在吗" });
    expect(await namedMessage(db, read, c.id, g, plain, "full")).toMatchObject({ title: "推送", body: "rmk_push_b：在吗" });
    expect(await namedMessage(db, read, a.id, g, plain, "sender")).toMatchObject({ title: "推送", body: "阿B：发来一条消息" });
    // c mentions b: the stored text names b by b's own name; a's push draws the mention as a's own 备注名, b's as written.
    const text = "@rmk_push_b 看这个";
    const mentioned = await say(c, g, text, { mentions: [{ id: b.id, start: 0, length: "@rmk_push_b".length }] });
    expect(await namedMessage(db, read, a.id, g, mentioned, "full")).toMatchObject({ title: "推送", body: "阿C：@阿B 看这个" });
    expect(await namedMessage(db, read, b.id, g, mentioned, "full")).toMatchObject({ title: "推送", body: "rmk_push_c：@rmk_push_b 看这个" });
    // A friend request from someone the reader named already.
    const d = await signUp(app, "rmk_push_d");
    await setRemark(a, d.id, "阿D");
    const asked = await api(app, d, "POST", "/api/friend-requests", { handle: a.handle });
    expect(await requestAlert(db, a.id, [{ friendRequestId: asked.json.id }])).toEqual({ title: "Haiyo", body: "阿D 想加你为好友" });
  });

  it("the owner's own sockets hear of a change — every device of theirs, with what it is now; nobody else's, the one named included; nothing when nothing changed", async () => {
    const a = await signUp(app, "rmk_ws_a");
    const b = await signUp(app, "rmk_ws_b");
    const c = await signUp(app, "rmk_ws_c");
    await group(app, a, "推一下", [b, c]);
    const [phone, laptop, theirs, other] = [await connect(app, a), await connect(app, a), await connect(app, b), await connect(app, c)];
    await setRemark(a, b.id, "阿B");
    for (const s of [phone, laptop]) expect(await s.next((e) => e.type === "remark")).toEqual({ type: "remark", id: b.id, remark: "阿B" });
    await setRemark(a, b.id, "阿B");
    await setRemark(a, b.id, null);
    for (const s of [phone, laptop]) await s.waitFor((e) => e.type === "remark" && e.remark === null);
    // A last push after which nothing of the others can still be on its way.
    await setRemark(a, c.id, "阿C");
    await phone.waitFor((e) => e.type === "remark" && e.id === c.id);
    expect(remarkEvents(phone)).toEqual([
      { type: "remark", id: b.id, remark: "阿B" },
      { type: "remark", id: b.id, remark: null },
      { type: "remark", id: c.id, remark: "阿C" },
    ]);
    expect([remarkEvents(theirs), remarkEvents(other)]).toEqual([[], []]);
    expect(JSON.stringify([theirs.events, other.events])).not.toMatch(/阿B|阿C/);
  });
});

describe("whose it is", () => {
  it("survives an unfriend and a new friendship: it is the owner's, about the other", async () => {
    const a = await signUp(app, "rmk_un_a");
    const b = await signUp(app, "rmk_un_b");
    await befriend(app, a, b);
    await setRemark(a, b.id, "前任同事");
    expect((await api(app, a, "DELETE", `/api/friends/${b.id}`)).status).toBe(200);
    expect(await stored()).toEqual(["前任同事"]);
    expect(await syncOf(a, b.id)).toMatchObject({ remark: "前任同事" });
    await befriend(app, b, a);
    expect(await syncOf(a, b.id)).toMatchObject({ remark: "前任同事" });
    expect(find((await api(app, a, "GET", "/api/social")).json.friends, b.id)?.remark).toBe("前任同事");
  });

  it("goes with the account it names: one never verified, replaced by a new registration of its address, takes the remarks on it along", async () => {
    const a = await signUp(app, "rmk_gone_a");
    const register = async (handle: string) =>
      api(app, null, "POST", "/api/register", { inviteCode: (await makeInvite(db, { ttlHours: 1 })).code, email: "rmk_gone@example.test", password: "a long enough password", displayName: handle, handle, ...TERMS });
    expect((await register("rmk_gone_old")).status).toBe(201);
    const old = (await db.query<{ id: string }>("select id from principals where handle = 'rmk_gone_old'")).rows[0]!.id;
    expect((await setRemark(a, old, "未验证的人")).json.remark).toBe("未验证的人");
    expect((await register("rmk_gone_new")).status).toBe(201);
    expect((await db.query("select 1 from principals where id = $1", [old])).rowCount).toBe(0);
    expect(await stored()).toEqual([]);
  });
});
