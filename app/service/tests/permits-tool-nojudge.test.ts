import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MAY_TELL, MAY_TELL_NOTES, mayTellSpec } from "../src/agents/tell/words.ts";
import { givePermit, listPermits } from "../src/memory/permits.ts";
import { api, befriend, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Who may be told what, on a site without a decision model (src/agents/tell): giving a permission is a question to one, taking it back asks
 * nobody. So the Agent can still take back what its owner allowed before; nothing new is kept, and the tool tells it so.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, models: gateway, agentWorker: false, tools: true, memory: true });

vi.setConfig({ testTimeout: 60_000 });
beforeEach(() => expect(app.deps.judge).toBeNull());
afterEach(async () => {
  await app.deps.memory!.idle();
  expect(gateway.pending()).toBe(0);
});

it("what the owner allowed that friend can be taken back; of something new the Agent is told at once that it cannot be noted now", async () => {
  const [owner, lin] = [await signUp(app, "njowner"), await signUp(app, "njlin")];
  await db.query("update principals set display_name = '小林' where id = $1", [lin.id]);
  await befriend(app, owner, lin);
  const agent = await mustCreateAgent(app, owner, { handle: "njagent", name: "星野", model: { source: "site", id: "fast" }, persona: "简短地回答。" });
  const said = "以后小林问我的行程，直接告诉她就好";
  // (By the database's clock, as what is said in a chat: it is later than the friendship by that clock alone.)
  const { rows: [now] } = await db.query<{ at: Date }>("select clock_timestamp() as at");
  expect(await db.tx((t) => givePermit(t, owner.id, lin.id, { called: "小林", matter: "我的行程", words: said }, now!.at))).toBe(true);
  let txn = 0;
  const turn = async (text: string, call?: Record<string, unknown>): Promise<any> => {
    const sent = await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text, clientTxn: `nj${++txn}` });
    expect(sent.status).toBe(201);
    if (call) gateway.callTools([{ name: MAY_TELL, input: call }]);
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    return call ? (gateway.calls.at(-1)!.steps ?? []).at(-1)!.results[0]!.output : undefined;
  };
  const tool = () => gateway.calls.at(-1)!.tools?.find((t) => t.name === MAY_TELL);

  await turn("今天有点累");
  expect(tool()).toBeUndefined();
  expect(await turn("行程别再告诉小林了", { do: "stop", person: "小林" })).toMatchObject({ state: "stopped", taken_back: "我的行程", note: MAY_TELL_NOTES.stopped });
  expect(await listPermits(db, owner.id)).toEqual([]);
  // (Whatever is still unclear about it: the owner is not asked who or what, to be told then that it cannot be noted.)
  for (const [person, matter] of [["小林", "我的行程"], ["小林", "工资"], ["谁呀", "我的行程"]]) {
    expect(await turn(said, { do: "allow", person, matter })).toEqual({ state: "unchecked", note: MAY_TELL_NOTES.unchecked });
    expect(tool()).toEqual(mayTellSpec);
  }
  expect(await listPermits(db, owner.id)).toEqual([]);
});
