import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import { insertMessage, type MessageBody, type StoredMessage } from "../src/messages/model.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { lockMessages } from "./helpers/searches.ts";

/** The days of a chat with something on them, on the reader's clock (docs/design/2026-12-31-find-in-chat.md, How 2). */

const { app, db } = useApp({ env: { SEARCH_STATEMENT_TIMEOUT_MS: "1000" } });

const ask = async (who: Actor | null, conv: string, month: string, zone?: string) => {
  const r = await app.inject({
    method: "GET", url: `/api/conversations/${conv}/days?month=${encodeURIComponent(month)}`,
    headers: { ...(who ? { cookie: who.cookie } : {}), ...(zone === undefined ? {} : { "x-time-zone": zone }) },
  });
  return { status: r.statusCode, json: r.json() };
};
/** `MM-DD` of each day with its message's number, and the month of the first. */
const days = async (who: Actor, conv: string, month: string, zone?: string) => {
  const r = await ask(who, conv, month, zone);
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  expect(r.json.days.every((d: { day: string }) => d.day.startsWith(`${month}-`))).toBe(true);
  return { days: r.json.days.map((d: { day: string; seq: number }) => [d.day.slice(5), d.seq]), first: r.json.first };
};
/** A message as another part of the service stores it, said at `at`. */
async function said(conv: string, sender: string, at: string, over: { body?: MessageBody; kind?: StoredMessage["kind"]; removed?: boolean } = {}): Promise<number> {
  const m = await db.tx(async (t) => {
    await lockConversation(t, conv);
    return insertMessage(t, conv, sender, over.kind ?? "text", over.body ?? { text: at }, null);
  });
  await db.query("update messages set created_at = $2, removed_at = case when $3 then now() end where id = $1", [m.id, at, over.removed === true]);
  return m.seq;
}
/** Two friends and their chat, whose own beginning lies long before what is said in a test. */
async function pair() {
  const [alice, bob] = [await signUp(app, "alice"), await signUp(app, "bob")];
  const { conversationId: dm } = await befriend(app, alice, bob);
  await db.query("update messages set created_at = '2020-01-01T00:00:00Z' where conversation_id = $1", [dm]);
  return { alice, bob, dm };
}

