// An answer about my Agent's record (or an Agent's look) is held only if no answer of a request sent after it is held already: every
// read and write of a record takes its place in one order when it is sent — the sync engine's and the actions' alike (W12fin A, the
// extagents finishing review's last line, LOOK-8). A push is the latest word at the moment it comes.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDataLayer } from "../src/data/store.jsx";
import { applyMyName, applySync, initial } from "../src/data/model.js";
import { createOrder, holdNames, nameKey } from "../src/data/order.js";
import { A1, AG1, ANN, BO, D1, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, deferred, direct, fakeTimers, fakeTransport, settle, syncOf, wire } from "./fixtures.js";

const NOW = new Date(2026, 10, 16, 12, 0).getTime();
// (Someone else's Agent.)
const OAG = "00000000-0000-4000-8000-0000000000c2";
const LOCAL = { product: "claude_code", family: "local", route: "cli", form: "full", billing: "key", bound: true, online: true, machine: "Mei 的笔记本" };
const ext = (fields = {}) => agentOf(AG1, { external: { ...LOCAL, ...fields } });

const sync = () => syncOf([agentConv(A1, AG1, { lastSeq: 1, readSeq: 1 }), direct(D1, ANN)], [wire(A1, 1, AG1, "你好")], [...PRINCIPALS, agentPrincipal()]);

let layers = [];
afterEach(() => {
  for (const l of layers) l.stop();
  layers = [];
});

async function loaded({ api = {}, agents = () => ({ agents: [ext()] }), agent = () => ext() } = {}) {
  const transport = fakeTransport({ sync, agents, agent });
  const timers = fakeTimers();
  const layer = createDataLayer({ transport, api, timers, now: () => NOW, random: () => 0.5, uuid: () => "tx-1" });
  layers.push(layer);
  layer.start();
  await settle();
  return { layer, actions: layer.actions, transport, timers, model: () => layer.getSnapshot().model };
}

/** The sync engine's own read of the list, sent now (a reconnect) and answered when the test says. */
async function backgroundList(app) {
  const answer = deferred();
  app.transport.handlers.agents = () => answer.promise;
  app.transport.socket.drop(1006);
  app.timers.advance(60_000);
  await settle();
  return answer;
}

describe("my Agents' records: an older answer never replaces a newer one", () => {
  it("W12fin A: 断开 confirmed while the background list loads, its own read again failing — the older list does not bring 已连接 back", async () => {
    const listAgents = vi.fn(async () => {
      throw apiError(500, "internal");
    });
    const app = await loaded({ api: { listAgents } });
    expect(app.model().agents[AG1].external.bound).toBe(true);
    const older = await backgroundList(app);
    await app.actions.confirmExternal(AG1, { bound: false, online: undefined });
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(app.model().agents[AG1].external.bound).toBe(false);
    older.resolve({ agents: [ext({ bound: true })] });
    await settle();
    expect(app.model().agents[AG1].external.bound).toBe(false);
    expect(app.model().agents[AG1].external).not.toHaveProperty("online");
  });

  it("a read sent after the confirmed change is held as it answers", async () => {
    const app = await loaded({ api: { listAgents: vi.fn(async () => ({ agents: [ext({ bound: false, online: false, machine: "新电脑" })] })) } });
    await app.actions.confirmExternal(AG1, { bound: false, online: undefined });
    await settle();
    expect(app.model().agents[AG1].external).toMatchObject({ bound: false, online: false, machine: "新电脑" });
  });

  it("a second read that fails does not throw away the first one's answer that came after it was sent", async () => {
    const first = deferred();
    const second = deferred();
    const listAgents = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const app = await loaded({ api: { listAgents } });
    const a = app.actions.loadAgents();
    const b = app.actions.loadAgents();
    first.resolve({ agents: [ext({ machine: "第一次读到的" })] });
    await a;
    second.reject(apiError(500, "internal"));
    await b;
    expect(app.model().agents[AG1].external.machine).toBe("第一次读到的");
    // …and the older of two answers that both came never replaces the newer one.
    const third = deferred();
    const fourth = deferred();
    listAgents.mockReturnValueOnce(third.promise).mockReturnValueOnce(fourth.promise);
    const c = app.actions.loadAgents();
    const d = app.actions.loadAgents();
    fourth.resolve({ agents: [ext({ machine: "后发的" })] });
    await d;
    third.resolve({ agents: [ext({ machine: "先发的" })] });
    await c;
    expect(app.model().agents[AG1].external.machine).toBe("后发的");
  });

  it("an Agent just made is not dropped by a list read sent before it was made that answers after", async () => {
    const NEW = "00000000-0000-4000-8000-0000000000a9";
    const app = await loaded({ api: { createAgent: vi.fn(async () => agentOf(NEW, { handle: "fresh", name: "新的" })) } });
    const older = await backgroundList(app);
    await app.actions.createAgent({ handle: "fresh", name: "新的" });
    expect(app.model().agents[NEW]?.name).toBe("新的");
    older.resolve({ agents: [ext()] });
    await settle();
    expect(app.model().agents[NEW]?.name).toBe("新的");
    expect(app.model().agents[AG1]).toBeTruthy();
  });

  it("a write's answer that comes after the read an `agent` push asked for (sent later) does not replace it", async () => {
    const paused = deferred();
    const app = await loaded({ api: { pauseAgent: vi.fn(() => paused.promise) } });
    const pressing = app.actions.pauseAgent(AG1);
    // Meanwhile the Agent changed again elsewhere (renamed, and paused): its push, and the record read for it.
    app.transport.handlers.agent = () => agentOf(AG1, { paused: true, name: "改过名的", external: LOCAL });
    app.transport.socket.emit({ type: "agent", id: AG1 });
    await settle();
    expect(app.model().agents[AG1].name).toBe("改过名的");
    paused.resolve(agentOf(AG1, { paused: true, external: LOCAL }));
    await pressing;
    expect(app.model().agents[AG1].name).toBe("改过名的");
  });
});

