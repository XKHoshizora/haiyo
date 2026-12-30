import { afterEach, describe, expect, it } from "vitest";
import { cookieHeaderFrom, signIn, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { closeAllSockets, connect, type TestSocket } from "./helpers/ws.ts";

/**
 * Whether a browser's page is in front (`Hub.inFront`): only the page knows, so it is asked over its sockets and answers. The app of a
 * phone is asked by a ping (`probe`): there a page that is not in front cannot answer one.
 */
const { app, db } = useApp({ agentWorker: false });
afterEach(closeAllSockets);

const sessionOf = async (who: Actor): Promise<string> =>
  (await db.query<{ id: string }>(`select s.id from "session" s join principals p on p.auth_user_id = s."userId" where p.id = $1 order by s."createdAt" desc limit 1`, [who.id])).rows[0]!.id;
const question = (s: TestSocket, from = 0) => s.next((e) => e.type === "front", { from });
/** `s` answers every question from now on. */
function answers(s: TestSocket, front: boolean | (() => boolean)): void {
  s.ws.on("message", (data) => {
    const e = JSON.parse(String(data)) as { type: string; ref: string };
    if (e.type === "front") s.send(JSON.stringify({ type: "front", ref: e.ref, front: typeof front === "boolean" ? front : front() }));
  });
}
async function timed(ask: Promise<boolean | null>): Promise<{ front: boolean | null; ms: number }> {
  const at = Date.now();
  return { front: await ask, ms: Date.now() - at };
}

describe("asking a browser whether its page is in front", () => {
  it("one page that says yes ends it, whatever another of the same browser says; each is asked with the same ref", async () => {
    const a = await signUp(app, "front_yes");
    const [hidden, shown] = [await connect(app, a), await connect(app, a)];
    answers(hidden, false);
    answers(shown, true);
    const { front, ms } = await timed(app.realtime.inFront(await sessionOf(a), 3000));
    expect(front).toBe(true);
    expect(ms).toBeLessThan(1000);
    const [one, two] = [await question(hidden), await question(shown)];
    expect(one).toEqual({ type: "front", ref: expect.stringMatching(/^\S{1,20}$/) });
    expect(two).toEqual(one);
  });

  it("no as soon as every page has said no", async () => {
    const a = await signUp(app, "front_no");
    for (const s of [await connect(app, a), await connect(app, a)]) answers(s, false);
    const { front, ms } = await timed(app.realtime.inFront(await sessionOf(a), 3000));
    expect(front).toBe(false);
    expect(ms).toBeLessThan(1000);
  });

  it("no when nobody answers in time: a page that is frozen, or older than the question", async () => {
    const a = await signUp(app, "front_silent");
    const [silent, hidden] = [await connect(app, a), await connect(app, a)];
    answers(hidden, false);
    const { front, ms } = await timed(app.realtime.inFront(await sessionOf(a), 200));
    expect(front).toBe(false);
    expect(ms).toBeGreaterThanOrEqual(190);
    expect(silent.isClosed).toBe(false);
  });

  it("nobody says anything, which is not a no: at once without a page, as soon as the last one asked has closed, and in time when all are silent", async () => {
    const a = await signUp(app, "front_closes");
    const session = await sessionOf(a);
    expect(await app.realtime.inFront(session, 3000)).toBeNull();
    const [one, two] = [await connect(app, a), await connect(app, a)];
    const asked = timed(app.realtime.inFront(session, 3000));
    await question(one);
    await question(two);
    one.close();
    two.close();
    const { front, ms } = await asked;
    expect(front).toBeNull();
    expect(ms).toBeLessThan(1500);
    await connect(app, a);
    expect(await app.realtime.inFront(session, 200)).toBeNull();
  });

  it("asked again while it waits, the page is asked once and both have its answer; the next question has another ref", async () => {
    const a = await signUp(app, "front_once");
    const session = await sessionOf(a);
    const s = await connect(app, a);
    let front = true;
    answers(s, () => front);
    expect(await Promise.all([app.realtime.inFront(session, 3000), app.realtime.inFront(session, 3000)])).toEqual([true, true]);
    front = false;
    expect(await app.realtime.inFront(session, 3000)).toBe(false);
    const refs = s.events.filter((e) => e.type === "front").map((e) => e.ref);
    expect(refs).toHaveLength(2);
    expect(refs[1]).not.toBe(refs[0]);
  });

  it("another browser of the same person is not asked, and answers for itself alone; nor does an answer to another question count", async () => {
    const a = await signUp(app, "front_two");
    const first = await sessionOf(a);
    const elsewhere = { ...a, cookie: cookieHeaderFrom((await signIn(app, a.email, a.password)).headers["set-cookie"]) };
    const [mine, other] = [await connect(app, a), await connect(app, elsewhere)];
    const asked = app.realtime.inFront(first, 400);
    const { ref } = await question(mine);
    other.send(JSON.stringify({ type: "front", ref, front: true }));
    mine.send(JSON.stringify({ type: "front", ref: `${ref}0`, front: true }));
    expect(await asked).toBeNull();
    expect(other.events.filter((e) => e.type === "front")).toEqual([]);
  });

  it("any other shape is ignored as every unknown message is, and the socket stays", async () => {
    const a = await signUp(app, "front_shapes");
    const s = await connect(app, a);
    const asked = app.realtime.inFront(await sessionOf(a), 400);
    const { ref } = await question(s);
    for (const wrong of [{ type: "front", ref }, { type: "front", ref, front: "true" }, { type: "front", ref: 1, front: true }, { type: "front", front: true }, { type: "front", ref, front: true, more: 1 }, { type: "front", ref: "x".repeat(60), front: true }]) s.send(JSON.stringify(wrong));
    expect(await asked).toBeNull();
    s.send(JSON.stringify({ type: "front", ref, front: true }));
    s.send(JSON.stringify({ type: "ping" }));
    expect((await s.next((e) => e.type === "pong")).type).toBe("pong");
  });
});
