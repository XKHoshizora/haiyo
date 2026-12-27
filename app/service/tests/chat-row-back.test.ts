// What brings a chat back that I took off my list (不显示该聊天): one rule, in the service's number and entry and in the web's list, compared here
// on the same database.
import { expect, it } from "vitest";
import { addDelivery } from "../src/errands/store.ts";
import { unreadTotal } from "../src/sync/unread.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";

const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, sweepMs: 3_600_000 }) }, { social: { enabled: true }, friends: { groups: true } }),
  agentWorker: false,
});

type Entry = { id: string; lastSeq: number; markedUnread?: true; hiddenSeq?: number };
type Wire = { conversationId: string; seq: number };
type Model = { conversations: Record<string, { position: number }> };
type Listed = { id: string; offList: boolean };
interface Web {
  initial(): Model;
  applySync(state: Model, sync: unknown): Model;
  applyMessage(state: Model, wire: Wire): { state: Model };
  toView(model: Model): object;
  unreadTotal(state: object): number;
  listedConvs(state: object): Listed[];
}
const from = (file: string) => import(/* @vite-ignore */ new URL(`../../web/src/${file}`, import.meta.url).href);
const web = async () => ({ ...(await from("data/model.js")), ...(await from("data/viewmodel.js")), ...(await from("state/selectors.js")) }) as Web;

const sync = async (who: Actor) => (await api(app, who, "GET", "/api/sync")).json as { unreadTotal: number; conversations: Entry[] };
const entry = async (who: Actor, chat: string) => (await api(app, who, "GET", `/api/conversations/${chat}`)).json as Entry;
const page = async (who: Actor) => (await web()).applySync((await web()).initial(), await sync(who));
const put = async (who: Actor, chat: string, what: string, body: object) => expect((await api(app, who, "PUT", `/api/conversations/${chat}/${what}`, body)).status).toBe(200);
const read = async (who: Actor, chat: string) => expect((await api(app, who, "POST", `/api/conversations/${chat}/read`, { seq: (await entry(who, chat)).lastSeq })).status).toBe(200);
const hide = async (who: Actor, chat: string) => put(who, chat, "hidden", { seq: (await entry(who, chat)).lastSeq });

/**
 * Whether `chat` is on `who`'s list, and `who`'s number: the same for the service, for a page loaded now, and for `held`, a page that was open
 * before and has since been sent the messages alone (null: none).
 */
async function seen(who: Actor, chat: string, held: Model | null = null): Promise<{ listed: boolean; number: number }> {
  const w = await web();
  const now = await sync(who);
  const said = { listed: now.conversations.find((c) => c.id === chat)!.hiddenSeq === undefined, number: now.unreadTotal };
  expect((await unreadTotal(db, who.id, app.deps.config)).total).toBe(said.number);
  expect((await entry(who, chat)).hiddenSeq === undefined).toBe(said.listed);
  const pages = [w.applySync(w.initial(), now)];
  if (held) {
    const { messages } = (await api(app, who, "GET", `/api/conversations/${chat}/messages?limit=100`)).json as { messages: Wire[] };
    pages.push([...messages].sort((a, b) => a.seq - b.seq).reduce((model, m) => (m.seq > model.conversations[chat]!.position ? w.applyMessage(model, m).state : model), held));
  }
  for (const model of pages) {
    const view = w.toView(model);
    expect({ listed: w.listedConvs(view).some((c) => c.id === chat && !c.offList), number: w.unreadTotal(view) }).toEqual(said);
  }
  return said;
}

it("a group where nobody said anything, marked and taken off, stays off the list and out of the number when it is given another name", async () => {
  const me = await signUp(app, "back_me");
  const maker = await signUp(app, "back_maker");
  const team = await group(app, maker, "群聊", [me, await signUp(app, "back_third")]);
  await put(me, team, "unread", { unread: true });
  expect(await seen(me, team)).toEqual({ listed: true, number: 1 });
  await hide(me, team);
  const held = await page(me);
  expect(await seen(me, team, held)).toEqual({ listed: false, number: 0 });

  const { lastSeq } = await entry(me, team);
  expect((await api(app, maker, "PATCH", `/api/conversations/${team}`, { title: "新名字" })).status).toBe(200);
  expect((await entry(me, team)).lastSeq).toBe(lastSeq + 1);
  expect(await seen(me, team, held)).toEqual({ listed: false, number: 0 });

  expect((await api(app, maker, "POST", `/api/conversations/${team}/messages`, { text: "在吗", clientTxn: "back_said" })).status).toBe(201);
  expect(await seen(me, team, held)).toEqual({ listed: true, number: 1 });
  // Read since, it stays; the mark is still there.
  await read(me, team);
  expect(await seen(me, team)).toEqual({ listed: true, number: 1 });
  await put(me, team, "unread", { unread: false });
  expect(await seen(me, team)).toEqual({ listed: true, number: 0 });
});

it("somebody bringing another Agent of mine into a group I took off my list brings it back: counted where I speak, not where I only watch", async () => {
  for (const speaks of [true, false]) {
    const a = await signUp(app, `pull_a${Number(speaks)}`);
    const b = await signUp(app, `pull_b${Number(speaks)}`);
    await befriend(app, a, b);
    const x = await mustCreateAgent(app, a);
    const ys = [await mustCreateAgent(app, b), await mustCreateAgent(app, b)];
    for (const y of ys) expect((await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id })).status).toBe(201);
    const made = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: [x.id, ys[0]!.id] });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    if (speaks) expect((await api(app, b, "POST", `/api/conversations/${id}/join`)).status).toBe(200);
    expect((await api(app, a, "POST", `/api/conversations/${id}/join`)).status).toBe(200);
    expect((await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "大家好", clientTxn: `pull_${Number(speaks)}` })).status).toBe(201);
    await read(b, id);
    await hide(b, id);
    const { number } = await seen(b, id);
    const held = await page(b);
    expect(await seen(b, id, held)).toEqual({ listed: false, number });

    expect((await api(app, a, "POST", `/api/agent-groups/${id}/members`, { memberIds: [ys[1]!.id] })).status).toBe(200);
    expect(await seen(b, id, held)).toEqual({ listed: true, number: number + Number(speaks) });
  }
});

it("an errand somebody brings my Agent brings its chat back, and read and then marked by hand it counts one, until I take it off again", async () => {
  const a = await signUp(app, "errand_a");
  const b = await signUp(app, "errand_b");
  const e = await seedErrand(app, { a, b, state: "open" });
  const own = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [e.y])).rows[0]!.c;
  // (Something was said there before, so that its row has a line of its own.)
  await db.query(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', '{"text":"你好"}'::jsonb from c`,
    [own, e.y],
  );
  await read(b, own);
  await hide(b, own);
  const held = await page(b);
  expect(await seen(b, own, held)).toEqual({ listed: false, number: 0 });

  await db.tx((t) => addDelivery(t, { errandId: e.errand.id, ownerId: b.id, agentId: e.y, kind: "received" }));
  app.deps.errands.afterCommit(e.errand.id);
  await app.deps.errands.idle();
  expect(await seen(b, own, held)).toEqual({ listed: true, number: 1 });
  await read(b, own);
  expect(await seen(b, own)).toEqual({ listed: true, number: 0 });
  await put(b, own, "unread", { unread: true });
  expect(await seen(b, own)).toEqual({ listed: true, number: 1 });
  await hide(b, own);
  expect(await seen(b, own)).toEqual({ listed: false, number: 0 });
});
