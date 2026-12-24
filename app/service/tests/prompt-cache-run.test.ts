import { afterEach, describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { CARE, OWN_WORDS_TURN } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import { PROTOCOLS } from "../src/config.ts";
import { createModelGateway, type ModelCall } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { markOf, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { protocolStub, scriptedGateway, STUB_MODEL, type ScriptedGateway } from "./helpers/models.ts";
import { hermetic } from "./errands-b-config.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * Through the port and the worker: what a reply's calls say of the prompt cache, and that two replies in a row really share what is
 * said to be shared, on the bytes each vendor is sent.
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
afterEach(async () => { await closeAllSockets(); });

function workerOf(gateway: ScriptedGateway, promptCache: "on" | "off" = "on"): AgentWorker {
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  const config = { ...app.deps.config, reply: { ...app.deps.config.reply, promptCache } };
  const toolbox = createToolbox({ db: pool, blobs, searches, config, log: app.log });
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox });
  return createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
}

let txn = 0;
async function say(who: Actor, conv: string, text: string): Promise<void> {
  expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `pc${++txn}` })).status).toBe(201);
}
let n = 0;
async function owned(over: Record<string, unknown> = {}) {
  const tag = `pc${++n}`;
  const owner = await signUp(app, tag);
  const agent = await mustCreateAgent(app, owner, { handle: `${tag}_bot`, name: "小助手", model: { source: "site", id: "fast" }, persona: "简短地回答。", ...over });
  return { owner, agent, own: agent.conversationId as string };
}
/** Each text said by its owner and answered, one run each: the calls those runs made. */
async function talk(worker: AgentWorker, models: ScriptedGateway, owner: Actor, conv: string, texts: string[]): Promise<ModelCall[]> {
  const from = models.calls.length;
  for (const text of texts) {
    await say(owner, conv, text);
    expect(await worker.runOnce()).toBe(true);
  }
  return models.calls.slice(from);
}

describe("the deployment's switch", () => {
  it("is on unless the deployment turns it off, and takes nothing else", () => {
    const of = (value: object) => hermetic({ REPLY: JSON.stringify(value) }).config.reply;
    expect(hermetic({}).config.reply?.promptCache).toBe("on");
    expect(of({ promptCache: "off" })).toEqual({ unkeptPromise: "on", unkeptPromiseAt: 0.7, promptCache: "off", window: "off" });
    for (const other of ["observe", true, ""]) expect(() => of({ promptCache: other })).toThrow();
  });

  it("off: the day stands where it always did and the call says nothing of a cache", async () => {
    const { owner, own } = await owned();
    const models = scriptedGateway().reply("一").reply("二");
    const calls = await talk(workerOf(models, "off"), models, owner, own, ["第一个问题", "第二个问题"]);
    for (const call of calls) {
      expect(Object.hasOwn(call, "cachePrefix")).toBe(false);
      expect(call.system.split("\n")[1]).toMatch(/^今天是/);
      expect(call.systemWithoutTools!.split("\n")[1]).toMatch(/^今天是/);
    }
  });

  it("on: both texts end their lasting part after the persona and what goes before it, and all but the newest question is finished history", async () => {
    const { owner, own } = await owned();
    const models = scriptedGateway().reply("一").reply("二");
    const calls = await talk(workerOf(models), models, owner, own, ["第一个问题", "第二个问题"]);
    expect(calls.map((c) => [c.messages.length, c.cachePrefix!.turns])).toEqual([[1, 0], [3, 2]]);
    for (const { system, systemWithoutTools, cachePrefix } of calls) {
      expect(system.slice(0, cachePrefix!.system).endsWith(`\n\n简短地回答。\n\n${CARE}`)).toBe(true);
      expect(systemWithoutTools!.slice(0, cachePrefix!.withoutTools).endsWith(`\n\n简短地回答。\n\n${CARE}`)).toBe(true);
      expect(cachePrefix!.system).toBeGreaterThan(cachePrefix!.withoutTools!);
    }
  });
});

