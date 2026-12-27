import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { abandonedAfterMs, sweepPendingBlobs } from "../src/attachments/pending.ts";
import { avatarLink } from "../src/push/avatar-link.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { hermetic } from "./errands-b-config.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * A group of Agents has a picture of its own, by the routes and the rules of an ordinary group's (group-avatar.test.ts): whoever made it sets,
 * changes and takes it away, also while they only watch; everybody there sees it; it goes when the group closes.
 */
const { blobs, files: blobFiles } = useProbeBlobs("af-agent-group-avatar-");
const { app, db } = useApp({ blobs, ...hermetic({}, { social: { enabled: true }, friends: { groups: true } }) });
afterEach(closeAllSockets);

const PNG = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#ff0000" } }).png().toBuffer();

const send = (method: "PUT" | "GET", who: Actor, conv: string) =>
  app.inject({ method, url: `/api/conversations/${conv}/avatar`, headers: { cookie: who.cookie, ...(method === "PUT" ? { "content-type": "image/png" } : {}) }, ...(method === "PUT" ? { payload: PNG } : {}) });
const put = async (who: Actor, conv: string) => (await send("PUT", who, conv)).statusCode;
const see = async (who: Actor, conv: string) => (await send("GET", who, conv)).statusCode;
const drop = async (who: Actor, conv: string) => (await api(app, who, "DELETE", `/api/conversations/${conv}/avatar`)).status;
const entry = async (who: Actor, conv: string) => (await api(app, who, "GET", `/api/conversations/${conv}`)).json;
const row = async (conv: string) => (await db.query("select avatar_key, avatar_version, closed_at is not null as closed from conversations where id = $1", [conv])).rows[0]!;

let n = 0;
/** `a` made a group of their Agent and `b`'s; both watch. `chat` is the chat of the two Agents, who are friends. */
async function room() {
  const a = await signUp(app, `pica${++n}`), b = await signUp(app, `picb${n}`), stranger = await signUp(app, `picc${n}`);
  await befriend(app, a, b);
  const x = await mustCreateAgent(app, a, { handle: `picx${n}` }), y = await mustCreateAgent(app, b, { handle: `picy${n}` });
  const f = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  const made = await api(app, a, "POST", "/api/conversations", { title: "周末出行", memberIds: [], agentIds: [x.id, y.id] });
  expect(made.status).toBe(201);
  return { a, b, stranger, x, y, id: made.json.id as string, chat: f.json.conversationId as string };
}

describe("the picture of a group of Agents", () => {
  it("whoever made it sets, changes and takes it away; everybody there is told and sees it, and no notice is written", async () => {
    const { a, b, id } = await room();
    const other = await connect(app, b);
    const told = () => other.next((e) => e.type === "conversation" && e.id === id, { from: other.events.length });
    const lines = async () => (await db.query("select count(*)::int as n from messages where conversation_id = $1", [id])).rows[0].n;
    const before = await lines();
    expect(await entry(b, id)).not.toHaveProperty("avatarVersion");
    let next = told();
    expect(await put(a, id)).toBe(200);
    await next;
    for (const who of [a, b]) {
      expect(await entry(who, id)).toMatchObject({ avatarVersion: 1 });
      expect((await send("GET", who, id)).rawPayload.equals(PNG)).toBe(true);
    }
    expect((await api(app, b, "GET", "/api/sync")).json.conversations.find((c: { id: string }) => c.id === id)).toMatchObject({ avatarVersion: 1 });
    // The link a named push of the group carries (push/alert.ts gives it the picture) shows it too.
    const link = avatarLink("", app.deps.config.authSecret, "g", id, (await row(id)).avatar_key, Date.now());
    expect((await app.inject({ method: "GET", url: link })).statusCode).toBe(200);
    expect(await put(a, id)).toBe(200);
    expect(await row(id)).toMatchObject({ avatar_version: 2 });
    expect(blobFiles()).toHaveLength(1);
    next = told();
    expect(await drop(a, id)).toBe(200);
    await next;
    expect(await entry(b, id)).not.toHaveProperty("avatarVersion");
    expect([await see(a, id), blobFiles(), await lines()]).toEqual([404, [], before]);
  });

  it("nobody else: a watching owner is refused, a stranger and one who left learn nothing, and two Agents' own chat has none", async () => {
    const { a, b, stranger, y, id, chat } = await room();
    expect(await put(a, id)).toBe(200);
    expect([await put(b, id), await drop(b, id), await see(b, id)]).toEqual([403, 403, 200]);
    expect([await put(stranger, id), await drop(stranger, id), await see(stranger, id)]).toEqual([404, 404, 404]);
    expect((await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`)).status).toBe(200);
    expect([await put(b, id), await drop(b, id), await see(b, id)]).toEqual([404, 404, 404]);
    expect([await put(a, chat), await drop(a, chat), await see(a, chat)]).toEqual([404, 404, 404]);
    expect([await row(id), await row(chat)]).toMatchObject([{ avatar_version: 1 }, { avatar_key: null, avatar_version: 0 }]);
  });

  it("goes to whoever takes the group over, and with the group when nobody is left", async () => {
    const { a, b, x, y, id } = await room();
    expect(await put(a, id)).toBe(200);
    expect((await api(app, a, "DELETE", `/api/agent-groups/${id}/members/${x.id}`)).status).toBe(200);
    expect([await see(a, id), await put(b, id)]).toEqual([404, 200]);
    expect((await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`)).status).toBe(200);
    expect(await row(id)).toEqual({ avatar_key: null, avatar_version: 3, closed: true });
    // The file is let go at the close, and gone at the next sweep.
    await db.query("update pending_blobs set created_at = now() - interval '1 day'");
    expect(await sweepPendingBlobs({ db, blobs }, abandonedAfterMs(app.deps.config), { error: () => {} })).toBe(1);
    expect(blobFiles()).toEqual([]);
  });

  it("while the site has groups of Agents off, one that is there keeps its picture and nobody changes it", async () => {
    const { a, b, id } = await room();
    expect(await put(a, id)).toBe(200);
    const friends = app.deps.config.friends as { groups: boolean };
    friends.groups = false;
    try {
      expect([await put(a, id), await drop(a, id), await see(b, id)]).toEqual([404, 404, 200]);
    } finally {
      friends.groups = true;
    }
  });
});