describe("LOOK-8: a late HTTP answer never replaces a newer word on a look", () => {
  const LOOK = { revision: 4, state: "shown", description: "", source: null, job: "queued", held: false, writer: true };

  it("the 形象 upload's answer that comes after its description was written (the record read for the push) leaves the description", async () => {
    const put = deferred();
    const app = await loaded({ api: { putAgentLook: vi.fn(() => put.promise) } });
    const uploading = app.actions.uploadAgentLook(AG1, new Blob(["x"]), () => {});
    app.transport.handlers.agent = () => agentOf(AG1, { external: LOCAL, look: { ...LOOK, description: "短发，戴眼镜。", source: "writer", job: "idle" } });
    app.transport.socket.emit({ type: "agent", id: AG1 });
    await settle();
    expect(app.model().agents[AG1].look).toMatchObject({ job: "idle", description: "短发，戴眼镜。" });
    put.resolve({ look: LOOK });
    await uploading;
    expect(app.model().agents[AG1].look).toMatchObject({ job: "idle", description: "短发，戴眼镜。" });
    expect(app.model().lookRevisions[AG1]).toBe(4);
  });

  it("a search's answer that comes after the look was withdrawn (its push) does not show the look again", async () => {
    const found = deferred();
    const annbot = (lookRevision) => ({ ...agentPrincipal(OAG, "annbot", "安的助手"), lookRevision });
    const searchPrincipals = vi.fn().mockReturnValueOnce(found.promise);
    const app = await loaded({ api: { searchPrincipals } });
    const searching = app.actions.searchPrincipals("ann");
    app.transport.socket.emit({ type: "principal", id: OAG, lookRevision: 0 });
    await settle();
    found.resolve({ circle: [annbot(7)], exact: null });
    await searching;
    expect(app.model().lookRevisions[OAG] ?? 0).toBe(0);
    // A search sent after the push is held as it answers (the look shown again since).
    searchPrincipals.mockResolvedValueOnce({ circle: [annbot(8)], exact: null });
    await app.actions.searchPrincipals("ann");
    expect(app.model().lookRevisions[OAG]).toBe(8);
  });
});

