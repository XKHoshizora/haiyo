// An answer about my Agent's record (or an Agent's look) is held only if no answer of a request sent after it is held already: every
// read and write of a record takes its place in one order when it is sent — the sync engine's and the actions' alike (W12fin A, the
// extagents finishing review's last line, LOOK-8). A push is the latest word at the moment it comes.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDataLayer } from "../src/data/store.jsx";
import { A1, AG1, ANN, D1, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, deferred, direct, fakeTimers, fakeTransport, settle, syncOf, wire } from "./fixtures.js";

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