describe("a day", () => {
  it("is one of the reader's clock: from its midnight up to the next, with the first message on it", async () => {
    const { alice, bob, dm } = await pair();
    const seqs: number[] = [];
    for (const at of [
      "2026-09-30T15:59:59.999Z", // Shanghai: the last of September
      "2026-09-30T16:00:00.000Z", // Shanghai: the first of October
      "2026-10-01T03:59:59.999Z", // New York: still September
      "2026-10-01T04:00:00.000Z",
      "2026-10-05T12:00:00.000Z",
      "2026-10-05T12:00:01.000Z",
      "2026-10-31T15:59:59.999Z", // Shanghai: the last of October
      "2026-10-31T16:00:00.000Z", // Shanghai: November; New York: noon
      "2026-11-01T04:30:00.000Z", // New York: the first of November
    ]) seqs.push(await said(dm, seqs.length % 2 === 0 ? alice.id : bob.id, at));
    const [s0, s1, s2, s3, s4, , s6, s7, s8] = seqs;
    expect(await days(alice, dm, "2026-10", "Asia/Shanghai")).toEqual({ days: [["10-01", s1], ["10-05", s4], ["10-31", s6]], first: "2026-09" });
    expect(await days(alice, dm, "2026-09", "Asia/Shanghai")).toEqual({ days: [["09-30", s0]], first: "2026-09" });
    expect(await days(alice, dm, "2026-11", "Asia/Shanghai")).toEqual({ days: [["11-01", s7]], first: "2026-09" });
    expect(await days(bob, dm, "2026-10", "America/New_York")).toEqual({ days: [["10-01", s3], ["10-05", s4], ["10-31", s6]], first: "2026-09" });
    expect(await days(bob, dm, "2026-09", "America/New_York")).toEqual({ days: [["09-30", s0]], first: "2026-09" });
    expect(await days(bob, dm, "2026-11", "America/New_York")).toEqual({ days: [["11-01", s8]], first: "2026-09" });
    expect(await days(bob, dm, "2026-10", "UTC")).toEqual({ days: [["10-01", s2], ["10-05", s4], ["10-31", s6]], first: "2026-09" });
    // Months with nothing in them, before the first, after the last and far off.
    for (const month of ["2026-08", "2026-12", "1999-01", "2999-12"]) expect(await days(bob, dm, month, "UTC")).toEqual({ days: [], first: "2026-09" });
  });

  it("is as long as the clock makes it where the clock changes, also over midnight", async () => {
    const { alice, dm } = await pair();
    // New York: the 8th of March has 23 hours, the 1st of November 25.
    const spring = [await said(dm, alice.id, "2026-03-08T04:59:59Z"), await said(dm, alice.id, "2026-03-08T05:00:00Z"), await said(dm, alice.id, "2026-03-09T03:59:59Z"), await said(dm, alice.id, "2026-03-09T04:00:00Z")];
    // Beirut: at midnight of the 29th the clock goes to one.
    const beirut = [await said(dm, alice.id, "2026-03-28T21:59:59Z"), await said(dm, alice.id, "2026-03-28T22:00:00Z"), await said(dm, alice.id, "2026-03-29T20:59:59Z"), await said(dm, alice.id, "2026-03-29T21:00:00Z")];
    const autumn = [await said(dm, alice.id, "2026-11-01T03:59:59Z"), await said(dm, alice.id, "2026-11-01T04:00:00Z"), await said(dm, alice.id, "2026-11-02T04:59:59Z"), await said(dm, alice.id, "2026-11-02T05:00:00Z")];
    const inMonth = async (month: string, zone: string, of: number[]) => (await days(alice, dm, month, zone)).days.filter(([, seq]: [string, number]) => of.includes(seq));
    expect(await inMonth("2026-03", "America/New_York", spring)).toEqual([["03-07", spring[0]], ["03-08", spring[1]], ["03-09", spring[3]]]);
    expect(await inMonth("2026-11", "America/New_York", autumn)).toEqual([["11-01", autumn[1]], ["11-02", autumn[3]]]);
    expect(await inMonth("2026-10", "America/New_York", autumn)).toEqual([["10-31", autumn[0]]]);
    expect(await inMonth("2026-03", "Asia/Beirut", beirut)).toEqual([["03-28", beirut[0]], ["03-29", beirut[1]], ["03-30", beirut[3]]]);
  });

  it("is counted on the clock the call names, else on the one the account keeps, else on UTC", async () => {
    const { alice, bob, dm } = await pair();
    await said(dm, bob.id, "2026-10-05T20:00:00Z");
    const day = async (who: Actor, zone?: string) => (await days(who, dm, "2026-10", zone)).days[0][0];
    expect([await day(alice), await day(alice, "Asia/Tokyo"), await day(alice, "Nowhere/Town"), await day(alice, "")]).toEqual(["10-05", "10-06", "10-05", "10-05"]);
    // Asked for on another clock, the account's stays what it was.
    expect(await day(alice)).toBe("10-05");
    await app.inject({ method: "GET", url: "/api/sync", headers: { cookie: alice.cookie, "x-time-zone": "Asia/Shanghai" } });
    expect([await day(alice), await day(alice, "Nowhere/Town"), await day(alice, "UTC"), await day(bob)]).toEqual(["10-06", "10-06", "10-05", "10-05"]);
  });
});