it("two replies in a row share everything before the newest question on each of the four wires", async () => {
  const { owner, own } = await owned();
  const models = scriptedGateway().reply("1").reply("2").reply("3");
  const calls = (await talk(workerOf(models), models, owner, own, ["one question", "another question", "last question"])).slice(-2);
  const stub = await protocolStub();
  const wire = createModelGateway({ calls: createSlots(1), allowInsecureLocal: true });
  try {
    for (const protocol of PROTOCOLS) {
      stub.reset();
      for (const { system, systemWithoutTools, messages, tools, cachePrefix } of calls) {
        for await (const _ of wire.stream({
          protocol, system, systemWithoutTools, messages, tools, cachePrefix, model: STUB_MODEL, baseUrl: stub.baseUrl,
          apiKey: "stub", reasoning: "none", maxOutputTokens: 128, signal: new AbortController().signal,
        }));
      }
      // The wire itself, not a list of its parts: the shorter request up to its newest question begins the longer one.
      const [first, next] = stub.requests.map((r) => {
        expect(r.raw.match(/"cache_control"/g)?.length ?? 0).toBe(protocol === "anthropic" ? 2 : 0);
        const { body } = r;
        // The hint on the history has moved on. It is a mark on the place, not a part of the text.
        const turns = body.messages ?? body.input ?? body.contents;
        if (protocol === "anthropic") for (const t of turns) delete t.content.at(-1).cache_control;
        return JSON.stringify([body.tools, body.system ?? body.systemInstruction, turns]);
      });
      const question = first!.lastIndexOf("another question");
      expect(question).toBeGreaterThan(0);
      expect([protocol, next!.startsWith(first!.slice(0, question))]).toEqual([protocol, true]);
    }
  } finally {
    await stub.close();
  }
});

it("every round of a reply keeps the same places, so the second one reads what the first one wrote", async () => {
  const { owner, own } = await owned();
  const models = scriptedGateway().reply("一").callTools([{ name: "current_time", input: {} }]).reply("二");
  const [, first, second] = await talk(workerOf(models), models, owner, own, ["第一个问题", "现在几点？"]);
  expect(second!.steps?.length).toBe(1);
  expect(second!.cachePrefix).toEqual(first!.cachePrefix);
  expect([second!.system === first!.system, second!.messages === first!.messages]).toEqual([true, true]);
});

it("a proposal that came without words is shown back once, outside the finished history and, where the reply had tools, outside any cache", async () => {
  const BARE = "<af-persona>说话简短。</af-persona>";
  for (const tools of [true, false]) {
    const { owner, own } = await owned({ persona: "" });
    const models = scriptedGateway();
    const off = { ...app.deps.config.tools };
    if (!tools) app.deps.config.tools.enabled = false;
    try {
      const calls = await talk(workerOf(models.reply("你好，怎么称呼？").reply(BARE).reply("这是我写的设定。")), models, owner, own, ["你好", "写好了就给我看"]);
      const [made, asked] = calls.slice(-2);
      expect(asked!.messages.at(-1)!.parts).toEqual([{ type: "text", text: OWN_WORDS_TURN }]);
      expect(asked!.messages.length).toBe(made!.messages.length + 2);
      expect(made!.cachePrefix!.turns).toBe(2);
      expect(asked!.cachePrefix).toEqual(tools ? undefined : made!.cachePrefix);
    } finally {
      app.deps.config.tools.enabled = off.enabled;
    }
  }
});

it("in a group the lasting part ends before the run's mark and no old turn is offered again", async () => {
  const { owner, agent } = await owned();
  const [mia, ned] = [await signUp(app, "pcmia"), await signUp(app, "pcned")];
  const g = await group(app, owner, "周末", [mia, ned]);
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBeLessThan(300);
  const models = scriptedGateway().reply("一").reply("二");
  const handle = (await db.query<{ handle: string }>("select handle from principals where id = $1", [agent.id])).rows[0]!.handle;
  const [first, second] = await talk(workerOf(models), models, mia, g, [`@${handle} 第一个`, `@${handle} 第二个`]);
  expect(markOf(first!)).not.toBe(markOf(second!));
  const still = (c: ModelCall) => c.system.slice(0, c.cachePrefix!.system);
  expect(still(first!)).toBe(still(second!));
  expect(still(first!)).not.toContain(markOf(first!));
  expect([first!.cachePrefix!.turns, second!.cachePrefix!.turns, second!.messages.length > 1]).toEqual([0, 0, true]);
});