describe("what somebody is called: the newest word on it, whichever answer comes last", () => {
  const before = () => syncOf([direct(D1, ANN, { lastSeq: 60, readSeq: 60 })], [wire(D1, 60, ANN, "好的")], PRINCIPALS);
  const renamed = (id, displayName) => ({ type: "principal", id, avatarVersion: 0, handle: "ann", displayName });
  // An answer made before the rename: 小安 as she was.
  const was = Object.fromEntries(PRINCIPALS.map((p) => [p.id, p]));
  const page = (from, to) => ({ messages: Array.from({ length: to - from + 1 }, (_, i) => wire(D1, from + i, ANN, "在")), principals: was, nextBefore: from });
  const names = (app, id = ANN) => app.model().principals[id].displayName;
  const open = async (options = {}) => {
    const app = await loaded(options);
    app.transport.handlers.sync = () => ({ ...before(), short: [D1] });
    app.transport.socket.drop(1006);
    app.timers.advance(60_000);
    await settle();
    expect(names(app)).toBe("小安");
    return app;
  };

  it.each([
    ["an older page of messages", "listMessages", (a) => a.loadOlder(D1), () => page(10, 59)],
    ["the messages around one found", "listMessages", (a) => a.jumpToMessage(D1, 20), () => page(1, 40)],
    ["one message found", "getMessage", (a) => a.foundMessage(D1, 5), () => ({ message: wire(D1, 5, ANN, "在"), principals: was })],
    ["a message fetched again", "getMessage", (a) => a.refreshMessage(D1, 60), () => ({ message: wire(D1, 60, ANN, "好的"), principals: was })],
    ["a search", "searchAll", (a) => a.searchAll({ q: "在" }), () => ({ messages: [wire(D1, 5, ANN, "在")], principals: was, nextBefore: null })],
  ])("%s asked for before a rename and answered after it does not bring the former name back", async (_, route, act, answerOf) => {
    const answer = deferred();
    const asked = vi.fn(() => answer.promise);
    const app = await open({ api: { [route]: asked } });
    const first = act(app.actions);
    await settle();
    expect(asked).toHaveBeenCalledTimes(1);
    app.transport.socket.emit(renamed(ANN, "安安"));
    app.transport.socket.emit({ type: "remark", id: BO, remark: "老波" });
    answer.resolve(answerOf());
    await first;
    expect(names(app)).toBe("安安");
    // (So with a 备注名 I gave somebody meanwhile, on another device of mine.)
    expect(app.model().principals[BO]).toMatchObject({ remark: "老波", displayName: "阿波" });
  });

  it("a page asked for after the rename says the newer name (a push that was missed)", async () => {
    const app = await open({ api: { getMessage: vi.fn(async () => ({ message: wire(D1, 5, ANN, "在"), principals: { ...was, [ANN]: { ...was[ANN], displayName: "安小安" } } })) } });
    app.transport.socket.emit(renamed(ANN, "安安"));
    await app.actions.foundMessage(D1, 5);
    expect(names(app)).toBe("安小安");
  });

  it("a rename during a break is told by the snapshot: an answer asked for before the break does not undo it", async () => {
    const answer = deferred();
    const app = await open({ api: { getMessage: vi.fn(() => answer.promise) } });
    const asking = app.actions.foundMessage(D1, 5);
    app.transport.handlers.sync = () => syncOf(before().conversations, before().messages, PRINCIPALS.map((p) => (p.id === ANN ? { ...p, displayName: "安安" } : p)));
    app.transport.socket.drop(1006);
    app.timers.advance(60_000);
    await settle();
    expect(names(app)).toBe("安安");
    answer.resolve({ message: wire(D1, 5, ANN, "在"), principals: was });
    await asking;
    expect(names(app)).toBe("安安");
  });

  it("a friend I have no conversation with is held by the list of friends alone: renamed there at once, and still after a list that was on its way", async () => {
    const DORA = "00000000-0000-4000-8000-0000000000d9";
    const friend = { id: DORA, handle: "dora", displayName: "朵拉", avatarVersion: 0 };
    const list = () => ({ friends: [friend], incoming: [], outgoing: [], blocked: [] });
    const app = await open();
    app.transport.handlers.social = list;
    app.actions.refreshSocial();
    await settle();
    app.transport.socket.emit(renamed(DORA, "朵朵"));
    expect(app.model().social.friends[0].displayName).toBe("朵朵");
    const answer = deferred();
    app.transport.handlers.social = () => answer.promise;
    app.actions.refreshSocial();
    await settle();
    app.transport.socket.emit(renamed(DORA, "多多"));
    answer.resolve(list());
    await settle();
    expect(app.model().social.friends[0].displayName).toBe("多多");
  });

  it("an answer a page keeps for itself tells the rest of the page: a search's person, an Agent friend's owner", async () => {
    const found = { circle: [{ ...was[ANN], displayName: "安安" }] };
    const card = { id: OAG, handle: "bo.chef", displayName: "厨师", ownerId: BO, ownerName: "波波" };
    const app = await open({ api: { searchPrincipals: vi.fn(async () => found), listAgentFriends: vi.fn(async () => ({ friends: [{ id: "f", friend: card }], sent: [], received: [] })) } });
    await app.actions.searchPrincipals("安");
    expect(names(app)).toBe("安安");
    await app.actions.listAgentFriends();
    expect(names(app, BO)).toBe("波波");
  });

  const since = "2026-11-16T01:00:00.000Z";
  /** BO's Agent as a request of my Agent AG1 names it — its id stands beside its name (`agentId`) —, and as one that waits on AG1 does. */
  const asked = (displayName) => ({ mine: [{ agentId: OAG, subjectId: AG1, state: "requested", conversationId: null, since, until: null, ended: null, agent: { handle: "bo.chef", displayName, ownerName: "阿波" } }], waiting: [] });
  const waits = (displayName) => ({ mine: [], waiting: [{ agentId: AG1, subject: { id: OAG, handle: "bo.chef", displayName, avatarVersion: 0, kind: "agent", ownerId: BO, ownerName: "阿波" }, since, until: "2026-11-19T01:00:00.000Z" }] });
  /** The page with `requests` held (`principals`: who the snapshot names besides). */
  const openAsking = async (requests, api = {}, principals = []) => {
    const app = await open({ api });
    app.transport.handlers.agentContacts = () => requests;
    app.transport.handlers.sync = () => ({ ...before(), principals: [...PRINCIPALS, ...principals], social: { enabled: true } });
    app.transport.socket.drop(1006);
    app.timers.advance(60_000);
    await settle();
    expect(app.model().agentContacts).toEqual(requests);
    return app;
  };

  it.each([
    ["my own Agent's request", asked, (m) => m.agentContacts.mine[0].agent],
    ["a request that waits on an Agent of mine", waits, (m) => m.agentContacts.waiting[0].subject],
  ])("an Agent held by %s alone: renamed there at once, by a push and by whatever answer names it, and still after a list that was on its way", async (_what, requests, entry) => {
    let found = "大厨";
    const app = await openAsking(requests("厨师"), {
      searchPrincipals: vi.fn(async () => ({ circle: [{ id: OAG, handle: "bo.chef", displayName: found, kind: "agent", ownerId: BO, ownerName: "阿波" }] })),
      setRemark: vi.fn(async (id, remark) => ({ id, remark })),
    });
    app.transport.socket.emit({ type: "principal", id: OAG, avatarVersion: 0, handle: "bo.chef", displayName: "主厨" });
    expect(entry(app.model()).displayName).toBe("主厨");
    await app.actions.searchPrincipals("厨");
    expect(entry(app.model()).displayName).toBe("大厨");
    // Asked for before the next search, and before the 备注名 I give; answered after both.
    const answer = deferred();
    app.transport.handlers.agentContacts = () => answer.promise;
    app.actions.refreshSocial();
    await settle();
    found = "掌勺";
    await app.actions.searchPrincipals("厨");
    await app.actions.setRemark(OAG, "阿波家的");
    const older = requests("大厨");
    answer.resolve(older);
    await settle();
    expect(app.model().agentContacts).not.toBe(older);
    expect(entry(app.model())).toMatchObject({ displayName: "掌勺", remark: "阿波家的" });
  });

  it("such a request's row tells the rest of the page: its Agent is called so wherever it is held", async () => {
    const app = await openAsking(asked("厨师"), {}, [agentPrincipal(OAG, "bo.chef", "厨师")]);
    expect(names(app, OAG)).toBe("厨师");
    app.transport.handlers.agentContacts = () => asked("大厨");
    app.actions.refreshSocial();
    await settle();
    expect(names(app, OAG)).toBe("大厨");
  });

  it.each([
    ["my name", "updateMe", async () => ({ displayName: "美美" }), (a) => a.updateDisplayName("美美"), ME_ID, { displayName: "美美" }],
    ["my account name", "updateHandle", async () => ({ handle: "mei_new" }), (a) => a.changeHandle("mei_new"), ME_ID, { handle: "mei_new" }],
    ["my 备注名 for somebody", "setRemark", async () => ({ id: ANN, remark: "安安" }), (a) => a.setRemark(ANN, "安安"), ANN, { displayName: "小安", remark: "安安" }],
  ])("%s, just taken by the service: an answer asked for before does not bring the old one back, the push of it not here yet", async (_what, route, taken, change, id, now) => {
    const answer = deferred();
    const app = await open({ api: { [route]: vi.fn(taken), getMessage: vi.fn(() => answer.promise) } });
    const asking = app.actions.foundMessage(D1, 5);
    await settle();
    await change(app.actions);
    expect(app.model().principals[id]).toMatchObject(now);
    answer.resolve({ message: wire(D1, 5, ANN, "在"), principals: was });
    await asking;
    expect(app.model().principals[id]).toMatchObject(now);
    if (id === ME_ID) expect(app.model().me).toMatchObject(now);
  });

  it("so too where no conversation of mine names me yet: a snapshot that was on its way leaves me my new name", () => {
    const order = createOrder();
    const older = syncOf([], [], []);
    const ticket = order.send();
    const held = applyMyName(applySync(initial(), older), "美美");
    order.word(nameKey(ME_ID));
    expect(held.principals[ME_ID]).toBeUndefined();
    expect(holdNames(order, held, applySync(held, older), [older.me], ticket).me.displayName).toBe("美美");
  });
});