describe("what makes a day one", () => {
  it("is what a search could find: no notice, nothing taken back or removed, nothing that says nothing, nothing from before the reader came", async () => {
    const { alice, bob } = await pair();
    const carol = await signUp(app, "carol");
    await befriend(app, alice, carol);
    const g = await group(app, alice, "饭搭子", [bob, carol]);
    await db.query("update messages set created_at = '2026-10-01T00:00:00Z' where conversation_id = $1", [g]);
    const notice = (at: string) => said(g, alice.id, at, { kind: "system", body: { event: "group_renamed", title: "x" } as unknown as MessageBody });
    const gone = (at: string) => said(g, bob.id, at, { body: { removed: true }, removed: true });
    await notice("2026-10-02T10:00:00Z");
    await gone("2026-10-03T10:00:00Z");
    await said(g, bob.id, "2026-10-04T10:00:00Z", { body: { text: " \n", attachment: { id: randomUUID(), inline: true, removed: true } } as unknown as MessageBody });
    // On this one the first that counts comes after three that do not.
    await notice("2026-10-05T08:00:00Z");
    await gone("2026-10-05T09:00:00Z");
    const words = await said(g, bob.id, "2026-10-05T11:00:00Z");
    await said(g, bob.id, "2026-10-05T12:00:00Z");
    const file = await said(g, bob.id, "2026-10-06T10:00:00Z", { kind: "file", body: { text: "", attachment: { id: randomUUID(), name: "a.txt", size: 1, inline: false } } });
    const forward = await said(g, bob.id, "2026-10-07T10:00:00Z", { kind: "forward", body: { forwarded: { lines: [{ senderId: alice.id, at: "2026-10-01T00:00:00.000Z", text: "说过的" }] } } as unknown as MessageBody });
    const all = [["10-05", words], ["10-06", file], ["10-07", forward]];
    expect(await days(alice, g, "2026-10", "UTC")).toEqual({ days: all, first: "2026-10" });
    // carol, as somebody who came after the words of the fifth.
    await db.query("update memberships set joined_seq = $3 where conversation_id = $1 and principal_id = $2", [g, carol.id, words]);
    expect(await days(carol, g, "2026-10", "UTC")).toEqual({ days: [["10-05", words + 1], ...all.slice(1)], first: "2026-10" });
    await db.query("update memberships set joined_seq = $3 where conversation_id = $1 and principal_id = $2", [g, carol.id, file]);
    expect(await days(carol, g, "2026-10", "UTC")).toEqual({ days: all.slice(2), first: "2026-10" });
    await db.query("update memberships set joined_seq = $3 where conversation_id = $1 and principal_id = $2", [g, carol.id, forward]);
    expect(await days(carol, g, "2026-10", "UTC")).toEqual({ days: [], first: null });
    // The same on words that are locked.
    await lockMessages(db);
    expect(await days(alice, g, "2026-10", "UTC")).toEqual({ days: all, first: "2026-10" });
  });

  it("the first month is that of the first message by number, on the reader's clock, whichever month is asked for", async () => {
    const { alice, bob, dm } = await pair();
    expect(await days(alice, dm, "2026-10", "UTC")).toEqual({ days: [], first: null });
    await said(dm, bob.id, "2026-09-30T20:00:00Z");
    await said(dm, bob.id, "2026-12-03T20:00:00Z");
    for (const month of ["2026-08", "2026-10", "2027-01"]) {
      expect(await days(alice, dm, month, "UTC")).toEqual({ days: [], first: "2026-09" });
      expect((await days(alice, dm, month, "Asia/Shanghai")).first).toBe("2026-10");
    }
  });
});

describe("who may ask, and for how long", () => {
  it("a month that is none is 400; whoever is not in the chat now finds none", async () => {
    const { alice, bob, dm } = await pair();
    const outsider = await signUp(app, "outsider");
    await said(dm, bob.id, "2026-10-05T20:00:00Z");
    for (const month of ["", "2026", "2026-13", "2026-00", "2026-1", "26-10", "2026-10-01", "0000-01", "9999-12", "2026-1０", " 2026-10", "2026-10\n"]) {
      expect([month, await ask(alice, dm, month)]).toEqual([month, { status: 400, json: { error: "invalid_request" } }]);
    }
    const none = await app.inject({ method: "GET", url: `/api/conversations/${dm}/days`, headers: { cookie: alice.cookie } });
    expect(none.statusCode).toBe(400);
    expect((await ask(null, dm, "2026-10")).status).toBe(401);
    expect(await ask(outsider, dm, "2026-10")).toEqual({ status: 404, json: { error: "not_found" } });
    expect(await ask(alice, randomUUID(), "2026-10")).toEqual({ status: 404, json: { error: "not_found" } });
    await befriend(app, alice, outsider);
    const g = await group(app, alice, "散伙饭", [bob, outsider]);
    expect((await ask(bob, g, "2026-10")).status).toBe(200);
    expect((await api(app, alice, "DELETE", `/api/conversations/${g}/members/${bob.id}`)).status).toBeLessThan(300);
    expect((await ask(bob, g, "2026-10")).status).toBe(404);
  });

  it("is cut off with 503 busy at the time a search's statement has", async () => {
    const { alice, dm } = await pair();
    const holder = await db.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("lock table messages in access exclusive mode");
      expect(await ask(alice, dm, "2026-10", "UTC")).toEqual({ status: 503, json: { error: "busy" } });
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect((await ask(alice, dm, "2026-10", "UTC")).status).toBe(200);
  });
});
